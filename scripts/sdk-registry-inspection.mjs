import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  exactSdkVersion,
  readSdkRegistryMetadata,
  RegistryReadError,
  sdkPackage,
  sdkRegistry,
} from './sdk-registry-metadata.mjs';

export function inspectSdkRegistry({ version, execute }) {
  try {
    const metadata = readSdkRegistryMetadata(version, undefined, execute);
    if (
      !metadata ||
      Array.isArray(metadata) ||
      metadata.error ||
      metadata.name !== sdkPackage ||
      metadata.version !== version
    ) {
      return { availability: 'unknown', reason: 'invalid-package-metadata' };
    }
    return { availability: 'present', reason: 'exact-version-metadata' };
  } catch (error) {
    const reason = error instanceof RegistryReadError ? error.reason : 'registry-read-failed';
    return { availability: reason === 'registry-e404' ? 'absent' : 'unknown', reason };
  }
}

export function createInspectionEvidence({ env, committedPackage, head, execute }) {
  const version = committedPackage?.version;
  const sourceCommit = /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? '') ? env.GITHUB_SHA : null;
  const evidence = {
    package: sdkPackage,
    version: typeof version === 'string' && exactSdkVersion.test(version) ? version : null,
    registry: sdkRegistry,
    scope: 'registry-availability-only',
    sourceCommit,
    availability: 'unknown',
    reason: 'source-validation-failed',
  };
  if (
    env.GITHUB_REF !== 'refs/heads/main' ||
    !sourceCommit ||
    head !== sourceCommit ||
    committedPackage?.name !== sdkPackage ||
    evidence.version === null ||
    env.SDK_VERSION !== version
  ) {
    return evidence;
  }
  if (!env.NODE_AUTH_TOKEN?.trim()) {
    return { ...evidence, reason: 'registry-auth-required' };
  }
  return { ...evidence, ...inspectSdkRegistry({ version, execute }) };
}

function run() {
  let committedPackage;
  let head;
  try {
    committedPackage = JSON.parse(
      execFileSync('git', ['show', 'HEAD:sdk/package.json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    head = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    // Source failures still retain a safe UNKNOWN result without raw process output.
  }
  const evidence = createInspectionEvidence({ env: process.env, committedPackage, head });
  fs.writeFileSync('sdk/registry-availability.json', `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`SDK registry availability: ${evidence.availability} (${evidence.reason}).`);
  if (evidence.availability === 'unknown') {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run();
}
