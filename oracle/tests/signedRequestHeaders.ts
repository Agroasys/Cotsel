/** SPDX-License-Identifier: Apache-2.0 */
import { generateRequestHash } from '../src/utils/crypto';
export function createSignedHeaders(
  body: Record<string, unknown>,
  overrides?: {
    timestamp?: string;
    signature?: string;
    nonce?: string;
    authorization?: string;
    signedBody?: string;
  },
) {
  const timestamp = overrides?.timestamp ?? Date.now().toString();
  const authorization = overrides?.authorization ?? 'Bearer test-api-key';
  const bodyText = overrides?.signedBody ?? JSON.stringify(body);
  const signature =
    overrides?.signature ?? generateRequestHash(timestamp, bodyText, 'test-hmac-secret');

  const headers: Record<string, string> = {
    authorization,
    'content-type': 'application/json',
    'x-timestamp': timestamp,
    'x-signature': signature,
  };

  if (overrides?.nonce !== undefined) {
    headers['x-nonce'] = overrides.nonce;
  }

  return headers;
}
