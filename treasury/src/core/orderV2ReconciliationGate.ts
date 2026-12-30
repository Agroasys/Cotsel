/** SPDX-License-Identifier: Apache-2.0 */
import type { KeyObject } from 'node:crypto';
import type { Pool } from 'pg';
import {
  verifyOrderRun,
  type OrderRunManifest,
  type OrderRunRow,
} from '@agroasys/shared-db/orderRunEvidence';
import { config } from '../config';
import { Logger } from '../utils/logger';
import type { TradeReconciliationGate } from './reconciliationGateTypes';

/**
 * How far the reviewed block may lie behind the clock, on top of the allowed age of a run. Finality and the indexer
 * need part of it. Without this limit a new signature would make an old view of the chain look fresh.
 */
const CHECKPOINT_LAG_SECONDS = 3_600;

type QueryReader = Pick<Pool, 'query'>;

/** The deployment that Treasury accounts for, and who may sign its reviews. */
export interface OrderV2Evidence {
  chainId: number;
  escrowAddress: string;
  codehash: string;
  publicKeys: ReadonlyMap<string, KeyObject>;
}

export function configuredOrderV2Evidence(): OrderV2Evidence | null {
  if (!config.orderEscrowV2 || !config.chainId) return null;
  return {
    chainId: config.chainId,
    escrowAddress: config.orderEscrowV2.escrowAddress,
    codehash: config.orderEscrowV2.codehash,
    publicKeys: config.reconciliationFindingPublicKeys,
  };
}

interface ReviewOptions {
  evidence: OrderV2Evidence | null;
  now: Date;
  maxAgeSeconds: number;
  maxRunningRunAgeSeconds: number;
  /** Only this run, for an export that began with it. */
  runKey?: string;
}
type ConsistentRead = <T>(read: (reader: QueryReader) => Promise<T>) => Promise<T>;

/** A signed review of the whole deployment, and why it may not be relied on. */
export interface OrderV2Review {
  runKey: string | null;
  /** Only when the signature, the key and the deployment are the expected ones. */
  manifest: OrderRunManifest | null;
  completedAt: Date | null;
  freshness: 'FRESH' | 'STALE' | 'MISSING';
  staleRunningRunCount: number;
  blockedReasons: string[];
}

const missingReview = (blockedReason: string): OrderV2Review => ({
  runKey: null,
  manifest: null,
  completedAt: null,
  freshness: 'MISSING',
  staleRunningRunCount: 0,
  blockedReasons: [blockedReason],
});

/**
 * The review and, for the named orders, the incidents that are open now. It reads its own tables in its own
 * transaction, so that a missing grant blocks version 2 only.
 */
async function readReview(
  orderKeys: string[],
  consistentRead: ConsistentRead,
  options: ReviewOptions,
): Promise<{ review: OrderV2Review; openIncidents: string[] }> {
  const { evidence } = options;
  if (!evidence)
    return { review: missingReview('Order escrow V2 is not configured'), openIncidents: [] };
  try {
    return await consistentRead(async (reader) => {
      // An incident can be opened after the run was signed.
      const open = await reader.query<{ order_key: string }>(
        `SELECT order_key FROM reconcile_order_containments
         WHERE chain_id = $1 AND escrow_address = $2 AND state <> 'RELEASED' AND order_key = ANY($3)`,
        [evidence.chainId, evidence.escrowAddress, orderKeys],
      );
      return {
        review: await judgeRun(reader, evidence, options),
        openIncidents: open.rows.map(({ order_key }) => order_key),
      };
    });
  } catch (error) {
    Logger.error('Order escrow V2 reconciliation evidence cannot be read', {
      errorCode: 'ORDER_V2_RECONCILIATION_UNREADABLE',
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      review: missingReview('Order escrow V2 reconciliation evidence cannot be read'),
      openIncidents: [],
    };
  }
}

async function judgeRun(
  reader: QueryReader,
  evidence: OrderV2Evidence,
  { now, maxAgeSeconds, maxRunningRunAgeSeconds, runKey: pinned }: ReviewOptions,
): Promise<OrderV2Review> {
  const { chainId, escrowAddress } = evidence;
  // The latest run decides, also when it is incomplete. An older complete run must not hide it.
  const latest = await reader.query<OrderRunRow>(
    `SELECT run_key, manifest, signature, key_id FROM reconcile_order_runs
     WHERE chain_id = $1 AND escrow_address = $2 AND status = 'COMPLETED' AND ($3::text IS NULL OR run_key = $3)
     ORDER BY finished_at DESC LIMIT 1`,
    [chainId, escrowAddress, pinned ?? null],
  );
  if (!latest.rows[0])
    return missingReview('No completed order escrow V2 reconciliation run is available');
  const stuck = await reader.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM reconcile_order_runs
     WHERE chain_id = $1 AND escrow_address = $2 AND status = 'RUNNING' AND started_at < $3`,
    [chainId, escrowAddress, new Date(now.getTime() - maxRunningRunAgeSeconds * 1000)],
  );

  const runKey = latest.rows[0].run_key;
  const verified = verifyOrderRun(latest.rows[0], evidence.publicKeys, evidence);
  if (!verified.ok)
    Logger.error('Order escrow V2 reconciliation evidence did not verify; payouts are blocked', {
      runKey,
      errorCode: 'RECONCILIATION_EVIDENCE_INVALID',
      reason: verified.reason,
    });
  const manifest = verified.ok ? verified.manifest : null;
  const completedAt = manifest ? new Date(manifest.completedAt) : null;
  const ageMs = completedAt ? now.getTime() - completedAt.getTime() : NaN;
  const fresh = ageMs >= 0 && ageMs <= maxAgeSeconds * 1000;
  const checkpointAgeMs = manifest ? now.getTime() - Date.parse(manifest.checkpointAt) : NaN;
  const currentView = checkpointAgeMs <= (maxAgeSeconds + CHECKPOINT_LAG_SECONDS) * 1000;
  // A new run over an old export would miss every order that the application recorded since.
  const exportAgeMs = manifest ? now.getTime() - Date.parse(manifest.fundingExport.cutoff) : NaN;
  const currentExport = exportAgeMs <= maxAgeSeconds * 1000;
  const staleRunningRunCount = stuck.rows[0].count;
  return {
    runKey,
    manifest,
    completedAt,
    freshness: fresh && currentView && currentExport ? 'FRESH' : 'STALE',
    staleRunningRunCount,
    blockedReasons: [
      ...(verified.ok
        ? []
        : [`Latest order escrow V2 run failed evidence verification: ${verified.reason}`]),
      ...(manifest && !fresh
        ? [`Latest order escrow V2 run is not from the last ${maxAgeSeconds} seconds`]
        : []),
      ...(manifest && !currentView
        ? ['Latest order escrow V2 run reviewed a block that is too old']
        : []),
      ...(manifest && !currentExport
        ? [
            `Latest order escrow V2 run used a funding export that is older than ${maxAgeSeconds} seconds`,
          ]
        : []),
      ...(manifest && !manifest.coverageComplete
        ? ['Latest order escrow V2 run found gaps between the chain and the indexer']
        : []),
      ...(staleRunningRunCount > 0
        ? [`An order escrow V2 run has remained RUNNING beyond ${maxRunningRunAgeSeconds} seconds`]
        : []),
    ],
  };
}

export const readOrderV2Review = async (
  consistentRead: ConsistentRead,
  options: ReviewOptions,
): Promise<OrderV2Review> => (await readReview([], consistentRead, options)).review;

/** Whether the signed review of the version 2 deployment clears each order. */
export async function assessOrders(
  orderKeys: string[],
  consistentRead: ConsistentRead,
  options: ReviewOptions,
): Promise<Map<string, TradeReconciliationGate>> {
  const { review, openIncidents } = await readReview(orderKeys, consistentRead, options);
  const { manifest } = review;
  const results = new Map(manifest?.orders.map(({ orderKey, result }) => [orderKey, result]));
  const contained = new Set([...(manifest?.containedOrders ?? []), ...openIncidents]);

  return new Map(
    orderKeys.map((orderKey) => {
      const result = results.get(orderKey);
      const incident = contained.has(orderKey);
      const blockedReasons = [
        ...review.blockedReasons,
        ...(incident ? ['The order has an open reconciliation incident'] : []),
        ...(manifest && result !== 'reconciled'
          ? [`The latest order escrow V2 run did not reconcile this order: ${result ?? 'not_seen'}`]
          : []),
      ];
      const undecided = !review.blockedReasons.length && !incident && result !== 'not_reconciled';
      return [
        orderKey,
        {
          tradeId: orderKey,
          status: !blockedReasons.length ? 'CLEAR' : undecided ? 'UNKNOWN' : 'BLOCKED',
          runKey: review.runKey,
          driftCount: incident ? 1 : 0,
          freshness: review.freshness,
          completedAt: review.completedAt,
          staleRunningRunCount: review.staleRunningRunCount,
          coverageFromBlock: manifest?.deploymentBlock ?? null,
          coverageToBlock: manifest?.checkpoint.number ?? null,
          coverageComplete: manifest?.coverageComplete ?? null,
          blockedReasons,
          ...(options.evidence ? { escrowAddress: options.evidence.escrowAddress } : {}),
        },
      ];
    }),
  );
}
