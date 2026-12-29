import { expect } from 'chai';
import { ethers } from 'hardhat';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import type { DeploymentEvent } from '../../reconciliation/src/core/orderEscrowV2Coverage';
import { main, readDeployment } from '../../reconciliation/src/order-v2-coverage-cli';
import { connectWitnesses } from '../../reconciliation/src/order-v2-inputs';
import { reviewAllOrders } from '../../reconciliation/src/orderV2DeploymentReview';
import type { OrderContainmentRow } from '../../reconciliation/src/database/orderContainments';
import { fundOrder } from './helpers/orderEscrowV2';
import {
  accept,
  observeDeployment,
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
describe('OrderEscrowV2 coverage of a whole deployment', () => {
  const { listen, rpc } = useLocalServers();
  type Report = Awaited<ReturnType<typeof main>>;

  const argumentsFor = async (
    local: Local,
    order: Funded,
    given: {
      rows?: DeploymentEvent[];
      first?: string;
      witness?: Promise<string>;
      deploymentBlock?: number;
      logRange?: number;
      page?: (rows: DeploymentEvent[], limit: number) => DeploymentEvent[];
      flags?: Record<string, string>;
      errors?: unknown;
    } = {},
  ): Promise<string[]> => {
    const { orderKey: _key, fundingBlock: _block, ...scope } = await scopeOf(local, order);
    const stored = given.rows ?? (await observeDeployment(local));
    const page = given.page ?? ((rows, limit) => rows.slice(0, limit));
    const deployed = (await local.escrow.deploymentTransaction()!.wait())!.blockNumber;
    const flags = {
      rpc: given.first ?? (await rpc()),
      'witness-rpc': await (given.witness ?? rpc()),
      graphql: await listen(async (body) => {
        const { block, logIndex, height, limit } = (
          JSON.parse(body) as { variables: Record<string, number> }
        ).variables;
        const after = stored.filter(
          (row) =>
            row.blockNumber <= height &&
            (row.blockNumber > block || (row.blockNumber === block && row.logIndex >= logIndex)),
        );
        return { data: { orderEscrowV2Events: page(after, limit) }, errors: given.errors };
      }),
      coverage: await listen(async () => ({
        ready: true,
        checkpoint: {
          protocolVersion: 'order_v2',
          escrowAddress: scope.escrow,
          chainId: String(scope.chainId),
          blockNumber: String(scope.checkpoint.number),
          blockHash: scope.checkpoint.hash,
        },
      })),
      chain: String(scope.chainId),
      escrow: scope.escrow,
      asset: scope.asset,
      'code-hash': scope.codehash,
      'governance-source': scope.governanceSource,
      'governance-code-hash': scope.governanceCodehash,
      'deployment-block': String(given.deploymentBlock ?? deployed),
      'log-range': String(given.logRange ?? 10_000),
      ...given.flags,
    };
    return Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value]);
  };
  const run = async (...given: Parameters<typeof argumentsFor>): Promise<Report> =>
    main(await argumentsFor(...given));
  const failure = (work: Promise<Report>) =>
    work.then(
      () => 'no failure',
      (error: Error) => error.message,
    );

  /** One order for each way that money can leave, one that still waits, and a sweep of half the fees. */
  const everyPath = async () => {
    const local = await remedies();
    const { escrow, admins, supplier } = local;
    const refunded = await fundOrder(local, 'refunded', {
      allowsOriginRefund: true,
      feesKeptBeforeOrigin: 5_000_000n,
    });
    await refund(local, refunded);
    const paid = await fundOrder(local, 'paid');
    await releaseOrigin(local, paid);
    await accept(local, paid);
    const settled = await fundOrder(local, 'settled');
    await releaseOrigin(local, settled);
    await escrow.connect(supplier).protectDispute(settled.orderKey, ethers.id('dispute'));
    await resolve(local, settled, 25_000_000n, 15_000_000n);
    const waiting = await fundOrder(local, 'waiting');
    const paused = await fundOrder(local, 'paused');
    await escrow.connect(admins[0]).pauseTrade(BigInt(paused.orderKey));
    const treasury = (await ethers.getSigners())[1];
    await escrow
      .connect(treasury)
      .claimTreasuryExact(
        ethers.id('sweep'),
        9_000_000n,
        treasury.address,
        (await time.latest()) + 600,
      );
    return { local, orders: [refunded, paid, settled, waiting, paused] };
  };

  it('finds every order without a list, and explains the money that the escrow holds', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const rows = await observeDeployment(local);
    // The indexer names the paused order in its own column.
    for (const row of rows)
      if (row.eventName === 'OrderProtectionChanged') row.orderKey = orders[4].orderKey;
    for (const logRange of [1, 7, 10_000]) {
      const report = await run(local, orders[0], { rows, logRange });
      expect(report).to.deep.include({
        complete: true,
        witnesses: 2,
        gaps: [],
        orders: orders.map(({ orderKey }) => orderKey).sort(),
        eventsOnChain: rows.length,
        eventsIndexed: rows.length,
        totalProtected: '225000000',
        treasuryAccrued: '22000000',
        unexplainedBalance: '0',
      });
    }
  });

  it('names what the indexer misses, invents or changed, also when it lost a whole order', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const rows = await observeDeployment(local);
    for (const row of rows)
      if (row.eventName === 'OrderProtectionChanged') row.orderKey = orders[4].orderKey;
    const gapsOf = async (changed: DeploymentEvent[]) => {
      const report = await run(local, orders[0], { rows: changed });
      expect(report.complete).to.equal(false);
      return report.gaps.map(({ kind, orderKey, eventName }) => [kind, orderKey, eventName]);
    };
    for (const at of [0, Math.floor(rows.length / 2), rows.length - 1])
      expect(await gapsOf(rows.filter((_row, index) => index !== at))).to.deep.equal([
        ['missing_in_indexer', rows[at].orderKey, rows[at].eventName],
      ]);
    const lost = orders[3].orderKey;
    expect(await gapsOf(rows.filter(({ orderKey }) => orderKey !== lost))).to.deep.equal([
      ['missing_in_indexer', lost, 'EnrollmentApproved'],
      ['missing_in_indexer', lost, 'OrderFunded'],
    ]);
    const funding = rows.findIndex(({ eventName }) => eventName === 'OrderFunded');
    const invented = { ...rows[funding], txHash: ethers.id('invented') };
    expect(
      await gapsOf([...rows.slice(0, funding), invented, ...rows.slice(funding + 1)]),
    ).to.deep.equal([
      ['missing_in_indexer', invented.orderKey, 'OrderFunded'],
      ['unknown_on_chain', invented.orderKey, 'OrderFunded'],
    ]);
    const oneUnit = rows.map((row, index) =>
      index === funding ? { ...row, parameters: { ...row.parameters, amount: '112500001' } } : row,
    );
    expect(await gapsOf(oneUnit)).to.deep.equal([['differs', invented.orderKey, 'OrderFunded']]);
  });

  it('decides nothing when a witness hides events, starts late or stands on another chain', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const [first] = orders;
    const topic = local.escrow.interface.getEvent('OriginReleased').topicHash;
    type Row = { topics: string[] };
    const dropping = (keep: (row: Row) => boolean) =>
      rpc(({ method }: RpcCall, result) =>
        method === 'eth_getLogs' ? (result as Row[]).filter(keep) : result,
      );
    expect(
      await failure(run(local, first, { witness: dropping(({ topics }) => topics[0] !== topic) })),
    ).to.include('incomplete event history');
    // This event moves no money, so only the second witness can notice.
    const dispatch = local.escrow.interface.getEvent('DispatchConfirmed').topicHash;
    expect(
      await failure(
        run(local, first, { witness: dropping(({ topics }) => topics[0] !== dispatch) }),
      ),
    ).to.include('differs between RPC witnesses');
    const deployed = (await local.escrow.deploymentTransaction()!.wait())!.blockNumber;
    for (const deploymentBlock of [deployed - 1, first.receipt.blockNumber])
      expect(await failure(run(local, first, { deploymentBlock }))).to.include('not deployed in');
    const otherBlock = rpc(({ method, params }, result) =>
      method === 'eth_getBlockByNumber' && params[0] !== 'finalized'
        ? { ...(result as object), hash: ethers.id('other chain') }
        : result,
    );
    expect(await failure(run(local, first, { witness: otherBlock }))).to.include('not finalized');
  });

  it('refuses another escrow, asset or governance than the reviewed ones', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const refused = (flags: Record<string, string>) =>
      failure(run(local, orders[0], { flags })).then((message) => message !== 'no failure');
    const other = ethers.id('other');
    const source = await local.escrow.governanceSource();
    const changes: Array<Record<string, string>> = [
      { 'code-hash': other },
      { 'governance-code-hash': other },
      { 'governance-source': await local.token.getAddress() },
      { asset: source },
      { escrow: source },
      { chain: '1' },
    ];
    for (const flags of changes) expect(await refused(flags), JSON.stringify(flags)).to.equal(true);
  });

  it('is not complete when final blocks are left unreviewed, and says how many', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const rows = await observeDeployment(local);
    for (const row of rows)
      if (row.eventName === 'OrderProtectionChanged') row.orderKey = orders[4].orderKey;
    const later = await ethers.provider.getBlockNumber();
    const ahead = (by: number) =>
      rpc(({ method, params }, result) =>
        method === 'eth_getBlockByNumber' && params[0] === 'finalized'
          ? { ...(result as object), number: ethers.toQuantity(later + by) }
          : result,
      );
    // One witness that is further is enough to know that the indexer is behind.
    expect(await run(local, orders[0], { rows, witness: ahead(901) })).to.include({
      complete: false,
      finalizedBlock: later + 901,
      unreviewedBlocks: 901,
    });
    expect(await run(local, orders[0], { rows, witness: ahead(900) })).to.include({
      complete: true,
      unreviewedBlocks: 900,
    });
    expect(await failure(run(local, orders[0], { rows, witness: ahead(-1) }))).to.include(
      'not finalized',
    );
  });

  it('decides nothing on a bad page of the indexer', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const page = (alter: (rows: DeploymentEvent[]) => DeploymentEvent[]) =>
      failure(run(local, orders[0], { page: (rows) => alter(rows) }));
    expect(await page((rows) => [...rows, ...rows.slice(-1)])).to.include('misplaced');
    expect(await page((rows) => [...rows].reverse())).to.include('misplaced');
    expect(await page((rows) => rows.map((row) => ({ ...row, txHash: 'x' })))).to.include(
      'invalid',
    );
    expect(await failure(run(local, orders[0], { errors: [{ message: 'partial' }] }))).to.include(
      'invalid page',
    );
  });

  it('reports tokens that nobody owes to anyone apart, and calls missing money incomplete', async () => {
    const { local, orders } = await loadFixture(everyPath);
    const rows = await observeDeployment(local);
    for (const row of rows)
      if (row.eventName === 'OrderProtectionChanged') row.orderKey = orders[4].orderKey;
    await local.token.mint(local.deployment.escrow, 7n);
    expect(await run(local, orders[0], { rows })).to.include({
      complete: true,
      unexplainedBalance: '7',
    });
    const balanceOf = local.token.interface.getFunction('balanceOf').selector;
    const short = () =>
      rpc(({ method, params }, result) =>
        method === 'eth_call' && (params[0] as { data: string }).data.startsWith(balanceOf)
          ? ethers.toBeHex(1n, 32)
          : result,
      );
    const [one, two] = [await short(), await short()];
    expect(
      await run(local, orders[0], { rows, first: one, witness: Promise.resolve(two) }),
    ).to.include({ complete: false, unexplainedBalance: '-246999999' });
    // One witness alone proves nothing.
    expect(
      await failure(run(local, orders[0], { rows, witness: Promise.resolve(one) })),
    ).to.include('differs between');
  });

  describe('with the financial review of every order', () => {
    const contained: string[] = [];
    beforeEach(() => contained.splice(0));
    const containments = {
      contain: async ({ orderKey }: { orderKey: string }) => {
        contained.push(orderKey);
        return { incident_reference: 'RECON-20261228-0A1B2C3D' } as OrderContainmentRow;
      },
      recordClean: async () => null,
      recordPause: async () => null,
    };
    const signedFunding = async (local: Local, order: Funded, changes: object = {}) =>
      JSON.parse(
        JSON.stringify(
          { ...(await scopeOf(local, order)).originalFunding, ...changes },
          (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
        ),
      ) as unknown;
    const review = async (
      local: Local,
      orders: Funded[],
      bindings: Record<string, unknown>,
      given: Parameters<typeof argumentsFor>[2] = {},
      assertHeld = () => {},
    ) => {
      const input = readDeployment(await argumentsFor(local, orders[0], given));
      const providers = connectWitnesses(input.endpoints, input.deployment.chainId);
      try {
        const { orders: found, ...rest } = await reviewAllOrders(
          providers,
          input,
          bindings,
          containments,
          assertHeld,
        );
        return {
          ...rest,
          result: Object.fromEntries(found.map((one) => [one.orderKey, one.result])),
        };
      } finally {
        for (const provider of providers) provider.destroy();
      }
    };

    it('reconciles each order, and names every order that one side does not know', async () => {
      const { local, orders } = await loadFixture(everyPath);
      const [refunded, paid, settled, waiting, paused] = orders;
      const rows = await observeDeployment(local);
      for (const row of rows)
        if (row.eventName === 'OrderProtectionChanged') row.orderKey = paused.orderKey;
      const neverFunded = ethers.id('never funded');
      const found = await review(
        local,
        orders,
        {
          [refunded.orderKey]: await signedFunding(local, refunded),
          [ethers.hexlify(paid.orderKey).toUpperCase().replace('0X', '0x')]: await signedFunding(
            local,
            paid,
          ),
          // The same total, but other fee classes than the companies signed.
          [settled.orderKey]: await signedFunding(local, settled, {
            logisticsFee: '1',
          }),
          [paused.orderKey]: await signedFunding(local, paused),
          [neverFunded]: await signedFunding(local, paid),
        },
        { rows },
      );
      expect(found.coverageComplete).to.equal(true);
      const block = await ethers.provider.getBlock(found.checkpoint.number);
      expect(Date.parse(found.checkpointAt)).to.equal(block!.timestamp * 1000);
      expect(found.result).to.deep.equal({
        [refunded.orderKey]: 'reconciled',
        [paid.orderKey]: 'reconciled',
        [settled.orderKey]: 'not_reconciled',
        [waiting.orderKey]: 'missing_binding',
        [paused.orderKey]: 'reconciled',
        [neverFunded]: 'not_on_chain',
      });
    });

    it('stops the payments of an order whose event the indexer lost', async () => {
      const { local, orders } = await loadFixture(everyPath);
      const [refunded, paid] = orders;
      const rows = (await observeDeployment(local)).filter(
        ({ eventName, orderKey }) => eventName !== 'FinalRelease' || orderKey !== paid.orderKey,
      );
      const found = await review(
        local,
        orders,
        {
          [refunded.orderKey]: await signedFunding(local, refunded),
          [paid.orderKey]: await signedFunding(local, paid),
        },
        { rows },
      );
      expect(found.coverageComplete).to.equal(false);
      expect(found.result[paid.orderKey]).to.equal('not_reconciled');
      expect(found.result[refunded.orderKey]).to.equal('reconciled');
      expect(contained).to.deep.equal([paid.orderKey]);
    });

    it('reads the old blocks once, and not again for every order', async () => {
      const { local, orders } = await loadFixture(everyPath);
      const bindings = Object.fromEntries(
        await Promise.all(
          orders.map(async (order) => [order.orderKey, await signedFunding(local, order)]),
        ),
      ) as Record<string, unknown>;
      const rows = await observeDeployment(local);
      for (const row of rows)
        if (row.eventName === 'OrderProtectionChanged') row.orderKey = orders[4].orderKey;
      const logRequests = async () => {
        const seen: RpcCall[] = [];
        const found = await review(local, orders, bindings, {
          rows,
          first: await rpc(undefined, seen),
        });
        expect(new Set(Object.values(found.result))).to.deep.equal(new Set(['reconciled']));
        const ranges = seen
          .filter(({ method }) => method === 'eth_getLogs')
          .map(({ params }) => params[0] as { fromBlock: string; toBlock: string; topics: [] });
        return {
          ofOrders: ranges.filter(({ topics }) => topics?.length).length,
          ofEscrow: ranges.filter(({ topics }) => !topics?.length).length,
        };
      };
      const young = await logRequests();
      await ethers.provider.send('hardhat_mine', [ethers.toQuantity(100_000)]);
      const old = await logRequests();
      expect(old.ofOrders).to.equal(young.ofOrders);
      expect(old.ofEscrow).to.equal(young.ofEscrow + 10);
    });

    it('stops between two orders when the worker lost its lease', async () => {
      const { local, orders } = await loadFixture(everyPath);
      const lost = await review(
        local,
        orders,
        { [orders[0].orderKey]: await signedFunding(local, orders[0]) },
        {},
        () => {
          throw new Error('lease lost');
        },
      ).catch((error: Error) => error.message);
      expect(lost).to.equal('lease lost');
    });
  });

  it('covers 1,005 orders over several pages and names each one that is left out', async function () {
    this.timeout(180_000);
    const local = await remedies();
    const keys: string[] = [];
    let last!: Funded;
    for (let index = 0; index < 1_005; index += 1) {
      last = await fundOrder(local, `order ${index}`);
      keys.push(last.orderKey);
    }
    const rows = await observeDeployment(local);
    const clean = await run(local, last, { rows, logRange: 500 });
    expect(clean).to.include({ complete: true, eventsIndexed: 2_010 });
    expect(clean.orders).to.deep.equal([...keys].sort());
    // A second row at the position where a page ends. Row 1,000 is the last one of the first page.
    for (const at of [999, 1_000]) {
      const forged = { ...rows[at], txHash: ethers.id('forged') };
      const doubled = [...rows.slice(0, at + 1), forged, ...rows.slice(at + 1)];
      expect(await failure(run(local, last, { rows: doubled }))).to.include('misplaced');
    }
    for (const at of [0, 999, 1_000, 1_004]) {
      const report = await run(local, last, {
        rows: rows.filter(({ orderKey }) => orderKey !== keys[at]),
        logRange: 500,
      });
      expect(report.complete).to.equal(false);
      expect(new Set(report.gaps.map(({ orderKey }) => orderKey))).to.deep.equal(
        new Set([keys[at]]),
      );
    }
  });
});
