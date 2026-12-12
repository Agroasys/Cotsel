/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../src/errors';
import { createTradeCommandRuntime } from '../src/core/createTradeCommandRuntime';
import type { CreateTradeCommandStore } from '../src/core/createTradeCommandStore';
import { createInMemorySettlementStore } from '../src/core/inMemorySettlementStore';
import { SettlementService } from '../src/core/settlementService';
import { GaslessSettlementExecutionService } from '../src/core/gaslessSettlementExecutionService';
import { buildCreateTradeInput, config } from './helpers/gaslessManagedSignerFixtures';
import { executionBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import { createGaslessPayloadHash } from '../src/core/gaslessRequestNormalization';

const privateEvidence = 'private-provider-message-with-authorization-payload';

async function failingSimulation(error: unknown) {
  const store = createInMemorySettlementStore();
  const settlement = new SettlementService(config, store);
  const original = { ...buildCreateTradeInput('pending', 'a'), sourceApiKeyId: 'service-test' };
  const handoff = await store.createHandoff({
    sourceApiKeyId: original.sourceApiKeyId,
    executionBinding: executionBindingFixture(
      original,
      original.sourceApiKeyId,
      config.usdcAddress,
    ),
    externalReference: 'controlled-operation',
    platformId: 'platform',
    platformHandoffId: 'diagnostic-command',
    tradeId: 'pending',
    phase: 'gasless_create_trade',
    settlementChannel: 'cotsel_escrow',
    displayCurrency: 'USD',
    displayAmount: 1000,
    ricardianHash: original.ricardianHash,
    requestId: original.requestId,
  });
  const {
    requestId: _requestId,
    sourceApiKeyId: _owner,
    payloadHash: _hash,
    ...payload
  } = original;
  const input = {
    ...original,
    handoffId: handoff.handoffId,
    payloadHash: createGaslessPayloadHash({ ...payload, handoffId: handoff.handoffId }),
  };
  await settlement.recordExecutionEvent({
    handoffId: input.handoffId,
    requestId: input.requestId,
    eventType: 'accepted',
    executionStatus: 'accepted',
    reconciliationStatus: 'pending',
    observedAt: new Date().toISOString(),
  });
  // Persistence is the external boundary; execution and event projection remain real.
  const commands = {
    recover: async () => {},
    queueStatus: async () => ({}),
    claim: async () => ({
      commandId: '76d1a850-6cda-5f41-8f3a-c397367d70ac',
      token: 'lease',
      generation: '1',
      input,
    }),
    preSigningFailure: async () => {},
  } as unknown as CreateTradeCommandStore;
  const unexpected = async () => {
    throw new Error('Unexpected signing');
  };
  const service = new GaslessSettlementExecutionService(
    settlement,
    store,
    {
      simulateCreateTrade: async () => {
        throw error;
      },
      executeCreateTrade: unexpected,
      simulateUserAction: unexpected,
      executeUserAction: unexpected,
      simulateWalletUsdcTransfer: unexpected,
      executeWalletUsdcTransfer: unexpected,
    },
    {
      chainId: config.chainId,
      escrowAddress: config.escrowAddress,
      usdcAddress: config.usdcAddress,
      requestMaxTtlSeconds: 900,
      createTradeCommandStore: commands,
    },
  );
  return service.createTradeCommands!;
}

describe('durable create-trade operational diagnostics', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([
    {
      error: new GatewayError(400, 'VALIDATION_ERROR', privateEvidence, {
        reason: privateEvidence,
        authorization: privateEvidence,
      }),
      errorCode: 'VALIDATION_ERROR',
    },
    {
      error: Object.assign(new GatewayError(503, 'UPSTREAM_UNAVAILABLE', privateEvidence), {
        code: privateEvidence.repeat(100),
        providerPayload: privateEvidence,
      }),
      errorCode: 'INTERNAL_ERROR',
    },
  ])(
    'identifies a simulation failure with bounded codes and no private error content ($errorCode)',
    async ({ error, errorCode }) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const runtime = await failingSimulation(error);
      await runtime.runOnce();
      const emitted = warn.mock.calls.map(([record]) => JSON.parse(String(record)));
      expect(emitted).toContainEqual(
        expect.objectContaining({
          commandId: '76d1a850-6cda-5f41-8f3a-c397367d70ac',
          requestId: 'gasless-a',
          stage: 'simulation',
          errorCode,
        }),
      );
      expect(JSON.stringify(emitted)).not.toContain(privateEvidence);
      expect(emitted.every((record) => !('stack' in record) && !('error' in record))).toBe(true);
      await runtime.stop();
    },
  );

  test.each([
    ['recover', 'recovery'],
    ['queueStatus', 'queue_status'],
    ['claim', 'claim'],
  ])(
    'identifies an automatic %s cycle failure without exposing provider content',
    async (operation, stage) => {
      const emitted: Record<string, unknown>[] = [];
      let observed!: () => void;
      const logged = new Promise<void>((resolve) => {
        observed = resolve;
      });
      jest.spyOn(console, 'error').mockImplementation((record) => {
        emitted.push(JSON.parse(String(record)));
        observed();
      });
      const commands = {
        recover: async () => {},
        queueStatus: async () => ({}),
        claim: async () => null,
        [operation]: async () => {
          throw Object.assign(new Error(privateEvidence), {
            code: privateEvidence,
            providerPayload: privateEvidence,
          });
        },
      } as unknown as CreateTradeCommandStore;
      const runtime = createTradeCommandRuntime(commands, () => {
        throw new Error('No command was claimed');
      });
      try {
        runtime.start();
        await logged;
        expect(emitted).toEqual([
          expect.objectContaining({
            stage,
            errorCode: 'INTERNAL_ERROR',
          }),
        ]);
        expect(JSON.stringify(emitted)).not.toContain(privateEvidence);
        expect(emitted.every((record) => !('stack' in record) && !('error' in record))).toBe(true);
      } finally {
        await runtime.stop();
      }
    },
  );
});
