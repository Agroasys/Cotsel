# ADR 0646: Durable create-trade commands

## Status

Proposed implementation for [Cotsel #646](https://github.com/Agroasys/Cotsel/issues/646).
Gateway, Platform, Security, and Operations review remains required before deployment.
This decision supplies transaction-safety evidence; it does not authorize activation or close E-2.

## Context and decision

A create-trade request currently records acceptance before dispatching work through a process-local promise queue.
The accepted payload cannot be recovered after process termination.

Store the normalized, signed authorization payload in a restricted PostgreSQL command table.
Commit command insertion, settlement acceptance, and its callback record in one transaction.
Use one immutable command per handoff and bind retries to its exact payload and issuing service.
Keep existing HTTP success fields. A bounded wait can return an unavailable response while durable ownership remains.

Workers claim pre-signing work using expiring leases and increasing generations.
Check managed relayer readiness before taking the signing fence.
Commit the signing fence before calling the executor.
A replacement worker can reclaim expired pre-signing work only.
The live owner may release the fence only if a local check stopped execution before it invoked the executor.
The database rejects release if the lease expired or nonce or transaction evidence exists.
Retain the fence event and append a `signer_not_invoked` reason to the attempt history.
Once the executor has been invoked, recover existing nonce and transaction evidence without attempting another signature.
Renew the signing lease through short fenced database updates while external calls are pending.
Hold no database transaction, connection, or advisory lock across signer or RPC calls.
On lease expiry, mark the command observation-only; reject the former owner's completion and renewal.
The existing permanent nonce reservation remains authoritative across other supported operations.
An ambiguous outcome remains visible and owned, including when no transaction hash is available.

Keep the existing PostgreSQL nonce reservation and transaction-outcome authorities.
Keep callback leases, stable callback event identity, and service authentication.
Give each callback attempt a unique lease token, even when a worker identifier is reused.
Reject completion and failure updates at or after lease expiry.
Do not activate the dormant user-action capability or change contract economics.

## Execution entry points

The asynchronous create-trade route records acceptance before its bounded HTTP wait ends.
Its command, acceptance event, and callback must commit together in the new queue.
An unresolved financial response keeps its idempotency reservation pending; a later retry reads durable outcome evidence.

The user-action route checks its reviewed capability before recording acceptance.
Keep that capability disabled; retain the existing durable user-action engine for reviewed future activation.
The wallet USDC transfer route returns success after receipt confirmation and emits no asynchronous acceptance event.
Retain its nonce reservation, transaction identity, and unknown-outcome handling; this change adds no wallet-transfer queue.
Oracle trigger acceptance uses its existing durable dispatch record and the separate permanent signing-request claim.
Callback delivery and governance execution retain their existing durable stores and fenced ownership.

## Storage and access

Authorization signatures are execution credentials until their deadlines expire.
Store them only in the dedicated command table, within the existing encrypted RDS storage boundary.
Restrict access to the Gateway runtime and migration identities with service row-level policies.
Do not expose payloads through operations read models, attempt history, logs, or callbacks.
Retain immutable command identity, attempt history, and unresolved evidence.
Automatic payload deletion is excluded until Operations approves a retention policy that preserves recovery.

## Recovery and verification

Bound active queue capacity and pre-signing attempts.
Quarantine poison work in a durable dead-letter state.
Require an identified operator, reason, and authoritative pre-signing safety check for redrive.
Signing-started commands cannot use that redrive path.
The authenticated operations API exposes sanitized command observations and one audited redrive.
Redrive requires write authority, replay capability, recent step-up, and an idempotency key.
The gateway derives the actor and revalidates the command before its atomic scheduling update.
A successful redrive schedules work; it does not establish a financial outcome.
See the [outcome recovery runbook](../runbooks/gasless-transaction-outcome-recovery.md).

Test database atomicity, concurrent ownership, stale generations, restart scans, overload, and process termination.
Test termination before dequeue, before signing, during signing, after identity persistence, after broadcast, and during confirmation.
Test sender termination after callback receipt but before delivery acknowledgement.
Local PostgreSQL and process tests do not prove managed failover, public-chain behavior, or deployed permissions.
Those remain candidate-bound staging acceptance activities.

## Rollout and rollback

Keep gasless execution disabled until the new migration and compatible worker image pass review.
An older image cannot understand the new migration history or durable command lifecycle.
Use a reviewed compatibility image retaining both when reverting application behavior.
Stop intake, preserve signing quarantine, and reconcile all accepted commands before changing workers.
Do not delete command, nonce, or migration evidence to make a previous image start.

## Canonicality loss

An orphaned block invalidates the handoff's current reconciliation summary.
Project execution as `confirmation_pending` and reconciliation as `pending`.
Capture the previous execution and reconciliation statuses under the same handoff lock.
Retain prior discrepancy events and mark prior drift for review.
The event requires a money-movement freeze and new reconciliation; it never resolves an incident.
Do not copy historical amounts into a new canonical reconciliation claim.
Independent Treasury and Oracle reconciliation controls remain in place.
External callback receiver behavior requires candidate-bound compatibility evidence.

## Acceptance mapping

The following mapping separates local implementation proof from release acceptance.
The acceptance owners named in #646 must decide the deployed results.

| Requirement   | Local evidence                                                                                                                                                                    | Remaining release evidence                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| B-04, FAIL-03 | `durableCreateTrade.postgres.test.ts` kills processes at six execution boundaries. Restart preserves one command and existing outcome authority.                                  | Repeat against the intended images, signer, RPC and chain; observe every accepted command or owned exception.  |
| H-18          | `settlementCallbackCrash.postgres.test.ts` kills the sender after receiver acknowledgement. Lease tests reject expired owners and stale attempts, preserving event identity.      | Verify the real receiving service authenticates and deduplicates that identity after a sender crash.           |
| INFRA-04      | `durableCreateTradeBoundaries.postgres.test.ts` proves overload rollback, lease reassignment and immutable evidence. The main suite proves poison quarantine and audited redrive. | Exercise the managed HA database's node failover and production-like load with the reviewed configuration.     |
| FAIL-12       | Existing callback dispatcher, lease and envelope suites preserve signing, retry identity and monotonic projection controls.                                                       | Verify duplicate, delayed, forged and conflicting callbacks across the deployed sender and receiver.           |
| PRES-06       | Existing service authentication and replay controls remain required; redrive adds no unauthenticated operation.                                                                   | Supply deployed rotation, revocation, replica replay and dependency-failure evidence to `wp9-service-auth`.    |
| E-2           | Queue, signer and transaction-outcome changes provide source and regression evidence.                                                                                             | Bind all results to one release; obtain Gateway, Oracle and Finance approval in the candidate-specific review. |

This PR does not accept a contributor route or release gate.
Managed failover, deployed callback behavior and image-level rollback remain unverified until rehearsed.
