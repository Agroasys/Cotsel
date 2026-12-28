# Oracle Re-drive Runbook

## Purpose

Handle `EXHAUSTED_NEEDS_REDRIVE` oracle triggers with explicit ownership, bounded retries, and on-chain verification safeguards.

Gateway-boundary handoff: when failures indicate routing/auth propagation/correlation drift across services (not oracle business-state logic), follow `docs/runbooks/api-gateway-boundary.md` first, then return here for redrive actions with the same `tradeId`/`actionKey`/`requestId` evidence.

Automation-governance source of truth:

- `docs/runbooks/programmability-governance.md`

Webhook authenticity and replay regression fixtures:

- `oracle/tests/hmac-middleware.test.ts`
- `oracle/tests/authenticated-routes.test.ts`
- `treasury/tests/authMiddleware.test.ts`
- `treasury/tests/replayProtection.test.ts`
- `treasury/tests/serviceAuthRoutes.test.ts`

## Reference Flow: Logistics-Triggered Release

### Overview

Cotsel supports logistics-triggered fund release when an external logistics or trade-documentation system signals a trade milestone (e.g., Bill of Lading issued, goods arrived at destination). This section describes the control path from external signal to on-chain release. It is a reference flow for documentation and operator training, not a description of a new webhook provider integration.

### Control Points

```
Logistics event signal
  └─> Oracle POST
        ├─> [1] HMAC authenticity check
        ├─> [2] Replay protection check
        ├─> [3] Duplicate / idempotency check (actionKey)
        ├─> [4] On-chain pre-condition validation
        ├─> [5] Transaction submission (bounded retry)
        └─> [6] Confirmation polling -> trigger CONFIRMED
```

**[1] HMAC authenticity** — the oracle HMAC middleware validates `x-signature` as HMAC-SHA256 of `timestamp + body` (no separator) using `ORACLE_HMAC_SECRET`. The API key is validated separately via `Authorization: Bearer <API_KEY>`. Requests with missing or invalid headers are rejected `401` before any trigger record is created.

**[2] Replay protection** — `x-timestamp` must be within the allowed clock-skew window (service default: 5 minutes). Requests outside that window are rejected `401`. A nonce is always consumed: if `x-nonce` is present it is used directly; otherwise a nonce is derived from `(timestamp, body, signature)` and consumed. Replay protection applies to every request, not only those that include an explicit nonce.

**[3] Idempotency** — `actionKey` is the string `${triggerType}:${tradeId}`. When a trigger for the same `actionKey` already exists in `SUBMITTED` or `CONFIRMED` state, the existing record is returned without creating a new execution path. Other terminal states (`TERMINAL_FAILURE`, `EXHAUSTED_NEEDS_REDRIVE`) are returned as-is. Concurrent duplicate active triggers are prevented by a unique index on active action keys. This guard substantially reduces double-release risk on retry, but operators should treat it as a defence-in-depth control rather than a general retry-safe dedupe contract for every repeat submission.

**[4] On-chain pre-condition** — before submitting any transaction, the oracle reads current escrow state:

- `RELEASE_STAGE_1` requires trade in `LOCKED` state
- `CONFIRM_INSPECTION_AVAILABLE_STANDARD` and `CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL` require trade in `IN_TRANSIT` state
- `FINALIZE_AFTER_INSPECTION_ACCEPTANCE` requires trade in `ARRIVAL_CONFIRMED` state
- `FINALIZE_TRADE` requires trade in `ARRIVAL_CONFIRMED` state with the configured 48- or 72-hour notice deadline expired
- `CONFIRM_ARRIVAL` is retained only for compatibility and applies the standard 72-hour policy

If the pre-condition fails, the trigger is moved to `TERMINAL_FAILURE` (non-retryable) and must not be re-driven.

The Oracle signer sends one transaction at a time. While an earlier command or transaction still holds the signer, a new trigger waits for its retries. Then it moves to `EXHAUSTED_NEEDS_REDRIVE`. Re-drive it after the earlier transaction is final. If the platform already tried again and that trigger also stopped, the dashboard refuses the re-drive. In that case, ask the platform to send a new request after the earlier transaction is final.

**[5] Transaction submission** — oracle signs and submits the release transaction. Execution is bounded by `ORACLE_RETRY_ATTEMPTS` with exponential backoff capped at `30 s`.

**[6] Confirmation polling** — oracle polls for on-chain confirmation at `10 s` intervals, with soft-timeout warning at `5 m` and hard-timeout at `30 m` (trigger moves to `EXHAUSTED_NEEDS_REDRIVE` if confirmation is not observed).

### Webhook Authenticity Requirements

Callers must include on every request:

| Header          | Required | Description                                                                                      |
| --------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `Authorization` | Yes      | `Bearer <API_KEY>` — validated against `ORACLE_API_KEY`                                          |
| `x-timestamp`   | Yes      | Unix timestamp in milliseconds; must be within clock-skew window                                 |
| `x-signature`   | Yes      | HMAC-SHA256 of `timestamp + body` (no separator) using `ORACLE_HMAC_SECRET`                      |
| `x-nonce`       | Optional | Unique string per request; if omitted, one is derived from the signed request and still consumed |

See test coverage for the enforcement boundary:

- `oracle/tests/hmac-middleware.test.ts`
- `oracle/tests/authenticated-routes.test.ts`

### Operator Evidence Expectations

For each logistics-triggered release, operators must be able to provide:

- Incoming signal metadata: caller identity, `x-timestamp`, `requestId`
- `tradeId`, `triggerType`, `actionKey`, `idempotencyKey`
- Oracle trigger status history: `SUBMITTED` → `CONFIRMED` (or failure path)
- `txHash` of the on-chain release transaction
- Reconciliation confirmation that the on-chain release matches expected trade state
- Indexed event evidence (`FundsReleasedStage1` or `FinalTrancheReleased`) from the indexer

Template: `docs/runbooks/operator-audit-evidence-template.md`

## Ownership And Intervention Rules

- `Operator`:
  - Runs health/diagnostic checks.
  - Collects incident evidence (`tradeId`, `actionKey`, `requestId`, `txHash`).
  - Performs one controlled manual re-drive only after checklist completion.
- `On-call Engineer`:
  - Decides `retry now` vs `continue monitoring` vs `pause automation`.
  - Validates reconciliation/indexer consistency before additional retries.
- `Service Owner`:
  - Owns rollback/hotfix decision when repeated exhaustion or correctness risk is present.

Manual intervention is allowed only when a trigger reached `EXHAUSTED_NEEDS_REDRIVE` (or a hard-timeout path moved it there). For `SUBMITTED` triggers below hard timeout, continue monitoring unless an on-call engineer declares escalation.

## Runtime Retry Ceilings And Stop Conditions

- Trigger execution retries:
  - Controlled by `RETRY_ATTEMPTS` (default `3`, allowed range `0..10`).
  - Backoff uses exponential delay from `RETRY_DELAY` (default `1000ms`) with jitter, capped at `30000ms`.
- Confirmation polling:
  - Poll interval: `10s`.
  - Soft timeout warning: `5m`.
  - On-chain fallback checks begin at `20m`, rate-limited per `tradeId` to once every `5m`.
  - Hard timeout: `30m` then status becomes `EXHAUSTED_NEEDS_REDRIVE`.

Stop and escalate immediately when any of the following happens:

- `TERMINAL_FAILURE` status (non-retryable business/contract error).
- Re-drive attempt returns repeated `EXHAUSTED_NEEDS_REDRIVE` for the same `actionKey`.
- Conflicting truth sources (indexer/reconciliation/on-chain disagreement that cannot be resolved in one pass).
- Any signal of duplicate action risk for one `actionKey`.

## Redrive Acceptance Checklist

Before a manual re-drive is submitted, the operator must attach an evidence
packet with:

- Current trigger row for the affected `actionKey`, including `status`,
  `attempt_count`, `last_error`, `request_id`, and timestamps.
- Oracle health and readiness output.
- Indexer GraphQL readiness output and latest indexed block/freshness evidence.
- Reconciliation diagnostics for the affected `tradeId`.
- On-chain trade state proving the action has not already completed.
- Compliance status of the trade, without a block, a denial, or an expired override. The signed
  request below does not check it.
- Incident/change ticket reference approving the manual redrive attempt.
- Named operator and on-call engineer decision: `redrive`, `monitor`, or
  `pause automation`.

Only one controlled redrive is allowed per incident decision. If that attempt
again reaches `EXHAUSTED_NEEDS_REDRIVE`, stop and escalate to the Service Owner
before any additional execution attempt.

## Alert Thresholds

These thresholds define when oracle retry/redrive behavior becomes an operations
event rather than normal bounded retry noise:

| Signal                                                                  | Severity | Required action                                                                 |
| ----------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------- |
| Any duplicate-action risk for the same `actionKey`                      | SEV-1    | Pause redrive, preserve evidence, page Incident Commander and Service Owner     |
| One trigger reaches `EXHAUSTED_NEEDS_REDRIVE` for a production trade    | SEV-2    | Open incident/change ticket and complete the redrive acceptance checklist       |
| Two or more triggers exhaust in a 30-minute window                      | SEV-2    | Pause automation class until oracle, RPC, indexer, and reconciliation are clear |
| `TERMINAL_FAILURE` caused by business/contract pre-condition mismatch   | SEV-2    | Do not redrive; route through service owner and product/business owner          |
| Health/readiness failure without exhausted triggers for less than 5 min | SEV-3    | Continue monitoring and attach diagnostics if it recurs                         |

## Preconditions

- Oracle service is running and reachable.
- Trigger status targeted for re-drive is `EXHAUSTED_NEEDS_REDRIVE`.
- RPC and indexer endpoints are reachable and on the same chain dataset.

## Decision Flow

```mermaid
flowchart TD
  A[Trigger needs attention] --> B[Check oracle health + readiness]
  B --> C[Check indexer GraphQL health]
  C --> D[Check reconciliation diagnostics for same trade/action]
  D --> E[Verify on-chain trade state]
  E --> F{Action already reflected on-chain?}
  F -->|Yes| G[Mark confirmed path and record evidence]
  F -->|No| H{Trigger status EXHAUSTED_NEEDS_REDRIVE?}
  H -->|No| I[Continue bounded monitoring]
  H -->|Yes| J[Submit one controlled re-drive]
  J --> K{Re-drive result}
  K -->|Submitted/Confirmed| L[Monitor to confirmed and close]
  K -->|Terminal/Repeated exhausted| M[Escalate and pause risky automation]
```

## Commands

Service health:

```bash
curl -fsS http://127.0.0.1:3001/api/oracle/health
curl -fsS http://127.0.0.1:3001/api/oracle/ready
```

Operational diagnostics (profile as appropriate):

```bash
scripts/cotsel.sh health
scripts/cotsel.sh logs oracle
scripts/cotsel.sh logs reconciliation
scripts/cotsel.sh logs indexer-graphql
```

### Redrive, approve, or reject in Cotsel Dash

Use **Operations > Oracle triggers** for a trade of the current deployment. Your account must be in
`GATEWAY_ORACLE_OPERATOR_ALLOWLIST` and you must have a recent step-up.

1. Open the trigger and read its checks.
2. Enter the ticket, the reason, and the evidence. For a redrive, also enter the on-call engineer
   who made the decision.
3. Submit the command one time.
4. If the outcome is `unknown`, do not submit it again. Read the trigger until its status changes.
5. If the trigger has a transaction but its settlement handoff does not, select **Record on handoff**.
   The action appears two minutes after the send. It sends nothing to the oracle.

The gateway applies the approval checklist and the limit of one redrive for each incident. If it
refuses a second redrive, escalate to the Service Owner. The gateway does not serve triggers of an
earlier deployment. For those, use the signed request below.

Example re-drive request:

```bash
curl -X POST http://127.0.0.1:3001/api/oracle/redrive \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer ${ORACLE_API_KEY}" \
  -H "x-timestamp: <unix-ms>" \
  -H "x-signature: <hmac-sha256>" \
  -d '{"tradeId":"123","triggerType":"RELEASE_STAGE_1","requestId":"manual-redrive-001","expectedIdempotencyKey":"<reviewed idempotency key>"}'
```

`expectedIdempotencyKey` names the trigger that you reviewed. The oracle answers `409` if that
trigger is no longer the latest one, or no longer waits for a redrive. Always send it. Without it,
a repeated request can redrive the replacement trigger.

The oracle signer sends one transaction at a time. If an earlier transaction is not final, an approval
or a redrive returns `409` with `SignerBusy`. The trigger does not change. Wait until the earlier
transaction is final, then send the command again with a new idempotency key. If the earlier transaction has no hash, escalate
to the oracle service owner.

## Expected Results

- Idempotency is preserved by `actionKey`/`idempotencyKey`.
- If action was already executed on-chain: trigger is marked confirmed without duplicate execution.
- If still pending: one new re-drive attempt is created and processed under bounded retry policy.
- If re-drive behavior or approval state deviates from the allowed automation classes, stop and route the decision through `docs/runbooks/programmability-governance.md`.

## Evidence To Collect For Incidents

- Service health and readiness output.
- Oracle/reconciliation/indexer logs around affected `tradeId`.
- Trigger record status history with `attempt_count`, `last_error`, and timestamps.
- Transaction hashes and on-chain state evidence used for decisioning.
- Incident packet: `docs/incidents/incident-evidence-template.md`
- Operator audit packet for approved/manual actions: `docs/runbooks/operator-audit-evidence-template.md`

## Escalation Matrix

- `SEV-1` (page immediately, response target: `<= 15 min`):
  - Duplicate release risk, conflicting confirmation outcomes, or widespread terminal failures.
- `SEV-2` (response target: `<= 30 min`):
  - Repeated exhausted retries on multiple trades with no duplication risk yet.
- `SEV-3` (response target: `<= 2 hours`):
  - Isolated redrive failures with clear operator recovery path.

When escalating, include: `tradeId`, `actionKey`, `requestId`, `txHash`, current status, retry count, and last 15 minutes of logs from oracle/reconciliation/indexer.

## Rollback / Backout

1. Pause manual re-drive operations.
2. Run `docs/incidents/first-15-minutes-checklist.md`.
3. Capture evidence bundle and notify on-call/service owner.
4. Restore previous known-good oracle deployment/config if regression is suspected.

## Cross-Links

- Incident checklist: `docs/incidents/first-15-minutes-checklist.md`
- Incident evidence template: `docs/incidents/incident-evidence-template.md`
- Operator audit evidence template: `docs/runbooks/operator-audit-evidence-template.md`
- Staging gate runbook: `docs/runbooks/runtime-release-gate.md`
- Staging gate diagnostics (non-real profile): `docs/runbooks/runtime-release-gate.md`
- Hybrid lifecycle walkthrough: `docs/runbooks/hybrid-split-walkthrough.md`

## Manual Approval Mode (Pilot)

### Overview

When `ORACLE_MANUAL_APPROVAL_ENABLED=true`, every newly submitted trigger pauses
at `PENDING_APPROVAL` before any blockchain transaction is attempted.
The trigger sits in the DB waiting for an explicit human decision.

### Flag Behaviour

| `ORACLE_MANUAL_APPROVAL_ENABLED` | What happens on trigger submit                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `false` (default)                | Trigger executes immediately as before                                                                                    |
| `true`                           | Trigger is persisted as `PENDING_APPROVAL` and returned to caller. No blockchain call is made until `/approve` is called. |

Setting the flag requires a service restart (it is read at boot from env).

### Pre-Approval Checklist (Operator)

Before calling `/approve`, verify all of the following:

1. Query the pending trigger, confirm `trade_id`, `trigger_type`, `created_at`.
2. Confirm no other active trigger exists for the same `action_key`.
3. Verify on-chain trade status matches the expected pre-condition for the `trigger_type`:
   - `RELEASE_STAGE_1` -> trade must be `LOCKED`
   - `CONFIRM_ARRIVAL` -> trade must be `IN_TRANSIT`
   - `FINALIZE_TRADE` -> trade must be `ARRIVAL_CONFIRMED` and dispute window expired
4. Confirm no recent `CONFIRMED` or `SUBMITTED` trigger exists for the same `action_key`.

If the trade is paused or contained, `/approve` refuses with `400` or `409` and the trigger stays
`PENDING_APPROVAL`. Approve it again after the pause or containment ends.

If the oracle cannot complete a check, it returns `503` with `NotStarted`. The trigger did not change
and nothing was sent. Try again when the chain provider or the database is available.

All approve and reject actions are also emitted as `audit`-level log entries
(`TRIGGER_APPROVED`, `TRIGGER_REJECTED`) searchable by `idempotencyKey` and `tradeId`.

### Escalation And Rollback Path

| Situation                                                         | Action                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Trigger approved but blockchain action fails and exhausts retries | Use standard redrive flow                                                                        |
| Same `actionKey` appears in `PENDING_APPROVAL` a second time      | Do **not** approve. Escalate to Service Owner, indicates a duplicate submission at the API layer |
| On-chain state does not match expected pre-condition              | Reject with reason, escalate to Service Owner for hotfix decision                                |
