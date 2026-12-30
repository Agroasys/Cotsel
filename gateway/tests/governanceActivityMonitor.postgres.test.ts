/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Interface, makeError } from 'ethers';
import { Pool } from 'pg';
import { AgroasysEscrow__factory } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { appendAuditLogEntry } from '../src/core/auditLogStore';
import {
  classifyFinalizedGovernanceActivity,
  createGovernanceActivityMonitor,
} from '../src/core/governanceActivityMonitor';
import { buildSigningPayloadDraft, finalizeSigningPayload } from '../src/core/governanceSigning';
import { deliverGovernanceAlerts } from '../src/core/governanceAlertDelivery';
import { GovernanceDirectSignMonitor } from '../src/core/governanceDirectSignMonitor';
import { createGovernanceRuntime } from '../src/governanceRuntime';
import { Logger } from '../src/logging/logger';
import { dockerAvailable, withGovernancePostgres } from './helpers/governancePostgresHarness';
import { baseTestGatewayConfig } from './support/testConfig';

jest.mock('@agroasys/sdk/rpc/failoverProvider', () => ({ createManagedRpcProvider: jest.fn() }));

const hash = (character: string) => `0x${character.repeat(64)}`;
const escrow = '0x0000000000000000000000000000000000000011';
const signer = '0x0000000000000000000000000000000000000022';
const registry = '0x0000000000000000000000000000000000000033';
const registryAbi = new Interface([
  'function escrow() view returns (address)',
  'function recoveryRegistry() view returns (address)',
  'event ProtectionAdvanced(uint8 indexed scope, uint256 indexed tradeId, uint256 generation)',
  'event EmergencyTreasurySweepApproved(bytes32 indexed batchReference, bytes32 indexed intentHash, address indexed administrator, uint256 approvalCount)',
  'function approveEmergencyTreasurySweep((bytes32,uint256,address,uint256,uint256))',
]);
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

describe('the expected recovery registry', () => {
  const cursorless = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const scanWith = (onChain: string | null, expected: string | null | undefined) => {
    const getLogs = jest.fn(async () => []);
    jest.mocked(createManagedRpcProvider).mockImplementation(
      () =>
        ({
          getNetwork: async () => ({ chainId: 31337n }),
          getBlock: async () => ({ number: 10, hash: hash('a'), timestamp: 1 }),
          getLogs,
          call: jest.fn(async ({ to }: { to: string }) => {
            if (to !== escrow) return registryAbi.encodeFunctionResult('escrow', [escrow]);
            return onChain === null
              ? '0x'
              : registryAbi.encodeFunctionResult('recoveryRegistry', [onChain]);
          }),
        }) as unknown as ReturnType<typeof createManagedRpcProvider>,
    );
    const scan = createGovernanceActivityMonitor(
      cursorless,
      { ...config, governanceRecoveryRegistry: expected },
      10,
    );
    return { scan, getLogs };
  };

  test.each([
    ['an empty RPC answer for a successor escrow', null, registry, 'does not match'],
    ['a registry on an escrow configured without one', registry, null, 'does not match'],
    [
      'a different registry',
      '0x0000000000000000000000000000000000000044',
      registry,
      'does not match',
    ],
    ['no configured registry', null, undefined, 'GATEWAY_GOVERNANCE_RECOVERY_REGISTRY'],
  ])('refuses %s before reading logs', async (_case, onChain, expected, message) => {
    const { scan, getLogs } = scanWith(onChain, expected);
    await expect(scan()).rejects.toThrow(message);
    expect(getLogs).not.toHaveBeenCalled();
  });
});

test('reports missing finalized scan configuration for an active escrow', async () => {
  const pool = new Pool();
  const startMonitor = jest
    .spyOn(GovernanceDirectSignMonitor.prototype, 'start')
    .mockImplementation(() => undefined);
  const notify = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
  try {
    createGovernanceRuntime(config, pool).start();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK'),
      {
        eventType: 'governance.activity_scan_failed',
        chainId: config.chainId,
        escrowAddress: escrow,
      },
    );
    notify.mockClear();

    createGovernanceRuntime({ ...config, governanceActivityStartBlock: 10 }, pool).start();
    expect(notify).toHaveBeenCalledWith(
      'Governance alert delivery requires its CloudWatch log group and stream',
      expect.objectContaining({ eventType: 'governance.activity_scan_failed' }),
    );
    notify.mockClear();
    createGovernanceRuntime(baseTestGatewayConfig, pool).start();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    notify.mockRestore();
    startMonitor.mockRestore();
    await pool.end();
  }
});

test('scans both escrow versions, also when the first scan fails', async () => {
  const orderEscrow = '0x0000000000000000000000000000000000000044';
  const scanned: unknown[] = [];
  const pool = {
    query: async (_sql: string, [, address]: unknown[]) => {
      scanned.push(address);
      throw new Error('scan failed');
    },
  } as unknown as Pool;
  let scan: (() => Promise<void>) | undefined;
  const startMonitor = jest
    .spyOn(GovernanceDirectSignMonitor.prototype, 'start')
    .mockImplementation(function (this: GovernanceDirectSignMonitor) {
      scan = (this as unknown as { options: { scanFinalizedActivity: () => Promise<void> } })
        .options.scanFinalizedActivity;
    });
  const notify = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
  try {
    createGovernanceRuntime(
      {
        ...config,
        governanceActivityStartBlock: 10,
        orderEscrowV2Address: orderEscrow,
        orderEscrowV2Codehash: hash('c'),
        orderEscrowV2DeploymentBlock: 12,
      },
      pool,
    ).start();
    await expect(scan!()).rejects.toThrow('scan failed');
    expect(scanned).toEqual([orderEscrow, escrow]);
    expect(notify).toHaveBeenCalledWith(
      'Finalized scan of the order escrow failed',
      expect.objectContaining({ eventType: 'governance.activity_scan_failed' }),
    );
  } finally {
    notify.mockRestore();
    startMonitor.mockRestore();
  }
});

(dockerAvailable ? test : test.skip).each([
  {
    eventSource: escrow,
    moduleEnabled: false,
    event: 'Paused',
    preparedIntent: undefined,
    revertData: '0x' as string | null,
    eventType: 'governance.activity_exception',
  },
  {
    eventSource: escrow,
    moduleEnabled: false,
    event: 'Paused',
    preparedIntent: undefined,
    revertData: null,
    eventType: 'governance.activity_exception',
  },
  {
    eventSource: registry,
    moduleEnabled: true,
    event: 'ProtectionAdvanced',
    preparedIntent: undefined,
    revertData: '0x',
    eventType: 'governance.activity_exception',
  },
  {
    eventSource: escrow,
    moduleEnabled: false,
    event: 'DisputeApproved',
    preparedIntent: undefined,
    revertData: '0x',
    eventType: 'governance.dispute_activity_unrecorded',
  },
  ...[undefined, hash('d'), hash('e')].map((preparedIntent) => ({
    eventSource: registry,
    moduleEnabled: true,
    event: 'EmergencyTreasurySweepApproved',
    preparedIntent,
    revertData: '0x',
    eventType: 'governance.activity_exception',
  })),
])(
  'checks finalized $event from $eventSource (prepared intent $preparedIntent, revert data $revertData)',
  async ({ eventSource, moduleEnabled, event, preparedIntent, revertData, eventType }) => {
    await withGovernancePostgres(async (port) => {
      const pool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'postgres',
        password: 'postgres',
        database: 'gateway_test',
      });
      const runtimeConfig = {
        host: '127.0.0.1',
        port,
        user: 'gateway_runtime',
        password: 'gateway-runtime-test',
        database: 'gateway_test',
        options: '-c app.service_name=gateway',
      };
      const runtime = new Pool(runtimeConfig);
      const notify = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
      const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined);
      const matched = preparedIntent === hash('d');
      const classification = preparedIntent ? 'intent_mismatch' : 'unmatched';
      const isCritical = !matched && eventType === 'governance.activity_exception';
      try {
        const db = await pool.connect();
        try {
          await db.query("SET app.runtime_db_user = 'gateway_runtime'");
          for (const migration of [
            '023_governance_activity_cursor.sql',
            '024_governance_alert_outbox.sql',
          ]) {
            await db.query(
              readFileSync(join(__dirname, '../src/database/schema', migration), 'utf8'),
            );
          }
        } finally {
          db.release();
        }
        const block = {
          number: 10,
          hash: hash('a'),
          timestamp: Date.parse('2026-12-06T12:00:05Z') / 1000,
        };
        const deadline = block.timestamp + 30;
        const approvalData = registryAbi.encodeFunctionData('approveEmergencyTreasurySweep', [
          [hash('f'), 42, escrow, deadline, 2],
        ]);
        const emergency = event === 'EmergencyTreasurySweepApproved';
        const { data, topics } = emergency
          ? registryAbi.encodeEventLog(event, [hash('f'), hash('d'), signer, 1])
          : moduleEnabled
            ? registryAbi.encodeEventLog('ProtectionAdvanced', [2, 7, 3])
            : event === 'DisputeApproved'
              ? abi.encodeEventLog('DisputeApproved', [7, signer, 1, 2])
              : abi.encodeEventLog('Paused', [signer]);
        if (preparedIntent) {
          await appendAuditLogEntry(runtime, {
            eventType: 'treasury.sweep_batch.emergency_approval_prepared',
            route: '/treasury/sweep-batches/1/prepare-execution',
            method: 'POST',
            requestId: 'prepare-emergency-approval',
            actionId: hash('f'),
            status: 'success',
            metadata: {
              preparation: {
                emergency: { action: 'approve', intentHash: preparedIntent },
                simulationBlockNumber: 9,
                expiresAt: new Date(deadline * 1000).toISOString(),
                txRequest: { ...transaction, to: registry, data: approvalData },
              },
            },
          });
        }
        const log = {
          address: eventSource,
          ...{ data, topics },
          blockNumber: 10,
          blockHash: hash('a'),
          transactionHash: hash('b'),
          index: 1,
          removed: false,
        };
        const getBlock = jest.fn().mockResolvedValue(block);
        const getLogs = jest.fn(
          async ({ address, topics }: { address: string | string[]; topics: string[][] }) =>
            [address].flat().includes(eventSource) && topics[0].includes(log.topics[0])
              ? [log]
              : [],
        );
        const call = jest.fn(
          async ({ to, data }: { to: string; data: string; blockTag: number }) => {
            if (to === escrow) {
              if (!moduleEnabled) {
                throw makeError(
                  'Legacy escrow does not implement registry getter',
                  'CALL_EXCEPTION',
                  {
                    action: 'call',
                    data: revertData,
                    reason: null,
                    transaction: { to, data },
                    invocation: null,
                    revert: null,
                    info: { error: { code: -32000, message: 'execution reverted' } },
                  },
                );
              }
              return registryAbi.encodeFunctionResult('recoveryRegistry', [registry]);
            }
            return registryAbi.encodeFunctionResult('escrow', [escrow]);
          },
        );
        jest.mocked(createManagedRpcProvider).mockImplementation(
          () =>
            ({
              getNetwork: async () => ({ chainId: 31337n }),
              getBlock,
              getLogs,
              call,
              getTransaction: async () => ({
                ...transaction,
                data: emergency ? approvalData : transaction.data,
                to: eventSource,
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
        const cohort = { ...config, governanceRecoveryRegistry: moduleEnabled ? registry : null };
        await expect(createGovernanceActivityMonitor(pool, cohort, 11)()).rejects.toThrow(
          'start block has not reached finality',
        );
        expect(getLogs).not.toHaveBeenCalled();
        const scan = createGovernanceActivityMonitor(runtime, cohort, 10);
        if (moduleEnabled) {
          call
            .mockResolvedValueOnce(registryAbi.encodeFunctionResult('recoveryRegistry', [registry]))
            .mockResolvedValueOnce(registryAbi.encodeFunctionResult('escrow', [signer]));
          await expect(scan()).rejects.toThrow('does not belong to the configured escrow');
          expect(await pool.query('SELECT 1 FROM governance_activity_cursor')).toMatchObject({
            rowCount: 0,
          });
          expect(getLogs).not.toHaveBeenCalled();
        }
        await Promise.all([scan(), scan()]);
        expect(getLogs).toHaveBeenCalledWith(
          expect.objectContaining({
            topics: [expect.arrayContaining([topics[0]])],
          }),
        );
        expect(call).toHaveBeenCalledWith({
          to: escrow,
          data: registryAbi.encodeFunctionData('recoveryRegistry'),
          blockTag: 10,
        });
        const rows = await pool.query(
          'SELECT actor_wallet_address, status, metadata FROM audit_log WHERE event_type = $1',
          [eventType],
        );
        expect(rows.rows).toEqual(
          matched
            ? []
            : [
                expect.objectContaining({
                  actor_wallet_address: signer,
                  status: 'exception',
                  metadata: expect.objectContaining({
                    classification,
                    transactionHash: hash('b'),
                    receiptStatus: 1,
                    logs: [expect.objectContaining({ address: eventSource, topics })],
                  }),
                }),
              ],
        );
        const queued = await pool.query(
          'SELECT request_id, classification FROM governance_alert_outbox',
        );
        expect(queued.rows).toEqual(
          isCritical
            ? [
                {
                  request_id: `governance-activity:31337:${escrow}:${hash('b')}`,
                  classification,
                },
              ]
            : [],
        );
        expect(notify).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(isCritical || matched ? 0 : 1);
        await scan();
        expect(warn).toHaveBeenCalledTimes(isCritical || matched ? 0 : 1);

        const unavailable = jest.fn(async () => {
          throw new Error('alert transport unavailable');
        });
        if (isCritical) {
          await expect(deliverGovernanceAlerts(runtime, unavailable)).rejects.toThrow(
            'alert transport unavailable',
          );
          expect(unavailable).toHaveBeenCalledTimes(1);
          expect(await pool.query('SELECT 1 FROM governance_alert_outbox')).toMatchObject({
            rowCount: 1,
          });
        }
        await pool.query(
          "UPDATE governance_alert_outbox SET retry_after = clock_timestamp() - interval '1 second'",
        );
        const afterRestart = jest.fn(async () => undefined);
        const restarted = new Pool(runtimeConfig);
        try {
          await Promise.all([
            deliverGovernanceAlerts(restarted, afterRestart),
            deliverGovernanceAlerts(restarted, afterRestart),
          ]);
        } finally {
          await restarted.end();
        }
        expect(afterRestart).toHaveBeenCalledTimes(isCritical ? 1 : 0);
        expect(await pool.query('SELECT 1 FROM governance_alert_outbox')).toMatchObject({
          rowCount: 0,
        });

        block.hash = hash('c');
        await expect(scan()).rejects.toMatchObject({
          reason: 'CURSOR_NON_CANONICAL',
          message: expect.stringContaining('lost canonicality'),
        });
        expect(
          (await pool.query('SELECT last_block_hash FROM governance_activity_cursor')).rows,
        ).toEqual([{ last_block_hash: hash('a') }]);
      } finally {
        notify.mockRestore();
        warn.mockRestore();
        await Promise.all([runtime.end(), pool.end()]);
      }
    });
  },
  45_000,
);
