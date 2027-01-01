/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import type { GaslessFinalityEvidence } from './gaslessChainFinality';
import type { GaslessTransactionOutcomeStatus } from './gaslessTransactionOutcomeStore';

interface Outcome {
  transactionHash: string;
  observedHash: string | null;
  chainId: string;
  operation: string;
  status: GaslessTransactionOutcomeStatus;
  failureCode: string | null;
  blockNumber: string | null;
  blockHash: string | null;
  proof: GaslessFinalityEvidence | null;
  observedAt: Date;
}
interface Delivery {
  eventId: string;
  status: string;
  attemptCount: number;
  lastAttemptedAt: Date | null;
  deliveredAt: Date | null;
}

const hash = /^0x[0-9a-f]{64}$/i;
const height = /^(0|[1-9]\d{0,77})$/;
export function recordedFinality(row: Outcome) {
  if (row.failureCode === 'FINALIZED_BLOCK_ORPHANED') return 'orphaned';
  const proof = row.proof;
  if (
    !proof ||
    !['confirmed', 'reverted'].includes(row.status) ||
    proof.policyVersion !== 'gasless_dual_rpc_finalized_v1' ||
    !Array.isArray(proof.rpcWitnesses) ||
    proof.rpcWitnesses.length !== 2 ||
    !proof.rpcWitnesses.every((w) => typeof w === 'string' && hash.test(w)) ||
    new Set(proof.rpcWitnesses.map((w) => w.toLowerCase())).size !== 2 ||
    proof.chainId !== row.chainId ||
    !height.test(row.chainId) ||
    !hash.test(row.transactionHash) ||
    proof.transactionHash !== row.transactionHash.toLowerCase() ||
    (row.observedHash && row.observedHash.toLowerCase() !== proof.transactionHash) ||
    !row.blockHash ||
    !hash.test(row.blockHash) ||
    proof.blockHash !== row.blockHash.toLowerCase() ||
    !row.blockNumber ||
    !height.test(row.blockNumber) ||
    proof.blockNumber !== row.blockNumber ||
    typeof proof.finalizedBlockNumber !== 'string' ||
    !height.test(proof.finalizedBlockNumber) ||
    BigInt(proof.finalizedBlockNumber) < BigInt(row.blockNumber) ||
    typeof proof.finalizedBlockHash !== 'string' ||
    !hash.test(proof.finalizedBlockHash) ||
    (proof.finalizedBlockNumber === row.blockNumber && proof.finalizedBlockHash !== proof.blockHash)
  )
    return 'unknown';
  return 'finalized';
}

const limit = 25;
export function createInvestigationReader(pool: Pick<Pool, 'query'>) {
  return async (handoffId: string, chainId?: string) => {
    const [outcomes, callbacks] = await Promise.allSettled([
      pool.query<Outcome>(
        `SELECT transaction_hash AS "transactionHash", observed_transaction_hash AS "observedHash",
        chain_id::text AS "chainId", operation, outcome_status AS status, failure_code AS "failureCode",
        block_number::text AS "blockNumber", block_hash AS "blockHash", finality_evidence AS proof,
        updated_at AS "observedAt" FROM gasless_transaction_outcomes
        WHERE resource_type='settlement_handoff' AND resource_id=$1
        ORDER BY updated_at DESC, transaction_hash LIMIT $2`,
        [handoffId, limit + 1],
      ),
      pool.query<Delivery>(
        `SELECT event_id AS "eventId", status, attempt_count AS "attemptCount",
        last_attempted_at AS "lastAttemptedAt", delivered_at AS "deliveredAt"
        FROM settlement_callback_deliveries WHERE handoff_id=$1
        ORDER BY updated_at DESC, delivery_id LIMIT $2`,
        [handoffId, limit + 1],
      ),
    ]);
    return {
      handoffId,
      attempts:
        outcomes.status === 'fulfilled'
          ? outcomes.value.rows.slice(0, limit).map((row) => ({
              transactionHash: row.transactionHash,
              observedHash: row.observedHash,
              chainId: row.chainId,
              operation: row.operation,
              status: row.status,
              blockNumber: row.blockNumber,
              observedAt: row.observedAt.toISOString(),
              finality:
                chainId && row.chainId !== chainId ? ('unknown' as const) : recordedFinality(row),
            }))
          : null,
      attemptsTruncated: outcomes.status === 'fulfilled' && outcomes.value.rows.length > limit,
      deliveries:
        callbacks.status === 'fulfilled'
          ? callbacks.value.rows.slice(0, limit).map((row) => ({
              eventId: row.eventId,
              status: row.status,
              attemptCount: row.attemptCount,
              lastAttemptedAt: row.lastAttemptedAt?.toISOString() ?? null,
              deliveredAt: row.deliveredAt?.toISOString() ?? null,
            }))
          : null,
      deliveriesTruncated: callbacks.status === 'fulfilled' && callbacks.value.rows.length > limit,
    };
  };
}
export type InvestigationReader = ReturnType<typeof createInvestigationReader>;
