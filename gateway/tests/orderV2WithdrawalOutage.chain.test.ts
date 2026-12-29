/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A settlement node that stops answering at any moment of the preparation is an outage. Only an answer of the contract
 * can refuse a withdrawal.
 */
import type { OrderExecutionGate } from '@agroasys/sdk';
import * as sdk from '@agroasys/sdk';
import { id, makeError, Wallet } from 'ethers';
import { OrderChain } from '../../oracle/tests/helpers/orderChain';
import { buildExactTreasurySweep, type EmergencySweepAction } from '../src/core/treasuryExactSweep';
import { withdrawalConfig, withdrawalOperator } from './helpers/treasuryWithdrawals';

jest.mock('@agroasys/sdk', () => ({
  ...jest.requireActual('@agroasys/sdk'),
  createManagedRpcProvider: jest.fn(),
}));

const suite = process.env.RUN_GATEWAY_ORDER_CHAIN === 'true' ? describe : describe.skip;
const open: OrderExecutionGate = { assertEnabled: () => undefined };
const READS = new Set(['call', 'getCode', 'getNetwork', 'getBlock', 'getTransactionCount']);
const errors = {
  outage: makeError('connect ECONNREFUSED', 'NETWORK_ERROR', { event: 'test' }),
  timeout: makeError('timeout', 'TIMEOUT', { operation: 'test', reason: 'test' }),
  // What `ethers` makes of a rate limit during a contract call. The code is the one of a revert.
  limit: makeError('missing revert data', 'CALL_EXCEPTION', {
    action: 'call',
    data: null,
    reason: null,
    transaction: { to: null, data: '0x' },
    invocation: null,
    revert: null,
    info: { error: { code: -32005, message: 'limit exceeded' } },
  }),
};

suite('preparing a withdrawal while the settlement chain does not answer', () => {
  jest.setTimeout(120_000);
  const receiver = new Wallet(id('payout receiver')).address;
  let chain: OrderChain;
  let config: Awaited<ReturnType<typeof withdrawalConfig>>;
  let treasury: Wallet;

  beforeAll(async () => {
    chain = await OrderChain.start();
    treasury = new Wallet(id('treasury'), chain.provider);
    await chain.rotatePayoutReceiver(receiver);
    const { orderKey } = await chain.fund();
    const released = await chain.escrow
      .connect(chain.oracle)
      .releaseOrigin(
        orderKey,
        id('origin requirements'),
        id('custody'),
        2_000_000_000n,
        await chain.now(),
      );
    await released.wait();
    config = await withdrawalConfig(chain);
    const realNow = Date.now;
    const ahead = (await chain.now()) * 1000 - realNow();
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await chain?.stop();
  });

  /** Prepares over the real chain, where one read fails. Names the read, or null when there was none left to fail. */
  const prepareWithFailure = async (
    failAt: number,
    error: Error,
    protocol: 'escrow_v1' | 'order_v2',
    emergency?: EmergencySweepAction,
  ) => {
    let reads = 0;
    let failed: string | null = null;
    const provider = new Proxy(chain.provider, {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (typeof value !== 'function') return value;
        if (!READS.has(String(name))) return value.bind(target);
        return async (...values: unknown[]) => {
          if (reads++ === failAt) {
            failed = String(name);
            throw error;
          }
          return value.apply(target, values);
        };
      },
    });
    jest.mocked(sdk.createManagedRpcProvider).mockReturnValue(provider as never);
    const context = withdrawalOperator(
      emergency ? chain.admins[0]!.address : treasury.address,
      await chain.now(),
    );
    if (emergency) context.signerPolicy!.actionClass = 'governance';
    const approved = {
      batchId: 1,
      batchKey: 'batch-1',
      amountRaw: '1000000',
      payoutReceiver: receiver,
      escrowAddress: protocol === 'order_v2' ? chain.escrowAddress : config.escrowAddress,
    };
    const outcome = await buildExactTreasurySweep(config, 1, approved, context, emergency, open)
      .then(() => 'prepared' as const)
      .catch((refusal: { statusCode?: number; message: string }) => refusal);
    return { failed, outcome };
  };

  it.each([
    ['order_v2', undefined, errors.outage],
    ['order_v2', undefined, errors.timeout],
    ['order_v2', undefined, errors.limit],
    ['order_v2', 'approve', errors.limit],
    ['escrow_v1', undefined, errors.limit],
  ] as const)(
    'answers 503 for every read that fails (%s, %s, %s)',
    async (protocol, emergency, failure) => {
      const failedReads: string[] = [];
      for (;;) {
        const { failed, outcome } = await prepareWithFailure(
          failedReads.length,
          failure,
          protocol,
          emergency,
        );
        if (!failed) {
          // The version 1 escrow of this chain holds no fees, so only its simulation refuses.
          expect(outcome).toEqual(
            protocol === 'order_v2' ? 'prepared' : expect.objectContaining({ statusCode: 409 }),
          );
          break;
        }
        failedReads.push(failed);
        expect({ failed, outcome }).toEqual({
          failed,
          outcome: expect.objectContaining({ statusCode: 503 }),
        });
      }
      expect(new Set(failedReads)).toEqual(
        new Set(protocol === 'order_v2' ? READS : [...READS].filter((read) => read !== 'getCode')),
      );
    },
  );

  it('keeps a revert of the contract a refusal', async () => {
    const revert = makeError('execution reverted', 'CALL_EXCEPTION', {
      action: 'call',
      data: '0x',
      reason: null,
      transaction: { to: null, data: '0x' },
      invocation: null,
      revert: null,
    });
    // The third read is the first getter of the version 1 escrow.
    const { failed, outcome } = await prepareWithFailure(2, revert, 'escrow_v1');
    expect(failed).toBe('call');
    expect(outcome).toMatchObject({ statusCode: 409 });
  });
});
