/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import { GaslessSettlementExecutionService } from '../../src/core/gaslessSettlementExecutionService';
import { createPostgresGaslessRelayerBroadcastLock } from '../../src/core/gaslessRelayerBroadcastLock';
import { createPostgresCreateTradeCommandStore } from '../../src/core/createTradeCommandStore';
import { createPostgresSettlementStore } from '../../src/core/settlementStore';
import { SettlementService } from '../../src/core/settlementService';
import { createGaslessPayloadHash } from '../../src/core/gaslessRequestNormalization';
import { createPostgresGaslessTransactionOutcomeRecorder } from '../../src/core/gaslessTransactionOutcomeStore';
import type { VersionOneTermsCheck } from '../../src/core/versionOneTerms';
import type {
  GaslessCreateTradeExecutionInput,
  GaslessSettlementExecutor,
} from '../../src/core/gaslessExecutionTypes';
import { config, buildCreateTradeInput } from './gaslessManagedSignerFixtures';
import { executionBindingFixture } from './settlementExecutionBindingFixtures';

export const localTransactionHash = `0x${'45'.repeat(32)}`;

export async function makeDurableTrade(
  pool: Pool,
  label = 'a',
  tradeId = 'pending',
  terms: {
    ricardianHash?: string;
    orderId?: number;
    owner?: string;
    /** Seconds until both signed windows close. */
    expiresIn?: number;
  } = {},
) {
  const store = createPostgresSettlementStore(pool);
  const base = buildCreateTradeInput('pending', label);
  const deadline = terms.expiresIn && String(Math.floor(Date.now() / 1000) + terms.expiresIn);
  const input = {
    ...base,
    sourceApiKeyId: terms.owner ?? 'service-test',
    ricardianHash: terms.ricardianHash ?? base.ricardianHash,
    ...(deadline && {
      expiresAt: new Date(Number(deadline) * 1000).toISOString(),
      buyerAuthorization: { ...base.buyerAuthorization, deadline },
      usdcAuthorization: { ...base.usdcAuthorization, validBefore: deadline },
    }),
  };
  const handoff = await store.createHandoff({
    sourceApiKeyId: input.sourceApiKeyId,
    executionBinding: executionBindingFixture(input, input.sourceApiKeyId, config.usdcAddress),
    externalReference: 'controlled-operation',
    ricardianHash: input.ricardianHash,
    platformId: 'platform',
    platformHandoffId: `command-${label}`,
    tradeId,
    phase: 'gasless_create_trade',
    settlementChannel: 'cotsel_escrow',
    displayCurrency: 'USD',
    displayAmount: 1000,
    requestId: 'first',
    ...(terms.orderId && { metadata: { orderId: terms.orderId } }),
  });
  const { requestId: _requestId, sourceApiKeyId: _owner, payloadHash: _hash, ...payload } = input;
  return {
    ...input,
    handoffId: handoff.handoffId,
    payloadHash: createGaslessPayloadHash({ ...payload, handoffId: handoff.handoffId }),
  };
}

export function localQueue(
  pool: Pool,
  executeCreateTrade: GaslessSettlementExecutor['executeCreateTrade'],
  requestWaitMs = 10,
  options: {
    simulateCreateTrade?: GaslessSettlementExecutor['simulateCreateTrade'];
    drainTimeoutMs?: number;
    leaseSeconds?: number;
    checkSignerReadiness?: () => Promise<void>;
    requireVersionOneTerms?: VersionOneTermsCheck;
  } = {},
) {
  const store = createPostgresSettlementStore(pool);
  const settlement = new SettlementService(config, store);
  const commands = createPostgresCreateTradeCommandStore(pool, {
    leaseSeconds: options.leaseSeconds,
  });
  const unexpected = async () => {
    throw new Error('Unexpected unrelated executor call');
  };
  const service = new GaslessSettlementExecutionService(
    settlement,
    store,
    {
      simulateCreateTrade: options.simulateCreateTrade ?? (async () => ({ gasEstimate: 22000n })),
      executeCreateTrade,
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
      broadcastLock: createPostgresGaslessRelayerBroadcastLock(pool),
      createTradeCommandStore: commands,
      createTradeRequestWaitMs: requestWaitMs,
      createTradeDrainTimeoutMs: options.drainTimeoutMs,
      createTradeSignerReadiness: options.checkSignerReadiness,
      requireVersionOneTerms: options.requireVersionOneTerms,
    },
  );
  return { service, runtime: service.createTradeCommands!, commands, settlement };
}

export async function recordLocalTransaction(pool: Pool, input: GaslessCreateTradeExecutionInput) {
  const recorder = createPostgresGaslessTransactionOutcomeRecorder(pool);
  await recorder.recordPrepared({
    transactionHash: localTransactionHash,
    applicationRequestId: input.requestId,
    resourceType: 'settlement_handoff',
    resourceId: input.handoffId,
    operation: 'create_trade',
    chainId: input.chainId,
    signerAddress: '0x0000000000000000000000000000000000000998',
    nonce: 0,
    transactionType: 0,
    destinationAddress: input.contractAddress,
    valueWei: '0',
    gasLimit: '22000',
    gasPriceWei: '1',
    calldataHash: `0x${'12'.repeat(32)}`,
    intentHash: `0x${'34'.repeat(32)}`,
    sourceApiKeyId: input.sourceApiKeyId,
  });
  return { txHash: localTransactionHash, recorder };
}
