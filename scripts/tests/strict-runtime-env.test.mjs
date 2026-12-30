import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  loadStrictRuntimeEnv,
  parseStrictEnv,
  assertRedactedRuntimeConfiguration,
} from '../lib/strict-runtime-env.mjs';

test('parses literal quoted values without executing shell syntax', () => {
  const values = parseStrictEnv("NETWORK='Base Sepolia'\nLITERAL='$HOME'\n", 'fixture');
  assert.equal(values.get('NETWORK'), 'Base Sepolia');
  assert.equal(values.get('LITERAL'), '$HOME');
});

test('rejects duplicate, executable, and ambiguous values', () => {
  assert.throws(() => parseStrictEnv('A=one\nA=two\n', 'fixture'), /duplicate environment key A/);
  assert.throws(() => parseStrictEnv('export A=one\n', 'fixture'), /export syntax is not allowed/);
  assert.throws(() => parseStrictEnv('A=$(touch owned)\n', 'fixture'), /whitespace must be quoted/);
  assert.throws(() => parseStrictEnv('A=${OTHER}\n', 'fixture'), /expansion syntax is not allowed/);
  assert.throws(() => parseStrictEnv('A=two words\n', 'fixture'), /whitespace must be quoted/);
});

test('rejects unknown keys and inherited configuration overrides', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cotsel-strict-env-'));
  const schemaFile = path.join(directory, 'schema.env');
  const envFile = path.join(directory, 'runtime.env');
  writeFileSync(schemaFile, 'KNOWN=\n');
  writeFileSync(envFile, 'UNKNOWN=value\n');
  assert.throws(
    () => loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} }),
    /unknown environment key UNKNOWN/,
  );

  writeFileSync(schemaFile, 'KNOWN=\nREQUIRED_EVEN_WHEN_EMPTY=\n');
  writeFileSync(envFile, 'KNOWN=file-value\n');
  assert.throws(
    () =>
      loadStrictRuntimeEnv({
        envFile,
        schemaFile,
        inheritedEnv: { REQUIRED_EVEN_WHEN_EMPTY: 'ambient-value' },
      }),
    /missing environment key REQUIRED_EVEN_WHEN_EMPTY/,
  );

  writeFileSync(schemaFile, 'KNOWN=\n');
  writeFileSync(envFile, 'KNOWN=file-value\n');
  assert.throws(
    () => loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: { KNOWN: 'ambient-value' } }),
    /inherited override for KNOWN is prohibited/,
  );

  assert.doesNotThrow(() =>
    loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: { KNOWN: 'file-value' } }),
  );
});

test('produces a deterministic digest from redacted configuration', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cotsel-config-digest-'));
  const schemaFile = path.join(directory, 'schema.env');
  const envFile = path.join(directory, 'runtime.env');
  writeFileSync(schemaFile, 'MODE=\nAPI_SECRET=\n');
  writeFileSync(envFile, 'MODE=staging\nAPI_SECRET=first-secret\n');
  const first = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });

  writeFileSync(envFile, 'API_SECRET=rotated-secret\nMODE=staging\n');
  const reorderedAndRotated = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });
  assert.equal(first.redactedConfigSha256, reorderedAndRotated.redactedConfigSha256);

  writeFileSync(envFile, 'MODE=production\nAPI_SECRET=rotated-secret\n');
  const changedPublicConfig = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });
  assert.notEqual(first.redactedConfigSha256, changedPublicConfig.redactedConfigSha256);
});

test('exactly two additive retirement dependencies may be absent from old profiles', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cotsel-optional-retirement-'));
  const schemaFile = path.join(directory, 'schema.env');
  const envFile = path.join(directory, 'runtime.env');
  const url = 'GATEWAY_USER_ACTION_RETIREMENT_EVIDENCE_URL';
  const owner = 'GATEWAY_USER_ACTION_RETIREMENT_OWNING_SERVICE_ID';
  writeFileSync(schemaFile, `REQUIRED=\n${url}=\n${owner}=\n`);
  writeFileSync(envFile, 'REQUIRED=retained\n');
  const legacy = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });
  assert.equal(legacy.values.get(url), '');
  assert.equal(legacy.values.get(owner), '');
  writeFileSync(envFile, `REQUIRED=retained\n${url}=\n${owner}=\n`);
  assert.equal(
    loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} }).redactedConfigSha256,
    legacy.redactedConfigSha256,
  );
  writeFileSync(
    envFile,
    `REQUIRED=retained\n${url}=https://backend.example.test/api/v1/settlement-handoffs/cotsel/lifecycle-action-retirement-evidence\n`,
  );
  const partial = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });
  assert.equal(partial.values.get(owner), '');
  assert.throws(
    () => loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: { [owner]: 'ambient-owner' } }),
    /inherited override/,
  );
  writeFileSync(envFile, `${url}=\n${owner}=\n`);
  assert.throws(
    () => loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} }),
    /missing environment key REQUIRED/,
  );
  writeFileSync(schemaFile, `REQUIRED=\n${url}=https://invented-default.example.test\n${owner}=\n`);
  writeFileSync(envFile, 'REQUIRED=retained\n');
  assert.throws(
    () => loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} }),
    /missing environment key GATEWAY_USER_ACTION_RETIREMENT_EVIDENCE_URL/,
  );
});

test('safe runtime evidence masks nested key collections and preserves public financial policy', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cotsel-safe-export-'));
  const schemaFile = path.join(directory, 'schema.env');
  const envFile = path.join(directory, 'runtime.env');
  const values = {
    MODE: 'staging',
    ADMIN_API_KEYS_JSON: '[{"secret":"fixture-hmac"}]',
    PILOT_DISPUTE_APPROVER_PRIVATE_KEYS_JSON: '["fixture-private-key"]',
    RECONCILIATION_FINDING_SIGNING_KEY_PEM: 'fixture-private-pem',
    RELAYER_TLS_KEY_PEM: 'fixture-tls-key',
    PILOT_NATIVE_TOKEN_USD_PRICE_USD: '2000',
  };
  writeFileSync(
    schemaFile,
    Object.keys(values)
      .map((key) => `${key}=`)
      .join('\n') + '\n',
  );
  const write = () =>
    writeFileSync(
      envFile,
      Object.entries(values)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n') + '\n',
    );
  write();
  const result = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });
  assert.doesNotMatch(result.redactedConfig, /fixture-/);
  assert.match(result.redactedConfig, /PILOT_NATIVE_TOKEN_USD_PRICE_USD=2000/);
  assert.equal(
    createHash('sha256').update(result.redactedConfig).digest('hex'),
    result.redactedConfigSha256,
  );
  const exported = execFileSync(
    process.execPath,
    [
      'scripts/lib/strict-runtime-env.mjs',
      '--env-file',
      envFile,
      '--schema',
      schemaFile,
      '--redacted-config',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(exported, result.redactedConfig);
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        'scripts/lib/strict-runtime-env.mjs',
        '--env-file',
        envFile,
        '--schema',
        schemaFile,
        '--redacted-config',
        '--emit-hex',
      ],
      { stdio: 'pipe' },
    ),
  );
  values.PILOT_NATIVE_TOKEN_USD_PRICE_USD = '2500';
  write();
  assert.notEqual(
    loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} }).redactedConfigSha256,
    result.redactedConfigSha256,
  );
});

test('an environment from before order escrow V2 still loads, with every setting of it empty', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const schemaFile = path.join(root, '.env.runtime.example');
  const envFile = path.join(root, 'scripts/tests/fixtures/runtime.env');
  const orderKeys = [...parseStrictEnv(readFileSync(schemaFile, 'utf8'), schemaFile).keys()].filter(
    (key) => key.includes('_ORDER_ESCROW_V2_'),
  );
  assert.ok(orderKeys.length > 20);
  assert.doesNotMatch(readFileSync(envFile, 'utf8'), /_ORDER_ESCROW_V2_/);
  const { values } = loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} });
  for (const key of orderKeys) assert.equal(values.get(key), '', key);
});

test('historical configuration evidence never permits secret-bearing digest preimages', () => {
  assert.throws(
    () => assertRedactedRuntimeConfiguration('ADMIN_API_KEYS_JSON=["fixture-secret"]\n'),
    /not redacted/,
  );
  assert.throws(
    () => assertRedactedRuntimeConfiguration('PILOT_APPROVER_PRIVATE_KEYS_JSON=["fixture-key"]\n'),
    /not redacted/,
  );
  assert.doesNotThrow(() =>
    assertRedactedRuntimeConfiguration('ADMIN_API_KEYS_JSON=<redacted:present>\nMODE=staging\n'),
  );
});
