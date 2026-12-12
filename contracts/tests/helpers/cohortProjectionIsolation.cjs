/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const { Pool } = require('pg');

module.exports = async function assertProjectionIsolation(databases, observe) {
  const sql =
    "SELECT tx_hash,block_number,log_index FROM trade_event WHERE trade_id='1' AND event_name='TradeLocked'";
  const original = (await databases[0].pools.indexer.query(sql)).rows[0];
  const foreign = (await databases[1].pools.indexer.query(sql)).rows[0];
  const replace = (event) =>
    databases[0].pools.indexer.query(
      "UPDATE trade_event SET tx_hash=$1,block_number=$2,log_index=$3 WHERE trade_id='1' AND event_name='TradeLocked'",
      [event.tx_hash, event.block_number, event.log_index],
    );
  try {
    // Identical trade IDs and terms do not make another contract's creation history valid.
    await replace(foreign);
    await assert.rejects(observe(), /funding event belongs to another contract cohort/);
  } finally {
    await replace(original);
  }
  const url = new URL(databases[0].url);
  url.pathname = `/${databases[1].databases.indexer}`;
  url.username = (
    await databases[0].pools.indexer.query('SELECT current_user')
  ).rows[0].current_user;
  url.password = 'local-fixture';
  const other = new Pool({ connectionString: url.toString() });
  try {
    await assert.rejects(other.query('SELECT * FROM trade'), /permission denied/);
  } finally {
    await other.end();
  }
};
