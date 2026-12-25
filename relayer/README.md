# Gasless relayer

## Purpose

The relayer is the only Cotsel workload that can sign with the gasless-relayer KMS key.
It signs approved transaction intents. It does not use an RPC endpoint or broadcast transactions.

The gateway performs these actions:

- Validate the user or operator authorization.
- Simulate the transaction.
- Select the nonce and fee values.
- Send an HMAC-authenticated signing request.
- Verify the returned signed transaction.
- Persist the prepared transaction before broadcast.
- Broadcast and monitor the transaction.

## Security boundary

The relayer accepts only approved contract methods and the canonical staging addresses.
It rejects wrong signers, chains, recipients, selectors, values, fees, gas limits, and intent hashes.

The relayer consumes each HMAC nonce once. It also consumes each signing `requestId` once.
Gateway derives that request ID deterministically from the canonical application request,
resource, operation, chain, signer, and transaction nonce. Redis protects short-lived HMAC nonces. The dedicated `cotsel_relayer` PostgreSQL database
permanently records signing claims and reserves each chain/signer/EOA nonce before KMS.
Gateway retains its separate nonce-reservation authority; the relayer never accesses Gateway tables.
See [ADR 0645](../docs/adr/adr-0645-durable-signing-requests.md) for the proposed boundary and acceptance requirements.

An expired `reserved` row may be recovered only for the exact same intent. Once signing may
have started, the reservation is deliberately quarantined because a timeout does not prove that
KMS failed to sign. Follow the gasless outcome recovery runbook; never delete or release the row.

Never configure these values in the relayer:

- `RELAYER_PRIVATE_KEY`
- `GATEWAY_GASLESS_EXECUTOR_PRIVATE_KEY`
- `GATEWAY_EXECUTOR_PRIVATE_KEY`

Never grant the relayer task role access to the Oracle KMS key.
Never grant the gateway, administrator, treasury, or deployer roles access to either signer key.

## Required configuration

Apply the dedicated migration before startup. Runtime validates the bundled migration history.
Set `DB_NAME=cotsel_relayer`, `DB_HOST`, `DB_PORT`, `DB_USER`, and `DB_PASSWORD`.
For an isolated cohort, use its reviewed database name ending in `_relayer`.
Runtime verifies the relayer migration history and service entitlement for that database.
Use only the relayer runtime role. Production requires `DB_SSL_MODE=verify-full`.

Set `RELAYER_TLS_CERT_PEM` and `RELAYER_TLS_KEY_PEM` from the protected `relayer-server-tls` secret.
The certificate must cover the private relayer hostname and remain within its validity period.
Supply the approved root through the `relayer-server-ca` secret to Gateway.

Set these non-secret variables:

- `RELAYER_CHAIN_ID`
- `RELAYER_ESCROW_ADDRESS`
- `RELAYER_USDC_ADDRESS`
- `RELAYER_KMS_KEY_ID`
- `RELAYER_KMS_EXPECTED_ADDRESS`
- `RELAYER_REDIS_URL` using `rediss://` in production
- `RELAYER_SIGNER_CUSTODY_MODE=kms`
- `RELAYER_ORDER_ESCROW_V2_ADDRESS` (optional). It must differ from the other contracts. Order escrow
  version 2 stays closed in code, also when this variable is set.

Set `RELAYER_API_KEYS_JSON` from the protected `gateway-managed-signer` secret.
The secret must contain `id`, `secret`, and `active` fields. Every HMAC `secret` must be at
least 32 bytes and generated through the controlled bootstrap or rotation procedure.

## HTTPS interface

- `GET /api/relayer/health` is an unauthenticated liveness endpoint.
- `GET /api/relayer/ready` requires KMS, the signing ledger, and configured Redis to be available.
- Local HTTP port 3301 exposes liveness only. It binds to loopback.
- `GET /api/signers/gasless-relayer/address` requires HMAC authentication.
- `POST /api/signers/gasless-relayer/check-transaction` requires HMAC authentication. It applies the same
  policy as the signing endpoint. It claims no request and signs nothing. A caller checks first, because a
  refusal after it reserved a nonce blocks every later transaction of the key.
- `POST /api/signers/gasless-relayer/sign-transaction` requires HMAC authentication.

The signing endpoint returns a signed transaction. It never broadcasts it.

## Activation gates

Do not enable gasless execution until all gates pass:

1. Derive the KMS address through `GetPublicKey`.
2. Independently verify the address.
3. Populate the protected service-auth secret.
4. Review a fresh Terraform plan.
5. Confirm only the relayer task role has relayer-key signing permission.
6. Confirm Oracle and relayer cross-signing attempts are denied.
7. Confirm gateway, administrator, treasury, and deployer signing attempts are denied.
8. Capture CloudTrail evidence for permitted and denied calls.
9. Complete the Base Sepolia failure and recovery rehearsal.

Keep `GATEWAY_GASLESS_EXECUTION_ENABLED=false` until these gates are accepted.
Before first ledger activation, reconcile any historical signing with the same key.
An empty ledger does not prove the key was unused. Unresolved attempts block activation.

## Local setup

The optional Compose `signer` profile adds the isolated database bootstrap, migration, and relayer.
Ordinary `runtime` startup does not start the signer. No relayer port is published to the host.
The profile requires the `runtime` dependencies and explicit KMS, service-authentication, and TLS configuration.
It supplies no AWS credentials or signer activation approval.
Use a separate, protected signer environment file with Compose.
Keep signer credentials and certificate PEM values out of the ordinary `.env.runtime` profile.
The `scripts/cotsel.sh` wrapper continues to manage only the `runtime` profile.

## Recovery

A duplicate signing request returns 409. A timeout does not authorize another signing request.
Treat a claim without terminal evidence as unknown. Preserve the request and nonce.
Follow [gasless outcome recovery](../docs/runbooks/gasless-transaction-outcome-recovery.md).
Keep signing disabled after database restore until the restored ledger and external outcomes are reconciled.
Never run the old TTL-based signer as a rollback for the same key.
