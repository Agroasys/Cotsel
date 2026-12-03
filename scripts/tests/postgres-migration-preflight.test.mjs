import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const script = path.resolve(import.meta.dirname, '../postgres-migration-preflight.sh');
const roles = {
  auth: 'app',
  gateway: 'runtime',
  indexer: 'app',
  oracle: 'app',
  reconciliation: 'app',
  relayer: 'runtime',
  ricardian: 'runtime',
  treasury: 'runtime',
};

function fixtureEnvironment(bin) {
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    COTSEL_POSTGRES_HOST: 'fixture-db',
  };
  for (const [service, suffix] of Object.entries(roles)) {
    const prefix = `${service.toUpperCase()}_RUNTIME`;
    env[`${prefix}_USERNAME`] = `cotsel_${service}_${suffix}`;
    env[`${prefix}_PASSWORD`] = 'fixture-private-password';
  }
  return env;
}

function mock(bin, name, body) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
}

test('preflight publishes eight bounded read-only snapshots and no data fingerprints', () => {
  const bin = mkdtempSync(path.join(tmpdir(), 'cotsel-preflight-'));
  try {
    mock(bin, 'wget', 'exit 0');
    mock(bin, 'sha256sum', 'cat >/dev/null');
    mock(
      bin,
      'timeout',
      'test "$1" = "-k" && test "$2" = "2" && test "$3" = "20"; shift 3; exec "$@"',
    );
    mock(
      bin,
      'psql',
      `
      [ "$PGSSLMODE" = verify-full ] && [ "$PGCONNECT_TIMEOUT" = 5 ]
      case "$PGOPTIONS" in
        *default_transaction_read_only=on*statement_timeout=5000*lock_timeout=1000*) ;;
        *) exit 91 ;;
      esac
      [ "$1" = --no-psqlrc ] && [ "$2" = --dbname ]
      database="$3"
      sql="$(cat)"
      printf '%s' "$sql" | grep -q 'REPEATABLE READ READ ONLY'
      if printf '%s' "$sql" | grep -qiE 'COPY[[:space:]]|pg_dump|row_to_json'; then exit 92; fi
      if [ "$database" = "\${FAIL_DATABASE:-}" ]; then
        printf 'fixture-private-password\n' >&2
        exit 1
      fi
      printf 'COTSEL_DB_PREFLIGHT_LEDGER service=%s database=%s present=false entries=0 missing_checksums=0\n' "\${database#cotsel_}" "$database"`,
    );
    const env = fixtureEnvironment(bin);
    const result = spawnSync('sh', [script], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stdout.match(/^COTSEL_DB_PREFLIGHT_LEDGER/gmu) ?? []).length, 8);
    assert.match(result.stdout, /^Cotsel migration preflight collection passed\.$/mu);
    assert.doesNotMatch(result.stdout, /DATABASE_RECOVERY|fixture-private-password/u);

    for (const service of Object.keys(roles)) {
      assert.match(result.stdout, new RegExp(`service=${service} database=cotsel_${service} `));
      const failure = spawnSync('sh', [script], {
        env: { ...env, FAIL_DATABASE: `cotsel_${service}` },
        encoding: 'utf8',
      });
      assert.notEqual(failure.status, 0);
      assert.equal(failure.stdout, '');
      assert.match(failure.stderr, new RegExp(service));
      assert.doesNotMatch(failure.stderr, /fixture-private-password/u);
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

const dockerAvailable =
  spawnSync('docker', ['info', '--format', '{{.ServerVersion}}']).status === 0;

test(
  'real PostgreSQL restricts metadata reads to the intended TLS runtime roles',
  {
    skip: !dockerAvailable,
    timeout: 180_000,
  },
  async () => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'cotsel-metadata-postgres-'));
    const name = `cotsel-metadata-preflight-${randomUUID()}`;
    const bin = path.join(fixture, 'bin');
    mkdirSync(bin);
    const docker = (args, input) =>
      spawnSync('docker', args, { input, encoding: 'utf8', timeout: 120_000 });
    const ok = (result) => assert.equal(result.status, 0, result.stderr || result.error?.message);
    const admin = (db, sql) =>
      ok(
        docker(
          ['exec', '-i', name, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db],
          sql,
        ),
      );
    try {
      ok(
        spawnSync(
          'openssl',
          [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-days',
            '1',
            '-subj',
            '/CN=localhost',
            '-addext',
            'subjectAltName=DNS:localhost',
            '-keyout',
            path.join(fixture, 'server.key'),
            '-out',
            path.join(fixture, 'server.crt'),
          ],
          { encoding: 'utf8' },
        ),
      );
      copyFileSync(script, path.join(fixture, 'preflight.sh'));
      mock(bin, 'wget', 'cp /fixture/server.crt "$7"');
      // The localhost TLS fixture has a fresh CA. libpq still performs verify-full.
      mock(bin, 'sha256sum', 'cat >/dev/null');
      ok(
        docker([
          'create',
          '--pull=missing',
          '--name',
          name,
          '--network',
          'none',
          '-e',
          'POSTGRES_PASSWORD=fixture-admin-password',
          'postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685',
          '/bin/sh',
          '-ec',
          'cp /fixture/server.* /tmp/ && chown postgres /tmp/server.* && chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key',
        ]),
      );
      ok(docker(['cp', fixture, `${name}:/fixture`]));
      ok(docker(['start', name]));
      let ready;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        ready = docker(['exec', name, 'pg_isready', '-h', 'localhost', '-U', 'postgres']);
        if (ready.status === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      ok(ready);

      for (const [service, suffix] of Object.entries(roles)) {
        const role = `cotsel_${service}_${suffix}`;
        const db = `cotsel_${service}`;
        admin(
          'postgres',
          `CREATE ROLE ${role} LOGIN PASSWORD 'fixture-private-password'; CREATE DATABASE ${db};`,
        );
        if (service === 'oracle') continue;
        if (service === 'indexer') {
          admin(
            db,
            `CREATE TABLE public.migrations(id integer, timestamp bigint);
          INSERT INTO public.migrations VALUES (1, 1785800000000);
          GRANT SELECT ON public.migrations TO ${role};`,
          );
        } else {
          admin(
            db,
            `CREATE TABLE public.cotsel_schema_migrations(service_name text, version text, checksum text, schema_checksum text, application_mode text);
          INSERT INTO public.cotsel_schema_migrations VALUES ('${service}', '202611290001', repeat('a', 64), repeat('b', 64), 'executed');
          GRANT SELECT ON public.cotsel_schema_migrations TO ${role};`,
          );
        }
      }
      admin(
        'cotsel_reconciliation',
        `
      CREATE TABLE public.reconcile_trade_containments(state text, detail text);
      INSERT INTO public.reconcile_trade_containments VALUES ('CONTAINED','fixture-data-private'), ('RECONCILED_PENDING_APPROVAL','fixture-data-private'), ('RELEASED','fixture-data-private');
      CREATE FUNCTION public.current_app_service_name() RETURNS text LANGUAGE sql STABLE AS $$SELECT current_setting('app.service_name', true)$$;
      ALTER TABLE public.reconcile_trade_containments ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.reconcile_trade_containments FORCE ROW LEVEL SECURITY;
      CREATE POLICY reconcile_trade_containments_service_isolation ON public.reconcile_trade_containments FOR ALL USING (public.current_app_service_name() = 'reconciliation') WITH CHECK (public.current_app_service_name() = 'reconciliation');
      GRANT SELECT ON public.reconcile_trade_containments TO cotsel_reconciliation_app;
    `,
      );

      const run = (host = 'localhost') => {
        const env = fixtureEnvironment('/fixture/bin');
        const fixtureVariables = {
          PATH: '/fixture/bin:/usr/local/bin:/usr/bin:/bin',
          COTSEL_POSTGRES_HOST: host,
        };
        for (const [key, value] of Object.entries(env))
          if (/_RUNTIME_(USERNAME|PASSWORD)$/u.test(key)) fixtureVariables[key] = value;
        return docker([
          'exec',
          ...Object.entries(fixtureVariables).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
          name,
          'sh',
          '/fixture/preflight.sh',
        ]);
      };
      const result = run();
      ok(result);
      assert.equal((result.stdout.match(/^COTSEL_DB_PREFLIGHT_LEDGER/gmu) ?? []).length, 8);
      assert.match(
        result.stdout,
        /indexer database=cotsel_indexer present=true entries=1 missing_checksums=1/u,
      );
      assert.match(result.stdout, /oracle database=cotsel_oracle present=false entries=0/u);
      assert.match(
        result.stdout,
        /signed_runs_present=false contained=1 reconciled_pending_approval=1/u,
      );
      assert.doesNotMatch(
        result.stdout,
        /fixture-data-private|fixture-private-password|DATABASE_RECOVERY/u,
      );

      const wrongHost = run('127.0.0.1');
      assert.equal(wrongHost.status, 1);
      assert.equal(wrongHost.stdout, '');
      assert.match(wrongHost.stderr, /query failed for auth/u);

      admin(
        'cotsel_reconciliation',
        'ALTER POLICY reconcile_trade_containments_service_isolation ON public.reconcile_trade_containments USING (false);',
      );
      const hiddenContainment = run();
      assert.equal(hiddenContainment.status, 1);
      assert.equal(hiddenContainment.stdout, '');
      assert.match(hiddenContainment.stderr, /metadata validation failed for reconciliation/u);
      admin(
        'cotsel_reconciliation',
        "ALTER POLICY reconcile_trade_containments_service_isolation ON public.reconcile_trade_containments USING (public.current_app_service_name() = 'reconciliation');",
      );
      admin(
        'cotsel_reconciliation',
        'CREATE POLICY hidden_blocker ON public.reconcile_trade_containments AS RESTRICTIVE FOR SELECT USING (false);',
      );
      const restrictivePolicy = run();
      assert.equal(restrictivePolicy.status, 1);
      assert.equal(restrictivePolicy.stdout, '');
      assert.match(restrictivePolicy.stderr, /metadata validation failed for reconciliation/u);
      admin(
        'cotsel_reconciliation',
        'DROP POLICY hidden_blocker ON public.reconcile_trade_containments;',
      );

      admin('postgres', 'ALTER ROLE cotsel_reconciliation_app BYPASSRLS;');
      const invalidRole = run();
      assert.equal(invalidRole.status, 1);
      assert.equal(invalidRole.stdout, '');
      assert.match(invalidRole.stderr, /metadata validation failed for reconciliation/u);
      admin('postgres', 'ALTER ROLE cotsel_reconciliation_app NOBYPASSRLS;');

      admin('cotsel_auth', "UPDATE public.cotsel_schema_migrations SET checksum='untrusted';");
      const malformedLedger = run();
      assert.equal(malformedLedger.status, 1);
      assert.equal(malformedLedger.stdout, '');
      assert.match(malformedLedger.stderr, /metadata validation failed for auth/u);
      admin('cotsel_auth', "UPDATE public.cotsel_schema_migrations SET checksum=repeat('a',64);");

      admin(
        'cotsel_auth',
        `INSERT INTO public.cotsel_schema_migrations
        SELECT 'auth', (202611290001+n)::text, repeat('a',64), repeat('b',64), 'executed'
        FROM generate_series(1,256) n;`,
      );
      const oversizedLedger = run();
      assert.equal(oversizedLedger.status, 1);
      assert.equal(oversizedLedger.stdout, '');
      assert.match(oversizedLedger.stderr, /metadata validation failed for auth/u);
      admin(
        'cotsel_auth',
        "DELETE FROM public.cotsel_schema_migrations WHERE version<>'202611290001';",
      );

      admin(
        'cotsel_reconciliation',
        `INSERT INTO public.reconcile_trade_containments
        SELECT 'CONTAINED', 'private-overflow-fixture' FROM generate_series(1,10000);`,
      );
      const oversizedContainment = run();
      assert.equal(oversizedContainment.status, 1);
      assert.equal(oversizedContainment.stdout, '');
      assert.match(oversizedContainment.stderr, /metadata validation failed for reconciliation/u);
      admin(
        'cotsel_reconciliation',
        "DELETE FROM public.reconcile_trade_containments WHERE detail='private-overflow-fixture';",
      );

      admin(
        'cotsel_treasury',
        'REVOKE SELECT ON public.cotsel_schema_migrations FROM cotsel_treasury_runtime;',
      );
      const failedQuery = run();
      assert.equal(failedQuery.status, 1);
      assert.equal(failedQuery.stdout, '');
      assert.equal(failedQuery.stderr.trim(), 'Migration preflight query failed for treasury.');
    } finally {
      docker(['container', 'rm', '--force', '--volumes', name]);
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);
