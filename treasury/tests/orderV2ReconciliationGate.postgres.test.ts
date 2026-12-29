/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Which signed review of order escrow V2 clears an order for payout, read with the restricted identity of Treasury
 * from the real reconciliation schema.
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { manifestBytes } from '@agroasys/shared-db/reconciliationEvidence';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import type { ReconciliationGateService as Gate } from '../src/core/reconciliationGate';
import { completeAndSealRun, testRunVerifier } from './helpers/sealedReconciliationRun';
import { applyTreasuryTestEnv } from './helpers/treasuryPostgres';

// The batch itself is not the subject here: the question is which signed review lets it through.
jest.mock('../src/database/queries', () => ({
  ...jest.requireActual('../src/database/queries'),
  getSweepBatchDetail: jest.fn(),
  getLedgerEntriesForEligibilityByIds: jest.fn(),
}));
jest.mock('../src/database/queries/sweepBatchTransitions', () => ({
  ...jest.requireActual('../src/database/queries/sweepBatchTransitions'),
  readApprovedSweepExecution: jest.fn(),
}));

const describePostgres = process.env.TREASURY_POSTGRES_TESTS === 'true' ? describe : describe.skip;
const CHAIN = 31337;
const ESCROW = `0x${'e'.repeat(40)}`;
const word = (digit: string) => `0x${digit.repeat(64)}`;
const [paid, wrong, unsigned, held] = ['1', '2', '3', '4'].map(word);
const NOW = Date.now();
const ago = (seconds: number) => new Date(NOW - seconds * 1000);
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

describePostgres('the payout gate of order escrow V2', () => {
  jest.setTimeout(60_000);
  const suffix = randomBytes(6).toString('hex');
  const database = `treasury_order_gate_${suffix}`;
  const [runtimeRole, readerRole] = [`order_gate_runtime_${suffix}`, `order_gate_reader_${suffix}`];
  const connection = {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
  const admin = new Pool({ ...connection, database: 'postgres' });
  let db: Pool;
  let reader: Pool;
  let ReconciliationGateService: typeof Gate;

  beforeAll(async () => {
    applyTreasuryTestEnv(database);
    ({ ReconciliationGateService } = await import('../src/core/reconciliationGate'));
    await admin.query(`CREATE ROLE "${runtimeRole}" NOLOGIN`);
    await admin.query(
      `CREATE ROLE "${readerRole}" LOGIN PASSWORD 'fixture-password' NOSUPERUSER NOBYPASSRLS`,
    );
    await admin.query(`CREATE DATABASE "${database}"`);
    db = new Pool({
      ...connection,
      database,
      options: `-c app.service_name=reconciliation -c app.runtime_db_user=${runtimeRole}`,
    });
    await runVersionedMigrations({
      pool: db,
      serviceName: 'reconciliation',
      manifestPath: path.resolve(__dirname, '../../reconciliation/src/database/migrations.json'),
      runtimeDbUser: runtimeRole,
    });
    await db.query(`GRANT USAGE ON SCHEMA public TO "${readerRole}"`);
    await db.query(
      `GRANT SELECT ON reconcile_runs, reconcile_run_trades, reconcile_drifts, reconcile_run_manifests TO "${readerRole}"`,
    );
    reader = new Pool({
      host: connection.host,
      port: connection.port,
      database,
      user: readerRole,
      password: 'fixture-password',
      options: '-c app.service_name=reconciliation',
    });
  });
  afterAll(async () => {
    await reader?.end();
    await db?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
    await admin.query(`DROP ROLE IF EXISTS "${readerRole}"`);
    await admin.query(`DROP ROLE IF EXISTS "${runtimeRole}"`);
    await admin.end();
  });
  const allowReader = () =>
    db.query(
      `GRANT SELECT ON reconcile_order_runs, reconcile_order_containments TO "${readerRole}"`,
    );
  beforeEach(async () => {
    // Finished runs cannot be deleted. Only a test may switch its triggers off.
    await db.query(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM reconcile_order_runs; DELETE FROM reconcile_order_funding_exports; DELETE FROM reconcile_order_containments; COMMIT`);
    await allowReader();
  });

  const gate = (changes: ConstructorParameters<typeof Gate>[0] = {}) =>
    new ReconciliationGateService({
      pool: reader,
      now: () => new Date(NOW),
      maxAgeSeconds: 900,
      maxRunningRunAgeSeconds: 900,
      verifyRun: testRunVerifier,
      orderV2: {
        chainId: CHAIN,
        escrowAddress: ESCROW,
        codehash: word('e'),
        publicKeys: new Map([['key', publicKey]]),
      },
      ...changes,
    });
  const assess = async (key: string, service = gate()) =>
    (await service.assessTrades([key])).get(key)!;
  const acceptExport = (exportId: string, escrow: string) =>
    db.query(
      `INSERT INTO reconcile_order_funding_exports
         (export_id, chain_id, escrow_address, cutoff, records_digest, record_count, key_id)
       VALUES ($1, $2, $3, clock_timestamp(), $4, 0, 'application-key')`,
      [exportId, CHAIN, escrow, 'f'.repeat(64)],
    );
  const fundingExport = (cutoff: Date) => ({
    exportId: randomUUID(),
    service: 'agroasys-backend',
    keyId: 'application-key',
    version: 'version-1',
    createdAt: cutoff.toISOString(),
    cutoff: cutoff.toISOString(),
    recordCount: 3,
    recordsDigest: 'f'.repeat(64),
  });
  const publish = async (
    changes: Partial<OrderRunManifest> = {},
    { finishedAt = ago(60), alter = {}, escrow = ESCROW } = {},
  ) => {
    const runKey = `order-v2-${randomBytes(6).toString('hex')}`;
    const manifest: OrderRunManifest = {
      schemaVersion: 'cotsel.order-escrow-v2-run.v1',
      runKey,
      keyId: 'key',
      chainId: String(CHAIN),
      escrowAddress: escrow,
      completedAt: finishedAt.toISOString(),
      coverageComplete: true,
      codehash: word('e'),
      deploymentBlock: 5,
      checkpoint: { number: 100, hash: word('c') },
      checkpointAt: ago(1_800).toISOString(),
      treasuryAccrued: '0',
      fundingExport: fundingExport(ago(120)),
      orders: [
        { orderKey: paid, result: 'reconciled' },
        { orderKey: wrong, result: 'not_reconciled' },
        { orderKey: unsigned, result: 'missing_binding' },
      ],
      gaps: [],
      containedOrders: [],
      ...changes,
    };
    const signature = sign('sha256', manifestBytes(manifest), privateKey).toString('base64');
    const { exportId } = manifest.fundingExport ?? {};
    if (exportId) await acceptExport(exportId, escrow);
    await db.query(
      `INSERT INTO reconcile_order_runs (run_key, chain_id, escrow_address, status, lease_owner, lease_expires_at,
         finished_at, manifest, signature, key_id, export_id)
       VALUES ($1, $2, $3, 'COMPLETED', 'test', NOW(), $4, $5, $6, 'key', $7)`,
      [
        runKey,
        CHAIN,
        escrow,
        finishedAt,
        JSON.stringify({ ...manifest, ...alter, escrowAddress: escrow }),
        signature,
        exportId,
      ],
    );
    return runKey;
  };

  const payoutEligibility = async () => {
    const { TreasuryEligibilityService } = await import('../src/core/exportEligibility');
    return new TreasuryEligibilityService({
      listHeldEntries: async () => new Set(),
      provider: { getBlock: async () => ({ number: 500, hash: word('d') }) },
      reconciliationGate: gate(),
      ingestionFreshness: {
        assess: async () => ({ status: 'FRESH', blockedReasons: [] }) as never,
      },
      canonicalityVerifier: {
        resetCache: () => {},
        verify: async () => ({ state: 'CANONICAL', blockHash: word('b') }),
      } as never,
      canonicalityWriter: {
        markCanonical: async () => ({ state: 'CANONICAL' }) as never,
        recordOrphaned: jest.fn(),
      },
    });
  };

  it('clears exactly the orders that the signed run reconciled', async () => {
    const runKey = await publish();
    expect(await assess(paid)).toEqual({
      tradeId: paid,
      status: 'CLEAR',
      runKey,
      driftCount: 0,
      freshness: 'FRESH',
      completedAt: ago(60),
      staleRunningRunCount: 0,
      coverageFromBlock: 5,
      coverageToBlock: 100,
      coverageComplete: true,
      blockedReasons: [],
      escrowAddress: ESCROW,
    });
    expect((await assess(wrong)).status).toBe('BLOCKED');
    expect((await assess(unsigned)).blockedReasons).toEqual([
      expect.stringContaining('missing_binding'),
    ]);
    expect(await assess(held)).toMatchObject({
      status: 'UNKNOWN',
      blockedReasons: [expect.stringContaining('not_seen')],
    });
  });

  it.each([
    ['gaps', { coverageComplete: false }, {}, 'gaps'],
    ['an old run', {}, { finishedAt: ago(901) }, 'not from the last'],
    ['a run from the future', {}, { finishedAt: ago(-60) }, 'not from the last'],
    ['an old block', { checkpointAt: ago(4_501).toISOString() }, {}, 'too old'],
    ['no block time', { checkpointAt: undefined }, {}, 'too old'],
    [
      'a new run over an old funding export',
      { fundingExport: fundingExport(ago(901)) },
      {},
      'funding export that is older',
    ],
    ['a review of other code', { codehash: word('f') }, {}, 'other_deployment'],
    ['a changed result', {}, { alter: { coverageComplete: true, gaps: [1] } }, 'bad_signature'],
    ['an incident at the time of signing', { containedOrders: [paid] }, {}, 'open reconciliation'],
  ] as const)('refuses %s', async (_name, changes, options, reason) => {
    await publish(changes as Partial<OrderRunManifest>, options as object);
    const found = await assess(paid);
    expect(found.status).toBe('BLOCKED');
    expect(found.blockedReasons.join()).toContain(reason);
  });

  it('lets a newer incomplete run decide over an older complete one', async () => {
    await publish({}, { finishedAt: ago(120) });
    await publish({ coverageComplete: false }, { finishedAt: ago(30) });
    expect((await assess(paid)).status).toBe('BLOCKED');
  });

  it('refuses an order whose incident was opened after the run', async () => {
    await publish();
    await db.query(
      `INSERT INTO reconcile_order_containments (incident_reference, chain_id, escrow_address, order_key, episode,
         state, codes, findings, last_reviewed_block)
       VALUES ('RECON-20261228-0A1B2C3D', $1, $2, $3, 1, 'CONTAINED', '{AMOUNT_MISMATCH}', '[]', 120)`,
      [CHAIN, ESCROW, paid],
    );
    expect(await assess(paid)).toMatchObject({ status: 'BLOCKED', driftCount: 1 });
  });

  it('refuses without a run, with a run of another escrow, a stuck run or no configuration', async () => {
    expect(await assess(paid)).toMatchObject({ status: 'BLOCKED', freshness: 'MISSING' });
    await publish({}, { escrow: `0x${'f'.repeat(40)}` });
    expect(await assess(paid)).toMatchObject({ status: 'BLOCKED', freshness: 'MISSING' });
    await publish();
    expect((await assess(paid)).status).toBe('CLEAR');
    expect((await assess(paid, gate({ orderV2: null }))).status).toBe('BLOCKED');
    await db.query(
      `INSERT INTO reconcile_order_runs (run_key, chain_id, escrow_address, lease_owner, lease_expires_at, started_at)
       VALUES ('stuck', $1, $2, 'test', NOW(), $3)`,
      [CHAIN, ESCROW, ago(901)],
    );
    expect((await assess(paid)).blockedReasons.join()).toContain('RUNNING');
  });

  it('leaves version 1 as it was, and keeps a pinned version 1 run away from version 2 orders', async () => {
    const run = await db.query(
      `INSERT INTO reconcile_runs (run_key, mode, status, coverage_from_block, coverage_to_block, coverage_complete)
       VALUES ('v1', 'ONCE', 'RUNNING', 0, 110, true) RETURNING id`,
    );
    await db.query(
      `INSERT INTO reconcile_run_trades (run_id, run_key, trade_id) VALUES ($1, 'v1', '7')`,
      [run.rows[0].id],
    );
    await completeAndSealRun(
      db,
      'v1',
      `UPDATE reconcile_runs SET status='COMPLETED', completed_at=$1 AT TIME ZONE 'UTC' WHERE run_key='v1'`,
      [ago(60)],
    );
    const alone = (await gate({ orderV2: null }).assessTrades(['7'])).get('7');
    expect(alone).toMatchObject({ status: 'CLEAR', runKey: 'v1' });
    await publish({ checkpoint: { number: 90, hash: word('c') } });

    const both = await gate().assessTrades([paid, '7']);
    expect(both.get('7')).toEqual(alone);
    expect(both.get(paid)?.status).toBe('CLEAR');
    expect(await gate().summarizeTrades([paid, '7'])).toMatchObject({
      status: 'CLEAR',
      latestCompletedRunKey: 'v1',
    });
    expect((await gate().snapshotRunAnchor()).runKey).toBe('v1');
    const pinned = await gate().assessTrades([paid], { runKey: 'v1', requireImmutable: true });
    expect(pinned.get(paid)?.status).toBe('UNKNOWN');

    // Without the new grant only version 2 stops.
    await db.query(`REVOKE SELECT ON reconcile_order_runs FROM "${readerRole}"`);
    const revoked = await gate().assessTrades([paid, '7']);
    expect(revoked.get('7')).toEqual(alone);
    expect(revoked.get(paid)).toMatchObject({
      status: 'BLOCKED',
      blockedReasons: ['Order escrow V2 reconciliation evidence cannot be read'],
    });
    expect((await gate().summarizeTrades([paid, '7'])).status).toBe('MISSING');
  });

  it('clears an entry only up to the reviewed block and only from the reviewed escrow', async () => {
    await publish();
    const eligibility = await payoutEligibility();
    const entry = (id: number, block: number, emitter: string) =>
      ({ id, trade_id: paid, block_number: block, log_address: emitter }) as never;
    const found = await eligibility.assessEntries([
      entry(1, 100, ESCROW),
      entry(2, 101, ESCROW),
      entry(3, 100, `0x${'f'.repeat(40)}`),
    ]);
    expect([1, 2, 3].map((id) => found.get(id)?.eligibleForPayout)).toEqual([true, false, false]);
    expect(found.get(2)?.blockedReasons.join()).toContain('beyond reconciliation run');
    expect(found.get(3)?.blockedReasons.join()).toContain('not emitted by the reconciled escrow');
  });

  const reviews: Array<[string, (() => Promise<unknown>) | null, number]> = [
    ['a complete, recent review', () => publish(), 200],
    ['no review', null, 409],
    ['an old review', () => publish({}, { finishedAt: ago(901) }), 409],
    ['a review with gaps', () => publish({ coverageComplete: false }), 409],
    ['a review that was changed', () => publish({}, { alter: { gaps: [1] } }), 409],
  ];
  it.each(reviews)(
    'answers the preparation of a withdrawal after %s',
    async (_name, review, status) => {
      await review?.();
      const { TreasuryController } = await import('../src/api/controller');
      const { SweepBatchGate } = await import('../src/api/sweepBatchGate');
      const queries = await import('../src/database/queries');
      const transitions = await import('../src/database/queries/sweepBatchTransitions');
      jest.mocked(queries.getSweepBatchDetail).mockResolvedValue({
        entries: [{ ledger_entry_id: 1, allocation_status: 'ALLOCATED' }],
      } as never);
      jest
        .mocked(queries.getLedgerEntriesForEligibilityByIds)
        .mockResolvedValue([
          { id: 1, trade_id: paid, block_number: 100, log_address: ESCROW } as never,
        ]);
      const prepare = jest.mocked(transitions.readApprovedSweepExecution);
      prepare.mockReset().mockResolvedValue({ batchId: 7 } as never);
      const controller = new TreasuryController();
      Reflect.set(controller, 'sweepGate', new SweepBatchGate(await payoutEligibility()));
      const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await controller.authorizeExactSweep(
        { params: { batchId: '7' }, body: { actor: 'executor' }, headers: {} } as never,
        response as never,
      );
      expect(response.status).toHaveBeenCalledWith(status);
      expect(prepare).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    },
  );
});
