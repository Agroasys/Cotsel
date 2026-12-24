import { expect } from 'chai';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ethers } from 'hardhat';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import type { IndexedOrderObservation } from '../../reconciliation/src/core/orderEscrowV2Reconciliation';
import { main } from '../../reconciliation/src/order-v2-review-cli';
import { main as containmentCommand } from '../../reconciliation/src/order-containment-cli';
import type {
  OrderContainmentRow,
  OrderContainments,
} from '../../reconciliation/src/database/orderContainments';
import { fundOrder } from './helpers/orderEscrowV2';
import {
  observe,
  refund,
  releaseOrigin,
  remedies,
  scopeOf,
  useLocalServers,
  type Funded,
  type Local,
} from './helpers/orderReconciliation';

/** Real contracts, a real chain process and real HTTP. The indexer answers are the controlled part. */
describe('OrderEscrowV2 review command', () => {
  const { listen, rpc } = useLocalServers();
  let folder: string;
  before(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'order-v2-review-'));
  });
  after(() => rm(folder, { recursive: true }));

  type Indexer = { rows?: IndexedOrderObservation[]; checkpoint?: object };
  const REFERENCE = 'RECON-20261223-0A1B2C3D';
  /** What the command records. The PostgreSQL suite of reconciliation proves the storage itself. */
  let recorded: [string, ...unknown[]][] = [];
  beforeEach(() => (recorded = []));
  const containments = {
    contain: async (...given: Parameters<OrderContainments['contain']>) => {
      recorded.push(['contain', given[0], given[1].code]);
      return { incident_reference: REFERENCE } as OrderContainmentRow;
    },
    recordClean: async (order: unknown) => {
      recorded.push(['clean', order]);
      return null;
    },
    recordPause: async (order: unknown) => {
      recorded.push(['pause', order]);
      return null;
    },
  };
  const run = async (
    local: Local,
    order: Funded,
    { rows, checkpoint, funding }: Indexer & { funding?: object } = {},
    witness = rpc(),
  ) => {
    const scope = await scopeOf(local, order);
    const stored = rows ?? (await observe(local, order));
    const file = path.join(folder, `${order.orderKey}.json`);
    await writeFile(
      file,
      JSON.stringify({ ...scope.originalFunding, ...funding }, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
    );
    const coverage = await listen(async () => ({
      ready: true,
      checkpoint: {
        protocolVersion: 'order_v2',
        escrowAddress: scope.escrow,
        chainId: String(scope.chainId),
        blockNumber: String(scope.checkpoint.number),
        blockHash: scope.checkpoint.hash,
        ...checkpoint,
      },
    }));
    const graphql = await listen(async (body) => {
      const { variables } = JSON.parse(body) as {
        variables: { key: string; height: number; names: string[] };
      };
      return {
        data: {
          orderEscrowV2Events: stored.filter(
            (row) =>
              row.orderKey === variables.key &&
              row.blockNumber <= variables.height &&
              variables.names.includes(row.eventName),
          ),
        },
      };
    });
    const flags = {
      rpc: await rpc(),
      'witness-rpc': await witness,
      graphql,
      coverage,
      chain: String(scope.chainId),
      escrow: scope.escrow,
      asset: scope.asset,
      'code-hash': scope.codehash,
      'governance-source': scope.governanceSource,
      'governance-code-hash': scope.governanceCodehash,
      'order-key': scope.orderKey,
      'funding-block': String(scope.fundingBlock),
      'funding-binding': file,
    };
    return main(
      Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value]),
      containments,
    ).catch((error: Error) => error.message);
  };

  it('reports a refunded order from two witnesses', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local, 'refunded', { allowsOriginRefund: true });
    await refund(local, order);
    expect(await run(local, order)).to.include({ buyerRefunded: '112500000', witnesses: 2 });
  });

  it('reports nothing when a source is behind, wrong or disagrees', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    await releaseOrigin(local, order);
    expect(await run(local, order, { checkpoint: { protocolVersion: 'legacy_v1' } })).to.include(
      'different protocol deployment',
    );
    expect(await run(local, order, { checkpoint: { blockNumber: '1' } })).to.include(
      'has not reached',
    );
    const withoutLogs = rpc(({ method }, result) => (method === 'eth_getLogs' ? [] : result));
    expect(await run(local, order, {}, withoutLogs)).to.include('no event history');
    expect(await run(local, order, { funding: { logisticsFee: '1' } })).to.include(
      'both companies signed',
    );
    // None of these prove a difference, so none of them may open or clear an incident.
    expect(recorded).to.deep.equal([]);
    expect(await run(local, order)).to.include({ supplierPaid: '59500000', orderPaused: false });
    expect(recorded.map(([kind]) => kind)).to.deep.equal(['clean']);
  });

  it('stops an order only when both witnesses prove the same difference', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    await releaseOrigin(local, order);
    const rows = (await observe(local, order)).map((row) =>
      row.eventName === 'OriginReleased'
        ? { ...row, parameters: { ...row.parameters, principal: '1' } }
        : row,
    );
    const identity = {
      chainId: Number(local.deployment.chainId),
      escrowAddress: local.deployment.escrow.toLowerCase(),
      orderKey: order.orderKey,
    };
    const failing = rpc(({ method }, result) =>
      method === 'eth_getTransactionReceipt' ? null : result,
    );
    expect(await run(local, order, { rows }, failing)).to.include('do not match the chain');
    const offline = Promise.resolve('http://127.0.0.1:9');
    expect(await run(local, order, { rows }, offline)).to.be.a('string');
    expect(recorded.filter(([kind]) => kind !== 'contain')).to.deep.equal([]);
    recorded = [];
    expect(await run(local, order, { rows })).to.include(`stopped by ${REFERENCE}`);
    expect(recorded).to.deep.equal([['contain', identity, 'AMOUNT_MISMATCH']]);
    recorded = [];
    expect(await run(local, order, { rows: rows.slice(0, 1) })).to.include('coverage differs');
    expect(recorded).to.deep.equal([['contain', identity, 'INDEXER_TRADE_MISSING']]);
    recorded = [];
    await local.escrow.connect(local.admins[0]).pauseTrade(BigInt(order.orderKey));
    expect(await run(local, order, { rows })).to.include(REFERENCE);
    expect(recorded.map(([kind]) => kind)).to.deep.equal(['contain', 'pause']);
  });

  describe('the release of an incident', () => {
    const recover = async (
      { escrow, admins }: Local,
      orderKey: string,
      incident: string,
      beforeApproval?: () => Promise<unknown>,
    ): Promise<string> => {
      const registry = await ethers.getContractAt(
        'EscrowRecoveryRegistry',
        await escrow.recoveryRegistry(),
      );
      await escrow.connect(admins[0]).pauseTrade(BigInt(orderKey));
      await registry
        .connect(admins[0])
        .proposeUnpause(2, BigInt(orderKey), ethers.encodeBytes32String(incident));
      await beforeApproval?.();
      const approval = await registry
        .connect(admins[1])
        .approveUnpause(await registry.proposalNonce(), await registry.proposalHash());
      return approval.hash;
    };
    const release = async (
      local: Local,
      orderKey: string,
      approvalTx: string,
      incident: Partial<OrderContainmentRow> = {},
      witness = rpc(),
    ) => {
      const released: unknown[] = [];
      const row = {
        incident_reference: REFERENCE,
        state: 'RECONCILED_PENDING_APPROVAL',
        pause_observed_block: '1',
        opened_at: new Date(0),
        findings: [{ observedAt: new Date(0).toISOString() }],
        ...incident,
      } as OrderContainmentRow;
      const flags = {
        chain: String(local.deployment.chainId),
        escrow: local.deployment.escrow,
        'order-key': orderKey,
        'approval-tx': approvalTx,
        rpc: await rpc(),
        'witness-rpc': await witness,
      };
      const failure = await containmentCommand(
        ['release', ...Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value])],
        {
          open: async () => row,
          listOpen: async () => [row],
          release: async (...given) => {
            released.push(given);
            return row;
          },
        },
      ).then(
        () => null,
        (error: Error) => error.message,
      );
      return failure ?? released;
    };

    it('needs the governed recovery of exactly this incident', async () => {
      const local = await loadFixture(remedies);
      const [order, other] = [await fundOrder(local, 'given'), await fundOrder(local, 'other')];
      const wrongIncident = await recover(local, order.orderKey, 'RECON-20261223-FFFFFFFF');
      const wrongOrder = await recover(local, other.orderKey, REFERENCE);
      const approved = await recover(local, order.orderKey, REFERENCE);
      const { orderKey } = order;
      expect(await release(local, orderKey, wrongIncident)).to.include('not transferable');
      expect(await release(local, orderKey, wrongOrder)).to.include('not the governed recovery');
      expect(await release(local, orderKey, order.receipt.hash)).to.include('not the governed');
      expect(await release(local, orderKey, ethers.id('unknown'))).to.include('No transaction');
      const foundAt = (seconds: number) => ({
        findings: [0, seconds].map((at) => ({ observedAt: new Date(at * 1000).toISOString() })),
      });
      const later = foundAt((await time.latest()) + 60);
      expect(await release(local, orderKey, approved, later)).to.include('earlier approval');
      const pausedLater = { pause_observed_block: String((await time.latestBlock()) + 1) };
      expect(await release(local, orderKey, approved, pausedLater)).to.include('current pause');
      expect(await release(local, orderKey, approved, { state: 'CONTAINED' })).to.include(
        'clean review',
      );
      expect(await release(local, orderKey, approved, { pause_observed_block: null })).to.include(
        'paused on chain',
      );
      const blind = rpc(({ method }, result) =>
        method === 'eth_getTransactionReceipt' ? null : result,
      );
      expect(await release(local, orderKey, approved, {}, blind)).to.include('disagree');
      const released = await release(local, orderKey, approved);
      expect(released).to.have.length(1);
      const [incident, evidence] = (released as [OrderContainmentRow, object][])[0];
      expect(incident.incident_reference).to.equal(REFERENCE);
      expect(evidence).to.include({ approvalCount: 2, requiredApprovals: 2, txHash: approved });

      // The order stays paused, a review finds it wrong again, and an older proposal is completed.
      let renewed = 0;
      const overtaken = await recover(local, orderKey, REFERENCE, async () => {
        renewed = (await time.latest()) + 60;
        await time.increase(120);
      });
      expect(await release(local, orderKey, overtaken, foundAt(renewed))).to.include(
        'new proposal',
      );
    });
  });
});
