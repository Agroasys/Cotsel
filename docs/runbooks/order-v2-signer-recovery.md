# Order V2 managed signer recovery

## Status and authority

This procedure controls a V2 order transaction that has no clear result after managed signing.
It applies to the Oracle signer and to the Gateway relayer.
It does not authorize a signer change, a deployment, a payment or a manual database change.
This procedure is an activation gate. Both V2 execution holds stay on until the activation evidence below is complete.

## Rules

- Do not treat a missing receipt as proof that a transaction did not run.
- Do not send a new payment while the result of the original payment is not clear.
- Do not delete, reset or expire a claim, a reservation or an attempt record.
- Do not open a commercial dispute to get a payment for a technical incident.
- Do not change the recipient, the amount or the signed agreement.

The escrow pays each tranche of an order one time. The recipient and the amounts come from the funded agreement.

## Roles

| Role                        | Permitted                                                                     | Not permitted                                                   |
| --------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Operations                  | Monitor the incident, tell the affected parties and collect evidence.         | Authorize a payment, change a signer or change a record.        |
| Engineering                 | Investigate the incident and write the recovery proposal.                     | Approve its own proposal or send a payment outside the service. |
| Independent engineer        | Examine the evidence and the proposal.                                        | Approve a proposal that they wrote.                             |
| Administrators (2 of 3)     | Approve a signer change through the governance contract and its time delay.   | Act alone.                                                      |
| Gateway, Oracle and relayer | Reconcile the original transaction and continue only when the result permits. | Sign a second time for the same nonce.                          |

## Incident report

Each service has a command that only reads. It uses a read-only database transaction and the two configured nodes. It
does not sign, send, close or change anything. It writes one JSON report and no signature or node address.

| Service         | Command in the container of the service |
| --------------- | --------------------------------------- |
| Gateway relayer | `node dist/orderSignerIncidents.js`     |
| Oracle          | `node dist/order-signer-incidents.js`   |

The report shows each V2 record without a clear result for more than 120 seconds. Age only selects the records. It
proves nothing about a payment. A record stays in the report until its service closes it.

| Finding                 | Meaning                                                            | Proposal                                                           |
| ----------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `ORIGINAL_SUCCEEDED`    | The original transaction is final and succeeded.                   | Reconcile it. Do not send another transaction.                     |
| `ORIGINAL_REVERTED`     | The original transaction is final and changed nothing.             | Close the record if the service does not do it.                    |
| `NONCE_USED_BY_ANOTHER` | A different final transaction used the nonce.                      | Explain that transaction first. Without an owner, contain the key. |
| `SIGNER_REMOVED`        | The nonce is not used, and the escrow does not permit this signer. | Do not permit this signer again. Close the record.                 |
| `NOT_CLEAR`             | The two nodes do not prove one of the results above.               | Keep the reservation and wait.                                     |

Read these fields before each decision:

- `originalCanRun` tells if the original transaction can still change something. `null` means that this is not known.
- `stopsSigner` tells if later transactions of the signer wait for this record.
- `transactionRecordedHere` tells if this service recorded the transaction that the nodes show. If it is `false`,
  find the owner of the transaction. If no service of this system sent it, do the containment below.
- `missing` tells why a result is not clear.
- `unreadable` lists records that the command cannot read. Each one needs an engineer.
- `version1` lists open V1 records of the same signer. They can stop the signer too, but the command does not examine
  them. Use [Gasless transaction outcome recovery](gasless-transaction-outcome-recovery.md).

The two nodes must keep old transactions and must be able to read old state. Without that history the finding is
`NOT_CLEAR`.

## Containment

A reservation stops only our own services. It does not stop a person who has the key.
If a transaction with the key has no known owner, or if the key service shows an unknown request:

1. Keep the reservation and all records. Do not start the service again with a different nonce.
2. Tell the security owner at once, with the report.
3. The security owner disables the key in the key service.
4. The administrators remove the signer from the escrow, or use the emergency function if the signer is compromised.
5. For each affected withdrawal or order, Treasury records an `ESCALATE` finding. This stops the money that Treasury controls.

## Procedure

1. Run the incident report. Record the order key, action, request identifier, signer, nonce and intent hash.
2. Record the transaction hash if one is available.
3. Keep all reservations and claims.
4. Read the final state of the escrow from two independent nodes.
5. Search for the original transaction by hash. If there is no hash, search by signer and nonce.
6. Compare the nodes, the indexer, the signer records and the key service records.
7. Find the applicable row in the table below.

| Evidence                                                                       | Result              | Action                                                                                     |
| ------------------------------------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------ |
| The two nodes show a final, successful original transaction.                   | Paid                | Reconcile the original payment. Do not send another payment.                               |
| The escrow shows the payment, but there is no local record of its transaction. | Paid                | Find the event and reconcile it. Do not send another payment.                              |
| The two nodes show a final, reverted original transaction.                     | Not paid            | The service can accept a new request. All payment checks apply again.                      |
| A different final transaction used the same signer and nonce.                  | Original cannot run | Reconcile both transactions. Keep the reservation. See the open conditions.                |
| A signed hash is stored, but no node knows the transaction.                    | Not clear           | Wait. The service decides if it can send the same bytes again.                             |
| There is a signer claim, but there is no hash.                                 | Not clear           | Keep the signer stopped. Start the exceptional recovery if reconciliation is not possible. |
| The nodes do not agree, or one node is not available.                          | Not clear           | Wait for the two nodes. Do not decide from one node.                                       |

## Exceptional recovery

Use this part only when the reconciliation cannot give a clear result.

1. Engineering writes a proposal that names the incident, the order, the signer, the nonce and the evidence.
2. An independent engineer examines the proposal.
3. Security prepares a new managed signer with its own key, policy and access role.
4. The administrators remove the old signer. Use the applicable part below.
5. Make sure that the removal is final on two nodes.
6. Read the escrow again. If the original payment ran before the removal, reconcile it and stop.
7. Keep the old signer disabled. Do not use it again.
8. Let the owning service make its request again. All permits, holds and payment checks apply.

### Oracle

There is one Oracle address, so its replacement also removes the old signer.

1. One administrator proposes the new Oracle address.
2. A second administrator approves the same proposal.
3. An administrator executes the proposal after the time delay.

### Gateway relayer

More than one relayer can be active. A new relayer does not remove the old relayer.
The removal and the addition are two proposals, and each has its own approvals and time delay.
The execution of one proposal ends the other open proposal. Make the second proposal after the first one is executed.

1. Propose, approve and execute the removal of the old relayer.
2. Propose, approve and execute the addition of the new relayer.

### Effects

After the old signer is removed, the escrow refuses each of its transactions. Thus the original payment cannot run later.
If it ran before the removal, the escrow refuses a second payment.

A signer change moves no money, but it affects more than one order:

- Open funding approvals end. Each one needs a new approval before the buyer can fund the order.
- Approvals of an open dispute resolution end. The administrators must approve it again.
- Other open governance proposals end.
- All orders that wait for the old signer stay stopped until the new signer is active.

Do not use the emergency function that disables the Oracle for a signer that gave no answer.
It is for a compromised signer. One administrator can use it, and it also pauses the governance contract.
Its replacement has no time delay, but it still needs two administrators. The pause needs its own approved recovery.

## Proposed closing of a record

**Status: PROPOSED. It is not approved, no service has this function, and it must not be done by hand.**
The security owner and the custody owner must accept this part before Engineering builds the function.

A closed record keeps all its original values. The closing is a new record with the finding, the evidence, the
proposer and the approvers. It never signs, sends, changes a nonce or marks a payment as paid.

| Finding                 | Condition for a closing                                                            | Effect of the closing                                                 |
| ----------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `ORIGINAL_SUCCEEDED`    | The reconciliation run shows the payment and no difference.                        | The record names the final transaction. The signer can continue.      |
| `ORIGINAL_REVERTED`     | The revert is final on the two nodes.                                              | The signer can continue. A new request needs all payment checks.      |
| `NONCE_USED_BY_ANOTHER` | The other transaction has a known owner in this system, or the signer is removed.  | The same as for a reverted transaction.                               |
| `SIGNER_REMOVED`        | The removal is final on the two nodes, and the key is disabled.                    | The same, with a new signer. The old signer is never permitted again. |
| `NOT_CLEAR`             | There is no closing. Use the exceptional recovery to get one of the results above. | None.                                                                 |

The function must read the two nodes again at the moment of the approval, and refuse if the finding changed.

### Proposed authority

| Step                                      | Proposes           | Approves                                     | State today                                           |
| ----------------------------------------- | ------------------ | -------------------------------------------- | ----------------------------------------------------- |
| Run the report and collect evidence       | Operations         | No approval                                  | Available                                             |
| Keep the reservation                      | The service itself | No approval                                  | Available                                             |
| Hold an order or a withdrawal in Treasury | Treasury operator  | It holds from the proposal                   | Available                                             |
| Reject that hold                          | Not applicable     | A different person with approval authority   | Available                                             |
| End an approved hold                      | Engineering        | Custody owner and security owner             | Not available. Needs this procedure.                  |
| Disable a key in the key service          | Engineering        | Security owner                               | Outside this system                                   |
| Remove or add a signer in the escrow      | One administrator  | A second administrator, after the time delay | Contract function. Not rehearsed on a shared network. |
| Close a record with a clear finding       | Engineering        | Independent engineer and security owner      | Not available. Needs this procedure.                  |
| Turn an execution hold off                | Engineering        | Owner of the product                         | Not permitted before activation                       |

One person never does two steps of the same incident in the columns "Proposes" and "Approves".

## Local evidence

These tests use a local chain, synthetic keys and test funds.

| Condition                                                                  | Test                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------- |
| No second signature after a lost answer                                    | `oracle/tests/order-protection.chain.test.ts`           |
| A payment that ran without a local record is not paid again                | `oracle/tests/order-protection.chain.test.ts`           |
| One administrator cannot change the signer                                 | `oracle/tests/order-protection.chain.test.ts`           |
| After the change, the original payment is refused and one new payment runs | `oracle/tests/order-protection.chain.test.ts`           |
| A Gateway payment without a clear answer keeps its reservation             | `gateway/tests/orderV2ManagedSigner.postgres.test.ts`   |
| A lost payment with a stored hash is found and is not signed again         | `oracle/tests/order-signer.chain.test.ts`               |
| Each finding needs two nodes that agree, and an unknown nonce is not clear | `sdk/tests/signerIncident.test.ts`                      |
| The Gateway report changes nothing, also after the relayer is removed      | `gateway/tests/orderV2SignerIncidents.postgres.test.ts` |
| The Oracle report finds a transaction from outside the service             | `oracle/tests/order-signer-incidents.chain.test.ts`     |
| A signer without its role cannot run any action                            | `oracle/tests/order-signer-incidents.chain.test.ts`     |

## Open conditions before activation

- The Gateway keeps an attempt without a clear answer in the state `sending`, also after a relayer change. The final
  payment of that order must wait. The incident report shows the result, but no function closes the record.
- The Oracle does not close a stored transaction if a transaction from outside the service used its nonce. The signer
  stays stopped. The incident report shows the other transaction, but no function closes the record.
- Accept or change the proposed closing and its authority. Only then can Engineering build and test the function.
- Rehearse the relayer change with the governance time delay on a shared test network. The local tests use a local chain.
- Rehearse this procedure with the managed key service, its records and two independent node providers.
- Name the persons for each role and test the alarm for an unclear signer result.
- Record the review of this procedure by the security owner and an independent engineer.

## Related documents

- [Managed signer intent binding](managed-signer-intent-binding.md)
- [Gasless transaction outcome recovery](gasless-transaction-outcome-recovery.md)
- [Order escrow V2](../contracts/order-escrow-v2.md)
- [ADR 0645](../adr/adr-0645-durable-signing-requests.md)
