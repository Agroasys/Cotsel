/**
 * #941 equivalence corpus for oracle.trigger.execute. Each case runs the
 * existing oracle checks (StateValidator, then the pause and containment gate
 * in TriggerManager) and the settlement policy bundle on the same input, and
 * requires the same outcome. Nothing here changes runtime behaviour.
 */
import {
  ORACLE_TRIGGER_TYPES,
  SETTLEMENT_POLICY_BUNDLE_V1,
  SETTLEMENT_POLICY_COMMANDS,
  evaluatePolicy,
  type OracleContainmentFact,
  type Trade,
} from '@agroasys/sdk';
import { StateValidator } from '../src/core/state-validator';
import { TriggerManager } from '../src/core/trigger-manager';
import type { ContainmentGuard } from '../src/core/containment-guard';
import { TriggerType } from '../src/types/trigger';
import { TradeContainedError } from '../src/utils/errors';

jest.mock('@agroasys/sdk', () => ({
  ...jest.requireActual('@agroasys/sdk'),
  TradeStatus: { LOCKED: 0, IN_TRANSIT: 1, ARRIVAL_CONFIRMED: 2, FROZEN: 3, CLOSED: 4 },
}));

jest.mock('../src/database/queries', () => ({}));
jest.mock('../src/metrics/counters', () => ({}));

const ORACLE_ERROR_BY_REASON: Record<string, string> = {
  POL_TRADE_ID_NOT_ONCHAIN: 'Invalid trade ID format',
  POL_TRIGGER_TYPE_UNKNOWN: 'Unknown trigger type',
  POL_TRADE_STATE_INVALID: 'is in status',
  POL_ARRIVAL_NOT_RECORDED: 'has no arrival timestamp',
  POL_TRADE_PAUSED: 'is paused',
  POL_TRADE_CONTAINED: 'is under reconciliation containment',
  POL_CONTAINMENT_UNKNOWN: 'Cannot confirm trade',
};

function guard(containment: OracleContainmentFact): ContainmentGuard {
  return {
    async assertMayProgress(tradeId: string) {
      if (containment.state === 'unknown')
        throw new TradeContainedError(
          tradeId,
          null,
          `Cannot confirm trade ${tradeId} is clear of a reconciliation containment`,
        );
      if (containment.state === 'contained')
        throw new TradeContainedError(
          tradeId,
          containment.incidentReference,
          `Trade ${tradeId} is under reconciliation containment ${containment.incidentReference} ` +
            `(${containment.containmentState}) and must not progress until it is released`,
        );
    },
    async assertOrderMayProgress() {},
    async checkReadiness() {},
    async close() {},
  };
}

/** The existing oracle gate, in the order TriggerManager applies it. */
async function existingGate(c: {
  tradeId: string;
  triggerType: string;
  status: number;
  arrivalRecorded: boolean;
  paused: boolean;
  containment: OracleContainmentFact;
}): Promise<{ outcome: 'allow' } | { outcome: 'deny'; message: string }> {
  try {
    StateValidator.validateTradeId(c.tradeId);
    const trade = {
      tradeId: c.tradeId,
      status: c.status,
      arrivalTimestamp: c.arrivalRecorded ? new Date('2026-11-01T00:00:00Z') : undefined,
    } as unknown as Trade;
    StateValidator.validateTradeState(trade, c.triggerType as TriggerType);
    const manager = new TriggerManager(
      { isTradePaused: jest.fn().mockResolvedValue(c.paused) } as never,
      5,
      0,
      undefined,
      false,
      undefined,
      guard(c.containment),
    );
    await (
      manager as unknown as { assertTradeMayProgress(id: string): Promise<void> }
    ).assertTradeMayProgress(c.tradeId);
    return { outcome: 'allow' };
  } catch (error) {
    return { outcome: 'deny', message: (error as Error).message };
  }
}

describe('policy equivalence: oracle.trigger.execute', () => {
  const containments: OracleContainmentFact[] = [
    { state: 'clear' },
    { state: 'contained', incidentReference: 'RECON-1', containmentState: 'CONTAINED' },
    { state: 'unknown' },
  ];
  const cases = ['7', '7a'].flatMap((tradeId) =>
    [...ORACLE_TRIGGER_TYPES, 'REFUND'].flatMap((triggerType) =>
      [0, 1, 2, 3, 4].flatMap((status) =>
        [true, false].flatMap((arrivalRecorded) =>
          [false, true].flatMap((paused) =>
            containments.map((containment) => ({
              tradeId,
              triggerType,
              status,
              arrivalRecorded,
              paused,
              containment,
            })),
          ),
        ),
      ),
    ),
  );

  it(`matches the oracle on ${cases.length} trigger requests`, async () => {
    const outcomes = new Set<string>();
    for (const c of cases) {
      const old = await existingGate(c);
      const decision = evaluatePolicy(
        SETTLEMENT_POLICY_BUNDLE_V1,
        SETTLEMENT_POLICY_COMMANDS.oracleTrigger,
        {
          tradeId: c.tradeId,
          triggerType: c.triggerType,
          trade: { status: c.status, arrivalRecorded: c.arrivalRecorded },
          tradePaused: c.paused,
          containment: c.containment,
        },
      );
      const label = `case ${JSON.stringify(c)}`;
      expect({ label, outcome: decision.outcome }).toEqual({ label, outcome: old.outcome });
      if (old.outcome === 'deny') {
        expect({ label, message: old.message }).toEqual({
          label,
          message: expect.stringContaining(ORACLE_ERROR_BY_REASON[decision.reasonCodes[0]]),
        });
        outcomes.add(decision.reasonCodes[0]);
      } else {
        outcomes.add('allow');
      }
    }
    expect([...outcomes].sort()).toEqual(['allow', ...Object.keys(ORACLE_ERROR_BY_REASON)].sort());
  });
});
