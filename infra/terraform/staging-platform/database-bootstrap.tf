locals {
  database_bootstrap_services = {
    indexer = {
      database_name    = "cotsel_indexer"
      migration_role   = "cotsel_indexer_migrator"
      migration_secret = aws_secretsmanager_secret.platform["database/indexer/migration"].arn
      reader_role      = "cotsel_indexer_reader"
      reader_secret    = local.foundation_secret_arns["database/indexer/reader"]
      runtime_role     = "cotsel_indexer_app"
      runtime_secret   = aws_secretsmanager_secret.platform["database/indexer/runtime"].arn
    }
    relayer = {
      database_name    = "cotsel_relayer"
      migration_role   = "cotsel_relayer_migrator"
      migration_secret = aws_secretsmanager_secret.platform["database/relayer/migration"].arn
      runtime_role     = "cotsel_relayer_runtime"
      runtime_secret   = aws_secretsmanager_secret.platform["database/relayer/runtime"].arn
    }
    ricardian = {
      database_name    = "cotsel_ricardian"
      migration_role   = "cotsel_ricardian_migrator"
      migration_secret = aws_secretsmanager_secret.platform["database/ricardian/migration"].arn
      runtime_role     = "cotsel_ricardian_runtime"
      runtime_secret   = aws_secretsmanager_secret.platform["database/ricardian/runtime"].arn
    }
    treasury = {
      database_name    = "cotsel_treasury"
      migration_role   = "cotsel_treasury_migrator"
      migration_secret = aws_secretsmanager_secret.platform["database/treasury/migration"].arn
      runtime_role     = "cotsel_treasury_runtime"
      runtime_secret   = aws_secretsmanager_secret.platform["database/treasury/runtime"].arn
    }
  }

  database_bootstrap_command = <<-COMMAND
    set -eu

    : "$${MASTER_USERNAME:?MASTER_USERNAME is required}"
    : "$${MASTER_PASSWORD:?MASTER_PASSWORD is required}"
    : "$${INDEXER_MIGRATION_USERNAME:?INDEXER_MIGRATION_USERNAME is required}"
    : "$${INDEXER_MIGRATION_PASSWORD:?INDEXER_MIGRATION_PASSWORD is required}"
    : "$${INDEXER_RUNTIME_USERNAME:?INDEXER_RUNTIME_USERNAME is required}"
    : "$${INDEXER_RUNTIME_PASSWORD:?INDEXER_RUNTIME_PASSWORD is required}"
    : "$${INDEXER_READER_USERNAME:?INDEXER_READER_USERNAME is required}"
    : "$${INDEXER_READER_PASSWORD:?INDEXER_READER_PASSWORD is required}"
    : "$${RECONCILIATION_MIGRATION_USERNAME:?RECONCILIATION_MIGRATION_USERNAME is required}"
    : "$${RECONCILIATION_MIGRATION_PASSWORD:?RECONCILIATION_MIGRATION_PASSWORD is required}"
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

    [ "$${INDEXER_MIGRATION_USERNAME}" = 'cotsel_indexer_migrator' ]
    [ "$${INDEXER_RUNTIME_USERNAME}" = 'cotsel_indexer_app' ]
    [ "$${INDEXER_READER_USERNAME}" = 'cotsel_indexer_reader' ]
    [ "$${RECONCILIATION_MIGRATION_USERNAME}" = 'cotsel_reconciliation_migrator' ]
    [ "$${RECONCILIATION_READER_USERNAME}" = 'cotsel_reconciliation_reader' ]
    [ "$${RELAYER_MIGRATION_USERNAME}" = 'cotsel_relayer_migrator' ]
    [ "$${RELAYER_RUNTIME_USERNAME}" = 'cotsel_relayer_runtime' ]
    [ "$${RICARDIAN_MIGRATION_USERNAME}" = 'cotsel_ricardian_migrator' ]
    [ "$${RICARDIAN_RUNTIME_USERNAME}" = 'cotsel_ricardian_runtime' ]
    [ "$${TREASURY_MIGRATION_USERNAME}" = 'cotsel_treasury_migrator' ]
    [ "$${TREASURY_RUNTIME_USERNAME}" = 'cotsel_treasury_runtime' ]

    export PGHOST='${local.postgres_host}'
    export PGPORT='5432'
    export PGSSLMODE='verify-full'
    export PGSSLROOTCERT='/tmp/aws-rds-global-bundle.pem'
    export PGUSER="$${MASTER_USERNAME}"
    export PGPASSWORD="$${MASTER_PASSWORD}"

    # The bootstrap image is the upstream PostgreSQL image, so it does not
    # contain AWS RDS roots. Fetch the same pinned public bundle used by the
    # Cotsel runtime images before any database connection is attempted.
    umask 077
    trap 'rm -f "$${PGSSLROOTCERT}"' EXIT HUP INT TERM
    wget --quiet -O "$${PGSSLROOTCERT}" 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem'
    printf '%s  %s\n' '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b' "$${PGSSLROOTCERT}" | sha256sum -c -s

    psql --dbname postgres --set ON_ERROR_STOP=1 <<SQL
    \getenv indexer_migration_password INDEXER_MIGRATION_PASSWORD
    \getenv indexer_runtime_password INDEXER_RUNTIME_PASSWORD
    \getenv indexer_reader_password INDEXER_READER_PASSWORD
    \getenv reconciliation_migration_password RECONCILIATION_MIGRATION_PASSWORD
    \getenv reconciliation_reader_password RECONCILIATION_READER_PASSWORD
    \getenv ricardian_migration_password RICARDIAN_MIGRATION_PASSWORD
    \getenv ricardian_runtime_password RICARDIAN_RUNTIME_PASSWORD
    \getenv treasury_migration_password TREASURY_MIGRATION_PASSWORD
    \getenv treasury_runtime_password TREASURY_RUNTIME_PASSWORD
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_indexer_migrator')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_indexer_migrator')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_indexer_app')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_indexer_app')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_indexer_reader')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_indexer_reader')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_reconciliation_reader')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_reconciliation_reader')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_ricardian_migrator')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_ricardian_migrator')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_ricardian_runtime')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_ricardian_runtime')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_treasury_migrator')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_treasury_migrator')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', 'cotsel_treasury_runtime')
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cotsel_treasury_runtime')
    \gexec
    SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', role_name)
    FROM (VALUES ('cotsel_relayer_migrator'), ('cotsel_relayer_runtime')) AS roles(role_name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name)
    \gexec
    ALTER ROLE cotsel_indexer_migrator LOGIN PASSWORD :'indexer_migration_password';
    ALTER ROLE cotsel_indexer_app LOGIN PASSWORD :'indexer_runtime_password';
    ALTER ROLE cotsel_indexer_reader LOGIN PASSWORD :'indexer_reader_password';
    ALTER ROLE cotsel_reconciliation_reader LOGIN PASSWORD :'reconciliation_reader_password';
    ALTER ROLE cotsel_ricardian_migrator LOGIN PASSWORD :'ricardian_migration_password';
    ALTER ROLE cotsel_ricardian_runtime LOGIN PASSWORD :'ricardian_runtime_password';
    ALTER ROLE cotsel_treasury_migrator LOGIN PASSWORD :'treasury_migration_password';
    ALTER ROLE cotsel_treasury_runtime LOGIN PASSWORD :'treasury_runtime_password';
    SELECT format('CREATE DATABASE %I OWNER %I', 'cotsel_indexer', 'cotsel_indexer_migrator')
    WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cotsel_indexer')
    \gexec
    SELECT format('CREATE DATABASE %I OWNER %I', 'cotsel_ricardian', 'cotsel_ricardian_migrator')
    WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cotsel_ricardian')
    \gexec
    SELECT format('CREATE DATABASE %I OWNER %I', 'cotsel_treasury', 'cotsel_treasury_migrator')
    WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cotsel_treasury')
    \gexec
    -- The shared reconciliation database is owned by the RDS administrator,
    -- not the migration role. Database-level grants must be applied here.
    REVOKE ALL ON DATABASE cotsel_reconciliation FROM cotsel_reconciliation_reader;
    GRANT CONNECT ON DATABASE cotsel_reconciliation TO cotsel_reconciliation_reader;
    SQL

    # Oracle consults reconciliation containment before progressing a trade.
    # It has a separate reader identity so a compromise cannot write, release,
    # or erase the control it is supposed to enforce.
    # The reconciliation migration role owns the database objects, so it also
    # applies the current and future reader grants.
    psql --dbname cotsel_reconciliation --set ON_ERROR_STOP=1 <<SQL
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    REVOKE ALL ON SCHEMA public FROM cotsel_reconciliation_reader;
    GRANT USAGE ON SCHEMA public TO cotsel_reconciliation_reader;
    SQL

    export PGUSER="$${RECONCILIATION_MIGRATION_USERNAME}"
    export PGPASSWORD="$${RECONCILIATION_MIGRATION_PASSWORD}"
    psql --dbname cotsel_reconciliation --set ON_ERROR_STOP=1 <<SQL
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM cotsel_reconciliation_reader;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM cotsel_reconciliation_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO cotsel_reconciliation_reader;
    -- PostgreSQL only lets the object owner set future-table privileges.
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM cotsel_reconciliation_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM cotsel_reconciliation_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cotsel_reconciliation_reader;
    SQL

    export PGUSER="$${MASTER_USERNAME}"
    export PGPASSWORD="$${MASTER_PASSWORD}"
    psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 <<SQL
    BEGIN;
    GRANT cotsel_indexer_app, cotsel_indexer_migrator TO CURRENT_USER;
    REVOKE ALL ON DATABASE cotsel_indexer FROM PUBLIC;
    REVOKE ALL ON DATABASE cotsel_indexer FROM cotsel_indexer_app, cotsel_indexer_reader;
    GRANT CONNECT ON DATABASE cotsel_indexer TO cotsel_indexer_migrator, cotsel_indexer_app, cotsel_indexer_reader;
    REASSIGN OWNED BY cotsel_indexer_app TO cotsel_indexer_migrator;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    ALTER SCHEMA public OWNER TO cotsel_indexer_migrator;
    REVOKE ALL ON SCHEMA public FROM cotsel_indexer_app, cotsel_indexer_reader;
    GRANT USAGE, CREATE ON SCHEMA public TO cotsel_indexer_migrator;
    GRANT USAGE ON SCHEMA public TO cotsel_indexer_app, cotsel_indexer_reader;
    CREATE SCHEMA IF NOT EXISTS squid_processor AUTHORIZATION cotsel_indexer_migrator;
    ALTER SCHEMA squid_processor OWNER TO cotsel_indexer_migrator;
    ALTER DATABASE cotsel_indexer OWNER TO cotsel_indexer_migrator;
    REVOKE ALL ON SCHEMA squid_processor FROM PUBLIC;
    REVOKE ALL ON SCHEMA squid_processor FROM cotsel_indexer_app, cotsel_indexer_reader;
    GRANT USAGE, CREATE ON SCHEMA squid_processor TO cotsel_indexer_migrator;
    GRANT USAGE ON SCHEMA squid_processor TO cotsel_indexer_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM cotsel_indexer_app, cotsel_indexer_reader;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM cotsel_indexer_app, cotsel_indexer_reader;
    REVOKE ALL ON ALL TABLES IN SCHEMA squid_processor FROM cotsel_indexer_app, cotsel_indexer_reader;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA squid_processor FROM cotsel_indexer_app, cotsel_indexer_reader;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cotsel_indexer_app;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO cotsel_indexer_reader;
    GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO cotsel_indexer_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA squid_processor TO cotsel_indexer_app;
    GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA squid_processor TO cotsel_indexer_app;
    REVOKE cotsel_indexer_app, cotsel_indexer_migrator FROM CURRENT_USER;
    COMMIT;
    SQL

    export PGUSER="$${INDEXER_MIGRATION_USERNAME}"
    export PGPASSWORD="$${INDEXER_MIGRATION_PASSWORD}"
    psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 <<SQL
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM cotsel_indexer_app, cotsel_indexer_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM cotsel_indexer_app, cotsel_indexer_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA squid_processor REVOKE ALL ON TABLES FROM cotsel_indexer_app, cotsel_indexer_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA squid_processor REVOKE ALL ON SEQUENCES FROM cotsel_indexer_app, cotsel_indexer_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cotsel_indexer_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cotsel_indexer_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO cotsel_indexer_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA squid_processor GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cotsel_indexer_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA squid_processor GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO cotsel_indexer_app;
    SQL

    export PGUSER="$${MASTER_USERNAME}"
    export PGPASSWORD="$${MASTER_PASSWORD}"
    psql --dbname cotsel_ricardian --set ON_ERROR_STOP=1 <<SQL
    REVOKE ALL ON DATABASE cotsel_ricardian FROM PUBLIC;
    GRANT CONNECT ON DATABASE cotsel_ricardian TO cotsel_ricardian_migrator, cotsel_ricardian_runtime;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE, CREATE ON SCHEMA public TO cotsel_ricardian_migrator;
    GRANT USAGE ON SCHEMA public TO cotsel_ricardian_runtime;
    SQL

    # PostgreSQL only lets the object-creating role set its default privileges.
    # Connect as each migrator so future migrations grant the runtime role access.
    export PGUSER="$${RICARDIAN_MIGRATION_USERNAME}"
    export PGPASSWORD="$${RICARDIAN_MIGRATION_PASSWORD}"
    psql --dbname cotsel_ricardian --set ON_ERROR_STOP=1 <<SQL
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cotsel_ricardian_runtime;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO cotsel_ricardian_runtime;
    SQL

    export PGUSER="$${MASTER_USERNAME}"
    export PGPASSWORD="$${MASTER_PASSWORD}"
    psql --dbname cotsel_treasury --set ON_ERROR_STOP=1 <<SQL
    REVOKE ALL ON DATABASE cotsel_treasury FROM PUBLIC;
    GRANT CONNECT ON DATABASE cotsel_treasury TO cotsel_treasury_migrator, cotsel_treasury_runtime;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE, CREATE ON SCHEMA public TO cotsel_treasury_migrator;
    GRANT USAGE ON SCHEMA public TO cotsel_treasury_runtime;
    SQL

    export PGUSER="$${TREASURY_MIGRATION_USERNAME}"
    export PGPASSWORD="$${TREASURY_MIGRATION_PASSWORD}"
    psql --dbname cotsel_treasury --set ON_ERROR_STOP=1 <<SQL
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cotsel_treasury_runtime;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO cotsel_treasury_runtime;
    SQL

    export PGUSER="$${MASTER_USERNAME}"
    export PGPASSWORD="$${MASTER_PASSWORD}"
    psql --dbname postgres --set ON_ERROR_STOP=1 <<SQL
    SELECT count(*) = 2 AS relayer_roles_restricted FROM pg_roles r
    WHERE r.rolname IN ('cotsel_relayer_migrator', 'cotsel_relayer_runtime')
      AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)
    \gset
    \if :relayer_roles_restricted
    \else
    \echo Relayer roles have unexpected privileges or memberships.
    SELECT 1 / 0 AS relayer_role_drift;
    \endif
    -- Stop before enabling credentials if existing database ACLs permit access.
    -- PUBLIC CONNECT cannot be denied by a per-role REVOKE. Its correction
    -- requires separately reviewed ACL changes for the existing database owners.
    SELECT count(*) = 7 AND bool_and(NOT (
      has_database_privilege('cotsel_relayer_migrator', oid, 'CONNECT')
      OR has_database_privilege('cotsel_relayer_runtime', oid, 'CONNECT')
    )) AS relayer_isolated FROM pg_database
    WHERE datname IN ('cotsel_auth', 'cotsel_gateway', 'cotsel_indexer', 'cotsel_oracle', 'cotsel_reconciliation', 'cotsel_ricardian', 'cotsel_treasury')
    \gset
    \if :relayer_isolated
    \else
    \echo Relayer isolation failed: obtain reviewed CONNECT ACL corrections from the existing database owners.
    SELECT 1 / 0 AS relayer_isolation_failed;
    \endif
    -- The bootstrap identity owns the database. Only the migrator owns its tables.
    SELECT 'CREATE DATABASE cotsel_relayer WITH ALLOW_CONNECTIONS FALSE'
    WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cotsel_relayer')
    \gexec
    SELECT pg_get_userbyid(datdba) = current_user AS relayer_owner_valid
    FROM pg_database WHERE datname = 'cotsel_relayer' \gset
    \if :relayer_owner_valid
    \else
    \echo Relayer database ownership differs from the bootstrap identity.
    SELECT 1 / 0 AS relayer_owner_mismatch;
    \endif
    BEGIN;
    REVOKE ALL ON DATABASE cotsel_relayer FROM PUBLIC, cotsel_relayer_migrator, cotsel_relayer_runtime;
    GRANT CONNECT ON DATABASE cotsel_relayer TO cotsel_relayer_migrator, cotsel_relayer_runtime;
    SELECT NOT EXISTS (
      SELECT 1 FROM pg_roles WHERE rolname ~ '^cotsel_(auth|gateway|indexer|oracle|reconciliation|ricardian|treasury)_'
        AND has_database_privilege(oid, 'cotsel_relayer', 'CONNECT')
    ) AS relayer_owners_isolated \gset
    \if :relayer_owners_isolated
    \else
    \echo Relayer isolation failed: an existing service role can connect to the relayer database.
    SELECT 1 / 0 AS relayer_foreign_role_access;
    \endif
    ALTER DATABASE cotsel_relayer ALLOW_CONNECTIONS TRUE;
    COMMIT;
    SQL

    psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 <<SQL
    \getenv relayer_migration_password RELAYER_MIGRATION_PASSWORD
    \getenv relayer_runtime_password RELAYER_RUNTIME_PASSWORD
    BEGIN;
    REVOKE ALL ON SCHEMA public FROM PUBLIC, cotsel_relayer_migrator, cotsel_relayer_runtime;
    GRANT USAGE, CREATE ON SCHEMA public TO cotsel_relayer_migrator;
    GRANT USAGE ON SCHEMA public TO cotsel_relayer_runtime;
    ALTER ROLE cotsel_relayer_migrator LOGIN PASSWORD :'relayer_migration_password';
    ALTER ROLE cotsel_relayer_runtime LOGIN PASSWORD :'relayer_runtime_password';
    COMMIT;
    SQL

    export PGUSER="$${RELAYER_MIGRATION_USERNAME}"
    export PGPASSWORD="$${RELAYER_MIGRATION_PASSWORD}"
    psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 <<SQL
    -- The migration grants INSERT only on the two immutable signing tables.
    -- Keep the migration ledger and future tables read-only by default.
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM cotsel_relayer_runtime;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM cotsel_relayer_runtime;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cotsel_relayer_runtime;
    SQL

    unset RELAYER_MIGRATION_PASSWORD RELAYER_RUNTIME_PASSWORD
    unset MASTER_PASSWORD INDEXER_MIGRATION_PASSWORD INDEXER_RUNTIME_PASSWORD INDEXER_READER_PASSWORD
    unset RECONCILIATION_MIGRATION_PASSWORD RECONCILIATION_READER_PASSWORD
    unset RICARDIAN_MIGRATION_PASSWORD RICARDIAN_RUNTIME_PASSWORD TREASURY_MIGRATION_PASSWORD TREASURY_RUNTIME_PASSWORD
    printf '%s\n' 'Cotsel Indexer, Reconciliation, Relayer, Treasury, and Ricardian database roles and grants are configured.'
  COMMAND
}

resource "aws_cloudwatch_log_group" "database_bootstrap" {
  name              = "/agroasys/cotsel/${var.environment}/database-bootstrap"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.platform.arn

  tags = {
    Environment = var.environment
    Service     = "database-bootstrap"
  }
}

resource "aws_iam_role" "database_bootstrap_execution" {
  name                 = "agroasys-cotsel-staging-db-bootstrap-execution"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume_role.json
  permissions_boundary = var.database_bootstrap_permissions_boundary_arn

  tags = {
    Environment = var.environment
    Service     = "database-bootstrap"
  }
}

data "aws_iam_policy_document" "database_bootstrap_execution" {
  statement {
    sid       = "GetPublicPostgresImageAuthorization"
    effect    = "Allow"
    actions   = ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"]
    resources = ["*"]
  }

  statement {
    sid    = "WriteBootstrapLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["${aws_cloudwatch_log_group.database_bootstrap.arn}:*"]
  }

  statement {
    sid     = "ReadOnlyDatabaseBootstrapSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat(
      [local.postgres_master_secret_arn],
      [for service in values(local.database_bootstrap_services) : service.migration_secret],
      [for service in values(local.database_bootstrap_services) : service.runtime_secret],
      [local.database_bootstrap_services.indexer.reader_secret],
      [aws_secretsmanager_secret.platform["database/reconciliation/migration"].arn],
      [local.foundation_secret_arns["database/reconciliation/reader"]],
    )
  }

  statement {
    sid     = "DecryptOnlyDatabaseBootstrapSecrets"
    effect  = "Allow"
    actions = ["kms:Decrypt"]
    resources = [
      local.data_kms_key_arn,
      aws_kms_key.platform.arn,
    ]
  }
}

resource "aws_iam_role_policy" "database_bootstrap_execution" {
  name   = "agroasys-cotsel-staging-db-bootstrap-execution"
  role   = aws_iam_role.database_bootstrap_execution.id
  policy = data.aws_iam_policy_document.database_bootstrap_execution.json
}

resource "aws_ecs_task_definition" "database_bootstrap" {
  family                   = "${local.name_prefix}-database-bootstrap"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.database_bootstrap_execution.arn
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
      name                   = "database-bootstrap"
      image                  = "public.ecr.aws/docker/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685"
      essential              = true
      readonlyRootFilesystem = true
      mountPoints            = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
      command                = ["/bin/sh", "-ec", local.database_bootstrap_command]
      secrets = [
        { name = "MASTER_PASSWORD", valueFrom = "${local.postgres_master_secret_arn}:password::" },
        { name = "MASTER_USERNAME", valueFrom = "${local.postgres_master_secret_arn}:username::" },
        { name = "INDEXER_MIGRATION_PASSWORD", valueFrom = "${local.database_bootstrap_services.indexer.migration_secret}:password::" },
        { name = "INDEXER_MIGRATION_USERNAME", valueFrom = "${local.database_bootstrap_services.indexer.migration_secret}:username::" },
        { name = "INDEXER_RUNTIME_PASSWORD", valueFrom = "${local.database_bootstrap_services.indexer.runtime_secret}:password::" },
        { name = "INDEXER_RUNTIME_USERNAME", valueFrom = "${local.database_bootstrap_services.indexer.runtime_secret}:username::" },
        { name = "INDEXER_READER_PASSWORD", valueFrom = "${local.database_bootstrap_services.indexer.reader_secret}:password::" },
        { name = "INDEXER_READER_USERNAME", valueFrom = "${local.database_bootstrap_services.indexer.reader_secret}:username::" },
        { name = "RECONCILIATION_MIGRATION_PASSWORD", valueFrom = "${aws_secretsmanager_secret.platform["database/reconciliation/migration"].arn}:password::" },
        { name = "RECONCILIATION_MIGRATION_USERNAME", valueFrom = "${aws_secretsmanager_secret.platform["database/reconciliation/migration"].arn}:username::" },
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
          awslogs-group         = aws_cloudwatch_log_group.database_bootstrap.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "bootstrap"
        }
      }
    },
  ])

  depends_on = [aws_iam_role_policy.database_bootstrap_execution]
}
