/** SPDX-License-Identifier: Apache-2.0 */
import type { KeyObject } from 'node:crypto';
import type { Pool } from 'pg';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import { generateIncidentReference } from './core/containment';
import type { FindingSigner } from './core/findingSigner';
import { verifyFundingExport } from './core/orderFundingExport';
import { acceptFundingExport } from './database/orderFundingExports';
import { createOrderContainments } from './database/orderContainments';
import { createOrderRuns } from './database/orderRuns';
import type { readDeployment } from './order-v2-coverage-cli';
import { connectWitnesses, describeError } from './order-v2-inputs';
import { recordRun } from './order-v2-run-cli';
import { reviewAllOrders } from './orderV2DeploymentReview';
import { Logger } from './utils/logger';

const POLL_MS = 60_000;

export interface OrderV2ReviewSettings {
  input: ReturnType<typeof readDeployment>;
  publicKeys: ReadonlyMap<string, KeyObject>;
  leaseTtlMs: number;
  leaseHeartbeatMs: number;
}

/**
 * Reviews every order of the escrow once for one export. Null when this export already has its finished run. A run
 * that failed is repeated with the same export while the export is recent.
 */
export async function reviewFundingExport(
  pool: Pool,
  signer: FindingSigner,
  { input, publicKeys, ...lease }: OrderV2ReviewSettings,
  { body, version }: { body: string; version: string | null },
  review: typeof reviewAllOrders = reviewAllOrders,
): Promise<OrderRunManifest | null> {
  const { chainId, escrow } = input.deployment;
  const deployment = { chainId: Number(chainId), escrowAddress: escrow };
  const given = verifyFundingExport(body, publicKeys, deployment, new Date());
  const { alreadyReviewed } = await acceptFundingExport(pool, deployment, given, version);
  if (alreadyReviewed) return null;
  const providers = connectWitnesses(input.endpoints, chainId);
  try {
    return await recordRun(
      { ...deployment, fundingExport: { ...given.evidence, version } },
      (assertHeld) =>
        review(
          providers,
          input,
          given.bindings,
          createOrderContainments(pool, generateIncidentReference),
          assertHeld,
        ),
      createOrderRuns(pool),
      signer,
      lease,
    );
  } finally {
    for (const provider of providers) provider.destroy();
  }
}

/**
 * Looks for a new export every minute, one review at a time. It has its own loop and never throws, so version 1
 * goes on when version 2 has no evidence. Treasury then blocks the payouts and closes of version 2 by itself.
 */
export async function runOrderV2Reviews(
  reviewLatest: () => Promise<OrderRunManifest | null>,
  signal: AbortSignal,
  pollMs = POLL_MS,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const manifest = await reviewLatest();
      if (manifest)
        Logger.info('Order escrow V2 review signed', {
          runKey: manifest.runKey,
          exportId: manifest.fundingExport.exportId,
          coverageComplete: manifest.coverageComplete,
          orderCount: manifest.orders.length,
          unreconciledOrderCount: manifest.orders.filter(({ result }) => result !== 'reconciled')
            .length,
        });
    } catch (error) {
      const { code, name } = error as { code?: unknown; name?: unknown };
      Logger.error('Order escrow V2 review failed; its payouts and closes stay blocked', {
        errorCode: String(code ?? name ?? 'unknown'),
        error: describeError(error),
      });
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, pollMs);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done);
    });
  }
}
