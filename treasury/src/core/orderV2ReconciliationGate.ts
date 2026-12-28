/** SPDX-License-Identifier: Apache-2.0 */
import type { KeyObject } from 'node:crypto';
import type { Pool } from 'pg';
import { verifyOrderRun, type OrderRunRow } from '@agroasys/shared-db/orderRunEvidence';
import { config } from '../config';
import { Logger } from '../utils/logger';
import type { TradeReconciliationGate } from './reconciliationGate';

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

/** The ledger names a version 2 order by its 32-byte key. A version 1 trade id is a decimal number. */
export const isOrderKey = (tradeId: string) => /^0x[0-9a-f]{64}$/.test(tradeId);

/**
 * Whether the latest signed review of the version 2 deployment clears each order. It reads its own tables in its
 * own transaction, so that a missing grant blocks version 2 only.
 */
export async function assessOrders(
  orderKeys: string[],
  consistentRead: <T>(read: (reader: QueryReader) => Promise<T>) => Promise<T>,
  options: {
    evidence: OrderV2Evidence | null;
    now: Date;
    maxAgeSeconds: number;
    maxRunningRunAgeSeconds: number;
  },
): Promise<Map<string, TradeReconciliationGate>> {
  const { evidence } = options;
  const sameForAll = (blockedReason: string) =>
    new Map(
      orderKeys.map((orderKey) => [
        orderKey,
        {
          tradeId: orderKey,
          status: 'BLOCKED' as const,
          runKey: null,
          driftCount: 0,
          freshness: 'MISSING' as const,
          completedAt: null,
          staleRunningRunCount: 0,
          coverageFromBlock: null,
          coverageToBlock: null,
          coverageComplete: null,
          blockedReasons: [blockedReason],
          ...(evidence ? { escrowAddress: evidence.escrowAddress } : {}),
        },
      ]),
    );
  if (!evidence) return sameForAll('Order escrow V2 is not configured');
  try {
    return (
      (await consistentRead((reader) => readVerdicts(reader, orderKeys, evidence, options))) ??
      sameForAll('No completed order escrow V2 reconciliation run is available')
    );
  } catch (error) {
    Logger.error('Order escrow V2 reconciliation evidence cannot be read', {
      errorCode: 'ORDER_V2_RECONCILIATION_UNREADABLE',
      error: error instanceof Error ? error.message : String(error),
    });
    return sameForAll('Order escrow V2 reconciliation evidence cannot be read');
  }
}

async function readVerdicts(
  reader: QueryReader,
  orderKeys: string[],
  evidence: OrderV2Evidence,
  {
    now,
    maxAgeSeconds,
    maxRunningRunAgeSeconds,
  }: { now: Date; maxAgeSeconds: number; maxRunningRunAgeSeconds: number },
): Promise<Map<string, TradeReconciliationGate> | null> {
  const { chainId, escrowAddress } = evidence;
  // The latest run decides, also when it is incomplete. An older complete run must not hide it.
  const latest = await reader.query<OrderRunRow>(
    `SELECT run_key, manifest, signature, key_id FROM reconcile_order_runs
     WHERE chain_id = $1 AND escrow_address = $2 AND status = 'COMPLETED'
     ORDER BY finished_at DESC LIMIT 1`,
    [chainId, escrowAddress],
  );
  if (!latest.rows[0]) return null;
  const stuck = await reader.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM reconcile_order_runs
     WHERE chain_id = $1 AND escrow_address = $2 AND status = 'RUNNING' AND started_at < $3`,
    [chainId, escrowAddress, new Date(now.getTime() - maxRunningRunAgeSeconds * 1000)],
  );
  // An incident can be opened after the run was signed.
  const open = await reader.query<{ order_key: string }>(
    `SELECT order_key FROM reconcile_order_containments
     WHERE chain_id = $1 AND escrow_address = $2 AND state <> 'RELEASED' AND order_key = ANY($3)`,
    [chainId, escrowAddress, orderKeys],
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
  const staleRunningRunCount = stuck.rows[0].count;
  const runReasons = [
    ...(verified.ok
      ? []
      : [`Latest order escrow V2 run failed evidence verification: ${verified.reason}`]),
    ...(manifest && !fresh
      ? [`Latest order escrow V2 run is not from the last ${maxAgeSeconds} seconds`]
      : []),
    ...(manifest && !currentView
      ? ['Latest order escrow V2 run reviewed a block that is too old']
      : []),
    ...(manifest && !manifest.coverageComplete
      ? ['Latest order escrow V2 run found gaps between the chain and the indexer']
      : []),
    ...(staleRunningRunCount > 0
      ? [`An order escrow V2 run has remained RUNNING beyond ${maxRunningRunAgeSeconds} seconds`]
      : []),
  ];
  const results = new Map(manifest?.orders.map(({ orderKey, result }) => [orderKey, result]));
  const contained = new Set([
    ...(manifest?.containedOrders ?? []),
    ...open.rows.map(({ order_key }) => order_key),
  ]);

  return new Map(
    orderKeys.map((orderKey) => {
      const result = results.get(orderKey);
      const incident = contained.has(orderKey);
      const blockedReasons = [
        ...runReasons,
        ...(incident ? ['The order has an open reconciliation incident'] : []),
        ...(manifest && result !== 'reconciled'
          ? [`The latest order escrow V2 run did not reconcile this order: ${result ?? 'not_seen'}`]
          : []),
      ];
      const undecided = !runReasons.length && !incident && result !== 'not_reconciled';
      return [
        orderKey,
        {
          tradeId: orderKey,
          status: !blockedReasons.length ? 'CLEAR' : undecided ? 'UNKNOWN' : 'BLOCKED',
          runKey,
          driftCount: incident ? 1 : 0,
          freshness: fresh && currentView ? 'FRESH' : 'STALE',
          completedAt,
          staleRunningRunCount,
          coverageFromBlock: manifest?.deploymentBlock ?? null,
          coverageToBlock: manifest?.checkpoint.number ?? null,
          coverageComplete: manifest?.coverageComplete ?? null,
          blockedReasons,
          escrowAddress,
        },
      ];
    }),
  );
}
