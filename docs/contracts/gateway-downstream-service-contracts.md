# Gateway Downstream Service Contracts

Snapshot date: 2026-04-28

## Purpose

This document records the gateway-owned consumer contracts for downstream
services. It is intentionally small: the goal is to catch incompatible response
shape or authority drift early without introducing a separate contract-testing
platform.

## Contract Rules

### `gateway -> auth`

Gateway treats `/api/auth/v1/session` as the authority source for account,
role, capability, and signer-binding truth.

Required successful response:

- `success: true`
- `data.userId`
- `data.walletAddress` as a string or `null`
- `data.role` as one of `buyer`, `supplier`, `admin`, `oracle`
- `data.capabilities` as an array of known operator capability strings
- `data.signerAuthorizations` as an array of known signer bindings
- `data.issuedAt` and `data.expiresAt` as finite numbers

Gateway must fail closed when this shape drifts because route authorization,
treasury permissions, and signer-policy checks depend on these fields.

Validation:

- `gateway/tests/authSessionClient.test.ts`
- `gateway/tests/authMiddleware.test.ts`

### `gateway -> treasury`

Gateway treats treasury internal APIs as response-envelope contracts.

Required successful response:

- `success: true`
- `data` present
- mutation `data` must be a JSON object/record, not an array or scalar

Required error response fields used by gateway:

- `error.code`
- `error.message`
- optional `error.details`

Gateway maps `404` to `NOT_FOUND`, `409` to `CONFLICT`, validation failures to
`VALIDATION_ERROR`, and other upstream failures to `UPSTREAM_UNAVAILABLE`.

Validation:

- `gateway/tests/treasuryWorkflowService.test.ts`
- `gateway/tests/treasuryRoutes.contract.test.ts`

### `gateway -> ricardian`

Gateway consumes `/api/ricardian/v1/hash/:hash/document?tenantId=<tenant>` as a
tenant-scoped document lookup contract. The tenant is the settlement handoff's
`sourceApiKeyId`; when it cannot be resolved, gateway does not request the document and
reports the Ricardian snapshot as unavailable. Registrations through
`POST /settlement/ricardian-documents` carry the authenticated platform key id as `tenantId`.
Ricardian accepts a named tenant only because the gateway's Ricardian key id is listed in
Ricardian's `TENANT_DELEGATION_API_KEYS`; without that entry it answers `403 TenantMismatch`.

Required successful document fields:

- `hash`
- `documentRef`
- `requestId`
- `tenantId`
- `createdAt`

Gateway preserves `404` as not-found and fails closed on invalid successful
payloads.

Documents registered before Ricardian recorded tenants have no owner, so the lookup above answers
`404`. For a create-trade request only, Gateway then calls
`/api/ricardian/v1/hash/:hash/untenanted-reference`, which returns the hash, `documentRef` and
`termKeys` and never the terms. The document counts as the order's terms only when the caller's own
handoff holds the same hash and its `metadata.orderId` matches `agroasys-order:<id>:terms:<version>`.
Otherwise the command stops with `legacy_terms_unattributed` until a person reconciles it. No tenant
is written to the old row.

Gateway checks the terms before it accepts a create-trade command and stores the result with the
accepted event. The worker reuses that result, so a later Ricardian outage does not stop the command.
A command stored before this rule waits for Ricardian without using up its attempts. It ends when its
signed authorization expires.

Validation:

- `gateway/tests/ricardianClient.test.ts`
- `gateway/tests/ricardianRoutes.contract.test.ts`

### `gateway -> indexer`

Gateway consumes indexer GraphQL trade and overview snapshots for dashboard
trade reads.

Required response fields:

- `data.trades` as an array
- `data.overviewSnapshotById.lastIndexedAt`
- `data.overviewSnapshotById.lastProcessedBlock`
- `data.overviewSnapshotById.lastTradeEventAt`
- trade records with known status, ISO timestamps, and parseable raw USDC
  amounts

Gateway must reject unknown trade status values, invalid timestamps, invalid raw
amounts, and missing freshness snapshots.

Validation:

- `gateway/tests/tradeReadService.test.ts`
- `gateway/tests/tradeRoutes.contract.test.ts`

### `gateway -> reconciliation`

Current dashboard reconciliation reads are gateway-ledger backed. The runtime
service boundary that gateway actively depends on today is reconciliation
health/readiness through compose and operations checks.

Validation:

- `gateway/tests/reconciliationReadService.test.ts`
- `gateway/tests/reconciliationRoutes.contract.test.ts`
- `scripts/cotsel.sh health`

## Non-Goals

- No generic consumer-driven-contract framework.
- No duplicate schema registry.
- No broad service communication rewrite.
- No production claims beyond the contracts and tests above.
