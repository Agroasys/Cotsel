/** SPDX-License-Identifier: Apache-2.0 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { fetchSigner } from '../src/core/signerHttps';
import { OperationsServiceVersions } from '../src/core/operationsServiceVersions';
import type { DownstreamServiceOrchestrator } from '../src/core/serviceOrchestrator';

test('uses only the configured trust root, verifies the hostname, and refuses signing redirects', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'signer-tls-'));
  const keyPath = path.join(directory, 'key.pem');
  const certPath = path.join(directory, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certPath, 'utf8');
  const server = createServer({ key: readFileSync(keyPath), cert }, (request, response) => {
    if (request.url === '/reset') response.writeHead(205).end();
    else if (request.url === '/invalid-status') response.writeHead(700).end();
    else if (request.url === '/api/relayer/version') {
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ service: 'relayer', version: { version: '1.0.0' } }));
    } else if (request.url === '/redirect') response.writeHead(302, { location: '/address' }).end();
    else
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"signer":"fixture"}');
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const options = { signal: AbortSignal.timeout(3000) };
    const versions = new OperationsServiceVersions(
      {
        gaslessManagedSignerUrl: `https://localhost:${port}`,
        gaslessManagedSignerCaPem: cert,
        indexerRequestTimeoutMs: 3000,
        authBaseUrl: '',
      },
      { fetch: async () => new Response('{}') } as unknown as DownstreamServiceOrchestrator,
    );
    // The private-CA version probe uses the same destination trust as signing.
    const observations = await versions.read();
    expect(observations.find((item) => item.key === 'relayer')?.versionState).toBe('available');

    const reset = await fetchSigner(`https://localhost:${port}/reset`, options, cert);
    expect(reset.status).toBe(205);
    expect(await reset.text()).toBe('');
    await expect(
      fetchSigner(`https://localhost:${port}/invalid-status`, options, cert),
    ).rejects.toThrow();
    const response = await fetchSigner(`https://localhost:${port}/address`, options, cert);
    expect(await response.json()).toEqual({ signer: 'fixture' });
    await expect(fetchSigner(`https://127.0.0.1:${port}/address`, options, cert)).rejects.toThrow();
    await expect(fetchSigner(`https://localhost:${port}/address`, options)).rejects.toThrow();
    await expect(fetchSigner(`https://localhost:${port}/redirect`, options, cert)).rejects.toThrow(
      'redirects',
    );
    await expect(fetchSigner(`http://localhost:${port}/address`, options, cert)).rejects.toThrow(
      'HTTPS',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
