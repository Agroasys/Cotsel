/** SPDX-License-Identifier: Apache-2.0 */
import { signingRequestMetadata } from '../src/signingRequestMetadata';
import { buildSigningRequest } from './helpers';

test('binds canonical nested request content without retaining authorization or key material', () => {
  const request = buildSigningRequest();
  const expected = signingRequestMetadata(request, 'gateway', 'kms-key-id');
  const reordered = {
    ...request,
    transaction: Object.fromEntries(Object.entries(request.transaction).reverse()),
  };
  expect(signingRequestMetadata(reordered as typeof request, 'gateway', 'kms-key-id')).toEqual(
    expected,
  );
  expect(expected.requestHash).toMatch(/^[0-9a-f]{64}$/);
  expect(expected.signerKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(expected)).not.toContain(request.transaction.data);
  expect(JSON.stringify(expected)).not.toContain('kms-key-id');
  const changed = {
    ...request,
    policyContext: { ...request.policyContext, resourceId: 'other-handoff' },
  };
  expect(signingRequestMetadata(changed, 'gateway', 'kms-key-id').requestHash).not.toBe(
    expected.requestHash,
  );
});
