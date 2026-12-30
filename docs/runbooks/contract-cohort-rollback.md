# Contract-cohort rollback

## Purpose and audience

Protocol, Finance, Operations, and Release use this procedure for a non-upgradeable escrow incident.
Use it to stop new trades or return intake to an accepted previous deployment.
This procedure does not move active funds between contracts.
Each contract remains authoritative for its own trades and funds.

## Prerequisites

Create an incident record before execution. Include these items:

- Incident reference and decision owner.
- Current and rollback addresses, chain IDs, deployment blocks, ABI hashes, and bytecode hashes.
- Application and indexer artifact digests.
- Active trade count and USDC exposure for each contract.
- Paused scopes, affected journeys, and known compatibility limits.
- Named Protocol, Finance, Operations, and Release approvers.

Do not continue if an address, artifact, role, exposure value, or owner is unknown.
Use the [v2 rollback record schema](../../integration/contract-cohort-rollback.v2.schema.json).
Use the [evidence document schema](../../integration/contract-cohort-evidence.v1.schema.json) for archived JSON payloads.

The indexer accepts one `INDEXER_CONTRACT_ADDRESS` per deployment.
The implementation candidate supplies isolated Compose materialization, original-cohort discovery, and observed financial reports.
Each runtime uses a separate project, private network, database volume, service origins, and signer identities.
Trade numbers remain local to their original cohort. Shared references require the chain and contract address.

The staging Terraform root still describes one cohort.
Do not duplicate that root against the same state, resources, or fixed service names.
Use the separately reviewed isolation topology for the controlled drill.
Source and local tests do not prove intended-environment isolation, high availability, monitoring, or custody.
Until those controls receive acceptance, keep intake stopped. Use a governed forward fix if compatibility cannot be proved.

## Containment

1. Stop new trade intake at the gateway and user interface.
2. Pause the smallest contract scope that contains the incident.
3. Record the pause transaction hash and incident reference.
4. Disable deployment promotion for the affected release.
5. Disable configuration changes for the affected release.
6. Preserve gateway, indexer, Oracle, treasury, RPC, and contract logs.
7. Notify Finance and Operations that existing trades remain bound to their original contract.

Set `GATEWAY_NEW_TRADE_INTAKE_PAUSED=true` for the Gateway.
Set `RELAYER_NEW_TRADE_INTAKE_PAUSED=true` for the relayer.
Staging Terraform sets both values through `new_trade_intake_paused`.
The Terraform variable defaults to `true`.
The staging workflow uses the repository variable `COTSEL_STAGING_NEW_TRADE_INTAKE_PAUSED` and defaults it to `true`.
Both processes read their flags at startup.
Deploy the paused configuration before moving the intake route.
Stop the preceding instances before moving the intake route.
Verify that no old instance can receive new requests or start a new trade.

The Gateway rejects new funding handoffs and gasless create-trade execution while paused.
The relayer rejects signing for `create_trade` while paused.
Existing-trade observation and eligible progression continue on the original contract.
Inventory accepted and in-flight requests before a cohort change.
Resolve each ambiguous signing or broadcast outcome under its original transaction identity.

## Prepare candidate and incident evidence

Record both candidates with their original versioned manifests and evidence indexes.
Retain the source inventory, migration manifests and SQL, artifact provenance, required SBOMs, and indexed evidence.
Retain the ABI JSON bytes used to calculate the manifest digest.
Retain deployed runtime bytecode in the hexadecimal form used to calculate the manifest digest.
The resolver checks each cohort against its own Git commit.
Preserve historical manifests as written.
A missing, incomplete, or incompatible historical candidate prevents rollback to that candidate.

Record redacted database names, HTTPS service origins, and Oracle and relayer addresses for each cohort.
Use separate databases, origins, trade namespaces, and signer addresses.
Record a separate incident configuration snapshot for each cohort.
Keep `intakeEnabled` false in both incident snapshots.
Use `cotsel.isolated-contract-cohort.v2` for executable runtime preparation.
Record the exact `tokenAddress` and the incident profile's redacted `runtimeConfigurationSha256`.
The materializer verifies that digest before preparing any container configuration.
The v1 snapshot remains valid for offline history checks. It cannot authorize executable materialization.
The original candidate configurations can describe an earlier intake state.
Containment evidence binds both incident snapshot hashes to the incident and candidate identities.
Rollback approvals bind the complete record, both snapshots, and their archive references.
Require runtime evidence of isolation, permissions, and address propagation before deployment acceptance.

### Archive the runtime configuration

Archive the exact redacted runtime configuration bytes for each candidate.
The SHA-256 of those bytes must match that candidate's `configDigest.sha256`.
The loader emits sorted redacted `KEY=value` lines with a final newline.
Do not retain raw secrets.

1. Select the pinned candidate's approved runtime profile.
2. Export its redacted bytes with the supported loader:

   ```bash
   node scripts/lib/strict-runtime-env.mjs --env-file <approved-profile> --redacted-config > <redacted-config.txt>
   ```

3. Calculate the SHA-256 of the redacted file:

   ```bash
   shasum -a 256 <redacted-config.txt>
   ```

4. Compare the result with the candidate's `configDigest.sha256`.
5. Archive the exact redacted file through the approved writer.
6. Retain the independent reader's version-specific receipt.

The loader masks API-key JSON collections and private-key collections before hashing or export.
The loader uses fixed code-point key ordering.
If these corrections change the digest, recollect and review a current candidate.
Preserve historical manifests and their original hashes.
Never publish an old secret-bearing preimage to reproduce a historical hash.
A historical candidate without safe matching configuration evidence remains ineligible for rollback.

### Validate the offline evidence

Prepare the cache from independently retrieved archive versions.
Each archive proof names the object and a separate custody receipt.
Each reference contains `uri`, `versionId`, and the lowercase `sha256` of its original bytes.
Name each cache file with the SHA-256 of the compact JSON array `[uri, versionId, sha256]` plus `.json`.
Store the following JSON object in each cache file:

```json
{ "reference": { "uri": "…", "versionId": "…", "sha256": "…" }, "base64": "…" }
```

Use the recorded version and encoding for the corresponding receipt.
Store evidence bytes without credentials, signed transactions, or personal data.
Run the offline validator:

```bash
node scripts/readiness/validate-contract-cohort-rollback-record.mjs \
  <record.json> <offline-cache-directory>
```

A successful result reports `offline-evidence-consistency`.
The result always sets `runtimeAcceptance` and `archiveCustodyVerified` to `false`.
The tool checks retained bytes and receipt claims.
The independent archive reader must separately verify AWS identity, exact object versions, Object Lock, and retention.
Validate recorded approvals against their authenticated source before relying on them.
Legacy v1 validation is diagnostic only; use v2 for candidate evidence.

### Review resumption

Use `intakeCandidateId` only to propose a destination for new trades.
A rollback proposal can target only the prior promoted cohort.
Use `null` for a hold or a plan that only continues eligible existing trades.
The record gives the runtime no dispatch permission.

### Prepare isolated runtime files

Use the commands below only with verified archive cache bytes and clean, pinned source checkouts.
Use an approved incident runtime profile for each cohort. Keep both intake flags true.
Run materialization on the intended Docker host. The daemon must have access to the private output path.
Prepare each cohort in a new private output directory:

```bash
node scripts/cohorts/runtime.mjs materialize \
  <record.json> <offline-cache-directory> <candidate-id> \
  <absolute-pinned-checkout> <absolute-approved-runtime-profile> <absolute-new-output-directory>
```

The command prepares `compose.json`, `cohort.json`, and specialized relayer database bootstrap SQL.
It pins application images from the resolved candidate. It removes local builds and shared networks or volumes.
It rejects an existing volume with another chain, contract, or ABI label.
It publishes no ports by default. Configure the separately reviewed HTTPS edge for each isolated project.
The private relayer certificate must match that cohort's recorded signer hostname.
The recorded relayer origin must include its TLS listener port, currently `3300`.
The generated Compose model retains the opt-in signer profile. Materialization starts no service.
The model contains runtime credentials. Keep its directory private and exclude it from evidence archives.

Before activation, review the prepared configuration through the protected deployment procedure.
Do not use this preparation command as deployment approval.

### Resolve original trade routes

Resolve each trade using its original chain and contract address:

```bash
node scripts/cohorts/runtime.mjs route \
  <record.json> <offline-cache-directory> <chain-id> <original-contract-address> <trade-id>
```

For read-only discovery, start the loopback listener behind the reviewed HTTPS edge:

```bash
node scripts/cohorts/runtime.mjs serve <record.json> <offline-cache-directory> <loopback-port>
```

The listener exposes `GET /v1/cohorts/{chainId}/{contractAddress}/trades/{tradeId}`.
It rejects trade-number-only lookup and financial request forwarding. It keeps `/v1/intake` unavailable.
Send eligible authorized actions directly to the original cohort's recorded service origin.
Normal intake resumption uses the existing protected configuration and accepted decision, outside this incident discovery listener.

### Service original-cohort recovery

Use the accepted compatibility release recorded for an escrow that predates the recovery registry.
The successor Gateway and SDK require the immutable registry for unpause operations.

1. Verify the original chain ID and escrow address against the accepted cohort manifest.
2. Verify that the compatibility release supports the original contract's unpause interface.
3. Follow the [emergency disable and unpause procedure](emergency-disable-unpause.md) for that release.
4. Record the proposal, quorum and final receipt against the original cohort.

Keep the affected scope paused if the accepted compatibility release is unavailable.
Escalate to the Incident Commander and Protocol.

### Collect observed financial reports

Stop mutation workers while collecting a common observation. Preserve each cohort's indexer at that finalized block.
The collector rejects unequal checkpoints, wrong hashes, changing database state, incomplete inventory, and incorrect financial projections.
It reads actual token balances and contract liabilities. Supplied exposure totals cannot substitute for those reads.
`usdcExposureBaseUnits` records claimable funds plus refundable trade amounts. Balance and unexplained amounts remain separate fields.
The collector verifies each original `TradeLocked` receipt against its recorded contract, even when both cohorts contain identical trade terms.
Candidate source must preserve the supported trade-state enum order. An unsupported historical layout requires a reviewed collector change.
It also inspects durable Gateway outcomes, nonce reservations, accepted handoffs, Oracle dispatches, and relayer request claims.
Only authoritative reconciled outcomes with canonical finalized receipts clear pending transaction observations.

Prepare a private connection-reference JSON file keyed by `chainId:contractAddress`.
Each entry requires `checkout` and `databases`. Map each service name to a PostgreSQL URL environment variable name.
Use read-only credentials for every service database. Remote connections require verified PostgreSQL TLS.
Set the RPC environment variable to a JSON array of approved RPC URLs.

Run the collector:

```bash
node scripts/cohorts/runtime.mjs observe \
  <record.json> <offline-cache-directory> <connection-references.json> \
  <rpc-url-array-environment-variable> <new-private-report-directory>
```

The collector checks applied migration histories against each cohort's clean, pinned source checkout.
It writes `observations.json` and one exposure document per cohort.
The default inventory bound is 10,000 trades. Exceeding that bound fails; it never truncates a successful report.
Archive the reports through the approved writer and obtain independent custody receipts.
Use those exact exposure documents in the incident record. Revalidate the updated decision and approval bindings.
The collector always reports `runtimeAcceptance=false` and `intakeMayResume=false`.
An unexplained balance or an unknown transaction keeps intake stopped, even when collection succeeds.

Record both exposure reports at the same finalized block and block hash.
Observe exposure after intake stops.
Keep intake stopped for unknown transactions, unexplained exposure, stale observations, or an expired compatibility window.
Keep the old cohort available until it has no active trades, funds, liabilities, or unknown outcomes.

Request resumption with `resumptionRequested` only after the review evidence exists.
Use the current reviewed authorization profile for Protocol, Finance, Operations, and Release.
The profile appoints `czpyioe` for Protocol and `astton` for Finance, Operations, and Release.
The appointment does not approve a particular recovery decision.
Require exact-candidate review and independent evidence review before relying on these approvals.
Each decided approval binds to the same `decisionSha256`.
Each decided approval names its producer and has independent review.
Compute that digest with `rollbackDecisionDigest(record, profile)` from `scripts/lib/contract-cohort-approvals.mjs`.
Do not reuse approvals after changing a cohort, configuration, exposure report, window, or intake destination.

## Inventory and decision

1. Export every active trade for the current and rollback addresses.
2. Reconcile contract balances, trade states, pending transactions, indexed events, and treasury records.
3. Classify each active trade as safe to continue, paused for investigation, or requiring a governed forward fix.
4. Confirm that the rollback application supports the ABI and events for every active cohort.
5. Choose one action:
   - Route new trades to the accepted previous address.
   - Keep intake stopped and forward-fix the current release.
   - Operate both addresses during a time-bounded compatibility window.

A configuration rollback must never silently reassign an existing trade to another contract.
Keep the chain and contract address originally bound to the trade for callbacks, retries, and follow-up actions.
Include the chain and contract address in any trade or event key shared across cohorts.

## Execution

1. Pin the application, gateway, Oracle, SDK, and indexer artifacts by immutable digest.
2. Obtain two-person review of the chain, address, ABI, bytecode, USDC token, and role attestation.
3. Configure the new-trade address after that review.
4. Keep event ingestion active for every address with non-zero exposure or an unfinished trade.
5. Keep reconciliation active for every address with non-zero exposure or an unfinished trade.
6. Deploy compatible application artifacts with intake paused through the protected release path.
7. Run zero-value probes for contract reads, authorization signing, gateway simulation, event ingestion, and reconciliation.
8. Obtain evidence acceptance from the decision owner and required approvers.
9. Re-enable new intake on one cohort after that acceptance.

## Recovery and exit

Do not close the incident until all of these conditions are met:

- All active cohorts are visible and reconciled.
- No pending transaction has an unknown outcome.
- Each contract balance equals its recorded liabilities.
- The configured new-trade address matches the accepted release manifest.
- Monitoring covers every address that still has exposure.
- The unpause proposal identifies the incident and has the required quorum.
- Finance and Operations approve resumption.
- Retained evidence includes queries, manifests, transaction hashes, approvals, timestamps, and residual risk.

Retire an old address from consumers only after its active trade count and financial exposure are zero.
Retire it only after the evidence-retention period is approved.

## Recovery release for order escrow V2

A service refuses a database that has a migration missing from its manifest.
The order escrow V2 release adds migrations to the Gateway, Oracle, reconciliation, relayer, Treasury and indexer databases.
An earlier release can therefore not start after them. Do not edit the migration ledger or restore an old snapshot.
A snapshot would lose the payments that became final after it.

The recovery source for review is commit `e1e8509de855d601a5d16267fc1bbe4914041f10`.
It uses `0b0635c8` with the nonce policy, replay evidence and rebuild hold migrations.
It restricts database access and subscribes to all escrow logs.
It handles unpause binding and treasury sweep events. It has no V2 behavior.

Changes to this source:

- The 29 December release adds the Oracle loss review, order run and Treasury fee migrations. The earlier source `e14cf413` refuses these databases.
  The Treasury exports of this source leave the fees of version 2 out, and it records no chain verdict about them.
  It refuses a new withdrawal, payout step or partner handoff of these fees, and it still records what a bank or a
  partner reports about a handoff that exists. A report without a matched withdrawal, or with a reference that is used
  already, is refused and not kept. Keep such a report outside the service.
  A hold of custody and security stops the fees of version 1 here as well.
- The 27 December release adds the indexer rebuild hold. Both releases must accept this migration before deployment.
- The 26 December release added the Gateway nonce policy and indexer replay evidence. The earlier source `d5d50daf` refuses these migrations.

| Deployed release        | Databases it accepts                                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staging `7904a777`      | Its own migrations only                                                                                                                                                                  |
| `main` `0b0635c8`       | The V2 migrations up to 23 December. Not the replay evidence, and not the later migrations of the Oracle (`202612250001`), reconciliation (`202612290001`) and Treasury (`202612290013`) |
| Replay evidence release | Its own migrations. Not the later migrations of the Oracle, reconciliation and Treasury                                                                                                  |
| Recovery release        | All migrations of the 29 December release                                                                                                                                                |

The migration history of each release is an exact prefix of the next one.
Build the V2 release from a `main` that includes the replay evidence release. Otherwise it refuses the migrated databases.

This procedure is accepted for an isolated rehearsal with V1 trades only. A deployment needs its own approval.
Before that approval, rehearse it with the images, service configuration and managed signing of staging.
Record the image digests and the configuration that the rehearsal starts from.

### Identify the recovery release

The images are built from the commit that the merge creates on `main`. That is a different commit than the reviewed source, and its content can differ too.
Record these four values separately in the incident evidence:

| Value                    | How to get it                                               |
| ------------------------ | ----------------------------------------------------------- |
| Reviewed recovery source | The commit named above                                      |
| Resulting `main` commit  | The commit that the release workflow built                  |
| Source trees             | `git rev-parse '<commit>^{tree}'` for each of the two       |
| Image digests            | The immutable digest of every image from the release record |

1. Run `git diff --name-status --no-renames <reviewed-source> <main-commit>`. Only documents, tests and files in `.github/workflows/` may differ. Review any other difference as a new recovery release.
   Read each difference in a workflow, because the release workflow builds the images.
2. Run `git merge-base --is-ancestor <reviewed-source> <main-commit>` and record the result. It succeeds after a merge commit and fails after a squash merge. The comparison in step 1 decides.
3. Verify that the release record of each image digest names the `main` commit.
4. Run the recovery drill with exactly these image digests before you accept them.

Stop if a value is missing or step 1 finds any other difference. A tag or a branch name is no identity.

### Deploy

1. Keep intake paused as described in [Containment](#containment).
2. Stop the Oracle and relayer mutation workers.
3. Deploy the recovery release. Its migration jobs prepare the databases.
4. Verify readiness, reconciliation and one read of each open trade.
5. Accept the recovery release before you continue.
6. Deploy the V2 release with intake paused.
7. Run its indexer migration job even if no migration is pending. This applies current permissions.
8. Run the entitlement verifier.

A failure in step 3 cannot return to an earlier release after the migrations commit.
Each migration is one transaction, so a failed migration changes nothing. Correct it forward with intake paused.

### Recover

1. Pause intake and stop the mutation workers of the V2 release.
2. Resolve each ambiguous signing or broadcast outcome under its original identity.
3. Confirm that no V2 instruction, incident or Treasury fee exists, as described in [Count V2 obligations](#count-v2-obligations).
   Confirm that the V2 ingestion of Treasury has read past the common finalized block of step 5, and that `treasuryAccrued` of the escrow at that block is zero. A zero count of fees that nobody read is no zero.
4. Check the backend funding agreements, command, outcome, governed settlement and authorization records for V2 obligations. Include pending reservations and uncertain submissions.
5. Reconcile every registered V2 escrow from deployment through a common finalized block on independent approved witnesses. Include enrollments, funding, protected balances and unresolved movements.
6. Match chain identities to backend records and reconcile the relayer signing journal, including pending nonces. Record block hashes, database snapshot identifiers and worker fences.
7. Stop if records are missing, disagree, change during the check, or show obligations. Keep V2 servicing available with intake paused and repair forward.
8. If all counts are zero and the checks agree, stop the indexer.
9. Record the confirmed checkpoint height and hash. Stop if a rebuild hold exists.
10. Deploy the recovery release using its own migration job and database bootstrap.
11. Verify readiness and reconciliation before continuing settlement of open trades.
12. Stop the recovery indexer before returning to the corrected release.
13. Pause settlement until the corrected release finishes replay and reconciliation.
14. Deploy the corrected release with the ordinary deployment steps.
15. Start its indexer.
16. Wait for its checkpoint to advance. Verify that `squid_processor.hot_block` is empty.
17. Stop the indexer.
18. Use the database owner session for [replay](indexer-poison-log-recovery.md#5-replay) from the block after the recorded checkpoint.
19. Start the indexer. Replay records identities for events that the recovery release processed.
20. Verify readiness, complete reconciliation and the required approval before resuming settlement.

If a count is not zero, do not deploy the recovery release. It cannot service a V2 order.
Do not return the backend to a release without V2 either. That release does not see the handover and delivery of a V2 order, so it could treat a delivered order as late.
Keep the V2 release with intake paused and correct it forward.
Record the observed counts even while the V2 execution hold is active.

Once Treasury recorded a V2 fee event, the database refuses to close an accounting period without the evidence of a full close.
The recovery release cannot give that evidence. Close such a period with the V2 release.

### Count V2 obligations

Row-level security hides every row from a session without the right service name. A plain count then returns a false zero.
Keep row-level security enabled, and do not use an owner, superuser or `BYPASSRLS` role for these counts.

Each count needs its own connection:

| Service        | Database                    | Role                                   | `app.service_name` |
| -------------- | --------------------------- | -------------------------------------- | ------------------ |
| Gateway        | The Gateway database        | Runtime role of the Gateway            | `gateway`          |
| Oracle         | The Oracle database         | Runtime role of the Oracle             | `oracle`           |
| Reconciliation | The reconciliation database | Runtime role of the reconciliation job | `reconciliation`   |
| Treasury       | The Treasury database       | Runtime role of Treasury               | `treasury`         |

Connect with `PGOPTIONS='-c app.service_name=<service>' psql -v ON_ERROR_STOP=1` and run the block of that service.
Each block first checks the identity. It then requires one V1 record under the same rule, so a zero can be believed.

```sql
-- Gateway
BEGIN READ ONLY;
DO $$ BEGIN
  IF current_setting('app.service_name', true) IS DISTINCT FROM 'gateway'
    OR NOT row_security_active('order_v2_commands') THEN
    RAISE EXCEPTION 'STOP: this session has no gateway identity';
  END IF;
  IF NOT EXISTS (SELECT FROM settlement_handoffs) THEN
    RAISE EXCEPTION 'STOP: no known gateway record is visible, so a zero proves nothing';
  END IF;
END $$;
SELECT count(*) AS obligations FROM order_v2_commands;
COMMIT;
```

```sql
-- Oracle
BEGIN READ ONLY;
DO $$ BEGIN
  IF current_setting('app.service_name', true) IS DISTINCT FROM 'oracle'
    OR NOT row_security_active('oracle_triggers') THEN
    RAISE EXCEPTION 'STOP: this session has no oracle identity';
  END IF;
  IF NOT EXISTS (SELECT FROM oracle_triggers WHERE order_action IS NULL) THEN
    RAISE EXCEPTION 'STOP: no known oracle record is visible, so a zero proves nothing';
  END IF;
END $$;
SELECT count(*) AS obligations FROM oracle_triggers WHERE order_action IS NOT NULL;
COMMIT;
```

```sql
-- Reconciliation
BEGIN READ ONLY;
DO $$ BEGIN
  IF current_setting('app.service_name', true) IS DISTINCT FROM 'reconciliation'
    OR NOT row_security_active('reconcile_order_containments') THEN
    RAISE EXCEPTION 'STOP: this session has no reconciliation identity';
  END IF;
  IF NOT EXISTS (SELECT FROM reconcile_runs) THEN
    RAISE EXCEPTION 'STOP: no known reconciliation record is visible, so a zero proves nothing';
  END IF;
END $$;
SELECT count(*) AS obligations FROM reconcile_order_containments;
COMMIT;
```

```sql
-- Treasury
BEGIN READ ONLY;
DO $$ BEGIN
  IF current_setting('app.service_name', true) IS DISTINCT FROM 'treasury'
    OR NOT row_security_active('treasury_order_v2_fee_events') THEN
    RAISE EXCEPTION 'STOP: this session has no treasury identity';
  END IF;
  IF NOT EXISTS (SELECT FROM treasury_ledger_entries WHERE order_v2_fee_event_id IS NULL) THEN
    RAISE EXCEPTION 'STOP: no known treasury record is visible, so a zero proves nothing';
  END IF;
END $$;
SELECT next_block_number FROM treasury_ingestion_state WHERE cursor_name = 'order_v2_fee_events';
SELECT count(*) AS obligations FROM treasury_order_v2_fee_events;
COMMIT;
```

The first number must be higher than the common finalized block. No row means that Treasury never read version 2.

A `STOP` error or a missing table is no count. Correct the connection and run the block again.
If the database really holds no V1 record, treat the count as unknown and repair forward.
Record the database, role, service name and result of every block.

## Drill ownership

The local `CohortRecovery.integration.js` proof runs the Oracle workflow, SDK and PostgreSQL dispatch records against two contracts.
It rejects intake through the running discovery application before each progression.
The recovery release runs with its own SDK and shared packages. It shares only the installed external packages.
It services one funded trade in three steps on the same databases:

1. The release under test pays the first tranche.
2. The recovery release replaces it and opens the inspection window.
3. The release under test returns and makes the final payment.

After each step the test compares every finalized dispatch record with its earlier content.
Before each step the release checks the migration history of the Gateway, Oracle, reconciliation, relayer, Treasury and indexer databases.
The proof uses fixture keys and two loopback hostnames for one synthetic chain.
It does not establish independent provider, deployed-image, custody or managed-failover acceptance.

### Local image rehearsal

The optional image driver uses compiled Oracle modules from two different immutable image IDs.
It replaces the current Oracle image with the compatibility image while retaining the original migrated database.
The compiled Gateway and relayer modules read their startup configuration and reject new intake.
The driver verifies cohort exposure through the real host indexer projection and local contracts.
Only the test driver is mounted. Application modules and migration files remain inside each image.

1. Start disposable local PostgreSQL and record its loopback connection URL.
2. Build both reviewed Oracle source revisions with their respective `oracle/Dockerfile` files.
3. Record the four local image IDs using `docker image inspect`.
4. Export these test variables:

   ```text
   COHORT_TEST_POSTGRES_URL=postgresql://<fixture-user>:<fixture-password>@127.0.0.1:<port>/postgres
   COHORT_ORACLE_CURRENT_IMAGE=sha256:<current-oracle-image-id>
   COHORT_ORACLE_COMPATIBLE_IMAGE=sha256:<compatibility-oracle-image-id>
   COHORT_GATEWAY_IMAGE=sha256:<gateway-image-id>
   COHORT_RELAYER_IMAGE=sha256:<relayer-image-id>
   COHORT_IMAGE_EVIDENCE_PATH=<new-absolute-evidence-file>
   ```

5. Run the contract integration test:

   ```bash
   pnpm --filter ./contracts exec hardhat test tests/CohortRecovery.integration.js
   ```

6. Retain the output log, image-to-source provenance, evidence JSON, and exact test-source commit.

Missing image variables or PostgreSQL configuration fail the requested image rehearsal instead of skipping it.
The evidence path must be new; the test refuses to overwrite earlier evidence.
The host must support `host.docker.internal` and Docker's `host-gateway` mapping.
Two hostnames reach one synthetic chain; they do not establish independent-provider acceptance.
Fixture keys, reconciliation guarding, and finality acknowledgement remain test-driver boundaries.
This rehearsal does not start the complete production HTTP stack or use managed signing custody.
Intended-image staging, actual reconciliation readers, receiver compatibility, archive custody, and managed failover still require separate exercises.

WP-1 owns this design and its automated contract and configuration tests.
WP-8 owns the production-like incident and rollback drill.
WP-11 repeats the relevant path against the exact controlled-pilot release candidate.
A written procedure is not evidence that either live drill passed.
