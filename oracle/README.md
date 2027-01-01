# Oracle Signing Service

Secure oracle service that automates blockchain transactions in the Agroasys ecosystem.

## Files

```
.
├── docker-compose.yml
├── Dockerfile
├── jest.config.js
├── package.json
├── README.md
├── src
│   ├── api
│   │   ├── controller.ts
│   │   └── routes.ts
│   ├── blockchain
│   │   ├── indexer-client.ts
│   │   └── sdk-client.ts
│   ├── config.ts
│   ├── core
│   │   ├── state-validator.ts
│   │   └── trigger-manager.ts
│   ├── database
│   │   ├── connection.ts
│   │   ├── migrations.json
│   │   ├── queries.ts
│   │   └── schema.sql
│   ├── middleware
│   │   └── middleware.ts
│   ├── bootstrap.ts
│   ├── order-v2
│   ├── server.ts
│   ├── types
│   │   ├── api.ts
│   │   ├── config.ts
│   │   ├── index.ts
│   │   └── trigger.ts
│   ├── utils
│   │   ├── crypto.ts
│   │   ├── errors.ts
│   │   └── logger.ts
│   └── worker
│       └── confirmation-worker.ts
├── tests
│   └── oracle.test.ts
└── tsconfig.json
```

## Purpose

The oracle automatically executes trade state transitions (release Stage 1,
record inspection availability, and finalize the protected 40%) while ensuring:

- Idempotency - No double execution
- Resilience - Automatic retries with exponential backoff
- Verification - Execution safety checks use on-chain state; indexer is for confirmation/observability

## Order escrow V2

`POST /order-v2/actions` takes one signed-order binding and one action, for example the origin release or
a correction hold. `server.ts` always starts the service with the held gate, so every V2 action answers
`409 ORDER_EXECUTION_HELD`. No setting changes that.

The V2 path uses the same table, signer and nonce as V1. One unresolved transaction of either protocol
blocks new sends of both. The only exception is a V2 payment that no node knows. The next V2 instruction
takes its nonce, so at most one of the two can run. A request that was not sent returns `unsent` with the
contract's own error name, and the caller may ask again. After a signature, the service never sends again
until two RPC endpoints prove the outcome. A finalized revert returns `reverted`, and only then may a new
request id try again. `reverted` without a transaction hash means that the signing stopped before anything
was sent.

`POST /order-v2/actions/status` answers the same question for one instruction and never sends anything.
`unsent` in that answer is no proof, because an earlier request can still be at work.
`POST /order-v2/actions/cancel` waits for that work. It then answers `rejected` when the request can never
run, also when the request has not arrived yet, or it returns what was sent.

`tests/order-*.chain.test.ts` run this against PostgreSQL and a local `anvil` with the real
contracts. Compile the contracts first, then set `RUN_ORACLE_ORDER_CHAIN=true` and
`ORACLE_DISPATCH_POSTGRES_ADMIN_URL`. It is skipped without that flag.

## Main Flow

1. Web2 Backend
   `POST /release-stage1`

2. Oracle API
   - Accepts caller-provided `tradeId` + `requestId`
   - Derives `action_key` from (`triggerType`, `tradeId`) and checks idempotency in DB

3. Trigger Manager
   - Validates trade state on-chain
   - Creates trigger in database

4. Retry Loop
   - Executes blockchain action via SDK
   - Applies exponential backoff on failure

5. Transaction Submitted
   - Status: `SUBMITTED`
   - Stores `tx_hash` and `block_number`

6. Confirmation Worker (polls every 10 seconds)
   - Verifies event in indexer
   - Status: `CONFIRMED`

## Trigger Statuses

- `PENDING` - Waiting to execute
- `EXECUTING` - Execution in progress
- `SUBMITTED` - Transaction sent to network
- `CONFIRMED` - Confirmed by indexer
- `EXHAUSTED_NEEDS_REDRIVE` - Max retries reached, requires redrive
- `TERMINAL_FAILURE` - Permanent failure (validation error)

## Idempotency Model

The action key represents the business identity of the operation.
The request ID is unique per execution attempt.

This design allows the system to distinguish a single business action from multiple retry attempts and prevents duplicate execution.

## Authentication

All routes except `GET /health` and `GET /ready` require an API key and an HMAC signature.

## Endpoints

All Oracle routes are mounted under `/api/oracle`, so the full URL for each entry below looks like `POST /api/oracle/release-stage1` when the service is exposed via Docker compose or `/api/oracle/health` when probing the health endpoint.

- POST /release-stage1
- POST /confirm-inspection-available/standard
- POST /confirm-inspection-available/packaged-local
- POST /finalize-after-inspection-acceptance
- POST /finalize-trade
- POST /confirm-arrival (legacy compatibility; applies the standard 72-hour policy)
- POST /redrive
- GET /triggers
- POST /approve
- POST /reject
- GET /health
- GET /ready

The authenticated routes listed above share a limit of 20 requests per client IP every 10 seconds within each Oracle process. The router counts attempts before authentication, including invalid requests. Switching routes does not reset the limit. On HTTP 429, wait at least the number of seconds in `Retry-After` before retrying.

This limit also applies when the router runs on its own. The service retains its shared Redis limits. The version and V2 action routes have separate in-process limits.

## Request Contract

For the release, inspection-availability, acceptance, and deadline-finalization routes:

- JSON body must include `tradeId` and `requestId`
- Headers must include:
  - `Authorization: Bearer <API_KEY>`
  - `X-Timestamp`
  - `X-Signature` (HMAC-SHA256 of `timestamp + rawBody`)

## Health and Readiness

- `GET /health` reports process liveness.
- `GET /ready` reports process readiness to serve requests.

## Observability

Structured logs include baseline keys:

- `service`
- `env`

Correlation keys are emitted when available:

- `tradeId`
- `actionKey`
- `requestId`
- `txHash`

## Environment

Copy `oracle/.env.example` to `.env` and fill in the values for each section below before starting the service:

| Variable                                                                                                 | Purpose                                                                                                              |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                                                   | HTTP listener                                                                                                        |
| `API_KEY`, `HMAC_SECRET`                                                                                 | HMAC authentication secrets                                                                                          |
| `RPC_URL`, `CHAIN_ID`, `ESCROW_ADDRESS`, `USDC_ADDRESS`, `ORACLE_PRIVATE_KEY`                            | Chain connection + oracle signing                                                                                    |
| `ORACLE_SIGNER_CUSTODY_MODE`                                                                             | `raw_private_key` (default), `kms` for direct AWS KMS signing, or `mpc` for an HTTPS signer service                  |
| `ORACLE_KMS_KEY_ID`, `ORACLE_KMS_EXPECTED_ADDRESS`                                                       | AWS KMS key and independently approved address — required in `kms` mode; AWS credentials come from the task IAM role |
| `ORACLE_MANAGED_SIGNER_URL`, `ORACLE_MANAGED_SIGNER_API_KEY`, `ORACLE_MANAGED_SIGNER_REQUEST_TIMEOUT_MS` | Managed signer endpoint, bearer token, and request timeout — required only when custody mode is `mpc`                |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`                                                | Postgres configuration                                                                                               |
| `INDEXER_GRAPHQL_URL`                                                                                    | Read-only backend indexer endpoint                                                                                   |
| `ORACLE_GATEWAY_BASE_URL`, `ORACLE_GATEWAY_API_KEY`, `ORACLE_GATEWAY_API_SECRET`                         | Gateway that permits version 2 order payments. Set all three or none. Without them no version 2 payment is sent      |
| `RETRY_ATTEMPTS`, `RETRY_DELAY`                                                                          | Retry configuration for failed blockchain calls                                                                      |
| `NOTIFICATIONS_*`                                                                                        | Optional notification webhooks & cooldowns listed in `.env.example`                                                  |

## License

Licensed under Apache-2.0.
See the repository root `LICENSE` file.
