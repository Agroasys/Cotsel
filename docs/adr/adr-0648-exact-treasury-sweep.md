# ADR-0648: Exact Treasury Sweep

- Status: Proposed
- Date: 2026-12-07
- Related issues: [#439](https://github.com/Agroasys/Cotsel/issues/439), [#58](https://github.com/Agroasys/Cotsel/issues/58)
- Related ADR: [ADR-0412 Treasury revenue controls boundary](adr-0412-treasury-revenue-controls-boundary.md)

## Context

The legacy escrow exposes `claimTreasury()`. It transfers the full Treasury accrual to the payout receiver. The amount is fixed only at execution time, so an approved Treasury batch cannot bind the amount that the transaction moves. Accrual that arrives after approval is swept with the batch.

The Treasury identity in the escrow is immutable. If only that key can sweep and the key is lost, the accrued fees stay in the escrow permanently. The escrow cannot be upgraded.

The successor escrow has limited room: the runtime code must stay within the 24,000-byte repository ceiling.

## Decision

### Execution

The successor escrow exposes `claimTreasuryExact(batchReference, amount, expectedReceiver, deadline)`. The escrow checks:

- the caller is the immutable Treasury identity or a current administrator;
- claims are not paused;
- `batchReference` is not zero and was not executed before;
- `block.timestamp` is before `deadline`;
- `expectedReceiver` is not zero and equals the current `treasuryPayoutAddress`;
- `amount` is positive and not more than the available Treasury accrual.

The escrow debits only `amount` and pays the receiver in its immutable USDC token. Later accrual stays available for a later batch. A reverted transfer leaves the batch reference and the balance unspent. The transaction emits `TreasuryClaimed` and `TreasurySweepExecuted(batchReference)`.

The successor escrow has no `claimTreasury()` selector. The SDK and the Gateway call the legacy selector on legacy cohorts through an explicit ABI fragment.

### Callers

An administrator can call `claimTreasuryExact`, so fees stay collectable if the Treasury key is lost. A two-administrator quorum for sweeps does not fit within the contract size ceiling.

An administrator cannot choose the receiver: the receiver must equal `treasuryPayoutAddress`, which changes only through proposal, independent quorum, timelock and execution. The worst result of one compromised administrator key is a sweep of Treasury accrual to the approved receiver, without an approved batch.

### Batch reference

The batch reference is:

```text
keccak256(utf8(JSON.stringify(["cotsel:treasury-sweep:v1", batchId, batchKey])))
```

`batchId` is a positive safe integer. `batchKey` is the Treasury batch key and is not blank. The shared test vectors are in [`docs/api/fixtures/treasury-sweep-reference.v1.json`](../api/fixtures/treasury-sweep-reference.v1.json). The SDK (`sdk/src/modules/treasurySweep.ts`) and Cotsel.dash test against these vectors.

### Off-chain controls

The Treasury service verifies approval, distinct approval and execution actors, exact allocation, canonical ledger entries and one escrow. The Gateway checks recent strong authentication, the registered execution signer, the configured token and escrow, and the current on-chain state. It simulates the exact calldata and records the approved preparation. Dash checks the approval details and the calldata before it sends through MetaMask.

The contract does not authenticate the off-chain maker or checker. The application enforces that separation and reconciles the canonical outcome.

### Detection

The Gateway finalized governance monitor reads `TreasurySweepExecuted`. It compares the transaction sender, nonce and exact calldata, including the amount, with the recorded preparation for that batch reference. A sweep without a preparation is `unmatched`. A sweep with a different sender, amount, receiver or deadline is `intent_mismatch`. A sweep after the preparation expiry is `late_broadcast`. Each of these writes `governance.activity_exception` and raises the critical alarm.

### Batch reference griefing

The replay key is the batch reference only, not the amount. An administrator can execute an approved batch reference with a different amount before the approved transaction. The approved transaction then reverts with `EscrowTreasuryBatchAlreadyExecuted`. The receiver is fixed, so no funds leave corporate custody. The monitor raises `intent_mismatch`.

Recovery: Finance and Security record the incident and reconcile the swept amount. Treasury moves the batch from `APPROVED` to `VOID` and approves a replacement batch with a new batch key, which gives a new batch reference. A replay key that includes the amount would not prevent this: the early sweep reduces the available accrual.

## Consequences

- The exact sweep is available only on a new immutable deployment. Prior bytecode keeps its original behavior. The Gateway refuses new legacy sweep preparations. The independent matcher still supports existing eligible legacy receipts.
- Deploy with the existing distinct Treasury accounting identity. Before the Gateway permits preparation, rotate the payout receiver through the normal proposal, independent quorum, timelock and execution process. Confirm the receiver and the role separation in finalized state. Keep the deployment and receipt evidence with the release.
- Administrators gain a sweep path that they did not have on the successor candidate before this decision. It is the same caller set as the legacy `claimTreasury()`, with exact amount, deadline, receiver and replay checks added.
- A sweep moves assets into corporate custody. Treasury keeps allocation and receipt evidence under ADR-0412. Finance classifies platform fees, settlement support, logistics, liabilities and participant funds separately. External disbursement and revenue realization keep their existing evidence requirements.
- Measured with this decision: escrow runtime code 23,811 bytes and creation code 34,476 bytes. `contracts/tests/agroasysEscrow/deployment.ts` enforces the limits.

Approval of this ADR requires Protocol, Security and Finance.
