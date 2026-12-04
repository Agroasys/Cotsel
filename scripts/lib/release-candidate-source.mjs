import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const verified = new WeakMap();
const cached = new Map();
const git = (args) =>
  execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: ROOT,
    maxBuffer: 8 * 1024 * 1024,
  });

/** Reads repository objects without checking out or executing historical source. */
export function readCandidateSource(sourceCommit) {
  assert.match(sourceCommit, /^[0-9a-f]{40}$/, 'Exact source commit is required');
  if (cached.has(sourceCommit)) return cached.get(sourceCommit);
  assert.equal(
    git(['cat-file', '-t', sourceCommit]).toString().trim(),
    'commit',
    'Source must be a Git commit',
  );
  const files = new Map();
  const readBytes = (name) => {
    assert.ok(
      /^[a-zA-Z0-9_./-]+$/.test(name) && !name.split('/').includes('..') && !name.startsWith('/'),
      'Unsafe source path',
    );
    if (!files.has(name)) files.set(name, git(['cat-file', 'blob', `${sourceCommit}:${name}`]));
    return files.get(name);
  };
  const read = (name) => JSON.parse(readBytes(name).toString('utf8'));
  const inventory = read('integration/release-candidate-inventory.json');
  assert.equal(inventory.schemaVersion, 'cotsel.release-candidate-inventory.v1');
  for (const [name, identity] of [
    ['artifacts', 'name'],
    ['migrations', 'component'],
  ]) {
    const entries = inventory[name];
    assert.ok(Array.isArray(entries) && entries.length > 0, `Inventory ${name} is empty`);
    assert.equal(
      new Set(entries.map((entry) => entry[identity])).size,
      entries.length,
      `Inventory ${name} contains duplicate identities`,
    );
  }
  read('integration/release-manifest.json');
  read('integration/release-authority-profile.json');
  for (const entry of inventory.migrations) {
    const migrations = read(entry.manifestPath).migrations;
    assert.ok(
      Array.isArray(migrations) && migrations.length,
      'Source migration inventory is empty',
    );
    for (const migration of migrations) {
      assert.ok(
        !migration.file.startsWith('/') && !migration.file.split('/').includes('..'),
        'Unsafe migration path',
      );
      const name = path.posix.join(path.posix.dirname(entry.manifestPath), migration.file);
      assert.equal(
        createHash('sha256').update(readBytes(name)).digest('hex'),
        migration.sha256,
        `Source migration checksum mismatch: ${name}`,
      );
    }
  }
  const context = Object.freeze({ sourceCommit, paths: Object.freeze([...files.keys()].sort()) });
  verified.set(context, files);
  cached.set(sourceCommit, context);
  return context;
}

export function candidateSourceFile(context, name) {
  const files = verified.get(context);
  assert.ok(files, 'A verified source context is required');
  assert.ok(files.has(name), `Source file ${name} was not verified`);
  return Buffer.from(files.get(name));
}
