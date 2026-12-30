/** SPDX-License-Identifier: Apache-2.0 */
import { id, ZeroHash } from 'ethers';
import { Pool } from 'pg';
import { fundedBindingFixture } from './helpers/fundedBinding';
import { setupOrderActions } from './helpers/orderActions';

/** Needs a local PostgreSQL, a local `anvil` and compiled contracts. */

const suite = process.env.RUN_ORACLE_ORDER_CHAIN === 'true' ? describe : describe.skip;
let mockPool: Pool;
jest.mock('../src/database/connection', () => ({
  pool: {
    query: (...args: unknown[]) => Reflect.apply(mockPool.query, mockPool, args) as unknown,
    connect: () => mockPool.connect(),
  },
}));
jest.mock('../src/config', () => ({ config: {} }));

suite('Oracle order escrow V2 nonce and broadcast on a local chain and PostgreSQL', () => {
  const f = setupOrderActions((pool) => {
    mockPool = pool;
  });
  const { service, request, settle, handover, hold } = f;

  test('a lost broadcast answer is found by its stored hash and never sent again', async () => {
    const binding = await f.chain.fund();
    const send = f.client.broadcast.bind(f.client);
    jest.spyOn(f.client, 'broadcast').mockImplementationOnce(async (raw) => {
      await send(raw);
      throw new Error('socket closed');
    });
    const release = request(binding, await handover());
    const result = await service().execute(release);
    const sent = await f.chain.oracleTransactions();
    expect(await service().execute(release)).toEqual(result);
    expect(await f.chain.oracleTransactions()).toBe(sent);
    await settle(result);
  });

  const loseBroadcast = () =>
    jest.spyOn(f.client, 'broadcast').mockRejectedValueOnce(new Error('connection refused'));

  test('a broadcast that never arrived is sent again with the same bytes', async () => {
    const binding = await f.chain.fund();
    const release = request(binding, await handover());
    const sent = await f.chain.oracleTransactions();
    loseBroadcast();
    const lost = await service().execute(release);
    expect(lost.outcome).toBe('submitted');
    expect(await f.chain.oracleTransactions()).toBe(sent);
    // A status question must not send it, because a dispute may be recorded.
    await service().observe(release);
    expect(await f.chain.oracleTransactions()).toBe(sent);
    expect((await service().execute(release)).transactionHash).toBe(lost.transactionHash);
    expect(await f.chain.oracleTransactions()).toBe(sent + 1);
    await settle(lost);
  });

  test('a hold takes the nonce of a payment that never arrived', async () => {
    const binding = await f.chain.fund();
    const release = request(binding, await handover());
    loseBroadcast();
    const lost = await service().execute(release);
    const placed = await service().execute(request(binding, hold('before the payment')));
    expect(placed.outcome).toBe('submitted');
    const count = await f.chain.oracleTransactions();
    expect((await service().execute(release)).outcome).toBe('submitted');
    expect(await f.chain.oracleTransactions()).toBe(count);
    await settle(placed);
    expect(await service().execute(release)).toMatchObject({
      outcome: 'reverted',
      transactionHash: lost.transactionHash,
      reason: 'Another transaction used this nonce, so it never ran',
    });
    const trade = await f.chain.escrow.getTrade(binding.orderKey);
    expect([trade.phase, trade.openCorrections]).toEqual([1n, 1n]);
  });

  test('an incident that opens during signing keeps the payment here, and its nonce free', async () => {
    const [stopped, other] = [await f.chain.fund(), await f.chain.fund()];
    let contained = false;
    const guarded = service({
      containment: {
        assertMayProgress: async () => undefined,
        assertOrderMayProgress: async ({ orderKey }) => {
          if (orderKey !== stopped.orderKey) return;
          if (contained) throw new Error('contained');
          // Reconciliation records the incident right after the first question.
          contained = true;
        },
        checkReadiness: async () => undefined,
        close: async () => undefined,
      },
    });
    const broadcast = jest.spyOn(f.client, 'broadcast');
    const release = request(stopped, await handover());
    expect((await guarded.execute(release)).outcome).toBe('submitted');
    expect((await guarded.execute(release)).outcome).toBe('submitted');
    expect(broadcast).not.toHaveBeenCalled();
    await settle(await guarded.execute(request(other, hold('another order'))));
    expect((await f.chain.escrow.getTrade(stopped.orderKey)).phase).toBe(1n);
  });

  test('an order under an incident is not sent when another order needs the signer', async () => {
    const [stopped, other] = [await f.chain.fund(), await f.chain.fund()];
    const correction = hold('before the incident');
    await settle(await service().execute(request(stopped, correction)));
    let questions = 0;
    const guarded = service({
      containment: {
        assertMayProgress: async () => undefined,
        assertOrderMayProgress: async ({ orderKey }) => {
          // Reconciliation records the incident right after the first question.
          if (orderKey === stopped.orderKey && questions++ > 0) throw new Error('contained');
        },
        checkReadiness: async () => undefined,
        close: async () => undefined,
      },
    });
    const broadcast = jest.spyOn(f.client, 'broadcast');
    const lifted = await guarded.execute(
      request(stopped, {
        type: 'resolve_correction',
        correction: id('before the incident'),
        review: id('reviewed'),
        outcome: 'unchanged',
        evidence: ZeroHash,
        notice: ZeroHash,
        netGrams: '0',
        happenedAt: '0',
      }),
    );
    expect(lifted.outcome).toBe('submitted');
    expect(broadcast).not.toHaveBeenCalled();
    await settle(await guarded.execute(request(other, hold('another order'))));
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect((await f.chain.escrow.getTrade(stopped.orderKey)).openCorrections).toBe(1n);
  });

  test('a payment that arrives while its nonce is taken keeps its own record', async () => {
    const binding = await f.chain.fund();
    const send = f.client.broadcast.bind(f.client);
    const bytes: string[] = [];
    const lose = (raw: string) => {
      bytes.push(raw);
      return Promise.reject(new Error('connection refused'));
    };
    jest.spyOn(f.client, 'broadcast').mockImplementationOnce(lose);
    const payment = await service().execute(request(binding, await handover()));
    const isMissing = f.client.isMissing.bind(f.client);
    jest.spyOn(f.client, 'isMissing').mockImplementationOnce(async (raw, hash) => {
      const missing = await isMissing(raw, hash);
      await send(bytes[0]);
      return missing;
    });
    const wanted = request(binding, hold('after the payment'));
    expect((await service().execute(wanted)).outcome).toBe('unsent');
    await settle(payment);
    await settle(await service().execute(wanted));
  });

  test('a signature that comes after its attempt ended is never sent', async () => {
    const [slow, other] = [await f.chain.fund(), await f.chain.fund()];
    const sign = f.client.sign.bind(f.client);
    let next: Awaited<ReturnType<ReturnType<typeof service>['execute']>> | undefined;
    jest.spyOn(f.client, 'sign').mockImplementationOnce(async (transaction) => {
      const { endUnsignedOrderDispatch } =
        await import('../src/database/oracle-dispatch-reservation');
      const { rows } = await f.pool.query('SELECT * FROM oracle_triggers WHERE trade_id=$1', [
        slow.orderKey,
      ]);
      expect(await endUnsignedOrderDispatch(rows[0].idempotency_key, 120)).toBe(false);
      expect(await endUnsignedOrderDispatch(rows[0].idempotency_key, 0)).toBe(true);
      next = await service().execute(request(other, await handover()));
      return sign(transaction);
    });
    const ended = await service().execute(request(slow, await handover()));
    expect(ended).toMatchObject({ outcome: 'reverted', transactionHash: null });
    await settle(next!);
    expect((await f.chain.escrow.getTrade(slow.orderKey)).phase).toBe(1n);
    await settle(await service().execute(request(slow, await handover())));
  });

  test('if the payment arrives after all, the hold is retried', async () => {
    const binding = await f.chain.fund();
    const send = f.client.broadcast.bind(f.client);
    const bytes: string[] = [];
    const lose = (raw: string) => {
      bytes.push(raw);
      return Promise.reject(new Error('connection refused'));
    };
    jest.spyOn(f.client, 'broadcast').mockImplementationOnce(lose).mockImplementationOnce(lose);
    const release = request(binding, await handover());
    const payment = await service().execute(release);
    const wanted = request(binding, hold('too late for this payment'));
    const first = await service().execute(wanted);
    expect(first.outcome).toBe('submitted');
    await send(bytes[0]);
    await settle(payment);
    expect((await service().execute(wanted)).outcome).toBe('reverted');
    await settle(await service().execute({ ...wanted, requestId: 'second attempt' }));
  });

  test('V1 and V2 share the signer, so either one blocks the other until it is proven final', async () => {
    const binding = await f.chain.fund();
    const v1 = fundedBindingFixture();
    const signer = await f.client.signerScope();
    const insert = (key: string) =>
      f.pool.query(
        `INSERT INTO oracle_triggers(action_key,request_id,idempotency_key,trade_id,trigger_type,status,funded_binding)
         VALUES($1,$1,$1,'1','RELEASE_STAGE_1','EXECUTING',$2::jsonb)`,
        [key, JSON.stringify(v1)],
      );
    const { claimTriggerDispatch } = await import('../src/database/oracle-dispatch-reservation');
    const sent = await service().execute(request(binding, await handover()));
    await insert('v1-waits');
    expect(await claimTriggerDispatch('v1-waits', signer)).toBe(false);
    await settle(sent);
    expect(await claimTriggerDispatch('v1-waits', signer)).toBe(true);

    const count = await f.chain.oracleTransactions();
    const waiting = request(binding, hold('while V1 is unresolved'));
    expect(await service().execute(waiting)).toMatchObject({ outcome: 'unsent', refusal: null });
    expect(await f.chain.oracleTransactions()).toBe(count);
    // The V1 transaction becomes final. Its own confirmation is a V1 matter.
    const transaction = await f.chain.oracle.sendTransaction({ to: f.chain.oracle.address });
    await transaction.wait();
    await f.pool.query("UPDATE oracle_triggers SET tx_hash=$1 WHERE idempotency_key='v1-waits'", [
      transaction.hash,
    ]);
    await f.chain.finalize();
    await settle(await service().execute(waiting));
  });
});
