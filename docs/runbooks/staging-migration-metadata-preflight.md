# Staging migration metadata preflight

## Purpose and scope

Audience: staging release operators and independent reviewers.
Inspect migration ledgers and legacy reconciliation counts before a separately approved schema migration.
This task does not compare application rows or prove cross-database recovery parity.

The task uses runtime credentials, verified database TLS and fixed read-only queries.
Each database uses a separate snapshot.
Connection, query, lock and process timeouts bound each check.
Ledger output stops at 256 entries; containment counts stop at 10,000 per blocking state.
Exceeding either bound fails collection.
A failed check suppresses all collected metadata and the success marker.

## Prerequisites

1. Confirm AWS account `655177116834` and region `ap-south-1`.
2. Confirm the exact reviewed source and its successful required checks.
3. Obtain approval for the immutable registration plan and any required same-person exception.
4. Obtain separate approval for the read-only task execution and expected database load.
5. Confirm private subnet routing, existing runtime credentials and the database CA bundle remain valid.

Do not create new grants or use migration credentials to satisfy this task.
The full parity checker requires a separate recovery window with coordinated writer holds.

## Register the task

1. Select `action=plan`, `root=staging-platform` and `deployment_stage=database-metadata-preflight` in the Terraform workflow.
2. Supply the reviewed release image tag, certificates and Base Sepolia contract selection.
3. Review the exact saved plan, checksum, S3 version and source identity.
4. Require exactly one metadata-task registration or retained replacement.
5. Reject service, network, IAM, secret, financial-policy, monitoring or migration-task changes.
6. Apply only the approved saved plan with the same deployment stage.
7. Verify the registration result.
8. Retain the exact task-definition ARN.

The workflow validates the stage before planning.
It validates rendered scope before storing the plan and again before applying it.
The S3 metadata binds the stage to the saved plan.
A merge does not authorize infrastructure apply, task execution or issue closure.
The default `full` stage retains the full deployment scope and requires its own review.

## Resolve private coordinates

From `infra/terraform/staging-platform`, read only these approved Terraform outputs:

```bash
terraform output -json database_metadata_verification_runtime
terraform output -json runtime_dependencies
terraform output -raw cluster_arn
```

1. Record the metadata task family, revision and execution role.
2. Record the private subnet IDs, internal-services security group and data-client security group.
3. Confirm the task has no application task role or migration credential selector.
4. Compare the task command, image digest and secret references with the approved source.

Do not read or record secret values.

## Execute the approved read

Before execution, confirm separate approval and no command, environment or credential overrides.

```bash
aws ecs run-task \
  --region ap-south-1 \
  --cluster <cluster-arn> \
  --task-definition <metadata-task-family>:<task-revision> \
  --launch-type FARGATE \
  --network-configuration 'awsvpcConfiguration={subnets=[<private-subnet-1>,<private-subnet-2>],securityGroups=[<internal-services-security-group>,<data-client-security-group>],assignPublicIp=DISABLED}'
```

The eighth database requires the separately reviewed relayer secrets, permissions, bootstrap, and migration.
Do not run the expanded collector against an older seven-database installation.
Keep signing disabled while prerequisites are missing.

1. Record the returned task ARN.
2. Wait for the task to stop.
3. Require a zero exit code from the single metadata container.
4. Read its `metadata` stream in `/agroasys/cotsel/staging/database-parity-verification`.
5. Require `Cotsel migration preflight collection passed.` after all eight service records.
6. Compare each applied migration with the leading entries of its reviewed image manifest.
7. Stop on conflicting entries or unexplained legacy containment counts.
8. Require an approved baseline-adoption plan before accepting a missing ledger.
9. Require a recorded disposition before accepting historical missing indexer checksums.
10. Retain the task ARN, CloudTrail request, logs, image identity and reviewed manifest.

Indexer historical checksums can be missing; the output records that limitation explicitly.
Missing checksums require a separate acceptance disposition, not a fabricated fingerprint.
A successful read does not authorize a schema migration or establish safe business resumption.
Repeat required metadata checks after the approved writer hold, before migration.

## Failure and recovery

1. Keep running service counts and task references unchanged after registration or read failures.
2. Diagnose the fixed task definition and its protected secret references.
3. Submit corrections through another reviewed source change and saved plan.

Do not retry with privileged credentials or task overrides.
The task never changes application state, grants or migration ledgers.
Older task revisions remain registered when a replacement is applied.
