/** SPDX-License-Identifier: Apache-2.0 */
import { executionBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import { loadConfigModule, withEnv } from './helpers/gatewayConfigTestHarness';
import type { GatewayConfig } from '../src/config/gatewayConfig';
import { SettlementService } from '../src/core/settlementService';
import {
  createInMemorySettlementStore,
  type CreateSettlementHandoffInput,
} from '../src/core/settlementStore';
import { GaslessSettlementExecutionService } from '../src/core/gaslessSettlementExecutionService';
import { config, buildCreateTradeInput } from './helpers/gaslessManagedSignerFixtures';

const pausedConfig = { ...config, newTradeIntakePaused: true } as GatewayConfig;

test('stopped cohort rejects new create-trade handoffs before persistence', async () => {
  const store = createInMemorySettlementStore();
  const write = jest.spyOn(store, 'createHandoff');
  await expect(
    new SettlementService(pausedConfig, store).createHandoff({
      phase: 'gasless_create_trade',
    } as CreateSettlementHandoffInput),
  ).rejects.toMatchObject({ statusCode: 503, details: { reason: 'new_trade_intake_paused' } });
  expect(write).not.toHaveBeenCalled();
});

test('stopped cohort refuses queued create-trade work before simulation or signing', async () => {
  const store = createInMemorySettlementStore();
  const simulate = jest.fn();
  const execute = jest.fn();
  const options = {
    chainId: config.chainId,
    escrowAddress: config.escrowAddress,
    usdcAddress: config.usdcAddress,
    requestMaxTtlSeconds: 900,
    newTradeIntakePaused: true,
  } as ConstructorParameters<typeof GaslessSettlementExecutionService>[3];
  const service = new GaslessSettlementExecutionService(
    new SettlementService(pausedConfig, store),
    store,
    {
      simulateCreateTrade: simulate,
      executeCreateTrade: execute,
      simulateUserAction: jest.fn(),
      executeUserAction: jest.fn(),
      simulateWalletUsdcTransfer: jest.fn(),
      executeWalletUsdcTransfer: jest.fn(),
    },
    options,
  );
  await expect(
    service.executeCreateTrade(buildCreateTradeInput('not-yet-created', 'a')),
  ).rejects.toMatchObject({ statusCode: 503, details: { reason: 'new_trade_intake_paused' } });
  expect(simulate).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

test('intake stop preserves observations for existing trade 1', async () => {
  const store = createInMemorySettlementStore();
  const handoff = await store.createHandoff({
    sourceApiKeyId: 'platform-main',
    platformId: 'platform',
    platformHandoffId: 'existing',
    tradeId: '1',
    phase: 'initial_release_after_custody_and_documents',
    settlementChannel: 'cotsel_escrow',
    displayCurrency: 'USD',
    displayAmount: '1.00',
    requestId: 'existing-request',
  });
  const service = new SettlementService(pausedConfig, store);
  const observed = await service.recordExecutionEvent({
    handoffId: handoff.handoffId,
    eventType: 'accepted',
    executionStatus: 'accepted',
    reconciliationStatus: 'pending',
    observedAt: new Date().toISOString(),
    requestId: 'observed-request',
    sourceApiKeyId: 'platform-main',
  });
  expect(observed.handoff.tradeId).toBe('1');
  expect(observed.event.eventType).toBe('accepted');
});

test('new funding for another cohort is refused before a handoff is written', async () => {
  const store = createInMemorySettlementStore();
  const write = jest.spyOn(store, 'createHandoff');
  const input = buildCreateTradeInput('candidate', 'a');
  const service = new SettlementService(
    {
      ...config,
      newTradeIntakePaused: false,
      escrowAddress: '0x1000000000000000000000000000000000000001',
    },
    store,
  );
  await expect(
    service.createHandoff({
      phase: 'gasless_create_trade',
      sourceApiKeyId: 'owner',
      executionBinding: executionBindingFixture(input, 'owner', config.usdcAddress),
      externalReference: 'controlled-operation',
      ricardianHash: input.ricardianHash,
    } as CreateSettlementHandoffInput),
  ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'contract_cohort_mismatch' } });
  expect(write).not.toHaveBeenCalled();
});

test('runtime intake starts stopped and requires an explicit reviewed configuration to open', () => {
  withEnv(
    {
      GATEWAY_SETTLEMENT_RUNTIME: 'base-sepolia',
      GATEWAY_RPC_URL: undefined,
      GATEWAY_CHAIN_ID: undefined,
      GATEWAY_NEW_TRADE_INTAKE_PAUSED: undefined,
    },
    () => {
      expect(loadConfigModule().loadConfig().newTradeIntakePaused).toBe(true);
    },
  );
  withEnv(
    {
      GATEWAY_SETTLEMENT_RUNTIME: 'base-sepolia',
      GATEWAY_RPC_URL: undefined,
      GATEWAY_CHAIN_ID: undefined,
      GATEWAY_NEW_TRADE_INTAKE_PAUSED: 'false',
    },
    () => {
      expect(loadConfigModule().loadConfig().newTradeIntakePaused).toBe(false);
    },
  );
  withEnv(
    {
      GATEWAY_SETTLEMENT_RUNTIME: 'base-sepolia',
      GATEWAY_RPC_URL: undefined,
      GATEWAY_CHAIN_ID: undefined,
      GATEWAY_NEW_TRADE_INTAKE_PAUSED: 'sometimes',
    },
    () => {
      expect(() => loadConfigModule().loadConfig()).toThrow('must be true or false');
    },
  );
});
