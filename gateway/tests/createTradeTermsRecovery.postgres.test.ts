/** SPDX-License-Identifier: Apache-2.0 */
import { createTradeCommandDraft } from '../src/core/createTradeCommandStore';
import { createVersionOneTermsCheck } from '../src/core/versionOneTerms';
import {
  localQueue,
  localTransactionHash,
  makeDurableTrade,
  recordLocalTransaction,
} from './helpers/durableCreateTradeFixture';
import { config } from './helpers/gaslessManagedSignerFixtures';
import { createRicardianService } from './helpers/ricardianServiceProcess';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';

const OWNER = 'service-test';
const EARLIER = 'service-test-2025';
const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;

// Real parts: the Ricardian service process, both PostgreSQL databases, the Gateway queue and worker.
// Controlled part: the executor. It records the transaction identity instead of sending a transaction.
suite('create-trade with the real Ricardian service', () => {
  let ricardian: Awaited<ReturnType<typeof createRicardianService>>;
  let database: Awaited<ReturnType<typeof createUserActionEnginePostgres>>;
  let stops: (() => Promise<unknown>)[];

  beforeEach(async () => {
    stops = [];
    [ricardian, database] = await Promise.all([
      createRicardianService(),
      createUserActionEnginePostgres(),
    ]);
  }, 30_000);
  afterEach(async () => {
    await Promise.all(stops.map((stop) => stop()));
    await Promise.all([ricardian?.close(), database?.close()]);
  }, 30_000);

  const pool = () => database.runtime!;
  const send = () =>
    jest.fn(async (stored: Parameters<Parameters<typeof localQueue>[1]>[0]) => {
      const evidence = await recordLocalTransaction(pool(), stored);
      await evidence.recorder.markConfirmationPending(evidence.txHash);
      return { txHash: evidence.txHash };
    });
  const gateway = (
    execute = send(),
    checked = true,
    options: Parameters<typeof localQueue>[3] = {},
  ) => {
    const queue = localQueue(pool(), execute, 10, {
      ...options,
      requireVersionOneTerms: checked
        ? createVersionOneTermsCheck(ricardian.client, new Map([[OWNER, [EARLIER, 'untenanted']]]))
        : undefined,
    });
    stops.push(() => queue.runtime.stop());
    return { ...queue, execute };
  };
  const commandOf = (input: Awaited<ReturnType<typeof makeDurableTrade>>) =>
    createTradeCommandDraft(input, config.usdcAddress).commandId;
  const waiting = { statusCode: 503, details: { reason: 'command_wait_elapsed' } };
  /** Skips the retry pause. The guard trigger allows no other change here. */
  const makeDue = () =>
    database.owner!.query(
      `ALTER TABLE gasless_create_trade_commands DISABLE TRIGGER USER;
       UPDATE gasless_create_trade_commands SET available_at=clock_timestamp() WHERE state='pending';
       ALTER TABLE gasless_create_trade_commands ENABLE TRIGGER USER;`,
    );
  const rows = async (table: string) =>
    (await pool().query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count;

  test('a new command waits for the service, records nothing, and succeeds on the exact retry', async () => {
    const input = await makeDurableTrade(pool(), 'a', 'pending', {
      ricardianHash: await ricardian.register(42, OWNER),
      orderId: 42,
    });
    const queue = gateway();
    await ricardian.stop();
    await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
    });
    expect(await rows('gasless_create_trade_commands')).toBe(0);
    expect(queue.execute).not.toHaveBeenCalled();

    await ricardian.start();
    await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject(waiting);
    await queue.runtime.runOnce();
    expect(await queue.commands.inspect(commandOf(input))).toMatchObject({
      state: 'completed',
      transactionHash: localTransactionHash,
    });
  }, 30_000);

  test('an accepted command needs no second reading, so an outage before signing does not stop it', async () => {
    const input = await makeDurableTrade(pool(), 'a', 'pending', {
      ricardianHash: await ricardian.register(42, OWNER),
      orderId: 42,
    });
    const queue = gateway();
    await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject(waiting);
    await ricardian.stop();
    await queue.runtime.runOnce();
    expect(queue.execute).toHaveBeenCalledTimes(1);

    // An exact retry reads the recorded result, also while the service is still down.
    const replay = await queue.service.executeCreateTrade({ ...input, requestId: 'retry-http-id' });
    expect(replay).toMatchObject({ txHash: localTransactionHash });
    expect(queue.execute).toHaveBeenCalledTimes(1);
  }, 30_000);

  test('a command stored before the check outlasts an outage longer than its attempt limit', async () => {
    const input = await makeDurableTrade(pool(), 'a', 'pending', {
      ricardianHash: await ricardian.register(42, OWNER),
      orderId: 42,
    });
    const before = gateway(send(), false);
    await expect(before.service.executeCreateTrade(input)).rejects.toMatchObject(waiting);
    await before.runtime.stop();

    const queue = gateway();
    await ricardian.stop();
    for (let failure = 0; failure < 5; failure++) {
      await makeDue();
      await queue.runtime.runOnce();
      expect(await queue.commands.inspect(commandOf(input))).toMatchObject({
        state: 'pending',
        attempts: 0,
        failureCode: 'terms_unavailable',
      });
    }
    expect(queue.execute).not.toHaveBeenCalled();
    await ricardian.start();
    await makeDue();
    await queue.runtime.runOnce();
    expect(queue.execute).toHaveBeenCalledTimes(1);
    expect(await queue.commands.inspect(commandOf(input))).toMatchObject({ state: 'completed' });
  }, 30_000);

  test('an authorization that expires during an outage can be replaced once, never both', async () => {
    const ricardianHash = await ricardian.register(42, OWNER);
    const expired = await makeDurableTrade(pool(), 'a', 'pending', {
      ricardianHash,
      orderId: 42,
      expiresIn: 3,
    });
    const before = gateway(send(), false);
    await expect(before.service.executeCreateTrade(expired)).rejects.toMatchObject(waiting);
    await before.runtime.stop();
    const queue = gateway();
    await ricardian.stop();
    await makeDue();
    await queue.runtime.runOnce();
    expect(await queue.runtime.neverSigned(expired.handoffId, OWNER)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(await queue.runtime.neverSigned(expired.handoffId, OWNER)).toBe(true);
    expect(await queue.runtime.neverSigned(expired.handoffId, 'another-service')).toBeNull();

    // The old command cannot run any more, also after the service returns.
    await ricardian.start();
    await makeDue();
    await queue.runtime.runOnce();
    expect(await queue.commands.inspect(commandOf(expired))).toMatchObject({
      state: 'dead_letter',
      failureCode: 'pre_signing_validation',
    });
    await expect(
      queue.runtime.redrive({
        commandId: commandOf(expired),
        generation: (await queue.commands.inspect(commandOf(expired)))!.generation,
        actor: 'operator-1',
        reason: 'service_restored',
        evidenceReference: 'case-1',
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(await queue.runtime.neverSigned(expired.handoffId, OWNER)).toBe(true);

    const renewed = await makeDurableTrade(pool(), 'b', 'pending', { ricardianHash, orderId: 42 });
    await expect(queue.service.executeCreateTrade(renewed)).rejects.toMatchObject(waiting);
    await queue.runtime.runOnce();
    expect(queue.execute).toHaveBeenCalledTimes(1);
    expect(queue.execute.mock.calls[0][0].handoffId).toBe(renewed.handoffId);
    expect(await queue.runtime.neverSigned(renewed.handoffId, OWNER)).toBe(false);
  }, 30_000);

  test.each([
    ['simulation', { simulateCreateTrade: async () => Promise.reject(new Error('rpc down')) }],
    ['the signer', { checkSignerReadiness: async () => Promise.reject(new Error('signer down')) }],
  ])(
    'an outage of %s until the authorization expires still allows a renewal',
    async (_dependency, options) => {
      const input = await makeDurableTrade(pool(), 'a', 'pending', {
        ricardianHash: await ricardian.register(42, OWNER),
        orderId: 42,
        expiresIn: 3,
      });
      const queue = gateway(send(), true, options);
      await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject(waiting);
      await queue.runtime.runOnce();
      expect(await queue.runtime.neverSigned(input.handoffId, OWNER)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(await queue.runtime.neverSigned(input.handoffId, OWNER)).toBe(true);
      expect(queue.execute).not.toHaveBeenCalled();
    },
    30_000,
  );

  test('a live authorization without a command does not count as unsigned', async () => {
    const input = await makeDurableTrade(pool(), 'a', 'pending', { expiresIn: 3 });
    const queue = gateway();
    expect(await queue.runtime.neverSigned(input.handoffId, OWNER)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(await queue.runtime.neverSigned(input.handoffId, OWNER)).toBe(true);
  }, 30_000);

  test('an uncertain signing result is never sent again and never counts as unsigned', async () => {
    const input = await makeDurableTrade(pool(), 'a', 'pending', {
      ricardianHash: await ricardian.register(42, OWNER),
      orderId: 42,
      expiresIn: 3,
    });
    const execute = send();
    execute.mockRejectedValue(new Error('connection lost after signing'));
    const queue = gateway(execute);
    await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject(waiting);
    await queue.runtime.runOnce();
    await ricardian.stop();
    await new Promise((resolve) => setTimeout(resolve, 3500));
    await ricardian.start();
    await queue.runtime.runOnce();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await queue.commands.inspect(commandOf(input))).toMatchObject({ state: 'unknown' });
    expect(await queue.runtime.neverSigned(input.handoffId, OWNER)).toBe(false);
  }, 30_000);

  test('verified fulfillment terms are refused for good, also from a stored command', async () => {
    const input = await makeDurableTrade(pool(), 'a', 'pending', {
      ricardianHash: await ricardian.register(42, OWNER, { fulfillment_verification: {} }),
      orderId: 42,
    });
    const queue = gateway();
    await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'order_escrow_required' },
    });
    const before = gateway(send(), false);
    await expect(before.service.executeCreateTrade(input)).rejects.toMatchObject(waiting);
    await before.runtime.stop();
    await queue.runtime.runOnce();
    expect(await queue.commands.inspect(commandOf(input))).toMatchObject({ state: 'dead_letter' });
    expect(queue.execute).not.toHaveBeenCalled();
  }, 30_000);

  describe('historical registrations', () => {
    const submit = async (hash: string, { label = 'a', orderId = 42, owner = OWNER } = {}) => {
      const input = await makeDurableTrade(pool(), label, 'pending', {
        ricardianHash: hash,
        orderId,
        owner,
      });
      const queue = gateway();
      const error = await queue.service.executeCreateTrade(input).catch((failure) => failure);
      await queue.runtime.runOnce();
      return {
        status: error.statusCode,
        reason: error.details?.reason,
        sent: queue.execute.mock.calls.length,
      };
    };
    const admitted = { status: 503, reason: 'command_wait_elapsed', sent: 1 };
    const refusedAs = (reason: string) => ({ status: 409, reason, sent: 0 });

    test('terms without an owner work for the order that holds them', async () => {
      const hash = await ricardian.register(42, OWNER);
      await ricardian.forgetOwner(hash);
      expect(await submit(hash)).toEqual(admitted);
    }, 30_000);

    test('terms under a retired id of the same service work for the order that holds them', async () => {
      expect(await submit(await ricardian.register(42, EARLIER))).toEqual(admitted);
    }, 30_000);

    test('neither works for another order', async () => {
      const unowned = await ricardian.register(42, OWNER);
      await ricardian.forgetOwner(unowned);
      expect(await submit(unowned, { orderId: 43 })).toEqual(
        refusedAs('legacy_terms_unattributed'),
      );
      expect(
        await submit(await ricardian.register(44, EARLIER), { label: 'b', orderId: 45 }),
      ).toEqual(refusedAs('legacy_terms_unattributed'));
    }, 30_000);

    test('older terms with verified fulfillment still need the order escrow', async () => {
      const hash = await ricardian.register(42, EARLIER, { fulfillment_verification: {} });
      expect(await submit(hash)).toEqual(refusedAs('order_escrow_required'));
    }, 30_000);

    test('another tenant is refused, and only the renamed service can use its retired id', async () => {
      const notFound = { status: 404, reason: undefined, sent: 0 };
      expect(await submit(await ricardian.register(42, 'another-platform'))).toEqual(notFound);
      expect(
        await submit(await ricardian.register(43, EARLIER), {
          label: 'b',
          orderId: 43,
          owner: 'service-other',
        }),
      ).toEqual(notFound);
      expect(await rows('gasless_create_trade_commands')).toBe(0);
    }, 30_000);
  });
});
