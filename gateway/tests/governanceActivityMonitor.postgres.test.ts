/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { AgroasysEscrow__factory } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import {
  classifyFinalizedGovernanceActivity,
  createGovernanceActivityMonitor,
} from '../src/core/governanceActivityMonitor';
import { buildSigningPayloadDraft, finalizeSigningPayload } from '../src/core/governanceSigning';
import { Logger } from '../src/logging/logger';
import { dockerAvailable, withGovernancePostgres } from './helpers/governancePostgresHarness';
import { baseTestGatewayConfig } from './support/testConfig';

jest.mock('@agroasys/sdk/rpc/failoverProvider', () => ({ createManagedRpcProvider: jest.fn() }));

const hash = (character: string) => `0x${character.repeat(64)}`;
const escrow = '0x0000000000000000000000000000000000000011';
const signer = '0x0000000000000000000000000000000000000022';
const config = { ...baseTestGatewayConfig, chainId: 31337, escrowAddress: escrow };
const abi = AgroasysEscrow__factory.createInterface();
const transaction = {
  chainId: 31337,
  from: signer,
  to: escrow,
  nonce: 3,
  data: abi.encodeFunctionData('pause'),
  value: '0',
  blockNumber: 10,
};
const prepared = finalizeSigningPayload(
  buildSigningPayloadDraft(
    config,
    {
      actionId: 'governance-action',
      intentKey: 'governance-intent',
      actionType: 'pause',
      contractMethod: 'pause',
      proposalId: null,
      targetAddress: null,
      expiresAt: '2026-12-06T12:00:10.000Z',
      auditReference: 'INC-2026',
      nonce: 3,
    },
    signer,
  ),
  {
    chainId: 31337,
    blockNumber: 9,
    blockHash: hash('9'),
    simulatedAt: '2026-12-06T12:00:00.000Z',
    providerIdentity: `sha256:${'a'.repeat(64)}`,
    result: 'success',
    returnDataHash: 'b'.repeat(64),
    pointInTimeOnly: true,
  },
);

test('classifies exact intent, unknown hash, mismatched sender and late canonical execution', () => {
  const observedAt = Date.parse('2026-12-06T12:00:05.000Z') / 1000;
  const action = { actionId: prepared.actionId, signing: prepared, errorCode: null };
  expect(classifyFinalizedGovernanceActivity(action, transaction, observedAt)).toBe('matched');
  expect(classifyFinalizedGovernanceActivity(undefined, transaction, observedAt)).toBe('unmatched');
  expect(
    classifyFinalizedGovernanceActivity(action, { ...transaction, from: escrow }, observedAt),
  ).toBe('intent_mismatch');
  expect(classifyFinalizedGovernanceActivity(action, transaction, observedAt + 5)).toBe(
    'late_broadcast',
  );
  expect(
    classifyFinalizedGovernanceActivity(
      { ...action, errorCode: 'LATE_BROADCAST_CONFIRMED' },
      transaction,
      observedAt,
    ),
  ).toBe('late_broadcast');
});

(dockerAvailable ? test : test.skip)(
  'records one finalized incident across parallel scans and stops on lost canonicality',
  async () => {
    await withGovernancePostgres(async (port) => {
      const pool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'postgres',
        password: 'postgres',
        database: 'gateway_test',
      });
      const notify = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
      try {
        const db = await pool.connect();
        try {
          await db.query("SET app.runtime_db_user = 'gateway_runtime'");
          await db.query(
            readFileSync(
              join(__dirname, '../src/database/schema/022_governance_activity_cursor.sql'),
              'utf8',
            ),
          );
        } finally {
          db.release();
        }
        const block = {
          number: 10,
          hash: hash('a'),
          timestamp: Date.parse('2026-12-06T12:00:05Z') / 1000,
        };
        const event = abi.getEvent('Paused');
        if (!event) throw new Error('Escrow pause event missing');
        const { data, topics } = abi.encodeEventLog(event, [signer]);
        const log = {
          address: escrow,
          ...{ data, topics },
          blockNumber: 10,
          blockHash: hash('a'),
          transactionHash: hash('b'),
          index: 1,
          removed: false,
        };
        const getBlock = jest.fn().mockResolvedValue(block);
        const getLogs = jest.fn().mockResolvedValue([log]);
        jest.mocked(createManagedRpcProvider).mockImplementation(
          () =>
            ({
              getNetwork: async () => ({ chainId: 31337n }),
              getBlock,
              getLogs,
              getTransaction: async () => ({
                ...transaction,
                value: 0n,
                chainId: 31337n,
                hash: hash('b'),
                blockHash: hash('a'),
              }),
              getTransactionReceipt: async () => ({
                status: 1,
                hash: hash('b'),
                blockHash: hash('a'),
                logs: [log],
              }),
            }) as unknown as ReturnType<typeof createManagedRpcProvider>,
        );
        const scan = createGovernanceActivityMonitor(pool, config, 10);
        await Promise.all([scan(), scan()]);
        const rows = await pool.query(
          "SELECT actor_wallet_address, status, metadata FROM audit_log WHERE event_type = 'governance.activity_exception'",
        );
        expect(rows.rows).toEqual([
          expect.objectContaining({
            actor_wallet_address: signer,
            status: 'exception',
            metadata: expect.objectContaining({
              classification: 'unmatched',
              transactionHash: hash('b'),
            }),
          }),
        ]);
        expect(notify).toHaveBeenCalledTimes(1);
        await scan();
        expect(notify).toHaveBeenCalledTimes(1);

        block.hash = hash('c');
        await expect(scan()).rejects.toThrow('lost canonicality');
        expect(
          (await pool.query('SELECT last_block_hash FROM governance_activity_cursor')).rows,
        ).toEqual([{ last_block_hash: hash('a') }]);
      } finally {
        notify.mockRestore();
        await pool.end();
      }
    });
  },
  45_000,
);
