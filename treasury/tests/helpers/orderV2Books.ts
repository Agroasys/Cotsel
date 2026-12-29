/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Books of Treasury over the compiled order escrow V2, on a local chain that really goes back and mines the same
 * signed transactions again.
 */
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { treasurySweepBatchReference } from '@agroasys/sdk';
import { id, Transaction, Wallet, type TransactionResponse } from 'ethers';
import { OrderChain } from '../../../oracle/tests/helpers/orderChain';
import type { SweepBatch } from '../../src/types';
import type { ProposeResolution } from '../../src/core/orderV2Resolutions';
import { ingestionRunsOf, resolutionsOf } from './orderV2LocalChain';
import { applyTreasuryTestEnv, provisionTreasuryDatabase } from './treasuryPostgres';

export const DAY = 86_400;
const PERIOD_ENDS = new Date('2100-01-01');
export const TERMS = {
  total: 1_009_000_000n,
  firstTranche: 595_000_000n,
  finalTranche: 400_000_000n,
  logisticsFee: 0n,
  platformFees: 14_000_000n,
};
const TO_PARTNER = ['READY_FOR_EXTERNAL_HANDOFF', 'AWAITING_EXTERNAL_CONFIRMATION'] as const;
const CHECKER = 'service:gateway::finance-checker';

export async function startOrderV2Books(name: string) {
  const runtimeRole = {
    name: `${name}_${randomBytes(4).toString('hex')}`,
    password: randomBytes(16).toString('hex'),
  };
  const { dbName, cleanup } = await provisionTreasuryDatabase(name, runtimeRole);
  applyTreasuryTestEnv(dbName);
  // The test itself looks and prepares as the owner. The service runs as its own restricted user.
  const database = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: dbName,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });
  process.env.DB_USER = runtimeRole.name;
  process.env.DB_PASSWORD = runtimeRole.password;
  jest.resetModules();
  const connection = await import('../../src/database/connection');
  const queries = await import('../../src/database/queries');
  const chain = await OrderChain.start();
  const treasury = new Wallet(id('treasury'), chain.provider);
  await chain.provider.send('anvil_setBalance', [treasury.address, '0x56BC75E2D63100000']);
  const { config } = await import('../../src/config');
  config.chainId = chain.deployment.chainId;
  config.rpcUrl = chain.provider._getConnection().url;
  config.orderEscrowV2 = {
    escrowAddress: chain.escrowAddress.toLowerCase(),
    indexerGraphqlUrl: 'unused',
    codehash: chain.codehash,
    deploymentBlock: 0,
  };
  const run = await ingestionRunsOf(chain);
  const rail = await resolutionsOf(chain);
  const { loadTreasuryAccountingPeriodClosePacket } = await import('../../src/core/closeReporting');
  const { ReconciliationGateService } = await import('../../src/core/reconciliationGate');
  const { id: periodId } = await queries.createAccountingPeriod({
    periodKey: 'resolutions',
    startsAt: new Date('2020-01-01'),
    endsAt: PERIOD_ENDS,
    createdBy: 'maker',
    metadata: {},
  });
  const closeIssues = async () =>
    (
      await loadTreasuryAccountingPeriodClosePacket(
        periodId,
        new ReconciliationGateService({ pool: null }),
      )
    ).blocking_issues
      .map(({ code }) => code)
      .filter((code) => /ORDER_V2_(FEE|SWEEP|HELD)/.test(code))
      .sort();

  const signedOf = async (sent: TransactionResponse) =>
    Transaction.from((await chain.provider.getTransaction(sent.hash))!).serialized;
  const release = async (orderKey: string) => {
    const sent = await chain.escrow
      .connect(chain.oracle)
      .releaseOrigin(
        orderKey,
        id('origin requirements'),
        id('custody'),
        2_000_000_000n,
        await chain.now(),
      );
    await sent.wait();
    return sent;
  };
  const read = async () => {
    await chain.finalize();
    await run();
  };
  /** Treasury explains exactly the fees that the escrow holds, whatever was decided. */
  const expectBalanced = async () =>
    expect(
      await queries.sumOrderV2OutstandingFees(
        rail.deployment,
        (await chain.provider.getBlock('finalized'))!.number,
      ),
    ).toBe(await chain.escrow.treasuryAccrued());
  const eventOf = async (txHash: string) => {
    const { rows } = await database.query(
      'SELECT max(id) AS id FROM treasury_order_v2_fee_events WHERE tx_hash = $1',
      [txHash],
    );
    return (await queries.findOrderV2FeeEvent(rows[0].id))!;
  };
  const propose = (
    feeEventId: number,
    action: ProposeResolution['action'],
    extra: Partial<ProposeResolution> = {},
  ) =>
    rail.resolutions.propose({
      feeEventId,
      action,
      finding: null,
      components: null,
      reason: 'test',
      evidenceReference: 'case-1',
      actor: 'service:gateway::treasury-maker',
      ...extra,
    });
  const decide = (
    resolutionId: number,
    decision: 'APPROVED' | 'REJECTED' = 'APPROVED',
    actor = CHECKER,
  ) => rail.resolutions.decide({ resolutionId, decision, actor, note: null });
  const entriesOf = async (feeEventId: number) =>
    (
      await database.query(
        `SELECT id, component_type, amount_raw, reversed_by_resolution_id AS reversed
         FROM treasury_ledger_entries WHERE order_v2_fee_event_id = $1 ORDER BY id`,
        [feeEventId],
      )
    ).rows;
  const proveEntries = () =>
    database.query(
      `UPDATE treasury_ledger_entries SET canonicality_state = 'CANONICAL', canonicality_verified_at = NOW()
       WHERE canonicality_state = 'UNVERIFIED'`,
    );
  /** An approved batch of these entries. */
  const approvedBatchOf = async (
    key: string,
    entries: Array<{ id: number; amount_raw: string }>,
  ): Promise<SweepBatch> => {
    await proveEntries();
    const { id: batchId } = await queries.createSweepBatch({
      batchKey: key,
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: String(
        entries.reduce((sum, { amount_raw }) => sum + BigInt(amount_raw), 0n),
      ),
      payoutReceiverAddress: treasury.address,
      createdBy: 'maker',
    });
    for (const { id: ledgerEntryId } of entries)
      await queries.addSweepBatchEntry({
        sweepBatchId: batchId,
        ledgerEntryId,
        allocatedBy: 'maker',
      });
    await queries.updateSweepBatchStatus({ batchId, status: 'PENDING_APPROVAL', actor: 'maker' });
    return queries.updateSweepBatchStatus({ batchId, status: 'APPROVED', actor: 'checker' });
  };
  /** An approved batch for the whole fees of these events. */
  const approvedBatch = async (key: string, ...feeEventIds: number[]) =>
    approvedBatchOf(key, (await Promise.all(feeEventIds.map(entriesOf))).flat());
  const sweep = async (batch: SweepBatch) => {
    const sent = await chain.escrow
      .connect(treasury)
      .claimTreasuryExact(
        treasurySweepBatchReference(batch.id, batch.batch_key),
        BigInt(batch.expected_total_raw),
        treasury.address,
        (await chain.now()) + 3600,
      );
    return { sent, receipt: (await sent.wait())! };
  };
  const match = (batch: SweepBatch, { receipt }: Awaited<ReturnType<typeof sweep>>) =>
    rail.matcher.matchApprovedBatch({
      batchId: batch.id,
      txHash: receipt.hash,
      actor: 'executor',
      exactPreparation: {
        batchReference: treasurySweepBatchReference(batch.id, batch.batch_key),
        transactionHash: receipt.hash,
        blockHash: receipt.blockHash,
      },
    });
  /** A batch whose withdrawal is final on the chain and matched. */
  const executedBatch = async (key: string, ...feeEventIds: number[]) => {
    const batch = await approvedBatch(key, ...feeEventIds);
    await chain.advance(120);
    const swept = await sweep(batch);
    await read();
    await match(batch, swept);
    return { batch, swept, withdrawal: await eventOf(swept.receipt.hash) };
  };
  const closeBatch = async (batchId: number) =>
    queries.updateSweepBatchStatus({
      batchId,
      status: 'CLOSED',
      finalizedSweepEvidence: await rail.matcher.revalidateMatchedBatch(batchId),
      actor: 'closer',
    });
  const stored = async (batchId: number) =>
    (
      await database.query(
        `SELECT to_jsonb(b) - 'status' - 'closed_at' - 'closed_by' - 'updated_at' AS batch, to_jsonb(c) AS claim
         FROM sweep_batches b JOIN treasury_claim_events c ON c.matched_sweep_batch_id = b.id WHERE b.id = $1`,
        [batchId],
      )
    ).rows[0];

  /** A released order, with what is needed to go back before its release. */
  const newFee = async () => {
    const { orderKey } = await chain.fund({}, TERMS);
    const before = await chain.provider.send('evm_snapshot', []);
    const released = await release(orderKey);
    const signedRelease = await signedOf(released);
    await read();
    const fee = await eventOf(released.hash);
    return { before, released, signedRelease, fee, entries: await entriesOf(fee.id) };
  };
  /** Mines the same signed transactions again in later blocks. */
  const mineAgain = async (before: string, ...signed: string[]) => {
    await chain.provider.send('evm_revert', [before]);
    await chain.advance(9);
    for (const transaction of signed) {
      await chain.advance(150);
      await chain.provider.send('eth_sendRawTransaction', [transaction]);
    }
    await read();
  };
  const pay = async (ledgerEntryId: number, states: readonly string[] = TO_PARTNER) => {
    for (const state of states)
      await queries.appendPayoutState({ ledgerEntryId, state: state as never });
  };

  return {
    chain,
    database,
    queries,
    rail,
    treasury,
    periodId,
    closeIssues,
    signedOf,
    release,
    read,
    expectBalanced,
    eventOf,
    propose,
    decide,
    entriesOf,
    proveEntries,
    approvedBatch,
    approvedBatchOf,
    executedBatch,
    sweep,
    match,
    closeBatch,
    stored,
    newFee,
    mineAgain,
    pay,
    stop: async () => {
      await chain.stop();
      await database.end();
      await connection.closeConnection();
      await cleanup();
    },
  };
}

export type OrderV2Books = Awaited<ReturnType<typeof startOrderV2Books>>;
