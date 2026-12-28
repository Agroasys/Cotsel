/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { RelayerNoncePostureService } from '../src/core/relayerNoncePosture';
import type { RpcObserver } from '../src/core/rpcObservation';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { baseTestGatewayConfig } from './support/testConfig';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
const signer = `0x${'1'.repeat(40)}`;
const config = { ...baseTestGatewayConfig, chainId: 31337 };
const transactionHash = (nonce: number) => `0x${nonce.toString(16).padStart(64, '0')}`;

async function reserve(
  pool: Pool,
  nonce: number,
  outcome: string | null,
  chainId = 31337,
  signerAddress = signer,
) {
  const signed = outcome !== null;
  await pool.query(
    `INSERT INTO gasless_nonce_reservations
       (reservation_id, chain_id, signer_address, transaction_nonce, request_id,
        application_request_id, resource_type, resource_id, operation, intent_hash,
        reservation_status, lease_token, signed_transaction_hash, signed_at, signing_started_at)
     VALUES ($1,$2,$3,$4,$5,$6,'settlement_handoff',$7,'open_dispute',$8,$9,$10,$11,$12,now())`,
    [
      randomUUID(),
      chainId,
      signerAddress,
      nonce,
      `signing-${chainId}-${nonce}`,
      `request-${nonce}`,
      `handoff-${nonce}`,
      `0x${'a'.repeat(64)}`,
      signed ? 'signed' : 'signing',
      randomUUID(),
      signed ? transactionHash(nonce) : null,
      signed ? new Date() : null,
    ],
  );
  if (!signed) return;
  await pool.query(
    `INSERT INTO gasless_transaction_outcomes
       (transaction_hash, application_request_id, resource_type, resource_id, operation, chain_id,
        signer_address, transaction_nonce, transaction_type, destination_address, value_wei,
        gas_limit, gas_price_wei, calldata_hash, intent_hash, outcome_status)
     VALUES ($1,$2,'settlement_handoff',$3,'open_dispute',$4,$5,$6,0,$5,0,21000,1,$7,$7,$8)`,
    [
      transactionHash(nonce),
      `request-${nonce}`,
      `handoff-${nonce}`,
      chainId,
      signerAddress,
      nonce,
      `0x${'a'.repeat(64)}`,
      outcome,
    ],
  );
}

const chainAt =
  (nonce: number): RpcObserver =>
  async (_url, method) =>
    method === 'eth_chainId' ? '0x7a69' : `0x${nonce.toString(16)}`;

suite('relayer nonce posture under runtime privileges', () => {
  jest.setTimeout(60_000);

  test('names what blocks later transactions and finds a nonce nobody holds', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const read = async (chainNonce: number) =>
        (await new RelayerNoncePostureService(config, pool, chainAt(chainNonce)).getNoncePosture())
          .signers;
      expect(await read(0)).toEqual([]);

      await reserve(pool, 1, 'reverted');
      await reserve(pool, 3, 'broadcast_unknown');
      await reserve(pool, 4, null);
      await reserve(pool, 9, null, 1);

      const [atGap] = await read(2);
      expect(atGap).toMatchObject({
        signerAddress: signer,
        chainNonce: '2',
        highestReservedNonce: '4',
        missingNonce: '2',
        unresolved: 2,
      });
      expect(atGap.blockers).toMatchObject([
        { nonce: '3', reservationStatus: 'signed', outcomeStatus: 'broadcast_unknown' },
        { nonce: '4', reservationStatus: 'signing', outcomeStatus: null, transactionHash: null },
      ]);
      expect((await read(3))[0].missingNonce).toBeNull();
    } finally {
      await database.close();
    }
  });

  test('says when more signers exist than it returns', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const read = () => new RelayerNoncePostureService(config, pool, chainAt(0)).getNoncePosture();
      for (let index = 1; index <= 5; index += 1)
        await reserve(pool, index, 'reverted', 31337, `0x${String(index).repeat(40)}`);
      expect((await read()).complete).toBe(true);
      await reserve(pool, 6, 'reverted', 31337, `0x${'6'.repeat(40)}`);
      const posture = await read();
      expect(posture.signers).toHaveLength(5);
      expect(posture.complete).toBe(false);
    } finally {
      await database.close();
    }
  });

  test('keeps the recorded evidence when the chain cannot be read, and never trusts a wrong chain', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      await reserve(pool, 3, null);
      for (const observe of [
        async () => Promise.reject(new Error('down')),
        async () => '0x1',
      ] as RpcObserver[]) {
        const { signers } = await new RelayerNoncePostureService(
          config,
          pool,
          observe,
        ).getNoncePosture();
        expect(signers[0]).toMatchObject({
          chainNonce: null,
          pendingNonce: null,
          missingNonce: null,
          unresolved: 1,
        });
      }
    } finally {
      await database.close();
    }
  });
});
