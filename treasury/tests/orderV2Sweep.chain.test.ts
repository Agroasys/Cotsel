/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A withdrawal of order escrow V2 fees, from the approved batch to the executed one, with the compiled contract on a
 * local chain and the real Treasury schema. Needs a local PostgreSQL, a local `anvil` and compiled contracts.
 */
import { Pool } from 'pg';
import { treasurySweepBatchReference } from '@agroasys/sdk';
import { id, Wallet, type TransactionReceipt } from 'ethers';
import { OrderChain } from '../../oracle/tests/helpers/orderChain';
import type { SweepBatch, TreasuryCloseIssue } from '../src/types';
// The Gateway source reads its own fields of an Express request.
import type {} from '../../gateway/src/types/express';
import { ingestionOf } from './helpers/orderV2LocalChain';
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
  platformFees: 14_000_000n,
};
const PERIOD_ENDS = new Date('2100-01-01');

suite('matching a sweep of order escrow V2 on a local chain (postgres)', () => {
  jest.setTimeout(120_000);
  let chain: OrderChain;
  let database: Pool;
  let cleanup: (() => Promise<void>) | undefined;
  let connection: typeof import('../src/database/connection');
  let queries: typeof import('../src/database/queries');
  let matcher: import('../src/core/sweepExecutionMatcher').SweepExecutionMatcherService;
  let matcherWithOtherCaller: typeof matcher;
  let closeIssues: (periodId: number) => Promise<TreasuryCloseIssue[]>;
  let ingest: () => Promise<unknown>;
  let treasury: Wallet;
  let periodId: number;
  const fetchTreasuryClaimEventByTxHash = jest.fn(async () => null);

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_order_v2_sweep');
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
    const escrowAddress = chain.escrowAddress.toLowerCase();
    const { config } = await import('../src/config');
    config.rpcUrl = chain.provider._getConnection().url;
    config.chainId = chain.deployment.chainId;
    config.orderEscrowV2 = {
      escrowAddress,
      indexerGraphqlUrl: 'unused',
      codehash: chain.codehash,
      deploymentBlock: 0,
    };
    const { FinalizedTransactionVerifier } = await import('../src/core/finalizedTransaction');
    const { SweepExecutionMatcherService } = await import('../src/core/sweepExecutionMatcher');
    const { loadTreasuryAccountingPeriodClosePacket } = await import('../src/core/closeReporting');
    const { ReconciliationGateService } = await import('../src/core/reconciliationGate');
    closeIssues = async (id) =>
      (
        await loadTreasuryAccountingPeriodClosePacket(
          id,
          new ReconciliationGateService({ pool: null }),
        )
      ).blocking_issues;
    const verifier = new FinalizedTransactionVerifier({
      witnesses: ['a', 'b'].map((name) => ({ id: name.repeat(64), provider: chain.provider })),
      rail: {
        chainId: chain.deployment.chainId,
        escrowAddress,
        usdcAddress: chain.tokenAddress,
        protocol: 'order_v2',
      },
    });
    const indexerClient = { fetchTreasuryClaimEventByTxHash };
    matcher = new SweepExecutionMatcherService({ indexerClient, orderV2Verifier: verifier });
    matcherWithOtherCaller = new SweepExecutionMatcherService({
      indexerClient,
      orderV2Verifier: {
        verify: async (txHash, blockNumber) => {
          const verdict = await verifier.verify(txHash, blockNumber);
          if (!verdict.finalized || !verdict.call) return verdict;
          return { ...verdict, call: { ...verdict.call, sender: escrowAddress } };
        },
      },
    });
    ingest = await ingestionOf(chain);

    await accrueFees();
    const period = await queries.createAccountingPeriod({
      periodKey: 'order-v2-sweep',
      startsAt: new Date('2020-01-01'),
      endsAt: PERIOD_ENDS,
      createdBy: 'maker',
      metadata: {},
    });
    periodId = period.id;
  });
  afterAll(async () => {
    await chain?.stop();
    await database?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });

  /** Funds one order and pays its first tranche, which earns the fees that Treasury then records. */
  const accrueFees = async () => {
    const { orderKey } = await chain.fund({}, TERMS);
    await (
      await chain.escrow
        .connect(chain.oracle)
        .releaseOrigin(
          orderKey,
          id('origin requirements'),
          id('custody'),
          2_000_000_000n,
          await chain.now(),
        )
    ).wait();
    await chain.finalize();
    await ingest();
    await database.query(
      `UPDATE treasury_ledger_entries SET canonicality_state = 'CANONICAL', canonicality_verified_at = NOW()
       WHERE log_address = $1`,
      [chain.escrowAddress.toLowerCase()],
    );
  };

  const approvedBatch = async (
    component: string,
    amount: string,
    receiver = treasury.address,
  ): Promise<SweepBatch> => {
    const batch = await queries.createSweepBatch({
      batchKey: `batch ${component} ${receiver.slice(0, 8)}`,
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: amount,
      payoutReceiverAddress: receiver,
      createdBy: 'maker',
    });
    const { rows } = await database.query(
      `SELECT id FROM treasury_ledger_entries WHERE component_type = $1 AND log_address = $2
       ORDER BY id DESC LIMIT 1`,
      [component, chain.escrowAddress.toLowerCase()],
    );
    await queries.addSweepBatchEntry({
      sweepBatchId: batch.id,
      ledgerEntryId: rows[0].id,
      allocatedBy: 'maker',
      entryAmountRaw: amount,
    });
    await queries.updateSweepBatchStatus({
      batchId: batch.id,
      status: 'PENDING_APPROVAL',
      actor: 'maker',
    });
    return queries.updateSweepBatchStatus({
      batchId: batch.id,
      status: 'APPROVED',
      actor: 'checker',
    });
  };
  const referenceOf = (batch: SweepBatch) => treasurySweepBatchReference(batch.id, batch.batch_key);
  const sweep = async (reference: string, amount: bigint): Promise<TransactionReceipt> => {
    const sent = await chain.escrow
      .connect(treasury)
      .claimTreasuryExact(reference, amount, treasury.address, (await chain.now()) + 600);
    return (await sent.wait())!;
  };
  const prepared = (batch: SweepBatch, receipt: TransactionReceipt) => ({
    batchReference: referenceOf(batch),
    transactionHash: receipt.hash,
    blockHash: receipt.blockHash,
  });
  const match = (
    batch: SweepBatch,
    receipt: TransactionReceipt,
    exactPreparation: Record<string, unknown> | undefined = prepared(batch, receipt),
  ) =>
    matcher.matchApprovedBatch({
      batchId: batch.id,
      txHash: receipt.hash,
      actor: 'executor',
      exactPreparation,
    });
  const unmatched = async () =>
    (await queries.listUnmatchedOrderV2Sweeps(PERIOD_ENDS)).map(({ tx_hash }) => tx_hash);

  it('executes the batch only by its own finalized, recorded and prepared sweep', async () => {
    const batch = await approvedBatch('SETTLEMENT_SUPPORT_FEE', '4000000');
    // The chain clock starts at its own time. The sweep has to come after the approval.
    await chain.advance(120);
    const receipt = await sweep(referenceOf(batch), 4_000_000n);
    await expect(match(batch, receipt)).rejects.toThrow(/has not read this sweep/);
    await chain.finalize();
    await ingest();
    expect(await unmatched()).toEqual([receipt.hash]);

    await expect(
      matcher.matchApprovedBatch({ batchId: batch.id, txHash: receipt.hash, actor: 'executor' }),
    ).rejects.toThrow(/no matching Gateway preparation/);
    const good = prepared(batch, receipt);
    for (const wrong of [
      { batchReference: id('other') },
      { transactionHash: id('other') },
      { blockHash: id('other') },
    ])
      await expect(match(batch, receipt, { ...good, ...wrong })).rejects.toThrow(
        /no matching Gateway preparation/,
      );
    await expect(
      match(batch, receipt, {
        ...good,
        emergencyExecution: { registry: '0x1', administrator: '0x2' },
      }),
    ).rejects.toThrow(/emergency execution of this sweep differs/);
    await database.query(
      `UPDATE sweep_batches SET approved_at = NOW() + interval '1 day' WHERE id = $1`,
      [batch.id],
    );
    await expect(match(batch, receipt)).rejects.toThrow(/after the independent batch approval/);
    await database.query('UPDATE sweep_batches SET approved_at = $2 WHERE id = $1', [
      batch.id,
      batch.approved_at,
    ]);
    await expect(
      matcherWithOtherCaller.matchApprovedBatch({
        batchId: batch.id,
        txHash: receipt.hash,
        actor: 'executor',
        exactPreparation: good,
      }),
    ).rejects.toThrow(/caller is not the treasury role/);
    const legacy = await database.query(
      `INSERT INTO treasury_ledger_entries (entry_key, trade_id, tx_hash, block_number, event_name, component_type,
         amount_raw, source_timestamp, log_address)
       VALUES ('v1', '7', '0x01', 1, 'PlatformFeesPaidStage1', 'PLATFORM_FEE', '1', NOW(), $1) RETURNING id`,
      [`0x${'9'.repeat(40)}`],
    );
    await database.query(
      `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, entry_amount_raw, allocated_by,
         allocation_status) VALUES ($1, $2, '1', 'maker', 'ALLOCATED')`,
      [batch.id, legacy.rows[0].id],
    );
    await expect(match(batch, receipt)).rejects.toThrow(/more than one escrow/);
    await database.query('DELETE FROM sweep_batch_entries WHERE ledger_entry_id = $1', [
      legacy.rows[0].id,
    ]);
    expect((await queries.getSweepBatchDetail(batch.id))?.batch.status).toBe('APPROVED');

    const executed = await match(batch, receipt);
    expect(executed).toMatchObject({
      status: 'EXECUTED',
      matched_sweep_tx_hash: receipt.hash,
      executed_by: 'executor',
    });
    expect(await queries.getTreasuryClaimEventByBatchId(batch.id)).toMatchObject({
      source_event_id: expect.stringMatching(/^order_v2:\d+$/),
      amount_raw: '4000000',
      payout_receiver: treasury.address.toLowerCase(),
      triggered_by: treasury.address.toLowerCase(),
    });
    expect(await unmatched()).toEqual([]);
    // Asking again changes nothing, and the later steps can prove the same sweep again.
    expect((await match(batch, receipt)).status).toBe('EXECUTED');
    expect(await matcher.revalidateMatchedBatch(batch.id)).toMatchObject({
      transactionHash: receipt.hash,
      blockHash: receipt.blockHash,
    });
    expect(fetchTreasuryClaimEventByTxHash).not.toHaveBeenCalled();
  });

  it('leaves a sweep without its batch visible, and blocks the close of the period', async () => {
    const batch = await approvedBatch('PLATFORM_FEE', '10000000');
    await chain.advance(120);
    const stray = await sweep(id('no batch'), 1_000_000n);
    const partial = await sweep(referenceOf(batch), 9_000_000n);
    await chain.finalize();
    await ingest();
    await expect(match(batch, stray)).rejects.toThrow(/has not read this sweep/);
    await expect(match(batch, partial)).rejects.toThrow(/amount does not match/);
    expect(await unmatched()).toEqual([stray.hash, partial.hash]);
    expect(
      (await closeIssues(periodId))
        .filter(({ code }) => code === 'ORDER_V2_SWEEP_UNMATCHED')
        .map(({ details }) => details.transactionHash),
    ).toEqual([stray.hash, partial.hash]);
  });

  it('closes no period before Treasury read the final chain past the end of it', async () => {
    const cursor = 'order_v2_fee_events';
    const unread = async (id: number) =>
      (await closeIssues(id)).filter(({ code }) => code === 'ORDER_V2_PERIOD_UNREAD').length;
    const readThrough = (blockNumber: number) =>
      database.query(
        'UPDATE treasury_ingestion_state SET next_block_number = $1 WHERE cursor_name = $2',
        [blockNumber + 1, cursor],
      );
    const last = (await chain.provider.getBlock('finalized'))!;
    const { id: endsWithLast } = await queries.createAccountingPeriod({
      periodKey: 'ends-with-last-block',
      startsAt: new Date('2020-01-01'),
      endsAt: new Date(last.timestamp * 1000),
      createdBy: 'maker',
      metadata: {},
    });
    expect(await unread(endsWithLast)).toBe(1);
    await queries.readOrderV2Cursor(cursor);
    // Another event can still come in the same second.
    await readThrough(last.number);
    expect(await unread(endsWithLast)).toBe(1);
    await chain.advance(1);
    await chain.finalize();
    await readThrough((await chain.provider.getBlock('finalized'))!.number);
    expect(await unread(endsWithLast)).toBe(0);
    expect(await unread(periodId)).toBe(1);
    // A block that the chain does not have proves nothing.
    await readThrough(1_000_000);
    expect(await unread(endsWithLast)).toBe(1);
  });

  /** The real Gateway service, with this Treasury behind it. */
  const withGateway = async (
    batch: SweepBatch,
    run: (gateway: {
      service: import('../../gateway/src/core/treasuryWorkflowService').TreasuryWorkflowService;
      send: (from: Wallet, emergencyAction?: 'approve' | 'execute') => Promise<TransactionReceipt>;
      operator: (
        from: Wallet,
      ) => import('../../gateway/src/core/treasuryWorkflowService').TreasuryWorkflowMutationContext;
      prepareAgain: () => Promise<unknown>;
    }) => Promise<void>,
  ) => {
    process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ??= `postgres://${process.env.DB_HOST}:${process.env.DB_PORT}/postgres`;
    const { createUserActionEnginePostgres } =
      await import('../../gateway/tests/helpers/userActionEnginePostgres');
    const { withdrawalConfig, withdrawalOperator, withdrawalService } =
      await import('../../gateway/tests/helpers/treasuryWithdrawals');
    const { readApprovedSweepExecution } =
      await import('../src/database/queries/sweepBatchTransitions');
    const gateway = await createUserActionEnginePostgres();
    try {
      const config = await withdrawalConfig(chain);
      const service = withdrawalService(
        gateway.runtime,
        config,
        async (path, body) =>
          path.endsWith('authorize-exact-execution')
            ? readApprovedSweepExecution(batch.id, 'executor')
            : matcher.matchApprovedBatch({
                batchId: batch.id,
                txHash: body.matchedSweepTxHash as string,
                actor: 'executor',
                exactPreparation: body.exactPreparation as Record<string, unknown>,
              }),
        { assertEnabled: () => undefined },
      );
      const now = await chain.now();
      const operator = (from: Wallet) => withdrawalOperator(from.address, now);
      const send = async (from: Wallet, emergencyAction?: 'approve' | 'execute') => {
        const signer = operator(from);
        if (emergencyAction) signer.signerPolicy!.actionClass = 'governance';
        jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
        const { txRequest } = (await service.prepareExactSweep(
          batch.id,
          config,
          signer,
          emergencyAction,
        )) as { txRequest: { to: string; data: string } };
        jest.restoreAllMocks();
        const { to, data } = txRequest;
        return (await (await from.sendTransaction({ to, data })).wait())!;
      };
      await run({
        service,
        send,
        operator,
        prepareAgain: () => service.prepareExactSweep(batch.id, config, operator(treasury)),
      });
    } finally {
      jest.restoreAllMocks();
      await gateway.close();
    }
  };

  it('executes a batch that the Gateway prepared, from the authorization to the match', async () => {
    const receiver = new Wallet(id('payout receiver')).address;
    await chain.rotatePayoutReceiver(receiver);
    await accrueFees();
    const batch = await approvedBatch('PLATFORM_FEE', '10000000', receiver);
    await withGateway(batch, async ({ service, send, operator, prepareAgain }) => {
      const receipt = await send(treasury);
      await chain.finalize();
      await ingest();
      expect(await unmatched()).toContain(receipt.hash);

      const input = { matchedSweepTxHash: receipt.hash };
      expect(
        await service.markSweepBatchExecuted(batch.id, input, operator(treasury)),
      ).toMatchObject({ status: 'EXECUTED', matched_sweep_tx_hash: receipt.hash });
      expect(await unmatched()).not.toContain(receipt.hash);
      expect(
        await service.resolveExactSweep(batch.id, referenceOf(batch), operator(treasury)),
      ).toMatchObject({ status: 'executed', protocol: 'order_v2' });
      await expect(prepareAgain()).rejects.toThrow();
    });
  });

  it('executes an approved batch in an emergency only as two administrators prepared and sent it', async () => {
    const receiver = new Wallet(id('emergency receiver')).address;
    await chain.rotatePayoutReceiver(receiver);
    await accrueFees();
    const batch = await approvedBatch('PLATFORM_FEE', '10000000', receiver);
    const [approver, executor] = chain.admins as [Wallet, Wallet];
    const registry = (await chain.escrow.recoveryRegistry()).toLowerCase();
    const administrator = executor.address.toLowerCase();
    await withGateway(batch, async ({ service, send, operator }) => {
      await expect(send(executor, 'execute')).rejects.toThrow(/no current emergency approval/);
      jest.restoreAllMocks();
      await send(approver, 'approve');
      const receipt = await send(executor, 'execute');
      await chain.finalize();
      await ingest();
      expect(await unmatched()).toContain(receipt.hash);

      const normal = prepared(batch, receipt);
      for (const emergencyExecution of [
        undefined,
        {},
        { registry, administrator: approver.address.toLowerCase() },
        { registry: chain.escrowAddress.toLowerCase(), administrator },
      ])
        await expect(match(batch, receipt, { ...normal, emergencyExecution })).rejects.toThrow(
          /emergency execution of this sweep differs/,
        );
      expect((await queries.getSweepBatchDetail(batch.id))?.batch.status).toBe('APPROVED');

      const input = { matchedSweepTxHash: receipt.hash };
      expect(
        await service.markSweepBatchExecuted(batch.id, input, operator(treasury)),
      ).toMatchObject({
        status: 'EXECUTED',
        metadata: { exactSweepPreparation: { emergencyExecution: { registry, administrator } } },
      });
      expect(await queries.getTreasuryClaimEventByBatchId(batch.id)).toMatchObject({
        payout_receiver: receiver.toLowerCase(),
        triggered_by: administrator,
      });
      expect(await unmatched()).not.toContain(receipt.hash);
      expect(await matcher.revalidateMatchedBatch(batch.id)).toMatchObject({
        transactionHash: receipt.hash,
      });
    });
  });
});
