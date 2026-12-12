/** SPDX-License-Identifier: Apache-2.0 */
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import type { Express } from 'express';

export function createRelayerServers(app: Express) {
  const cert = process.env.RELAYER_TLS_CERT_PEM;
  const key = process.env.RELAYER_TLS_KEY_PEM;
  if (!cert || !key) {
    throw new Error('Relayer requires both TLS certificate and private key');
  }
  if (cert && key) {
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key)))
      throw new Error('Relayer TLS key does not match the certificate');
    if (
      Date.parse(certificate.validFrom) > Date.now() ||
      Date.parse(certificate.validTo) <= Date.now()
    ) {
      throw new Error('Relayer TLS certificate is outside its validity window');
    }
  }
  const service = createHttpsServer({ cert, key, minVersion: 'TLSv1.2' }, app);
  // ECS liveness is local-only. It never exposes the signing app or asserts dependency readiness.
  const health = createHttpServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url === '/api/relayer/health') {
      response.writeHead(200).end(JSON.stringify({ success: true, service: 'gasless-relayer' }));
    } else response.writeHead(404).end(JSON.stringify({ success: false }));
  });
  return { service, health };
}
