import { treasurySweepBatchReference } from '@agroasys/sdk';
import { CallerSafeError } from '@agroasys/shared-http';
import { config } from '../config';
import {
  findOrderV2Sweep,
  getSweepBatchDetail,
  getTreasuryClaimEventByBatchId,
  getTreasuryClaimEventByTxHash,
  listSweepBatchEntryLogAddresses,
  recordSweepBatchExecution,
  withSweepRebinding,
} from '../database/queries';
import { IndexerClient } from '../indexer/client';
import { SweepBatch } from '../types';
import { assertBatchExecutionMatchable } from './accountingPolicy';
import {
  FinalizedTransactionVerifier,
  createTreasurySweepWitnesses,
  type TreasuryFinalizedEvidence,
} from './finalizedTransaction';
import { verifyOrderV2Sweep } from './orderV2Sweep';
import { verifyTreasuryClaimLog } from './treasuryClaimLog';

type ClaimTransactionVerifier = Pick<FinalizedTransactionVerifier, 'verify'>;
type FinalizedClaim = Extract<
  Awaited<ReturnType<ClaimTransactionVerifier['verify']>>,
  { finalized: true }
>;
interface MatchRequest {
  batchId: number;
  txHash: string;
  actor: string;
  metadata?: Record<string, unknown>;
  exactPreparation?: Record<string, unknown>;
}
interface MatchedSweep {
  batch: SweepBatch;
  evidence: TreasuryFinalizedEvidence;
}

interface SweepExecutionMatcherDeps {
  indexerClient?: Pick<IndexerClient, 'fetchTreasuryClaimEventByTxHash'>;
  claimVerifier?: ClaimTransactionVerifier;
  orderV2Verifier?: ClaimTransactionVerifier;
}

function configuredWitnesses() {
  return createTreasurySweepWitnesses(
    [config.rpcUrl, ...config.rpcFallbackUrls].filter((url): url is string => Boolean(url)),
  );
}

/** Without an order escrow V2 in the configuration it proves nothing. */
export function createOrderV2SweepVerifier(
  witnesses = configuredWitnesses(),
): FinalizedTransactionVerifier {
  return new FinalizedTransactionVerifier({
    witnesses,
    rail:
      config.orderEscrowV2 && config.chainId && config.usdcAddress
        ? {
            chainId: config.chainId,
            escrowAddress: config.orderEscrowV2.escrowAddress,
            usdcAddress: config.usdcAddress,
            protocol: 'order_v2',
          }
        : null,
  });
}

export class SweepExecutionMatcherService {
  private readonly indexerClient: Pick<IndexerClient, 'fetchTreasuryClaimEventByTxHash'>;
  private readonly claimVerifier: ClaimTransactionVerifier;
  private readonly orderV2Verifier: ClaimTransactionVerifier;

  constructor(deps?: SweepExecutionMatcherDeps) {
    this.indexerClient = deps?.indexerClient ?? new IndexerClient(config.indexerGraphqlUrl);
    const witnesses = configuredWitnesses();
    this.orderV2Verifier = deps?.orderV2Verifier ?? createOrderV2SweepVerifier(witnesses);
    this.claimVerifier =
      deps?.claimVerifier ??
      new FinalizedTransactionVerifier({
        witnesses,
        rail:
          config.chainId && config.escrowAddress && config.usdcAddress
            ? {
                chainId: config.chainId,
                escrowAddress: config.escrowAddress,
                usdcAddress: config.usdcAddress,
              }
            : null,
      });
  }

  async matchApprovedBatch(params: MatchRequest): Promise<SweepBatch> {
    return (await this.verifyAndMatch(params)).batch;
  }

  async revalidateMatchedBatch(batchId: number): Promise<TreasuryFinalizedEvidence> {
    const detail = await getSweepBatchDetail(batchId);
    if (
      !detail ||
      !['EXECUTED', 'HANDED_OFF', 'CLOSED'].includes(detail.batch.status) ||
      !detail.batch.matched_sweep_tx_hash
    )
      throw new Error('Original executed sweep evidence is required for progression');
    return (
      await this.verifyAndMatch({
        batchId,
        txHash: detail.batch.matched_sweep_tx_hash,
        actor: 'chain-revalidation',
      })
    ).evidence;
  }

  private async verifyAndMatch(params: MatchRequest): Promise<MatchedSweep> {
    const detail = await getSweepBatchDetail(params.batchId);
    if (!detail) {
      throw new CallerSafeError('Sweep batch not found');
    }

    const normalizedTxHash = params.txHash.trim().toLowerCase();
    const existingClaimEvent = await getTreasuryClaimEventByBatchId(params.batchId);
    if (existingClaimEvent) {
      if (existingClaimEvent.tx_hash.toLowerCase() !== normalizedTxHash) {
        throw new CallerSafeError(
          'Sweep batch is already matched to a different treasury claim tx',
        );
      }

      // A claim bound by a match whose transition never committed is finished
      // below rather than reported as done with the batch still APPROVED.
      if (!['APPROVED', 'EXECUTED', 'HANDED_OFF', 'CLOSED'].includes(detail.batch.status))
        throw new Error('Previously matched sweep has an incompatible accounting state');
    }

    const previouslyExecuted =
      existingClaimEvent !== null &&
      existingClaimEvent !== undefined &&
      detail.batch.status !== 'APPROVED';
    // The claim can only have come from the escrow that accrued the fees the
    // batch sweeps, so the batch's own entries name the expected emitter.
    const emitters = await listSweepBatchEntryLogAddresses(params.batchId);
    const [emitter] = emitters;
    if (config.orderEscrowV2 && emitters.includes(config.orderEscrowV2.escrowAddress)) {
      if (emitters.length !== 1)
        throw new CallerSafeError('Sweep batch entries come from more than one escrow');
      return this.matchOrderV2Sweep(
        { ...params, txHash: normalizedTxHash },
        detail,
        previouslyExecuted,
      );
    }
    const persistedClaimEvent =
      existingClaimEvent ?? (await getTreasuryClaimEventByTxHash(normalizedTxHash));
    const observedClaimEvent = persistedClaimEvent
      ? {
          id: persistedClaimEvent.source_event_id,
          eventName: 'TreasuryClaimed' as const,
          txHash: persistedClaimEvent.tx_hash,
          blockNumber: persistedClaimEvent.block_number,
          timestamp: persistedClaimEvent.observed_at,
          claimAmount: persistedClaimEvent.amount_raw,
          treasuryIdentity: persistedClaimEvent.treasury_identity,
          payoutReceiver: persistedClaimEvent.payout_receiver,
          triggeredBy: persistedClaimEvent.triggered_by,
        }
      : await this.indexerClient.fetchTreasuryClaimEventByTxHash(normalizedTxHash);
    if (!observedClaimEvent) {
      throw new CallerSafeError(
        'No authoritative TreasuryClaimed event was found for the supplied tx hash',
      );
    }

    // Everything below is checked against this event, so it has to be the one
    // the caller asked about and not whatever the indexer returned.
    if (observedClaimEvent.txHash.trim().toLowerCase() !== normalizedTxHash) {
      throw new CallerSafeError(
        'Indexed TreasuryClaimed event does not belong to the supplied tx hash',
      );
    }

    assertBatchExecutionMatchable({
      batchStatus: detail.batch.status,
      verificationOnly: previouslyExecuted,
      payoutReceiverAddress: detail.batch.payout_receiver_address,
      assetSymbol: detail.batch.asset_symbol,
      expectedTotalRaw: detail.batch.expected_total_raw,
      allocatedTotalRaw: detail.totals.allocatedAmountRaw,
      observedTxHash: observedClaimEvent.txHash,
      observedPayoutReceiver: observedClaimEvent.payoutReceiver,
      observedAmountRaw: observedClaimEvent.claimAmount,
    });

    if (emitters.length !== 1 || !emitter) {
      throw new CallerSafeError(
        'Sweep batch entries do not resolve to a single settlement emitter, so the claim log cannot be bound to the batch',
      );
    }

    // WP-4 B-08. The indexer is a copy of the chain, not the chain. A claim it
    // read from a block that has since been reorganized away would otherwise
    // mark the batch executed against a sweep that never happened.
    const claimVerdict = await requireFinalized(
      this.claimVerifier,
      normalizedTxHash,
      Number(observedClaimEvent.blockNumber),
      'TreasuryClaimed',
    );

    // A finalized receipt proves a transaction landed, not that it was this
    // claim. The event itself is decoded from the receipt and must agree.
    if (emitter.toLowerCase() !== claimVerdict.escrowAddress)
      throw new Error(
        'Sweep batch entries differ from the independently verified settlement escrow',
      );
    const expectedBatchReference = treasurySweepBatchReference(
      params.batchId,
      detail.batch.batch_key,
    );
    const exactPreparation = previouslyExecuted
      ? (detail.batch.metadata.exactSweepPreparation as Record<string, unknown> | undefined)
      : params.exactPreparation;
    const emergency = exactPreparation?.emergencyExecution;
    let emergencyExecution: { registry: string; administrator: string } | undefined;
    if (emergency !== undefined) {
      if (
        typeof emergency !== 'object' ||
        emergency === null ||
        !('registry' in emergency) ||
        typeof emergency.registry !== 'string' ||
        !('administrator' in emergency) ||
        typeof emergency.administrator !== 'string'
      ) {
        throw new CallerSafeError('Emergency Treasury preparation has invalid execution evidence');
      }
      emergencyExecution = { registry: emergency.registry, administrator: emergency.administrator };
    }
    const claimLog = verifyTreasuryClaimLog({
      logs: claimVerdict.logs,
      emitter,
      tokenAddress: claimVerdict.tokenAddress,
      treasuryIdentity: claimVerdict.treasuryIdentity,
      expectedBatchReference,
      emergencyExecution,
      expected: {
        treasuryIdentity: observedClaimEvent.treasuryIdentity,
        payoutReceiver: observedClaimEvent.payoutReceiver,
        amountRaw: observedClaimEvent.claimAmount,
        triggeredBy: observedClaimEvent.triggeredBy,
      },
    });
    if (!claimLog.matched) {
      throw new CallerSafeError(
        `TreasuryClaimed transaction does not prove this claim: ${claimLog.detail}`,
      );
    }

    if (claimLog.exactBatch)
      requirePreparedSweep(
        detail.batch,
        exactPreparation,
        expectedBatchReference,
        normalizedTxHash,
        claimVerdict,
      );
    const recorded = requireSameRecordedEvidence(
      detail.batch,
      previouslyExecuted,
      normalizedTxHash,
      claimVerdict,
    );
    if (previouslyExecuted)
      return { batch: detail.batch, evidence: claimVerdict.finalizedEvidence };

    const batch = await recordSweepBatchExecution({
      finalizedEvidence: claimVerdict.finalizedEvidence,
      claim: {
        sourceEventId: observedClaimEvent.id,
        matchedSweepBatchId: params.batchId,
        txHash: observedClaimEvent.txHash,
        blockNumber: observedClaimEvent.blockNumber,
        observedAt: observedClaimEvent.timestamp,
        treasuryIdentity: observedClaimEvent.treasuryIdentity,
        payoutReceiver: observedClaimEvent.payoutReceiver,
        amountRaw: observedClaimEvent.claimAmount,
        triggeredBy: observedClaimEvent.triggeredBy ?? claimLog.claim.triggeredBy,
      },
      actor: params.actor,
      metadata: {
        ...(params.metadata ?? {}),
        settlementFinalizedEvidence: recorded ?? claimVerdict.finalizedEvidence,
        ...(claimLog.exactBatch ? { exactSweepPreparation: exactPreparation } : {}),
      },
    });
    return { batch, evidence: claimVerdict.finalizedEvidence };
  }
  /** A version 2 sweep always names its batch, so it is matched only with the preparation of the Gateway. */
  private async matchOrderV2Sweep(
    params: MatchRequest,
    detail: NonNullable<Awaited<ReturnType<typeof getSweepBatchDetail>>>,
    previouslyExecuted: boolean,
  ): Promise<MatchedSweep> {
    const batch = previouslyExecuted ? await withSweepRebinding(detail.batch) : detail.batch;
    const batchReference = treasurySweepBatchReference(params.batchId, batch.batch_key);
    const exactPreparation = previouslyExecuted
      ? (batch.metadata.exactSweepPreparation as Record<string, unknown> | undefined)
      : params.exactPreparation;
    const observed = await findOrderV2Sweep(batchReference, params.txHash);
    if (!observed)
      throw new CallerSafeError(
        'Treasury has not read this sweep from the finalized chain yet. Try again after the next ingestion',
      );
    if (observed.held)
      throw new CallerSafeError(
        'This withdrawal is held for custody and security, so its batch cannot move on',
      );
    assertBatchExecutionMatchable({
      batchStatus: batch.status,
      verificationOnly: previouslyExecuted,
      payoutReceiverAddress: batch.payout_receiver_address,
      assetSymbol: batch.asset_symbol,
      expectedTotalRaw: batch.expected_total_raw,
      allocatedTotalRaw: detail.totals.allocatedAmountRaw,
      observedTxHash: params.txHash,
      observedPayoutReceiver: observed.sweep_receiver,
      observedAmountRaw: observed.amount_raw,
    });
    const verdict = await requireFinalized(
      this.orderV2Verifier,
      params.txHash,
      observed.block_number,
      'TreasurySwept',
    );
    const refusal = verifyOrderV2Sweep(verdict, {
      batchReference,
      receiver: observed.sweep_receiver,
      amountRaw: observed.amount_raw,
    });
    if (refusal)
      throw new CallerSafeError(`TreasurySwept transaction does not prove this sweep: ${refusal}`);
    requirePreparedSweep(batch, exactPreparation, batchReference, params.txHash, verdict);
    requireSameEmergency(exactPreparation?.emergencyExecution, verdict);
    const recorded = requireSameRecordedEvidence(batch, previouslyExecuted, params.txHash, verdict);
    if (previouslyExecuted) return { batch, evidence: verdict.finalizedEvidence };

    return {
      batch: await recordSweepBatchExecution({
        finalizedEvidence: verdict.finalizedEvidence,
        claim: {
          sourceEventId: `order_v2:${observed.id}`,
          matchedSweepBatchId: params.batchId,
          txHash: params.txHash,
          blockNumber: observed.block_number,
          observedAt: observed.occurred_at,
          treasuryIdentity: verdict.treasuryIdentity,
          payoutReceiver: observed.sweep_receiver,
          amountRaw: observed.amount_raw,
          triggeredBy: verdict.call!.sender,
        },
        actor: params.actor,
        metadata: {
          ...(params.metadata ?? {}),
          settlementFinalizedEvidence: recorded ?? verdict.finalizedEvidence,
          exactSweepPreparation: exactPreparation,
        },
      }),
      evidence: verdict.finalizedEvidence,
    };
  }
}

async function requireFinalized(
  verifier: ClaimTransactionVerifier,
  txHash: string,
  blockNumber: number,
  eventName: string,
): Promise<FinalizedClaim> {
  const verdict = await verifier.verify(txHash, blockNumber);
  if (verdict.finalized) return verdict;
  const message = `${eventName} transaction is not finalized canonical evidence: ${verdict.detail}`;
  // An unanswered RPC carries provider text and is an outage, not a refusal.
  throw verdict.unavailable ? new Error(message) : new CallerSafeError(message);
}

/** The Gateway prepared exactly this transaction, and it ran after the batch was approved. */
function requirePreparedSweep(
  { approved_at: approvedAt }: SweepBatch,
  exactPreparation: Record<string, unknown> | undefined,
  batchReference: string,
  txHash: string,
  { blockHash, blockTimestamp }: FinalizedClaim,
): void {
  if (
    !exactPreparation ||
    exactPreparation.batchReference !== batchReference ||
    exactPreparation.transactionHash !== txHash ||
    exactPreparation.blockHash !== blockHash
  ) {
    throw new CallerSafeError(
      'Exact sweep has no matching Gateway preparation and requires incident reconciliation',
    );
  }
  if (
    !approvedAt ||
    blockTimestamp === undefined ||
    !Number.isSafeInteger(blockTimestamp) ||
    !(blockTimestamp >= Math.ceil(new Date(approvedAt).getTime() / 1000))
  ) {
    throw new CallerSafeError('Exact sweep must execute after the independent batch approval');
  }
}

/** An emergency withdrawal needs its own preparation, by the administrator who sent it. A normal one has none. */
function requireSameEmergency(prepared: unknown, { call }: FinalizedClaim): void {
  const { registry, administrator } = (prepared ?? {}) as {
    registry?: unknown;
    administrator?: unknown;
  };
  const expected = call?.emergencyRegistry
    ? [call.emergencyRegistry, call.sender]
    : [undefined, undefined];
  if (
    (prepared !== undefined) !== Boolean(call?.emergencyRegistry) ||
    registry !== expected[0] ||
    administrator !== expected[1]
  )
    throw new CallerSafeError(
      'The emergency execution of this sweep differs from its Gateway preparation',
    );
}

function requireSameRecordedEvidence(
  { metadata }: SweepBatch,
  previouslyExecuted: boolean,
  txHash: string,
  verdict: FinalizedClaim,
): Record<string, unknown> | undefined {
  const recorded = metadata.settlementFinalizedEvidence as Record<string, unknown> | undefined;
  if (
    (previouslyExecuted && !recorded) ||
    (recorded &&
      (recorded.policyVersion !== 'treasury_dual_rpc_finalized_v1' ||
        recorded.blockHash !== verdict.blockHash ||
        recorded.transactionHash !== txHash ||
        recorded.chainId !== verdict.finalizedEvidence.chainId))
  )
    throw new Error(
      'Original sweep finalized evidence requires governed reconciliation; it cannot be replaced',
    );
  return recorded;
}
