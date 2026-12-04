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

The current indexer accepts one `INDEXER_CONTRACT_ADDRESS` per deployment.
Do not execute a dual-cohort rollback until WP-3 supplies these controls:

- Separate deployments or reviewed multi-address ingestion with the correct start block for each address.
- Contract-address-qualified trade, proposal, and event identities.
- Independent exposure and reconciliation reports for each address.
- Monitoring for each address with an unfinished trade or non-zero balance.

Until these controls exist, stop new intake and use a governed forward fix.
Do not claim rollback readiness.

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

Record both exposure reports at the same finalized block and block hash.
Observe exposure after intake stops.
Keep intake stopped for unknown transactions, unexplained exposure, stale observations, or an expired compatibility window.
Keep the old cohort available until it has no active trades, funds, liabilities, or unknown outcomes.

Request resumption with `resumptionRequested` only after the review evidence exists.
Use the current reviewed authorization profile for Protocol, Finance, Operations, and Release.
The profile currently records Finance, Operations, and Release.
A reviewed Protocol appointment is still required.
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

## Drill ownership

WP-1 owns this design and its automated contract and configuration tests.
WP-8 owns the production-like incident and rollback drill.
WP-11 repeats the relevant path against the exact controlled-pilot release candidate.
A written procedure is not evidence that either live drill passed.
