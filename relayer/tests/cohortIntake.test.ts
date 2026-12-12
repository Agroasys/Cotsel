/** SPDX-License-Identifier: Apache-2.0 */
import { validateSigningRequest } from '../src/signingPolicy';
import { config, buildSigningRequest } from './helpers';
import type { RelayerConfig } from '../src/config';

const paused = { ...config, newTradeIntakePaused: true } as RelayerConfig;
test('relayer intake stop refuses create-trade requests before obtaining a signature', () => {
  expect(() =>
    validateSigningRequest({ ...buildSigningRequest(), operation: 'create_trade' }, paused),
  ).toThrow('New trade intake is paused');
});
test('relayer intake stop retains approved existing-trade operations', () => {
  expect(validateSigningRequest(buildSigningRequest(), paused).operation).toBe(
    'finalize_after_dispute_window',
  );
});
