/** SPDX-License-Identifier: Apache-2.0 */
import { connectSigningDatabase } from '../src/database';

const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});

test('refuses another service database before opening a pool', async () => {
  process.env.DB_NAME = 'cotsel_gateway';
  await expect(connectSigningDatabase()).rejects.toThrow('dedicated cotsel_relayer');
});

test.each(['production', ' production '])(
  '%s refuses database TLS without certificate verification',
  async (nodeEnv) => {
    process.env.NODE_ENV = nodeEnv;
    process.env.DB_NAME = 'cotsel_relayer';
    process.env.DB_SSL_MODE = 'require';
    await expect(connectSigningDatabase()).rejects.toThrow('verified database TLS');
  },
);
