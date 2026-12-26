# Staging service database migrations

## Purpose

Run a Cotsel service schema migration through its dedicated, private ECS task.
This procedure covers `auth`, `gateway`, `oracle`, `reconciliation`,
`ricardian`, and `treasury`. The indexer uses the separate staging indexer
migration runbook.

Long-running tasks cannot retrieve migration credentials and do not run schema
DDL. A successful migration does not deploy or accept a release.

## Preconditions

1. Confirm AWS account `655177116834` and region `ap-south-1`.
2. Confirm the source commit and digest-pinned image under review.
3. Apply only the independently reviewed `staging-platform` Terraform plan.
4. Confirm an encrypted database snapshot or approved point-in-time recovery
   position exists before schema-changing work.
5. Review the exact schema change, forward-fix procedure, expected lock scope,
   and compatibility with the currently running image.
6. Determine whether the baseline targets an empty or populated `public` schema.
7. For a populated schema, confirm the manifest enables reviewed schema adoption.
8. Confirm the pinned schema fingerprint matches a clean PostgreSQL 16 build.
9. Stop if a populated schema does not match its pinned fingerprint.
10. Confirm no migration task for the same service is running.
11. Do not supply credentials, environment variables, or commands as task
    overrides.

## Populated baseline adoption

The first AWS migration can adopt an existing schema. Adoption does not execute
the baseline SQL against the populated database.

The runner performs these controls while it holds the service migration lock:

1. Confirm the migration ledger is absent.
2. Detect existing application objects in `public`.
3. Require `baseline=true` and `adopt_existing_schema=true`.
4. Compute the canonical public-schema fingerprint.
5. Compare it with the manifest `schema_sha256` value.
6. Stop before ledger creation if the values differ.
7. Create the migration ledger only after the fingerprint matches.
8. Record the baseline with `application_mode=adopted`.
9. Record the observed schema fingerprint in the ledger.
10. Preserve all application tables and rows.

Do not add objects to make a mismatched fingerprint pass. Reconcile the schema
through a separate reviewed migration. Do not change a manifest fingerprint to
match an unexplained live schema.

## Resolve non-secret coordinates

From `infra/terraform/staging-platform`, record:

```bash
terraform output -json service_migration_runtimes
terraform output -json runtime_dependencies
terraform output -raw cluster_arn
```

Select the current task family and revision for exactly one service. Record the
private subnet IDs, internal-services security group, data-client security
group, and ECS cluster ARN. Do not read or record a secret value.

## Check the migration ledger and legacy containments

Use the approved `database-metadata-verification` task with the exact reviewed revision.
Follow the [bounded metadata preflight](staging-migration-metadata-preflight.md) procedure.
Its `COTSEL_DB_PREFLIGHT_*` records contain migration metadata and bounded containment counts.
Each database uses a separate read-only snapshot with fixed queries and timeouts.
These records do not prove application-row parity or a consistent snapshot across databases.

The separate `database-parity-verification` task also scans and hashes application data.
Run that task only within an approved recovery window with coordinated writer holds.

Before the migration, compare the task output with the manifest in the reviewed
image. Use `<service>/src/database/migrations.json` for a service database. Use
`indexer/db/migrations.json` for the indexer.

1. Confirm collection exited zero and printed its success message.
2. Find the service's `COTSEL_DB_PREFLIGHT_LEDGER` record.
3. For a populated ledger, require `present=true` and `missing_checksums=0`.
4. Confirm `entries` equals the number of `COTSEL_DB_PREFLIGHT_MIGRATION` records for that service.
5. Compare the records in order with the leading entries of the image manifest.
6. Match both `version` and `sha256` for every applied migration.
7. Match each service migration's `schema_sha256` against the manifest.
8. Stop if a ledger entry is missing from the manifest or any checksum differs.
9. Stop on missing ledger evidence unless the approved plan covers baseline adoption.

For the initial signed reconciliation cutover, require both legacy containment
counts to be zero. Confirm `signed_runs_present=false` and migration
`202611230002` is absent. Repeat the check after stopping the old writers.
Follow [legacy incident recovery](reconciliation-signed-findings.md#recover-a-legacy-incident)
if either containment count is nonzero.

After the migration, compare all expected entries, including the new schema
head. Keep the preflight records with the migration task evidence. A successful
collection records observed state. Source and restore parity requires the
separate [backup and restore procedure](postgres-backup-restore-recovery.md).

## Run one migration

```bash
aws ecs run-task \
  --region ap-south-1 \
  --cluster <cluster-arn> \
  --task-definition <service-task-family>:<task-revision> \
  --launch-type FARGATE \
  --network-configuration 'awsvpcConfiguration={subnets=[<private-subnet-1>,<private-subnet-2>],securityGroups=[<internal-services-security-group>,<data-client-security-group>],assignPublicIp=DISABLED}'
```

The request must contain no `overrides` object. Record the returned task ARN.

## Recover the gateway nonce policy migration

Before migration `202612260027`, stage the matching gateway image and a reviewed recovery image with the same migration manifest.
Verify the recovery image contains the previous compatible gateway application code and the current migration files.
Drain gateway writers before running the migration. Keep signing stopped throughout recovery.

If lock acquisition fails, check that the ledger still ends at `202612230026`.
Use the previous gateway only while its full manifest and schema checks pass.
After commit, use the matching recovery image and rerun the immutable migration job.
The original previous image rejects the new ledger. Never remove a ledger row or disable row security.
Confirm no migration is pending. Verify nonce ownership, reservation events, session isolation and readiness before reopening traffic.

## Verify before deployment

1. Wait for the task to stop:

   ```bash
   aws ecs wait tasks-stopped \
     --region ap-south-1 \
     --cluster <cluster-arn> \
     --tasks <task-arn>
   ```

2. Verify the stopped reason and exit code:

   ```bash
   aws ecs describe-tasks \
     --region ap-south-1 \
     --cluster <cluster-arn> \
     --tasks <task-arn> \
     --query 'tasks[0].{taskDefinition:taskDefinitionArn,stoppedReason:stoppedReason,containers:containers[].{name:name,exitCode:exitCode,reason:reason}}'
   ```

3. Confirm the single migration container exited `0`.
4. Inspect the `migrate` log stream in the service CloudWatch log group and
   confirm the success marker names the expected service.
5. Compare the migration ledger with the image manifest through the approved verifier task.
6. For adoption, confirm `application_mode=adopted` and the manifest fingerprint.
7. Confirm application table counts and critical row counts did not change.
8. Confirm CloudTrail `RunTask` evidence has no command or environment
   overrides.
9. Run the service-specific schema/entitlement check, then deploy the matching
   long-running image revision.
10. Confirm the runtime task definition has no migration secret ARN.
11. Confirm the runtime application image contains no startup migration path.
12. Confirm the runtime role can read only its migration ledger rows.
13. Prove startup fails when the expected ledger row is missing or changed.
14. Prove startup, health, and a representative authenticated read.

## Failure handling

Do not blindly retry. Preserve the task ARN, revision, exit code, redacted log
stream, and database recovery position. A fingerprint mismatch is a stop
condition. Investigate drift and use a reviewed forward fix. Do not overwrite
the expected fingerprint. Use the approved restore procedure when required.

## Evidence record

Record the service, source commit, image digest, task definition revision, task
ARN, database recovery position, UTC timestamps, exit code, redacted log stream,
post-migration schema identity, ledger application mode, schema fingerprint,
unchanged critical counts, operator, and independent reviewer. Never record
database credentials, connection strings, or secret values.
