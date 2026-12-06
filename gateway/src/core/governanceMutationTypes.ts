/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { GovernanceUnpauseBinding } from './governanceUnpauseBinding';
import type { TransactionFinalityObservation } from '@agroasys/sdk';
import type {
  EvidenceLink,
  GovernanceActionCategory,
  GovernanceMonitoringState,
  GovernancePreparedSigningPayload,
  GovernancePreparedTransactionRequest,
  GovernanceSimulationEvidence,
  GovernanceVerificationState,
} from './governanceStore';
import type { GatewayPrincipal } from '../middleware/auth';
import type { AuthorizedSignerBinding } from '../middleware/auth';
import type { RequestContext } from '../middleware/requestContext';

export interface GovernanceMutationAuditInput {
  reason: string;
  evidenceLinks: EvidenceLink[];
  ticketRef: string;
}

export interface GovernanceActionPrepared {
  actionId: string;
  intentKey: string;
  proposalId: number | null;
  category: GovernanceActionCategory;
  status: 'prepared' | 'broadcast_pending_verification' | 'broadcast';
  preparedAt: string;
  expiresAt: string | null;
  signing: GovernancePreparedSigningPayload;
  handoffSimulation: GovernanceSimulationEvidence;
}

export interface GovernanceBroadcastConfirmed {
  actionId: string;
  txHash: string;
  status: 'broadcast' | 'broadcast_pending_verification';
  broadcastAt: string;
  signerWallet: string | null;
  verificationState: GovernanceVerificationState;
  monitoringState: GovernanceMonitoringState;
  verifiedAt: string | null;
  blockNumber: number | null;
}

export interface PrepareGovernanceActionInput {
  category: GovernanceActionCategory;
  contractMethod: string;
  routePath: string;
  proposalId?: number | null;
  targetAddress?: string | null;
  tradeId?: string | null;
  unpauseBinding?: GovernanceUnpauseBinding;
  /** The reconciliation evidence decision this approval was prepared on (R02). */
  reconciliationEvidence?: Record<string, unknown>;
  reconciliationFreezeRequest?: Record<string, unknown>;
  evidenceReference?: string;
  revalidateBeforeHandoff?: () => Promise<void>;
  audit: GovernanceMutationAuditInput;
  principal: GatewayPrincipal;
  signerWallet: string;
  signerBinding: AuthorizedSignerBinding;
  requestContext: RequestContext;
  idempotencyKey: string;
}

export interface ConfirmGovernanceBroadcastInput {
  reconciliationEvidenceCheck?: Record<string, unknown>;
  actionId: string;
  txHash: string;
  signerWallet: string;
  principal: GatewayPrincipal;
  signerBinding: AuthorizedSignerBinding;
  requestContext: RequestContext;
}

export interface GovernanceObservedTransaction {
  chainId: number | null;
  to: string | null;
  from: string | null;
  data: string | null;
  value: string | null;
  nonce: number | null;
  blockNumber: number | null;
}

export interface GovernanceObservedTransactionReceipt {
  blockNumber: number | null;
  status: 'success' | 'reverted' | 'unknown';
}

export interface GovernanceTransactionVerifier {
  resolveRecoveryRegistryAddress?(escrowAddress: string, chainId: number): Promise<string>;
  getTransactionCount(walletAddress: string): Promise<number>;
  simulateTransaction(
    transaction: GovernancePreparedTransactionRequest,
  ): Promise<GovernanceSimulationEvidence>;
  getTransaction(txHash: string): Promise<GovernanceObservedTransaction | null>;
  getTransactionReceipt(txHash: string): Promise<GovernanceObservedTransactionReceipt | null>;
  getBlockNumber(): Promise<number | null>;
  /** One provider's view of the receipt, its canonical block and the safe and finalized tags. */
  observeTransactionFinality(txHash: string): Promise<TransactionFinalityObservation>;
}

export interface GovernanceVerificationOutcome {
  status: 'broadcast' | 'broadcast_pending_verification';
  verificationState: GovernanceVerificationState;
  monitoringState: GovernanceMonitoringState;
  finalSignerWallet: string | null;
  verificationError: string | null;
  verifiedAt: string | null;
  blockNumber: number | null;
}
