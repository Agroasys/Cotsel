/** SPDX-License-Identifier: Apache-2.0 */
import { parseSettlementFundedBinding } from '@agroasys/sdk';
import { GatewayError } from '../errors';
import type { ComplianceStore } from './complianceStore';
import type {
  OracleExecutionTarget,
  OracleSettlementProgressionService,
} from './oracleSettlementProgressionService';
import { count, oneOf, optional, pick, text, time } from './ownerContract';
import type { SettlementHandoffRecord, SettlementStore } from './settlementStore';

export const ORACLE_TRIGGER_STATUSES = [
  'PENDING',
  'EXECUTING',
  'SUBMITTED',
  'CONFIRMED',
  'FAILED',
  'EXHAUSTED_NEEDS_REDRIVE',
  'TERMINAL_FAILURE',
  'PENDING_APPROVAL',
  'REJECTED',
] as const;
export type OracleTriggerStatus = (typeof ORACLE_TRIGGER_STATUSES)[number];
/** `record` sends nothing to the Oracle. It adds a sent transaction to a handoff that missed it. */
export const ORACLE_TRIGGER_ACTIONS = ['approve', 'reject', 'redrive', 'record'] as const;
export type OracleTriggerAction = (typeof ORACLE_TRIGGER_ACTIONS)[number];

/** The command that sent a transaction records it well within this time. */
const NORMAL_RECORDING_MS = 2 * 60_000;

/** Most triggers the Oracle returns at once. A full page may hide earlier decisions. */
export const TRADE_HISTORY_LIMIT = 200;

const TRIGGER_TYPE_BY_PHASE: Record<OracleExecutionTarget['phase'], string> = {
  initial_release_after_custody_and_documents: 'RELEASE_STAGE_1',
  inspection_available_standard: 'CONFIRM_INSPECTION_AVAILABLE_STANDARD',
  inspection_available_packaged_local: 'CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL',
  final_release_after_notice_deadline: 'FINALIZE_TRADE',
};

const TRIGGER = {
  id: count,
  tradeId: text,
  triggerType: text,
  status: oneOf(...ORACLE_TRIGGER_STATUSES),
  actionKey: text,
  requestId: text,
  attemptCount: count,
  txHash: optional(text),
  blockNumber: optional(count),
  confirmationStage: optional(text),
  errorType: optional(text),
  lastError: optional(text),
  createdAt: time,
  updatedAt: time,
  submittedAt: optional(time),
  confirmedAt: optional(time),
  dispatchStartedAt: optional(time),
  approvedBy: optional(text),
  approvedAt: optional(time),
  rejectedBy: optional(text),
  rejectedAt: optional(time),
  rejectionReason: optional(text),
};

export interface OracleTriggerView {
  id: number;
  tradeId: string;
  triggerType: string;
  status: OracleTriggerStatus;
  actionKey: string;
  requestId: string;
  attemptCount: number;
  txHash: string | null;
  blockNumber: number | null;
  confirmationStage: string | null;
  errorType: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  confirmedAt: string | null;
  dispatchStartedAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
}

/** The view is safe to return. The other fields stay inside the gateway. */
export interface OracleTriggerRow {
  view: OracleTriggerView;
  idempotencyKey: string;
  fundedBinding: unknown;
}

export function parseOracleTrigger(value: unknown): OracleTriggerRow {
  const view = pick(value, TRIGGER) as unknown as OracleTriggerView;
  const { idempotencyKey } = pick(value, { idempotencyKey: text });
  return {
    view,
    idempotencyKey: String(idempotencyKey),
    fundedBinding: (value as { fundedBinding?: unknown }).fundedBinding ?? null,
  };
}

export interface OracleTriggerCheck {
  name:
    | 'latest_trigger'
    | 'first_decision'
    | 'nothing_sent'
    | 'funded_instruction'
    | 'compliance_clear';
  state: 'passed' | 'blocked' | 'unavailable';
  detail: string | null;
}

export interface OracleTriggerReview {
  trigger: OracleTriggerView;
  handoffId: string | null;
  checks: OracleTriggerCheck[];
  allowedActions: OracleTriggerAction[];
}

export interface ReviewedTrigger {
  review: OracleTriggerReview;
  row: OracleTriggerRow;
  execution: { handoff: SettlementHandoffRecord; target: OracleExecutionTarget } | null;
}

export interface OracleTriggerReviewSources {
  settlementStore: Pick<SettlementStore, 'listHandoffs'>;
  complianceStore: Pick<ComplianceStore, 'getTradeStatus' | 'getLatestDecision'>;
  progression: Pick<OracleSettlementProgressionService, 'resolveExecution'>;
}

const passed = (name: OracleTriggerCheck['name']): OracleTriggerCheck => ({
  name,
  state: 'passed',
  detail: null,
});
const blocked = (name: OracleTriggerCheck['name'], detail: string): OracleTriggerCheck => ({
  name,
  state: 'blocked',
  detail,
});

function checkHistory(row: OracleTriggerRow, history: OracleTriggerRow[]): OracleTriggerCheck[] {
  const { view } = row;
  const sameAction = history
    .map((item) => item.view)
    .filter((item) => item.actionKey === view.actionKey && item.id !== view.id);
  const decidedBefore =
    view.status === 'EXHAUSTED_NEEDS_REDRIVE'
      ? sameAction.some((item) => item.status === 'EXHAUSTED_NEEDS_REDRIVE')
      : sameAction.some((item) => item.approvedAt || item.rejectedAt);

  let firstDecision = passed('first_decision');
  if (history.length >= TRADE_HISTORY_LIMIT) {
    firstDecision = blocked(
      'first_decision',
      'This trade has too many triggers to check them all.',
    );
  } else if (decidedBefore) {
    firstDecision = blocked(
      'first_decision',
      'An operator decision or failed attempt already exists for this action. Escalate to the service owner.',
    );
  }

  return [
    sameAction.some((item) => item.id > view.id)
      ? blocked('latest_trigger', 'A newer trigger exists for this action.')
      : passed('latest_trigger'),
    firstDecision,
    view.dispatchStartedAt || view.txHash || view.submittedAt
      ? blocked('nothing_sent', 'The Oracle may already have sent a transaction for this trigger.')
      : passed('nothing_sent'),
  ];
}

async function checkInstruction(
  row: OracleTriggerRow,
  sources: OracleTriggerReviewSources,
): Promise<{ check: OracleTriggerCheck; execution: ReviewedTrigger['execution'] }> {
  const refuse = (detail: string) => ({
    check: blocked('funded_instruction', detail),
    execution: null,
  });
  let binding;
  try {
    binding = parseSettlementFundedBinding(row.fundedBinding);
  } catch {
    return refuse('This trigger has no funded instruction.');
  }
  try {
    const { items } = await sources.settlementStore.listHandoffs({
      tradeId: row.view.tradeId,
      limit: 200,
      offset: 0,
    });
    const handoff = items.find(
      (item) =>
        item.sourceApiKeyId === binding.ownerServiceId &&
        item.platformHandoffId === binding.sourceOperationId,
    );
    if (!handoff) return refuse('No settlement handoff matches this trigger.');

    const target = sources.progression.resolveExecution(handoff);
    if (JSON.stringify(target.fundedBinding) !== JSON.stringify(binding))
      return refuse('The settlement handoff and the trigger hold different instructions.');
    if (target.oracleService !== 'oracle')
      return refuse('This trade belongs to an earlier deployment. Use the Oracle runbook.');
    if (TRIGGER_TYPE_BY_PHASE[target.phase] !== row.view.triggerType)
      return refuse('This trigger type does not match its settlement phase.');
    return { check: passed('funded_instruction'), execution: { handoff, target } };
  } catch (error) {
    if (error instanceof GatewayError && error.statusCode === 409) return refuse(error.message);
    return {
      check: {
        name: 'funded_instruction',
        state: 'unavailable',
        detail: 'The settlement handoff could not be checked.',
      },
      execution: null,
    };
  }
}

async function checkCompliance(
  tradeId: string,
  store: OracleTriggerReviewSources['complianceStore'],
): Promise<OracleTriggerCheck> {
  try {
    const status = await store.getTradeStatus(tradeId);
    if (status?.oracleProgressionBlocked)
      return blocked('compliance_clear', 'Compliance has blocked progression of this trade.');
    if (status?.currentResult === 'DENY')
      return blocked('compliance_clear', 'The latest compliance decision is a denial.');
    if (status?.latestReasonCode === 'CMP_OVERRIDE_ACTIVE') {
      const { overrideWindowEndsAt } = (await store.getLatestDecision(tradeId)) ?? {};
      if (!overrideWindowEndsAt || Date.parse(overrideWindowEndsAt) <= Date.now())
        return blocked('compliance_clear', 'The compliance override has expired.');
    }
    return passed('compliance_clear');
  } catch {
    return {
      name: 'compliance_clear',
      state: 'unavailable',
      detail: 'The compliance record could not be read.',
    };
  }
}

/** Shows what may be done and why not. The command runs the same review again before it acts. */
export async function reviewOracleTrigger(
  row: OracleTriggerRow,
  history: OracleTriggerRow[],
  sources: OracleTriggerReviewSources,
): Promise<ReviewedTrigger> {
  const { view } = row;
  const [instruction, compliance] = await Promise.all([
    checkInstruction(row, sources),
    checkCompliance(view.tradeId, sources.complianceStore),
  ]);
  const checks = [...checkHistory(row, history), instruction.check, compliance];
  const clear = checks.every(({ state }) => state === 'passed');
  // Refusing to move funds is always safe, so no check can stop a rejection.
  let allowedActions: OracleTriggerAction[] = [];
  if (view.status === 'PENDING_APPROVAL')
    allowedActions = clear ? ['approve', 'reject'] : ['reject'];
  else if (view.status === 'EXHAUSTED_NEEDS_REDRIVE' && clear) allowedActions = ['redrive'];
  else if (
    (view.status === 'SUBMITTED' || view.status === 'CONFIRMED') &&
    view.txHash &&
    Date.now() - Date.parse(view.submittedAt ?? view.updatedAt) > NORMAL_RECORDING_MS &&
    instruction.execution &&
    !instruction.execution.handoff.txHash
  )
    allowedActions = ['record'];

  return {
    review: {
      trigger: view,
      handoffId: instruction.execution?.handoff.handoffId ?? null,
      checks,
      allowedActions,
    },
    row,
    execution: instruction.execution,
  };
}
