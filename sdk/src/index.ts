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
export { OrderEscrowV2__factory } from './types/typechain-types/factories/src/OrderEscrowV2.sol/OrderEscrowV2__factory';
export type { OrderEscrowV2 } from './types/typechain-types/src/OrderEscrowV2.sol/OrderEscrowV2';
export {
  escrowPolicyV2,
  ORDER_DELIVERY_TERMS_V2,
  buildOrderAcceptanceTypedDataV2,
  buildOrderDisputeTypedDataV2,
  buildOrderFundingTypedDataV2,
  hashOrderFundingV2,
  hashOrderSettlementPolicyV2,
  orderKeyV2,
} from './modules/orderEscrowV2';
export { isContractRefusal, isContractRevert } from './contractRevert';
export { findNonceUser } from './nonceUser';
export type { NonceOwner, NonceUser } from './nonceUser';
export { investigateSignerAttempt } from './signerIncident';
export type {
  SignerAttempt,
  SignerIncidentEvidence,
  SignerIncidentFinding,
  SignerIncidentWitness,
} from './signerIncident';
export { reportSignerIncidents, SIGNER_UNRESOLVED_AFTER_SECONDS } from './signerIncidentReport';
export type {
  SignerIncident,
  SignerIncidentRecord,
  SignerIncidentReport,
  UnresolvedVersion1Dispatch,
} from './signerIncidentReport';
export { orderEventNameV2, verifyOrderEscrowV2Receipt } from './modules/orderEscrowV2Receipt';
export {
  encodeOrderInstructionV2,
  hashOrderInstructionV2,
  orderActionKeyV2,
  parseOrderFundingBindingV2,
  parseOrderOracleInstructionV2,
  parseOrderRelayInstructionV2,
} from './modules/orderInstructionV2';
export { verifyOrderInstructionReceiptV2 } from './modules/orderInstructionReceiptV2';
export { orderPolicyOfBindingV2 } from './modules/orderPolicyRecordV2';
export type { OrderPolicyRecordV2 } from './modules/orderPolicyRecordV2';
export type {
  OrderCorrectionOutcomeV2,
  OrderFundingBindingV2,
  OrderInstructionV2,
  OrderOracleActionV2,
  OrderRelayActionV2,
} from './modules/orderInstructionV2';
export {
  encodeOrderEnrollmentV2,
  encodeOrderFundingV2,
  orderFundingIdentityV2,
  orderRelayExpiriesV2,
  parseOrderFundingRequestV2,
  verifyOrderFundingReceiptV2,
} from './modules/orderFundingRequestV2';
export type { OrderFundingRequestV2, OrderRelayRequestV2 } from './modules/orderFundingRequestV2';
export { HELD_ORDER_EXECUTION, OrderExecutionHeldError } from './modules/orderExecutionGate';
export type { OrderExecutionGate } from './modules/orderExecutionGate';
export {
  isCodehash,
  OrderEscrowCodeMismatchError,
  requireReviewedOrderEscrowCode,
} from './modules/orderEscrowCode';
export type {
  OrderEscrowDomainV2,
  OrderFundingAgreementV2,
  OrderSettlementPolicyV2,
} from './modules/orderEscrowV2';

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
