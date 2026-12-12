/** SPDX-License-Identifier: Apache-2.0 */
import { request } from 'node:https';

/** Private PKI roots apply only to the signer origin; global TLS trust is never weakened. */
export function fetchSigner(url: string, init: RequestInit, ca?: string): Promise<Response> {
  const target = new URL(url);
  if (
    target.protocol !== 'https:' ||
    target.username ||
    target.password ||
    target.hash ||
    target.search
  ) {
    return Promise.reject(
      new Error('Managed signing requires an HTTPS endpoint without URL credentials'),
    );
  }
  if (!ca) return fetch(url, { ...init, redirect: 'error' });
  return new Promise((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const call = request(
      target,
      {
        method: init.method,
        headers,
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        signal: init.signal ?? undefined,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65_536)
            call.destroy(new Error('Managed signer response exceeds the size limit'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          const status = response.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            reject(new Error('Managed signer redirects are forbidden'));
            return;
          }
          try {
            resolve(
              new Response(
                status === 204 || status === 205 ? null : Buffer.concat(chunks).toString('utf8'),
                { status },
              ),
            );
          } catch (error) {
            // Native response callbacks must reject malformed replies, never escape into the process.
            reject(error);
          }
        });
      },
    );
    call.on('error', reject);
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body !== 'string') {
        call.destroy(new Error('Managed signer body must be serialized JSON'));
        return;
      }
      call.write(init.body);
    }
    call.end();
  });
}
