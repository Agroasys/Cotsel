/** SPDX-License-Identifier: Apache-2.0 */
import path from 'node:path';
import { assertMigrationHistory, runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { testConnection } from '../src/database';
import { createPostgresGaslessNonceReservationStore } from '../src/core/gaslessNonceReservationStore';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';

const local =
  process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ||
  process.env.GATEWAY_TEST_USE_LOCAL_POSTGRES === 'true';
(local ? test : test.skip)(
  'gateway rolls forward from 026 with retained nonce ownership and scoped sessions',
  async () => {
    const db = await createUserActionEnginePostgres('202612230026');
    try {
      const previous = { pool: db.runtime, serviceName: 'gateway', manifestPath: db.manifestPath };
      const current = {
        pool: db.owner,
        serviceName: 'gateway',
        manifestPath: path.resolve(__dirname, '../src/database/migrations.json'),
        runtimeDbUser: db.name,
      };
      await assertMigrationHistory(previous);
      await expect(testConnection(db.runtime)).rejects.toThrow(/202612260027 is missing/);
      const store = createPostgresGaslessNonceReservationStore(db.runtime);
      const terms = {
        chainId: 84532,
        signerAddress: '0x' + '1'.repeat(40),
        transactionNonce: 17,
        requestId: 'request-1',
        applicationRequestId: 'app-1',
        resourceType: 'settlement_handoff' as const,
        resourceId: 'handoff-1',
        operation: 'open_dispute' as const,
        intentHash: '0x' + '1'.repeat(64),
      };
      const retained = await store.reserve(terms);
      const snapshot = async () =>
        (
          await db.runtime.query(
            'SELECT * FROM gasless_nonce_reservations WHERE reservation_id=$1',
            [retained.reservationId],
          )
        ).rows;
      const before = await snapshot();
      expect(before).toHaveLength(1);
      const blocker = await db.runtime.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM gasless_nonce_reservations');
        await expect(runVersionedMigrations(current)).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      await assertMigrationHistory(previous);
      expect(await snapshot()).toEqual(before);
      await expect(runVersionedMigrations(current)).resolves.toMatchObject({
        applied: [{ version: '202612260027' }],
      });
      await expect(assertMigrationHistory(previous)).rejects.toThrow(
        /202612260027 is missing from the manifest/,
      );
      await testConnection(db.runtime);
      await expect(runVersionedMigrations(current)).resolves.toMatchObject({ applied: [] });
      await expect(
        store.reserve({
          ...terms,
          requestId: 'another',
          resourceId: 'another',
          intentHash: '0x' + '2'.repeat(64),
        }),
      ).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
      await store.reserve({
        ...terms,
        transactionNonce: 18,
        requestId: 'new',
        applicationRequestId: 'app-2',
        resourceId: 'handoff-2',
      });
      await testConnection(db.runtime);
    } finally {
      await db.close();
    }
  },
  60_000,
);
