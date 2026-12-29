import { parseArgs } from 'node:util';
import { JsonRpcProvider } from 'ethers';
import { readOrderRecovery } from './blockchain/orderGovernance';
import { evaluateGovernedUnpause, normalizeTxHash } from './core/governedApproval';
import type { OrderContainmentRow, OrderContainments } from './database/orderContainments';
import { witnessEndpoints } from './order-v2-review-cli';

const USAGE =
  'Usage: order-containment-cli <list | release --chain --escrow --order-key --approval-tx --rpc --witness-rpc>';

/**
 * Lists the open incidents of version 2 orders, or releases one. A release only records what the
 * administrators of the escrow already decided on chain for exactly this incident.
 */
export async function main(
  args: string[],
  containments: Pick<OrderContainments, 'open' | 'listOpen' | 'release'>,
): Promise<OrderContainmentRow | OrderContainmentRow[]> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      chain: { type: 'string' },
      escrow: { type: 'string' },
      'order-key': { type: 'string' },
      'approval-tx': { type: 'string' },
      rpc: { type: 'string' },
      'witness-rpc': { type: 'string' },
    },
  });
  if (positionals[0] === 'list') return containments.listOpen();
  const escrowAddress = values.escrow?.toLowerCase() ?? '';
  const orderKey = values['order-key']?.toLowerCase() ?? '';
  if (
    positionals[0] !== 'release' ||
    !/^[1-9][0-9]{0,15}$/.test(values.chain ?? '') ||
    !/^0x[a-f0-9]{40}$/.test(escrowAddress) ||
    !/^0x[a-f0-9]{64}$/.test(orderKey)
  )
    throw new Error(USAGE);
  const txHash = normalizeTxHash(values['approval-tx'] ?? '');
  const endpoints = witnessEndpoints(values.rpc, values['witness-rpc']);
  const order = { chainId: Number(values.chain), escrowAddress, orderKey };

  const incident = await containments.open(order);
  if (!incident) throw new Error('This order has no open incident');
  const { incident_reference: incidentReference } = incident;
  if (incident.state !== 'RECONCILED_PENDING_APPROVAL')
    throw new Error(`${incidentReference} still needs a clean review of the order`);
  if (!incident.pause_observed_block)
    throw new Error(`No review has seen this order paused on chain under ${incidentReference}`);

  const witnesses = endpoints.map(
    ({ href }) => new JsonRpcProvider(href, order.chainId, { cacheTimeout: -1 }),
  );
  try {
    const evidence = evaluateGovernedUnpause(await readOrderRecovery(witnesses, order, txHash), {
      tradeId: String(BigInt(orderKey)),
      incidentReference,
      lastDivergenceAt: new Date(
        Math.max(...incident.findings.map(({ observedAt }) => Date.parse(observedAt))),
      ),
      pauseObservedBlock: Number(incident.pause_observed_block),
    });
    const released = await containments.release(incident, evidence);
    if (!released) throw new Error(`${incidentReference} changed during its release. Start again`);
    return released;
  } finally {
    for (const witness of witnesses) witness.destroy();
  }
}

if (require.main === module) {
  const run = async () => {
    const [{ pool, closeConnection }, { createOrderContainments }, { generateIncidentReference }] =
      await Promise.all([
        import('./database/connection'),
        import('./database/orderContainments'),
        import('./core/containment'),
      ]);
    try {
      return await main(
        process.argv.slice(2),
        createOrderContainments(pool, generateIncidentReference),
      );
    } finally {
      await closeConnection();
    }
  };
  void run().then(
    (report) => process.stdout.write(`${JSON.stringify(report, null, 2)}\n`),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : 'The command failed'}\n`);
      process.exitCode = 1;
    },
  );
}
