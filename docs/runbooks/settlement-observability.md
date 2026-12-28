# Settlement observability: dashboard, alarms and probes

Use this runbook to interpret settlement alarms and capture incident evidence.
Confirm the accepted deployment evidence before treating a source configuration as active.

- **Owner:** Platform On-Call (operations), Incident Commander (CRITICAL response)
- **Traceability:** WP-8, findings B-17, COMP-04, INFRA-08, REPORT-04 ([Agroasys/Cotsel#671](https://github.com/Agroasys/Cotsel/issues/671))
- **Terraform:** `infra/terraform/staging-platform/observability.tf`, `observability-dashboard.tf`, `settlement-signals.json`
- **Guard:** `infra/terraform/scripts/settlement-observability.test.mjs`
- **Primary gates:** E-5 (operations), P-4 (operational readiness)

## What it provides

| Surface           | Name in AWS                                              | Purpose                                                                                              |
| ----------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Dashboard         | `cotsel-staging-settlement`                              | Gateway SLO, latency, readiness, running tasks, and every settlement signal by domain                |
| Metric namespace  | `Cotsel/Settlement/staging`                              | Dimensionless counters and freshness values derived from service logs                                |
| Correlation query | `cotsel-staging/settlement/correlation-trace`            | One identifier traced across every service log group                                                 |
| Error query       | `cotsel-staging/settlement/errors-by-service`            | Error records grouped by service and message                                                         |
| Synthetic probe   | Route 53 health check `cotsel-staging-gateway-readiness` | Three regions request `/api/dashboard-gateway/v1/readyz` through CloudFront and WAF every 30 seconds |
| Terraform output  | `settlement_observability`                               | Dashboard, namespace, query, probe, routing state, and the full alarm list for evidence capture      |

## Privacy model (COMP-04)

Nothing here adds instrumentation. Each signal filters CloudWatch records that services already write through the shared default-deny schema, `shared-telemetry`. These filters cannot expand the telemetry fields.

- Matchers may use only `public_operational` fields. The guard test enforces this
  with the same field classifier the services use.
- Metric filters never publish dimensions. Trade, wallet, account, and transaction
  identifiers never become metric keys, so they are absent from the dashboard and
  from metric retention.
- Identifiers stay in the service log groups. Those use KMS encryption, follow
  `log_retention_days`, and are reachable only through IAM-controlled Logs
  Insights, including the saved correlation query.
- The readiness probe sends no credential, identity, or body.

## Signal catalog

`infra/terraform/staging-platform/settlement-signals.json` is the single source
for every log-derived metric and its alarm. Each signal names its log group, the
exact field values that match, and an optional alarm. Conditions are AND-ed; the
values inside one condition are OR-ed.

The guard test fails when a matched message, metric name, or event type no longer
appears in the emitting service source. **If you rename a log message that a
signal matches, update the catalog in the same pull request.** Otherwise the
alarm goes silent without any warning.

Add a signal:

1. Confirm that the service emits a stable `message`, `msg`, `metric` or `eventType` using only `public_operational` fields.
2. Add the catalog entry. Use `"kind": "event"` for occurrences and
   `"kind": "heartbeat"` for a record that must keep arriving.
3. Add the alarm ID to the response table below.
4. Run `node --test infra/terraform/scripts/settlement-observability.test.mjs`.

## Alarm routing

Severity routing follows `monitoring-alerting-baseline.md` (decision #199).

| Severity | Terraform input                                 | Routing                                       | Target acknowledgement |
| -------- | ----------------------------------------------- | --------------------------------------------- | ---------------------- |
| CRITICAL | `critical_alarm_topic_arns`                     | Platform On-Call (pager) + Incident Commander | <= 10 minutes          |
| HIGH     | `high_alarm_topic_arns`                         | Ops/Engineering On-Call                       | <= 30 minutes          |
| HIGH     | `edge_alarm_topic_arns` (us-east-1, probe only) | Ops/Engineering On-Call                       | <= 30 minutes          |

All three lists default to empty. Alarms still evaluate and show on the
dashboard, but **no one is paged until the Operations Lead names subscribed,
confirmed destinations (#672).** The `settlement_observability` output reports
`critical_alarms_routed` and `high_alarms_routed`, so an unrouted deployment is
visible in every plan. `edge_alarms_routed` does the same for the readiness
probe, which routes only through `edge_alarm_topic_arns`. An unrouted deployment
does not satisfy E-5 or P-4.

## Gateway SLO

Objective: `gateway_availability_slo_percent` (default 99.9% monthly, decision
#199). The error ratio is ALB target 5xx plus load-balancer 5xx, divided by ALB
requests plus load-balancer 5xx. ALB `RequestCount` leaves out requests the load
balancer answered itself, such as 503s with no healthy target. Without the
load-balancer 5xx in the denominator, a full outage would read as zero requests
and neither burn alarm would fire.

| Alarm                   | Rule                                                                    | Severity |
| ----------------------- | ----------------------------------------------------------------------- | -------- |
| `gateway_slo_fast_burn` | Ratio > 14.4 × budget over both 1 hour and 5 minutes                    | CRITICAL |
| `gateway_slo_slow_burn` | Ratio > 6 × budget over both 6 hours and 30 minutes                     | HIGH     |
| `gateway_latency_p99`   | p99 target response > `gateway_latency_p99_seconds` (2s) for 15 minutes | HIGH     |

A 14.4x burn spends 2% of a 30-day budget in one hour. The short window clears
the alarm quickly once the fault stops. The four component alarms
(`cotsel-staging-gateway-slo-burn-*`) route nowhere on their own.

The readiness probe goes through the same load balancer, so its requests count
toward the SLO. On staging, where real traffic is thin, the probe can be most of
the traffic. A readiness `503` that lasts five minutes then raises
`gateway_slo_fast_burn` (CRITICAL) as well as `gateway_readiness_probe` (HIGH).
This is intended: a failing `/readyz` means the gateway has failed closed and
refuses financial operations, which is a real outage for users. Treat the two
alarms as one incident and work it from the CRITICAL row.

## Alarm responses

Start every incident with the saved correlation query. Replace `REPLACE_WITH_ID`
with the `correlationId`, `requestId`, `tradeId`, or `txHash` from the first
failing record. Capture the evidence listed in
`monitoring-alerting-baseline.md` (Incident Evidence Checklist).

| Alarm ID                                    | Severity | First response                                                                                                                                                                                  | Detailed runbook                                                                                             |
| ------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `gateway_slo_fast_burn`                     | CRITICAL | Check the readiness probe and running tasks; roll back the last release if it started after deployment                                                                                          | `aws-staging-platform.md`                                                                                    |
| `gateway_slo_slow_burn`                     | HIGH     | Run the errors-by-service query and open a ticket with the dominant error                                                                                                                       | `dashboard-gateway-operations.md`                                                                            |
| `gateway_latency_p99`                       | HIGH     | Compare the database, RPC, and downstream service latency; check `/readyz` dependencies                                                                                                         | `service-readiness.md`                                                                                       |
| `gateway_readiness_probe`                   | HIGH     | Request `/readyz` directly; a `503` names the failing financial dependency                                                                                                                      | `service-readiness.md`                                                                                       |
| `service_running_tasks`                     | HIGH     | Inspect ECS stopped-task reasons and the circuit-breaker rollback for the named service                                                                                                         | `aws-staging-platform.md`                                                                                    |
| `indexer_poison_log_quarantined`            | CRITICAL | Do not advance the checkpoint by hand. Freeze dependent flows and follow the quarantine replay procedure                                                                                        | `indexer-poison-log-recovery.md`                                                                             |
| `indexer_startup_blocked`                   | CRITICAL | Read `eventType` and resolve the quarantine or chain/ABI gate before restarting                                                                                                                 | `indexer-poison-log-recovery.md`                                                                             |
| `reconciliation_drift_critical`             | CRITICAL | Open an incident; verify chain, indexer, and reconciliation parity for the affected trade                                                                                                       | `reconciliation.md`                                                                                          |
| `reconciliation_coverage_gap`               | CRITICAL | The cursor is held. Backfill or replay the range, then rerun reconciliation                                                                                                                     | `reconciliation-chain-coverage.md`                                                                           |
| `reconciliation_containment_breach`         | CRITICAL | Pause the affected trade on chain through the scoped control and record the incident reference                                                                                                  | `emergency-disable-unpause.md`                                                                               |
| `reconciliation_run_abandoned`              | HIGH     | Confirm a successor claimed the run; never repair the lease with direct SQL                                                                                                                     | `reconciliation-run-leases.md`                                                                               |
| `reconciliation_run_failed`                 | HIGH     | Read the failing run's error and confirm the next daemon cycle succeeds                                                                                                                         | `reconciliation.md`                                                                                          |
| `reconciliation_findings_signing_failed`    | CRITICAL | Reconciliation withholds the findings and holds the cursor. Restore Key Management Service (KMS) access to the findings key. Do not disable signing.                                            | [Signed reconciliation findings](reconciliation-signed-findings.md)                                          |
| `treasury_ingestion_runs`                   | CRITICAL | Ingestion has emitted nothing for 15 minutes. Export and close are blocked; restore the worker, then backfill                                                                                   | `treasury-ingestion-freshness.md`                                                                            |
| `treasury_ingestion_blocked`                | HIGH     | Read the run outcome; repair the RPC or canonical-evidence dependency                                                                                                                           | `treasury-ingestion-freshness.md`                                                                            |
| `treasury_ingestion_stale`                  | CRITICAL | Evidence is stale or lagging; export and close will block. Repair ingestion before any close                                                                                                    | `treasury-ingestion-freshness.md`                                                                            |
| `treasury_reorg_orphan`                     | CRITICAL | Hold export for the affected period and re-derive canonical evidence                                                                                                                            | `treasury-canonical-chain-evidence.md`                                                                       |
| `treasury_reconciliation_evidence_invalid`  | CRITICAL | The run evidence no longer matches its signed manifest. Treat the mismatch as tampering. Open an incident. Preserve the database.                                                               | [Signed reconciliation findings](reconciliation-signed-findings.md)                                          |
| `treasury_reconciliation_evidence_unsigned` | HIGH     | The latest completed run is unsigned. Confirm that reconciliation is signing runs. Exports remain blocked until a signed run completes.                                                         | [Signed reconciliation findings](reconciliation-signed-findings.md)                                          |
| `gateway_transaction_outcome_unknown`       | CRITICAL | Do not rebroadcast. Resolve the outcome by hash                                                                                                                                                 | `gasless-transaction-outcome-recovery.md`                                                                    |
| `gateway_transaction_persistence_failed`    | CRITICAL | Check gateway database health; the transition must be recovered before new gasless work                                                                                                         | `gasless-transaction-outcome-recovery.md`                                                                    |
| `managed_signer_rejected`                   | HIGH     | Treat the signer response as untrusted; compare it with the canonical intent                                                                                                                    | `managed-signer-intent-binding.md`                                                                           |
| `oracle_signer_rejected`                    | HIGH     | Treat the signer response as untrusted; compare it with the canonical intent                                                                                                                    | `managed-signer-intent-binding.md`                                                                           |
| `settlement_callback_stalled`               | CRITICAL | Agroasys is not receiving settlement events. Check the callback lease and backend reachability                                                                                                  | `gateway-dead-letter-workflow.md`                                                                            |
| `settlement_callback_delivery_failed`       | HIGH     | Check backend callback health and credentials; deliveries retry from the durable outbox                                                                                                         | `gateway-dead-letter-workflow.md`                                                                            |
| `oracle_execution_unresolved`               | CRITICAL | Do not re-drive until the original dispatch outcome is known                                                                                                                                    | `oracle-redrive.md`                                                                                          |
| `oracle_containment_unreadable`             | CRITICAL | The Oracle failed closed. Restore containment-store reachability                                                                                                                                | `oracle-redrive.md`                                                                                          |
| `oracle_exhausted_retries`                  | HIGH     | Review the trigger and re-drive through the approved maker-checker path                                                                                                                         | `oracle-redrive.md`                                                                                          |
| `relayer_replay_rejected`                   | HIGH     | Treat as a suspected replay until explained; review the caller credential                                                                                                                       | `secrets-and-token-rotation.md`                                                                              |
| `relayer_request_failed`                    | HIGH     | Check relayer KMS, RPC, and sponsor-policy health                                                                                                                                               | `base-sepolia-gasless-settlement-proof.md`                                                                   |
| `auth_durable_admin_provisioned`            | HIGH     | Verify the ticket, approver, executor key ID and target account against `auth_admin_audit_events`                                                                                               | `auth-admin-provisioning.md`                                                                                 |
| `auth_durable_admin_revoked`                | HIGH     | Verify the target's sessions were revoked and the access-review ticket exists                                                                                                                   | `auth-admin-provisioning.md`                                                                                 |
| `auth_break_glass_granted`                  | CRITICAL | Open an incident review; confirm the grant's TTL, reason and planned revocation                                                                                                                 | `auth-admin-provisioning.md`                                                                                 |
| `auth_break_glass_revoked`                  | HIGH     | Verify the temporary authority is gone and its old sessions now fail                                                                                                                            | `auth-admin-provisioning.md`                                                                                 |
| `auth_break_glass_expired`                  | HIGH     | Verify the temporary authority is gone and its old sessions now fail                                                                                                                            | `auth-admin-provisioning.md`                                                                                 |
| `auth_service_auth_denied`                  | HIGH     | Check the key allowlist, caller, path and attempted endpoint; rotate the credential if misuse is suspected                                                                                      | `service-auth-matrix.md`                                                                                     |
| `auth_nonce_replay_attempted`               | HIGH     | Treat as a suspected replay until explained; identify the caller credential                                                                                                                     | `service-auth-matrix.md`                                                                                     |
| `auth_rate_limit_fail_closed`               | HIGH     | Restore Redis; protected auth paths reject requests until it is reachable                                                                                                                       | `monitoring-alerting-baseline.md`                                                                            |
| `auth_rate_limit_fail_open`                 | CRITICAL | Confirm fail-open was explicitly configured, then restore Redis; auth is running without rate limits                                                                                            | `monitoring-alerting-baseline.md`                                                                            |
| `gateway_rate_limit_fail_closed`            | HIGH     | Restore Redis; protected gateway paths reject requests until it is reachable                                                                                                                    | `monitoring-alerting-baseline.md`                                                                            |
| `gateway_rate_limit_fail_open`              | CRITICAL | Confirm fail-open was explicitly configured, then restore Redis; the gateway is running without rate limits                                                                                     | `monitoring-alerting-baseline.md`                                                                            |
| `gateway_step_up_refusals`                  | HIGH     | After the step-up window, a new Agroasys session exchange is expected. Inspect `gateway.step_up_required` rows in `audit_log`. Check whether the gateway repeatedly refuses the same principal. | [Gateway step-up for privileged mutations](dashboard-gateway-operations.md#step-up-for-privileged-mutations) |

The `auth_break_glass_expired` alarm reports expiry detected during session use.
The session check records the grant's expiry and rejects the session.
No background process emits this event when a grant reaches its expiry time.
If the holder does not reuse the session, expiry produces no alarm.
Use the grant's recorded expiry and the access-review process to check unused grants.

## Evidence capture

For a candidate-bound E-5 or P-4 packet, record:

1. `terraform output -json settlement_observability` for the applied candidate.
2. Dashboard screenshots or exports covering the release time range.
3. An injected-incident drill for one CRITICAL signal, showing the alarm
   transition, delivery receipt, acknowledgement, and the correlation-query result.
4. A seeded-sensitive-field check showing that the telemetry schema dropped or
   redacted the field (`scripts/tests/telemetry-field-schema-guard.test.mjs`).

## Known limits

- Routing to named owners stays open until #672 assigns topics. Without it, no
  page is delivered.
- Log-derived metrics see only records that are written. Silence is detected only
  for treasury ingestion (a heartbeat) and for stopped tasks (running-task alarms).
- End-to-end correlation joins on `correlationId`, `requestId`, `tradeId`, and
  `txHash` where services already log them. It does not yet carry one trace
  identifier from the Agroasys order through the queue and the chain receipt.
- The indexer lag SLO is still measured by `scripts/runtime-gate.sh`, not by a
  deployed metric.

### Finalized governance activity

The staging plan uses the reviewed escrow deployment block for the Gateway
and indexer. For other runtimes, set `GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK`
from the deployment receipt or an earlier approved evidence boundary.
Review the configured chain and contract in each retained runtime.
Set `GATEWAY_GOVERNANCE_RECOVERY_REGISTRY` from the cohort configuration:
the recovery registry address, or `none` for an escrow without one. A staging
plan requires the `base_sepolia_recovery_registry` input. The plan stops unless
the input is the `recoveryRegistry` of the accepted Base Sepolia manifest, or
`none` when the manifest has no registry.
The Gateway reports a scan failure if the escrow has no scan start block, if
the registry setting is missing, or if the registry on chain is different.
Order escrow V2 has its own scan and cursor, from
`GATEWAY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK`. It needs no registry setting: the
reviewed code names the registry, and the scan fails if the code is different.
For a rewind of this scan, use its deployment block where the steps below name
`GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK`.
The Gateway advances its per-chain and per-escrow cursor with the audit
writes in one transaction.
For a recovery-enabled escrow, the scan also verifies the immutable registry
binding and captures its finalized containment and clearance events.

The `governance_activity_exception` alarm routes to the existing critical
incident channel. Find the corresponding `governance.activity_exception`
audit record. Preserve the chain, escrow, signer, sender nonce, hash, block
and receipt logs. Resolve unreported actions, mismatched intent and late
broadcasts with Protocol and Security. Confirm any separately authorized
incident action in its existing evidence workflow. Keep the recovered
receipt outside successful Treasury or settlement reconciliation until its
approved evidence matches. For a scan failure, check the start block, RPC
finality, cursor, and database permissions.

Dispute proposals and approvals are signed through the admin SDK. The
Gateway does not record them as governance actions yet (#1030). An
unrecorded transaction that emits only dispute events writes a
`governance.dispute_activity_unrecorded` audit record and a warning log.
It does not raise the critical alarm. Compare each record with the dispute
case and its approvers. Treat a dispute action without a case as an
incident.

The Gateway saves the cursor, audit record, and pending critical alert in one
transaction. The alert worker can resume delivery after a restart. It removes
the pending row after CloudWatch Logs accepts the alert. Treat repeated alerts
with the same request ID as one incident and compare the audit evidence.

If delivery fails, check the Gateway task role and the
`governance-activity-alerts` stream in the Gateway log group. Check for pending
rows in `governance_alert_outbox`. Leave pending rows for the worker to retry.

#### Recover a non-canonical governance cursor

The scan stops when the cursor's block hash is no longer canonical.
Use this procedure when `governance.activity_scan_failed` has reason
`CURSOR_NON_CANONICAL`. Get Security approval before changing the cursor.
For any other reason, investigate the scan failure before changing the cursor.

Ask the database owner to approve the maintenance session and verify its permissions.
The Gateway runtime role has no `DELETE` permission on the cursor table.
Use an authorized maintenance identity with permission for the selected statement.
Set `app.service_name` to `gateway` within the maintenance transaction so the row policy applies.

The scan resumes at the block after the cursor. Rewind the cursor to a checkpoint: a block
that is on both the old chain and the new chain. Two RPC providers that agree on the current
chain do not prove that a block was also on the old chain. Use only these checkpoints:

- A block from a Gateway governance audit record for this chain and escrow, written before
  the incident (`metadata.blockNumber` and `metadata.blockHash`), whose hash is still
  canonical.
- The reviewed deployment boundary, `GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK`. The scan replays
  the full history of the escrow from that block.

Do not estimate a rewind point from the finality depth or a block count.

1. Keep the alarm open until you complete step 15.
2. Record the current cursor row for the chain and escrow (`<old_block>`, `<old_hash>`).
3. List the governance audit records for this chain and escrow with a block number below
   `<old_block>`, from the highest block number down.
4. For each record, read the canonical block at `metadata.blockNumber` from two independent
   RPC providers.
5. Select the first record whose `metadata.blockHash` is the same as both canonical hashes.
   This is the checkpoint, `<checkpoint_block>` and `<checkpoint_hash>`.
6. Make sure that `<checkpoint_block>` is finalized.
7. If you found a checkpoint, set the cursor with the first statement below. It also checks
   the old values.
8. If no record gives a checkpoint, use the deployment boundary. Read the canonical block at
   `GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK` from two independent RPC providers.
9. Make sure that its hash is the block hash in the reviewed deployment receipt of the
   escrow. If it is different, stop and escalate to Protocol and Security: the configured
   escrow is not on the canonical chain.
10. Remove the cursor with the second statement below. The scan then starts again at the
    deployment boundary.
11. Restart the Gateway governance scanner.
12. Make sure that the scan advances past `<old_block>`.
13. Compare each new audit record for the replayed range with the earlier record that has the
    same `request_id` (`governance-activity:<chain_id>:<escrow_address>:<hash>`). Close the
    new record as a replay only if all of these are the same:
    - The classification.
    - The transaction receipt status in `metadata.receiptStatus`.
    - The logs (address, topics and data, in order).
14. Record a different block number or block hash for a replay in the incident: the
    reorganization included the transaction again in another block. Investigate a new
    `request_id`, or a record with a different classification, receipt status or logs, as a
    new incident.
15. Compare earlier audit records in the replayed range with the new canonical receipts.
    Keep any absent or changed transaction open for Protocol and Security review.

Use this statement for step 7. Replace the values in angle brackets.

```sql
UPDATE governance_activity_cursor
SET last_block = <checkpoint_block>, last_block_hash = '<checkpoint_hash>'
WHERE chain_id = <chain_id>
  AND escrow_address = '<escrow_address>'
  AND last_block = <old_block>
  AND last_block_hash = '<old_hash>'
  AND <checkpoint_block> < <old_block>;
```

Use this statement for step 10.

```sql
DELETE FROM governance_activity_cursor
WHERE chain_id = <chain_id>
  AND escrow_address = '<escrow_address>'
  AND last_block = <old_block>
  AND last_block_hash = '<old_hash>';
```

If a statement changes zero rows, stop. The cursor changed after step 2.
