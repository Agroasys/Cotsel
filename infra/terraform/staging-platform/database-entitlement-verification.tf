locals {
  database_entitlement_verification_command = <<-COMMAND
    set -eu

    : "$${INDEXER_MIGRATION_USERNAME:?INDEXER_MIGRATION_USERNAME is required}"
    : "$${INDEXER_MIGRATION_PASSWORD:?INDEXER_MIGRATION_PASSWORD is required}"
    : "$${INDEXER_RUNTIME_USERNAME:?INDEXER_RUNTIME_USERNAME is required}"
    : "$${INDEXER_RUNTIME_PASSWORD:?INDEXER_RUNTIME_PASSWORD is required}"
    : "$${INDEXER_READER_USERNAME:?INDEXER_READER_USERNAME is required}"
    : "$${INDEXER_READER_PASSWORD:?INDEXER_READER_PASSWORD is required}"
    : "$${RECONCILIATION_READER_USERNAME:?RECONCILIATION_READER_USERNAME is required}"
    : "$${RECONCILIATION_READER_PASSWORD:?RECONCILIATION_READER_PASSWORD is required}"
    : "$${RELAYER_MIGRATION_USERNAME:?RELAYER_MIGRATION_USERNAME is required}"
    : "$${RELAYER_MIGRATION_PASSWORD:?RELAYER_MIGRATION_PASSWORD is required}"
    : "$${RELAYER_RUNTIME_USERNAME:?RELAYER_RUNTIME_USERNAME is required}"
    : "$${RELAYER_RUNTIME_PASSWORD:?RELAYER_RUNTIME_PASSWORD is required}"
    : "$${RICARDIAN_MIGRATION_USERNAME:?RICARDIAN_MIGRATION_USERNAME is required}"
    : "$${RICARDIAN_MIGRATION_PASSWORD:?RICARDIAN_MIGRATION_PASSWORD is required}"
    : "$${RICARDIAN_RUNTIME_USERNAME:?RICARDIAN_RUNTIME_USERNAME is required}"
    : "$${RICARDIAN_RUNTIME_PASSWORD:?RICARDIAN_RUNTIME_PASSWORD is required}"
    : "$${TREASURY_MIGRATION_USERNAME:?TREASURY_MIGRATION_USERNAME is required}"
    : "$${TREASURY_MIGRATION_PASSWORD:?TREASURY_MIGRATION_PASSWORD is required}"
    : "$${TREASURY_RUNTIME_USERNAME:?TREASURY_RUNTIME_USERNAME is required}"
    : "$${TREASURY_RUNTIME_PASSWORD:?TREASURY_RUNTIME_PASSWORD is required}"
    : "$${COTSEL_POSTGRES_HOST:?COTSEL_POSTGRES_HOST is required}"

    [ "$${INDEXER_MIGRATION_USERNAME}" = 'cotsel_indexer_migrator' ]
    [ "$${INDEXER_RUNTIME_USERNAME}" = 'cotsel_indexer_app' ]
    [ "$${INDEXER_READER_USERNAME}" = 'cotsel_indexer_reader' ]
    [ "$${RECONCILIATION_READER_USERNAME}" = 'cotsel_reconciliation_reader' ]
    [ "$${RELAYER_MIGRATION_USERNAME}" = 'cotsel_relayer_migrator' ]
    [ "$${RELAYER_RUNTIME_USERNAME}" = 'cotsel_relayer_runtime' ]
    [ "$${RICARDIAN_MIGRATION_USERNAME}" = 'cotsel_ricardian_migrator' ]
    [ "$${RICARDIAN_RUNTIME_USERNAME}" = 'cotsel_ricardian_runtime' ]
    [ "$${TREASURY_MIGRATION_USERNAME}" = 'cotsel_treasury_migrator' ]
    [ "$${TREASURY_RUNTIME_USERNAME}" = 'cotsel_treasury_runtime' ]

    export PGHOST="$${COTSEL_POSTGRES_HOST}"
    export PGPORT='5432'
    export PGSSLMODE='verify-full'
    export PGSSLROOTCERT='/tmp/aws-rds-global-bundle.pem'

    umask 077
    trap 'rm -f "$${PGSSLROOTCERT}"' EXIT HUP INT TERM
    wget --quiet -O "$${PGSSLROOTCERT}" 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem'
    printf '%s  %s\n' '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b' "$${PGSSLROOTCERT}" | sha256sum -c -s

    verify_restricted_role() {
      local database_name role_name restricted_role_count
      database_name="$${1}"
      role_name="$${2}"
      restricted_role_count="$(psql --dbname "$${database_name}" --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT count(*)
    FROM pg_roles role_row
    WHERE role_row.rolname = current_user
      AND role_row.rolcanlogin
      AND NOT role_row.rolsuper
      AND NOT role_row.rolinherit
      AND NOT role_row.rolcreaterole
      AND NOT role_row.rolcreatedb
      AND NOT role_row.rolreplication
      AND NOT role_row.rolbypassrls
      AND NOT EXISTS (
        SELECT 1
        FROM pg_auth_members membership_row
        WHERE membership_row.member = role_row.oid
      );
    SQL
    )"
      [ "$${restricted_role_count}" = '1' ] || {
        printf '%s\n' "Database role $${role_name} has unexpected attributes or membership." >&2
        exit 1
      }
    }

    verify_connection_denied() {
      local database_name role_name
      database_name="$${1}"
      role_name="$${2}"
      if psql --dbname "$${database_name}" --set ON_ERROR_STOP=1 --quiet -c 'SELECT 1' >/dev/null 2>&1; then
        printf '%s\n' "Database role $${role_name} unexpectedly connected to $${database_name}." >&2
        exit 1
      fi
    }

    verify_service() {
      local database_name other_database_name migration_username migration_password runtime_username runtime_password probe_schema
      database_name="$${1}"
      other_database_name="$${2}"
      migration_username="$${3}"
      migration_password="$${4}"
      runtime_username="$${5}"
      runtime_password="$${6}"
      probe_schema="cotsel_entitlement_probe_$${database_name}_$$"

      export PGUSER="$${migration_username}"
      export PGPASSWORD="$${migration_password}"
      psql --dbname "$${database_name}" --set ON_ERROR_STOP=1 --quiet >/dev/null <<SQL
    BEGIN;
    CREATE SCHEMA $${probe_schema};
    ROLLBACK;
    SQL
      verify_restricted_role "$${database_name}" "$${migration_username}"
      verify_connection_denied "$${other_database_name}" "$${migration_username}"
      verify_connection_denied 'cotsel_indexer' "$${migration_username}"

      export PGUSER="$${runtime_username}"
      export PGPASSWORD="$${runtime_password}"
      psql --dbname "$${database_name}" --set ON_ERROR_STOP=1 --quiet -c 'SELECT 1' >/dev/null
      verify_restricted_role "$${database_name}" "$${runtime_username}"

      if psql --dbname "$${database_name}" --set ON_ERROR_STOP=1 --quiet >/dev/null 2>&1 <<SQL
    BEGIN;
    CREATE SCHEMA $${probe_schema};
    ROLLBACK;
    SQL
      then
        printf '%s\n' "Runtime role unexpectedly created schema in $${database_name}." >&2
        exit 1
      fi

      verify_connection_denied "$${other_database_name}" "$${runtime_username}"
      verify_connection_denied 'cotsel_indexer' "$${runtime_username}"
    }

    verify_indexer() {
      export PGUSER="$${INDEXER_MIGRATION_USERNAME}"
      export PGPASSWORD="$${INDEXER_MIGRATION_PASSWORD}"

      database_owner="$(psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT owner_row.rolname
    FROM pg_database database_row
    JOIN pg_roles owner_row ON owner_row.oid = database_row.datdba
    WHERE database_row.datname = 'cotsel_indexer';
    SQL
    )"
      [ "$${database_owner}" = 'cotsel_indexer_migrator' ] || {
        printf '%s\n' "Indexer database owner is $${database_owner}, not the migration role." >&2
        exit 1
      }

      exposed_incidents="$(psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT count(*) FROM pg_database
    WHERE starts_with(datname, 'cotsel_indexer_incident_')
      AND (datallowconn
        OR has_database_privilege('cotsel_indexer_app', oid, 'CONNECT')
        OR has_database_privilege('cotsel_indexer_reader', oid, 'CONNECT'));
    SQL
    )"
      [ "$${exposed_incidents}" = '0' ] || {
        printf '%s\n' 'A retained indexer incident database is accessible.' >&2
        exit 1
      }

      unexpected_schema_owner_count="$(psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT count(*)
    FROM pg_namespace namespace_row
    JOIN pg_roles owner_row ON owner_row.oid = namespace_row.nspowner
    WHERE namespace_row.nspname IN ('public', 'squid_processor')
      AND owner_row.rolname <> current_user;
    SQL
    )"
      [ "$${unexpected_schema_owner_count}" = '0' ] || {
        printf '%s\n' "Indexer has $${unexpected_schema_owner_count} schema(s) outside migration-role ownership." >&2
        exit 1
      }

      unexpected_owner_count="$(psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT count(*)
    FROM pg_class object_row
    JOIN pg_namespace namespace_row ON namespace_row.oid = object_row.relnamespace
    JOIN pg_roles owner_row ON owner_row.oid = object_row.relowner
    WHERE namespace_row.nspname IN ('public', 'squid_processor')
      AND object_row.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND owner_row.rolname <> current_user;
    SQL
    )"
      [ "$${unexpected_owner_count}" = '0' ] || {
        printf '%s\n' "Indexer has $${unexpected_owner_count} object(s) outside migration-role ownership." >&2
        exit 1
      }

      psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet >/dev/null <<SQL
    BEGIN;
    CREATE TABLE public.cotsel_indexer_entitlement_probe (id bigint PRIMARY KEY);
    ROLLBACK;
    SQL
      verify_restricted_role 'cotsel_indexer' "$${INDEXER_MIGRATION_USERNAME}"
      verify_connection_denied 'cotsel_ricardian' "$${INDEXER_MIGRATION_USERNAME}"
      verify_connection_denied 'cotsel_treasury' "$${INDEXER_MIGRATION_USERNAME}"

      export PGUSER="$${INDEXER_RUNTIME_USERNAME}"
      export PGPASSWORD="$${INDEXER_RUNTIME_PASSWORD}"
      psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet -c 'SELECT 1' >/dev/null
      verify_restricted_role 'cotsel_indexer' "$${INDEXER_RUNTIME_USERNAME}"
      psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet -c 'UPDATE public.trade SET paused = paused WHERE false' >/dev/null
      permissions="$(psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT has_table_privilege(current_user, 'public.migrations', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_table_privilege(current_user, 'public.indexer_quarantined_log', 'DELETE,TRUNCATE')
      AND NOT has_column_privilege(current_user, 'public.indexer_quarantined_log', 'data', 'UPDATE')
      AND row_security_active('public.indexer_quarantined_log')
      AND NOT has_table_privilege(current_user, 'public.indexer_event_identity', 'UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege(current_user, 'public.indexer_quarantine_observation', 'UPDATE,DELETE,TRUNCATE')
      AND has_table_privilege(current_user, 'public.indexer_rebuild_hold', 'INSERT')
      AND has_table_privilege(current_user, 'public.indexer_rebuild_hold', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.indexer_rebuild_hold', 'UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege(current_user, 'public.notification_outbox', 'DELETE,TRUNCATE');
    SQL
    )"
      [ "$${permissions}" = 't' ] || { printf '%s\n' 'Indexer runtime ledger or evidence grants are unsafe.' >&2; exit 1; }
      if psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet >/dev/null 2>&1 <<'SQL'
    BEGIN;
    CREATE TABLE public.cotsel_runtime_ddl_probe (id bigint);
    ROLLBACK;
    SQL
      then
        printf '%s\n' 'Indexer runtime role unexpectedly created a table.' >&2
        exit 1
      fi
      verify_connection_denied 'cotsel_ricardian' "$${INDEXER_RUNTIME_USERNAME}"
      verify_connection_denied 'cotsel_treasury' "$${INDEXER_RUNTIME_USERNAME}"

      export PGUSER="$${INDEXER_READER_USERNAME}"
      export PGPASSWORD="$${INDEXER_READER_PASSWORD}"
      psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet -c 'SELECT id FROM public.trade LIMIT 1' >/dev/null
      permissions="$(psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT NOT has_schema_privilege(current_user, 'squid_processor', 'USAGE')
      AND NOT has_table_privilege(current_user, 'public.migrations', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.indexer_quarantined_log', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.indexer_event_identity', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.indexer_quarantine_observation', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.indexer_rebuild_hold', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege(current_user, 'public.notification_outbox', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.escrow_indexer_deployment', 'SELECT');
    SQL
    )"
      [ "$${permissions}" = 't' ] || { printf '%s\n' 'Indexer GraphQL reader can read internal state.' >&2; exit 1; }
      verify_restricted_role 'cotsel_indexer' "$${INDEXER_READER_USERNAME}"
      if psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet -c 'UPDATE public.trade SET paused = paused WHERE false' >/dev/null 2>&1; then
        printf '%s\n' 'Indexer GraphQL reader unexpectedly updated a table.' >&2
        exit 1
      fi
      if psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 --quiet >/dev/null 2>&1 <<'SQL'
    BEGIN;
    CREATE TABLE public.cotsel_reader_ddl_probe (id bigint);
    ROLLBACK;
    SQL
      then
        printf '%s\n' 'Indexer GraphQL reader unexpectedly created a table.' >&2
        exit 1
      fi

      verify_connection_denied 'cotsel_ricardian' "$${INDEXER_READER_USERNAME}"
      verify_connection_denied 'cotsel_treasury' "$${INDEXER_READER_USERNAME}"
    }

    verify_service \
      'cotsel_ricardian' \
      'cotsel_treasury' \
      "$${RICARDIAN_MIGRATION_USERNAME}" \
      "$${RICARDIAN_MIGRATION_PASSWORD}" \
      "$${RICARDIAN_RUNTIME_USERNAME}" \
      "$${RICARDIAN_RUNTIME_PASSWORD}"
    verify_service \
      'cotsel_treasury' \
      'cotsel_ricardian' \
      "$${TREASURY_MIGRATION_USERNAME}" \
      "$${TREASURY_MIGRATION_PASSWORD}" \
      "$${TREASURY_RUNTIME_USERNAME}" \
      "$${TREASURY_RUNTIME_PASSWORD}"

    verify_indexer

    verify_reconciliation_reader() {
      export PGUSER="$${RECONCILIATION_READER_USERNAME}"
      export PGPASSWORD="$${RECONCILIATION_READER_PASSWORD}"
      psql --dbname cotsel_reconciliation --set ON_ERROR_STOP=1 --quiet >/dev/null <<'SQL'
    BEGIN;
    SET LOCAL app.service_name = 'reconciliation';
    SELECT 1 FROM reconcile_trade_containments LIMIT 1;
    ROLLBACK;
    SQL
      verify_restricted_role 'cotsel_reconciliation' "$${RECONCILIATION_READER_USERNAME}"
      if psql --dbname cotsel_reconciliation --set ON_ERROR_STOP=1 --quiet >/dev/null 2>&1 <<'SQL'
    BEGIN;
    SET LOCAL app.service_name = 'reconciliation';
    UPDATE reconcile_trade_containments SET state = state WHERE false;
    ROLLBACK;
    SQL
      then
        printf '%s\n' 'Reconciliation containment reader unexpectedly updated a table.' >&2
        exit 1
      fi
      if psql --dbname cotsel_reconciliation --set ON_ERROR_STOP=1 --quiet >/dev/null 2>&1 <<'SQL'
    BEGIN;
    CREATE TABLE public.cotsel_reconciliation_reader_ddl_probe (id bigint);
    ROLLBACK;
    SQL
      then
        printf '%s\n' 'Reconciliation containment reader unexpectedly created a table.' >&2
        exit 1
      fi
      verify_connection_denied 'cotsel_treasury' "$${RECONCILIATION_READER_USERNAME}"
    }

    verify_reconciliation_reader

    verify_relayer() {
      for identity in MIGRATION RUNTIME; do
        if [ "$${identity}" = MIGRATION ]; then
          export PGUSER="$${RELAYER_MIGRATION_USERNAME}" PGPASSWORD="$${RELAYER_MIGRATION_PASSWORD}"
        else
          export PGUSER="$${RELAYER_RUNTIME_USERNAME}" PGPASSWORD="$${RELAYER_RUNTIME_PASSWORD}"
        fi
        verify_restricted_role cotsel_relayer "$${PGUSER}"
        for service in auth gateway indexer oracle reconciliation ricardian treasury; do
          verify_connection_denied "cotsel_$${service}" "$${PGUSER}"
        done
      done
      permissions="$(psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT count(*) FROM (VALUES ('relayer_signing_requests'), ('relayer_signing_request_events')) AS tables(name)
    WHERE has_table_privilege(current_user, 'public.' || name, 'SELECT')
      AND has_table_privilege(current_user, 'public.' || name, 'INSERT')
      AND NOT has_table_privilege(current_user, 'public.' || name, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER');
    SQL
    )"
      [ "$${permissions}" = 2 ] || { printf '%s\n' 'Relayer runtime requires exactly append-only signing-table grants.' >&2; exit 1; }
      ledger_readonly="$(psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 --quiet --tuples-only --no-align <<'SQL'
    SELECT has_table_privilege(current_user, 'public.cotsel_schema_migrations', 'SELECT')
      AND NOT has_table_privilege(current_user, 'public.cotsel_schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER');
    SQL
    )"
      [ "$${ledger_readonly}" = t ] || { printf '%s\n' 'Relayer migration ledger must remain read-only at runtime.' >&2; exit 1; }
      psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 --quiet >/dev/null <<'SQL'
    BEGIN READ ONLY;
    SET LOCAL app.service_name = 'relayer';
    SELECT 1 FROM public.relayer_signing_requests LIMIT 1;
    SELECT 1 FROM public.relayer_signing_request_events LIMIT 1;
    ROLLBACK;
    SQL
      if psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 --quiet >/dev/null 2>&1 <<'SQL'
    BEGIN;
    CREATE TABLE public.cotsel_relayer_runtime_ddl_probe (id bigint);
    ROLLBACK;
    SQL
      then
        printf '%s\n' 'Relayer runtime unexpectedly created a table.' >&2
        exit 1
      fi
    }

    verify_relayer

    unset RELAYER_MIGRATION_PASSWORD RELAYER_RUNTIME_PASSWORD
    unset INDEXER_MIGRATION_PASSWORD INDEXER_RUNTIME_PASSWORD INDEXER_READER_PASSWORD RECONCILIATION_READER_PASSWORD
    unset RICARDIAN_MIGRATION_PASSWORD RICARDIAN_RUNTIME_PASSWORD TREASURY_MIGRATION_PASSWORD TREASURY_RUNTIME_PASSWORD
    printf '%s\n' 'Cotsel Indexer, Relayer, Treasury, and Ricardian database entitlement verification passed.'
  COMMAND
}

resource "aws_cloudwatch_log_group" "database_entitlement_verification" {
  name              = "/agroasys/cotsel/${var.environment}/database-entitlement-verification"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.platform.arn

  tags = {
    Environment = var.environment
    Service     = "database-entitlement-verification"
  }
}

resource "aws_iam_role" "database_entitlement_verification_execution" {
  name                 = "${local.name_prefix}-db-verifier"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume_role.json
  permissions_boundary = var.database_entitlement_verification_permissions_boundary_arn

  tags = {
    Environment = var.environment
    Service     = "database-entitlement-verification"
  }
}

data "aws_iam_policy_document" "database_entitlement_verification_execution" {
  statement {
    sid       = "GetPublicPostgresImageAuthorization"
    effect    = "Allow"
    actions   = ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"]
    resources = ["*"]
  }

  statement {
    sid    = "WriteEntitlementVerificationLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["${aws_cloudwatch_log_group.database_entitlement_verification.arn}:*"]
  }

  statement {
    sid     = "ReadOnlyEntitlementVerificationSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat(
      flatten([
        for service in values(local.database_bootstrap_services) : [
          service.migration_secret,
          service.runtime_secret,
        ]
      ]),
      [local.database_bootstrap_services.indexer.reader_secret],
      [local.foundation_secret_arns["database/reconciliation/reader"]],
    )
  }

  statement {
    sid       = "DecryptOnlyEntitlementVerificationSecrets"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
}

resource "aws_iam_role_policy" "database_entitlement_verification_execution" {
  name   = "${local.name_prefix}-db-verifier"
  role   = aws_iam_role.database_entitlement_verification_execution.id
  policy = data.aws_iam_policy_document.database_entitlement_verification_execution.json
}

resource "aws_ecs_task_definition" "database_entitlement_verification" {
  family                   = "${local.name_prefix}-database-entitlement-verification"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.database_entitlement_verification_execution.arn
  skip_destroy             = true

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  volume {
    name = "tmp"
  }

  container_definitions = jsonencode([
    {
      name                   = "database-entitlement-verification"
      image                  = "public.ecr.aws/docker/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685"
      essential              = true
      readonlyRootFilesystem = true
      mountPoints            = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
      command                = ["/bin/sh", "-ec", local.database_entitlement_verification_command]
      environment = [
        { name = "COTSEL_POSTGRES_HOST", value = local.postgres_host },
      ]
      secrets = [
        { name = "INDEXER_MIGRATION_PASSWORD", valueFrom = "${local.database_bootstrap_services.indexer.migration_secret}:password::" },
        { name = "INDEXER_MIGRATION_USERNAME", valueFrom = "${local.database_bootstrap_services.indexer.migration_secret}:username::" },
        { name = "INDEXER_RUNTIME_PASSWORD", valueFrom = "${local.database_bootstrap_services.indexer.runtime_secret}:password::" },
        { name = "INDEXER_RUNTIME_USERNAME", valueFrom = "${local.database_bootstrap_services.indexer.runtime_secret}:username::" },
        { name = "INDEXER_READER_PASSWORD", valueFrom = "${local.database_bootstrap_services.indexer.reader_secret}:password::" },
        { name = "INDEXER_READER_USERNAME", valueFrom = "${local.database_bootstrap_services.indexer.reader_secret}:username::" },
        { name = "RECONCILIATION_READER_PASSWORD", valueFrom = "${local.foundation_secret_arns["database/reconciliation/reader"]}:password::" },
        { name = "RECONCILIATION_READER_USERNAME", valueFrom = "${local.foundation_secret_arns["database/reconciliation/reader"]}:username::" },
        { name = "RELAYER_MIGRATION_PASSWORD", valueFrom = "${local.database_bootstrap_services.relayer.migration_secret}:password::" },
        { name = "RELAYER_MIGRATION_USERNAME", valueFrom = "${local.database_bootstrap_services.relayer.migration_secret}:username::" },
        { name = "RELAYER_RUNTIME_PASSWORD", valueFrom = "${local.database_bootstrap_services.relayer.runtime_secret}:password::" },
        { name = "RELAYER_RUNTIME_USERNAME", valueFrom = "${local.database_bootstrap_services.relayer.runtime_secret}:username::" },
        { name = "RICARDIAN_MIGRATION_PASSWORD", valueFrom = "${local.database_bootstrap_services.ricardian.migration_secret}:password::" },
        { name = "RICARDIAN_MIGRATION_USERNAME", valueFrom = "${local.database_bootstrap_services.ricardian.migration_secret}:username::" },
        { name = "RICARDIAN_RUNTIME_PASSWORD", valueFrom = "${local.database_bootstrap_services.ricardian.runtime_secret}:password::" },
        { name = "RICARDIAN_RUNTIME_USERNAME", valueFrom = "${local.database_bootstrap_services.ricardian.runtime_secret}:username::" },
        { name = "TREASURY_MIGRATION_PASSWORD", valueFrom = "${local.database_bootstrap_services.treasury.migration_secret}:password::" },
        { name = "TREASURY_MIGRATION_USERNAME", valueFrom = "${local.database_bootstrap_services.treasury.migration_secret}:username::" },
        { name = "TREASURY_RUNTIME_PASSWORD", valueFrom = "${local.database_bootstrap_services.treasury.runtime_secret}:password::" },
        { name = "TREASURY_RUNTIME_USERNAME", valueFrom = "${local.database_bootstrap_services.treasury.runtime_secret}:username::" },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.database_entitlement_verification.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "verify"
        }
      }
    },
  ])

  depends_on = [aws_iam_role_policy.database_entitlement_verification_execution]
}
