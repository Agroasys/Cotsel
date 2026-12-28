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
