import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const version = '2.0.0';
const sha = 'a'.repeat(40);
const token = 'synthetic-secret-must-never-appear';
const registry = 'https://npm.pkg.github.com';
const pkg = '@agroasys/sdk';
const load = () => import('../sdk-registry-inspection.mjs');
const npmError = (code, summary, detail = `'${pkg}@${version}' is not in this registry.`) =>
  Object.assign(new Error(token), {
    status: 1,
    stdout: JSON.stringify({ error: { code, summary, detail, token } }),
    stderr: `Authorization: Bearer ${token}`,
  });
const inspect = async (execute) => {
  const { inspectSdkRegistry } = await load();
  return inspectSdkRegistry({ version, execute });
};

test('queries only the exact SDK version at the GitHub npm authority without installing', async () => {
  const result = await inspect((command, args, options) => {
    assert.equal(command, 'npm');
    assert.deepEqual(args, [
      'view',
      `${pkg}@${version}`,
      '--json',
      '--registry',
      registry,
      `--@agroasys:registry=${registry}`,
      '--fetch-retries=0',
      '--fetch-timeout=10000',
      '--prefer-online',
      '--logs-max=0',
    ]);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.timeout, 15000);
    return JSON.stringify({ name: pkg, version, token, dist: { tarball: token } });
  });
  assert.deepEqual(result, { availability: 'present', reason: 'exact-version-metadata' });
  assert.ok(!JSON.stringify(result).includes(token));
});

for (const [label, summary] of [
  ['version 404 after successful package metadata lookup', `No match found for version ${version}`],
]) {
  test(`recognizes structured ${label} only for the exact pinned registry query`, async () => {
    const result = await inspect(() => {
      throw npmError('E404', summary);
    });
    assert.deepEqual(result, { availability: 'absent', reason: 'registry-e404' });
  });
}

for (const [label, error] of [
  ['401', npmError('E401', `401 Unauthorized - GET ${registry}/@agroasys%2fsdk`)],
  ['403', npmError('E403', `403 Forbidden - GET ${registry}/@agroasys%2fsdk`)],
  ['network failure', Object.assign(new Error(token), { code: 'ENOTFOUND' })],
  ['timeout', Object.assign(new Error(token), { code: 'ETIMEDOUT' })],
  ['unstructured 404', Object.assign(new Error(`E404 ${token}`), { stderr: 'E404' })],
  [
    'authorization-masked package 404',
    npmError('E404', `Not Found - GET ${registry}/@agroasys%2fsdk - not found`),
  ],
  [
    'package 404 with status prefix',
    npmError('E404', `404 Not Found - GET ${registry}/@agroasys%2fsdk - not found`),
  ],
  [
    'wrong authority',
    npmError('E404', '404 Not Found - GET https://registry.npmjs.org/@agroasys%2fsdk'),
  ],
  [
    'wrong package',
    npmError(
      'E404',
      '404 Not Found - GET https://npm.pkg.github.com/@other%2fsdk',
      "'@other/sdk@2.0.0' is not in this registry.",
    ),
  ],
  [
    'wrong version',
    npmError(
      'E404',
      'No match found for version 9.0.0',
      "'@agroasys/sdk@9.0.0' is not in this registry.",
    ),
  ],
  ['malformed error', Object.assign(new Error(token), { stdout: '{"error":' })],
  [
    'timeout with partial E404',
    Object.assign(npmError('E404', `No match found for version ${version}`), { code: 'ETIMEDOUT' }),
  ],
  [
    'killed npm with partial E404',
    Object.assign(npmError('E404', `No match found for version ${version}`), { signal: 'SIGTERM' }),
  ],
]) {
  test(`${label} remains unknown and never leaks raw npm output`, async () => {
    const result = await inspect(() => {
      throw error;
    });
    assert.equal(result.availability, 'unknown');
    assert.ok(!JSON.stringify(result).includes(token));
  });
}

for (const [label, metadata] of [
  ['invalid JSON', '{'],
  ['null', 'null'],
  ['array', '[]'],
  ['missing identity', '{}'],
  ['wrong name', JSON.stringify({ name: '@other/sdk', version })],
  ['wrong version', JSON.stringify({ name: pkg, version: '9.0.0' })],
  ['error in success response', JSON.stringify({ error: { code: 'E404' } })],
  ['ambiguous error metadata', JSON.stringify({ name: pkg, version, error: { code: 'E403' } })],
]) {
  test(`${label} metadata fails closed`, async () => {
    assert.equal((await inspect(() => metadata)).availability, 'unknown');
  });
}

test('rejects tags, ranges and command injection before any registry request', async () => {
  const { inspectSdkRegistry } = await load();
  for (const invalid of [
    'next',
    '^2.0.0',
    '2.0.0 || 3.0.0',
    '--registry=evil',
    `2.0.0\n${token}`,
  ]) {
    assert.equal(
      inspectSdkRegistry({ version: invalid, execute: () => assert.fail('must not query') })
        .availability,
      'unknown',
    );
  }
});

test('requires exact main checkout, committed SDK identity/version, and authentication before querying', async () => {
  const { createInspectionEvidence } = await load();
  const base = {
    env: {
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: sha,
      SDK_VERSION: version,
      NODE_AUTH_TOKEN: token,
    },
    committedPackage: { name: pkg, version },
    head: sha,
    execute: () => JSON.stringify({ name: pkg, version }),
  };
  assert.equal(createInspectionEvidence(base).availability, 'present');
  for (const change of [
    { env: { ...base.env, GITHUB_REF: 'refs/heads/topic' } },
    { env: { ...base.env, GITHUB_SHA: token } },
    { head: 'b'.repeat(40) },
    { committedPackage: { name: '@other/sdk', version } },
    { env: { ...base.env, SDK_VERSION: '9.0.0' } },
    { env: { ...base.env, NODE_AUTH_TOKEN: '' } },
  ]) {
    const result = createInspectionEvidence({
      ...base,
      ...change,
      execute: () => assert.fail('must not query'),
    });
    assert.equal(result.availability, 'unknown');
    assert.ok(!JSON.stringify(result).includes(token));
  }
});

test('evidence contains only safe allowlisted availability fields and no provenance assertions', async () => {
  const { createInspectionEvidence } = await load();
  const result = createInspectionEvidence({
    env: {
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: sha,
      SDK_VERSION: version,
      NODE_AUTH_TOKEN: token,
    },
    committedPackage: { name: pkg, version },
    head: sha,
    execute: () => {
      throw npmError('E403', token);
    },
  });
  assert.deepEqual(
    Object.keys(result).sort(),
    ['availability', 'package', 'reason', 'registry', 'scope', 'sourceCommit', 'version'].sort(),
  );
  assert.equal(result.scope, 'registry-availability-only');
  assert.equal(result.registry, registry);
  assert.ok(!JSON.stringify(result).includes(token));
});

test('shared publisher query still requests dist.integrity from the pinned registry', async () => {
  const { readSdkRegistryMetadata } = await import('../sdk-registry-metadata.mjs');
  const integrity = `sha512-${'A'.repeat(86)}==`;
  assert.equal(
    readSdkRegistryMetadata(version, 'dist.integrity', (_command, args) => {
      assert.deepEqual(args.slice(0, 3), ['view', `${pkg}@${version}`, 'dist.integrity']);
      assert.ok(args.includes(`--@agroasys:registry=${registry}`));
      return JSON.stringify(integrity);
    }),
    integrity,
  );
});

test('CLI retains safe JSON and exits unsuccessfully for unknown registry availability', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-registry-test-'));
  try {
    fs.mkdirSync(path.join(dir, 'sdk'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'sdk/package.json'), JSON.stringify({ name: pkg, version }));
    fs.writeFileSync(
      path.join(dir, 'bin/git'),
      `#!${process.execPath}\nconsole.log(process.argv[2] === 'show' ? '${JSON.stringify({ name: pkg, version })}' : '${sha}');\n`,
      {
        mode: 0o700,
      },
    );
    fs.writeFileSync(
      path.join(dir, 'bin/npm'),
      `#!${process.execPath}\nprocess.stdout.write(process.env.FAKE_NPM_RESPONSE); process.stderr.write(process.env.NODE_AUTH_TOKEN); process.exit(Number(process.env.FAKE_NPM_STATUS));\n`,
      { mode: 0o700 },
    );
    for (const [availability, status, response] of [
      ['present', 0, { name: pkg, version, token }],
      [
        'absent',
        1,
        {
          error: {
            code: 'E404',
            summary: `No match found for version ${version}`,
            detail: `'${pkg}@${version}' is not in this registry.`,
            token,
          },
        },
      ],
      [
        'unknown',
        1,
        {
          error: {
            code: 'E404',
            summary: `Not Found - GET ${registry}/@agroasys%2fsdk - not found`,
            detail: `'${pkg}@${version}' is not in this registry.`,
            token,
          },
        },
      ],
      ['unknown', 1, { error: { code: 'E403', summary: token, token } }],
      ['unknown', 0, { name: '@other/sdk', version, token }],
    ]) {
      const run = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('../sdk-registry-inspection.mjs', import.meta.url))],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_SHA: sha,
            SDK_VERSION: version,
            NODE_AUTH_TOKEN: token,
            FAKE_NPM_RESPONSE: JSON.stringify(response),
            FAKE_NPM_STATUS: String(status),
          },
        },
      );
      assert.equal(run.status, availability === 'unknown' ? 1 : 0);
      const artifact = fs.readFileSync(path.join(dir, 'sdk/registry-availability.json'), 'utf8');
      assert.equal(JSON.parse(artifact).availability, availability);
      assert.ok(!`${run.stdout}${run.stderr}${artifact}`.includes(token));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspect workflow is read-only, source-bound, retained on failure, and isolated from publication', () => {
  const workflow = fs.readFileSync(
    new URL('../../.github/workflows/sdk-publish.yml', import.meta.url),
    'utf8',
  );
  const inspectJob = workflow.split('\n  inspect:')[1]?.split('\n  publish:')[0];
  assert.ok(inspectJob, 'a separate inspect job is required');
  assert.match(
    workflow,
    /action:\n[\s\S]*?default: publish\n[\s\S]*?options:\n\s+- publish\n\s+- inspect/u,
  );
  assert.match(inspectJob, /if: \$\{\{ inputs.action == 'inspect' \}\}/u);
  assert.match(inspectJob, /permissions:\n {6}contents: read\n {6}packages: read/u);
  assert.doesNotMatch(
    inspectJob,
    /environment:|write|id-token|secrets\.|aws|npm publish|pnpm install|sdk-source-gate/iu,
  );
  assert.match(inspectJob, /ref: \$\{\{ github.sha \}\}/u);
  assert.match(inspectJob, /node-version: 22\.23\.2/u);
  assert.match(inspectJob, /NODE_AUTH_TOKEN: \$\{\{ github.token \}\}/u);
  assert.match(inspectJob, /node scripts\/sdk-registry-inspection.mjs/u);
  assert.match(inspectJob, /if: always\(\)/u);
  assert.match(inspectJob, /path: sdk\/registry-availability.json/u);
  assert.match(
    workflow.split('\n  publish:')[1],
    /if: \$\{\{ inputs.action == 'publish' \|\| inputs.action == '' \}\}/u,
  );
});
