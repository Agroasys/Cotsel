import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { createPostgresOracleActionLock } from '../src/core/oracle-action-lock';
import { claimTriggerDispatch } from '../src/database/oracle-dispatch-reservation';
import { TriggerManager } from '../src/core/trigger-manager';
import { TriggerStatus, TriggerType } from '../src/types/trigger';
import { TradeContainedError, ValidationError } from '../src/utils/errors';
import { fundedBindingFixture } from './helpers/fundedBinding';

let mockRuntimePool: Pool;
jest.mock('../src/database/connection', () => ({
  pool: {
    query: (...args: unknown[]) =>
      (mockRuntimePool.query as (...values: unknown[]) => unknown)(...args),
    connect: () => mockRuntimePool.connect(),
  },
}));

const suite = process.env.RUN_ORACLE_DISPATCH_POSTGRES === 'true' ? describe : describe.skip;

suite('Oracle approval and re-drive (disposable PostgreSQL)', () => {
  let admin: Pool;
  let database: string;
  let role: string;
  // The database refuses to drop a dispatch claim, so each test has its own trade and signer.
  let tradeId = 0;
  const release = jest.fn();
  const isTradePaused = jest.fn();
  const assertMayProgress = jest.fn();
  const verifyDispatchFinality = jest.fn();

  const key = (requestId: string) => `RELEASE_STAGE_1:${tradeId}:${requestId}`;
  const signerScope = () => `31337:0x${String(tradeId).padStart(40, '0')}`;
  const manager = (sdk: Record<string, unknown> = {}, { attempts = 1, approval = true } = {}) =>
    new TriggerManager(
      {
        getDispatchSignerScope: async () => signerScope(),
        assertFundedBinding: async () => undefined,
        getTrade: async (id: string) => ({ tradeId: id, status: 0 }),
        releaseFundsStage1: release,
        isTradePaused,
        verifyDispatchFinality,
        ...sdk,
      } as unknown as ConstructorParameters<typeof TriggerManager>[0],
      attempts,
      attempts === 1 ? 0 : 200,
      undefined,
      approval,
      createPostgresOracleActionLock(mockRuntimePool),
      {
        assertMayProgress,
        checkReadiness: async () => undefined,
        close: async () => undefined,
      },
    );

  const insert = (requestId: string, status: TriggerStatus) =>
    mockRuntimePool.query(
      `INSERT INTO oracle_triggers
         (action_key, request_id, idempotency_key, trade_id, trigger_type, status, funded_binding)
       VALUES ($1, $2, $3, $4, 'RELEASE_STAGE_1', $5, $6::jsonb)`,
      [
        `RELEASE_STAGE_1:${tradeId}`,
        requestId,
        key(requestId),
        String(tradeId),
        status,
        JSON.stringify(fundedBindingFixture(TriggerType.RELEASE_STAGE_1, String(tradeId))),
      ],
    );
  const rows = async () =>
    (
      await mockRuntimePool.query(
        'SELECT idempotency_key, status, approved_by FROM oracle_triggers WHERE trade_id = $1 ORDER BY id',
        [String(tradeId)],
      )
    ).rows;
  const redrive = (expectedIdempotencyKey: string) =>
    manager().executeTrigger({
      tradeId: String(tradeId),
      requestId: 'operator-request',
      triggerType: TriggerType.RELEASE_STAGE_1,
      isRedrive: true,
      expectedIdempotencyKey,
    });

  beforeAll(async () => {
    const url = new URL(
      process.env.ORACLE_DISPATCH_POSTGRES_ADMIN_URL ??
        'postgresql://postgres:postgres@127.0.0.1:5432/postgres',
    );
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      throw new Error('Disposable Oracle proof requires local PostgreSQL');
    admin = new Pool({ connectionString: url.toString() });
    database = `oracle_approval_${randomBytes(6).toString('hex')}`;
    role = `${database}_runtime`;
    await admin.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`CREATE DATABASE ${database}`);
    url.pathname = `/${database}`;
    mockRuntimePool = new Pool({ connectionString: url.toString(), max: 8 });
    await runVersionedMigrations({
      pool: mockRuntimePool,
      serviceName: 'oracle',
      runtimeDbUser: role,
      manifestPath: path.resolve(__dirname, '../src/database/migrations.json'),
    });
  }, 30000);

  afterAll(async () => {
    await mockRuntimePool?.end();
    if (admin) {
      if (database) await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      if (role) await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });

  beforeEach(() => {
    tradeId += 1;
    release
      .mockReset()
      .mockImplementation(async (_tradeId: string, broadcast: (hash: string) => unknown) => {
        const txHash = `0x${'a'.repeat(64)}`;
        await broadcast(txHash);
        return { txHash, blockNumber: 1 };
      });
    isTradePaused.mockReset().mockResolvedValue(false);
    assertMayProgress.mockReset().mockResolvedValue(undefined);
    verifyDispatchFinality.mockReset();
  });

  it('keeps a trigger approvable after a paused trade refuses it', async () => {
    await insert('r1', TriggerStatus.PENDING_APPROVAL);
    isTradePaused.mockResolvedValueOnce(true);

    await expect(manager().resumeAfterApproval(key('r1'), 'operator')).rejects.toThrow(/paused/);
    expect(await rows()).toEqual([
      {
        idempotency_key: key('r1'),
        status: TriggerStatus.PENDING_APPROVAL,
        approved_by: null,
      },
    ]);

    const resumed = await manager().resumeAfterApproval(key('r1'), 'operator');
    expect(resumed.status).toBe(TriggerStatus.SUBMITTED);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('keeps a trigger approvable after a containment refuses it', async () => {
    await insert('r1', TriggerStatus.PENDING_APPROVAL);
    assertMayProgress.mockRejectedValueOnce(new TradeContainedError('1', 'INC-1', 'contained'));

    await expect(manager().resumeAfterApproval(key('r1'), 'operator')).rejects.toThrow(/contained/);
    expect((await rows())[0].status).toBe(TriggerStatus.PENDING_APPROVAL);
    expect(release).not.toHaveBeenCalled();
  });

  it('sends once when two operators approve at the same time', async () => {
    await insert('r1', TriggerStatus.PENDING_APPROVAL);

    const results = await Promise.all([
      manager().resumeAfterApproval(key('r1'), 'first'),
      manager().resumeAfterApproval(key('r1'), 'second'),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['SUBMITTED', 'SUBMITTED']);
    expect(results.filter(({ message }) => message === 'Trigger already processed')).toHaveLength(
      1,
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('re-drives a reviewed trigger once, even when the new attempt also exhausts', async () => {
    await insert('r1', TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);
    assertMayProgress
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new TradeContainedError('1', 'INC-1', 'contained'));

    const first = await redrive(key('r1'));
    expect(first.status).toBe(TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);

    await expect(redrive(key('r1'))).rejects.toMatchObject({ statusCode: 409 });
    expect(await rows()).toHaveLength(2);
    expect(release).not.toHaveBeenCalled();
  });

  it('refuses a reviewed trigger that is no longer waiting for a re-drive', async () => {
    await insert('r1', TriggerStatus.REJECTED);

    await expect(redrive(key('r1'))).rejects.toMatchObject({ statusCode: 409 });
    expect(await rows()).toHaveLength(1);
  });

  it('never re-drives a trigger that has already started its dispatch', async () => {
    await insert('r1', TriggerStatus.EXECUTING);
    expect(await claimTriggerDispatch(key('r1'), signerScope())).toBe(true);
    await mockRuntimePool.query(
      'UPDATE oracle_triggers SET status = $1 WHERE idempotency_key = $2',
      [TriggerStatus.EXHAUSTED_NEEDS_REDRIVE, key('r1')],
    );

    await expect(redrive(key('r1'))).rejects.toMatchObject({ statusCode: 409 });
    expect(await rows()).toHaveLength(1);
    expect(release).not.toHaveBeenCalled();
  });

  describe('two trades that share the signer', () => {
    let first: string;
    let second: string;
    const triggerKey = (id: string) => `RELEASE_STAGE_1:${id}:r1`;
    const put = (id: string, status: TriggerStatus) =>
      mockRuntimePool.query(
        `INSERT INTO oracle_triggers
           (action_key, request_id, idempotency_key, trade_id, trigger_type, status, funded_binding)
         VALUES ($1, 'r1', $2, $3, 'RELEASE_STAGE_1', $4, $5::jsonb)`,
        [
          `RELEASE_STAGE_1:${id}`,
          triggerKey(id),
          id,
          status,
          JSON.stringify(fundedBindingFixture(TriggerType.RELEASE_STAGE_1, id)),
        ],
      );
    const stored = async (id: string) =>
      (
        await mockRuntimePool.query(
          'SELECT status, approved_by FROM oracle_triggers WHERE trade_id = $1 ORDER BY id',
          [id],
        )
      ).rows;
    // The whole preflight is slow, so the second command starts while the first one checks.
    const slow = {
      assertFundedBinding: () => new Promise<void>((resolve) => setTimeout(resolve, 150)),
    };

    beforeEach(() => {
      first = String(tradeId + 200_000);
      second = String(tradeId + 300_000);
      verifyDispatchFinality.mockRejectedValue(new ValidationError('unresolved'));
    });

    async function race(send: (id: string) => Promise<{ status: TriggerStatus }>) {
      const winner = send(first);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await expect(send(second)).rejects.toMatchObject({ statusCode: 409, code: 'SignerBusy' });
      expect((await winner).status).toBe(TriggerStatus.SUBMITTED);
      expect(release).toHaveBeenCalledTimes(1);
    }

    it('does not use up the approval that has to wait', async () => {
      await put(first, TriggerStatus.PENDING_APPROVAL);
      await put(second, TriggerStatus.PENDING_APPROVAL);
      await race((id) => manager(slow).resumeAfterApproval(triggerKey(id), 'operator'));
      expect(await stored(second)).toEqual([{ status: 'PENDING_APPROVAL', approved_by: null }]);
    });

    const platformRelease = (id: string, { attempts = 1 } = {}) =>
      manager({}, { approval: false, attempts }).executeTrigger({
        tradeId: id,
        requestId: 'platform',
        triggerType: TriggerType.RELEASE_STAGE_1,
        fundedBinding: fundedBindingFixture(TriggerType.RELEASE_STAGE_1, id),
      });

    it('lets a platform release wait for an operator command that then sends nothing', async () => {
      await put(first, TriggerStatus.PENDING_APPROVAL);
      const failsLate = {
        assertFundedBinding: () =>
          new Promise((_, reject) => setTimeout(() => reject(new Error('rpc timeout')), 250)),
      };
      const operator = expect(
        manager(failsLate).resumeAfterApproval(triggerKey(first), 'operator'),
      ).rejects.toMatchObject({ code: 'NotStarted' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const platform = await platformRelease(second, { attempts: 4 });
      await operator;
      expect(platform.status).toBe(TriggerStatus.SUBMITTED);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('keeps a platform release recoverable when the operator command does send', async () => {
      await put(first, TriggerStatus.PENDING_APPROVAL);
      const notFinal = {
        verifyDispatchFinality: async () => {
          throw new ValidationError('Original Oracle dispatch remains unresolved');
        },
      };
      const operator = await manager().resumeAfterApproval(triggerKey(first), 'operator');
      expect(operator.status).toBe(TriggerStatus.SUBMITTED);
      const waiting = await manager(notFinal, { approval: false, attempts: 2 }).executeTrigger({
        tradeId: second,
        requestId: 'platform',
        triggerType: TriggerType.RELEASE_STAGE_1,
        fundedBinding: fundedBindingFixture(TriggerType.RELEASE_STAGE_1, second),
      });
      expect(waiting.status).toBe(TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('does not send a release whose trade was paused while it waited', async () => {
      const paused = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const waiting = await manager({ isTradePaused: paused }, { approval: false }).executeTrigger({
        tradeId: first,
        requestId: 'platform',
        triggerType: TriggerType.RELEASE_STAGE_1,
        fundedBinding: fundedBindingFixture(TriggerType.RELEASE_STAGE_1, first),
      });
      expect(waiting.status).toBe(TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);
      expect(release).not.toHaveBeenCalled();
    });

    it('sends a claimed release once when Postgres closes the lock connections', async () => {
      release.mockImplementationOnce(async () => {
        await mockRuntimePool.query(
          "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { txHash: `0x${'7'.repeat(64)}`, blockNumber: 7 };
      });
      expect((await platformRelease(first)).status).toBe(TriggerStatus.SUBMITTED);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('sends once when Postgres closes the connection while the signer is being claimed', async () => {
      const blocker = await mockRuntimePool.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(91309, hashtext($1))', [signerScope()]);
      const sent = platformRelease(first, { attempts: 2 });
      let closed = 0;
      while (closed === 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { rowCount } = await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = $1)`,
          [database],
        );
        closed = rowCount ?? 0;
      }
      await blocker.query('COMMIT');
      blocker.release();
      expect((await sent).status).toBe(TriggerStatus.SUBMITTED);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('does not use up the re-drive that has to wait', async () => {
      await put(first, TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);
      await put(second, TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);
      await race((id) =>
        manager(slow).executeTrigger({
          tradeId: id,
          requestId: 'operator-request',
          triggerType: TriggerType.RELEASE_STAGE_1,
          isRedrive: true,
          expectedIdempotencyKey: triggerKey(id),
        }),
      );
      expect(await stored(second)).toHaveLength(1);
    });
  });

  it('keeps the request ID of a reviewed re-drive on the trigger that it creates', async () => {
    await insert('r1', TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);
    expect(await redrive(key('r1'))).toMatchObject({
      status: TriggerStatus.SUBMITTED,
      requestId: 'operator-request',
    });
    const { rows: stored } = await mockRuntimePool.query(
      "SELECT 1 FROM oracle_triggers WHERE trade_id = $1 AND request_id = 'operator-request'",
      [String(tradeId)],
    );
    expect(stored).toHaveLength(1);
  });

  it('checks the funding before it uses up an approval', async () => {
    await insert('r1', TriggerStatus.PENDING_APPROVAL);
    const unfunded = {
      assertFundedBinding: async () => {
        throw new ValidationError('Original funding is not final');
      },
    };
    await expect(manager(unfunded).resumeAfterApproval(key('r1'), 'operator')).rejects.toThrow(
      'Original funding is not final',
    );
    expect((await rows())[0]).toMatchObject({ status: 'PENDING_APPROVAL', approved_by: null });
  });

  it('marks a late decision as one that changed nothing', async () => {
    await insert('r1', TriggerStatus.PENDING_APPROVAL);
    expect(await manager().rejectPendingTrigger(key('r1'), 'first', 'no')).toMatchObject({
      status: 'REJECTED',
      idempotent: false,
    });
    expect(await manager().rejectPendingTrigger(key('r1'), 'second', 'no')).toMatchObject({
      status: 'REJECTED',
      idempotent: true,
    });
  });

  it.each([
    ['a containment', 'TradeContained', 409],
    ['an unavailable chain', 'NotStarted', 503],
  ])('says that nothing started after %s', async (_name, code, statusCode) => {
    const fail = () =>
      code === 'NotStarted'
        ? isTradePaused.mockRejectedValueOnce(new Error('rpc timeout'))
        : assertMayProgress.mockRejectedValueOnce(
            new TradeContainedError('1', 'INC-1', 'contained'),
          );
    await insert('r1', TriggerStatus.PENDING_APPROVAL);
    fail();
    await expect(manager().resumeAfterApproval(key('r1'), 'operator')).rejects.toMatchObject({
      code,
      statusCode,
    });
    expect((await rows())[0]).toMatchObject({ status: 'PENDING_APPROVAL', approved_by: null });

    await mockRuntimePool.query(
      "UPDATE oracle_triggers SET status = 'EXHAUSTED_NEEDS_REDRIVE' WHERE idempotency_key = $1",
      [key('r1')],
    );
    fail();
    await expect(redrive(key('r1'))).rejects.toMatchObject({ code, statusCode });
    expect(await rows()).toHaveLength(1);
  });

  describe('while an earlier transaction of the signer is not final', () => {
    const earlierHash = `0x${'e'.repeat(64)}`;
    const earlierKey = () => `RELEASE_STAGE_1:${tradeId + 100_000}:earlier`;

    beforeEach(async () => {
      const earlierTrade = String(tradeId + 100_000);
      await mockRuntimePool.query(
        `INSERT INTO oracle_triggers
           (action_key, request_id, idempotency_key, trade_id, trigger_type, status, funded_binding)
         VALUES ($1, 'earlier', $2, $3, 'RELEASE_STAGE_1', 'PENDING', $4::jsonb)`,
        [
          `RELEASE_STAGE_1:${earlierTrade}`,
          earlierKey(),
          earlierTrade,
          JSON.stringify(fundedBindingFixture(TriggerType.RELEASE_STAGE_1, earlierTrade)),
        ],
      );
      expect(await claimTriggerDispatch(earlierKey(), signerScope())).toBe(true);
      await mockRuntimePool.query(
        "UPDATE oracle_triggers SET status = 'SUBMITTED', tx_hash = $1 WHERE idempotency_key = $2",
        [earlierHash, earlierKey()],
      );
      verifyDispatchFinality.mockRejectedValueOnce(
        new ValidationError('Original Oracle dispatch remains unresolved'),
      );
    });

    const becomesFinal = () =>
      verifyDispatchFinality.mockImplementation(async () => ({
        policy: 'oracle_dispatch_nonce_finality_v1',
        signerScope: signerScope(),
        transactionHash: earlierHash,
        blockNumber: 1,
        blockHash: `0x${'b'.repeat(64)}`,
        receiptStatus: 1,
        witnessIds: ['1'.repeat(64), '2'.repeat(64)],
        verifiedAt: new Date().toISOString(),
      }));

    it('refuses an approval without using it up', async () => {
      await insert('r1', TriggerStatus.PENDING_APPROVAL);

      await expect(manager().resumeAfterApproval(key('r1'), 'operator')).rejects.toMatchObject({
        statusCode: 409,
      });
      expect((await rows())[0]).toMatchObject({ status: 'PENDING_APPROVAL', approved_by: null });
      expect(release).not.toHaveBeenCalled();

      becomesFinal();
      const resumed = await manager().resumeAfterApproval(key('r1'), 'operator');
      expect(resumed.status).toBe(TriggerStatus.SUBMITTED);
    });

    it('refuses a re-drive without using it up', async () => {
      await insert('r1', TriggerStatus.EXHAUSTED_NEEDS_REDRIVE);

      await expect(redrive(key('r1'))).rejects.toMatchObject({ statusCode: 409 });
      expect(await rows()).toHaveLength(1);
      expect(release).not.toHaveBeenCalled();

      becomesFinal();
      expect((await redrive(key('r1'))).status).toBe(TriggerStatus.SUBMITTED);
    });
  });
});
