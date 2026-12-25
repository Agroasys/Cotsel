/** SPDX-License-Identifier: Apache-2.0 */
import { id, Transaction, Wallet } from 'ethers';
import { createEthersGaslessSettlementExecutor } from '../src/core/gaslessExecutorFactory';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { config } from './helpers/gaslessManagedSignerFixtures';

jest.mock('@agroasys/sdk/rpc/failoverProvider', () => ({ createManagedRpcProvider: jest.fn() }));

/**
 * V1 create-trade and order escrow V2 sign with one key. The lock they share must cover nonce, signature
 * and broadcast, and it must be free again while V1 waits for the confirmation.
 */
test('version 1 holds the shared signing lock from the nonce to the broadcast, and not longer', async () => {
  const steps: string[] = [];
  const step =
    <T>(name: string, value: T) =>
    async () => {
      steps.push(name);
      return value;
    };
  const word = `0x${'0'.repeat(64)}`;
  jest.mocked(createManagedRpcProvider).mockReturnValue({
    getBalance: async () => 10n ** 18n,
    call: async () => word,
    estimateGas: async () => 100_000n,
    getNetwork: async () => ({ chainId: BigInt(config.chainId) }),
    getFeeData: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n, gasPrice: 10n }),
    getTransactionCount: step('nonce', 7),
    resolveName: async (name: string) => name,
    broadcastTransaction: async (raw: string) => {
      steps.push('broadcast');
      return {
        hash: Transaction.from(raw).hash,
        wait: async () => {
          steps.push('wait');
          throw new Error('not confirmed yet');
        },
      };
    },
  } as never);
  const executor = createEthersGaslessSettlementExecutor(
    { ...config, gaslessExecutorPrivateKey: id('synthetic relayer') },
    {
      recordTransactionOutcome: {
        recordPrepared: step('prepared', undefined),
        markConfirmationPending: async () => undefined,
        markBroadcastUnknown: async () => undefined,
      } as never,
      nonceReservationStore: {} as never,
      signingLock: {
        async runExclusive(work) {
          steps.push('lock');
          try {
            return await work();
          } finally {
            steps.push('unlock');
          }
        },
      },
    },
  );
  const wallet = Wallet.createRandom();
  await expect(
    executor.executeCreateTrade({
      action: 'create_trade',
      requestId: 'request',
      handoffId: 'handoff',
      buyerAddress: wallet.address,
      supplierAddress: wallet.address,
      totalAmount: '5',
      logisticsAmount: '1',
      platformFeesAmount: '1',
      supplierFirstTranche: '2',
      supplierSecondTranche: '1',
      ricardianHash: word,
      buyerAuthorization: { nonce: '0', deadline: '1', signature: '0x' },
      usdcAuthorization: {
        validAfter: '0',
        validBefore: '1',
        nonce: word,
        v: 27,
        r: word,
        s: word,
      },
    } as never),
  ).rejects.toThrow('requires reconciliation');
  expect(steps).toEqual(['lock', 'nonce', 'prepared', 'broadcast', 'unlock', 'wait']);
});
