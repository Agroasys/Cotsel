/** SPDX-License-Identifier: Apache-2.0 */
import { fork } from 'node:child_process';
import path from 'node:path';
import { createServer } from 'node:http';
import { createPostgresGaslessRelayerBroadcastLock } from '../src/core/gaslessRelayerBroadcastLock';
import {
  createUserActionEnginePostgres,
  testPostgresPort,
} from './helpers/userActionEnginePostgres';
import { config } from './helpers/gaslessManagedSignerFixtures';
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { SettlementService } from '../src/core/settlementService';
import {
  localQueue,
  makeDurableTrade,
  recordLocalTransaction,
  localTransactionHash,
} from './helpers/durableCreateTradeFixture';
import {
  createTradeCommandDraft,
  createPostgresCreateTradeCommandStore,
} from '../src/core/createTradeCommandStore';

async function killFixtureWorker(
  database: string,
  boundary: string,
  beforeKill: (message: unknown) => Promise<void>,
  transportUrl?: string,
): Promise<void> {
  const child = fork(
    path.join(__dirname, 'helpers/durableCreateTradeWorker.cjs'),
    [database, String(testPostgresPort()), boundary, ...(transportUrl ? [transportUrl] : [])],
    {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, TS_NODE_PROJECT: path.resolve(__dirname, '../tsconfig.json') },
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  );
  try {
    const reported = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Local command worker did not reach its boundary')),
        10_000,
      );
      child.once('message', (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Local command worker exited ${code}`));
      });
    });
    await beforeKill(reported);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await stopped;
    }
  }
}

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('durable create-trade acceptance', () => {
  test('acceptance survives a new worker and a request retry cannot change the command', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const store = createPostgresSettlementStore(database.runtime!);
      const service = new SettlementService(config, store);
      const input = await makeDurableTrade(database.runtime!);
      const draft = createTradeCommandDraft(input, config.usdcAddress);
      await service.recordExecutionEvent(
        {
          handoffId: input.handoffId,
          eventType: 'accepted',
          executionStatus: 'accepted',
          reconciliationStatus: 'pending',
          observedAt: new Date().toISOString(),
          requestId: input.requestId,
          sourceApiKeyId: input.sourceApiKeyId,
        },
        draft,
      );
      const duplicate = { ...input, requestId: 'second-http-request' };
      const replay = await service.recordExecutionEvent(
        {
          handoffId: input.handoffId,
          eventType: 'accepted',
          executionStatus: 'accepted',
          reconciliationStatus: 'pending',
          observedAt: new Date().toISOString(),
          requestId: duplicate.requestId,
          sourceApiKeyId: input.sourceApiKeyId,
        },
        createTradeCommandDraft(duplicate, config.usdcAddress),
      );
      expect(replay.event.requestId).toBe(input.requestId);
      const replacement = createPostgresCreateTradeCommandStore(database.runtime!);
      expect(await replacement.inspect(draft.commandId)).toMatchObject({
        state: 'pending',
        handoffId: input.handoffId,
      });
      const claim = await replacement.claim();
      expect(claim?.input).toMatchObject({
        handoffId: input.handoffId,
        requestId: input.requestId,
      });
      expect(await replacement.claim()).toBeNull();
      const events = await service.listExecutionEvents(input.handoffId);
      expect(events.map((event) => event.eventType)).toEqual(['accepted']);
    } finally {
      await database.close();
    }
  }, 30000);

  test('the normal execution service resumes accepted work and returns its original HTTP result shape', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const input = await makeDurableTrade(pool);
      const neverExecute = jest.fn(async () => {
        throw new Error('Unexpected execution');
      });
      const first = localQueue(pool, neverExecute);
      await expect(first.service.executeCreateTrade(input)).rejects.toMatchObject({
        statusCode: 503,
        details: { reason: 'command_wait_elapsed', requestId: input.requestId },
      });
      expect(neverExecute).not.toHaveBeenCalled();
      await first.runtime.stop();

      const execute = jest.fn(async (stored: Parameters<Parameters<typeof localQueue>[1]>[0]) => {
        const evidence = await recordLocalTransaction(pool, stored);
        await evidence.recorder.markConfirmationPending(evidence.txHash);
        return { txHash: evidence.txHash };
      });
      const replacement = localQueue(pool, execute);
      const duplicateWorker = localQueue(pool, neverExecute);
      // Either worker may take a lease. The replacement deterministically starts work before the second scan.
      await replacement.runtime.runOnce();
      await duplicateWorker.runtime.runOnce();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0][0].requestId).toBe(input.requestId);
      expect(neverExecute).not.toHaveBeenCalled();
      const response = await replacement.service.executeCreateTrade({
        ...input,
        requestId: 'retry-http-id',
      });
      expect(response).toMatchObject({
        handoff: { handoffId: input.handoffId },
        acceptedEvent: { requestId: input.requestId },
        queuedEvent: { requestId: input.requestId },
        simulationEvent: { requestId: input.requestId },
        submittedEvent: { requestId: input.requestId, txHash: localTransactionHash },
        txHash: localTransactionHash,
      });
      expect(
        await replacement.commands.inspect(
          createTradeCommandDraft(input, config.usdcAddress).commandId,
        ),
      ).toMatchObject({ state: 'completed', transactionHash: localTransactionHash });
      await replacement.runtime.stop();
      await duplicateWorker.runtime.stop();
    } finally {
      await database.close();
    }
  }, 30_000);

  test.each([
    ['signing', null, null],
    ['identity_persisted', localTransactionHash, 'broadcast_pending'],
    ['broadcast', localTransactionHash, 'broadcast_pending'],
    ['confirmation', localTransactionHash, 'confirmation_pending'],
  ] as const)(
    'a killed worker at %s leaves one durable, observation-only command',
    async (boundary, hash, outcome) => {
      const database = await createUserActionEnginePostgres();
      const broadcasts: unknown[] = [];
      const rpc = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        broadcasts.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(200).end();
      });
      try {
        await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
        const address = rpc.address() as { port: number };
        const pool = database.runtime!;
        const input = await makeDurableTrade(pool);
        const neverExecute = jest.fn(async () => {
          throw new Error('Unexpected recovered execution');
        });
        const gateway = localQueue(pool, neverExecute);
        await expect(gateway.service.executeCreateTrade(input)).rejects.toMatchObject({
          statusCode: 503,
        });
        const { commandId } = createTradeCommandDraft(input, config.usdcAddress);
        await killFixtureWorker(
          database.name,
          boundary,
          async (message) => {
            expect(message).toEqual({ boundary, requestId: input.requestId });
            expect(await gateway.commands.inspect(commandId)).toMatchObject({ state: 'signing' });
          },
          `http://127.0.0.1:${address.port}`,
        );

        // PostgreSQL releases advisory locks when it processes the child's disconnect.
        for (let attempt = 0; attempt < 120; attempt++) {
          await gateway.runtime.runOnce();
          if ((await gateway.commands.inspect(commandId))?.state === 'unknown') break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(await gateway.commands.inspect(commandId)).toMatchObject({
          requestId: input.requestId,
          state: 'unknown',
          attempts: 1,
          transactionHash: hash,
          outcomeStatus: outcome,
        });
        await gateway.runtime.runOnce();
        expect(neverExecute).not.toHaveBeenCalled();
        expect(broadcasts).toEqual(boundary === 'broadcast' ? [{ transactionHash: hash }] : []);
        await gateway.runtime.stop();
      } finally {
        rpc.closeAllConnections();
        await new Promise<void>((resolve) => rpc.close(() => resolve()));
        await database.close();
      }
    },
    30_000,
  );

  test('a killed pre-signing worker leaves an expiring lease that a replacement revalidates', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const input = await makeDurableTrade(pool);
      const execute = jest.fn(async (stored: typeof input) => {
        const evidence = await recordLocalTransaction(pool, stored);
        await evidence.recorder.markConfirmationPending(evidence.txHash);
        return { txHash: evidence.txHash };
      });
      const replacement = localQueue(pool, execute);
      await expect(replacement.service.executeCreateTrade(input)).rejects.toMatchObject({
        statusCode: 503,
      });
      const { commandId } = createTradeCommandDraft(input, config.usdcAddress);
      await killFixtureWorker(database.name, 'before_signing', async (message) => {
        expect(message).toEqual({ boundary: 'before_signing' });
        expect(await replacement.commands.inspect(commandId)).toMatchObject({
          state: 'leased',
          attempts: 1,
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await replacement.runtime.runOnce();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await replacement.commands.inspect(commandId)).toMatchObject({
        state: 'completed',
        attempts: 2,
      });
      await replacement.runtime.stop();
    } finally {
      await database.close();
    }
  }, 30_000);

  test('terminating the admission process before dequeue leaves work for the replacement worker', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const execute = jest.fn(async (stored: Parameters<Parameters<typeof localQueue>[1]>[0]) => {
        const evidence = await recordLocalTransaction(pool, stored);
        await evidence.recorder.markConfirmationPending(evidence.txHash);
        return { txHash: evidence.txHash };
      });
      const replacement = localQueue(pool, execute);
      let expectedHandoffId = '';
      await killFixtureWorker(database.name, 'before_dequeue', async (message) => {
        expect(message).toMatchObject({ boundary: 'before_dequeue', requestId: 'gasless-a' });
        expectedHandoffId = (message as { handoffId: string }).handoffId;
        expect(
          (await replacement.settlement.listExecutionEvents(expectedHandoffId)).map(
            (event) => event.eventType,
          ),
        ).toEqual(['accepted']);
        expect(execute).not.toHaveBeenCalled();
      });
      await replacement.runtime.runOnce();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0][0]).toMatchObject({
        requestId: 'gasless-a',
        handoffId: expectedHandoffId,
      });
      await replacement.runtime.stop();
    } finally {
      await database.close();
    }
  }, 30_000);

  test('an exact dead-letter command gets one audited redrive and a new lease generation', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const input = await makeDurableTrade(pool);
      const gateway = localQueue(pool, async () => {
        throw new Error('Unexpected execution');
      });
      await expect(gateway.service.executeCreateTrade(input)).rejects.toMatchObject({
        statusCode: 503,
      });
      const claims = await Promise.all([gateway.commands.claim(), gateway.commands.claim()]);
      const claim = claims.find((item) => item !== null)!;
      expect(claims.filter(Boolean)).toHaveLength(1);
      await gateway.commands.preSigningFailure(claim, 'pre_signing_validation');
      expect((await gateway.commands.inspect(claim.commandId))?.redriveEligible).toBe(true);
      const operation = {
        commandId: claim.commandId,
        generation: claim.generation,
        actor: 'fixture-operator',
        reason: 'simulation_restored',
        evidenceReference: 'incident/123',
      };
      const verify = jest.fn(async () => {});
      const lock = createPostgresGaslessRelayerBroadcastLock(pool);
      await lock.runExclusive(() => gateway.commands.redrive(operation, verify));
      expect(verify).toHaveBeenCalledWith(claim.input, claim.termsVerified);
      await expect(gateway.commands.beginSigning(claim)).rejects.toMatchObject({ statusCode: 409 });
      const next = (await gateway.commands.claim())!;
      expect(next.input).toEqual(claim.input);
      expect(Number(next.generation)).toBeGreaterThan(Number(claim.generation));
      await gateway.commands.preSigningFailure(next, 'pre_signing_validation');
      expect((await gateway.commands.inspect(next.commandId))?.redriveEligible).toBe(false);
      await expect(
        lock.runExclusive(() =>
          gateway.commands.redrive({ ...operation, generation: next.generation }, verify),
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      const audit = await pool.query(
        `SELECT actor,reason,evidence_reference FROM gasless_create_trade_attempts
         WHERE command_id=$1 AND event_type='redriven'`,
        [claim.commandId],
      );
      expect(audit.rows).toEqual([
        {
          actor: operation.actor,
          reason: operation.reason,
          evidence_reference: operation.evidenceReference,
        },
      ]);
      await gateway.runtime.stop();
    } finally {
      await database.close();
    }
  }, 30_000);
});
