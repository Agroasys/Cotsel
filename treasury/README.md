# Treasury Settlement Evidence v0

Append-only settlement-evidence, treasury close, and revenue-controls service for
treasury-relevant events.

This service is not the customer accounting ledger. Agroasys Aurora/Postgres
plus the Agroasys shadow ledger remain canonical for balances, reporting, and
participant-visible funds state.

Canonical boundary:

- [`../docs/adr/adr-0412-treasury-revenue-controls-boundary.md`](../docs/adr/adr-0412-treasury-revenue-controls-boundary.md)

## Capabilities

- Ingests `FundsReleasedStage1` and `PlatformFeesPaidStage1` from indexer GraphQL
- Stores append-only settlement-evidence entries
- Stores append-only payout lifecycle state events
- Stores accounting periods, sweep batches, external execution handoff records (`partner_handoffs`, compatibility schema name), and revenue realization records
- Exposes read/query/export endpoints for reconciliation and payout-eligibility review
- Exposes treasury revenue-controls read endpoints for operator/reporting surfaces
- Exposes deterministic accounting-period rollforward, close-packet, and sweep-batch trace outputs
- Exposes internal-only mutation endpoints for gateway-owned finance workflow, sweep matching, handoff, and realization evidence
- Blocks payout/export when reconciliation is missing, stale, drifted, or out of scope
- Blocks accounting-period close when tracked sweep-batch trades are not reconciliation-clear
- Exposes reconciliation control-summary metadata for upstream operator surfaces

## Endpoints

Public read/reporting routes:

- `GET /api/treasury/v1/entries`
- `GET /api/treasury/v1/entries/accounting`
- `GET /api/treasury/v1/entries/:entryId/accounting`
- `GET /api/treasury/v1/accounting-periods`
- `GET /api/treasury/v1/accounting-periods/:periodId/rollforward`
- `GET /api/treasury/v1/accounting-periods/:periodId/close-packet?format=json|markdown`
- `GET /api/treasury/v1/sweep-batches`
- `GET /api/treasury/v1/sweep-batches/:batchId`
- `GET /api/treasury/v1/sweep-batches/:batchId/trace`
- `GET /api/treasury/v1/entries/:entryId/partner-handoff`
- `GET /api/treasury/v1/export?format=json|csv`
- `GET /api/treasury/v1/reconciliation/control-summary`
- `GET /api/treasury/v1/health`
- `GET /api/treasury/v1/ready`

Internal mutation routes for gateway/service callers:

- `POST /api/treasury/v1/internal/ingest`
- `POST /api/treasury/v1/internal/entries/:entryId/state`
- `POST /api/treasury/v1/internal/entries/:entryId/partner-handoff`
- `POST /api/treasury/v1/internal/entries/:entryId/partner-handoff/evidence`
- `POST /api/treasury/v1/internal/entries/:entryId/realizations`
- `POST /api/treasury/v1/internal/entries/:entryId/bank-confirmation`
- `POST /api/treasury/v1/internal/accounting-periods`
- `POST /api/treasury/v1/internal/accounting-periods/:periodId/request-close`
- `POST /api/treasury/v1/internal/accounting-periods/:periodId/close`
- `POST /api/treasury/v1/internal/sweep-batches`
- `POST /api/treasury/v1/internal/sweep-batches/:batchId/entries`
- `POST /api/treasury/v1/internal/sweep-batches/:batchId/request-approval`
- `POST /api/treasury/v1/internal/sweep-batches/:batchId/approve`
- `POST /api/treasury/v1/internal/sweep-batches/:batchId/match-execution`
- `POST /api/treasury/v1/internal/sweep-batches/:batchId/external-handoff`
- `POST /api/treasury/v1/internal/sweep-batches/:batchId/close`

Health semantics:

- `/health`: process-level liveness
- `/ready`: dependency readiness (database connectivity check)

## Service Auth (optional)

When `AUTH_ENABLED=true`, all API endpoints except `health` and `ready` require HMAC headers:

- `x-agroasys-timestamp` (unix seconds)
- `x-agroasys-signature` (HMAC-SHA256)
- `x-agroasys-nonce` (optional; deterministic fallback derived when omitted)

Protected treasury endpoints:

- `GET /api/treasury/v1/entries`
- `GET /api/treasury/v1/export?format=json|csv`
- `GET /api/treasury/v1/reconciliation/control-summary`
- all `/api/treasury/v1/internal/*` routes

Optional key-based mode:

- `X-Api-Key` to select key-specific secret from `API_KEYS_JSON`
- If `X-Api-Key` is omitted, middleware can verify with `HMAC_SECRET`

Nonce replay store:

- `NONCE_STORE=redis|postgres|inmemory`
- `REDIS_URL` required when `NONCE_STORE=redis`
- `NONCE_TTL_SECONDS` controls nonce replay window (defaults to `AUTH_NONCE_TTL_SECONDS`)
- `NODE_ENV=production` rejects `NONCE_STORE=inmemory` at startup

Canonical string format:
`METHOD\nPATH\nQUERY\nBODY_SHA256\nTIMESTAMP\nNONCE`

Auth failures return structured JSON with stable `code` values (for example: `AUTH_MISSING_HEADERS`, `AUTH_INVALID_SIGNATURE`, `AUTH_FORBIDDEN`).
`API_KEYS_JSON` entries must set `active` as an explicit boolean (`true` or `false`) for each key.

## Observability

Structured logs include baseline keys:

- `service`
- `env`

Correlation keys are emitted by call path when available:

- `tradeId`
- `actionKey`
- `requestId`
- `txHash`

## Revenue Controls

This service now models treasury close as persisted evidence, not spreadsheet-only workflow.

Canonical revenue-controls objects:

- `treasury_partner_handoffs`
- `treasury_partner_handoff_events`
- `accounting_periods`
- `sweep_batches`
- `sweep_batch_entries`
- `partner_handoffs`
- `revenue_realizations`

Compatibility note:

- `partner_handoffs` and related `partner_*` fields are retained as stable persistence names
- canonical semantics are external execution handoff evidence against a replaceable counterparty
- `treasury_partner_handoffs` and `treasury_partner_handoff_events` provide the ledger-entry
  Bridge execution trace and replay-safe evidence timeline for external cash-out events

Gateway capability note:

- gateway treasury routes are capability-gated as `treasury:read`, `treasury:prepare`,
  `treasury:approve`, `treasury:execute_match`, and `treasury:close`
- when the upstream auth session does not yet provide explicit treasury capabilities, the current
  admin fallback grants the full treasury capability set

Visible accounting state is computed from persisted facts:

- `HELD`
- `ALLOCATED_TO_SWEEP`
- `SWEPT`
- `HANDED_OFF`
- `REALIZED`
- `EXCEPTION`

Truth ownership and control semantics are frozen in:

- [`../docs/adr/adr-0412-treasury-revenue-controls-boundary.md`](../docs/adr/adr-0412-treasury-revenue-controls-boundary.md)

Operational close procedure:

- [`../docs/runbooks/treasury-revenue-close.md`](../docs/runbooks/treasury-revenue-close.md)

Chain-evidence ingestion is a scheduled single-owner worker, and readiness,
export and close fail closed once its freshness watermark lapses:

- [`../docs/runbooks/treasury-ingestion-freshness.md`](../docs/runbooks/treasury-ingestion-freshness.md)

Order Escrow V2 fees are booked from the finalized chain when `TREASURY_ORDER_ESCROW_V2_ADDRESS`,
`TREASURY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK`, `TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL` and
`TREASURY_ORDER_ESCROW_V2_CODEHASH`, the keccak256 of the reviewed runtime code, are all set. Nothing is booked while the
address has other code. Before activation, know these limits:

- The settlement RPC must serve state and logs of old blocks. A node that has pruned them stops the run.
- A version 2 entry is eligible for payout only while the latest signed reconciliation run of the same code clears its
  order. An export still leaves these entries out and states their count and amount in `omittedOrderV2`.
- A fee without a proven division into components is quarantined and blocks the period close. There is no approved
  way to resolve it yet.

External handoff state is append-only. A provider's `CREATED` or `FAILED` report
never marks value handed off, and contradictory terminal evidence freezes the
handoff instead of overwriting it:

- [`../docs/runbooks/treasury-provider-handoff-authority.md`](../docs/runbooks/treasury-provider-handoff-authority.md)

Revenue realization is bound to the exact reconciliation run and chain block it
was cleared against, and the realization record names both:

- [`../docs/runbooks/treasury-realization-reconciliation-binding.md`](../docs/runbooks/treasury-realization-reconciliation-binding.md)

External-provider assurance is an unresolved external dependency. The technical
controls are in place; the due-diligence, contract and escalation approvals are
not:

- [`../docs/runbooks/treasury-provider-assurance-dossier.md`](../docs/runbooks/treasury-provider-assurance-dossier.md)

Authoritative sweep execution evidence is matched from indexed `TreasuryClaimed` events. A batch
does not become `EXECUTED` from operator-supplied amount or destination fields alone.

## Docker

See `docs/cotsel-cli.md` and `docs/runbooks/runtime-stack.md` for runtime operations.

## PostgreSQL tests

Use a disposable PostgreSQL instance with permission to create databases and fixture roles.
Use the pinned repository toolchain. Set `DB_HOST`, `DB_PORT`, `DB_USER`, and `DB_PASSWORD` for that instance.

```sh
TZ=UTC TREASURY_POSTGRES_TESTS=true pnpm --filter treasury test
```

Close service and sidecar connections before fixture cleanup. Cleanup waits briefly for disconnected backends to disappear.
An open connection fails cleanup; cleanup does not terminate it. Inspect and close leaked connections before removing a retained fixture database.

## License

Licensed under Apache-2.0.
See the repository root `LICENSE` file.
