# Runtime Release Gate

## Purpose

Run the release gate against the `runtime` profile (the real indexer pipeline) and validate reconciliation against indexed chain state. The gate is invoked by `scripts/cotsel.sh up --gate`, which runs `scripts/runtime-gate.sh` after env validation and image build.
For pilot startup sequencing and go/no-go criteria, use `docs/runbooks/pilot-environment-onboarding.md`.
For the controlled Base Sepolia validation itself, use `docs/runbooks/base-sepolia-gasless-settlement-proof.md`, run `pnpm run pilot:rehearsal --window-id <window-id>`, and store the resulting packet under `reports/base-sepolia-pilot-validation/`.
For participant-facing pilot workflow guidance, use `docs/runbooks/non-custodial-pilot-user-guide.md`.
For Base mainnet launch approval and production rollback control, use:

- `docs/runbooks/base-mainnet-go-no-go.md`
- `docs/runbooks/base-mainnet-cutover-and-rollback.md`

## Indexer components

The `runtime` profile uses the real indexer pipeline:

- `indexer-migrate`
- `indexer-pipeline`
- `indexer-graphql`

## Preconditions

- Docker Engine + Compose plugin installed.
- `.env.runtime` created from `.env.runtime.example` with every value filled in.
- No runtime key is inherited from the invoking shell. The strict loader rejects
  ambient overrides, duplicate or unknown keys, and shell expressions.
- Staging sets `COTSEL_ENVIRONMENT=staging` with `NODE_ENV=production`; local
  Compose sets `COTSEL_ENVIRONMENT=local` with `NODE_ENV=development`.
- The `runtime` profile must be Base Sepolia only:
  - `STAGING_E2E_REAL_NETWORK_NAME=Base Sepolia`
  - `STAGING_E2E_REAL_CHAIN_ID=84532`
- Active runtime URLs must not point at retired legacy settlement infrastructure.
- For the controlled pilot runtime, gateway/oracle/reconciliation must use
  managed Base Sepolia primary + fallback provider inputs instead of public
  Base RPC defaults.
- Reconciliation/oracle RPC and indexer endpoints must target the same chain dataset.
- `INDEXER_START_BLOCK` must be the deployment block of the configured contract. The gate never derives it from the chain head, because the indexer rejects any other block.
- Indexer processor settings must include:
  - `FINALITY_CONFIRMATION_BLOCKS=1`
  - this is only the Squid ingestion buffer, not the operator-facing Base confirmation truth
  - workflow progression and treasury evidence still use the explicit `safe` / `finalized` policy from issue `#377`
- If the managed RPC provider is unstable under live tail load, the active
  indexer supports explicit hardening knobs:
  - `INDEXER_RPC_CAPACITY`
  - `INDEXER_RPC_MAX_BATCH_CALL_SIZE`
  - `INDEXER_RPC_REQUEST_TIMEOUT_MS`
  - `INDEXER_RPC_RETRY_ATTEMPTS`
  - `INDEXER_RPC_HEAD_POLL_INTERVAL_MS`
  - `INDEXER_RPC_INGEST_DISABLED`
  - `INDEXER_RPC_BLOCK_SPLIT_SIZE`
- Lag gate controls:
  - `STAGING_E2E_MAX_INDEXER_LAG_BLOCKS` (strict default `500`)
  - `STAGING_E2E_REAL_LAG_WARMUP_SECONDS` (default `180`)
  - `STAGING_E2E_REAL_LAG_POLL_SECONDS` (default `5`)

## Commands

```bash
cp .env.runtime.example .env.runtime

scripts/validate-env.sh runtime
scripts/cotsel.sh down || true
scripts/cotsel.sh up
scripts/cotsel.sh health
scripts/runtime-gate.sh
pnpm --filter ./notifications run build
scripts/notifications-gate.sh runtime
scripts/cotsel.sh logs reconciliation
scripts/cotsel.sh logs indexer-graphql
scripts/cotsel.sh down
```

## CI scope note

The manual `runtime` gate flow above is a staging validation runbook.
GitHub Actions release-gate enforces workspace lint/typecheck/test/build checks and a CI-safe gate path (`scripts/validate-env.sh runtime` plus `STAGING_E2E_REAL_GATE_ASSERT_CONFIG_ONLY=true scripts/runtime-gate.sh`).
CI does not execute the full Docker `up/health/logs/down` sequence from this runbook.
This runbook is a prerequisite gate for pilot readiness; it is not the
canonical pilot rehearsal report or evidence packet.
It is also not, by itself, a production go/no-go record.
If only `--config-only` rehearsal was run, treat that as repo-local rehearsal
contract proof, not a live environment rehearsal.
Source of truth for CI behavior: `.github/workflows/release-gate.yml`.
CI also runs deterministic notification-path verification and uploads `ci-report-notifications-gate`.

## Expected output

- `scripts/cotsel.sh health` reports required services running and healthy.
- `scripts/validate-env.sh runtime` reports the reviewed
  `redacted_config_sha256`; record it with the candidate evidence.
- `scripts/runtime-gate.sh` reports:
  - schema parity result
  - indexer head + lag metrics
  - reorg/resync probe result
  - reconciliation run summary
  - drift classification snapshot
  - warmup-aware lag enforcement (lag threshold enforced after head readiness)
- `scripts/notifications-gate.sh runtime` writes `reports/notifications/runtime.json` with:
  - delivery + dedup checks for critical oracle/reconciliation event types
  - severity-route/template metadata validation

## Common failure modes

- `STAGING_E2E_REAL_REQUIRE_INDEXED_DATA=true` with empty contract scope: gate fails until a seeded contract/event stream is available.
- `negative lag`: RPC and indexer pipeline are on different networks.
- `indexer head metric unavailable`: `indexer-graphql` not ready or no squid status response.
- `indexer head metric unavailable after warmup`: startup is too slow for configured warmup window; tune `STAGING_E2E_REAL_LAG_WARMUP_SECONDS` only after confirming pipeline is healthy.
- malformed RPC JSON / oversized live responses: reduce `INDEXER_RPC_CAPACITY`
  and `INDEXER_RPC_MAX_BATCH_CALL_SIZE`, or temporarily switch to
  archive-only ingest with `INDEXER_RPC_INGEST_DISABLED=true` if the pilot
  window can tolerate archive lag.
- `reconciliation once run failed`: invalid RPC/contract addresses or DB connectivity issue.
- `indexed data requirement enabled but no indexed trades found`: contract/start block scope has no indexed events yet.
- `notifications gate failed`: notifications package was not built (`notifications/dist/index.js` missing) or deterministic critical-path probe checks failed.

## Rollback / backout

1. Stop profile:

```bash
scripts/cotsel.sh down
```

2. Revert `.env.runtime` to last known-good values.
3. Re-run the command sequence from a clean start.

## Escalation

Escalate if any of the following persists after one clean restart:

- Indexer GraphQL never reaches readiness.
- Lag remains negative.
- Reconciliation fails with repeated critical drift or on-chain read errors.
- The profile still requires public or placeholder provider values to run.
