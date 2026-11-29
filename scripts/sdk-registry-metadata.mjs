import { execFileSync } from 'node:child_process';

export const sdkPackage = '@agroasys/sdk';
export const sdkRegistry = 'https://npm.pkg.github.com';
export const exactSdkVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;

export class RegistryReadError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function isExactVersion404(error, version) {
  if (error?.code !== 'E404' || typeof error.detail !== 'string') {
    return false;
  }
  if (!error.detail.includes(`'${sdkPackage}@${version}' is not in this registry.`)) {
    return false;
  }
  // npm synthesizes this only after successfully reading the package metadata.
  // A registry HTTP 404 may hide denied access to a private package; it proves no absence.
  return error.summary === `No match found for version ${version}`;
}

// Keep registry authority, package, timeouts, and captured output identical for both callers.
export function readSdkRegistryMetadata(version, field, execute = execFileSync) {
  if (typeof version !== 'string' || !exactSdkVersion.test(version)) {
    throw new RegistryReadError('invalid-version');
  }
  if (field !== undefined && field !== 'dist.integrity') {
    throw new RegistryReadError('invalid-field');
  }
  let stdout;
  try {
    stdout = execute(
      'npm',
      [
        'view',
        `${sdkPackage}@${version}`,
        ...(field ? [field] : []),
        '--json',
        '--registry',
        sdkRegistry,
        `--@agroasys:registry=${sdkRegistry}`,
        '--fetch-retries=0',
        '--fetch-timeout=10000',
        '--prefer-online',
        '--logs-max=0',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 },
    );
  } catch (error) {
    // Never forward npm stderr, debug logs, raw metadata, or the child-process error message.
    if (error.status !== 1 || error.signal || error.code) {
      throw new RegistryReadError('registry-read-failed');
    }
    let response;
    try {
      response = JSON.parse(error.stdout)?.error;
    } catch {
      throw new RegistryReadError('registry-read-failed');
    }
    if (isExactVersion404(response, version)) {
      throw new RegistryReadError('registry-e404');
    }
    throw new RegistryReadError(
      ['E401', 'E403'].includes(response?.code) ? 'registry-auth-failed' : 'registry-read-failed',
    );
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new RegistryReadError('invalid-registry-json');
  }
}
