import { readFile } from 'node:fs/promises';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import type { FindingSigner } from './core/findingSigner';
import { RunLease, createLeaseOwner } from './core/runLease';
import type { OrderRunResult, OrderRuns, OrderRunScope } from './database/orderRuns';
import { readDeployment } from './order-v2-coverage-cli';
import { describeError } from './order-v2-inputs';

/** One durable, signed review. A review that cannot decide is stored as failed and is no evidence. */
export async function recordRun(
  scope: OrderRunScope,
  review: (assertHeld: () => void) => Promise<OrderRunResult>,
  runs: OrderRuns,
  signer: FindingSigner,
  { leaseTtlMs, leaseHeartbeatMs }: { leaseTtlMs: number; leaseHeartbeatMs: number },
): Promise<OrderRunManifest> {
  const owner = createLeaseOwner();
  const runKey = await runs.start(scope, owner, leaseTtlMs);
  if (!runKey) throw new Error('Another worker is reviewing this deployment');
  const lease = new RunLease({
    identity: { runKey, owner, epoch: 1 },
    leaseTtlMs,
    heartbeatIntervalMs: leaseHeartbeatMs,
    heartbeat: () => runs.heartbeat(runKey, owner, leaseTtlMs),
  });
  lease.start();
  try {
    const result = await review(() => lease.assertHeld());
    // A heartbeat that waits for the publishing transaction would find a finished run and report a lost lease.
    lease.stop();
    lease.assertHeld();
    return await runs.complete(runKey, owner, scope.fundingExport, result, signer);
  } catch (error) {
    // Only the kind of error is kept: a message can contain the address of an RPC provider with its key.
    const { code, name } = error as { code?: unknown; name?: unknown };
    await runs.fail(runKey, owner, String(code ?? name ?? 'unknown'));
    throw error;
  } finally {
    lease.stop();
  }
}

/** `--funding-export` is a file with one export, exactly as the application signed and stored it. */
function takeExportPath(args: string[]) {
  const at = args.indexOf('--funding-export');
  if (at < 0 || !args[at + 1]) throw new Error('Missing --funding-export');
  return { path: args[at + 1], rest: [...args.slice(0, at), ...args.slice(at + 2)] };
}

if (require.main === module) {
  const run = async () => {
    const { path, rest } = takeExportPath(process.argv.slice(2));
    const input = readDeployment(rest);
    const body = await readFile(path, 'utf8');
    const [
      { pool, closeConnection },
      { configuredFindingSigner },
      { config },
      { configuredFundingPublicKeys },
      { reviewFundingExport },
    ] = await Promise.all([
      import('./database/connection'),
      import('./database/runManifest'),
      import('./config'),
      import('./orderV2Settings'),
      import('./orderV2Daemon'),
    ]);
    try {
      const { leaseTtlMs, leaseHeartbeatMs } = config;
      const settings = {
        input,
        publicKeys: configuredFundingPublicKeys(),
        leaseTtlMs,
        leaseHeartbeatMs,
      };
      const given = { body, version: null };
      const manifest = await reviewFundingExport(pool, configuredFindingSigner(), settings, given);
      if (!manifest) throw new Error('This funding export already has its finished review');
      return manifest;
    } finally {
      await closeConnection();
    }
  };
  void run().then(
    (manifest) => {
      process.stdout.write(JSON.stringify(manifest) + '\n');
      if (
        !manifest.coverageComplete ||
        manifest.orders.some(({ result }) => result !== 'reconciled')
      )
        process.exitCode = 1;
    },
    (error: unknown) => {
      process.stderr.write(describeError(error) + '\n');
      process.exitCode = 1;
    },
  );
}
