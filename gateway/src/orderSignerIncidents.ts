/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Prints the unresolved version 2 transactions of the relayer with the evidence for their recovery. Run it in the
 * environment of the Gateway: `node dist/orderSignerIncidents.js`. It reads the database and two nodes, and it has no
 * way to sign, send or change anything. See docs/runbooks/order-v2-signer-recovery.md.
 */
import { loadConfig, type GatewayConfig } from './config/env';
import { createOrderWitnesses } from './core/orderV2/orderCommandRuntime';
import { readRelayerIncidents } from './core/orderV2/orderSignerIncidents';
import { closeConnection, createPool } from './database/index';

// The standard output holds only the report. Log lines, also those of `ethers`, go to the error output.
console.log = console.debug = console.error;

async function main(config: GatewayConfig): Promise<void> {
  const pool = createPool(config);
  const witnesses = createOrderWitnesses(config);
  try {
    const report = await readRelayerIncidents(pool, witnesses);
    process.stdout.write(
      `${JSON.stringify({ readAt: new Date().toISOString(), ...report }, null, 2)}\n`,
    );
  } finally {
    witnesses.forEach((witness) => witness.destroy());
    await closeConnection(pool);
  }
}

// A wrong setting fails here, with its name.
main(loadConfig()).catch(() => {
  // Never the message: errors of a node repeat its address, which can contain a key.
  process.stderr.write('The signer incidents could not be read\n');
  process.exitCode = 1;
});
