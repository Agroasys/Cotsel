# API Gateway Orchestration Boundary

## Purpose and scope

Define the operational boundary for API orchestration between the Web2 ingress layer and core services (`oracle`, `treasury`, `reconciliation`, `indexer`, `notifications`).

This runbook is the source of truth for boundary behavior under issues #78, #123, and #124. The dedicated dashboard operator gateway now exists in-repo under `gateway/`, its downstream routing/auth/timeout policy is centralized in `gateway/src/core/serviceRegistry.ts` and `gateway/src/core/serviceOrchestrator.ts`, and its failed-operation replay workflow is documented in `docs/runbooks/gateway-dead-letter-workflow.md`.

## Routing ownership and service contract

Current runtime behavior is split between:

- service-owned runtime semantics inside each backend
- gateway-owned downstream orchestration policy for any gateway-mediated HTTP call

The gateway remains an operator control plane and does not replace service-owned validation or idempotency.

| Request class                | Current endpoint owner              | Gateway orchestration contract                                                                                                                                  |
| ---------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Oracle settlement actions    | `oracle` (`/api/oracle/*`)          | Gateway uses explicit `oracle_legacy_hmac` service auth when configured, forwards `x-request-id`/`x-correlation-id`, and never retries mutations automatically. |
| Treasury ledger + payout ops | `treasury` (`/api/treasury/v1/*`)   | Gateway uses shared HMAC service auth when configured, forwards request/correlation IDs, retries reads only, and fails closed for mutations.                    |
| Reconciliation execution     | `reconciliation` worker (CLI/job)   | No public HTTP mutation surface; gateway probes `/health` only and does not invent mutation fallback.                                                           |
| Indexer reads                | `indexer-graphql` (`/graphql`)      | Read-only query surface wrapped by a dedicated indexer client with bounded read retries and watermark validation.                                               |
| Ricardian reads              | `ricardian` (`/api/ricardian/v1/*`) | Gateway uses shared HMAC service auth when configured, retries reads only, and treats 404 as a true not-found instead of degraded fallback.                     |
| Notifications emission       | library/runtime hooks               | No gateway mutation/read surface yet; operations summary may probe a configured URL but absence remains deterministic `unavailable`.                            |

### Agroasys settlement handoff progression

Agroasys uses two service-authenticated, separately idempotent gateway calls for every automatic
settlement transition. `POST /settlement/handoffs` first records the durable handoff and its
immutable phase. After that succeeds, `POST /settlement/handoffs/{handoffId}/oracle-execution`
maps that stored phase to the authoritative oracle command. The executable phases are the 60%
custody-and-document release, standard 72-hour inspection availability, explicitly classified
48-hour packaged-local inspection availability, immediate final release after buyer acceptance,
and final release after an undisputed notice deadline.

Inspection availability is a zero-money handoff. It exists to start the matching Cotsel contract
clock from the same contract-defined milestone used by Agroasys; it must never be interpreted as a
supplier or treasury payment. Dispute-resolution handoffs are not automatically progressed through
this route because their payout allocation remains governed by the dispute-resolution workflow.

The progression route accepts only a numeric on-chain Cotsel trade identifier. A legacy order
reference cannot be substituted. If ingress succeeds but oracle progression fails with a server or
transport error, the Agroasys outbox retries the same ingress key and the same progression key; the
gateway replays the stored ingress response and retries the released progression reservation. A 4xx
state conflict is retained as deterministic evidence and requires correction or operator review,
not a mutated retry.

A compliance hold stops oracle progression from the platform and from an operator. Progression is on
hold when it is blocked, the latest decision is a denial, or the override has expired. A trade without
a compliance record is not on hold. The gateway checks one time, before it calls the oracle. To stop a
command that the oracle already has, pause the trade on-chain.

For a platform request, the gateway answers `409` with `details.reason` set to `compliance_hold`, or
`503` when it cannot read the compliance record. It sends nothing to the oracle and does not retain the
answer, so the same progression key works after the hold ends. If the platform has stopped its retries
by then, redrive its message from the dead-letter queue. An operator uses a new idempotency key.

Ownership rule:

- Gateway orchestration policy ownership: platform/ops maintainers under the active Base governance scope.
- Service behavior ownership: each service owner remains responsible for validation and idempotency inside their runtime.

## Authentication propagation rules (headers/claims, what must never be forwarded)

Rules that apply to gateway-mediated traffic:

- Preserve only required upstream auth material:
  - Oracle contract: `Authorization: Bearer <API_KEY>`, `X-Timestamp`, `X-Signature`.
  - Treasury contract (when `AUTH_ENABLED=true`): `x-agroasys-timestamp`, `x-agroasys-signature`, optional `x-agroasys-nonce`, optional `X-Api-Key`.
- Ricardian contract (when `AUTH_ENABLED=true`): `x-agroasys-timestamp`, `x-agroasys-signature`, optional `x-agroasys-nonce`, optional `X-Api-Key`.
- Never forward raw secrets, private keys, or internal signing material in headers/body logs.
- Never forward dashboard bearer sessions, cookies, or user tokens to internal services that use service-to-service auth.
- For internal retries/replays, regenerate service signatures per request; do not replay stale signed headers.
- Gateway-controlled header precedence is:
  - request/correlation IDs from gateway request context
  - caller-supplied non-auth metadata headers when explicitly allowed
  - service-auth headers generated by the gateway and never overridden by caller input

## Correlation IDs + request IDs (exact fields, generation, logging expectations)

Gateway-orchestrated traffic must align with `AuditEnvelopeV1` in
`docs/observability/logging-schema.md`.

Minimum fields for boundary investigations:

- `tradeId`
- `actionKey`
- `requestId`
- `correlationId`
- `traceId`
- `intent`
- `outcome`
- `txHash` when a chain action occurs

Operational rules:

- Mutating oracle calls must include `requestId` in request body (already required by oracle API contract).
- If ingress receives no request correlation header, generate one at ingress and attach to downstream logs as `traceId`.
- For dashboard or operator-initiated actions, generate or preserve a stable `correlationId` that survives retries and later incident review.
- Keep `requestId` stable across retry attempts for the same client intent; use `actionKey`/idempotency logic in downstream services to prevent duplication.
- Populate `intent` and `outcome` explicitly in gateway-owned ledgers and incident artifacts even when downstream services still emit only the correlation baseline.

## Timeouts and retries (default ceilings; per-service overrides; retry budget)

Current deterministic behavior in-repo:

- Oracle retry loop: bounded by `RETRY_ATTEMPTS` (default `3`) with exponential backoff from `RETRY_DELAY` (default `1000ms`, max `30000ms`).
- Reconciliation: no mutating retry loop; reruns are daemon/one-shot controlled.
- Notifications: bounded retries per notifier configuration (`retryAttempts`, `retryDelayMs`, `maxRetryDelayMs`).
- Staging gate readiness retries use bounded shell retries (for example, `retry_cmd 30 2` in `scripts/runtime-gate.sh`).

Boundary rule for the dashboard gateway runtime (#123):

- Gateway retry policy is centralized in `serviceRegistry.ts`.
- Reads may retry only within the configured `GATEWAY_DOWNSTREAM_READ_RETRY_BUDGET` and only for transport/upstream-unavailable failures.
- Mutations use `GATEWAY_DOWNSTREAM_MUTATION_RETRY_BUDGET=0` by default and must fail closed unless a later durable handoff explicitly owns replay.
- Keep gateway retry budget lower than or equal to downstream idempotent safety model.

## Failure modes: fallback, dead-letter, and "who owns the incident"

Current state:

- Gateway-owned failed operations are persisted in `failed_operations` and replayed with `scripts/gateway-dead-letter-workflow.mjs`.
- Governance/compliance mutation failures are dead-lettered only for infrastructure or unexpected failures; client/business conflicts are returned directly and are not replayable.
- Settlement callback deliveries retain their service-specific retry loop and `dead_letter` status, and terminal failures are mirrored into the gateway failed-operation ledger.
- Oracle provides deterministic exhaustion state (`EXHAUSTED_NEEDS_REDRIVE`) plus manual redrive controls (`docs/runbooks/oracle-redrive.md`).
- Reconciliation and staging gate outputs provide drift/error evidence for incident triage.
- Gateway HTTP orchestration now fails mutating downstream calls immediately on upstream failure unless a service-specific durable queue already exists outside the gateway path.

Fallback policy:

- If gateway/orchestration behavior is unclear, route incident through runbooks with deterministic evidence:
  - `docs/runbooks/gateway-dead-letter-workflow.md`
  - `docs/incidents/first-15-minutes-checklist.md`
  - `docs/runbooks/oracle-redrive.md`
  - `docs/runbooks/reconciliation.md`

Incident ownership:

- Gateway boundary incident commander: platform/ops on-call.
- Service-specific correctness owner: affected service owner (oracle/treasury/reconciliation/indexer).

## Error taxonomy (client vs upstream vs infra) and expected response mapping

Use this classification for deterministic handoff:

| Error class                    | Typical source                                                                  | Expected handling                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Client/contract error          | Missing required fields, invalid auth headers, invalid request shape            | Return deterministic 4xx with stable error code; do not retry automatically.       |
| Upstream business/state error  | Trade state precondition fails, idempotency conflict, payout transition invalid | Return deterministic error body; classify as service-owned incident if persistent. |
| Infrastructure/transient error | RPC timeout, DB connectivity, indexer unavailable                               | Retry only within bounded policy; escalate to on-call if threshold exceeded.       |

Dead-letter rule:

- Only `infrastructure` and `unexpected` failures are eligible for gateway replay.
- Replay keeps the original `requestId`, `correlationId`, and `idempotencyKey`.
- Gateway replay is operator-controlled and must use `scripts/gateway-dead-letter-workflow.mjs`; do not manually resubmit mutated payloads without the original evidence context.

## Observability requirements (log fields, metrics, traces)

Minimum log requirements:

- Include the `AuditEnvelopeV1` baseline from `docs/observability/logging-schema.md`.
- Redact auth/signature secrets from logs and artifacts.

Required operational evidence for gateway-boundary incidents:

- health/readiness outputs for affected services
- correlated logs using `tradeId`, `actionKey`, `requestId`, `correlationId`, `traceId`, and `txHash`
- failed-operation ledger records when a gateway mutation or settlement callback reaches dead-letter
- release-gate reports when incident overlaps staging validation

Current adoption note:

- `gateway` generic request logs already emit `requestId` and `correlationId`, but
  several downstream services still expose only the correlation baseline
  (`tradeId`, `actionKey`, `requestId`, `txHash`, `traceId`).
- During incidents, source missing `intent`, `outcome`, and actor fields from
  gateway ledgers or operator evidence packets rather than inferring them from
  free-form logs.

Metric references (existing schema baseline):

- `auth_failures_total`
- `replay_rejects_total`
- `oracle_exhausted_retries_total`
- `oracle_redrive_attempts_total`
- `reconciliation_drift_classifications_total`

## Operational ownership matrix (RACI: gateway owner vs service owner vs on-call)

| Activity                                   | Gateway owner (Ops/Platform) | Service owner | On-call |
| ------------------------------------------ | ---------------------------- | ------------- | ------- |
| Define ingress-to-service routing contract | A/R                          | C             | I       |
| Maintain service auth contracts            | C                            | A/R           | I       |
| Correlation field compliance in logs       | A/R                          | A/R           | C       |
| Retry budget and timeout policy updates    | A/R                          | C             | C       |
| Redrive/recovery execution during incident | C                            | A/R           | A/R     |
| Post-incident runbook update               | A/R                          | C             | C       |

Legend: `A` accountable, `R` responsible, `C` consulted, `I` informed.

## Runbook quick actions (first 15 minutes checklist links)

1. Run incident triage baseline: `docs/incidents/first-15-minutes-checklist.md`.
2. If a gateway mutation or settlement callback was dead-lettered, execute `docs/runbooks/gateway-dead-letter-workflow.md`.
3. If oracle path is impacted, execute `docs/runbooks/oracle-redrive.md`.
4. If drift/indexing mismatch is suspected, execute `docs/runbooks/reconciliation.md`.
5. Validate profile health and release-gate diagnostics:

- `docs/runbooks/runtime-release-gate.md`
- `docs/runbooks/runtime-release-gate.md`
