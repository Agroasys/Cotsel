import { createPostgresCreateTradeCommandStore } from './createTradeCommandStore';
import { createOwnedUserActionAdapter } from './userActionEngine/adapter';
import { createUserActionRetirementTransport } from './userActionEngine/retirementTransport';
import { createUserActionFundingVerifier } from './userActionFundingVerification';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Pool } from 'pg';
import type { GatewayConfig } from '../config/gatewayConfig';
import type { ManagedSignerValidationRecorder } from './managedSignerIntentValidation';
import type { SettlementService } from './settlementService';
import type { SettlementStore } from './settlementStore';
import type { VersionOneTermsCheck } from './versionOneTerms';
import {
  createPostgresGaslessRelayerBroadcastLock,
  createPostgresGaslessRelayerSigningLock,
} from './gaslessRelayerBroadcastLock';
import {
  createEthersGaslessSettlementExecutor,
  GaslessSettlementExecutionService,
} from './gaslessSettlementExecutionService';
import type { GaslessTransactionOutcomeRecorder } from './gaslessTransactionOutcomeStore';
import { createPostgresGaslessNonceReservationStore } from './gaslessNonceReservationStore';
import { createGaslessRelayerServiceProbe } from './gaslessRelayerServiceProbe';

export function createConfiguredGaslessSettlementService(
  config: GatewayConfig,
  pool: Pool,
  settlementService: SettlementService,
  settlementStore: SettlementStore,
  managedSignerValidationRecorder: ManagedSignerValidationRecorder,
  transactionOutcomeRecorder: GaslessTransactionOutcomeRecorder,
  requireVersionOneTerms: VersionOneTermsCheck,
  retirementEvidence?: { url: string; owningServiceId: string },
): GaslessSettlementExecutionService | null {
  if (!config.gaslessExecutionEnabled) return null;

  const verifyUserActionFunding = createUserActionFundingVerifier(config);
  const verifyRetirement =
    retirementEvidence && config.settlementCallbackApiKey && config.settlementCallbackApiSecret
      ? createUserActionRetirementTransport({
          ...retirementEvidence,
          apiKey: config.settlementCallbackApiKey,
          apiSecret: config.settlementCallbackApiSecret,
          timeoutMs: Math.min(config.settlementCallbackRequestTimeoutMs, 9000),
        })
      : undefined;
  const userActionAdapter = createOwnedUserActionAdapter({
    pool,
    store: settlementStore,
    settlementService,
    verifyFunding: verifyUserActionFunding,
    verifyRetirement,
    chainId: config.chainId,
    escrowAddress: config.escrowAddress,
    usdcAddress: config.usdcAddress,
    requestMaxTtlSeconds: config.gaslessRequestMaxTtlSeconds ?? 900,
  });
  return new GaslessSettlementExecutionService(
    settlementService,
    settlementStore,
    createEthersGaslessSettlementExecutor(config, {
      userActionAdapter,
      verifyUserActionFunding,
      loadUserActionHandoff: (id) => settlementStore.getHandoff(id),
      recordValidationEvidence: managedSignerValidationRecorder,
      recordTransactionOutcome: transactionOutcomeRecorder,
      nonceReservationStore: createPostgresGaslessNonceReservationStore(pool),
      signingLock: createPostgresGaslessRelayerSigningLock(pool),
    }),
    {
      userActionAdapter,
      verifyUserActionFunding,
      chainId: config.chainId,
      escrowAddress: config.escrowAddress,
      usdcAddress: config.usdcAddress,
      requestMaxTtlSeconds: config.gaslessRequestMaxTtlSeconds ?? 900,
      broadcastPaused: config.gaslessBroadcastPaused,
      newTradeIntakePaused: config.newTradeIntakePaused,
      signerCustodyMode: config.gaslessSignerCustodyMode,
      rpcFallbackCount: config.rpcFallbackUrls.length,
      gasLimitCap: config.gaslessMaxGasLimit,
      maxFeePerGasWei: config.gaslessMaxFeePerGasWei,
      maxNativeCostWei: config.gaslessMaxNativeCostWei,
      minExecutorBalanceWei: config.gaslessMinExecutorBalanceWei,
      lowBalanceAlertWei: config.gaslessLowBalanceAlertWei,
      capacityTargetTxPerDay: config.gaslessCapacityTargetTxPerDay,
      capacityBurstMultiplierBasisPoints: config.gaslessCapacityBurstMultiplierBasisPoints,
      capacitySafetyMarginBasisPoints: config.gaslessCapacitySafetyMarginBasisPoints,
      capacityRequiredExecutorBalanceWei: config.gaslessCapacityRequiredExecutorBalanceWei,
      capacityFailClosed: config.gaslessCapacityFailClosed,
      stuckQueueThresholdMs: config.gaslessStuckQueueThresholdMs,
      receiptTimeoutMs: config.gaslessReceiptTimeoutMs,
      repeatedFailureAlertThreshold: config.gaslessRepeatedFailureAlertThreshold,
      broadcastLock: createPostgresGaslessRelayerBroadcastLock(pool),
      createTradeCommandStore: createPostgresCreateTradeCommandStore(pool),
      requireVersionOneTerms,
      createTradeSignerReadiness:
        config.gaslessSignerCustodyMode === 'kms' && config.gaslessManagedSignerUrl
          ? createGaslessRelayerServiceProbe(
              config.gaslessManagedSignerUrl,
              config.downstreamReadTimeoutMs ?? 5_000,
              config.gaslessManagedSignerCaPem,
            )
          : undefined,
    },
  );
}
