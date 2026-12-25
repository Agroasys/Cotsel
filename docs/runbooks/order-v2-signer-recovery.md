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

## Procedure

1. Record the order key, action, request identifier, signer, nonce and intent hash.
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

## Local evidence

These tests use a local chain, synthetic keys and test funds.

| Condition                                                                  | Test                                                  |
| -------------------------------------------------------------------------- | ----------------------------------------------------- |
| No second signature after a lost answer                                    | `oracle/tests/order-protection.chain.test.ts`         |
| A payment that ran without a local record is not paid again                | `oracle/tests/order-protection.chain.test.ts`         |
| One administrator cannot change the signer                                 | `oracle/tests/order-protection.chain.test.ts`         |
| After the change, the original payment is refused and one new payment runs | `oracle/tests/order-protection.chain.test.ts`         |
| A Gateway payment without a clear answer keeps its reservation             | `gateway/tests/orderV2ManagedSigner.postgres.test.ts` |
| A lost payment with a stored hash is found and is not signed again         | `oracle/tests/order-signer.chain.test.ts`             |

## Open conditions before activation

- The Gateway keeps an attempt without a clear answer in the state `sending`, also after a relayer change.
  There is no approved tool to close that record. The final payment of that order must wait.
  Engineering must supply a reviewed solution and test it before activation.
- The Oracle does not close a stored transaction if a transaction from outside the service used its nonce.
  The signer stays stopped. Engineering must supply a reviewed solution before activation.
- Rehearse the relayer change through the Gateway. The local tests above show the Oracle change only.
- Rehearse this procedure with the managed key service, its records and two independent node providers.
- Name the persons for each role and test the alarm for an unclear signer result.
- Record the review of this procedure by the security owner and an independent engineer.

## Related documents

- [Managed signer intent binding](managed-signer-intent-binding.md)
- [Gasless transaction outcome recovery](gasless-transaction-outcome-recovery.md)
- [Order escrow V2](../contracts/order-escrow-v2.md)
- [ADR 0645](../adr/adr-0645-durable-signing-requests.md)
