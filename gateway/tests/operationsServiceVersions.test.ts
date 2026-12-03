/** SPDX-License-Identifier: Apache-2.0 */
import { OperationsServiceVersions } from '../src/core/operationsServiceVersions';
import type { DownstreamServiceOrchestrator } from '../src/core/serviceOrchestrator';

const config = {
  gaslessManagedSignerUrl: 'http://relayer:3006',
  authBaseUrl: 'http://auth:3000/api/auth/v1',
  reconciliationBaseUrl: 'http://reconciliation:9090',
  indexerCoverageUrl: 'http://indexer:4351/coverage',
  indexerRequestTimeoutMs: 10,
};
const payload = (service: string, more = {}) => ({
  service,
  version: { version: '1.2.3', commitSha: 'a'.repeat(40), buildTime: '2026-12-02T10:00:00Z' },
  ...more,
});
const response = (body: unknown) => new Response(JSON.stringify(body));

it('reads configured owners with service authentication and allowlists returned fields', async () => {
  const fetch = jest
    .fn()
    .mockImplementation(async (key: string) => response(payload(key, { secret: 'discard' })));
  const fetcher = jest
    .fn()
    .mockImplementation(async (url: URL) =>
      response(payload(url.hostname === 'auth' ? 'auth' : url.hostname)),
    );
  const reader = new OperationsServiceVersions(
    config,
    { fetch } as unknown as DownstreamServiceOrchestrator,
    fetcher,
  );
  const result = await reader.read();
  expect(
    fetch.mock.calls.map(([key, options]) => [key, options.path, options.authenticated]),
  ).toEqual([
    ['oracle', '/api/oracle/version', true],
    ['treasury', '/api/treasury/v1/version', true],
    ['ricardian', '/api/ricardian/v1/version', true],
  ]);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
    'http://indexer:4351/version',
    'http://reconciliation:9090/version',
    'http://auth:3000/api/auth/v1/version',
    'http://relayer:3006/api/relayer/version',
  ]);
  expect(result.filter((row) => row.versionState === 'available')).toHaveLength(7);
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(result.find((row) => row.key === 'notifications')).toMatchObject({
    reason: 'not_applicable',
    version: null,
  });
});

it('isolates a failed, malformed or timed out owner without dropping the other versions', async () => {
  const fetch = jest
    .fn()
    .mockImplementation(async (key: string) =>
      key === 'oracle'
        ? response(payload('other'))
        : key === 'treasury'
          ? Promise.reject(new Error('private URL and credential'))
          : response(payload(key)),
    );
  const fetcher = jest.fn().mockImplementation(async (url: URL) =>
    url.hostname === 'indexer'
      ? new Promise(() => {})
      : response(
          payload(url.hostname, {
            version: { version: '1.0.0', commitSha: null, buildTime: null },
          }),
        ),
  );
  const reader = new OperationsServiceVersions(
    config,
    { fetch } as unknown as DownstreamServiceOrchestrator,
    fetcher,
  );
  const result = await reader.read();
  expect(result.filter((row) => row.versionState === 'available').map((row) => row.key)).toEqual([
    'ricardian',
    'reconciliation',
    'auth',
    'relayer',
  ]);
  expect(result.find((row) => row.key === 'auth')?.version).toEqual({
    version: '1.0.0',
    commitSha: null,
    buildTime: null,
  });
  expect(JSON.stringify(result)).not.toContain('credential');
});

it('treats an invalid owner URL as unavailable while retaining other observations', async () => {
  const reader = new OperationsServiceVersions(
    { ...config, authBaseUrl: 'invalid URL' },
    {
      fetch: jest.fn(async (key: string) => response(payload(key))),
    } as unknown as DownstreamServiceOrchestrator,
    jest.fn(async (url: RequestInfo | URL) => response(payload(new URL(String(url)).hostname))),
  );
  const result = await reader.read();
  expect(result.find((row) => row.key === 'auth')).toMatchObject({
    version: null,
    versionState: 'unavailable',
    reason: 'owner_unavailable',
  });
  expect(result.find((row) => row.key === 'oracle')?.versionState).toBe('available');
});
