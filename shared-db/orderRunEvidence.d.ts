import type { KeyObject } from 'node:crypto';

export const ORDER_RUN_SCHEMA: 'cotsel.order-escrow-v2-run.v1';

/**
 * Only `reconciled` says that the money of the order matches its signed funding, the chain and the indexer.
 * `missing_binding`: funded on chain, but the application gave no signed funding for it.
 * `not_on_chain`: the application names it, but it was not funded up to the checkpoint.
 */
export type OrderReviewResult =
  'reconciled' | 'not_reconciled' | 'missing_binding' | 'not_on_chain';

/** The signed export of the application that a run compared with the chain. */
export interface OrderFundingExportEvidence {
  exportId: string;
  service: string;
  /** The key that signed the export, not the key of the run. */
  keyId: string;
  /** The version of the stored file. Null when an operator gave the file by hand. */
  version: string | null;
  createdAt: string;
  /** Every funding that the application had recorded by then is in the export. */
  cutoff: string;
  recordCount: number;
  recordsDigest: string;
}

export interface OrderRunManifest {
  schemaVersion: typeof ORDER_RUN_SCHEMA;
  runKey: string;
  keyId: string;
  chainId: string;
  escrowAddress: string;
  completedAt: string;
  /** Both witnesses and the indexer have the same events, and these explain the money in the escrow. */
  coverageComplete: boolean;
  /** Runtime code of the escrow that both witnesses showed at the checkpoint. */
  codehash: string;
  deploymentBlock: number;
  checkpoint: { number: number; hash: string };
  /** The chain time of the checkpoint. A run says nothing about later events, however late it was signed. */
  checkpointAt: string;
  /** Fees that the escrow holds for Treasury at the checkpoint, in raw units. The events explain exactly this. */
  treasuryAccrued: string;
  fundingExport: OrderFundingExportEvidence;
  /** Every order that the chain or the application names, with its own financial review. */
  orders: Array<{ orderKey: string; result: OrderReviewResult }>;
  gaps: Array<{ kind: string; orderKey: string | null; eventName: string }>;
  /** Orders with an incident that was not released when the run was signed. */
  containedOrders: string[];
}

export interface OrderRunRow {
  run_key: string;
  manifest: unknown;
  signature: string | null;
  key_id: string | null;
}

export type OrderRunVerification =
  | { ok: true; manifest: OrderRunManifest }
  | {
      ok: false;
      reason:
        'unsigned' | 'unknown_key' | 'bad_signature' | 'manifest_invalid' | 'other_deployment';
    };

export function verifyOrderRun(
  row: OrderRunRow,
  publicKeys: ReadonlyMap<string, KeyObject>,
  deployment: { chainId: number | string; escrowAddress: string; codehash: string },
): OrderRunVerification;
