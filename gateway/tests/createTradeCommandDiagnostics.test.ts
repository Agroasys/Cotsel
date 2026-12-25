/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../src/errors';
import { createTradeCommandRuntime } from '../src/core/createTradeCommandRuntime';
import type { CreateTradeCommandStore } from '../src/core/createTradeCommandStore';
import { createInMemorySettlementStore } from '../src/core/inMemorySettlementStore';
import { SettlementService } from '../src/core/settlementService';
import { GaslessSettlementExecutionService } from '../src/core/gaslessSettlementExecutionService';
import { buildCreateTradeInput, config } from './helpers/gaslessManagedSignerFixtures';
import { executionBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import type { VersionOneTermsCheck } from '../src/core/versionOneTerms';
import { createGaslessPayloadHash } from '../src/core/gaslessRequestNormalization';

const privateEvidence = 'private-provider-message-with-authorization-payload';

async function failingSimulation(
  error: unknown,
  requireVersionOneTerms?: VersionOneTermsCheck,
  overrides: Partial<CreateTradeCommandStore> = {},
) {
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
    ...overrides,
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
      requireVersionOneTerms,
    },
  );
  return Object.assign(service.createTradeCommands!, { input, service });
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

  const refuseTerms = async () => {
    throw new GatewayError(409, 'CONFLICT', privateEvidence, { reason: 'order_escrow_required' });
  };

  test('does not simulate or sign a stored command whose terms need the order escrow', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const beginSigning = jest.fn();
    const preSigningFailure = jest.fn();
    const runtime = await failingSimulation(new Error('simulated'), refuseTerms, {
      beginSigning,
      preSigningFailure,
    });
    await runtime.runOnce();
    expect(beginSigning).not.toHaveBeenCalled();
    expect(preSigningFailure).toHaveBeenCalledWith(
      expect.anything(),
      'pre_signing_validation',
      'leased',
    );
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      stage: 'terms_check',
      failureCode: 'order_escrow_required',
    });
    await runtime.stop();
  });

  test.each([
    ['waits when the terms service is down', 502, 'terms_unavailable'],
    ['stops when the terms are unknown', 404, 'pre_signing_validation'],
  ])('%s', async (_case, statusCode, reason) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const beginSigning = jest.fn();
    const preSigningFailure = jest.fn();
    const runtime = await failingSimulation(
      new Error('simulated'),
      async () => {
        throw new GatewayError(statusCode as 404, 'NOT_FOUND', privateEvidence);
      },
      { beginSigning, preSigningFailure },
    );
    await runtime.runOnce();
    expect(preSigningFailure).toHaveBeenCalledWith(expect.anything(), reason, 'leased');
    expect(beginSigning).not.toHaveBeenCalled();
    await runtime.stop();
  });

  test('does not ask again for terms verified at acceptance', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const terms = jest.fn(refuseTerms);
    const preSigningFailure = jest.fn();
    const runtime = await failingSimulation(new Error('simulated'), terms, {
      claim: (async () => ({
        commandId: '76d1a850-6cda-5f41-8f3a-c397367d70ac',
        token: 'lease',
        generation: '1',
        input: runtime.input,
        termsVerified: true,
      })) as never,
      preSigningFailure,
    });
    await runtime.runOnce();
    expect(terms).not.toHaveBeenCalled();
    expect(preSigningFailure).toHaveBeenCalledTimes(1);
    await runtime.stop();
  });

  test('does not put such a command back in the queue', async () => {
    const requeued = jest.fn();
    const runtime = await failingSimulation(new Error('simulated'), refuseTerms, {
      redrive: (async (_request: unknown, validate: (stored: unknown) => Promise<void>) => {
        await validate(runtime.input);
        requeued();
      }) as never,
    });
    await expect(runtime.redrive({ commandId: 'command' } as never)).rejects.toMatchObject({
      details: { reason: 'order_escrow_required' },
    });
    expect(requeued).not.toHaveBeenCalled();
    await runtime.stop();
  });

  test('checks the terms of a new command, but not a retry of a stored one', async () => {
    const terms = jest.fn(refuseTerms);
    const match = jest.fn(async (): Promise<unknown> => null);
    const runtime = await failingSimulation(new Error('simulated'), terms, {
      match: match as never,
    });
    await expect(runtime.service.executeCreateTrade(runtime.input)).rejects.toMatchObject({
      details: { reason: 'order_escrow_required' },
    });
    expect(terms).toHaveBeenCalledTimes(1);

    match.mockResolvedValue({ state: 'dead_letter', failureCode: 'stored_outcome' });
    await expect(runtime.service.executeCreateTrade(runtime.input)).rejects.toMatchObject({
      details: { reason: 'stored_outcome' },
    });
    expect(terms).toHaveBeenCalledTimes(1);
    await runtime.stop();
  });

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
