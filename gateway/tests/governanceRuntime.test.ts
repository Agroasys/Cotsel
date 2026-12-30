/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Pool } from 'pg';
import { GovernanceDirectSignMonitor } from '../src/core/governanceDirectSignMonitor';
import { createGovernanceRuntime } from '../src/governanceRuntime';
import { Logger } from '../src/logging/logger';
import { baseTestGatewayConfig } from './support/testConfig';

jest.mock('@agroasys/sdk/rpc/failoverProvider', () => ({ createManagedRpcProvider: jest.fn() }));

const escrow = '0x0000000000000000000000000000000000000011';
const config = { ...baseTestGatewayConfig, chainId: 31337, escrowAddress: escrow };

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
        orderEscrowV2Codehash: `0x${'c'.repeat(64)}`,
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
