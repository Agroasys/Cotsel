/** SPDX-License-Identifier: Apache-2.0 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createRelayerServers } from '../src/tlsServer';

const originalEnv = { ...process.env };
afterEach(() => {
  process.env = { ...originalEnv };
});

function certificate(directory: string, name: string) {
  const cert = path.join(directory, `${name}.crt`);
  const key = path.join(directory, `${name}.key`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ],
    { stdio: 'ignore' },
  );
  return { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') };
}

test('signer refuses absent or incomplete TLS configuration', () => {
  delete process.env.RELAYER_TLS_CERT_PEM;
  delete process.env.RELAYER_TLS_KEY_PEM;
  expect(() => createRelayerServers(express())).toThrow('both TLS');
  process.env.RELAYER_TLS_CERT_PEM = 'incomplete';
  expect(() => createRelayerServers(express())).toThrow('both TLS');
});

test('serves signing routes over trusted TLS and limits local health to liveness', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'relayer-tls-'));
  let servers: ReturnType<typeof createRelayerServers> | undefined;
  try {
    const pair = certificate(directory, 'service');
    const other = certificate(directory, 'other');
    process.env.RELAYER_TLS_CERT_PEM = pair.cert;
    process.env.RELAYER_TLS_KEY_PEM = other.key;
    expect(() => createRelayerServers(express())).toThrow('does not match');
    process.env.RELAYER_TLS_KEY_PEM = pair.key;
    const app = express();
    app.get('/api/signers/example', (_request, response) => response.json({ secure: true }));
    servers = createRelayerServers(app);
    await new Promise<void>((resolve) => servers!.service.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => servers!.health.listen(0, '127.0.0.1', resolve));
    const port = (servers.service.address() as AddressInfo).port;
    const body = await new Promise<string>((resolve, reject) => {
      request(
        `https://localhost:${port}/api/signers/example`,
        { ca: pair.cert, rejectUnauthorized: true },
        (response) => {
          let text = '';
          response.on('data', (chunk) => {
            text += String(chunk);
          });
          response.on('end', () => resolve(text));
          response.on('error', reject);
        },
      )
        .on('error', reject)
        .end();
    });
    expect(JSON.parse(body)).toEqual({ secure: true });
    const health = `http://127.0.0.1:${(servers.health.address() as AddressInfo).port}`;
    expect((await fetch(`${health}/api/relayer/health`)).status).toBe(200);
    expect((await fetch(`${health}/api/signers/example`)).status).toBe(404);
    expect((await fetch(`${health}/api/relayer/ready`)).status).toBe(404);
  } finally {
    if (servers)
      await Promise.all(
        [servers.service, servers.health].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
    rmSync(directory, { recursive: true, force: true });
  }
});
