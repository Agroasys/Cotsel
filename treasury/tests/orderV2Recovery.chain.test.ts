/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * What Treasury does when a finalized block of order escrow V2 is replaced. The compiled contract runs on a local
 * chain that really goes back and mines the same signed transactions again.
 */
import { Pool } from 'pg';
import { id, Transaction, Wallet, type TransactionResponse } from 'ethers';
import { OrderChain } from '../../oracle/tests/helpers/orderChain';
import { ingestionRunsOf } from './helpers/orderV2LocalChain';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const suite =
  runPostgresIntegrationTests && process.env.RUN_TREASURY_ORDER_CHAIN === 'true'
    ? describe
    : describe.skip;
const DAY = 86_400;
const TERMS = {
  total: 1_009_000_000n,
  firstTranche: 595_000_000n,
  finalTranche: 400_000_000n,
  logisticsFee: 0n,
  platformFees: 14_000_000n,
};

suite('order escrow V2 fees after a chain reorganization (postgres)', () => {
  jest.setTimeout(120_000);
  let chain: OrderChain;
  let database: Pool;
  let cleanup: (() => Promise<void>) | undefined;
  let connection: typeof import('../src/database/connection');
  let queries: typeof import('../src/database/queries');
  let run: Awaited<ReturnType<typeof ingestionRunsOf>>;
  let treasury: Wallet;

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_order_v2_recovery');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    jest.resetModules();
    connection = await import('../src/database/connection');
    queries = await import('../src/database/queries');
    database = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
    chain = await OrderChain.start();
    treasury = new Wallet(id('treasury'), chain.provider);
    await chain.provider.send('anvil_setBalance', [treasury.address, '0x56BC75E2D63100000']);
    run = await ingestionRunsOf(chain);
  });
  afterAll(async () => {
    await chain?.stop();
    await database?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });

  const release = async (orderKey: string) =>
    chain.escrow
      .connect(chain.oracle)
      .releaseOrigin(
        orderKey,
        id('origin requirements'),
        id('custody'),
        2_000_000_000n,
        await chain.now(),
      );
  const sweep = async (reference: string, amount: bigint) =>
    chain.escrow
      .connect(treasury)
      .claimTreasuryExact(reference, amount, treasury.address, (await chain.now()) + 600);
  /**
   * Mines one transaction and reads it, then replaces its block. The same signed transaction is mined again in
   * another block, or not at all.
   */
  const reorganize = async (send: () => Promise<TransactionResponse>, again = true) => {
    const before = await chain.provider.send('evm_snapshot', []);
    const sent = await send();
    const first = (await sent.wait())!;
    const signed = Transaction.from((await chain.provider.getTransaction(sent.hash))!).serialized;
    await chain.finalize();
    await run();
    return {
      first,
      replace: async () => {
        await chain.provider.send('evm_revert', [before]);
        await chain.advance(7);
        if (again) {
          await chain.provider.send('eth_sendRawTransaction', [signed]);
          const second = (await chain.provider.getTransactionReceipt(sent.hash))!;
          expect(second.blockHash).not.toBe(first.blockHash);
        }
        await chain.finalize();
      },
    };
  };
  const eventsOf = async (txHash: string) =>
    (
      await database.query(
        `SELECT disposition, quarantine_reason AS reason, orphaned_at IS NOT NULL AS orphaned
         FROM treasury_order_v2_fee_events WHERE tx_hash = $1 ORDER BY id`,
        [txHash],
      )
    ).rows;
  /** Treasury explains exactly the fees that the escrow holds. */
  const expectBalanced = async () => {
    const finalized = (await chain.provider.getBlock('finalized'))!.number;
    const { chainId } = chain.deployment;
    const escrow = { chainId, escrowAddress: chain.escrowAddress.toLowerCase() };
    expect(await queries.sumOrderV2OutstandingFees(escrow, finalized)).toBe(
      await chain.escrow.treasuryAccrued(),
    );
  };

  it('sets a booked fee apart when its block was replaced, and keeps reading', async () => {
    const { orderKey } = await chain.fund({}, TERMS);
    const { first, replace } = await reorganize(() => release(orderKey));
    expect(await eventsOf(first.hash)).toEqual([
      { disposition: 'BOOKED', reason: null, orphaned: false },
    ]);
    await replace();
    expect(await run()).toMatchObject({ blockedReason: null, windowExhausted: true });
    expect(await eventsOf(first.hash)).toEqual([
      { disposition: 'BOOKED', reason: null, orphaned: true },
      {
        disposition: 'QUARANTINED',
        reason: expect.stringContaining('booked before in a block that left the chain'),
        orphaned: false,
      },
    ]);
    await expectBalanced();
  });

  it('reads a quarantined fee again under its own reason, because nobody could pay it', async () => {
    const { orderKey } = await chain.fund({ feesKeptBeforeOrigin: 4_000_000n }, TERMS);
    await chain.advance(8 * DAY);
    const oracle = chain.escrow.connect(chain.oracle);
    // Milestone 0 is the handover at origin. The supplier then has five days to cure.
    await (await oracle.recordDeadlineNotice(orderKey, 0, id('delivered notice'))).wait();
    await chain.advance(6 * DAY);
    const { first, replace } = await reorganize(() =>
      oracle.refundUnperformed(orderKey, id('nothing was handed over')),
    );
    await replace();
    await run();
    const reason = expect.stringMatching(/^The escrow kept 4000000 of 14000000/);
    expect(await eventsOf(first.hash)).toEqual([
      { disposition: 'QUARANTINED', reason, orphaned: true },
      { disposition: 'QUARANTINED', reason, orphaned: false },
    ]);
    await expectBalanced();
  });

  it('follows a withdrawal that moved, and one that disappeared', async () => {
    const moved = await reorganize(() => sweep(id('moved'), 1_000_000n));
    await moved.replace();
    await run();
    expect((await eventsOf(moved.first.hash)).map(({ orphaned }) => orphaned)).toEqual([
      true,
      false,
    ]);
    await expectBalanced();

    const accrued = await chain.escrow.treasuryAccrued();
    const gone = await reorganize(() => sweep(id('gone'), 2_000_000n), false);
    await gone.replace();
    await run();
    expect((await eventsOf(gone.first.hash)).map(({ orphaned }) => orphaned)).toEqual([true]);
    expect(await chain.escrow.treasuryAccrued()).toBe(accrued);
    await expectBalanced();

    const { rows } = await database.query(
      `SELECT entry_key, trade_id, tx_hash, ledger_entry_id, mismatch_reason
       FROM treasury_chain_reorg_events WHERE order_v2_fee_event_id IS NOT NULL ORDER BY id DESC LIMIT 2`,
    );
    expect(rows).toEqual([
      expect.objectContaining({ trade_id: id('gone'), mismatch_reason: 'RECEIPT_MISSING' }),
      expect.objectContaining({ trade_id: id('moved'), ledger_entry_id: null }),
    ]);
  });

  it('takes an RPC that does not answer for an outage, never for a reorganization', async () => {
    const getBlock = chain.provider.getBlock.bind(chain.provider);
    const spy = jest
      .spyOn(chain.provider, 'getBlock')
      .mockImplementation(async (tag) => (typeof tag === 'number' ? null : getBlock(tag!)));
    await expect(run()).rejects.toThrow('did not return block');
    spy.mockRestore();
    const receipts = jest.spyOn(chain.provider, 'getTransactionReceipt').mockResolvedValue(null);
    const orphaned =
      'SELECT count(*)::int AS count FROM treasury_order_v2_fee_events WHERE orphaned_at IS NOT NULL';
    const before = (await database.query(orphaned)).rows;
    await run();
    receipts.mockRestore();
    expect((await database.query(orphaned)).rows).toEqual(before);
  });
});
