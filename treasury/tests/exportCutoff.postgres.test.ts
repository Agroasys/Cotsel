/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * What an export says about order escrow V2 fees that were known at its cutoff and booked only after it.
 */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;
const word = (digit: string) => `0x${digit.repeat(64)}`;
const ORDER = word('1');

describePostgres('order escrow V2 fees at the cutoff of an export', () => {
  jest.setTimeout(120_000);
  let cleanup: () => Promise<void>;
  let database: Pool;
  let queries: typeof import('../src/database/queries');
  let closeConnection: () => Promise<void>;
  let store: import('../src/database/exportSnapshotStore').ExportSnapshotStore;
  let next = 0;

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_cutoff');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    queries = await import('../src/database/queries');
    ({ closeConnection } = await import('../src/database/connection'));
    const { ExportSnapshotStore } = await import('../src/database/exportSnapshotStore');
    database = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
    store = new ExportSnapshotStore(database as never);
  });
  afterAll(async () => {
    await database?.end();
    await closeConnection?.();
    await cleanup?.();
  });
  beforeEach(() =>
    database.query('TRUNCATE treasury_order_v2_fee_events, treasury_ledger_entries CASCADE'),
  );

  const recordFee = async (disposition: 'BOOKED' | 'QUARANTINED') => {
    next += 1;
    await queries.recordOrderV2FeeEvent({ chainId: 31337, escrowAddress: `0x${'e2'.repeat(20)}` }, {
      eventName: 'OriginReleased',
      effect: {
        orderKey: ORDER,
        disposition,
        ...(disposition === 'BOOKED'
          ? { components: [{ componentType: 'PLATFORM_FEE', amountRaw: '1004', metadata: {} }] }
          : { reason: 'test' }),
      },
      amountRaw: '1004',
      txHash: word('c'),
      logIndex: next,
      logIdentityHash: 'd'.repeat(64),
      blockNumber: 100 + next,
      blockHash: word('f'),
      occurredAt: new Date('2026-12-01'),
    } as never);
    const result = await database.query('SELECT max(id) AS id FROM treasury_order_v2_fee_events');
    return result.rows[0].id as number;
  };
  const resolve = async (feeEventId: number, action: 'REVERSE' | 'RESTORE') => {
    const { id } = await queries.insertOrderV2Resolution({
      feeEventId,
      action,
      finding: null,
      components:
        action === 'RESTORE'
          ? [{ componentType: 'PLATFORM_FEE', amountRaw: '1004', metadata: {} }]
          : null,
      sweepEvidence: null,
      reason: 'test',
      evidenceReference: 'case',
      actor: 'user:maker',
    } as never);
    await queries.decideOrderV2Resolution({
      resolutionId: id,
      decision: 'APPROVED',
      actor: 'user:checker',
      note: null,
    });
  };
  const now = async () => {
    const result = await database.query('SELECT NOW()::timestamp AS now');
    await database.query('SELECT pg_sleep(0.01)');
    return result.rows[0].now as Date;
  };
  /** What the exports of both versions say that they leave out at this cutoff. */
  const omittedAt = async (cutoff: Date) => {
    const omitted = [];
    for (const scope of ['V1', 'V2'] as const) {
      const job = await store.create(`cutoff-${(next += 1)}`, 'key', cutoff, scope);
      const owner = randomUUID();
      await store.claim(job.id, owner, 60);
      omitted.push(await store.capture(job.id, owner, 6000));
    }
    return { V1: omitted[0], V2: omitted[1] };
  };
  const NOTHING = {
    entryCount: '0',
    entryAmountRaw: '0',
    quarantinedFeeCount: '0',
    quarantinedFeeAmountRaw: '0',
  };
  const NOT_BOOKED = {
    ...NOTHING,
    quarantinedFeeCount: '1',
    quarantinedFeeAmountRaw: '1004',
  };
  const BOOKED = { ...NOTHING, entryCount: '1', entryAmountRaw: '1004' };

  it('counts an ordinary fee once, and nothing before it was known', async () => {
    const before = await now();
    await recordFee('BOOKED');
    expect(await omittedAt(await now())).toEqual({ V1: BOOKED, V2: NOTHING });
    expect(await omittedAt(before)).toEqual({ V1: NOTHING, V2: NOTHING });
  });

  it('names a fee that was reversed and booked again after the cutoff', async () => {
    const fee = await recordFee('BOOKED');
    const cutoff = await now();
    await resolve(fee, 'REVERSE');
    expect(await omittedAt(cutoff)).toEqual({ V1: NOT_BOOKED, V2: NOT_BOOKED });
    await resolve(fee, 'RESTORE');
    expect(await omittedAt(cutoff)).toEqual({ V1: NOT_BOOKED, V2: NOT_BOOKED });
    expect(await omittedAt(await now())).toEqual({ V1: BOOKED, V2: NOTHING });
  });

  it('names a fee that was quarantined at the cutoff and booked after it', async () => {
    const fee = await recordFee('QUARANTINED');
    const cutoff = await now();
    await resolve(fee, 'RESTORE');
    expect(await omittedAt(cutoff)).toEqual({ V1: NOT_BOOKED, V2: NOT_BOOKED });
    expect(await omittedAt(await now())).toEqual({ V1: BOOKED, V2: NOTHING });
  });

  it('names a fee that came back in another block after the cutoff, and none that stayed away', async () => {
    const fee = await recordFee('BOOKED');
    const cutoff = await now();
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
        [fee],
      );
      await client.query(
        "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE order_v2_fee_event_id = $1",
        [fee],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await omittedAt(cutoff)).toEqual({ V1: NOTHING, V2: NOTHING });
    await resolve(await recordFee('BOOKED'), 'RESTORE');
    expect(await omittedAt(cutoff)).toEqual({ V1: NOT_BOOKED, V2: NOT_BOOKED });
    expect(await omittedAt(await now())).toEqual({ V1: BOOKED, V2: NOTHING });
  });
});
