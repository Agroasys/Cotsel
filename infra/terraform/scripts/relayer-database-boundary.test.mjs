import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (name) =>
  readFileSync(new URL(`../staging-platform/${name}`, import.meta.url), 'utf8');
const previousServices = [
  'auth',
  'gateway',
  'indexer',
  'oracle',
  'reconciliation',
  'ricardian',
  'treasury',
];
const entitlement = read('database-entitlement-verification.tf');
const verify = entitlement.match(
  / {4}verify_relayer\(\) \{[\s\S]*?(?=\n {4}verify_relayer\n)/,
)?.[0];
assert.ok(verify, 'the relayer entitlement verifier must exist');

function runVerification(overrides = {}) {
  const shell = `set -eu
verify_restricted_role() { [ "$1" = cotsel_relayer ]; }
verify_connection_denied() {
  printf '%s:%s\\n' "$PGUSER" "$1"
  [ "$PGUSER:$1" != "\${UNEXPECTED_CONNECTION:-}" ]
}
psql() {
  [ "$PGUSER" = cotsel_relayer_runtime ] || exit 90
  sql=$(cat)
  case "$sql" in
    *"CREATE TABLE"*) return 1 ;;
    *"FROM (VALUES"*) printf '%s\\n' "\${PERMISSIONS:-2}" ;;
    *"public.cotsel_schema_migrations"*) printf '%s\\n' "\${LEDGER_READONLY:-t}" ;;
    *"BEGIN READ ONLY"*) printf '%s' "$sql" | grep -q "SET LOCAL app.service_name = 'relayer'" ;;
    *) exit 91 ;;
  esac
}
${verify.replace(/^ {4}/gm, '').replaceAll('$${', '${')}
verify_relayer
`;
  return spawnSync('sh', ['-ec', shell], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RELAYER_MIGRATION_USERNAME: 'cotsel_relayer_migrator',
      RELAYER_MIGRATION_PASSWORD: 'fixture-private',
      RELAYER_RUNTIME_USERNAME: 'cotsel_relayer_runtime',
      RELAYER_RUNTIME_PASSWORD: 'fixture-private',
      ...overrides,
    },
  });
}

test('relayer entitlement checks every existing database for both identities', () => {
  const result = runVerification();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.stdout.trim().split('\n'),
    ['migrator', 'runtime'].flatMap((role) =>
      previousServices.map((service) => `cotsel_relayer_${role}:cotsel_${service}`),
    ),
  );
  for (const role of ['migrator', 'runtime']) {
    for (const service of previousServices) {
      assert.notEqual(
        runVerification({ UNEXPECTED_CONNECTION: `cotsel_relayer_${role}:cotsel_${service}` })
          .status,
        0,
      );
    }
  }
  assert.notEqual(runVerification({ PERMISSIONS: '1' }).status, 0);
  assert.notEqual(runVerification({ LEDGER_READONLY: 'f' }).status, 0);
});

test('bootstrap confines ownership and grants while stopping on existing foreign CONNECT access', () => {
  const source = read('database-bootstrap.tf');
  assert.match(source, /CREATE DATABASE cotsel_relayer WITH ALLOW_CONNECTIONS FALSE/);
  assert.match(source, /pg_get_userbyid\(datdba\) = current_user AS relayer_owner_valid/);
  assert.doesNotMatch(source, /ALTER DATABASE cotsel_relayer OWNER TO/);
  assert.match(source, /REVOKE ALL ON DATABASE cotsel_relayer FROM PUBLIC/);
  assert.match(
    source,
    /REVOKE ALL ON SCHEMA public FROM PUBLIC, cotsel_relayer_migrator, cotsel_relayer_runtime/,
  );
  assert.match(source, /GRANT USAGE, CREATE ON SCHEMA public TO cotsel_relayer_migrator/);
  assert.match(
    source,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cotsel_relayer_runtime/,
  );
  assert.doesNotMatch(
    source,
    /GRANT (?:SELECT, )?(?:INSERT|UPDATE|DELETE).*TO cotsel_relayer_runtime/,
  );
  assert.match(source, /has_database_privilege\('cotsel_relayer_migrator', oid, 'CONNECT'\)/);
  assert.match(source, /has_database_privilege\('cotsel_relayer_runtime', oid, 'CONNECT'\)/);
  assert.match(source, /obtain reviewed CONNECT ACL corrections/);
  for (const service of previousServices) assert.ok(source.includes(`'cotsel_${service}'`));
});

test('relayer startup and migrations receive only their own credentials and preserve disabled activation', () => {
  const runtime = read('relayer-service.tf');
  assert.match(runtime, /DB_NAME", value = "cotsel_relayer"/);
  assert.match(runtime, /DB_SSL_MODE", value = "verify-full"/);
  assert.match(runtime, /database\/relayer\/runtime/);
  assert.doesNotMatch(
    runtime,
    /database\/(?:gateway|relayer\/migration)|RELAYER_REQUEST_REPLAY_TTL_SECONDS/,
  );
  assert.match(runtime, /RELAYER_TLS_CERT_PEM.*relayer-server-tls.*:cert::/);
  assert.match(runtime, /RELAYER_TLS_KEY_PEM.*relayer-server-tls.*:key::/);
  assert.match(runtime, /http:\/\/127\.0\.0\.1:3301\/api\/relayer\/health/);
  const execution = read('relayer-database-execution.tf');
  assert.match(execution, /database\/relayer\/runtime/);
  assert.match(execution, /relayer-server-tls/);
  assert.match(execution, /kms:ViaService/);
  assert.match(execution, /kms:EncryptionContext:SecretARN/);
  assert.doesNotMatch(
    execution,
    /database\/gateway|database\/relayer\/migration|relayer-server-ca/,
  );
  const gateway = read('runtime-gateway-auth.tf');
  assert.match(gateway, /https:\/\/relayer\.cotsel-staging\.internal:3300/);
  assert.match(gateway, /GATEWAY_GASLESS_MANAGED_SIGNER_CA_PEM.*relayer-server-ca/);
  assert.doesNotMatch(read('iam.tf'), /database\/relayer/);
  const migration = read('service-migrations.tf');
  assert.match(migration, /runtime_user\s+= "cotsel_relayer_runtime"/);
  assert.match(
    migration,
    /each.key == "relayer" \? data.terraform_remote_state.foundation.outputs.ecr_repository_arns/,
  );
  assert.match(migration, /MIGRATION_SERVICE_NAME/);
  assert.match(migration, /command\s+= \["node", "shared-db\/migrate.js"\]/);
  const variables = read('variables.tf');
  assert.match(variables, /variable "relayer_desired_count" \{[\s\S]*?default\s+= 0/);
  assert.match(variables, /variable "gasless_execution_enabled" \{[\s\S]*?default\s+= false/);
});

// The predecessor may be the old TTL signer. ECS must not restore it automatically.
test('relayer rollout failure cannot automatically restore an unsafe signer', async () => {
  const source = readFileSync(
    new URL('../staging-platform/relayer-service.tf', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /deployment_circuit_breaker\s*\{[^}]*enable\s*=\s*true[^}]*rollback\s*=\s*false/s,
  );
});
