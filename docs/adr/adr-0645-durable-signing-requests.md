# ADR 0645: Durable signing claims and private TLS

## Status and scope

Proposed for independent Gateway and Security review under [#645](https://github.com/Agroasys/Cotsel/issues/645).
This decision covers the gasless relayer, its Gateway client, and Oracle direct-KMS audit enforcement.
Source validation does not authorize activation, custody changes, funding, or a public-chain transaction.

## Problem

The previous Redis signing marker expired after 900 seconds.
An authorization could remain valid after that marker disappeared.
A later authenticated request could then reuse the request identifier with changed transaction fields.
Redis authentication nonce expiry and permanent signing history serve different purposes.

## Decision

The relayer owns `cotsel_relayer`, an eighth logical database on the existing PostgreSQL instance.
It receives its own runtime credentials and no credentials for another service database.
Its startup decryption grant requires Secrets Manager and the two specific database/TLS secret identifiers.
These conditions follow the [Secrets Manager encryption context](https://docs.aws.amazon.com/secretsmanager/latest/userguide/security-encryption.html).
A separate migration task applies its immutable manifest before runtime starts.
Runtime checks the applied migration history and requires forced row security and append-only privileges.
The restricted bootstrap administrator owns the database; the migrator owns the signing tables.
Bootstrap does not require the administrator to assume the migrator role.

Before calling KMS, the relayer commits an immutable signing-started record.
Each write transaction enforces `synchronous_commit=on`, independently of the session default.
Writes have a three-second lock timeout and a five-second statement timeout.
The relayer revalidates authorization after the claim commits, immediately before signing.
The record binds the request identifier, authenticated caller, intent hash, canonical request hash,
operation, chain, signer address, EOA transaction nonce, transaction type, signing-key fingerprint, and authorization expiry.
EOA means externally owned account.
The request hash uses recursively sorted object keys and the validated request's JSON scalar values.
It supplements the existing canonical transaction-intent hash; it does not replace that protocol.

Permanent uniqueness applies to both the request identifier and `(chain, signer, transaction nonce)`.
A duplicate receives HTTP 409, including a duplicate with changed intent or a new identifier for the same nonce.
Authorization expiry does not release either identity.
The supported operation set does not include replacement transactions.
A replacement policy requires separate review and implementation.

### Order escrow version 2

The relayer also signs five calls of order escrow version 2: enrollment approval, funding, release after
acceptance, release after silence, and dispute protection. Each request carries the order instruction.
The relayer reads the instruction with the shared strict parsers and encodes the call again. It signs only
when the call is equal, the deployment is the configured one, and the required company signature is valid.
A release after silence has no company signature. The contract decides whether it is allowed.

`HELD_ORDER_EXECUTION` also closes these calls inside the relayer. No setting opens it.
`RELAYER_ORDER_ESCROW_V2_ADDRESS` is optional. Without it, the relayer refuses every version 2 call.
A request states a signing time of at most 900 seconds. The ledger records that time as its expiry.

One nonce still gets one signature, so version 2 does not replace transactions:

- Gateway reserves version 2 nonces in `gasless_nonce_reservations`. Version 1 and version 2 cannot take
  a nonce from each other.
- A dispute can meet a nonce that an earlier transaction still owns. Oracle then places a correction hold
  with its own key. The hold stops the payment on chain without the relayer.
- A signed payment that must not run is sent only after a hold is final, or after the order is closed. The
  contract refuses it, so it uses up its nonce and pays nobody.
- An unclear signer answer keeps its nonce. Gateway shows that the nonce needs recovery and signs nothing
  more for it. Later relayer transactions wait. Follow the gasless outcome recovery runbook.

A transaction with a fee that became too low also has no replacement. Recovery of a quarantined nonce and
replacement of such a transaction need the separate policy that this decision already requires.

After signing and local transaction verification, the relayer appends the transaction hash before returning signed bytes.
A failure after the claim attempts to append `unknown`.
The KMS client disables SDK retries; a dispatched timeout must not trigger another signing call.
Each request has at most one terminal event: `signed` or `unknown`.
A claim without a terminal event also means the outcome is unknown.
No ledger row contains private keys, signatures, authorization bodies, or signed transaction bytes.

A database failure before the claim prevents signing.
An ambiguous claim commit, KMS timeout, process crash, or failed terminal write never releases the claim.
Recovery observes the original signer and nonce; it cannot ask this endpoint to sign again.
Redis remains required in production for short-lived HMAC authentication nonce protection.

Gateway calls the private relayer over HTTPS with hostname and certificate verification.
The relayer terminates TLS on port 3300.
The private certificate must cover `relayer.cotsel-staging.internal`.
`GATEWAY_GASLESS_MANAGED_SIGNER_CA_PEM` supplies the approved private trust roots for this destination only.
There is no global certificate-verification bypass.
Signing, readiness, and configured private-CA version queries use this trust configuration.
A separate HTTP liveness listener binds only to loopback port 3301 and exposes no signing or readiness route.

## Compatibility and recovery

Oracle direct-KMS custody retains its existing durable trigger-dispatch claim and signer-wide unresolved-outcome exclusion.
Those controls commit before signing and prevent automatic resubmission after an uncertain dispatch.
The KMS client makes one attempt and uses `MessageType.DIGEST` with DER signature verification.
Oracle compares the signed transaction with its populated canonical intent using the shared SDK validator.
It commits accepted or rejected validation evidence to its append-only audit table before returning valid signed bytes.
Missing audit configuration or failed audit persistence prevents broadcast.
Reconnect operations retain the audit boundary.
Readiness signs a separate message digest; it never creates or broadcasts a transaction.

Oracle KMS and external MPC signing require `ORACLE_SIGNING_POLICY_JSON`.
The policy has exactly `expectedSignerAddress`, `transactionTypes`, `maxGasLimit`,
`maxFeePerGasWei`, and `maxNativeCostWei`. Limits use positive decimal base-unit strings.
Transaction types must explicitly permit legacy type 0, EIP-1559 type 2, or both.
There are no default policy limits. The KMS address must match the independently configured KMS identity.
The external endpoint must match the policy's pinned address; its address response cannot select its own authority.

After the durable dispatch claim, Oracle carries the original command through an asynchronous signing context.
The signing authority checks the exact chain, contract, operation, trade and inspection window before consumption.
It rejects unsupported envelopes, nonzero value, and gas, fee or maximum native-cost excess.
The request identifier derives from the immutable command identity. It does not change on a retry.
Migration `007_signing_request_policy.sql` retains request, intent, policy digest and EOA nonce on the original trigger.
The consumption transaction rechecks funded binding, operation, trade and reserved signer scope.
Both signer transports require this transaction to commit before requesting a financial signature.
Permanent uniqueness also prevents a new command from consuming a previously used signer nonce.
Existing dispatch and signing fields cannot be cleared or reassigned by runtime updates.
Historical dispatches receive a retained legacy marker and cannot acquire a new signing request.

Both Oracle modes require durable validation evidence before returning signed bytes.
Consumption and audit transactions explicitly enforce synchronous commit and bounded lock/statement waits.
Any ambiguous commit fails closed. A consumed request remains retained after transport failure or audit failure.
No database transaction remains open during KMS or HTTP calls.
External HTTP requests require authenticated HTTPS and reject redirects.
Readiness retains a distinct zero-gas, domain-separated challenge that cannot execute on-chain.
That challenge cannot consume a financial command.

External MPC custody retains its external endpoint-consumption and deployed-compatibility obligations.
Local consumption prevents blind client retries; it cannot establish an external service's operational guarantees.
Keep an unsupported external mode disabled until its protocol and custody evidence receive acceptance.
This change does not implement an external signer server or authorize its activation.

Deploy the database, runtime grants, migration, certificate secrets, and trust root before the new relayer image.
A fresh ledger does not reconstruct signing attempts made by the TTL-based predecessor.
Before same-key activation, reconcile historical KMS calls, Gateway reservations, and chain nonces.
Alternatively, prove no earlier transaction signing or use a separately approved key rotation.
Unresolved historical signing attempts block activation.
Deploy the matching Gateway HTTPS configuration before enabling gasless work.
Keep the relayer desired count zero and gasless execution disabled until independent acceptance.
The added database is not permission to grant new roles access to existing service databases.
The bootstrap refuses inherited foreign `PUBLIC CONNECT` access; an owner must review existing ACL correction separately.

Do not roll back to the TTL-based signer against the same key.
The ECS circuit breaker stops a failed rollout without automatically restoring its predecessor.
Use a reviewed compatibility artifact that retains the ledger and TLS boundary.
Never delete a claim or migration record to make a prior image work.

Restoring PostgreSQL can remove claims created after the restore point.
Before any restored signer starts, keep signing disabled and reconcile KMS, Gateway, chain, nonce, and incident records.
An unresolved signing attempt blocks resumption.
This design does not claim exactly-once behavior across database restoration or privileged database tampering.
Database owners and cloud custody remain separate privileged boundaries.

## Validation and acceptance

Local tests cover concurrent claims, request and nonce conflicts, restart retention, old rows,
ambiguous commits, signing failure, terminal persistence failure, immutable history, RLS, migration reruns,
trusted TLS, wrong hostnames, untrusted certificates, redirects, and readiness failure.

Acceptance still requires the exact deployed images, database entitlement proof, certificate verification,
KMS allow/deny evidence, network isolation, failure recovery, and independent transaction review.
The contributor gates named in #645 remain owned by their designated authorities.
