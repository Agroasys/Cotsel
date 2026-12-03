'use strict';
const fs = require('node:fs');
const path = require('node:path');
const SERVICES = new Set([
  'auth',
  'relayer',
  'oracle',
  'indexer',
  'reconciliation',
  'treasury',
  'ricardian',
  'notifications',
]);

/** Publish only release identity fields from the local owner package and environment. */
function serviceVersion(service, environment = process.env) {
  if (!SERVICES.has(service)) throw new Error('Unknown service');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', service, 'package.json'), 'utf8'),
  );
  const prefix = service.toUpperCase();
  const commit = environment[`${prefix}_COMMIT_SHA`] || environment.COTSEL_COMMIT_SHA;
  const built = environment[`${prefix}_BUILD_TIME`] || environment.COTSEL_BUILD_TIME;
  const commitSha = typeof commit === 'string' && /^[a-f0-9]{40}$/i.test(commit) ? commit : null;
  const version =
    typeof manifest.version === 'string' && /^[a-zA-Z0-9.+-]{1,100}$/.test(manifest.version)
      ? manifest.version
      : commitSha;
  return {
    service,
    version: version
      ? {
          version,
          commitSha,
          buildTime:
            typeof built === 'string' && Number.isFinite(Date.parse(built))
              ? new Date(built).toISOString()
              : null,
        }
      : null,
  };
}
module.exports = { serviceVersion };
