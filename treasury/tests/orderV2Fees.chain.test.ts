/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * One order of 1,009 USDC from funding to its last sweep, with the compiled contract on a local chain and the real
 * Treasury schema. Needs a local PostgreSQL, a local `anvil` and compiled contracts.
 */
import { Pool } from 'pg';
import { OrderEscrowV2__factory } from '@agroasys/sdk';
import { id, Wallet, type TransactionResponse } from 'ethers';
import { OrderChain } from '../../oracle/tests/helpers/orderChain';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const suite =
  runPostgresIntegrationTests && process.env.RUN_TREASURY_ORDER_CHAIN === 'true'
    ? describe
    : describe.skip;
const TERMS = {
  total: 1_009_000_000n,
  firstTranche: 595_000_000n,
  finalTranche: 400_000_000n,
  logisticsFee: 0n,
  // 5 from the buyer, 5 from the supplier and 4 for settlement support.
  platformFees: 14_000_000n,
};
const FEES = TERMS.platformFees;
const GRAMS = 2_000_000_000n;
const DAY = 86_400;

suite('order escrow V2 control totals on a local chain (postgres)', () => {
  jest.setTimeout(120_000);
  let chain: OrderChain;
  let database: Pool;
  let cleanup: (() => Promise<void>) | undefined;
  let connection: typeof import('../src/database/connection');
  let ingest: () => Promise<{ inserted: number }>;

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_order_v2_chain');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    jest.resetModules();
    connection = await import('../src/database/connection');
    const { OrderV2FeeIngestion } = await import('../src/core/orderV2FeeIngestion');
    const { ORDER_V2_FEE_EVENTS } = await import('../src/indexer/orderV2Client');
    const { OrderV2FeeReader } = await import('../src/core/orderV2Fees');
    database = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
    chain = await OrderChain.start();
    const deployment = {
      chainId: chain.deployment.chainId,
      escrowAddress: chain.escrowAddress.toLowerCase(),
      usdcAddress: chain.tokenAddress.toLowerCase(),
      deploymentBlock: 0,
    };
    while ((await chain.provider.getCode(chain.escrowAddress, deployment.deploymentBlock)) === '0x')
      deployment.deploymentBlock += 1;
    const abi = OrderEscrowV2__factory.createInterface();
    /** What the indexer would find: the position of each event and nothing about its amounts. */
    const find = async (toBlock: number, names: string[]) =>
      (
        await chain.provider.getLogs({ address: chain.escrowAddress, fromBlock: 0, toBlock })
      ).flatMap((log) => {
        const event = abi.parseLog(log);
        if (!event || !names.includes(event.name)) return [];
        return [
          {
            eventName: event.name,
            orderKey: event.args[0] as string,
            txHash: log.transactionHash,
            blockNumber: log.blockNumber,
            logIndex: log.index,
          },
        ];
      });
    const reader = new OrderV2FeeReader(chain.provider, deployment, async (orderKey) => {
      const finalized = (await chain.provider.getBlock('finalized'))!.number;
      return (await find(finalized, ['OrderFunded'])).find((event) => event.orderKey === orderKey)!;
    });
    const ingestion = new OrderV2FeeIngestion(
      deployment,
      {
        fetchFeeEvents: async ({ after, toBlock }) =>
          (await find(toBlock, ORDER_V2_FEE_EVENTS)).filter(
            (event) =>
              event.blockNumber > after.blockNumber ||
              (event.blockNumber === after.blockNumber && event.logIndex > after.logIndex),
          ),
      },
      reader,
    );
    ingest = async () => ingestion.ingest(0, (await chain.provider.getBlock('finalized'))!.number);
  });
  afterAll(async () => {
    await chain?.stop();
    await database?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });

  const done = async (sent: Promise<TransactionResponse>) => {
    await (await sent).wait();
    await chain.finalize();
  };
  const totals = async () => {
    const balance = (address: string) =>
      chain.token.getFunction('balanceOf')(address) as Promise<bigint>;
    const booked = await database.query(
      'SELECT coalesce(sum(amount_raw::numeric), 0)::text AS sum FROM treasury_ledger_entries',
    );
    return {
      protected: await chain.escrow.totalProtected(),
      accrued: await chain.escrow.treasuryAccrued(),
      escrow: await balance(chain.escrowAddress),
      supplier: await balance(chain.supplier.address),
      treasury: await balance(await chain.escrow.treasuryPayoutAddress()),
      booked: BigInt(booked.rows[0].sum),
    };
  };

  it('books 14 USDC once and explains the fees that the escrow holds after every step', async () => {
    const oracle = chain.escrow.connect(chain.oracle);
    const relayer = chain.escrow.connect(chain.relayerWallet);
    const { orderKey: key } = await chain.fund({}, TERMS);
    await chain.finalize();
    expect(await ingest()).toMatchObject({ inserted: 0 });
    expect(await totals()).toEqual({
      protected: TERMS.total,
      accrued: 0n,
      escrow: TERMS.total,
      supplier: 0n,
      treasury: 0n,
      booked: 0n,
    });

    await done(
      oracle.releaseOrigin(key, id('origin requirements'), id('custody'), GRAMS, await chain.now()),
    );
    expect(await ingest()).toMatchObject({ inserted: 2 });
    const afterOrigin = {
      protected: TERMS.finalTranche,
      accrued: FEES,
      escrow: TERMS.finalTranche + FEES,
      supplier: TERMS.firstTranche,
      treasury: 0n,
      booked: FEES,
    };
    expect(await totals()).toEqual(afterOrigin);

    const treasury = new Wallet(id('treasury'), chain.provider);
    await chain.provider.send('anvil_setBalance', [treasury.address, '0x56BC75E2D63100000']);
    const sweep = async (name: string, amount: bigint, from = treasury) =>
      done(
        chain.escrow
          .connect(from)
          .claimTreasuryExact(id(name), amount, treasury.address, (await chain.now()) + 600),
      );
    await expect(sweep('not treasury', 5_000_000n, chain.relayerWallet)).rejects.toThrow();
    await sweep('partial sweep', 5_000_000n);
    expect(await ingest()).toMatchObject({ inserted: 0 });
    expect(await totals()).toEqual({
      ...afterOrigin,
      accrued: 9_000_000n,
      escrow: TERMS.finalTranche + 9_000_000n,
      treasury: 5_000_000n,
    });

    await done(oracle.confirmDispatch(key, id('left'), await chain.now()));
    await done(
      oracle.openInspection(
        key,
        id('destination requirements'),
        id('delivered'),
        id('notice'),
        GRAMS,
        await chain.now(),
        true,
      ),
    );
    await chain.advance(3 * DAY + 1);
    await done(relayer.releaseAfterInspectionExpiry(key));
    await sweep('remaining sweep', 9_000_000n);
    expect(await ingest()).toMatchObject({ inserted: 0 });
    expect(await totals()).toEqual({
      protected: 0n,
      accrued: 0n,
      escrow: 0n,
      supplier: TERMS.firstTranche + TERMS.finalTranche,
      treasury: FEES,
      booked: FEES,
    });
    const { rows } = await database.query(
      `SELECT component_type, amount_raw FROM treasury_ledger_entries WHERE trade_id = $1 ORDER BY component_type`,
      [key],
    );
    expect(rows).toEqual([
      { component_type: 'PLATFORM_FEE', amount_raw: '10000000' },
      { component_type: 'SETTLEMENT_SUPPORT_FEE', amount_raw: '4000000' },
    ]);
  });
});
