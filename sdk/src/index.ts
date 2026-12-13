/**
 * SPDX-License-Identifier: Apache-2.0
 */
// 3 SDK roles
export { BuyerSDK } from './modules/buyerSDK';
export { AdminSDK } from './modules/adminSDK';
export { OracleSDK } from './modules/oracleSDK';
export type { CoverageBoundaryBlock, CoverageBoundaryPreference } from './client';

// ricardian helper
export { RicardianClient } from './modules/ricardianClient';
export {
  GaslessSettlementClient,
  createGaslessExecutionPayloadHash,
  sponsoredActionToGaslessAction,
} from './modules/gaslessSettlementClient';
export { treasurySweepBatchReference } from './modules/treasurySweep';
export { projectTreasuryAccountingState } from './modules/treasuryAccounting';
export type {
  TreasuryAccountingProjection,
  TreasuryAccountingProjectionFacts,
  TreasuryAccountingState,
  SweepBatchAllocationStatus,
  PartnerHandoffStatus as TreasuryPartnerHandoffStatus,
  RevenueRealizationStatus as TreasuryRevenueRealizationStatus,
  FiatDepositState as TreasuryFiatDepositState,
  BankPayoutState as TreasuryBankPayoutState,
} from './modules/treasuryAccounting';

// service-to-service auth helper
export {
  createServiceAuthHeaders,
  buildServiceAuthCanonicalString,
  signServiceAuthCanonicalString,
} from './modules/serviceAuth';
export { createManagedRpcProvider } from './rpc/failoverProvider';
export {
  buildManagedSignerIntentHash,
  ManagedSignerValidationError,
  validateManagedSignerResponse,
  validateManagedSignerTransaction,
} from './managedSignerIntent';
export type {
  ManagedSignerTransactionIntent,
  ManagedSignerPolicyContext,
  ManagedSignerResponsePayload,
  ManagedSignerValidationAuditRecord,
  ManagedSignerValidationFailureReason,
  ManagedSignerValidationEvidence,
} from './managedSignerIntent';
export {
  assertRpcEndpointReachable,
  assertRpcEndpointsReachable,
  redactRpcUrlForLogs,
  selectReachableRpcEndpoint,
} from './rpc/reachability';
export type { ReachableRpcEndpointSelection } from './rpc/reachability';
export { evmAddressFromKmsPublicKey, KmsEvmSigner, signatureFromKmsDer } from './kmsEvmSigner';
export type { KmsEvmSignerOptions, KmsSigningClient } from './kmsEvmSigner';
export { createSignerFromEip1193Provider } from './wallet/eip1193';
export type { Eip1193ProviderLike, Eip1193RequestArguments } from './wallet/eip1193';
export { web3Wallet } from './wallet/wallet-provider';
export { AgroasysEscrow__factory } from './types/typechain-types/factories/src/AgroasysEscrow.sol/AgroasysEscrow__factory';
export { EscrowRecoveryRegistry__factory } from './types/typechain-types/factories/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry__factory';
export { resolveRecoveryRegistry } from './modules/adminRecovery';
export {
  encodeClearanceCertificate,
  clearanceCertificateHash,
  CLEARANCE_CERTIFICATE_TUPLE,
} from './modules/reconciliationClearance';
export type { ReconciliationClearanceCertificate } from './modules/reconciliationClearance';
export { loadReconciliationEpisode } from './modules/reconciliationEpisode';

// execution adapter interfaces, custody firewall and router (#942)
export * from './execution';

// deterministic policy engine and settlement policy bundle (#941)
export * from './policy';

// types
export * from './types/trade';
export * from './types/dispute';
export * from './types/governance';
export * from './types/oracle';
export * from './types/ricardian';
export * from './types/errors';
export * from './types/runtimePreflight';

// config
export * from './config';
export * from './confirmation';
export * from './finality';
export * from './runtime';

// utils
export * from './utils/validation';
export * from './utils/signature';
export * from './utils/feeSplit';

export {
  parseSettlementFundedBinding,
  assertFundedTradeMatchesBinding,
  FUNDED_SETTLEMENT_PHASES,
} from './settlementFundedBinding';
export type { SettlementFundedBinding } from './settlementFundedBinding';
export {
  AGROASYS_LAUNCH_TEMPLATE_V1,
  SETTLEMENT_TEMPLATE_SCHEMA_VERSION,
  computeSettlementSchedule,
  isSettlementScheduleValid,
  settlementTemplateHash,
  settlementTemplateProblems,
} from './settlement/settlementTemplate';
export type {
  SettlementSchedule,
  SettlementTemplate,
  SettlementTemplateMilestone,
} from './settlement/settlementTemplate';
