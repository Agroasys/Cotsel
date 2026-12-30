/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A withdrawal of order escrow V2 fees as the Gateway prepares it, sent to the compiled contracts on a local chain.
 */
import {
  OrderEscrowV2__factory,
  treasurySweepBatchReference,
  type OrderExecutionGate,
} from '@agroasys/sdk';
import { id, Wallet, type TransactionReceipt } from 'ethers';
import { OrderChain } from '../../oracle/tests/helpers/orderChain';
import { createGovernanceActivityMonitor } from '../src/core/governanceActivityMonitor';
import type { TreasuryWorkflowService } from '../src/core/treasuryWorkflowService';
import {
  withdrawalConfig,
  withdrawalOperator,
  withdrawalService,
} from './helpers/treasuryWithdrawals';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';

const suite = process.env.RUN_GATEWAY_ORDER_CHAIN === 'true' ? describe : describe.skip;
const open: OrderExecutionGate = { assertEnabled: () => undefined };
type Prepared = {
  batchReference: string;
  protocol: string;
  escrowAddress: string;
  expiresAt: string;
  txRequest: { to: string; data: string; nonce: number };
};

suite('withdrawing the fees of order escrow V2 through the Gateway', () => {
  jest.setTimeout(120_000);
  const receiver = new Wallet(id('payout receiver')).address;
  let chain: OrderChain;
  let database: Awaited<ReturnType<typeof createUserActionEnginePostgres>>;
  let config: Awaited<ReturnType<typeof withdrawalConfig>>;
  let treasury: Wallet;
  let service: TreasuryWorkflowService;
  let snapshot: string;
  let payoutReceiver = receiver;

  const answer = async (path: string) => {
    const batchId = Number(path.match(/sweep-batches\/(\d+)/)![1]);
    return path.endsWith('authorize-exact-execution')
      ? {
          batchId,
          batchKey: `batch-${batchId}`,
          amountRaw: '1000000',
          payoutReceiver,
          escrowAddress: chain.escrowAddress.toLowerCase(),
        }
      : { entries: [{ trade_id: id('an order') }] };
  };
  const realNow = Date.now;
  let ahead = 0;
  /** The timelock of the governance moves the clock of the chain a day ahead of this process. */
  const operator = async () => {
    const now = await chain.now();
    ahead = now * 1000 - realNow();
    return withdrawalOperator(treasury.address, now);
  };
  const prepare = async (batchId: number, from = service, using = config) =>
    (await from.prepareExactSweep(batchId, using, await operator())) as Prepared;
  const send = async ({ txRequest }: Prepared): Promise<TransactionReceipt> =>
    (await (
      await treasury.sendTransaction({ to: txRequest.to, data: txRequest.data, gasLimit: 500_000 })
    ).wait())!;
  const resolve = async (batchId: number) =>
    service.resolveExactSweep(
      batchId,
      treasurySweepBatchReference(batchId, `batch-${batchId}`),
      await operator(),
    );
  const recorded = async (eventType: string) =>
    (
      await database.owner.query(
        'SELECT metadata FROM audit_log WHERE event_type = $1 ORDER BY id',
        [eventType],
      )
    ).rows.map(({ metadata }) => metadata);

  beforeAll(async () => {
    [chain, database] = await Promise.all([OrderChain.start(), createUserActionEnginePostgres()]);
    treasury = new Wallet(id('treasury'), chain.provider);
    await chain.provider.send('anvil_setBalance', [treasury.address, '0x56BC75E2D63100000']);
    await chain.rotatePayoutReceiver(receiver);
    const { orderKey } = await chain.fund();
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
    config = await withdrawalConfig(chain);
    service = withdrawalService(database.runtime, config, answer, open);
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await chain?.stop();
    await database?.close();
  });
  beforeEach(async () => {
    payoutReceiver = receiver;
    snapshot = await chain.provider.send('evm_snapshot', []);
  });
  afterEach(() => chain.provider.send('evm_revert', [snapshot]));

  it('prepares nothing while the withdrawals are held, whatever the settings say', async () => {
    const held = withdrawalService(database.runtime, config, answer);
    await expect(prepare(1, held)).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'ORDER_V2_WITHDRAWALS_HELD' },
    });
    expect(await held.exactSweepAvailable(1, config)).toBe(false);
    expect(await service.exactSweepAvailable(1, config)).toBe(true);
    expect(await recorded('treasury.sweep_batch.execution_prepared')).toEqual([]);
  });

  it('refuses code that nobody reviewed, an unknown escrow and another receiver', async () => {
    await expect(
      prepare(1, service, { ...config, orderEscrowV2Codehash: id('other code') }),
    ).rejects.toThrow('does not match its reviewed identity');
    await expect(
      prepare(1, service, { ...config, orderEscrowV2Address: receiver }),
    ).rejects.toThrow('does not match the approved execution rail');
    payoutReceiver = chain.buyer.address;
    await expect(prepare(1)).rejects.toThrow('receiver or token does not match');
  });

  it('refuses during both pauses. The contract itself stops only at the claims pause', async () => {
    const administrator = chain.escrow.connect(chain.admins[0]!);
    const call = [id('batch'), 1n, receiver, 2n ** 40n] as const;
    await (await administrator.pause()).wait();
    await expect(prepare(1)).rejects.toMatchObject({
      details: { reason: 'ORDER_V2_GLOBALLY_PAUSED' },
    });
    await chain.escrow.connect(treasury).claimTreasuryExact.staticCall(...call);
    await (await administrator.pauseClaims()).wait();
    await expect(prepare(1)).rejects.toMatchObject({
      details: { reason: 'ORDER_V2_CLAIMS_PAUSED' },
    });
    await expect(
      chain.escrow.connect(treasury).claimTreasuryExact.staticCall(...call),
    ).rejects.toThrow();
  });

  it('never pays a receiver that governance replaced after the preparation', async () => {
    const prepared = await prepare(1);
    await chain.rotatePayoutReceiver(chain.supplier.address);
    await expect(send(prepared)).rejects.toThrow();
  });

  it('reports a withdrawal that was never sent only after its deadline is final', async () => {
    const prepared = await prepare(2);
    await chain.finalize();
    expect((await resolve(2)).status).toBe('pending');
    await chain.advance(301);
    await expect(send(prepared)).rejects.toThrow();
    await chain.finalize();
    expect(await resolve(2)).toMatchObject({
      status: 'expired_unexecuted',
      escrowAddress: chain.escrowAddress,
    });
  });

  it('executes the approved batch once and reads the outcome from its own escrow', async () => {
    const prepared = await prepare(3);
    expect(prepared).toMatchObject({
      protocol: 'order_v2',
      escrowAddress: chain.escrowAddress,
      txRequest: { to: chain.escrowAddress },
    });
    const accrued = await chain.escrow.treasuryAccrued();
    const receipt = await send(prepared);
    expect(accrued - (await chain.escrow.treasuryAccrued())).toBe(1_000_000n);
    expect(await chain.token.getFunction('balanceOf')(receiver)).toBe(1_000_000n);
    await chain.advance(301);
    await chain.finalize();
    // The version 1 escrow knows nothing of this batch. Reading it there would invite a second payment.
    expect(await resolve(3)).toMatchObject({ status: 'executed', protocol: 'order_v2' });
    const [checked] = (await recorded('treasury.sweep_batch.execution_resolution_checked')).slice(
      -1,
    );
    expect(checked).toMatchObject({ status: 'executed', escrowAddress: chain.escrowAddress });
    await expect(prepare(3)).rejects.toThrow('already executed on chain');

    let sentToTreasury: Record<string, unknown> = {};
    const matching = withdrawalService(
      database.runtime,
      config,
      async (_path, body) => (sentToTreasury = body),
      open,
    );
    await matching.markSweepBatchExecuted(
      3,
      { matchedSweepTxHash: receipt.hash },
      await operator(),
    );
    expect(sentToTreasury.exactPreparation).toEqual({
      batchReference: prepared.batchReference,
      transactionHash: receipt.hash,
      blockHash: receipt.blockHash,
    });
  });

  it('raises an incident for a withdrawal it did not prepare, and none for its own', async () => {
    const own = await send(await prepare(4));
    const stray = await (
      await chain.escrow
        .connect(treasury)
        .claimTreasuryExact(id('no batch'), 1n, receiver, (await chain.now()) + 60)
    ).wait();
    await chain.finalize();
    const start = config.orderEscrowV2DeploymentBlock;
    await expect(
      createGovernanceActivityMonitor(
        database.runtime,
        { ...config, orderEscrowV2Codehash: id('other code') },
        start,
        'order_v2',
      )(),
    ).rejects.toThrow('does not match its reviewed identity');
    await createGovernanceActivityMonitor(database.runtime, config, start, 'order_v2')();
    const incidents = await recorded('governance.activity_exception');
    expect(incidents).toEqual([
      expect.objectContaining({
        classification: 'unmatched',
        transactionHash: stray!.hash,
        escrowAddress: chain.escrowAddress.toLowerCase(),
      }),
    ]);
    expect(incidents[0].transactionHash).not.toBe(own.hash);
    expect(OrderEscrowV2__factory.createInterface().parseLog(incidents[0].logs[0])?.name).toBe(
      'TreasurySwept',
    );
  });
});
