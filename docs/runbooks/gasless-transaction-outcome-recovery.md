# Gasless transaction outcome recovery

## Status and authority

This procedure controls WP-2 recovery when a Gateway gasless transaction has a
known signed hash but an unknown broadcast or confirmation result. It does not
authorize a replacement transaction, signer change, contract change, or manual
database state change.

Use this procedure for raw-private-key staging execution and managed KMS or MPC
execution. Production must use the separately approved managed-custody policy.

## Safety invariant

Gateway performs these steps in order:

1. Build and sign one transaction.
2. Derive its canonical hash, signer, nonce, chain, destination, fee fields,
   calldata hash, and intent hash.
3. Commit the identity and a `broadcast_pending` event to PostgreSQL.
4. Broadcast the same signed bytes once.
5. Record `broadcast_unknown` when the send result is ambiguous, or
   `confirmation_pending` when the provider accepts the canonical hash.
6. Preserve a different provider-returned hash as separate evidence. Do not
   replace the locally derived identity with it.
7. Resolve the original hash from a receipt after a timeout or restart.

The service never responds to a nonce error, timeout, connection loss, or
provider 5xx by signing and broadcasting another transaction. The idempotency
reservation remains held after a persisted financial identity exists.

## Managed signing without a returned hash

A permanent relayer claim precedes each KMS call.
A claim without terminal evidence means signing may have occurred.
A `signed` terminal event records the canonical transaction hash, without signed bytes.
An `unknown` event does not prove that signing failed.

1. Stop new signing requests for the affected signer.
2. Preserve the Gateway reservation and relayer claim.
3. Compare the request identifier, intent hash, chain, signer, nonce, and available transaction hash.
4. Reconcile receipts, pending transactions, KMS call evidence, and confirmed signer nonces.
5. Obtain the incident owner's accepted recovery decision before resumption.

Never delete a claim or retry signing under a new identifier.
This endpoint provides no replacement-transaction or replay authorization.
After database restoration, keep signing disabled until post-restore-point attempts are reconciled.
See [ADR 0645](../adr/adr-0645-durable-signing-requests.md) for rollback constraints.

## Outcome meanings

| Status                 | Meaning                                                                 | Operator action                         |
| ---------------------- | ----------------------------------------------------------------------- | --------------------------------------- |
| `broadcast_pending`    | Identity committed; the process may have stopped before or during send. | Wait for automatic recovery.            |
| `broadcast_unknown`    | The provider did not prove whether it accepted the hash.                | Reconcile the original hash.            |
| `confirmation_pending` | The provider recognizes the hash, but no terminal receipt is recorded.  | Wait for the configured confirmation.   |
| `confirmed`            | A successful receipt is durably recorded.                               | Verify indexer and reconciliation data. |
| `reverted`             | A failed receipt is durably recorded.                                   | Investigate; do not replay blindly.     |
| `replaced`             | A separately proven transaction consumed the signer nonce.              | Follow approved replacement evidence.   |
| `failed`               | Failure occurred before any broadcast could have happened.              | A new request may be considered.        |

## Automatic recovery

`GATEWAY_GASLESS_OUTCOME_RECONCILIATION_INTERVAL_MS` controls the polling
interval and must be at least 1000 ms. On startup and at each interval, Gateway:

1. Loads unresolved outcomes and terminal outcomes not yet projected to the
   settlement record.
2. Looks up the locally derived transaction hash.
3. Records and projects a successful or reverted receipt.
4. Records `confirmation_pending` when the transaction is visible without a
   receipt.
5. Queries both the latest confirmed signer nonce and the pending signer nonce
   when the hash is not visible.
6. Looks up a separately stored provider-returned hash when the provider
   reported an identity mismatch. The worker does not accept that hash as the
   intended transaction.
7. Converts the record to `broadcast_unknown` with explicit evidence that the
   transaction is absent, the pending nonce advanced, or the confirmed nonce
   advanced.
8. Leaves unresolved records visible and emits a structured warning with the
   stored transaction nonce and both observed signer nonces.

Nonce advancement does not prove that the intended transaction succeeded. The
worker therefore does not mark an absent hash as confirmed, reverted, or
replaced. An operator must compare the exact hash, indexer event, contract
state, and any separately proven replacement before accepting a terminal
outcome.

The recovery worker has no broadcast method and cannot create a replacement.

## Managed-signer nonce reservation recovery

The managed-signer request ID is deterministic for the canonical application request,
resource, operation, chain, signer, and transaction nonce. This lets a replica reclaim an
expired `reserved` row only when its complete intent hash is unchanged. A changed fee,
destination, value, calldata, gas limit, or other transaction field changes the intent hash and
must remain a conflict. Deterministic request identity must never weaken exact-intent matching.

A reservation in `signing` is a quarantine, not an abandoned lease. An HTTP timeout or process
failure after `beginSigning` cannot prove that KMS did not produce a signature. Do not reset,
delete, expire, or reassign that row, and do not submit a different transaction at its nonce.

For a `signing` reservation that does not progress:

1. Disable gasless execution through a newly reviewed immutable plan and preserve the database
   row and append-only events.
2. Record the release commit, image digest, task ARN, request ID, intent hash, chain, signer,
   nonce, application request, resource, operation, and failure timestamp in the incident.
3. Correlate Gateway and relayer logs, KMS CloudTrail `Sign` evidence, both configured RPC
   providers, the indexer, and the explorer. Search by exact transaction hash when a relayer log
   recorded one, and by signer plus nonce when it did not.
4. If the intended transaction or another nonce-consuming transaction is proven, reconcile that
   exact hash and outcome. Do not infer success from nonce advancement alone.
5. If no transaction can be proven, keep the old signer quarantined. Recovery requires an
   independently reviewed signer-key rotation and the contract's existing quorum/timelock relayer
   rotation. Do not reuse the ambiguous nonce or restore the old signer to service.
6. Re-enable gasless execution only after the new signer address, role isolation, funding,
   contract authorization, CloudTrail evidence, and failure/recovery rehearsal are accepted.

This procedure requires the same explicit approvals as any KMS, Terraform, funding, or governance
change. It does not authorize those operations by itself. Manual database edits are prohibited.

## Operator verification

1. Identify the request by application request ID or transaction hash. Do not
   copy signed transaction bytes, credentials, or authenticated RPC URLs into
   tickets.
2. Confirm one row exists in `gasless_transaction_outcomes` and that its chain,
   signer, nonce, destination, resource, and operation match the request.
3. Confirm `gasless_transaction_outcome_events` contains an append-only state
   history.
4. Confirm the idempotency key remains reserved while the outcome is unresolved.
5. Query both managed RPC providers for the exact hash and require chain 84532
   in Base Sepolia staging.
6. Compare the receipt with the indexer event and settlement handoff.
7. Escalate an outcome that remains unknown beyond the agreed incident window.

Never change an outcome row manually to make a test pass.

## Fault rehearsal

For a controlled staging fixture:

1. Capture the source commit, image digest, task definition, task ARN, request
   ID, transaction hash, and start time.
2. Stop the task only after the durable `broadcast_pending` record exists and
   before the HTTP request completes.
3. Start the same reviewed task definition.
4. Prove recovery resolves the original hash.
5. Prove the signer and RPC broadcast logs contain one signing request and at
   most one broadcast attempt for that identity.
6. Repeat the original idempotency key and prove no new transaction is created.
7. Verify the final handoff, indexer event, callback, and reconciliation refer
   to the same hash.

Local unit and PostgreSQL tests are prerequisites, not substitutes for this
staging rehearsal.

## Rollback

An application rollback may use the preceding immutable image only if that
image understands the active outcome schema and does not restore automatic
nonce retries. Do not roll back or delete the outcome tables or their event
history. If no compatible image exists, pause gasless broadcasts and keep the
recovery worker running until the original hashes are resolved.

## Retained lifecycle identity repair

The existing Gateway observer repairs up to 25 known lifecycle signed identities before each reconciliation cycle.
The same timer and cycle fence own repair and observation. No signer or broadcast port is present.
A missing lifecycle migration or unavailable repair leaves lifecycle requests unresolved. Existing retained outcome observation continues.
A signing marker without a canonical signed hash stays quarantined. Process death does not permit another signature.
See [the lifecycle execution foundation](../architecture/dormant-user-action-engine.md) for configuration and proof limits.

## Durable create-trade command recovery

Audience: Gateway and Operations incident owners. Use this procedure for a durable create-trade
command that has stopped or entered dead-letter. Keep the incident open until the command has an
owned outcome. The command ID and original request ID are returned when a request requires
observation. The operations endpoints use the dashboard gateway API base URL.

Prerequisites:

- Authenticate with an operator-read session to inspect a command.
- For redrive, use an allowlisted operator-write session with `operations:replay` and recent
  step-up authentication. Supply a unique `Idempotency-Key`.
- Record the incident reference and the evidence that the pre-signing failure was corrected.
- Check the relayer readiness alerts and the authoritative transaction and nonce evidence.

1. Read `GET /operations/create-trade-commands/{commandId}`. If you do not have the ID, find it with
   `GET /operations/create-trade-commands?unresolved=true`.
2. Record the returned state, generation, failure code, request ID, and transaction hash if present.
3. If state is `signing`, `unknown`, `observed`, or `completed`, do not redrive the command.
4. For a signing-started command, follow the outcome and nonce recovery procedures above.
5. If state is `dead_letter`, confirm the reported cause has been corrected.
6. Confirm there is no unresolved signing attempt, nonce reservation, or transaction outcome evidence.
7. Set the JSON fields `generation`, `reason`, and `evidenceReference` only.
8. Use a short reason code and an incident evidence reference. Do not include credentials.
9. Submit `POST /operations/create-trade-commands/{commandId}/redrive` with the reviewed body and exact generation.
10. Retain the same idempotency key and body if the response is lost.
11. Inspect the command again and follow its state through completion or owned exception.

The gateway records the authenticated actor, reason, and evidence reference. It checks the exact
generation, prior execution evidence, authorization, handoff, and simulation. Simulation holds no database lock.
The atomic scheduling transaction rechecks the generation and prior execution evidence.
It permits only one redrive. A `202` response records scheduling; it does not prove signing,
broadcast, confirmation, or settlement. A conflict or unavailable response requires investigation.
Do not edit command, attempt, nonce, or outcome records to bypass these checks.

The Gateway can release a live signing fence when a local guard stops the command before it calls the executor.
The append-only attempt history records `signer_not_invoked` and retains the original fence event.
Signing-request transport failures and existing `unknown` commands still require observation.
