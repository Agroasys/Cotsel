import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const dockerfiles = [
  'auth/Dockerfile',
  'gateway/Dockerfile',
  'indexer/Dockerfile',
  'oracle/Dockerfile',
  'reconciliation/Dockerfile',
  'ricardian/Dockerfile',
  'treasury/Dockerfile',
];

const bundleUrl = 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem';
const bundleChecksum = 'sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b';
const bundleDigest = bundleChecksum.slice('sha256:'.length);
const bundlePath = '/app/aws-rds-global-bundle.pem';
const runtimeStagePattern =
  /^FROM node:22-(?:bookworm-slim|alpine)@sha256:[a-f0-9]{64} AS runtime$/m;

for (const dockerfile of dockerfiles) {
  test(`${dockerfile} installs the pinned AWS RDS trust bundle`, async () => {
    const source = await readFile(dockerfile, 'utf8');
    const runtimeStage = runtimeStagePattern.exec(source);

    assert.ok(runtimeStage, `${dockerfile} must declare the expected runtime stage`);
    const runtimeSource = source.slice(runtimeStage.index);
    assert.match(runtimeSource, new RegExp(`ADD --checksum=${bundleChecksum}`));
    assert.ok(runtimeSource.includes(bundleUrl));
    assert.ok(runtimeSource.includes(bundlePath));
    assert.ok(
      runtimeSource.includes(`ENV NODE_EXTRA_CA_CERTS=${bundlePath}`),
      `${dockerfile} must expose the RDS roots to Node TLS clients`,
    );
    assert.doesNotMatch(runtimeSource, /NODE_TLS_REJECT_UNAUTHORIZED/);
  });
}

test('the database bootstrap verifies the pinned AWS RDS bundle before psql connects', async () => {
  const source = await readFile('infra/terraform/staging-platform/database-bootstrap.tf', 'utf8');

  assert.ok(source.includes(bundleUrl));
  assert.ok(source.includes(bundleDigest));
  assert.match(source, /export PGSSLMODE='verify-full'/);
  assert.match(source, /export PGSSLROOTCERT='\/tmp\/aws-rds-global-bundle\.pem'/);
  assert.match(source, /sha256sum -c -s/);
});

test('the database bootstrap sets default privileges as each migration role', async () => {
  const source = await readFile('infra/terraform/staging-platform/database-bootstrap.tf', 'utf8');

  assert.doesNotMatch(source, /ALTER DEFAULT PRIVILEGES FOR ROLE/);
  assert.match(source, /export PGUSER="\$\$\{RICARDIAN_MIGRATION_USERNAME\}"/);
  assert.match(source, /export PGUSER="\$\$\{TREASURY_MIGRATION_USERNAME\}"/);
  assert.match(source, /export PGUSER="\$\$\{INDEXER_MIGRATION_USERNAME\}"/);
  assert.match(
    source,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cotsel_ricardian_runtime/,
  );
  assert.match(
    source,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cotsel_treasury_runtime/,
  );
  assert.doesNotMatch(
    source,
    /GRANT .* ON (?:ALL )?TABLES(?: IN SCHEMA public)? TO cotsel_indexer_reader/,
  );
  assert.match(source, /indexer\/db\/projection-grants\.sql/);
  assert.match(
    source,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM cotsel_indexer_app, cotsel_indexer_reader/,
  );
  assert.match(
    source,
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cotsel_reconciliation_reader/,
  );
  assert.match(source, /REASSIGN OWNED BY cotsel_indexer_app TO cotsel_indexer_migrator/);
  assert.match(source, /ALTER DATABASE cotsel_indexer OWNER TO cotsel_indexer_migrator/);
  assert.match(source, /ALTER SCHEMA squid_processor OWNER TO cotsel_indexer_migrator/);
});

test('the database bootstrap passes role passwords through psql variables', async () => {
  const source = await readFile('infra/terraform/staging-platform/database-bootstrap.tf', 'utf8');

  for (const credential of [
    'INDEXER_MIGRATION_PASSWORD',
    'INDEXER_RUNTIME_PASSWORD',
    'INDEXER_READER_PASSWORD',
    'RECONCILIATION_MIGRATION_PASSWORD',
    'RECONCILIATION_READER_PASSWORD',
    'RICARDIAN_MIGRATION_PASSWORD',
    'RICARDIAN_RUNTIME_PASSWORD',
    'TREASURY_MIGRATION_PASSWORD',
    'TREASURY_RUNTIME_PASSWORD',
  ]) {
    assert.match(source, new RegExp(`\\\\getenv [a-z_]+ ${credential}`));
  }

  assert.doesNotMatch(source, /ALTER ROLE[^\n]+PASSWORD '\$\$\{/);
  assert.match(
    source,
    /ALTER ROLE cotsel_indexer_reader LOGIN PASSWORD :'indexer_reader_password'/,
  );
  assert.match(
    source,
    /ALTER ROLE cotsel_reconciliation_reader LOGIN PASSWORD :'reconciliation_reader_password'/,
  );
});

test('the entitlement verifier is private, strict-TLS, and tests the live role boundary', async () => {
  const source = await readFile(
    'infra/terraform/staging-platform/database-entitlement-verification.tf',
    'utf8',
  );

  assert.ok(source.includes(bundleUrl));
  assert.ok(source.includes(bundleDigest));
  assert.match(source, /export PGSSLMODE='verify-full'/);
  assert.match(source, /CREATE SCHEMA \$\$\{probe_schema\}/);
  assert.match(source, /Runtime role unexpectedly created schema/);
  assert.match(source, /Indexer GraphQL reader unexpectedly updated a table/);
  assert.match(
    source,
    /NOT has_table_privilege\(current_user, 'public.migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'\)/,
  );
  assert.match(
    source,
    /NOT has_table_privilege\(current_user, 'public.indexer_quarantined_log', 'SELECT'\)/,
  );
  assert.match(source, /Reconciliation containment reader unexpectedly updated a table/);
  assert.match(source, /has unexpected attributes or membership/);
  assert.match(source, /unexpectedly connected to/);
  assert.match(source, /Indexer database owner is/);
  assert.match(source, /schema\(s\) outside migration-role ownership/);
  assert.match(
    source,
    /permissions_boundary = var\.database_entitlement_verification_permissions_boundary_arn/,
  );
  assert.doesNotMatch(source, /MASTER_PASSWORD|MASTER_USERNAME/);
});
