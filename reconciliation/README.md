# Reconciliation Worker v0

Read-only worker that compares indexed trade state to on-chain trade state and persists drift findings.

## Features

- Read-only reconciliation (no on-chain writes)
- Idempotent run keys
- Drift persistence in Postgres (`reconcile_runs`, `reconcile_drifts`)
- Severity classification (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW`)
- CLI entrypoints:
  - `pnpm run reconcile:once`
  - `pnpm run reconcile:daemon`

## Run

```bash
cp .env.example .env
pnpm install --frozen-lockfile
pnpm run reconcile:once
```

Daemon mode is disabled by default. Set `RECONCILIATION_ENABLED=true` to run continuously.

Reconciliation requires a reachable `RPC_URL` at startup and fails fast with a clear error when the endpoint is unavailable.

## Healthcheck

After building, run:

```bash
pnpm run healthcheck
```

Reconciliation is a worker process. Its readiness is exposed through process startup + healthcheck command rather than `/ready`.

## Internal evidence server

`GET /notifications` on the internal health server returns the notification backlog of the worker. It returns HTTP 503
when the backlog cannot be read.

## Observability

Structured logs include baseline keys:

- `service`
- `env`

Correlation keys are emitted by reconciliation findings when available:

- `tradeId`
- `actionKey`
- `requestId`
- `txHash`

## Docker

See `docs/cotsel-cli.md` and `docs/runbooks/reconciliation.md`.

## License

Licensed under Apache-2.0.
See the repository root `LICENSE` file.
