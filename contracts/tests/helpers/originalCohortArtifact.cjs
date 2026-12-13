/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

module.exports = function originalCohortArtifact(root) {
  const file = process.env.COHORT_ORIGINAL_CONTRACT_ARTIFACT;
  const sourceCommit = process.env.COHORT_ORIGINAL_CONTRACT_SOURCE_SHA;
  if (!file && !sourceCommit) return null;
  assert.ok(
    file && sourceCommit,
    'Original cohort requires both artifact and exact source identity',
  );
  assert.match(sourceCommit, /^[a-f0-9]{40}$/);
  const bytes = fs.readFileSync(file);
  const artifact = JSON.parse(bytes);
  assert.equal(artifact.contractName, 'AgroasysEscrow');
  assert.equal(artifact.sourceName, 'src/AgroasysEscrow.sol');
  const debug = JSON.parse(fs.readFileSync(file.replace(/\.json$/, '.dbg.json')));
  const build = JSON.parse(fs.readFileSync(path.resolve(path.dirname(file), debug.buildInfo)));
  const source = execFileSync('git', ['show', `${sourceCommit}:contracts/src/AgroasysEscrow.sol`], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(
    build.input.sources[artifact.sourceName].content,
    source,
    'Original contract source differs from pinned Git history',
  );
  const compiled = build.output.contracts[artifact.sourceName][artifact.contractName];
  assert.equal(
    artifact.bytecode,
    `0x${compiled.evm.bytecode.object}`,
    'Original artifact differs from its compiler output',
  );
  assert.deepEqual(artifact.abi, compiled.abi);
  assert.equal(
    artifact.abi.find((item) => item.type === 'constructor').inputs.length,
    6,
    'Require the original six-argument contract',
  );
  assert.ok(
    !artifact.abi.some((item) => item.name === 'recoveryRegistry'),
    'Original cohort cannot use the new recovery interface',
  );
  return {
    artifact,
    sourceCommit,
    artifactSha256: createHash('sha256').update(bytes).digest('hex'),
    compilerVersion: build.solcLongVersion,
  };
};
