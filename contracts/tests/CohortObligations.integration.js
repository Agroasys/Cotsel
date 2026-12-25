/** SPDX-License-Identifier: Apache-2.0 */
/* global before, after */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { createCohortDatabases } = require('./helpers/cohortPostgres.cjs');

const suite = process.env.COHORT_TEST_POSTGRES_URL ? describe : describe.skip;
const runbook = fs.readFileSync(
  path.resolve(__dirname, '../../docs/runbooks/contract-cohort-rollback.md'),
  'utf8',
);
/** The exact statements that the operator runs. */
const block = (label) => {
  const found = runbook.match(new RegExp('```sql\\n(-- ' + label + '\\n[\\s\\S]*?)```'));
  assert.ok(found, `The runbook has no ${label} block`);
  return found[1];
};
const word = (digit) => `0x${digit.repeat(64)}`;
const escrow = `0x${'1'.repeat(40)}`;

/** Every field that the ledger requires. The counts read none of them. */
const binding = (scopeVersion, identity, names) =>
  JSON.stringify({
    ...Object.fromEntries(names.split(' ').map((name) => [name, 'fixture'])),
    ...identity,
    scopeVersion,
  });
const shared =
  'chainId escrowAddress tokenAddress buyerAddress supplierAddress ricardianHash totalAmount logisticsAmount ' +
  'platformFeesAmount fundingTransactionHash fundingBlockNumber fundingBlockHash';
const knownBinding = binding(
  'agroasys.funded-settlement-binding.v1',
  { tradeId: '1' },
  `${shared} ownerServiceId sourceOperationId phase supplierFirstTranche supplierSecondTranche ` +
    'supplierPayoutAmount treasuryAccrualAmount buyerRefundAmount originalFundingFingerprint',
);
const orderBinding = binding(
  'agroasys.order-funding-binding.v2',
  { orderKey: word('2') },
  `${shared} agreementDigest policyHash policy revision firstTranche finalTranche`,
);

const services = {
  gateway: {
    label: 'Gateway',
    known: `INSERT INTO settlement_handoffs(handoff_id,platform_id,platform_handoff_id,trade_id,phase,
      settlement_channel,display_currency,display_amount,execution_status,reconciliation_status,callback_status,
      request_id,source_api_key_id) VALUES('one','fixture','one','1','lock','fixture','USD',1,'pending','pending',
      'pending','one','fixture')`,
    obligation: `INSERT INTO order_v2_commands(command_id,owner_service_id,source_operation_id,chain_id,
      escrow_address,order_key,action,action_key,executor,effect,instruction,instruction_digest,
      received_at_chain_time) VALUES(gen_random_uuid(),'fixture','one',31337,'${escrow}','${word('2')}',
      'fund_order','fixture','relayer','fund','{}','${word('3')}',1)`,
  },
  reconciliation: {
    label: 'Reconciliation',
    known: `INSERT INTO reconcile_runs(run_key,mode,status) VALUES('one','ONCE','COMPLETED')`,
    obligation: `INSERT INTO reconcile_order_containments(incident_reference,chain_id,escrow_address,order_key,
      episode,state,codes,findings,last_reviewed_block) VALUES('RECON-20261225-0A1B2C3D',31337,'${escrow}',
      '${word('2')}',1,'CONTAINED','{AMOUNT_MISMATCH}','[]',1)`,
  },
  oracle: {
    label: 'Oracle',
    known: `INSERT INTO oracle_triggers(action_key,request_id,idempotency_key,trade_id,trigger_type,status,
      funded_binding) VALUES('one','one','one','1','CONFIRM_ARRIVAL','PENDING','${knownBinding}')`,
    obligation: `INSERT INTO oracle_triggers(action_key,request_id,idempotency_key,trade_id,trigger_type,status,
      order_action,order_instruction_digest,funded_binding) VALUES('order_v2:one','two','two','${word('2')}',
      'ORDER_V2_HOLD_CORRECTION','PENDING','{"type":"hold_correction"}','${word('3')}',
      '${orderBinding}')`,
  },
};

suite('the V2 obligation counts of the rollback runbook (PostgreSQL)', function () {
  this.timeout(60_000);
  let database;
  before(async () => {
    database = await createCohortDatabases('counts');
  });
  after(() => database?.close());

  /** Runs the block in a new connection, as psql does. */
  const count = async (service, { identity = service, role, on = service } = {}) => {
    const url = new URL(database.url);
    url.pathname = `/${database.databases[on]}`;
    if (!role) {
      url.username = `${database.databases[on]}_app`;
      url.password = 'local-fixture';
    }
    const pool = new Pool({
      connectionString: url.toString(),
      max: 1,
      ...(identity === undefined ? {} : { options: `-c app.service_name=${identity}` }),
    });
    try {
      const results = await pool.query(block(services[service].label));
      return results.find(({ command }) => command === 'SELECT').rows[0].obligations;
    } finally {
      await pool.end();
    }
  };

  for (const [service, { known, obligation }] of Object.entries(services))
    it(`${service}: counts only with its own identity and a visible known record`, async () => {
      const pool = database.pools[service];
      await assert.rejects(count(service), /STOP: no known/);
      await pool.query(known);
      assert.equal(await count(service), '0');
      await pool.query(obligation);
      assert.equal(await count(service), '1');
      await assert.rejects(count(service, { identity: '' }), /STOP: this session/);
      await assert.rejects(count(service, { identity: 'auth' }), /STOP: this session/);
      // An administrator bypasses the rule, so that session proves nothing about the identity.
      await assert.rejects(count(service, { role: 'administrator' }), /STOP: this session/);
      await assert.rejects(count(service, { on: 'indexer' }), /does not exist/);
    });
});
