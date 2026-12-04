/** SPDX-License-Identifier: Apache-2.0 */
import { connectSigningDatabase } from '../src/database';

const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});

test.each(['cotsel_gateway', 'cohort_old_oracle', 'cohort-relayer', 'a'.repeat(60) + '_relayer'])(
  'refuses an invalid or foreign-service database before opening a pool: %s',
  async (database) => {
    process.env.DB_NAME = database;
    await expect(connectSigningDatabase()).rejects.toThrow('dedicated database');
  },
);

test.each(['production', ' production '])(
  '%s refuses database TLS without certificate verification',
  async (nodeEnv) => {
    process.env.NODE_ENV = nodeEnv;
    process.env.DB_NAME = 'cotsel_relayer';
    process.env.DB_SSL_MODE = 'require';
    await expect(connectSigningDatabase()).rejects.toThrow('verified database TLS');
  },
);
