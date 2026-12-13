/** SPDX-License-Identifier: Apache-2.0 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { treasurySweepBatchReference } from '../src/modules/treasurySweep';

type ReferenceCase = { batchId: number; batchKey: string; reference: string };

// Cotsel.dash tests a copy of this file, so the SDK and Dash compute the same reference.
const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../docs/api/fixtures/treasury-sweep-reference.v1.json'), 'utf8'),
) as { version: number; cases: ReferenceCase[] };

describe('treasurySweepBatchReference', () => {
  test.each(fixture.cases)('matches the shared vector for batch $batchId', (vector) => {
    expect(treasurySweepBatchReference(vector.batchId, vector.batchKey)).toBe(vector.reference);
  });

  test.each([
    [0, 'key'],
    [1.5, 'key'],
    [Number.MAX_SAFE_INTEGER + 1, 'key'],
    [1, '   '],
  ])('rejects batch id %p with key %p', (batchId, batchKey) => {
    expect(() => treasurySweepBatchReference(batchId, batchKey)).toThrow(
      'Treasury sweep batch identity is invalid',
    );
  });
});
