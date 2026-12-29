# Indexer

Indexes **AgroasysEscrow** events from Base into Postgres (TypeORM) and exposes a read-only GraphQL API.

---

## Initial setup

```bash
# From Cotsel/ (monorepo root)
pnpm install --frozen-lockfile

# Start the database
docker compose up -d db

# Compile then apply existing migrations
pnpm run build
node migrate.js
```

---

## After changing `schema.graphql`

Only run `codegen` and `generate` when you actually edit `schema.graphql`. Do NOT run them on a first-time setup — the existing migrations in `db/migrations/` already cover the full schema.

```bash
# 1. Regenerate TypeORM entities
pnpm exec squid-typeorm-codegen

# 2. Compile (migration tool reads from lib/, not src/)
pnpm run build

# 3. Generate a new incremental migration
pnpm exec squid-typeorm-migration generate

# 4. Apply it through the checksum-enforcing wrapper
node migrate.js

# 5. Restart
node -r dotenv/config lib/main.js
```

## After changing handlers / ABI only (no schema change)

```bash
pnpm run build
node -r dotenv/config lib/main.js
```

> **Warning:** running `generate` against an empty DB will produce a "create everything" migration that conflicts with the existing ones. Always apply existing migrations first, then generate on top.

---

## Generated model policy

Files under `src/model/generated/` must remain the direct output of the official `squid-typeorm-codegen` command. Do not hand-edit or post-process generated models. Treat changes to entity or index decorators as schema metadata changes and review them together with the corresponding generated migration.

`@subsquid/typeorm-codegen` 2.4.0 currently emits an unused `Column_` import for entities that do not use the generic column decorator. This produces six known CodeQL findings:

- `overviewSnapshot.model.ts`
- `systemEvent.model.ts`
- `oracleEvent.model.ts`
- `oracleUpdateProposal.model.ts`
- `adminEvent.model.ts`
- `adminChangeProposal.model.ts`

These findings are tracked upstream in [subsquid/squid-sdk#547](https://github.com/subsquid/squid-sdk/issues/547). They may be dismissed as documented generated-code findings while the upstream issue remains open; do not suppress CodeQL coverage for the rest of the indexer.

---

## Command reference

| Command                                      | Description                                       |
| -------------------------------------------- | ------------------------------------------------- |
| `pnpm exec squid-typeorm-codegen`            | Regenerate TypeORM entities from `schema.graphql` |
| `pnpm exec squid-typeorm-migration generate` | Generate a new incremental migration              |
| `node migrate.js`                            | Validate and apply pending migrations             |
| `pnpm run build`                             | Compile TypeScript                                |
| `pnpm run typecheck`                         | Type-check without compiling                      |
| `pnpm run lint`                              | Run linter                                        |
| `pnpm run test`                              | Run tests                                         |
| `docker compose up -d db`                    | Start Postgres                                    |
| `docker compose logs -f`                     | Tail logs                                         |

## Chain data sources

`RPC_ENDPOINT` identifies the required chain provider. `RPC_FALLBACK_ENDPOINTS` optionally supplies additional providers. RPC access remains required for startup verification and recent blocks when an archive is configured.

`GATEWAY_URL` enables historical ingestion through the existing Subsquid archive client. Staging uses `https://v2.archive.subsquid.io/network/base-sepolia`. `SQD_API_KEY` supplies its Gateway-only credential from AWS Secrets Manager. Keep the key out of URLs, source files and diagnostic output. The public Portal API uses a different protocol and cannot replace this URL with the installed client. Gateway routing uses worker hosts recorded in the staging egress inventory. If the provider changes routing, qualify the new exact hostnames and update the shared firewall before deployment.

The archive uses the existing start block and stored checkpoint. Contract, ABI, chain, finality, quarantine and checkpoint checks remain active. Remove `GATEWAY_URL` to return to RPC-only ingestion without discarding the checkpoint. Historical catch-up can take substantially longer through RPC alone.

### Base Sepolia staging demo

Only the [pinned demo deployment](../integration/base-sepolia-demo-contract.json) uses the original 49 event layouts.
Set `NODE_ENV=production`, `COTSEL_ENVIRONMENT=staging`, `CHAIN_ID=84532`, and `VERIFY_START_BLOCK_CODE=true`.
Set `NOTIFICATIONS_ENABLED=true` and provide `NOTIFICATIONS_WEBHOOK_URL` through the secret store.
Only the approved demo exception permits `DEMO_INDEXER_ALERTS_DISABLED=true` with `NOTIFICATIONS_ENABLED=false`.
Use the manifest's `address`, `deploymentBlock`, `runtimeCodehash`, and `indexerAbiFingerprint`
for `CONTRACT_ADDRESS`, `START_BLOCK`, `EXPECTED_CONTRACT_CODEHASH`, and `EXPECTED_ABI_FINGERPRINT`, respectively.
The indexer verifies historical code before processing. Unexpected events halt processing and enter quarantine.

## Confirmed blocks

The pipeline stores a block only after `FINALITY_CONFIRMATION_BLOCKS` confirmations. It never stores the unconfirmed tip.
The runtime database identity can add replay evidence but cannot delete it, so the pipeline must not need to undo a stored block.
A larger value delays the projection by the same number of blocks.
A caught-up pipeline waits for the next confirmed block.
If the previous release left unconfirmed rows, readiness and coverage remain unavailable until rollback commits.
Before each write, the pipeline checks the RPC confirmation boundary and the terminal hash of every contiguous segment.
A bad incoming segment stops the write. A mismatch with a stored checkpoint also records a permanent database hold.
Both releases reject a held database, including after an RPC change.
A reorganization deeper than this value stops the pipeline at that checkpoint. See [Recover from a deep reorganization](../docs/runbooks/indexer-poison-log-recovery.md#recover-from-a-deep-reorganization).

## Probes

The pipeline serves `GET /health` (liveness) and `GET /ready` (readiness) on
`READINESS_PORT` (default `8090`). Readiness fails on a dead or wrong-chain
RPC, an unresolved quarantined log, a checkpoint whose block hash no longer
matches the chain, or a checkpoint more than
`READINESS_MAX_CHECKPOINT_LAG_BLOCKS` (default `150`) behind
`head - FINALITY_CONFIRMATION_BLOCKS`. A checkpoint above this boundary fails startup and readiness.
After a rewind, `/ready` and `/coverage` return HTTP 503 until replay writes a verified checkpoint in range.
Startup also fails when the RPC cannot
serve the `finalized` block tag or the stored checkpoint is not on the
configured chain. See [service-readiness](../docs/runbooks/service-readiness.md).

## Order escrow V2 observations

The default escrow protocol remains `legacy_v1`. To index a reviewed V2 deployment, set
`ESCROW_PROTOCOL_VERSION=order_v2` and supply its exact chain, address, start block, runtime
bytecode hash, and V2 ABI fingerprint. Apply the checksum-verified database migrations before
starting the processor. Use a fresh database for a V2 deployment. Startup binds the database to
the observed escrow identity and refuses to reuse its checkpoint for a different chain, address,
start block, or protocol.

V2 records its escrow events in `OrderEscrowV2Event` with the order key, exact amount
strings, block and transaction references, and event position. A consumer can read these records
through GraphQL. The coverage response includes `protocolVersion: order_v2`. It certifies the
indexer's checkpoint. Financial reconciliation requires a separate chain and token check.
