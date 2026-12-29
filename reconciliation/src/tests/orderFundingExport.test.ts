import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { FundingExportError, verifyFundingExport } from '../core/orderFundingExport';
import {
  exportKeys,
  fundingRecord,
  fundingScope,
  orderKeyOf,
  signedExport,
} from './helpers/fundingExport';

const now = new Date('2026-12-29T12:00:00.000Z');
const before = (seconds: number) => new Date(now.getTime() - seconds * 1000);
const cutoff = before(60);
const check = (body: string) => verifyFundingExport(body, exportKeys, fundingScope, now);
const one = fundingRecord(orderKeyOf('4'));

test('a genuine, complete and recent export is accepted', () => {
  const found = check(signedExport({ cutoff, records: [one, fundingRecord(orderKeyOf('5'))] }));
  assert.equal(found.evidence.recordCount, 2);
  assert.equal(found.evidence.cutoff, cutoff.toISOString());
  assert.equal(found.evidence.keyId, 'application-key');
  assert.deepEqual(Object.keys(found.bindings), [orderKeyOf('4'), orderKeyOf('5')]);
  assert.equal(check(signedExport({ cutoff, records: [] })).evidence.recordCount, 0);
  // The clocks of the database and of the worker may differ a little.
  const manifest = { createdAt: before(61).toISOString() };
  assert.ok(check(signedExport({ cutoff, manifest })));
});

const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
const swapped = JSON.stringify([{ ...one, platformFees: '1' }]);
const genuine = JSON.parse(signedExport({ cutoff })) as { manifest: string };
const refused: Array<[string, FundingExportError['code'], string]> = [
  ['a file that is no JSON', 'EXPORT_UNREADABLE', '{'],
  ['a plain list of fundings without a signature', 'EXPORT_UNREADABLE', JSON.stringify([one])],
  ['another key', 'EXPORT_NOT_AUTHENTIC', signedExport({ cutoff, key: stranger })],
  [
    'a manifest that was changed after signing',
    'EXPORT_NOT_AUTHENTIC',
    signedExport({
      cutoff,
      after: { manifest: genuine.manifest.replace('"recordCount":1', '"recordCount":2') },
    }),
  ],
  [
    'records that were changed after signing',
    'EXPORT_ALTERED',
    signedExport({ cutoff, after: { records: swapped } }),
  ],
  [
    'another service',
    'EXPORT_UNREADABLE',
    signedExport({ cutoff, manifest: { service: 'other' } }),
  ],
  [
    'another format version',
    'EXPORT_UNREADABLE',
    signedExport({ cutoff, manifest: { schemaVersion: 'agroasys.order-v2-funding-export.v2' } }),
  ],
  [
    'the name of a key that did not sign it',
    'EXPORT_UNREADABLE',
    signedExport({ cutoff, manifest: { keyId: 'other' } }),
  ],
  ...Object.entries({
    chainId: '1',
    escrowAddress: `0x${'9'.repeat(40)}`,
    protocolVersion: 'v1',
  }).map(([name, value]): [string, FundingExportError['code'], string] => [
    `another ${name}`,
    'EXPORT_OTHER_DEPLOYMENT',
    signedExport({ cutoff, manifest: { [name]: value } }),
  ]),
  ['an old export', 'EXPORT_STALE', signedExport({ cutoff: before(601) })],
  ['an export from the future', 'EXPORT_STALE', signedExport({ cutoff: before(-61) })],
  [
    'an export that was made before its own cutoff',
    'EXPORT_STALE',
    signedExport({ cutoff, manifest: { createdAt: before(121).toISOString() } }),
  ],
  [
    'fewer orders than it states',
    'EXPORT_INCOMPLETE',
    signedExport({ cutoff, manifest: { recordCount: 2 } }),
  ],
  [
    'one order twice with different amounts',
    'EXPORT_DUPLICATE_ORDER',
    signedExport({ cutoff, records: [one, { ...one, platformFees: '1' }] }),
  ],
  [
    'an order key in another spelling, which could hide a duplicate',
    'EXPORT_UNREADABLE',
    signedExport({ cutoff, records: [one, fundingRecord(`0x${'A'.repeat(64)}`)] }),
  ],
  [
    'an order without one of its amounts',
    'EXPORT_UNREADABLE',
    signedExport({ cutoff, records: [fundingRecord(orderKeyOf('4'), { totalAmount: undefined })] }),
  ],
];
for (const [name, code, body] of refused)
  test(`refused: ${name}`, () => {
    assert.throws(
      () => check(body),
      (error) => error instanceof FundingExportError && error.code === code,
    );
  });
