/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { AgroasysEscrow__factory, OrderEscrowV2__factory } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { EventFragment, Interface, ZeroAddress } from 'ethers';
import type { Pool } from 'pg';
import type { GatewayConfig } from '../config/env';
import { Logger } from '../logging/logger';
import { appendAuditLogEntry, type AuditLogEntry } from './auditLogStore';
import { verifyObservedGovernanceTransaction } from './governanceDirectSignMonitoring';
import type { GovernanceObservedTransaction } from './governanceMutationTypes';
import { classifyExactSweepActivity } from './treasuryPreparationEvidence';
import { configuredSweepRails, isMissingGetter, requireRailCode } from './treasurySweepRail';
import type { GovernancePreparedSigningPayload } from './governanceStore';
import {
  classifyReviewedRegistryProtection,
  isRegistryProtectionTransaction,
} from './governanceRegistryProtection';

type GovernanceScanFailureReason =
  | 'START_BLOCK_NOT_FINALIZED'
  | 'CHAIN_OR_FINALITY_UNVERIFIED'
  | 'CURSOR_NON_CANONICAL'
  | 'REGISTRY_CONFIGURATION_MISSING'
  | 'REGISTRY_MISMATCH'
  | 'FINALIZED_RANGE_UNVERIFIED';

export class GovernanceScanError extends Error {
  constructor(
    readonly reason: GovernanceScanFailureReason,
    message: string,
  ) {
    super(message);
  }
}

export function reportGovernanceScanFailure(
  message: string,
  requestId?: string,
  error?: unknown,
): void {
  Logger.error(message, {
    eventType: 'governance.activity_scan_failed',
    requestId,
    reason: error instanceof GovernanceScanError ? error.reason : 'SCAN_FAILED',
  });
}

const abi = AgroasysEscrow__factory.createInterface();
const eventNames = [
  'Paused',
  'Unpaused',
  'ClaimsPaused',
  'ClaimsUnpaused',
  'TradePaused',
  'TradeUnpaused',
  'UnpauseProposed',
  'UnpauseProposalBound',
  'UnpauseApproved',
  'UnpauseProposalCancelled',
  'OracleDisabledEmergency',
  'OracleUpdateProposed',
  'OracleUpdateApproved',
  'OracleUpdated',
  'OracleUpdateProposalExpiredCancelled',
  'AdminChangeProposed',
  'AdminChangeApproved',
  'AdminChangeExecuted',
  'AdminChangeProposalCancelled',
  'RelayerUpdated',
  'TreasuryPayoutAddressUpdateProposed',
  'TreasuryPayoutAddressUpdateApproved',
  'TreasuryPayoutAddressUpdated',
  'TreasuryPayoutAddressUpdateProposalExpiredCancelled',
  'TreasuryClaimed',
  'TreasurySweepExecuted',
  'DisputeSolutionProposed',
  'DisputeApproved',
  'DisputeFinalized',
  'DisputeProposalExpiredCancelled',
] as const;
/**
 * Dispute actions are signed through the admin SDK and are not yet recorded as gateway
 * governance actions (#1030). Until they are, an unrecorded transaction whose
 * events are all dispute events is kept in the audit log as unrecorded dispute activity,
 * not raised as a critical unmatched-activity incident.
 */
const disputeEventNames = [
  'DisputeSolutionProposed',
  'DisputeApproved',
  'DisputeFinalized',
  'DisputeProposalExpiredCancelled',
] as const;
const disputeTopics = new Set(disputeEventNames.map((name) => abi.getEvent(name).topicHash));
const escrowTopics = new Set(
  eventNames.map((name) => {
    const event = abi.getEvent(name);
    if (!event) throw new Error(`Missing privileged activity event in the escrow ABI: ${name}`);
    return event.topicHash;
  }),
);
const registryAbi = new Interface([
  'function recoveryRegistry() view returns (address)',
  'function escrow() view returns (address)',
  'event ProtectionAdvanced(uint8 indexed scope, uint256 indexed tradeId, uint256 generation)',
  'event ReconciliationContained(uint256 indexed tradeId, bytes32 indexed incidentRef, uint256 episode, uint256 generation, bytes32 incidentCommitment)',
  'event ReconciliationClearanceBound(uint256 indexed proposalNonce, bytes32 indexed certificateHash)',
  'event EmergencyTreasurySweepApproved(bytes32 indexed batchReference, bytes32 indexed intentHash, address indexed administrator, uint256 approvalCount)',
]);
const emergencyApprovalEvent = registryAbi.getEvent('EmergencyTreasurySweepApproved')!;
const allRegistryTopics = new Set(
  registryAbi.fragments.filter(EventFragment.isFragment).map((event) => event.topicHash),
);
/**
 * What the monitor watches on each version. Version 2 takes its roles from the version 1 escrow, whose own scan sees
 * their changes. Here it watches what moves its fees, or agrees to it.
 */
const watched = {
  escrow_v1: {
    escrowTopics,
    registryTopics: allRegistryTopics,
    sweepTopic: abi.getEvent('TreasurySweepExecuted').topicHash,
  },
  order_v2: (() => {
    const sweepTopic = OrderEscrowV2__factory.createInterface().getEvent('TreasurySwept').topicHash;
    return {
      escrowTopics: new Set([sweepTopic]),
      registryTopics: new Set([emergencyApprovalEvent.topicHash]),
      sweepTopic,
    };
  })(),
};

async function findRecoveryRegistry(
  provider: ReturnType<typeof createManagedRpcProvider>,
  address: string,
  blockTag: number,
): Promise<string | null> {
  let result: string;
  try {
    result = await provider.call({
      to: address,
      data: registryAbi.encodeFunctionData('recoveryRegistry'),
      blockTag,
    });
  } catch (error) {
    if (isMissingGetter(error)) return null;
    throw error;
  }
  if (result === '0x') return null;

  const registry: string = registryAbi.decodeFunctionResult('recoveryRegistry', result)[0];
  const registryAddress = registry.toLowerCase();
  if (registryAddress === ZeroAddress || registryAddress === address) {
    throw new GovernanceScanError(
      'REGISTRY_MISMATCH',
      'Configured escrow returned an invalid recovery registry address',
    );
  }
  const ownerResult = await provider.call({
    to: registryAddress,
    data: registryAbi.encodeFunctionData('escrow'),
    blockTag,
  });
  const owner: string = registryAbi.decodeFunctionResult('escrow', ownerResult)[0];
  if (owner.toLowerCase() !== address) {
    throw new GovernanceScanError(
      'REGISTRY_MISMATCH',
      'Recovery registry does not belong to the configured escrow',
    );
  }
  return registryAddress;
}

type RecordedAction = {
  actionId: string;
  signing: GovernancePreparedSigningPayload | null;
  errorCode: string | null;
};

export function classifyFinalizedGovernanceActivity(
  action: RecordedAction | undefined,
  transaction: GovernanceObservedTransaction,
  timestamp: number,
): 'unmatched' | 'intent_mismatch' | 'late_broadcast' | 'matched' {
  if (!action) return 'unmatched';
  if (!action.signing) return 'intent_mismatch';
  try {
    verifyObservedGovernanceTransaction(action.signing, transaction);
  } catch {
    return 'intent_mismatch';
  }
  if (
    action.errorCode?.startsWith('LATE_BROADCAST_') ||
    timestamp * 1000 >= Date.parse(action.signing.expiresAt)
  )
    return 'late_broadcast';
  return 'matched';
}

type Cursor = { last_block: string; last_block_hash: string };

export function createGovernanceActivityMonitor(
  pool: Pool,
  config: GatewayConfig,
  startBlock: number,
  protocol: keyof typeof watched = 'escrow_v1',
) {
  if (!Number.isSafeInteger(startBlock) || startBlock < 1) {
    throw new Error('Governance scan requires a positive safe starting block height');
  }
  const rail = configuredSweepRails(config).find((candidate) => candidate.protocol === protocol);
  if (!rail) throw new Error('Governance scan requires a configured escrow');
  const address = rail.escrowAddress.toLowerCase();
  const { escrowTopics, registryTopics, sweepTopic } = watched[protocol];
  const chainId = config.chainId;
  const scope = [chainId, address];
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId,
    stallTimeoutMs: config.rpcReadTimeoutMs,
    quorum: config.rpcQuorum,
  });

  return async function scanFinalizedGovernanceActivity() {
    const cursorResult = await pool.query<Cursor>(
      'SELECT last_block, last_block_hash FROM governance_activity_cursor WHERE chain_id = $1 AND escrow_address = $2',
      scope,
    );
    const cursor = cursorResult.rows[0];
    const previous = cursor ? Number(cursor.last_block) : startBlock - 1;
    const [network, finalized, anchor] = await Promise.all([
      provider.getNetwork(),
      provider.getBlock('finalized'),
      cursor ? provider.getBlock(previous) : null,
    ]);
    if (Number(network.chainId) !== chainId || !finalized?.hash) {
      throw new GovernanceScanError(
        'CHAIN_OR_FINALITY_UNVERIFIED',
        'Finalized governance scan requires the configured chain and an RPC finalized block',
      );
    }
    if (
      cursor &&
      (anchor?.hash?.toLowerCase() !== cursor.last_block_hash || finalized.number < previous)
    ) {
      throw new GovernanceScanError(
        'CURSOR_NON_CANONICAL',
        'Finalized governance cursor lost canonicality; investigate before advancing',
      );
    }

    const fromBlock = previous + 1;
    if (fromBlock > finalized.number) {
      if (!cursor)
        throw new GovernanceScanError(
          'START_BLOCK_NOT_FINALIZED',
          'Governance scan start block has not reached finality',
        );
      return;
    }
    const toBlock = Math.min(finalized.number, fromBlock + 499);
    // The configuration says which registry to expect, so an empty RPC answer cannot silently drop
    // registry monitoring. The reviewed code of version 2 names its registry.
    if (protocol === 'escrow_v1' && config.governanceRecoveryRegistry === undefined) {
      throw new GovernanceScanError(
        'REGISTRY_CONFIGURATION_MISSING',
        "Finalized governance scan requires GATEWAY_GOVERNANCE_RECOVERY_REGISTRY ('none' for an escrow without a recovery registry)",
      );
    }
    await requireRailCode(provider, rail, toBlock);
    const [endBlock, registry] = await Promise.all([
      provider.getBlock(toBlock),
      findRecoveryRegistry(provider, address, toBlock),
    ]);
    if (!endBlock?.hash)
      throw new GovernanceScanError(
        'FINALIZED_RANGE_UNVERIFIED',
        'Finalized governance range block is unavailable',
      );
    if (
      protocol === 'escrow_v1' ? registry !== config.governanceRecoveryRegistry : registry === null
    ) {
      throw new GovernanceScanError(
        'REGISTRY_MISMATCH',
        protocol === 'escrow_v1'
          ? 'The escrow recovery registry on chain does not match GATEWAY_GOVERNANCE_RECOVERY_REGISTRY'
          : 'The order escrow returned no recovery registry',
      );
    }

    const logs = await provider.getLogs({
      address: registry ? [address, registry] : address,
      topics: [registry ? [...escrowTopics, ...registryTopics] : [...escrowTopics]],
      fromBlock,
      toBlock,
    });
    const byTransaction = new Map<string, typeof logs>();
    for (const log of logs) {
      const source = log.address.toLowerCase();
      const sourceTopics =
        source === address ? escrowTopics : source === registry ? registryTopics : undefined;
      if (
        !sourceTopics?.has(log.topics[0]) ||
        log.removed ||
        log.blockNumber < fromBlock ||
        log.blockNumber > toBlock
      )
        throw new Error('RPC returned a governance log outside the finalized scan range');
      const txHash = log.transactionHash.toLowerCase();
      const matching = byTransaction.get(txHash) ?? [];
      matching.push(log);
      byTransaction.set(txHash, matching);
    }

    const exceptions: (AuditLogEntry & {
      metadata: Record<string, unknown> & { blockHash: string; classification: string };
    })[] = [];
    for (const [hash, events] of byTransaction) {
      const position = events[0];
      if (!position) continue;
      const [transaction, receipt, block, recorded] = await Promise.all([
        provider.getTransaction(hash),
        provider.getTransactionReceipt(hash),
        provider.getBlock(position.blockNumber),
        pool.query<RecordedAction>(
          `SELECT action_id AS "actionId", prepared_signing_payload AS signing, error_code AS "errorCode"
           FROM governance_actions WHERE tx_hash = $1 AND chain_id = $2 LIMIT 2`,
          [hash, String(chainId)],
        ),
      ]);
      const blockHash = block?.hash?.toLowerCase();
      if (
        !block ||
        !blockHash ||
        !transaction ||
        transaction.hash.toLowerCase() !== hash ||
        transaction.blockHash?.toLowerCase() !== blockHash ||
        Number(transaction.chainId) !== chainId ||
        !receipt ||
        receipt.status !== 1 ||
        receipt.hash.toLowerCase() !== hash ||
        receipt.blockHash.toLowerCase() !== blockHash ||
        events.some(
          (event) =>
            event.blockHash.toLowerCase() !== blockHash ||
            !receipt.logs.some(
              (entry) =>
                entry.index === event.index &&
                entry.address.toLowerCase() === event.address.toLowerCase() &&
                entry.data === event.data &&
                entry.topics.join(',') === event.topics.join(','),
            ),
        )
      )
        throw new Error(
          'RPC could not substantiate an indexed governance log from its canonical receipt',
        );
      if (recorded.rows.length > 1) {
        throw new Error('One finalized governance transaction matches multiple action records');
      }
      // The configured escrow constructor emits the initial relayer assignment.
      if (
        transaction.to === null &&
        receipt.contractAddress?.toLowerCase() === address &&
        events.every((event) => event.topics[0] === abi.getEvent('RelayerUpdated')?.topicHash)
      )
        continue;
      const action = recorded.rows[0];
      const observed = {
        chainId,
        from: transaction.from,
        to: transaction.to,
        nonce: transaction.nonce,
        data: transaction.data,
        value: transaction.value.toString(),
        blockNumber: block.number,
      };
      const exactMarker = events.find(
        (event) => event.address.toLowerCase() === address && event.topics[0] === sweepTopic,
      );
      const approvalMarker = exactMarker
        ? undefined
        : events.find(
            (event) =>
              event.address.toLowerCase() === registry &&
              event.topics[0] === emergencyApprovalEvent.topicHash,
          );
      const approval =
        approvalMarker &&
        registryAbi.decodeEventLog(
          emergencyApprovalEvent,
          approvalMarker.data,
          approvalMarker.topics,
        );
      const batchReference = (exactMarker ?? approvalMarker)?.topics[1]?.toLowerCase();
      const classification = batchReference
        ? await classifyExactSweepActivity(
            pool,
            batchReference,
            observed,
            block.timestamp,
            approval
              ? {
                  intentHash: String(approval.intentHash).toLowerCase(),
                  signerWallet: String(approval.administrator).toLowerCase(),
                }
              : undefined,
          )
        : isRegistryProtectionTransaction(registry, observed)
          ? await classifyReviewedRegistryProtection(pool, address, observed, block.timestamp)
          : classifyFinalizedGovernanceActivity(action, observed, block.timestamp);
      if (classification === 'matched') continue;
      const unrecordedDispute =
        classification === 'unmatched' &&
        events.every((event) => disputeTopics.has(event.topics[0]));

      exceptions.push({
        eventType: unrecordedDispute
          ? 'governance.dispute_activity_unrecorded'
          : 'governance.activity_exception',
        route: '/governance/actions',
        method: 'OBSERVE',
        requestId: `governance-activity:${chainId}:${address}:${hash}`,
        actionId: action?.actionId ?? batchReference,
        actorWalletAddress: transaction.from?.toLowerCase(),
        status: 'exception',
        metadata: {
          classification,
          chainId,
          escrowAddress: address,
          transactionTarget: transaction.to?.toLowerCase() ?? null,
          transactionHash: hash,
          receiptStatus: receipt.status,
          nonce: transaction.nonce,
          blockHash,
          blockNumber: block.number,
          logs: events.map((event) => ({
            address: event.address.toLowerCase(),
            index: event.index,
            topics: event.topics,
            data: event.data,
          })),
        },
      });
    }

    const canonicalEnd = await provider.getBlock(toBlock);
    if (canonicalEnd?.hash?.toLowerCase() !== endBlock.hash.toLowerCase()) {
      throw new GovernanceScanError(
        'FINALIZED_RANGE_UNVERIFIED',
        'Finalized governance range changed while being scanned',
      );
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `INSERT INTO governance_activity_cursor (chain_id, escrow_address, last_block, last_block_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (chain_id, escrow_address) DO UPDATE
         SET last_block = EXCLUDED.last_block, last_block_hash = EXCLUDED.last_block_hash
         WHERE governance_activity_cursor.last_block = $5
           AND governance_activity_cursor.last_block_hash = $6`,
        [
          ...scope,
          toBlock,
          endBlock.hash.toLowerCase(),
          cursor?.last_block ?? null,
          cursor?.last_block_hash ?? null,
        ],
      );
      if (updated.rowCount === 1) {
        for (const entry of exceptions) {
          await appendAuditLogEntry(client, entry);
          if (entry.eventType === 'governance.activity_exception') {
            await client.query(
              `INSERT INTO governance_alert_outbox (request_id, block_hash, classification)
               VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
              [entry.requestId, entry.metadata.blockHash, entry.metadata.classification],
            );
          }
        }
      }
      await client.query('COMMIT');
      if (updated.rowCount !== 1) return;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    // Report only what is committed, so an alarm always has its audit record.
    for (const entry of exceptions) {
      if (entry.eventType === 'governance.dispute_activity_unrecorded') {
        Logger.warn('Finalized dispute activity has no recorded gateway action', {
          eventType: entry.eventType,
          requestId: entry.requestId,
          outcome: entry.metadata.classification,
        });
      }
    }
  };
}
