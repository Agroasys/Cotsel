/** SPDX-License-Identifier: Apache-2.0 */
import { Pool } from 'pg';
import { id, ZeroHash } from 'ethers';
import { HELD_ORDER_EXECUTION, type OrderOracleActionV2 } from '@agroasys/sdk';
import {
  createOracleTransactionAuthority,
  parseOracleSigningPolicy,
  withOracleSigningCommand,
} from '../src/blockchain/oracle-signing-policy';
import { createPostgresOracleSigningClaim } from '../src/database/oracle-signing-claim';
import { OrderEscrowClient } from '../src/order-v2/order-escrow-client';
import { storedInstruction } from '../src/order-v2/order-trigger';
import { latestOrderTrigger } from '../src/order-v2/order-trigger-store';
import { GRAMS, setupOrderActions } from './helpers/orderActions';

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

suite('Oracle order escrow V2 actions on a local chain and PostgreSQL', () => {
  const f = setupOrderActions((pool) => {
    mockPool = pool;
  });
  const { service, request, confirm, settle, handover, hold } = f;

  test('the held gate refuses every action before anything is stored or sent', async () => {
    const binding = await f.chain.fund();
    const sent = await f.chain.oracleTransactions();
    const held = service({ gate: HELD_ORDER_EXECUTION });
    for (const action of [await handover(), hold('first')])
      await expect(held.execute(request(binding, action))).rejects.toThrow('not approved');
    expect(await f.chain.oracleTransactions()).toBe(sent);
    expect(
      (await f.pool.query('SELECT 1 FROM oracle_triggers WHERE trade_id=$1', [binding.orderKey]))
        .rowCount,
    ).toBe(0);
  });

  test('delivers one order with two separate corrections and sends each call once', async () => {
    const binding = await f.chain.fund();
    const orders = service();
    const release = request(binding, await handover());
    const first = await orders.execute(release);
    const sent = await f.chain.oracleTransactions();
    // The same facts under any request id describe the same call.
    expect(await orders.execute(release)).toEqual(first);
    expect(await orders.execute({ ...release, requestId: 'another-request' })).toEqual(first);
    expect(await f.chain.oracleTransactions()).toBe(sent);
    await f.chain.finalize();
    await confirm(false);
    expect((await orders.execute(release)).outcome).toBe('submitted');
    await settle(first);
    expect((await orders.execute(release)).outcome).toBe('finalized');

    const at = String(await f.chain.now());
    await settle(
      await orders.execute(
        request(binding, { type: 'confirm_dispatch', evidence: id('left'), dispatchedAt: at }),
      ),
    );
    await settle(
      await orders.execute(
        request(binding, {
          type: 'open_inspection',
          evidence: id('delivered'),
          notice: id('notice'),
          netGrams: GRAMS,
          deliveredAt: at,
          silenceAgreed: true,
        }),
      ),
    );
    for (const name of ['first', 'second'])
      await settle(await orders.execute(request(binding, hold(name))));
    expect((await f.chain.escrow.getTrade(binding.orderKey)).openCorrections).toBe(2n);
    for (const name of ['first', 'second'])
      await settle(
        await orders.execute(
          request(binding, {
            type: 'resolve_correction',
            correction: id(name),
            review: id('review'),
            outcome: 'unchanged',
            evidence: ZeroHash,
            notice: ZeroHash,
            netGrams: '0',
            happenedAt: '0',
          }),
        ),
      );
    expect((await f.chain.escrow.getTrade(binding.orderKey)).openCorrections).toBe(0n);
  });

  test('opens the signed loss review once, and only for an order that signed one', async () => {
    const orders = service();
    const lost = async (): Promise<OrderOracleActionV2> => ({
      type: 'open_loss_review',
      evidence: id('loss documents'),
      notice: id('notice'),
      lostAt: String(await f.chain.now()),
      silenceAgreed: true,
    });
    const signed = await f.chain.fund({
      deliveryTerm: 3n,
      lossReviewSeconds: 259_200n,
      lossEvidenceHash: id('loss requirements'),
    });
    await settle(await orders.execute(request(signed, await handover())));
    const action = await lost();
    const opened = await orders.execute(request(signed, action));
    const sent = await f.chain.oracleTransactions();
    expect(await orders.execute(request(signed, action))).toEqual(opened);
    expect(await f.chain.oracleTransactions()).toBe(sent);
    await settle(opened);
    const trade = await f.chain.escrow.getTrade(signed.orderKey);
    expect(trade.deliveryEvidence).toBe(id('loss documents'));
    expect(trade.inspectionEndsAt - trade.inspectionOpenedAt).toBe(259_200n);

    const unsigned = await f.chain.fund();
    await settle(await orders.execute(request(unsigned, await handover())));
    expect(await orders.execute(request(unsigned, await lost()))).toMatchObject({
      outcome: 'unsent',
      refusal: 'InvalidOrderEvidence',
    });
  });

  test('a status question never sends anything', async () => {
    const binding = await f.chain.fund();
    const orders = service();
    const release = request(binding, await handover());
    const sent = await f.chain.oracleTransactions();
    expect(await orders.observe(release)).toBeNull();
    expect(await f.chain.oracleTransactions()).toBe(sent);
    const submitted = await orders.execute(release);
    expect(await orders.observe(release)).toEqual(submitted);
    // Different facts for the same action are a different instruction.
    expect(
      await orders.observe(
        request(binding, { ...(await handover()), evidence: id('other') } as OrderOracleActionV2),
      ),
    ).toBeNull();
    await expect(service({ gate: HELD_ORDER_EXECUTION }).observe(release)).rejects.toThrow(
      'not approved',
    );
    await settle(submitted);
  });

  test('concurrent requests for one action produce one transaction', async () => {
    const binding = await f.chain.fund();
    const sent = await f.chain.oracleTransactions();
    const action = await handover();
    const results = await Promise.all(
      [1, 2, 3].map(() => service().execute(request(binding, action))),
    );
    expect(new Set(results.map(({ transactionHash }) => transactionHash)).size).toBe(1);
    expect(await f.chain.oracleTransactions()).toBe(sent + 1);
    await settle(results[0]);
  });

  test('a contract refusal sends nothing, and newer facts replace the unsent instruction', async () => {
    const binding = await f.chain.fund();
    const sent = await f.chain.oracleTransactions();
    const wrong = request(binding, { ...(await handover()), netGrams: '1' } as OrderOracleActionV2);
    const refused = await service().execute(wrong);
    expect(refused).toMatchObject({ outcome: 'unsent', refusal: 'InvalidOrderEvidence' });
    expect(await f.chain.oracleTransactions()).toBe(sent);

    const corrected = await service().execute(request(binding, await handover()));
    // A delayed copy of the replaced instruction cannot come back.
    expect((await service().execute(wrong)).outcome).toBe('rejected');
    await expect(
      service().execute(
        request(binding, { ...(await handover()), evidence: id('other') } as OrderOracleActionV2),
      ),
    ).rejects.toThrow('already sent');
    await settle(corrected);
  });

  test('a finalized revert ends the attempt and one new request may follow', async () => {
    const binding = await f.chain.fund();
    const release = request(binding, await handover());
    const code = await f.chain.provider.getCode(f.chain.tokenAddress);
    await f.chain.provider.send('evm_setAutomine', [false]);
    const lost = await service().execute(release);
    await f.chain.provider.send('anvil_setCode', [f.chain.tokenAddress, '0xfe']);
    await f.chain.provider.send('evm_mine', []);
    await f.chain.provider.send('evm_setAutomine', [true]);
    await f.chain.provider.send('anvil_setCode', [f.chain.tokenAddress, code]);
    expect(lost.outcome).toBe('submitted');

    // A revert that is not final yet releases nothing.
    await confirm();
    expect((await service().execute(release)).outcome).toBe('submitted');
    await f.chain.finalize();
    await confirm();
    expect((await service().execute(release)).outcome).toBe('reverted');
    const again = await service().execute({ ...release, requestId: 'after-revert' });
    expect(again.transactionHash).not.toBe(lost.transactionHash);
    await settle(again);
    expect((await f.chain.escrow.getTrade(binding.orderKey)).phase).toBe(2n);
  });

  test('approval by a person applies to payments and never delays a hold', async () => {
    const binding = await f.chain.fund();
    const orders = service({ manualApproval: true });
    await settle(await orders.execute(request(binding, hold('urgent'))));
    const other = await f.chain.fund();
    const sent = await f.chain.oracleTransactions();
    const payment = request(other, await handover());
    const waiting = await orders.execute(payment);
    expect(waiting.outcome).toBe('awaiting_approval');
    expect(await f.chain.oracleTransactions()).toBe(sent);
    // The approval alone sends nothing. The Gateway asks again, and it does not ask after a dispute.
    expect((await orders.approve(waiting.idempotencyKey, 'reviewer')).outcome).toBe('unsent');
    expect(await f.chain.oracleTransactions()).toBe(sent);
    await expect(orders.approve(waiting.idempotencyKey, 'reviewer')).rejects.toThrow(
      'not waiting for approval',
    );
    await settle(await orders.execute(payment));

    const third = request(await f.chain.fund(), await handover());
    const refused = await orders.execute(third);
    await orders.reject(refused.idempotencyKey, 'reviewer', 'wrong order');
    expect((await orders.execute(third)).outcome).toBe('rejected');
  });

  test('a reconciliation containment stops payments but not a hold', async () => {
    const binding = await f.chain.fund();
    const contained = service({
      containment: {
        assertMayProgress: () => Promise.reject(new Error('version 1 is not asked')),
        assertOrderMayProgress: () => Promise.reject(new Error('contained')),
        checkReadiness: async () => undefined,
        close: async () => undefined,
      },
    });
    expect((await contained.execute(request(binding, await handover()))).outcome).toBe('unsent');
    await settle(await contained.execute(request(binding, hold('contained'))));
  });

  test('refuses another deployment, an unknown agreement and altered stored facts', async () => {
    const binding = await f.chain.fund();
    const elsewhere = new OrderEscrowClient(
      { ...f.chain.deployment, escrowAddress: f.chain.tokenAddress },
      f.chain.provider,
      f.chain.oracle,
      [],
    );
    await expect(
      service({ client: elsewhere }).execute(request(binding, await handover())),
    ).rejects.toThrow('different escrow deployment');
    const result = await service().execute(request(binding, await handover()));
    for (const change of [
      `order_action=jsonb_set(order_action,'{netGrams}','"1"')`,
      `order_instruction_digest='${ZeroHash}'`,
      `funded_binding=jsonb_set(funded_binding,'{revision}','"2"')`,
      `tx_hash='${ZeroHash}'`,
    ])
      await expect(
        f.pool.query(`UPDATE oracle_triggers SET ${change} WHERE idempotency_key=$1`, [
          result.idempotencyKey,
        ]),
      ).rejects.toThrow(/immutable/);
    await settle(result);
  });

  test('signs nothing, not even a hold, for an escrow with other code than the reviewed one', async () => {
    const binding = await f.chain.fund();
    const { chainId, escrowAddress, tokenAddress } = f.chain.deployment;
    const other = new OrderEscrowClient(
      { chainId, escrowAddress, tokenAddress, codehash: id('another contract') },
      f.chain.provider,
      f.chain.oracle,
      [],
    );
    const sent = await f.chain.oracleTransactions();
    for (const action of [await handover(), hold('wrong code')])
      expect(await service({ client: other }).execute(request(binding, action))).toMatchObject({
        outcome: 'unsent',
        // An operator must see the cause, and not a network failure.
        reason: 'Order escrow deployment code does not match its reviewed identity',
      });
    expect(await f.chain.oracleTransactions()).toBe(sent);
  });

  test('managed custody signs only the stored instruction, once', async () => {
    const binding = await f.chain.fund();
    const authority = createOracleTransactionAuthority(
      {
        chainId: f.chain.deployment.chainId,
        escrowAddress: f.chain.escrowAddress,
        policy: parseOracleSigningPolicy(
          JSON.stringify({
            expectedSignerAddress: f.chain.oracle.address,
            transactionTypes: [0, 2],
            maxGasLimit: '1000000',
            maxFeePerGasWei: '100000000000',
            maxNativeCostWei: '100000000000000000',
          }),
        ),
      },
      createPostgresOracleSigningClaim(f.pool),
    );
    const failures: string[] = [];
    const sign = f.client.sign.bind(f.client);
    jest.spyOn(f.client, 'sign').mockImplementationOnce(async (transaction) => {
      const attempt = (given: typeof transaction) =>
        authority.prepare(given as never, f.chain.oracle.address);
      const row = await latestOrderTrigger(actionKey);
      const instruction = storedInstruction(row!);
      const wrongRow = { commandId: row!.idempotency_key, triggerType: row!.trigger_type };
      const refused = [
        () => attempt({ ...transaction, data: `${transaction.data}00` }),
        () => attempt({ ...transaction, to: f.chain.tokenAddress }),
        // A V1 command cannot consume a V2 row.
        () => withOracleSigningCommand({ ...wrongRow, tradeId: '1' }, () => attempt(transaction)),
        // Neither can different facts for the same row.
        () => {
          const changed = {
            ...instruction,
            action: { ...instruction.action, netGrams: '1' },
          } as typeof instruction;
          return withOracleSigningCommand(
            { ...wrongRow, tradeId: binding.orderKey, orderInstruction: changed },
            async () => {
              const { encodeOrderInstructionV2 } = await import('@agroasys/sdk');
              return attempt({ ...transaction, data: encodeOrderInstructionV2(changed) });
            },
          );
        },
      ];
      for (const work of refused)
        failures.push(
          await work().then(
            () => 'signed',
            (error: Error) => error.message,
          ),
        );
      await attempt(transaction);
      failures.push(
        await attempt(transaction).then(
          () => 'signed',
          (error: Error) => error.message,
        ),
      );
      return sign(transaction);
    });
    const { orderActionKeyV2 } = await import('@agroasys/sdk');
    const release = request(binding, await handover());
    const actionKey = orderActionKeyV2(release.instruction);
    await settle(await service().execute(release));
    expect(failures).toEqual([
      expect.stringContaining('does not match the approved command'),
      expect.stringContaining('does not match the approved command'),
      expect.stringContaining('not permitted'),
      expect.stringContaining('mismatched or already consumed'),
      expect.stringContaining('mismatched or already consumed'),
    ]);
  });

  /** Last, because the signer stays reserved on purpose. */
  test('an attempt that was never signed ends, and a new request may follow', async () => {
    const binding = await f.chain.fund();
    jest.spyOn(f.client, 'sign').mockRejectedValueOnce(new Error('signer connection lost'));
    const release = request(binding, await handover());
    const sent = await f.chain.oracleTransactions();
    const ended = { outcome: 'reverted', transactionHash: null };
    expect(await service().execute(release)).toMatchObject(ended);
    // The same request never signs again, because its signer may have answered after all.
    expect(await service().execute(release)).toMatchObject(ended);
    expect(await f.chain.oracleTransactions()).toBe(sent);
    await settle(await service().execute(request(binding, await handover(), 'second attempt')));
    await settle(await service().execute(request(binding, hold('later'))));
  });
});
