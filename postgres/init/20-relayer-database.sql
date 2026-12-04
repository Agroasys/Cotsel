-- Local Compose only. ECS uses the reviewed database bootstrap task.
\getenv runtime_user RELAYER_DB_RUNTIME_USER
\getenv runtime_password RELAYER_DB_RUNTIME_PASSWORD
\getenv migration_user RELAYER_DB_MIGRATION_USER
\getenv migration_password RELAYER_DB_MIGRATION_PASSWORD
SELECT 1 / CASE WHEN :'runtime_user' = 'cotsel_relayer_app' AND length(:'runtime_password') > 0
    AND :'migration_user' = 'cotsel_relayer_migrator' AND length(:'migration_password') > 0
    AND :'runtime_user' <> :'migration_user' THEN 1 ELSE 0 END;
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'runtime_user', :'runtime_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'runtime_user') \gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'migration_user', :'migration_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'migration_user') \gexec
SELECT 1 / CASE WHEN NOT EXISTS (
    SELECT FROM pg_roles r WHERE rolname IN (:'runtime_user', :'migration_user')
    AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls
        OR EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid))
) THEN 1 ELSE 0 END;
SELECT format('CREATE DATABASE cotsel_relayer OWNER %I', :'migration_user')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'cotsel_relayer') \gexec
SELECT 1 / CASE WHEN (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'cotsel_relayer')
    = :'migration_user' THEN 1 ELSE 0 END;
\connect cotsel_relayer
REVOKE ALL ON DATABASE cotsel_relayer FROM PUBLIC;
SELECT format('GRANT CONNECT ON DATABASE cotsel_relayer TO %I, %I', :'runtime_user', :'migration_user') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'runtime_user') \gexec
SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', :'migration_user') \gexec
