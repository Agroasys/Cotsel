import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import { loadFixture, mine, time } from '@nomicfoundation/hardhat-network-helpers';
import {
  reconcileOrderEscrowV2,
  type IndexedOrderObservation,
} from '../../reconciliation/src/core/orderEscrowV2Reconciliation';
import { fundOrder } from './helpers/orderEscrowV2';
import {
  accept,
  observe,
  refund,
  releaseOrigin,
  remedies,
  resolve,
  scopeOf,
  useLocalServers,
  type Funded,
  type Local,
  type RpcCall,
} from './helpers/orderReconciliation';

/** Real contracts, a real chain process and real HTTP. The indexer answers are the controlled part. */
describe('OrderEscrowV2 reconciliation', () => {
  const { rpc } = useLocalServers();
  type Scope = Awaited<ReturnType<typeof scopeOf>>;
  const provider = async (url?: string) =>
    new ethers.JsonRpcProvider(url ?? (await rpc()), undefined, { cacheTimeout: -1 });
  const review = async (scope: Scope, rows: IndexedOrderObservation[], url?: string) => {
    const connection = await provider(url);
    try {
      return await reconcileOrderEscrowV2(connection, scope, rows);
    } finally {
      connection.destroy();
    }
  };

  const nothing = {
    supplierPaid: '0',
    buyerRefunded: '0',
    logisticsFees: '0',
    platformFees: '0',
    feesKeptBeforeOrigin: '0',
    protectedBalance: '0',
  };
  const outcomes: [
    string,
    Partial<Funded['policy']>,
    (l: Local, o: Funded) => Promise<unknown>,
    object,
  ][] = [
    ['only funding', {}, async () => {}, { protectedBalance: '112500000' }],
    [
      'the first release',
      {},
      releaseOrigin,
      {
        supplierPaid: '59500000',
        logisticsFees: '8000000',
        platformFees: '5000000',
        protectedBalance: '40000000',
      },
    ],
    [
      'both releases after the buyer accepted',
      {},
      async (local, order) => {
        await releaseOrigin(local, order);
        await accept(local, order);
      },
      { supplierPaid: '99500000', logisticsFees: '8000000', platformFees: '5000000' },
    ],
    [
      'a refund of an order that was never handed over',
      { allowsOriginRefund: true, feesKeptBeforeOrigin: 4_000_000n },
      refund,
      { buyerRefunded: '108500000', feesKeptBeforeOrigin: '4000000' },
    ],
    [
      'a resolution before the first release',
      { feesKeptBeforeOrigin: 1_000_000n },
      async (local, order) => {
        await local.escrow.connect(local.buyer).protectDispute(order.orderKey, ethers.id('claim'));
        await resolve(local, order, 30_000_000n, 81_500_000n);
      },
      { supplierPaid: '30000000', buyerRefunded: '81500000', feesKeptBeforeOrigin: '1000000' },
    ],
    [
      'a split after the first release',
      {},
      async (local, order) => {
        await releaseOrigin(local, order);
        await local.escrow.connect(local.buyer).protectDispute(order.orderKey, ethers.id('claim'));
        await resolve(local, order, 25_000_000n, 15_000_000n);
      },
      {
        supplierPaid: '84500000',
        buyerRefunded: '15000000',
        logisticsFees: '8000000',
        platformFees: '5000000',
      },
    ],
    [
      'a resolution after the long stop without a dispute',
      {},
      async (local, order) => {
        await releaseOrigin(local, order);
        await time.increaseTo(order.policy.longStopAt + 1n);
        await resolve(local, order, 40_000_000n, 0n);
      },
      { supplierPaid: '99500000', logisticsFees: '8000000', platformFees: '5000000' },
    ],
  ];
  for (const [name, signed, act, amounts] of outcomes) {
    it(`accounts for every unit after ${name}`, async () => {
      const local = await loadFixture(remedies);
      const order = await fundOrder(local, name, signed);
      await act(local, order);
      expect(await review(await scopeOf(local, order), await observe(local, order))).to.include({
        ...nothing,
        funded: '112500000',
        ...amounts,
      });
    });
  }

  it('reads a long order history in bounded ranges', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    await mine(25);
    await releaseOrigin(local, order);
    await mine(25);
    const seen: RpcCall[] = [];
    const url = await rpc(undefined, seen);
    const [scope, rows] = [await scopeOf(local, order, 7), await observe(local, order)];
    const bounded = await review(scope, rows, url);
    expect(bounded).to.deep.equal(await review({ ...scope, logRange: 10_000 }, rows));
    const ranges = seen
      .filter(({ method }) => method === 'eth_getLogs')
      .map(({ params }) => params[0] as { fromBlock: string; toBlock: string });
    expect(ranges.length).to.be.greaterThan(5);
    let next = scope.fundingBlock;
    for (const { fromBlock, toBlock } of ranges.sort(
      (a, b) => Number(a.fromBlock) - Number(b.fromBlock),
    )) {
      expect(Number(fromBlock)).to.equal(next);
      expect(Number(toBlock) - Number(fromBlock)).to.be.lessThan(7);
      next = Number(toBlock) + 1;
    }
    expect(next).to.equal(scope.checkpoint.number + 1);
  });

  it('refuses evidence that is missing, repeated, altered or from another deployment', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    await releaseOrigin(local, order);
    const [scope, rows] = [await scopeOf(local, order), await observe(local, order)];
    const paid = rows.findIndex(({ eventName }) => eventName === 'OriginReleased');
    const change = (index: number, value: Partial<IndexedOrderObservation>) =>
      rows.map((row, at) => (at === index ? { ...row, ...value } : row));
    const refused: [Scope, IndexedOrderObservation[], string][] = [
      [scope, rows.filter((_row, at) => at !== paid), 'coverage differs'],
      [scope, [...rows, rows[paid]], 'coverage differs'],
      [scope, change(paid, { escrowAddress: ethers.ZeroAddress }), 'does not match the finalized'],
      [scope, change(paid, { chainId: '1' }), 'does not match the finalized'],
      [
        scope,
        change(paid, { parameters: { ...rows[paid].parameters, principal: '1' } }),
        'do not match the chain',
      ],
      [{ ...scope, codehash: ethers.ZeroHash }, rows, 'reviewed identity'],
      [{ ...scope, governanceCodehash: ethers.ZeroHash }, rows, 'different contract'],
      [{ ...scope, governanceSource: ethers.ZeroAddress }, rows, 'different contract'],
      [{ ...scope, chainId: 1n }, rows, 'does not match the chain'],
      [
        {
          ...scope,
          originalFunding: {
            ...scope.originalFunding,
            logisticsFee: 5_000_000n,
            platformFees: 8_000_000n,
          },
        },
        rows,
        'differs from the agreement both companies signed',
      ],
    ];
    for (const [given, observations, reason] of refused) {
      const outcome = await review(given, observations).catch((error: Error) => error.message);
      expect(outcome).to.include(reason);
    }
    // The indexer may deliver out of order. The review sorts by chain position.
    expect(await review(scope, [...rows].reverse())).to.include({ supplierPaid: '59500000' });
  });

  it('refuses the history of a closed order without its first release', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    await releaseOrigin(local, order);
    await accept(local, order);
    const released = local.escrow.interface.getEvent('OriginReleased').topicHash;
    const url = await rpc(({ method }, result) =>
      method === 'eth_getLogs'
        ? (result as { topics: string[] }[]).filter(({ topics }) => topics[0] !== released)
        : result,
    );
    const outcome = await review(
      await scopeOf(local, order),
      await observe(local, order),
      url,
    ).catch((error: Error) => error.message);
    expect(outcome).to.include('incomplete event history');
  });

  it('refuses a checkpoint that the chain replaced', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    const snapshot: unknown = await network.provider.send('evm_snapshot');
    await releaseOrigin(local, order);
    const [scope, rows] = [await scopeOf(local, order), await observe(local, order)];
    await network.provider.send('evm_revert', [snapshot]);
    await mine(3);
    const outcome = await review(scope, rows).catch((error: Error) => error.message);
    expect(outcome).to.include('missing or not finalized');
  });
});
