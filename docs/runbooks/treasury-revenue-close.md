# Treasury Revenue Close Runbook

## Purpose

Operate treasury fee close as a controlled revenue-evidence workflow.

This runbook is the operator procedure for the off-chain control layer between:

- on-chain fee accrual and treasury claim events
- external execution handoff evidence
- controlled revenue realization

Architecture boundary, truth ownership, and canonical state semantics are defined once in:

- `docs/adr/adr-0412-treasury-revenue-controls-boundary.md`

## Preconditions

- Treasury service healthy:

```bash
curl -fsS "http://127.0.0.1:${TREASURY_PORT:-3200}/api/treasury/v1/health"
curl -fsS "http://127.0.0.1:${TREASURY_PORT:-3200}/api/treasury/v1/ready"
```

- Gateway treasury read/write surfaces reachable for operators.
- Reconciliation latest run is fresh and drift-free for the trade set being closed.
- Treasury payout receiver is already governed and valid.
- Separation of duties is enforced:
  - preparer must not be approver
  - approver must not be executor
  - approver or executor must not be closer

## Procedure

### 1. Open or confirm the accounting period

Create the period through gateway if it does not exist:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "periodKey":"2026-Q2",
    "startsAt":"2026-04-01T00:00:00.000Z",
    "endsAt":"2026-06-30T23:59:59.000Z",
    "audit":{"reason":"Open treasury close period","ticketRef":"FIN-200"}
  }'
```

Review existing periods:

```bash
curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods?status=OPEN&limit=50&offset=0" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

### 2. Review held or sweep-linked entry accounting state

List fee entries by accounting posture:

```bash
curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/entries/accounting?accountingState=HELD&limit=100&offset=0" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

Operator checks:

- trade id and component type are expected
- amount matches treasury-earned fee evidence
- entry is not already allocated to another active batch
- no unresolved exception state is present

Review the period rollforward before batching or close:

```bash
curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods/7/rollforward" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

### 3. Create and populate the sweep batch

Create draft batch:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "batchKey":"2026-q2-fees-001",
    "accountingPeriodId":7,
    "assetSymbol":"USDC",
    "expectedTotalRaw":"125000000",
    "audit":{"reason":"Prepare treasury fee sweep batch","ticketRef":"FIN-201"}
  }'
```

Allocate entries:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/entries" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "ledgerEntryId":501,
    "audit":{"reason":"Allocate fee entry into approved sweep batch","ticketRef":"FIN-201"}
  }'
```

### 4. Request approval and approve

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/request-approval" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"audit":{"reason":"Request independent approval for treasury sweep","ticketRef":"FIN-202"}}'
```

Independent approver:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/approve" \
  -H "Authorization: Bearer $APPROVER_SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"audit":{"reason":"Approve treasury sweep batch after review","ticketRef":"FIN-202"}}'
```

Do not approve if:

- allocated total differs from expected total
- payout receiver is not the governed active receiver
- reconciliation for included trades is stale, missing, or blocked

Review the batch trace before approval or close:

```bash
curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/trace" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

### 5. Match the on-chain treasury claim

After governed treasury claim execution is complete, match the approved batch to indexed
`TreasuryClaimed` evidence:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/match-execution" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "matchedSweepTxHash":"0xsweep-1",
    "audit":{"reason":"Match on-chain treasury claim to approved sweep batch","ticketRef":"FIN-203"}
  }'
```

This step does not trust operator-supplied amount or destination fields. Treasury matches the
transaction hash to indexed claim evidence and rejects the batch if the observed claim amount or
destination does not match the approved batch.

`SWEPT` means the claim transaction has been matched to indexed on-chain evidence, not merely
initiated.

### 6. Record external execution handoff evidence

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/external-handoff" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "partnerName":"licensed-partner",
    "partnerReference":"partner-ref-1",
    "handoffStatus":"ACKNOWLEDGED",
    "evidenceReference":"evidence://partner-ref-1",
    "audit":{"reason":"Record external execution handoff reference","ticketRef":"FIN-204"}
  }'
```

External execution handoff is evidence-only inside Cotsel. Off-ramp execution remains
counterparty-owned.

Compatibility note:

- request fields remain `partnerName` and `partnerReference` for stable client compatibility

### 7. Record realization only after evidence is complete

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/entries/501/realizations" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "accountingPeriodId":7,
    "sweepBatchId":11,
    "partnerHandoffId":33,
    "note":"Revenue realized after partner and bank confirmation",
    "audit":{"reason":"Record controlled revenue realization","ticketRef":"FIN-205"}
  }'
```

Realization preconditions:

- batch must already be `HANDED_OFF` or `CLOSED`
- external handoff must be completed
- bank confirmation evidence must be confirmed
- supplied accounting period, batch, and handoff references must match the entry linkage

### 8. Close the batch and the period

Review the close packet before period close:

```bash
curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods/7/close-packet" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

Human-reviewable markdown export is also available:

```bash
curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods/7/close-packet?format=markdown" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

Close batch only after all linked entries are `REALIZED`:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/sweep-batches/11/close" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"audit":{"reason":"Close treasury sweep batch after realization review","ticketRef":"FIN-206"}}'
```

Request close, then close the period:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods/7/request-close" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"audit":{"reason":"Request accounting period close","ticketRef":"FIN-207"}}'

curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods/7/close" \
  -H "Authorization: Bearer $CLOSER_SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"audit":{"reason":"Close accounting period after reconciliation review","ticketRef":"FIN-208"}}'
```

One settlement version can close while the other cannot yet. The path names the version, `V1` or `V2`. The period stays
in `PENDING_CLOSE`, and the close of the whole period still needs every version to be ready:

```bash
curl -fsS -X POST "http://127.0.0.1:${GATEWAY_PORT:-3001}/api/dashboard-gateway/v1/treasury/accounting-periods/7/scopes/V1/close" \
  -H "Authorization: Bearer $CLOSER_SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"signerWallet":"0x...","audit":{"reason":"Close version 1 while a version 2 fee is open","ticketRef":"FIN-209"}}'
```

Add `?scope=V1` or `?scope=V2` to the close packet to read one version.

Period close is blocked when:

- sweep batches in the period remain open
- reconciliation is not clear for the trades covered by closed batches

Gateway capability note:

- `treasury:prepare` is required to create periods/batches, allocate entries, and request close
- `treasury:approve` is required to approve a sweep batch
- `treasury:execute_match` is required to match on-chain claim evidence and record external handoff
- `treasury:close` is required to close batches, record realization, and close the accounting period

## Resolving an order escrow V2 exception

`GET /treasury/order-v2/exceptions` lists every fee and withdrawal that needs a person, with its history. One person
proposes a resolution (`treasury:prepare`). Another person with a registered `treasury_approve` signer decides it.
Treasury reads the final chain at both steps. The original records never change.

| Situation                                                            | Resolution        |
| -------------------------------------------------------------------- | ----------------- |
| The fee returned after a chain reorganization, or can be read again  | `RESTORE`         |
| The signed agreement gives no division of the fee                    | `ADJUST`          |
| An unused entry is wrong                                             | `REVERSE`         |
| The same signed withdrawal of an executed batch is in another block  | `REBIND_SWEEP`    |
| The cause is not known yet                                           | `KEEP_QUARANTINE` |
| The withdrawal is unauthorized, unknown, or belongs to another batch | `ESCALATE`        |

For a withdrawal without an executed batch, first match it to its approved batch. That works for a normal and for an
emergency withdrawal, and only with the Gateway preparation from before the transaction. If there is none, escalate it
with a finding. A withdrawal without prior authority stays an incident and keeps the period open.

`UNAUTHORIZED_WITHDRAWAL`, `COMPROMISED_AUTHORITY` and `UNCERTAIN_SIGNING` hold the order or withdrawal from the moment
of the proposal. Another person can reject the finding. After an approval nothing in the application lifts the hold:
that needs the custody recovery procedure, which is not accepted yet.

Both versions take their administrators, treasury address and signers from the same contract. So `COMPROMISED_AUTHORITY`
stops both: every batch step, payout, handoff and realization, and the close of version 1, of version 2 and of the whole
period (`SHARED_AUTHORITY_UNDER_INVESTIGATION`). `UNAUTHORIZED_WITHDRAWAL` and `UNCERTAIN_SIGNING` are about one order or
withdrawal, so version 1 continues. Use `COMPROMISED_AUTHORITY` as soon as the doubt is about a signer or a role itself.

A close reads findings, quarantined fees, unmatched withdrawals and lost blocks again in its own transaction. For version
2 it also compares `order_v2_marks` of the packet: how far the blocks were read, and how many fees, lost blocks and
decisions the period has. If something changed after the packet was read, Treasury refuses the close. Read the packet again.

There is no action that marks an exception as reconciled.

One withdrawal pays every order of a batch. So a hold on one order, or on the withdrawal, stops the whole batch: its
preparation, match, handoff, close and void, and the payout, handoff and realization of every fee in it. This is also
true for a withdrawal that is not matched yet, because it names its batch. What a bank or a partner reports is still
recorded. Treasury answers `409` to every step that a hold stops.

A fee goes to a payout partner only after the withdrawal of its batch is proven. Before that it is still in the
escrow, and Treasury answers `409`. After a handoff the fee counts as used, and it cannot be reversed.

### Voiding a batch of version 2 fees

A batch that will not pay out keeps its fees until it is voided. `POST /treasury/sweep-batches/{batchId}/void` needs a
registered `treasury_approve` signer who did not prepare the batch, a reason and an evidence reference.

After a withdrawal was prepared, wait until Treasury has read the final chain at least 10 minutes past that moment. A
signed withdrawal can still arrive before that, and Treasury refuses the void. A batch that the escrow paid out can
never be voided, also when the block of the withdrawal left the chain: resolve the exception instead.

When the settlement RPC does not answer, Treasury answers `500` and changes nothing. Try again later.

## Required Evidence Packet

For every batch/period close, attach:

- gateway audit trail
- period rollforward and close packet export
- sweep batch trace export
- reconciliation report rows for included trades
- on-chain treasury claim reference
- external execution handoff reference
- bank confirmation evidence
- approval ticket and reviewer identities

Related template:

- `docs/runbooks/operator-audit-evidence-template.md`

## Do Not Do

- Do not compute fee policy inside Cotsel.
- Do not treat external handoff as bank finality.
- Do not mark entries realized before evidence preconditions pass.
- Do not close a period from spreadsheet state that cannot be reproduced from service data.
- Do not let the preparer approve the same batch.
- Do not let the approver execute the same batch.
- Do not let the approver or executor close the same batch.
