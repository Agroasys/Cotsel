/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Server } from 'http';
import { createInMemoryNonceStore } from '@agroasys/shared-auth';
import { createApp } from '../src/app';
import type { ComplianceTradeStatusRecord } from '../src/core/complianceStore';
import { createInMemoryIdempotencyStore } from '../src/core/idempotencyStore';
import { OracleSettlementProgressionService } from '../src/core/oracleSettlementProgressionService';
import { createServiceApiKeyLookup } from '../src/core/serviceAuth';
import { createSettlementRouter } from '../src/routes/settlement';
import { fundedBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import { config, withServiceAuth } from './helpers/settlementRoutesFixture';

const PATH = '/api/dashboard-gateway/v1/settlement/handoffs/sth-42/oracle-execution';
const phase = 'initial_release_after_custody_and_documents';
const ended = '2020-01-01T00:00:00.000Z';
const open = '2099-01-01T00:00:00.000Z';

describe('platform release and Compliance', () => {
  let server: Server;
  const oracle = { fetch: jest.fn() };
  const compliance = { getTradeStatus: jest.fn(), getLatestDecision: jest.fn() };
  const recordExecutionEvent = jest.fn();

  beforeEach(async () => {
    jest.resetAllMocks();
    oracle.fetch.mockImplementation(
      async () =>
        new Response(JSON.stringify({ success: true, status: 'SUBMITTED' }), { status: 200 }),
    );
    compliance.getTradeStatus.mockResolvedValue(null);
    compliance.getLatestDecision.mockResolvedValue(null);
    const handoff = {
      executionBinding: fundedBindingFixture(phase),
      sourceApiKeyId: 'platform-main',
      platformHandoffId: '42',
      ricardianHash: `0x${'5'.repeat(64)}`,
      handoffId: 'sth-42',
      tradeId: '9001',
      phase,
      reconciliationStatus: 'pending',
    };
    const settlementStore = { getHandoff: async () => handoff } as never;
    const settlementService = { recordExecutionEvent } as never;
    const router = createSettlementRouter({
      config,
      settlementService,
      settlementStore,
      oracleSettlementProgressionService: new OracleSettlementProgressionService(
        settlementStore,
        oracle as never,
        settlementService,
        compliance,
        () => new Date(),
        {
          chainId: 31337,
          escrowAddress: `0x${'1'.repeat(40)}`,
          usdcAddress: `0x${'2'.repeat(40)}`,
        },
      ),
      nonceStore: createInMemoryNonceStore(),
      idempotencyStore: createInMemoryIdempotencyStore(),
      lookupServiceApiKey: createServiceApiKeyLookup(config.settlementServiceAuthApiKeysJson),
    });
    const app = createApp(config, {
      version: 'test',
      commitSha: 'test',
      buildTime: 'test',
      readinessCheck: async () => [],
      extraRouter: router,
    });
    server = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  async function release() {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Address missing');
    const response = await fetch(`http://127.0.0.1:${address.port}${PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'platform-release-42',
        ...withServiceAuth(PATH, {}),
      },
      body: '{}',
    });
    return { status: response.status, body: await response.json() };
  }

  const holds: [string, Partial<ComplianceTradeStatusRecord>, string | null, string][] = [
    ['a block', { oracleProgressionBlocked: true }, null, 'blocked progression'],
    ['a denial', { currentResult: 'DENY' }, null, 'denial'],
    ['an expired override', { latestReasonCode: 'CMP_OVERRIDE_ACTIVE' }, ended, 'expired'],
    ['an override without an end', { latestReasonCode: 'CMP_OVERRIDE_ACTIVE' }, null, 'expired'],
    ['a malformed override end', { latestReasonCode: 'CMP_OVERRIDE_ACTIVE' }, 'invalid', 'expired'],
  ];
  it.each(holds)(
    'refuses a release on %s and sends it once the hold is lifted',
    async (_name, status, overrideWindowEndsAt, message) => {
      compliance.getTradeStatus.mockResolvedValue(status);
      compliance.getLatestDecision.mockResolvedValue({ overrideWindowEndsAt });

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const held = await release();
        expect(held.status).toBe(409);
        expect(held.body.error.message).toContain(message);
        expect(held.body.error.details.reason).toBe('compliance_hold');
      }
      expect(oracle.fetch).not.toHaveBeenCalled();
      expect(recordExecutionEvent).not.toHaveBeenCalled();

      compliance.getTradeStatus.mockResolvedValue({ currentResult: 'ALLOW' });
      expect((await release()).status).toBe(202);
      expect((await release()).status).toBe(202);
      expect(oracle.fetch).toHaveBeenCalledTimes(1);
      expect(compliance.getTradeStatus).toHaveBeenCalledWith('9001');
    },
  );

  it.each(['blocked', 'resume_pending'])(
    'stops if the override read reports %s',
    async (blockState) => {
      compliance.getTradeStatus.mockResolvedValue({ latestReasonCode: 'CMP_OVERRIDE_ACTIVE' });
      compliance.getLatestDecision.mockResolvedValue({ blockState, overrideWindowEndsAt: open });
      expect((await release()).status).toBe(409);
      expect(oracle.fetch).not.toHaveBeenCalled();
    },
  );

  it('refuses a release while the compliance record cannot be read, then sends it', async () => {
    compliance.getTradeStatus.mockRejectedValueOnce(new Error('postgres://private-host down'));
    const unread = await release();
    expect(unread.status).toBe(503);
    expect(JSON.stringify(unread.body)).not.toContain('private-host');
    expect(oracle.fetch).not.toHaveBeenCalled();

    expect((await release()).status).toBe(202);
    expect(oracle.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no compliance record', null],
    ['an open override', { latestReasonCode: 'CMP_OVERRIDE_ACTIVE' }],
  ])('sends a release with %s', async (_name, status) => {
    compliance.getTradeStatus.mockResolvedValue(status);
    compliance.getLatestDecision.mockResolvedValue({ overrideWindowEndsAt: open });
    expect((await release()).status).toBe(202);
    expect(oracle.fetch).toHaveBeenCalledTimes(1);
  });
});
