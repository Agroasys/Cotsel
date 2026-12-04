# Contract-cohort rollback

## Purpose

Use this procedure when a non-upgradeable escrow deployment must stop receiving new trades or when traffic must return to an accepted previous deployment. It does not move active funds between contracts. Each contract address remains authoritative for the trades and funds created there.

## Required record

Before execution, create an incident record with:

- incident reference and decision owner;
- current and rollback contract addresses, chain IDs, deployment blocks, ABI hashes, and bytecode hashes;
- application and indexer artifact digests;
- active trade count and USDC exposure for each contract;
- paused scopes, affected journeys, and known compatibility limits;
- named Protocol, Finance, Operations, and Release approvers.

Do not continue when an address, artifact, role, exposure value, or owner is unknown.

Use the [v2 rollback record schema](../../integration/contract-cohort-rollback.v2.schema.json).
Use the [evidence document schema](../../integration/contract-cohort-evidence.v1.schema.json) for the archived JSON payloads.

Record both candidates with their original, versioned manifests and evidence indexes.
Retain the source inventory, migration manifests and SQL, artifact provenance and required SBOMs, and the indexed evidence.
Retain the ABI JSON bytes and deployed runtime bytecode in the hexadecimal form used to calculate the manifest digests.
The resolver checks each cohort against its own Git commit and preserves historical manifests as written.
A missing, incomplete, or incompatible historical candidate prevents rollback to that candidate.

Record the redacted database names, HTTPS service origins, and Oracle and relayer addresses for each cohort.
Use separate databases, origins, trade namespaces, and signer addresses.
Archive the original redacted runtime configuration bytes for each candidate.
Their SHA-256 must match that candidate's configuration digest.
The strict runtime environment tool hashes sorted redacted `KEY=value` lines with a final newline.
Retain those exact redacted bytes when generating the digest. Do not retain raw secrets.
Record a separate incident configuration snapshot for each cohort.
The containment evidence binds both incident snapshot hashes to the incident and candidate identities.
Rollback approvals bind the complete record, including both snapshots and their archive references.
Require runtime evidence of isolation, permissions, and address propagation before deployment acceptance.

Prepare the cache from independently retrieved archive versions. Use the offline validator:

```bash
node scripts/readiness/validate-contract-cohort-rollback-record.mjs \
  <record.json> <offline-cache-directory>
```

Each archive proof names the object and a separate custody receipt.
Each reference contains `uri`, `versionId`, and the lowercase `sha256` of its original bytes.
Name each cache file with the SHA-256 of the compact JSON array `[uri, versionId, sha256]` plus `.json`.
Store `{"reference":{"uri":"…","versionId":"…","sha256":"…"},"base64":"…"}` in that file.
Use the recorded version and encoding for the corresponding receipt as well.
Store evidence bytes without credentials, signed transactions, or personal data.

A successful result reports `offline-evidence-consistency`.
The result always sets `runtimeAcceptance` and `archiveCustodyVerified` to `false`.
The tool checks the retained bytes and the receipt claims.
The independent archive reader must verify AWS identity, exact object versions, Object Lock, and retention separately.
Validate recorded approvals against their authenticated source before relying on them.
A legacy v1 record could describe containment with unverified links. Use v2 for candidate evidence.

### Resumption review

Keep `intakeEnabled` false in both incident configuration snapshots.
The original candidate configurations can describe an earlier intake state.
Use `intakeCandidateId` only to propose a destination for new trades.
A rollback proposal can target only the prior promoted cohort.
Use `null` for a hold or for a plan that only continues eligible existing trades.
This file gives the runtime no dispatch permission.

Record both exposure reports at the same finalized block and block hash.
Observe exposure after intake stops.
Keep intake stopped for unknown transactions, unexplained exposure, a stale observation, or an expired compatibility window.
Keep the old cohort available until it has no active trades, funds, liabilities, or unknown outcomes.

Request resumption with `resumptionRequested` only after the review evidence exists.
Use the current reviewed authorization profile for Protocol, Finance, Operations, and Release.
The profile currently records Finance, Operations, and Release. A reviewed Protocol appointment is still required.
Each decided approval binds to the same `decisionSha256`, names its producer, and has independent review.
Compute that digest with `rollbackDecisionDigest(record, profile)` from `scripts/lib/contract-cohort-approvals.mjs`.
Do not reuse approvals after changing a cohort, configuration, exposure report, window, or intake destination.

## Implementation prerequisite

The current indexer accepts one `INDEXER_CONTRACT_ADDRESS` per deployment.

Do not execute a dual-cohort rollback until WP-3 supplies these controls:

- separate deployments or reviewed multi-address ingestion with the correct start block for each address;
- contract-address-qualified trade, proposal, and event identities;
- independent exposure and reconciliation reports for each address; and
- monitoring for each address with an unfinished trade or non-zero balance.

Until these controls exist, stop new intake and use a governed forward fix. Do not claim rollback readiness.

## Containment

1. Stop new trade intake at the gateway and user interface.
2. Pause the affected contract scope. Use the smallest scope that contains the incident. Record the transaction hash and incident reference.
3. Disable deployment promotion and configuration changes for the affected release.
4. Preserve gateway, indexer, Oracle, treasury, RPC, and contract logs.
5. Notify Finance and Operations. State that existing trades remain bound to their original contract.

For the Gateway, set `GATEWAY_NEW_TRADE_INTAKE_PAUSED=true`.
For the relayer, set `RELAYER_NEW_TRADE_INTAKE_PAUSED=true`.
Staging Terraform sets both through `new_trade_intake_paused`. Its default is `true`.
Both processes read the flag at startup.
Deploy the paused configuration and stop the preceding instances before moving the intake route.
Verify that no old instance can still receive new requests or start a new trade.

The Gateway rejects new funding handoffs and new gasless create-trade execution while paused.
The relayer rejects signing for `create_trade` while paused.
Existing-trade observation and eligible progression continue on the original contract.
Inventory accepted and in-flight requests before a cohort change.
Resolve every ambiguous signing or broadcast outcome under its original transaction identity.

## Inventory and decision

1. Export every active trade for the current and rollback addresses.
2. Reconcile contract balances, trade states, pending transactions, indexed events, and treasury records.
3. Classify each active trade as safe to continue, paused for investigation, or requiring a governed forward fix.
4. Confirm that the rollback application still supports the ABI and events for every active cohort.
5. Choose one action:
   - route new trades to the accepted previous address;
   - keep intake stopped and forward-fix the current release; or
   - operate both addresses during a time-bounded compatibility window.

A configuration rollback must never silently reassign an existing trade to another contract.
Keep the chain and contract address originally bound to the trade when dispatching callbacks, retries, or follow-up actions.
Include the chain and contract address in any trade or event key shared across cohorts.

## Execution

1. Pin the selected application, gateway, Oracle, SDK, and indexer artifacts by immutable digest.
2. Configure the new-trade address only after two-person review of the chain, address, ABI, bytecode, USDC token, and role attestation.
3. Keep event ingestion and reconciliation active for every address with non-zero exposure or an unfinished trade.
4. Deploy the compatible application artifacts with intake paused through the protected release path.
5. Run zero-value probes for contract reads, authorization signing, gateway simulation, event ingestion, and reconciliation.
6. Re-enable new intake on one cohort only after the decision owner and required approvers accept the evidence.

## Recovery and exit

Do not close the incident until:

- all active cohorts are visible and reconciled;
- no pending transaction has an unknown outcome;
- each contract balance equals its recorded liabilities;
- the configured new-trade address matches the accepted release manifest;
- monitoring covers every address that still has exposure;
- the unpause proposal identifies the incident and has the required quorum;
- Finance and Operations approve resumption; and
- the retained evidence includes queries, manifests, transaction hashes, approvals, timestamps, and residual risk.

Retire an old address from consumers only after its active trade count and financial exposure are both zero and the evidence-retention period is approved.

## Drill ownership

WP-1 owns this design and its automated contract/configuration tests. WP-8 owns the production-like incident and rollback drill. WP-11 repeats the relevant path against the exact controlled-pilot release candidate. A written procedure is not evidence that either live drill passed.

## Archive runtime configuration safely

1. Use the pinned candidate's approved runtime profile.
2. Export its redacted bytes with the supported loader.

```bash
node scripts/lib/strict-runtime-env.mjs --env-file <approved-profile> --redacted-config > <redacted-config.txt>
shasum -a 256 <redacted-config.txt>
```

3. Compare the SHA-256 value with the candidate's `configDigest.sha256`.
4. Archive the exact redacted file through the approved writer.
5. Retain the independent reader's version-specific receipt.

The loader now masks API-key JSON collections and private-key collections before hashing or export.
It uses fixed code-point key ordering.
Recollect and review a current candidate when those corrections change its configuration digest.
Preserve historical manifests and their original hashes.
Never publish an old secret-bearing preimage to reproduce a historical hash.
A historical candidate without safe matching configuration evidence remains ineligible for rollback.
The incident's paused cohort snapshot is separate from the original release configuration.
