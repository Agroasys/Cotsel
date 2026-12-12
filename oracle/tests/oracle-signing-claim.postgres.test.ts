/** SPDX-License-Identifier: Apache-2.0 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { Interface } from 'ethers';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { createPostgresOracleSigningClaim } from '../src/database/oracle-signing-claim';
import {
  createOracleTransactionAuthority,
  parseOracleSigningPolicy,
  withOracleSigningCommand,
} from '../src/blockchain/oracle-signing-policy';
import { TriggerType } from '../src/types/trigger';
import { fundedBindingFixture } from './helpers/fundedBinding';

const suite = process.env.RUN_ORACLE_DISPATCH_POSTGRES === 'true' ? describe : describe.skip;
const signer = '0x3333333333333333333333333333333333333333';
const scope = `31337:${signer}`;
const escrow = '0x1111111111111111111111111111111111111111';
const transaction = {
  chainId: 31337,
  to: escrow,
  nonce: 7,
  type: 2,
  value: 0n,
  gasLimit: 100000n,
  maxFeePerGas: 2n,
  maxPriorityFeePerGas: 1n,
  data: new Interface(['function releaseFundsStage1(uint256)']).encodeFunctionData(
    'releaseFundsStage1',
    [1],
  ),
};

suite('durable Oracle signing consumption with the restricted runtime role', () => {
  let admin: Pool;
  let owner: Pool;
  let runtime: Pool;
  let database: string;
  let role: string;
  const policy = parseOracleSigningPolicy(
    JSON.stringify({
      expectedSignerAddress: signer,
      transactionTypes: [0, 2],
      maxGasLimit: '100000',
      maxFeePerGasWei: '2',
      maxNativeCostWei: '200000',
    }),
  );
  beforeAll(async () => {
    const url = new URL(
      process.env.ORACLE_DISPATCH_POSTGRES_ADMIN_URL ??
        'postgresql://postgres:postgres@127.0.0.1:5432/postgres',
    );
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      throw new Error('Local disposable PostgreSQL is required');
    url.pathname = '/postgres';
    admin = new Pool({ connectionString: url.toString() });
    database = `oracle_signing_${randomBytes(6).toString('hex')}`;
    role = `${database}_runtime`;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'local-fixture' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`CREATE DATABASE ${database}`);
    url.pathname = `/${database}`;
    owner = new Pool({ connectionString: url.toString(), max: 1 });
    await owner.query(`SET app.runtime_db_user='${role}'`);
    await runVersionedMigrations({
      pool: owner,
      serviceName: 'oracle',
      runtimeDbUser: role,
      manifestPath: path.resolve(__dirname, '../src/database/migrations.json'),
    });
    url.username = role;
    url.password = 'local-fixture';
    runtime = new Pool({
      connectionString: url.toString(),
      options: '-c app.service_name=oracle',
      max: 4,
    });
  }, 30_000);
  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    if (admin) {
      if (database) await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      if (role) await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });
  async function dispatch(id: string, address = signer) {
    await runtime.query(
      `INSERT INTO oracle_triggers(action_key,request_id,idempotency_key,trade_id,trigger_type,status,funded_binding) VALUES($1,$1,$1,'1','RELEASE_STAGE_1','EXECUTING',$2)`,
      [id, fundedBindingFixture()],
    );
    await runtime.query(
      'UPDATE oracle_triggers SET dispatch_started_at=clock_timestamp(),dispatch_signer_scope=$2 WHERE idempotency_key=$1',
      [id, `31337:${address}`],
    );
  }
  function authority() {
    return createOracleTransactionAuthority(
      { chainId: 31337, escrowAddress: escrow, policy },
      createPostgresOracleSigningClaim(runtime),
    );
  }
  function prepare(id: string, tx = transaction) {
    return withOracleSigningCommand(
      { commandId: id, triggerType: TriggerType.RELEASE_STAGE_1, tradeId: '1' },
      () => authority().prepare(tx, signer),
    );
  }
  test('one concurrent consumer wins; restart and changed intent cannot consume the command again', async () => {
    await dispatch('concurrent');
    const results = await Promise.allSettled([prepare('concurrent'), prepare('concurrent')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    await expect(prepare('concurrent')).rejects.toThrow('already consumed');
    await expect(prepare('concurrent', { ...transaction, nonce: 8 })).rejects.toThrow(
      'already consumed',
    );
    const { rows } = await runtime.query(
      'SELECT signing_request_id,signing_intent_hash,signing_policy_digest FROM oracle_triggers WHERE idempotency_key=$1',
      ['concurrent'],
    );
    expect(rows[0]).toMatchObject({
      signing_request_id: expect.stringMatching(/^oracle:/),
      signing_intent_hash: expect.stringMatching(/^0x/),
      signing_policy_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });
  test('a consumed claim survives authentication expiry and lost signing response without mutation or deletion', async () => {
    await runtime.query(
      "INSERT INTO oracle_hmac_nonces(api_key,nonce,expires_at) VALUES('fixture','expired',NOW()-interval '1 day')",
    );
    await runtime.query('DELETE FROM oracle_hmac_nonces WHERE expires_at<NOW()');
    await expect(prepare('concurrent')).rejects.toThrow('already consumed');
    for (const statement of [
      "UPDATE oracle_triggers SET signing_request_id=NULL,signing_intent_hash=NULL,signing_policy_digest=NULL,signing_transaction_nonce=NULL WHERE idempotency_key='concurrent'",
      "UPDATE oracle_triggers SET trade_id='2' WHERE idempotency_key='concurrent'",
      "DELETE FROM oracle_triggers WHERE idempotency_key='concurrent'",
    ])
      await expect(runtime.query(statement)).rejects.toThrow();
    await expect(runtime.query('TRUNCATE oracle_triggers')).rejects.toThrow();
    expect((await runtime.query('SELECT current_user')).rows[0].current_user).toBe(role);
  });
  test('binds the claim to funded command context and refuses a wrong signer reservation', async () => {
    await expect(prepare('missing')).rejects.toThrow('absent');
    await dispatch('wrong-key', '0x4444444444444444444444444444444444444444');
    await expect(prepare('wrong-key')).rejects.toThrow('mismatched');
    expect(
      (
        await runtime.query(
          'SELECT signing_request_id FROM oracle_triggers WHERE idempotency_key=$1',
          ['wrong-key'],
        )
      ).rows[0].signing_request_id,
    ).toBeNull();
  });
  test('retains permanent signer-nonce exclusion after independent finality retires the dispatch', async () => {
    // Controlled finality fixture; external witness verification has a separate integration suite.
    const hash = `0x${'a'.repeat(64)}`;
    const proof = {
      policy: 'oracle_dispatch_nonce_finality_v1',
      signerScope: scope,
      transactionHash: hash,
      blockNumber: 100,
      blockHash: `0x${'b'.repeat(64)}`,
      receiptStatus: 1,
      witnessIds: ['1'.repeat(64), '2'.repeat(64)],
      verifiedAt: new Date().toISOString(),
    };
    await runtime.query(
      'UPDATE oracle_triggers SET tx_hash=$2,dispatch_finality_evidence=$3 WHERE idempotency_key=$1',
      ['concurrent', hash, proof],
    );
    await dispatch('new-command-same-nonce');
    await expect(prepare('new-command-same-nonce')).rejects.toThrow(
      /oracle_signing_nonce_identity/,
    );
  });
});
