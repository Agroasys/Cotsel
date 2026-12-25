/** SPDX-License-Identifier: Apache-2.0 */
import { Transaction } from 'ethers';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { createRawPrivateKeyGaslessSettlementExecutor } from '../src/core/gaslessRawPrivateKeyExecutor';
import type { GaslessRelayerBroadcastLock } from '../src/core/gaslessRelayerRuntime';
import {
  config,
  createFakeManagedSignerDependencies,
} from './helpers/gaslessManagedSignerFixtures';

jest.mock('@agroasys/sdk/rpc/failoverProvider', () => ({ createManagedRpcProvider: jest.fn() }));

const word = (digit: string) => `0x${digit.repeat(64)}`;

/** Runs one job after another, like the PostgreSQL lock that every relayed transaction shares. */
function queueLock(): GaslessRelayerBroadcastLock {
  let last: Promise<unknown> = Promise.resolve();
  return {
    runExclusive<T>(work: () => Promise<T>): Promise<T> {
      const run = last.then(work);
      last = run.catch(() => undefined);
      return run;
    },
  } as GaslessRelayerBroadcastLock;
}

describe('sponsored USDC transfer', () => {
  it('chooses its nonce while it holds the signing lock', async () => {
    const { provider, recordTransactionOutcome } = createFakeManagedSignerDependencies();
    const nonces: number[] = [];
    jest.mocked(createManagedRpcProvider).mockReturnValue({
      ...provider,
      // A node counts a transaction only after it was sent.
      getTransactionCount: async () => nonces.length,
      broadcastTransaction: async (signed: string) => {
        nonces.push(Transaction.from(signed).nonce);
        throw new Error('synthetic lost answer');
      },
    } as never);
    const executor = createRawPrivateKeyGaslessSettlementExecutor(
      { ...config, gaslessExecutorPrivateKey: word('7') },
      recordTransactionOutcome,
      undefined,
      undefined,
      undefined,
      queueLock(),
    );
    const transfer = (platformTransferId: string) =>
      executor.executeWalletUsdcTransfer({
        action: 'wallet_usdc_transfer',
        platformTransferId,
        chainId: config.chainId,
        tokenAddress: config.usdcAddress,
        authorizationDomainName: 'USDC',
        from: `0x${'2'.repeat(40)}`,
        to: `0x${'3'.repeat(40)}`,
        value: '1000000',
        validAfter: '0',
        validBefore: '4102444800',
        nonce: word('4'),
        v: 27,
        r: word('5'),
        s: word('6'),
        requestId: `request-${platformTransferId}`,
      });

    await Promise.allSettled([transfer('first'), transfer('second')]);
    expect(nonces).toEqual([0, 1]);
  });
});
