import { readFile } from 'node:fs/promises';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import type { FindingSigner } from './core/findingSigner';
import { RunLease, createLeaseOwner } from './core/runLease';
import type { OrderRunResult, OrderRuns } from './database/orderRuns';
import { readDeployment } from './order-v2-coverage-cli';
import { connectWitnesses } from './order-v2-inputs';
import { reviewAllOrders } from './orderV2DeploymentReview';

/** One durable, signed review. A review that cannot decide is stored as failed and is no evidence. */
export async function recordRun(
  deployment: { chainId: number; escrowAddress: string },
  review: (assertHeld: () => void) => Promise<OrderRunResult>,
  runs: OrderRuns,
  signer: FindingSigner,
  { leaseTtlMs, leaseHeartbeatMs }: { leaseTtlMs: number; leaseHeartbeatMs: number },
): Promise<OrderRunManifest> {
  const owner = createLeaseOwner();
  const runKey = await runs.start(deployment, owner, leaseTtlMs);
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
    return await runs.complete(runKey, owner, result, signer);
  } catch (error) {
    // Only the kind of error is kept: a message can contain the address of an RPC provider with its key.
    const { code, name } = error as { code?: unknown; name?: unknown };
    await runs.fail(runKey, owner, String(code ?? name ?? 'unknown'));
    throw error;
  } finally {
    lease.stop();
  }
}

/** `--funding-bindings` is a JSON file with the original funding binding of every order, by order key. */
function takeBindingsPath(args: string[]) {
  const at = args.indexOf('--funding-bindings');
  if (at < 0 || !args[at + 1]) throw new Error('Missing --funding-bindings');
  return { path: args[at + 1], rest: [...args.slice(0, at), ...args.slice(at + 2)] };
}

if (require.main === module) {
  const run = async () => {
    const { path, rest } = takeBindingsPath(process.argv.slice(2));
    const input = readDeployment(rest);
    const bindings = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings))
      throw new Error('The funding bindings must be a JSON object by order key');
    const [
      { pool, closeConnection },
      { createOrderContainments },
      { createOrderRuns },
      { generateIncidentReference },
      { configuredFindingSigner },
      { config },
    ] = await Promise.all([
      import('./database/connection'),
      import('./database/orderContainments'),
      import('./database/orderRuns'),
      import('./core/containment'),
      import('./database/runManifest'),
      import('./config'),
    ]);
    const { chainId, escrow } = input.deployment;
    const providers = connectWitnesses(input.endpoints, chainId);
    try {
      return await recordRun(
        { chainId: Number(chainId), escrowAddress: escrow },
        (assertHeld) =>
          reviewAllOrders(
            providers,
            input,
            bindings as Record<string, unknown>,
            createOrderContainments(pool, generateIncidentReference),
            assertHeld,
          ),
        createOrderRuns(pool),
        configuredFindingSigner(),
        config,
      );
    } finally {
      for (const provider of providers) provider.destroy();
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
      process.stderr.write(
        (error instanceof Error ? error.message : 'Order review run failed') + '\n',
      );
      process.exitCode = 1;
    },
  );
}
