/** SPDX-License-Identifier: Apache-2.0 */
import { fundedBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import {
  AT,
  exhausted,
  harness,
  matches,
  order,
  PHASE,
  trigger,
  TX,
  type Harness,
} from './support/oracleTriggerHarness';
import { freshStepUp } from './support/stepUp';

describe('Oracle trigger reads', () => {
  it('lists one page without the instruction, key or signer', async () => {
    const h = harness([trigger(1), trigger(2), trigger(3)]);
    const page = await h.read('?limit=2');
    expect(page.status).toBe(200);
    expect(matches('List')(page.body)).toBe(true);
    expect(page.body.data.items).toHaveLength(2);
    expect(page.body.data.pagination).toEqual({ limit: 2, offset: 0, hasMore: true });
    expect(page.text).not.toMatch(/must-not-leave|fundedBinding|idempotencyKey/);
  });

  it('shows the evidence checks and the permitted actions', async () => {
    const review = await harness([trigger(1)]).read('/9001/1');
    expect(matches('Review')(review.body)).toBe(true);
    expect(review.body.data).toMatchObject({
      handoffId: 'sth-42',
      allowedActions: ['approve', 'reject'],
    });
    expect(review.body.data.checks.map((check) => [check.name, check.state])).toEqual([
      ['latest_trigger', 'passed'],
      ['first_decision', 'passed'],
      ['nothing_sent', 'passed'],
      ['funded_instruction', 'passed'],
      ['compliance_clear', 'passed'],
    ]);
  });

  it('separates an unavailable Oracle, a missing trigger and a bad filter', async () => {
    const h = harness([trigger(1)]);
    expect((await h.read('/9001/99')).status).toBe(404);
    expect((await h.read('?status=NOPE')).status).toBe(400);
    expect((await h.read('?tradeId=abc')).status).toBe(400);
    expect((await h.read('?offset=1000000')).status).toBe(400);
    h.oracle.readable = false;
    const down = await h.read();
    expect(down.status).toBe(503);
    expect(down.text).not.toContain('oracle.internal');
  });
});

describe('Oracle trigger permission and evidence', () => {
  it('approves as the session account and records the handoff and the audit', async () => {
    const h = harness([trigger(1)]);
    const result = await h.act('approve', 1, { ...order('approve'), actor: 'someone-else' });

    expect(result.status).toBe(202);
    expect(matches('Command')(result.body)).toBe(true);
    expect(result.body.data).toMatchObject({
      outcome: 'submitted',
      handoffRecorded: true,
      trigger: { id: 1, status: 'SUBMITTED', approvedBy: 'account:account-admin' },
    });
    expect(h.oracle.sent[0]).toMatchObject({
      path: '/api/oracle/approve',
      retryBudget: 0,
      readOnly: false,
      body: { idempotencyKey: 'RELEASE_STAGE_1:9001:req-1', actor: 'account:account-admin' },
    });
    expect(h.recordExecutionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ handoffId: 'sth-42', eventType: 'submitted', txHash: TX }),
    );
    expect(h.outcomes()).toEqual([
      'oracle.trigger.approve:requested',
      'oracle.trigger.approve:submitted',
    ]);
    expect([...h.auditLogStore.entries].pop()).toMatchObject({
      actorId: 'account:account-admin',
      metadata: { ticketRef: 'INC-31', transactionHash: TX },
    });
  });

  it.each([
    ['is not on the operator list', (h: Harness) => (h.config.oracleOperatorAllowlist = [])],
    ['has no configured list', (h: Harness) => (h.config.oracleOperatorAllowlist = undefined)],
    ['is not an administrator', (h: Harness) => (h.session.role = 'buyer')],
    ['may not write', (h: Harness) => (h.config.writeAllowlist = [])],
    ['has an old step-up', (h: Harness) => (h.session.authentication = freshStepUp(3_600))],
  ])('sends nothing when the account %s', async (_label, change) => {
    for (const action of ['approve', 'reject', 'redrive']) {
      const h = harness([action === 'redrive' ? exhausted(1) : trigger(1)]);
      change(h);
      expect((await h.act(action)).status).toBe(403);
      expect(h.oracle.sent).toEqual([]);
    }
  });

  it('requires evidence and, for a re-drive, the person who decided', async () => {
    const h = harness([exhausted(1)]);
    const { audit } = order('redrive');
    expect((await h.act('redrive', 1, { audit })).status).toBe(400);
    expect(
      (await h.act('redrive', 1, { audit: { ...audit, evidenceReferences: [] }, decidedBy: 'x' }))
        .status,
    ).toBe(400);
    expect(h.oracle.sent).toEqual([]);
  });

  it.each([
    [
      'compliance blocked the trade after the operator opened it',
      (h: Harness) =>
        h.compliance.getTradeStatus.mockResolvedValue({
          oracleProgressionBlocked: true,
          currentResult: 'ALLOW',
        }),
      409,
      'compliance_clear',
    ],
    [
      'the latest compliance decision is a denial',
      (h: Harness) =>
        h.compliance.getTradeStatus.mockResolvedValue({
          oracleProgressionBlocked: false,
          currentResult: 'DENY',
        }),
      409,
      'compliance_clear',
    ],
    [
      'compliance cannot be read',
      (h: Harness) => h.compliance.getTradeStatus.mockRejectedValue(new Error('down')),
      503,
      'compliance_clear',
    ],
    [
      'the instruction differs from the handoff',
      (h: Harness) =>
        (h.oracle.rows[0].fundedBinding = {
          ...fundedBindingFixture(PHASE),
          fundingBlockNumber: '101',
        }),
      409,
      'funded_instruction',
    ],
    [
      'a legacy trigger has no instruction',
      (h: Harness) => (h.oracle.rows[0].fundedBinding = null),
      409,
      'funded_instruction',
    ],
    [
      'the same action was rejected before',
      (h: Harness) => h.oracle.rows.unshift(trigger(0, { status: 'REJECTED', rejectedAt: AT })),
      409,
      'first_decision',
    ],
    [
      'the history of the trade is too long to check',
      (h: Harness) =>
        h.oracle.rows.push(
          ...Array.from({ length: 199 }, (_, index) =>
            trigger(index + 2, { actionKey: `OTHER:${index}`, status: 'CONFIRMED' }),
          ),
        ),
      409,
      'first_decision',
    ],
  ])('refuses approval but allows rejection when %s', async (_label, change, status, check) => {
    const h = harness([trigger(1)]);
    change(h);
    const refused = await h.act('approve');
    expect(refused.status).toBe(status);
    expect(refused.body.error.details.sent).toBe(false);
    expect(refused.body.error.details.checks.map((item) => item.name)).toEqual([check]);
    expect(h.oracle.sent).toEqual([]);
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();

    const rejected = await h.act('reject');
    expect(rejected.status).toBe(202);
    expect(rejected.body.data).toMatchObject({ outcome: 'rejected', handoffRecorded: null });
    expect(h.oracle.sent).toHaveLength(1);
  });

  it.each([
    ['final_release_after_notice_deadline', 'FINALIZE_TRADE', /settlement_activation_blocked/],
    [
      'final_release_after_inspection_acceptance',
      'FINALIZE_AFTER_INSPECTION_ACCEPTANCE',
      /Buyer-signed/,
    ],
    ['inspection_available_standard', 'CONFIRM_ARRIVAL', /does not match/],
  ])('never approves or re-drives %s through %s', async (phase, triggerType, reason) => {
    const fields = { triggerType, fundedBinding: fundedBindingFixture(phase) };
    const pending = harness([trigger(1, fields)], { phase });
    const refused = await pending.act('approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.checks[0].detail).toMatch(reason);
    expect((await pending.act('reject')).status).toBe(202);

    const failed = harness([trigger(1, { ...fields, status: 'EXHAUSTED_NEEDS_REDRIVE' })], {
      phase,
    });
    expect((await failed.act('redrive')).status).toBe(409);
    expect(failed.oracle.sent).toEqual([]);
  });

  it('refuses a trade of an earlier deployment', async () => {
    const h = harness([trigger(1)], { currentEscrow: '9' });
    const refused = await h.act('approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.checks[0].detail).toMatch(/earlier deployment/);
    expect(h.oracle.sent).toEqual([]);
  });
});
