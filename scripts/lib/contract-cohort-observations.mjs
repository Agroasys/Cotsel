import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const QUERIES = {
  indexer: {
    checkpoint: 'SELECT height,hash FROM squid_processor.status WHERE id=0',
    fundingEvents: `SELECT trade_id,tx_hash,block_number,log_index FROM trade_event
      WHERE event_name='TradeLocked' ORDER BY trade_id::numeric`,
    trades: `SELECT trade_id,status,buyer,supplier,total_amount_locked::text,logistics_amount::text,
      platform_fees_amount::text,supplier_first_tranche::text,supplier_second_tranche::text,ricardian_hash
      FROM trade ORDER BY trade_id::numeric`,
  },
  gateway: {
    outcomes: `SELECT transaction_hash,outcome_status,chain_id::text,signer_address,transaction_nonce::text AS nonce,destination_address
      FROM gasless_transaction_outcomes ORDER BY transaction_hash`,
    nonces: `SELECT signer_address,chain_id::text,transaction_nonce::text AS nonce,reservation_status,signed_transaction_hash AS transaction_hash
      FROM gasless_nonce_reservations WHERE reservation_status IN ('signing','signed') ORDER BY signer_address,transaction_nonce`,
    commands: `SELECT handoff_id,execution_status,tx_hash FROM settlement_handoffs
      WHERE execution_status IN ('accepted','queued','simulating') ORDER BY handoff_id`,
  },
  oracle: {
    dispatches: `SELECT idempotency_key,dispatch_signer_scope,tx_hash,dispatch_finality_evidence
      FROM oracle_triggers WHERE dispatch_started_at IS NOT NULL ORDER BY idempotency_key`,
  },
  relayer: {
    requests: `SELECT r.request_id,r.chain_id::text,r.signer_address,r.transaction_nonce::text,r.operation,
      e.outcome,e.transaction_hash FROM relayer_signing_requests r
      LEFT JOIN relayer_signing_request_events e USING(request_id) ORDER BY r.request_id`,
  },
};

async function readDatabase(pool, component, expectedDatabase) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    const identity = (
      await client.query(
        "SELECT current_database() AS database,current_setting('app.service_name',true) AS service",
      )
    ).rows[0];
    assert.equal(
      identity.database,
      expectedDatabase,
      `${component} connection targets another cohort database`,
    );
    if (component !== 'indexer')
      assert.equal(identity.service, component, `${component} service RLS context is absent`);
    const result = {};
    for (const [name, sql] of Object.entries(QUERIES[component]))
      result[name] = (await client.query(sql)).rows;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/** Capture only observed identities and financial state, never authorization payloads or signed bytes. */
export async function readContractCohortDatabases(cohort, pools) {
  const result = {};
  for (const component of Object.keys(QUERIES)) {
    assert.ok(pools[component], `${component} observation connection is required`);
    result[component] = await readDatabase(
      pools[component],
      component,
      cohort.configuration.databases[component],
    );
  }
  return result;
}

export const cohortObservationDigest = (snapshot) =>
  createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
