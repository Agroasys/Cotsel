/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Prints the unresolved version 2 transactions of the Oracle with the evidence for their recovery. Run it in the
 * environment of the Oracle: `node dist/order-signer-incidents.js`. It reads the database and two nodes, and it has no
 * way to sign, send or change anything. See docs/runbooks/order-v2-signer-recovery.md.
 */
import type { JsonRpcProvider } from 'ethers';
import { createOracleDispatchWitnesses } from './blockchain/dispatch-finality';
import { config } from './config';
import { closeConnection, pool } from './database/connection';
import { readOracleIncidents } from './order-v2/order-signer-incidents';

// The standard output holds only the report. Log lines, also those of `ethers`, go to the error output.
console.log = console.debug = console.error;

async function main(): Promise<void> {
  const witnesses = createOracleDispatchWitnesses([config.rpcUrl, ...config.rpcFallbackUrls]).map(
    ({ provider }) => provider as JsonRpcProvider,
  );
  try {
    const report = await readOracleIncidents(pool, witnesses);
    process.stdout.write(
      `${JSON.stringify({ readAt: new Date().toISOString(), ...report }, null, 2)}\n`,
    );
  } finally {
    witnesses.forEach((witness) => witness.destroy());
    await closeConnection();
  }
}

main().catch(() => {
  // Never the message: errors of a node repeat its address, which can contain a key.
  process.stderr.write('The signer incidents could not be read\n');
  process.exitCode = 1;
});
