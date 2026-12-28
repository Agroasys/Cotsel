/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { AT, exhausted, harness, order, trigger, TX } from './support/oracleTriggerHarness';

describe('Oracle trigger outcomes', () => {
  it('re-drives the reviewed trigger once', async () => {
    const h = harness([exhausted(1)]);
    const result = await h.act('redrive');
    expect(result.body.data).toMatchObject({ outcome: 'submitted', trigger: { id: 2 } });
    expect(h.oracle.sent[0].body).toMatchObject({
      expectedIdempotencyKey: 'RELEASE_STAGE_1:9001:req-1',
      triggerType: 'RELEASE_STAGE_1',
    });
    expect((await h.act('redrive')).status).toBe(409);
    expect(h.oracle.sent).toHaveLength(1);
  });

  it.each([
    ['an earlier attempt also ran out', () => [exhausted(1), exhausted(2)], 2],
    [
      'a dispatch has started',
      () => [trigger(1, { status: 'EXHAUSTED_NEEDS_REDRIVE', dispatchStartedAt: AT })],
      1,
    ],
    ['a newer trigger exists', () => [exhausted(1), trigger(2, { status: 'CONFIRMED' })], 1],
    ['it is a permanent failure', () => [trigger(1, { status: 'TERMINAL_FAILURE' })], 1],
  ])('refuses a re-drive when %s', async (_label, rows, id) => {
    const h = harness(rows());
    expect((await h.act('redrive', id)).status).toBe(409);
    expect(h.oracle.sent).toEqual([]);
  });

  it('reads the trigger back after a timeout and never sends again', async () => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () => {
      throw new Error('timed out');
    };
    const key = randomUUID();
    const result = await h.act('approve', 1, order('approve'), key);
    expect(result.body.data).toMatchObject({
      outcome: 'submitted',
      handoffRecorded: true,
      trigger: { txHash: TX },
    });
    const repeated = await h.act('approve', 1, order('approve'), key);
    expect(repeated.body.data).toEqual(result.body.data);
    expect(h.oracle.sent).toHaveLength(1);
  });

  it.each([
    ['approve', () => trigger(1)],
    ['redrive', () => exhausted(1)],
  ])('reports %s as unknown when nothing can be proved', async (action, row) => {
    const h = harness([row()]);
    h.oracle.reply = () => {
      h.oracle.rows = [row()];
      throw new Error('timed out');
    };
    const result = await h.act(action);
    expect(result.status).toBe(202);
    expect(result.body.data).toMatchObject({ outcome: 'unknown', handoffRecorded: null });
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();

    const unreadable = harness([row()]);
    unreadable.oracle.reply = () => {
      unreadable.oracle.readable = false;
      return new Response('gateway error', { status: 502 });
    };
    expect((await unreadable.act(action)).body.data).toMatchObject({
      outcome: 'unknown',
      trigger: null,
    });
  });

  it.each([
    ['EXECUTING', 202, 'unknown'],
    ['EXHAUSTED_NEEDS_REDRIVE', 503, 'exhausted'],
    ['TERMINAL_FAILURE', 422, 'failed'],
  ])('reads %s from the Oracle status, not from HTTP %i', async (status, http, outcome) => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () =>
      Response.json({ status, idempotencyKey: h.oracle.rows[0].idempotencyKey }, { status: http });
    expect((await h.act('approve')).body.data).toMatchObject({ outcome, handoffRecorded: null });
    expect(h.oracle.sent).toHaveLength(1);
  });

  it('keeps an Oracle refusal and another decision apart from success', async () => {
    const paused = harness([trigger(1)]);
    paused.oracle.reply = () => Response.json({ message: 'Trade 9001 is paused' }, { status: 400 });
    const refused = await paused.act('approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('Trade 9001 is paused');
    expect(paused.outcomes()).toEqual([
      'oracle.trigger.approve:requested',
      'oracle.trigger.approve:refused',
    ]);

    const raced = harness([trigger(1)]);
    raced.oracle.reply = () => Response.json({ status: 'REJECTED' }, { status: 409 });
    expect((await raced.act('approve')).status).toBe(409);
    raced.oracle.rows = [trigger(1)];
    raced.oracle.reply = () => Response.json({ status: 'SUBMITTED' });
    expect((await raced.act('reject')).status).toBe(409);
    expect(raced.recordExecutionEvent).not.toHaveBeenCalled();
  });

  it('does not credit an approval that another operator made first', async () => {
    const lateReply = harness([trigger(1)]);
    lateReply.oracle.reply = () => {
      lateReply.oracle.rows[0].approvedBy = 'someone-else';
      return Response.json({ status: 'SUBMITTED', idempotent: true, txHash: TX });
    };
    const lostReply = harness([trigger(1)]);
    lostReply.oracle.reply = () => {
      lostReply.oracle.rows[0].approvedBy = 'someone-else';
      throw new Error('timed out');
    };
    for (const h of [lateReply, lostReply]) {
      expect((await h.act('approve')).status).toBe(409);
      expect(h.recordExecutionEvent).not.toHaveBeenCalled();
      expect(h.outcomes()).toEqual([
        'oracle.trigger.approve:requested',
        'oracle.trigger.approve:refused',
      ]);
    }
  });

  it('credits a re-drive with a lost reply only to the command that caused it', async () => {
    const own = harness([exhausted(1)]);
    own.oracle.reply = () => {
      throw new Error('timed out');
    };
    expect((await own.act('redrive')).body.data).toMatchObject({
      outcome: 'submitted',
      trigger: { id: 2 },
    });

    const other = harness([exhausted(1)]);
    other.oracle.reply = () => {
      other.oracle.rows[1].requestId = 'another-command';
      throw new Error('timed out');
    };
    expect((await other.act('redrive')).status).toBe(409);
    expect(other.recordExecutionEvent).not.toHaveBeenCalled();
    expect(other.outcomes()).toContain('oracle.trigger.redrive:refused');
  });

  it.each([
    ['approve', { status: 'REJECTED', approvedBy: null, rejectedBy: 'someone-else' }],
    ['reject', { status: 'SUBMITTED', rejectedBy: null, approvedBy: 'someone-else' }],
  ])('does not report the opposite decision as a lost %s', async (action, decision) => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () => {
      Object.assign(h.oracle.rows[0], decision);
      throw new Error('timed out');
    };
    expect((await h.act(action)).status).toBe(409);
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();
  });

  it('refuses a late decision even when the trigger cannot be read back', async () => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () => {
      h.oracle.readable = false;
      return Response.json({ status: 'REJECTED', idempotent: true }, { status: 409 });
    };
    expect((await h.act('reject')).status).toBe(409);
  });

  it('does not offer to record a send that its own command may still record', async () => {
    const submittedAt = new Date().toISOString();
    const h = harness([trigger(1, { status: 'SUBMITTED', txHash: TX, submittedAt })]);
    expect((await h.act('record')).status).toBe(409);
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();
  });

  it('says that nothing was sent when the Oracle could not start', async () => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () => Response.json({ error: 'NotStarted' }, { status: 503 });
    const result = await h.act('approve');
    expect(result.status).toBe(503);
    expect(result.body.error.details.sent).toBe(false);

    // Any other 503 proves nothing: the Oracle may have started.
    h.oracle.rows = [trigger(1)];
    h.oracle.reply = () => {
      h.oracle.rows = [trigger(1)];
      return Response.json({ error: 'ServiceUnavailable' }, { status: 503 });
    };
    expect((await h.act('approve')).body.data).toMatchObject({ outcome: 'unknown' });
  });

  it('records a refused attempt', async () => {
    const h = harness([trigger(1, { status: 'CONFIRMED' })]);
    expect((await h.act('approve')).status).toBe(409);
    expect(h.outcomes()).toEqual(['oracle.trigger.approve:refused']);
    expect(h.oracle.sent).toEqual([]);
  });

  it('records a sent transaction on a handoff that missed it, and sends nothing', async () => {
    const h = harness([trigger(1, { status: 'SUBMITTED', txHash: TX, submittedAt: AT })]);
    expect((await h.read('/9001/1')).body.data.allowedActions).toEqual(['record']);

    const result = await h.act('record');
    expect(result.status).toBe(202);
    expect(result.body.data).toMatchObject({ outcome: 'submitted', handoffRecorded: true });
    expect(h.oracle.sent).toEqual([]);
    expect(h.recordExecutionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ txHash: TX, requestId: 'oracle-trigger-1' }),
    );

    h.record.txHash = TX;
    expect((await h.act('record')).status).toBe(409);
    expect(h.recordExecutionEvent).toHaveBeenCalledTimes(1);
  });

  it('never offers to record a trigger that sent nothing', async () => {
    const h = harness([trigger(1)]);
    expect((await h.act('record')).status).toBe(409);
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['ended', '2020-01-01T00:00:00.000Z', 409],
    ['open', '2999-01-01T00:00:00.000Z', 202],
  ])('checks the compliance override window when it is %s', async (_name, ends, status) => {
    const h = harness([trigger(1)]);
    h.compliance.getTradeStatus.mockResolvedValue({
      latestResult: 'ALLOW',
      latestReasonCode: 'CMP_OVERRIDE_ACTIVE',
    });
    h.compliance.getLatestDecision.mockResolvedValue({ overrideWindowEndsAt: ends });
    expect((await h.act('approve')).status).toBe(status);
    expect(h.oracle.sent).toHaveLength(status === 202 ? 1 : 0);
  });

  it('sends nothing when the intent cannot be audited', async () => {
    const h = harness([trigger(1)]);
    const append = h.auditLogStore.append.bind(h.auditLogStore);
    h.auditLogStore.append = async (entry) => {
      if (entry.eventType === 'oracle.trigger.approve') throw new Error('audit store is down');
      return append(entry);
    };
    expect((await h.act('approve')).status).toBe(500);
    expect(h.oracle.sent).toEqual([]);
  });

  it('says so when a sent transaction could not be recorded on the handoff', async () => {
    const h = harness([trigger(1)]);
    h.recordExecutionEvent.mockRejectedValue(new Error('database is down'));
    const result = await h.act('approve');
    expect(result.status).toBe(202);
    expect(result.body.data).toMatchObject({ outcome: 'submitted', handoffRecorded: false });
  });
});
