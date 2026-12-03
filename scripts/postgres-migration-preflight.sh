#!/bin/sh
set -eu

: "${COTSEL_POSTGRES_HOST:?COTSEL_POSTGRES_HOST is required}"
export PGHOST="${COTSEL_POSTGRES_HOST}" PGPORT=5432 PGSSLMODE=verify-full PGCONNECT_TIMEOUT=5

umask 077
work_directory="$(mktemp -d "${TMPDIR:-/tmp}/cotsel-preflight.XXXXXXXXXX")"
trap 'rm -f "${work_directory}/ca.pem" "${work_directory}/metadata"; rmdir "${work_directory}"' EXIT
trap 'exit 1' HUP INT TERM
export PGSSLROOTCERT="${work_directory}/ca.pem"

if ! timeout -k 2 20 wget -q -T 5 -t 1 -O "${PGSSLROOTCERT}" 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem' 2>/dev/null ||
   ! printf '%s  %s\n' '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b' "${PGSSLROOTCERT}" | sha256sum -c -s 2>/dev/null; then
  printf '%s\n' 'Migration preflight could not verify the database CA bundle.' >&2
  exit 1
fi

collect() {
  service="${1}"
  expected_role="cotsel_${service}_${2}"
  if [ "${3}" != "${expected_role}" ] || [ -z "${4}" ]; then
    printf 'Migration preflight runtime credentials are invalid for %s.\n' "${service}" >&2
    exit 1
  fi
  export PGUSER="${expected_role}" PGPASSWORD="${4}"
  export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=5000 -c search_path=pg_catalog,public -c app.service_name=${service} -c app.connection_role=runtime"
  if ! metadata="$(timeout -k 2 20 psql --no-psqlrc --dbname "cotsel_${service}" \
    --set ON_ERROR_STOP=1 --set "service=${service}" --set "expected_role=${expected_role}" \
    --quiet --tuples-only --no-align 2>/dev/null <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT
  :'service' = 'indexer' AS is_indexer,
  :'service' = 'reconciliation' AS is_reconciliation,
  to_regclass(CASE WHEN :'service' = 'indexer'
    THEN 'public.migrations' ELSE 'public.cotsel_schema_migrations' END) IS NOT NULL AS ledger_present,
  current_setting('transaction_read_only') = 'on'
    AND current_database() = 'cotsel_' || :'service'
    AND session_user = :'expected_role' AND current_user = :'expected_role'
    AND EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolcanlogin
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole
      AND NOT rolreplication) AS authorized
\gset

\if :authorized
\if :ledger_present
WITH ledger AS MATERIALIZED (
\if :is_indexer
  SELECT id AS ordering, timestamp::text AS version,
    trim(to_jsonb(migration)->>'checksum') AS checksum,
    NULL::text AS schema_checksum, 'unknown' AS application_mode
  FROM public.migrations migration
  ORDER BY id LIMIT 257
\else
  SELECT row_number() OVER (ORDER BY version) AS ordering, version,
    trim(checksum) AS checksum, trim(schema_checksum) AS schema_checksum, application_mode
  FROM public.cotsel_schema_migrations
  WHERE service_name = :'service'
  ORDER BY version LIMIT 257
\endif
), summary AS (
  SELECT count(*) AS entries, count(*) FILTER (WHERE checksum IS NULL) AS missing_checksums,
    count(*) <= 256 AND count(*) = count(DISTINCT version) AND count(*) FILTER (WHERE (
      version ~ '^[0-9]{12,14}$'
      AND (checksum ~ '^[a-f0-9]{64}$' OR (:'is_indexer'::boolean AND checksum IS NULL))
      AND (schema_checksum ~ '^[a-f0-9]{64}$' OR (:'is_indexer'::boolean AND schema_checksum IS NULL))
      AND (application_mode IN ('adopted', 'executed') OR (:'is_indexer'::boolean AND application_mode = 'unknown'))
    ) IS NOT TRUE) = 0 AS valid
  FROM ledger
)
SELECT record FROM (
  SELECT 0 AS ordering, CASE WHEN valid THEN format(
    'COTSEL_DB_PREFLIGHT_LEDGER service=%s database=%s present=true entries=%s missing_checksums=%s',
    :'service', current_database(), entries, missing_checksums
  ) ELSE 'COTSEL_DB_PREFLIGHT_INVALID' END AS record FROM summary
  UNION ALL
  SELECT ordering, format(
    'COTSEL_DB_PREFLIGHT_MIGRATION service=%s database=%s version=%s sha256=%s schema_sha256=%s application_mode=%s',
    :'service', current_database(), version, coalesce(checksum, 'missing'),
    coalesce(schema_checksum, 'none'), application_mode
  ) FROM ledger CROSS JOIN summary WHERE valid
) records ORDER BY ordering;
\else
SELECT format('COTSEL_DB_PREFLIGHT_LEDGER service=%s database=%s present=false entries=0 missing_checksums=0',
  :'service', current_database());
\endif

\if :is_reconciliation
WITH counts AS (
  SELECT (SELECT count(*) FROM (SELECT 1 FROM public.reconcile_trade_containments
      WHERE state = 'CONTAINED' LIMIT 10001) contained) AS contained,
    (SELECT count(*) FROM (SELECT 1 FROM public.reconcile_trade_containments
      WHERE state = 'RECONCILED_PENDING_APPROVAL' LIMIT 10001) pending) AS pending
)
SELECT CASE WHEN public.current_app_service_name() = 'reconciliation'
    AND row_security_active('public.reconcile_trade_containments')
    AND (SELECT count(*) = 1 AND bool_and(
      policyname = 'reconcile_trade_containments_service_isolation'
      AND permissive = 'PERMISSIVE' AND cmd = 'ALL' AND roles = ARRAY['public']::name[]
      AND qual = '(current_app_service_name() = ''reconciliation''::text)'
      AND with_check = '(current_app_service_name() = ''reconciliation''::text)'
    ) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'reconcile_trade_containments')
    AND contained <= 10000 AND pending <= 10000 THEN format(
    'COTSEL_DB_PREFLIGHT_LEGACY_CONTAINMENT service=%s database=%s signed_runs_present=%s contained=%s reconciled_pending_approval=%s',
    :'service', current_database(), (to_regclass('public.reconcile_run_manifests') IS NOT NULL)::text,
    contained, pending
  ) ELSE 'COTSEL_DB_PREFLIGHT_INVALID' END FROM counts;
\endif
\else
\echo COTSEL_DB_PREFLIGHT_INVALID
\endif

COMMIT;
SQL
  )"; then
    printf 'Migration preflight query failed for %s.\n' "${service}" >&2
    exit 1
  fi
  case "${metadata}" in
    ''|*COTSEL_DB_PREFLIGHT_INVALID*)
      printf 'Migration preflight metadata validation failed for %s.\n' "${service}" >&2
      exit 1
      ;;
  esac
  printf '%s\n' "${metadata}" >>"${work_directory}/metadata"
}

collect auth app "${AUTH_RUNTIME_USERNAME:-}" "${AUTH_RUNTIME_PASSWORD:-}"
collect gateway runtime "${GATEWAY_RUNTIME_USERNAME:-}" "${GATEWAY_RUNTIME_PASSWORD:-}"
collect indexer app "${INDEXER_RUNTIME_USERNAME:-}" "${INDEXER_RUNTIME_PASSWORD:-}"
collect oracle app "${ORACLE_RUNTIME_USERNAME:-}" "${ORACLE_RUNTIME_PASSWORD:-}"
collect reconciliation app "${RECONCILIATION_RUNTIME_USERNAME:-}" "${RECONCILIATION_RUNTIME_PASSWORD:-}"
collect relayer runtime "${RELAYER_RUNTIME_USERNAME:-}" "${RELAYER_RUNTIME_PASSWORD:-}"
collect ricardian runtime "${RICARDIAN_RUNTIME_USERNAME:-}" "${RICARDIAN_RUNTIME_PASSWORD:-}"
collect treasury runtime "${TREASURY_RUNTIME_USERNAME:-}" "${TREASURY_RUNTIME_PASSWORD:-}"

unset PGPASSWORD
cat "${work_directory}/metadata"
printf '%s\n' 'Cotsel migration preflight collection passed.'
