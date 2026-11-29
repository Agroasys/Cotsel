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

function isExactRegistry404(error, version) {
  if (error?.code !== 'E404' || typeof error.detail !== 'string') {
    return false;
  }
  if (!error.detail.includes(`'${sdkPackage}@${version}' is not in this registry.`)) {
    return false;
  }
  // npm synthesizes this E404 when the package exists but the exact version does not.
  if (error.summary === `No match found for version ${version}`) {
    return true;
  }
  // npm's JSON formatter removes the leading HTTP status from this summary.
  const match = /^(?:404 )?Not Found - GET (\S+) - /u.exec(error.summary ?? '');
  if (!match) {
    return false;
  }
  try {
    const url = new URL(match[1]);
    return (
      url.origin === sdkRegistry &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      decodeURIComponent(url.pathname) === `/${sdkPackage}`
    );
  } catch {
    return false;
  }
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
    if (isExactRegistry404(response, version)) {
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
