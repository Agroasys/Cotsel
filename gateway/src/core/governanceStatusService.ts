/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { AbstractProvider } from 'ethers';
import { diagnosticReason, GatewayError } from '../errors';
import { withTimeout } from './downstreamTimeout';
import { collectActiveProposalIds, toSafeInteger } from './governanceProposalScan';

export interface GovernanceStatusSnapshot {
  paused: boolean;
  claimsPaused: boolean;
  oracleActive: boolean;
  oracleAddress: string;
  treasuryAddress: string;
  treasuryPayoutAddress: string;
  governanceApprovalsRequired: number;
  governanceTimelockSeconds: number;
  requiredAdminCount: number;
  hasActiveUnpauseProposal: boolean;
  activeUnpauseApprovals: number;
  activeOracleProposalIds: number[];
  activeTreasuryPayoutReceiverProposalIds: number[];
}

export interface UnpauseProposalState {
  proposer?: string;
  proposalHash?: string | null;
  clearanceCertificateHash?: string | null;
  proposalNonce: string | null;
  expiresAt: string | null;
  hasActiveProposal: boolean;
  /** Raised in an earlier governance epoch: the registry refuses to approve it. */
  superseded: boolean;
  approvalCount: number;
  executed: boolean;
  /** The escrow's PauseScope and trade of the active proposal; null without one. */
  scope: 'GLOBAL' | 'CLAIMS' | 'TRADE' | null;
  tradeId: string | null;
  /** The proposal's bytes32 incidentRef; null without one. */
  incidentRef: string | null;
}

const PAUSE_SCOPES = ['GLOBAL', 'CLAIMS', 'TRADE'] as const;

export interface GovernanceProposalState {
  expiresAt?: string;
  proposer?: string;
  proposalId: number;
  approvalCount: number;
  executed: boolean;
  cancelled: boolean;
  expired: boolean;
  /** Raised in an earlier governance epoch: the escrow refuses to approve or execute it. */
  superseded: boolean;
  etaSeconds: number;
  targetAddress: string;
}

interface UnpauseProposal {
  proposalNonce: bigint;
  scope: bigint;
  tradeId: bigint;
  incidentRef: string;
  approvalCount: bigint;
  executed: boolean;
  createdAt: bigint;
  proposer: string;
  epoch: bigint;
}

interface OracleUpdateProposal {
  newOracle: string;
  approvalCount: bigint;
  executed: boolean;
  createdAt: bigint;
  eta: bigint;
  proposer: string;
  emergencyFastTrack: boolean;
  epoch: bigint;
}

interface TreasuryPayoutReceiverProposal {
  newPayoutReceiver: string;
  approvalCount: bigint;
  executed: boolean;
  createdAt: bigint;
  eta: bigint;
  proposer: string;
  epoch: bigint;
}

export interface EscrowGovernanceReader {
  checkReadiness(): Promise<void>;
  getGovernanceStatus(): Promise<GovernanceStatusSnapshot>;
}

export interface GovernanceMutationPreflightReader extends EscrowGovernanceReader {
  /** The live approval threshold alone, without the proposal scan. */
  getApprovalThreshold(): Promise<number>;
  getUnpauseProposalState(): Promise<UnpauseProposalState>;
  getOracleProposalState(proposalId: number): Promise<GovernanceProposalState | null>;
  getTreasuryPayoutReceiverProposalState(
    proposalId: number,
  ): Promise<GovernanceProposalState | null>;
  getTreasuryClaimableBalance(): Promise<bigint>;
  hasApprovedUnpause(walletAddress: string): Promise<boolean>;
  hasApprovedOracleProposal(proposalId: number, walletAddress: string): Promise<boolean>;
  hasApprovedTreasuryPayoutReceiverProposal(
    proposalId: number,
    walletAddress: string,
  ): Promise<boolean>;
}

export type GovernanceContractShape = {
  paused(): Promise<boolean>;
  claimsPaused(): Promise<boolean>;
  oracleActive(): Promise<boolean>;
  oracleAddress(): Promise<string>;
  treasuryAddress(): Promise<string>;
  treasuryPayoutAddress(): Promise<string>;
  claimableUsdc(account: string): Promise<bigint>;
  governanceApprovals(): Promise<bigint>;
  governanceEpoch(): Promise<bigint>;
  governanceTimelock(): Promise<bigint>;
  requiredApprovals(): Promise<bigint>;
  GOVERNANCE_PROPOSAL_TTL(): Promise<bigint>;
  hasActiveUnpauseProposal(): Promise<boolean>;
  unpauseHasApproved(account: string): Promise<boolean>;
  unpauseProposal(): Promise<UnpauseProposal>;
  recoverySnapshot?(): Promise<{
    proposal: UnpauseProposal;
    hasActive: boolean;
    proposalHash: string;
    certificateHash: string;
  }>;
  proposalHash?(): Promise<string>;
  certificateHash?(): Promise<string>;
  clearanceCertificate?(): Promise<{ expiresAt: bigint; proposalNonce: bigint }>;
  /** Whether protection changed after the active proposal, which makes approval revert. */
  proposalProtectionChanged?(scope: bigint, tradeId: bigint): Promise<boolean>;
  oracleUpdateCounter(): Promise<bigint>;
  oracleUpdateHasApproved(id: bigint, account: string): Promise<boolean>;
  oracleUpdateProposals(id: bigint): Promise<OracleUpdateProposal>;
  oracleUpdateProposalExpiresAt(id: bigint): Promise<bigint>;
  oracleUpdateProposalCancelled(id: bigint): Promise<boolean>;
  treasuryPayoutAddressUpdateCounter(): Promise<bigint>;
  treasuryPayoutAddressUpdateHasApproved(id: bigint, account: string): Promise<boolean>;
  treasuryPayoutAddressUpdateProposals(id: bigint): Promise<TreasuryPayoutReceiverProposal>;
  treasuryPayoutAddressUpdateProposalExpiresAt(id: bigint): Promise<bigint>;
  treasuryPayoutAddressUpdateProposalCancelled(id: bigint): Promise<boolean>;
};

const NO_CERTIFICATE = /^0x0{64}$/i;

/** A threshold only annotates recorded history, so a slow chain must not hold that page. */
const THRESHOLD_READ_TIMEOUT_MS = 2_000;

function chainReadFailure(
  message: string,
  error: unknown,
  details?: Record<string, unknown>,
): GatewayError {
  return new GatewayError(503, 'UPSTREAM_UNAVAILABLE', message, details, {
    cause: diagnosticReason(error),
  });
}

export class GovernanceStatusService implements GovernanceMutationPreflightReader {
  constructor(
    private readonly provider: AbstractProvider,
    private readonly contract: GovernanceContractShape,
    private readonly expectedChainId: number,
    private readonly rpcReadTimeoutMs: number,
    private readonly recoveryContract: Pick<
      GovernanceContractShape,
      | 'hasActiveUnpauseProposal'
      | 'unpauseProposal'
      | 'unpauseHasApproved'
      | 'proposalHash'
      | 'certificateHash'
      | 'recoverySnapshot'
      | 'clearanceCertificate'
      | 'proposalProtectionChanged'
    > = contract,
  ) {}

  async checkReadiness(): Promise<void> {
    const [network, paused] = await withTimeout(
      Promise.all([this.provider.getNetwork(), this.contract.paused()]),
      this.rpcReadTimeoutMs,
      'Timed out while probing governance RPC readiness',
      {
        details: {
          upstream: 'chain-rpc',
          operation: 'checkReadiness',
        },
      },
    );

    if (Number(network.chainId) !== this.expectedChainId) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'RPC endpoint chain id does not match gateway configuration',
        {
          expectedChainId: this.expectedChainId,
          actualChainId: Number(network.chainId),
        },
      );
    }

    if (typeof paused !== 'boolean') {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Escrow contract readiness probe returned invalid data',
      );
    }
  }

  async getGovernanceStatus(): Promise<GovernanceStatusSnapshot> {
    try {
      const snapshot = await this.runChainRead(
        'getGovernanceStatus.snapshot',
        Promise.all([
          this.contract.paused(),
          this.contract.claimsPaused(),
          this.contract.oracleActive(),
          this.contract.oracleAddress(),
          this.contract.treasuryAddress(),
          this.contract.treasuryPayoutAddress(),
          this.contract.governanceApprovals(),
          this.contract.governanceTimelock(),
          this.contract.requiredApprovals(),
          this.recoveryContract.hasActiveUnpauseProposal(),
          this.recoveryContract.unpauseProposal(),
          this.contract.oracleUpdateCounter(),
          this.contract.treasuryPayoutAddressUpdateCounter(),
          this.contract.governanceEpoch(),
        ] as const),
      );
      const latestBlock = await this.runChainRead(
        'getGovernanceStatus.latestBlock',
        this.provider.getBlock('latest'),
      );
      const [
        paused,
        claimsPaused,
        oracleActive,
        oracleAddress,
        treasuryAddress,
        treasuryPayoutAddress,
        governanceApprovals,
        governanceTimelock,
        requiredApprovals,
        hasActiveUnpauseProposal,
        unpauseProposal,
        oracleUpdateCounter,
        treasuryPayoutAddressUpdateCounter,
        governanceEpoch,
      ] = snapshot;

      const chainTimeSeconds = BigInt(latestBlock?.timestamp ?? 0);

      const [activeOracleProposalIds, activeTreasuryPayoutReceiverProposalIds] =
        await this.runChainRead(
          'getGovernanceStatus.activeProposals',
          Promise.all([
            collectActiveProposalIds(
              'oracleUpdate',
              oracleUpdateCounter,
              chainTimeSeconds,
              governanceEpoch,
              (proposalId) => this.contract.oracleUpdateProposals(proposalId),
              (proposalId) => this.contract.oracleUpdateProposalExpiresAt(proposalId),
              (proposalId) => this.contract.oracleUpdateProposalCancelled(proposalId),
            ),
            collectActiveProposalIds(
              'treasuryPayoutAddressUpdate',
              treasuryPayoutAddressUpdateCounter,
              chainTimeSeconds,
              governanceEpoch,
              (proposalId) => this.contract.treasuryPayoutAddressUpdateProposals(proposalId),
              (proposalId) =>
                this.contract.treasuryPayoutAddressUpdateProposalExpiresAt(proposalId),
              (proposalId) =>
                this.contract.treasuryPayoutAddressUpdateProposalCancelled(proposalId),
            ),
          ]),
        );

      return {
        paused,
        claimsPaused,
        oracleActive,
        oracleAddress,
        treasuryAddress,
        treasuryPayoutAddress,
        governanceApprovalsRequired: toSafeInteger(governanceApprovals, 'governanceApprovals'),
        governanceTimelockSeconds: toSafeInteger(governanceTimelock, 'governanceTimelock'),
        requiredAdminCount: toSafeInteger(requiredApprovals, 'requiredApprovals'),
        hasActiveUnpauseProposal,
        activeUnpauseApprovals: hasActiveUnpauseProposal
          ? toSafeInteger(unpauseProposal.approvalCount, 'unpauseProposal.approvalCount')
          : 0,
        activeOracleProposalIds,
        activeTreasuryPayoutReceiverProposalIds,
      };
    } catch (error) {
      if (error instanceof GatewayError) {
        throw error;
      }

      throw chainReadFailure('Failed to read governance status from chain', error);
    }
  }

  async getApprovalThreshold(): Promise<number> {
    try {
      return toSafeInteger(
        await this.runChainRead(
          'getApprovalThreshold',
          this.contract.governanceApprovals(),
          Math.min(this.rpcReadTimeoutMs, THRESHOLD_READ_TIMEOUT_MS),
        ),
        'governanceApprovals',
      );
    } catch (error) {
      throw chainReadFailure('Failed to read the governance approval threshold', error);
    }
  }

  async getUnpauseProposalState(): Promise<UnpauseProposalState> {
    try {
      const snapshot = this.recoveryContract.recoverySnapshot
        ? await this.runChainRead(
            'getUnpauseProposalState.snapshot',
            this.recoveryContract.recoverySnapshot(),
          )
        : null;
      const certified = Boolean(
        snapshot?.hasActive && !NO_CERTIFICATE.test(snapshot.certificateHash),
      );
      const [hasActiveProposal, proposal, ttl, epoch, certificate, protectionChanged] =
        await this.runChainRead(
          'getUnpauseProposalState',
          Promise.all([
            snapshot
              ? Promise.resolve(snapshot.hasActive)
              : this.recoveryContract.hasActiveUnpauseProposal(),
            snapshot ? Promise.resolve(snapshot.proposal) : this.recoveryContract.unpauseProposal(),
            this.contract.GOVERNANCE_PROPOSAL_TTL(),
            this.contract.governanceEpoch(),
            certified ? this.recoveryContract.clearanceCertificate?.() : undefined,
            snapshot?.hasActive
              ? this.recoveryContract.proposalProtectionChanged?.(
                  snapshot.proposal.scope,
                  snapshot.proposal.tradeId,
                )
              : undefined,
          ]),
        );
      if (certified && certificate?.proposalNonce !== proposal.proposalNonce) {
        throw new Error('The clearance certificate does not belong to the active proposal');
      }
      // Approval ends when the proposal or its clearance certificate expires, whichever is first.
      const proposalExpiry = proposal.createdAt + ttl;
      const expiry =
        certificate && certificate.expiresAt < proposalExpiry
          ? certificate.expiresAt
          : proposalExpiry;

      return {
        hasActiveProposal,
        superseded: hasActiveProposal && (proposal.epoch !== epoch || protectionChanged === true),
        ...(hasActiveProposal && snapshot
          ? {
              proposalHash: snapshot.proposalHash,
              clearanceCertificateHash: snapshot.certificateHash,
            }
          : {}),
        ...(hasActiveProposal ? { proposer: proposal.proposer } : {}),
        proposalNonce: hasActiveProposal ? proposal.proposalNonce.toString() : null,
        expiresAt: hasActiveProposal
          ? new Date(toSafeInteger(expiry, 'unpauseProposal.expiresAt') * 1000).toISOString()
          : null,
        approvalCount: hasActiveProposal
          ? toSafeInteger(proposal.approvalCount, 'unpauseProposal.approvalCount')
          : 0,
        executed: proposal.executed,
        scope: hasActiveProposal ? (PAUSE_SCOPES[Number(proposal.scope)] ?? null) : null,
        tradeId: hasActiveProposal ? proposal.tradeId.toString() : null,
        incidentRef: hasActiveProposal ? proposal.incidentRef : null,
      };
    } catch (error) {
      throw chainReadFailure('Failed to read unpause proposal state', error);
    }
  }

  async getOracleProposalState(proposalId: number): Promise<GovernanceProposalState | null> {
    try {
      const counter = toSafeInteger(
        await this.runChainRead(
          'getOracleProposalState.counter',
          this.contract.oracleUpdateCounter(),
        ),
        'oracleUpdateCounter',
      );
      if (proposalId < 0 || proposalId >= counter) {
        return null;
      }

      const [proposal, expiresAt, cancelled, epoch] = await this.runChainRead(
        'getOracleProposalState.proposal',
        Promise.all([
          this.contract.oracleUpdateProposals(BigInt(proposalId)),
          this.contract.oracleUpdateProposalExpiresAt(BigInt(proposalId)),
          this.contract.oracleUpdateProposalCancelled(BigInt(proposalId)),
          this.contract.governanceEpoch(),
        ]),
      );

      if (proposal.createdAt <= 0n) {
        return null;
      }

      const expirySeconds = toSafeInteger(expiresAt, 'oracleUpdateProposalExpiresAt');
      return {
        proposalId,
        approvalCount: toSafeInteger(proposal.approvalCount, 'oracleUpdateProposal.approvalCount'),
        executed: proposal.executed,
        cancelled,
        proposer: proposal.proposer,
        expiresAt: new Date(expirySeconds * 1000).toISOString(),
        expired: expirySeconds < Math.floor(Date.now() / 1000),
        superseded: proposal.epoch !== epoch,
        etaSeconds: toSafeInteger(proposal.eta, 'oracleUpdateProposal.eta'),
        targetAddress: proposal.newOracle,
      };
    } catch (error) {
      throw chainReadFailure('Failed to read oracle proposal state', error, { proposalId });
    }
  }

  async getTreasuryPayoutReceiverProposalState(
    proposalId: number,
  ): Promise<GovernanceProposalState | null> {
    try {
      const counter = toSafeInteger(
        await this.runChainRead(
          'getTreasuryPayoutReceiverProposalState.counter',
          this.contract.treasuryPayoutAddressUpdateCounter(),
        ),
        'treasuryPayoutAddressUpdateCounter',
      );
      if (proposalId < 0 || proposalId >= counter) {
        return null;
      }

      const [proposal, expiresAt, cancelled, epoch] = await this.runChainRead(
        'getTreasuryPayoutReceiverProposalState.proposal',
        Promise.all([
          this.contract.treasuryPayoutAddressUpdateProposals(BigInt(proposalId)),
          this.contract.treasuryPayoutAddressUpdateProposalExpiresAt(BigInt(proposalId)),
          this.contract.treasuryPayoutAddressUpdateProposalCancelled(BigInt(proposalId)),
          this.contract.governanceEpoch(),
        ]),
      );

      if (proposal.createdAt <= 0n) {
        return null;
      }

      const expirySeconds = toSafeInteger(
        expiresAt,
        'treasuryPayoutAddressUpdateProposalExpiresAt',
      );
      return {
        proposalId,
        approvalCount: toSafeInteger(
          proposal.approvalCount,
          'treasuryPayoutAddressUpdateProposal.approvalCount',
        ),
        executed: proposal.executed,
        cancelled,
        proposer: proposal.proposer,
        expiresAt: new Date(expirySeconds * 1000).toISOString(),
        expired: expirySeconds < Math.floor(Date.now() / 1000),
        superseded: proposal.epoch !== epoch,
        etaSeconds: toSafeInteger(proposal.eta, 'treasuryPayoutAddressUpdateProposal.eta'),
        targetAddress: proposal.newPayoutReceiver,
      };
    } catch (error) {
      throw chainReadFailure('Failed to read treasury payout receiver proposal state', error, {
        proposalId,
      });
    }
  }

  async getTreasuryClaimableBalance(): Promise<bigint> {
    try {
      const treasuryAddress = await this.runChainRead(
        'getTreasuryClaimableBalance.address',
        this.contract.treasuryAddress(),
      );
      return await this.runChainRead(
        'getTreasuryClaimableBalance.balance',
        this.contract.claimableUsdc(treasuryAddress),
      );
    } catch (error) {
      throw chainReadFailure('Failed to read treasury claimable balance', error);
    }
  }

  async hasApprovedUnpause(walletAddress: string): Promise<boolean> {
    try {
      return await this.runChainRead(
        'hasApprovedUnpause',
        this.recoveryContract.unpauseHasApproved(walletAddress),
      );
    } catch (error) {
      throw chainReadFailure('Failed to read unpause approval state', error, { walletAddress });
    }
  }

  async hasApprovedOracleProposal(proposalId: number, walletAddress: string): Promise<boolean> {
    try {
      return await this.runChainRead(
        'hasApprovedOracleProposal',
        this.contract.oracleUpdateHasApproved(BigInt(proposalId), walletAddress),
      );
    } catch (error) {
      throw chainReadFailure('Failed to read oracle approval state', error, {
        proposalId,
        walletAddress,
      });
    }
  }

  async hasApprovedTreasuryPayoutReceiverProposal(
    proposalId: number,
    walletAddress: string,
  ): Promise<boolean> {
    try {
      return await this.runChainRead(
        'hasApprovedTreasuryPayoutReceiverProposal',
        this.contract.treasuryPayoutAddressUpdateHasApproved(BigInt(proposalId), walletAddress),
      );
    } catch (error) {
      throw chainReadFailure('Failed to read treasury payout receiver approval state', error, {
        proposalId,
        walletAddress,
      });
    }
  }

  private async runChainRead<T>(
    operation: string,
    promise: Promise<T>,
    timeoutMs = this.rpcReadTimeoutMs,
  ): Promise<T> {
    return withTimeout(promise, timeoutMs, 'Timed out while reading governance state from chain', {
      details: {
        upstream: 'chain-rpc',
        operation,
      },
    });
  }
}

export { createGovernanceStatusService } from './governanceStatusFactory';
