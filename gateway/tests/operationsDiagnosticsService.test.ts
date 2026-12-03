/** SPDX-License-Identifier: Apache-2.0 */
import { OperationsDiagnosticsService } from '../src/core/operationsDiagnosticsService';

const now = () => new Date('2026-12-02T10:00:00.000Z');
const address = '0x1111111111111111111111111111111111111111';
const checks = [
  'startup-preflight',
  'chain-rpc',
  'quarantine',
  'checkpoint-freshness',
  'checkpoint-on-chain',
];
const config = {
  indexerCoverageUrl: 'http://private-indexer:4351/coverage',
  indexerRequestTimeoutMs: 20,
  chainId: 84532,
  escrowAddress: address,
  commitSha: 'abc1234',
  buildTime: '2026-12-02T09:00:00.000Z',
};
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}
function readiness(ready = true) {
  return {
    service: 'indexer',
    ready,
    dependencies: checks.map((name) => ({
      name,
      required: true,
      status: ready ? 'ok' : 'unavailable',
    })),
  };
}
function coverage(overrides: Record<string, unknown> = {}) {
  return {
    service: 'indexer',
    ready: true,
    observedAt: now().toISOString(),
    checkpoint: {
      chainId: '84532',
      escrowAddress: address,
      blockNumber: '90071992547409930',
      blockHash: `0x${'ab'.repeat(32)}`,
      ...overrides,
    },
  };
}
function create(fetcher: typeof fetch, query = jest.fn().mockResolvedValue({ rows: [] })) {
  return {
    service: new OperationsDiagnosticsService(config, '1.2.3', { query }, fetcher, now),
    query,
  };
}

describe('OperationsDiagnosticsService', () => {
  it('uses private owner readiness and coverage with exact string block quantities', async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(response(readiness()))
      .mockResolvedValueOnce(response(coverage()));
    const { service } = create(fetcher);
    const result = await service.getDiagnostics();
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'http://private-indexer:4351/ready',
      config.indexerCoverageUrl,
    ]);
    expect(result.indexer).toMatchObject({
      state: 'ready',
      observedAt: now().toISOString(),
      checkpoint: { blockNumber: '90071992547409930' },
    });
    expect(result.services.find((item) => item.key === 'gateway')?.version).toEqual({
      version: '1.2.3',
      commitSha: 'abc1234',
      buildTime: config.buildTime,
    });
    expect(result.services.find((item) => item.key === 'oracle')?.versionState).toBe('unavailable');
  });

  it.each(['chain-rpc', 'checkpoint-freshness', 'checkpoint-on-chain'])(
    'refuses healthy coverage when %s is unavailable',
    async (failed) => {
      const body = readiness();
      body.dependencies.find((item) => item.name === failed)!.status = 'unavailable';
      const fetcher = jest
        .fn()
        .mockResolvedValueOnce(response(body))
        .mockResolvedValueOnce(response(coverage()));
      const { service } = create(fetcher);
      expect((await service.getDiagnostics()).indexer).toMatchObject({
        state: 'degraded',
        checkpoint: null,
        reason: 'readiness_failed',
      });
    },
  );

  it.each([
    { chainId: '1' },
    { escrowAddress: '0x2222222222222222222222222222222222222222' },
    { blockHash: 'invalid' },
  ])('refuses coverage from invalid or mismatched context %j', async (invalid) => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(response(readiness()))
      .mockResolvedValueOnce(response(coverage(invalid)));
    expect((await create(fetcher).service.getDiagnostics()).indexer.state).toBe('unavailable');
  });

  it('does not trust a ready boolean without the canonicality and checkpoint checks', async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(response({ service: 'indexer', ready: true, dependencies: [] }))
      .mockResolvedValueOnce(response(coverage()));
    expect((await create(fetcher).service.getDiagnostics()).indexer.state).toBe('unavailable');
  });

  it('keeps other diagnostics available when an owner fails, without exposing error URLs', async () => {
    const fetcher = jest.fn().mockRejectedValue(new Error('http://secret:password@host/path'));
    const result = await create(fetcher).service.getDiagnostics();
    expect(result.indexer).toMatchObject({
      state: 'unavailable',
      checkpoint: null,
      reason: 'owner_unavailable',
    });
    expect(result.services[0].versionState).toBe('available');
    expect(JSON.stringify(result)).not.toContain('password');
  });

  it('fails closed on missing owner configuration and request timeout', async () => {
    const fetcher = jest.fn();
    const absent = new OperationsDiagnosticsService(
      { ...config, indexerCoverageUrl: undefined },
      '1',
      { query: jest.fn() },
      fetcher,
      now,
    );
    expect((await absent.getDiagnostics()).indexer.reason).toBe('not_configured');
    expect(fetcher).not.toHaveBeenCalled();
    const hanging = jest.fn(() => new Promise<Response>(() => {}));
    expect((await create(hanging).service.getDiagnostics()).indexer.state).toBe('unavailable');
  });

  it('reports a database failure as unavailable instead of empty history', async () => {
    const query = jest.fn().mockRejectedValue(new Error('secret postgres URL'));
    await expect(
      create(jest.fn(), query).service.listRelayerAttempts({ limit: 50, offset: 0 }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('bounds durable attempt reads and exposes no metadata or raw failure detail', async () => {
    const query = jest.fn().mockResolvedValue({
      rows: [1, 2, 3].map((id) => ({
        eventId: String(id),
        handoffId: 'h1',
        tradeId: 't1',
        eventType: 'submitted',
        transactionHash: null,
        requestId: 'r1',
        createdAt: now().toISOString(),
        metadata: { token: 'secret' },
        detail: 'secret',
      })),
    });
    const { service } = create(jest.fn(), query);
    const result = await service.listRelayerAttempts({ limit: 2, offset: 0, handoffId: 'h1' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('LIMIT $1 OFFSET $2'), [3, 0, 'h1']);
    expect(query.mock.calls[0][0]).toContain("left(e.provider_status, 8) = 'gasless_'");
    expect(result.items).toHaveLength(2);
    expect(result.pagination).toEqual({ limit: 2, offset: 0, hasMore: true });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
