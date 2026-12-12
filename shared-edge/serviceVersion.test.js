'use strict';
const { serviceVersion } = require('./serviceVersion');
const fs = require('node:fs');
const path = require('node:path');

test('uses the local owner package without manufacturing release identity', () => {
  const actual = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'oracle', 'package.json'), 'utf8'),
  );
  expect(serviceVersion('oracle', {})).toEqual({
    service: 'oracle',
    version: { version: actual.version, commitSha: null, buildTime: null },
  });
});
test('restricts release metadata to explicit validated fields', () => {
  const result = serviceVersion('oracle', {
    ORACLE_COMMIT_SHA: 'a'.repeat(40),
    ORACLE_BUILD_TIME: '2026-12-02T10:00:00Z',
    DATABASE_URL: 'secret',
  });
  expect(result.version).toMatchObject({
    commitSha: 'a'.repeat(40),
    buildTime: '2026-12-02T10:00:00.000Z',
  });
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(
    serviceVersion('oracle', { ORACLE_COMMIT_SHA: 'secret', ORACLE_BUILD_TIME: 'invalid' }).version,
  ).toMatchObject({ commitSha: null, buildTime: null });
  expect(() => serviceVersion('../oracle')).toThrow('Unknown service');
});

test('uses the source revision for an unversioned owner package', () => {
  expect(serviceVersion('indexer', { COTSEL_COMMIT_SHA: 'b'.repeat(40) })).toEqual({
    service: 'indexer',
    version: { version: 'b'.repeat(40), commitSha: 'b'.repeat(40), buildTime: null },
  });
});
