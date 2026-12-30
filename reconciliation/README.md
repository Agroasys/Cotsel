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

Reconciliation is a worker process (no HTTP server), so readiness is exposed through process startup + healthcheck command rather than `/ready`.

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

## Check that no V2 order is missing

`pnpm run reconcile:order-v2-coverage` needs no list of orders. It takes the arguments of the review below, without
the three that name an order, and `--deployment-block`, the block that created the escrow. It writes nothing. Both
witnesses must serve state and logs of old blocks. `--log-range` limits the blocks of one log query (10,000).

It reads every event of the escrow from both RPC witnesses, from that block to the final block that the indexer
reached. The events must add up to the protected total and the outstanding fees that the contract keeps. It then
compares them with the indexer in both directions.

`unreviewedBlocks` is how far the indexer is behind the final block of the witnesses. Above `--max-lag` (900 blocks)
the report is not complete, because newer orders were not looked at.

The balances cannot show hidden events whose amounts cancel out. If both witnesses and the indexer miss the same
events, the command does not notice. The indexer must therefore not use the RPC provider of a witness.

| Result                         | Meaning                                                                                                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exit 0, `complete: true`       | The indexer has every event unchanged. `orders` lists every funded order found on chain                                                                                                                    |
| Exit 1, `complete: false`      | `gaps` names each event that is missing, changed or unknown on chain, and its order when the event carries one. Too many `unreviewedBlocks`. A negative `unexplainedBalance` means that tokens are missing |
| Exit 1, an error and no report | Nothing was decided: a source was unavailable, incomplete, or the witnesses differ                                                                                                                         |

Review each order that `gaps` names with the command below. A positive `unexplainedBalance` is tokens that somebody
sent to the escrow. They belong to no order and are no fee. The command does not compare the records of the Gateway,
Treasury or the marketplace, and its report is not signed evidence.

## Review a whole V2 escrow and sign the result

The marketplace publishes an export of the original funding of every order each five minutes. The daemon of this
service looks for a new export every minute and reviews every order of the escrow once for each export. Every run is
a full review. The review has its own loop: a failure stops version 2 only, and version 1 goes on. It starts when
`RECONCILIATION_ORDER_ESCROW_V2_ADDRESS` is set and needs all other settings with that prefix.

An export is one file, `order-v2-funding/<chain>/<escrow>.json`, in a private bucket that keeps every version. It
holds three texts: a manifest, the records and an ECDSA P-256 signature over the manifest. The manifest names the
export, the service, the key, the chain, the escrow, the protocol and format version, the number and the SHA-256
digest of the records, the creation time and the cutoff. Every funding that the marketplace had recorded at the cutoff
is in the export. `RECONCILIATION_ORDER_ESCROW_V2_FUNDING_PUBLIC_KEYS` lists the accepted keys. This service can only
read the bucket and cannot sign an export. The key of the export, the key of this service and the payment keys must be
three different keys.

| Refusal                                     | Meaning                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `EXPORT_NOT_AUTHENTIC`                      | No accepted key signed the manifest                                        |
| `EXPORT_ALTERED`, `EXPORT_INCOMPLETE`       | The records do not match their digest or their number                      |
| `EXPORT_OTHER_DEPLOYMENT`                   | Another chain, escrow or protocol version                                  |
| `EXPORT_STALE`                              | The cutoff is older than ten minutes, or in the future                     |
| `EXPORT_REPLAYED`                           | Not newer than the last accepted export                                    |
| `EXPORT_CONTRADICTORY`                      | An identity that was accepted before, with other contents                  |
| `EXPORT_DUPLICATE_ORDER`                    | One order more than once                                                   |
| `EXPORT_ORDER_REMOVED`, `..._ORDER_CHANGED` | An order that was accepted before is missing or has other funding          |
| `EXPORT_UNREADABLE`                         | Another format, service or key name, or a record without all of its values |

A refused export starts no run. The last signed run then grows old, and Treasury blocks version 2 payouts and closes.
There is no switch to accept a refused export. A removed or changed order stays refused until the marketplace
publishes the original funding again. Accepted exports and the digest of each order are append-only.

`pnpm run reconcile:order-v2-run` does one review by hand. It takes the arguments of the coverage command and
`--funding-export`, a file with one export exactly as it was stored, and applies the same checks. It uses the database
and the finding signer of this service.

A run checks coverage first, then reviews every order that the chain names at the same checkpoint. A difference that
both witnesses prove stops the payments of that order, as in the review of one order.

| `result` of an order | Meaning                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `reconciled`         | The money of the order matches its signed funding, both witnesses and the indexer                    |
| `not_reconciled`     | It does not match, or a source could not decide. `containedOrders` names the orders with an incident |
| `missing_binding`    | The order is funded on chain, but is not in the export                                               |
| `not_on_chain`       | The application names the order, but it was not funded up to the checkpoint                          |

The run is one row of `reconcile_order_runs` with a signature over the complete result. Only the worker that holds the
lease can finish a run, and a finished run cannot change. A run that fails stores the kind of error and is no
evidence. After a crash the next start marks the dead run `ABANDONED` when its lease ends. The command exits 1 when
coverage is incomplete or an order is not `reconciled`, but the signed run is stored. The signed result names the
export, and one export has at most one finished run. A run that failed is repeated with the same export.

An order that was funded after the cutoff is `missing_binding` until the next export. It blocks its own payout only.

The Treasury payout gate accepts the latest finished run of its configured escrow. It needs a genuine signature, an age
and a funding export within `RECONCILIATION_MAX_AGE_SECONDS`, a reviewed block (`checkpointAt`) that is at most one hour older than that age,
complete coverage, the result `reconciled`, no open incident, and a checkpoint
that is not below the block of the fee. A period closes only when
the reviewed block and the cutoff of the export are both later than its end. Version 1 runs and their manifests do not
change.

## Review one V2 commercial order

Run `pnpm run reconcile:order-v2` against a V2 indexer and two independently operated RPC
endpoints.
Supply these arguments with the recorded values for the order.

| Argument                         | Source                                      |
| -------------------------------- | ------------------------------------------- |
| `--rpc`                          | First RPC endpoint on the reviewed chain    |
| `--witness-rpc`                  | Second endpoint, on a different origin      |
| `--graphql`                      | V2 indexer GraphQL endpoint                 |
| `--coverage`                     | V2 indexer coverage endpoint                |
| `--chain`, `--escrow`, `--asset` | Funded order's deployment and asset         |
| `--code-hash`                    | Reviewed runtime code hash                  |
| `--governance-source`            | Reviewed governance contract                |
| `--governance-code-hash`         | Its reviewed runtime code hash              |
| `--order-key`, `--funding-block` | Original funding record                     |
| `--funding-binding`              | JSON file with the original funding binding |

The command compares the indexed financial events with finalized escrow events and token
transfers. It checks payouts, refunds, accrued fees, and the remaining protected balance in
integer asset units. A missing event, wrong deployment, or inconsistent amount returns a failure.
Both RPC witnesses must agree, or the command returns no report. If both prove the same difference, the command records an
incident that stops the payments of this order. Run `pnpm run reconcile:order-containment list` to see open incidents.
See [Incidents of one order](../docs/contracts/order-escrow-v2.md#incidents-of-one-order). Production coverage and ledger
posting require the separately approved reconciliation path.
