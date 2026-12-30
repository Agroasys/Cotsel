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

- the caller is the immutable Treasury identity or the escrow's immutable recovery registry;
- claims are not paused;
- `batchReference` is not zero and was not executed before;
- `block.timestamp` is before `deadline`;
- `expectedReceiver` is not zero and equals the current `treasuryPayoutAddress`;
- `amount` is positive and not more than the available Treasury accrual.

The escrow debits only `amount` and pays the receiver in its immutable USDC token. Later accrual stays available for a later batch. A reverted transfer leaves the batch reference and the balance unspent. The transaction emits `TreasuryClaimed` and `TreasurySweepExecuted(batchReference)`.

The successor escrow has no `claimTreasury()` selector. The SDK and the Gateway call the legacy selector on legacy cohorts through an explicit ABI fragment.

### Callers

The Treasury identity calls `claimTreasuryExact` for an ordinary sweep. For an emergency sweep, one registered administrator records approval on the escrow's immutable recovery registry. Another registered administrator can approve and execute the same proposal once the governance threshold is met.

Each approval binds the batch reference, amount, current payout receiver, deadline and governance epoch. The registry counts each administrator once and calls the escrow only when the threshold is met. The escrow applies the same receiver, amount, pause and replay checks to both paths.

### Batch reference

The batch reference is:

```text
keccak256(utf8(JSON.stringify(["cotsel:treasury-sweep:v1", batchId, batchKey])))
```

`batchId` is a positive safe integer. `batchKey` is the Treasury batch key and is not blank. The shared test vectors are in [`docs/api/fixtures/treasury-sweep-reference.v1.json`](../api/fixtures/treasury-sweep-reference.v1.json). The SDK (`sdk/src/modules/treasurySweep.ts`) and Cotsel.dash test against these vectors.

### Off-chain controls

The Treasury service verifies approval, distinct approval and execution actors, exact allocation, canonical ledger entries and one escrow. The Gateway checks recent strong authentication, the registered signer, the configured token and escrow, and the current on-chain state. It simulates the exact calldata and records its preparation. Dash checks the approved amounts, receiver and calldata before signing. Emergency signing also checks the registry address against the configured escrow.

The second administrator uses a separate authenticated browser profile. Gateway can use an included approval before it finalizes. The registry still requires the same approval at execution. Treasury matches the transfer after finality.

The contract does not authenticate the off-chain maker or checker. The application enforces that separation and reconciles the canonical outcome.

### Detection

The Gateway finalized governance monitor reads `TreasurySweepExecuted`. It compares the transaction sender, nonce and exact calldata, including the amount, with the recorded preparation for that batch reference. A sweep without a preparation is `unmatched`. A sweep with a different sender, amount, receiver or deadline is `intent_mismatch`. A sweep after the preparation expiry is `late_broadcast`. Each of these writes `governance.activity_exception` and raises the critical alarm.

The monitor checks a standalone `EmergencyTreasurySweepApproved` event from the configured recovery registry against its approval preparation. It also checks the event's intent hash and administrator. An approval recorded inside emergency execution is part of the transfer transaction.

### Batch replay protection

The replay key is the batch reference. Ordinary and emergency sweeps use the same key. The receipt for an emergency sweep must also contain the registry's execution event for the same batch and executing administrator.

Recovery: Finance and Security record the incident and reconcile the swept amount. Treasury moves the batch from `APPROVED` to `VOID` and approves a replacement batch with a new batch key, which gives a new batch reference. A replay key that includes the amount would not prevent this: the early sweep reduces the available accrual.

### Order escrow V2

`OrderEscrowV2` has the same `claimTreasuryExact`, the same replay guard and its own recovery registry. It emits `TreasurySwept(batch, receiver, amount)`. The version 1 escrow that it names as its governance source supplies the Treasury identity and the payout receiver.

The entries of a batch name one escrow. The Gateway uses that escrow for the preparation, the capability check, the resolution and the execution evidence, and it returns the address and the version. A resolution on the other escrow would report a paid batch as not executed.

Before it reads or prepares anything on version 2, the Gateway compares the code at the block with `GATEWAY_ORDER_ESCROW_V2_CODEHASH`. Different code gives `409`. A node that does not answer gives `503`.

Version 2 preparations are held in the code. No setting opens them. Resolution, matching and monitoring work while they are held.

**The two pauses.** The claims pause stops a withdrawal in the contract. The global pause does not: it stops only payments of orders. The Gateway prepares no withdrawal during either pause. During a global pause that is a control of the Gateway only. The Treasury key, or the quorum of administrators, can still call the contract. To stop withdrawals on chain, use the claims pause. The owner must decide before activation whether a global pause has to stop withdrawals. A rule in the contract needs a new deployment.

The finalized activity monitor scans version 2 separately, from `GATEWAY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK`, with its own cursor. It watches `TreasurySwept` and `EmergencyTreasurySweepApproved`. A failure of one scan does not stop the other. It does not watch the pauses and recovery proposals of version 2.

## Consequences

- The exact sweep is available only on a new immutable deployment. Prior bytecode keeps its original behavior. The Gateway refuses new legacy sweep preparations. The independent matcher still supports existing eligible legacy receipts.
- Deploy with the existing distinct Treasury accounting identity. Before the Gateway permits preparation, rotate the payout receiver through the normal proposal, independent quorum, timelock and execution process. Confirm the receiver and the role separation in finalized state. Keep the deployment and receipt evidence with the release.
- Emergency sweeps require the configured on-chain administrator threshold in addition to the approved batch.
- A sweep moves assets into corporate custody. Treasury keeps allocation and receipt evidence under ADR-0412. Finance classifies platform fees, settlement support, logistics, liabilities and participant funds separately. External disbursement and revenue realization keep their existing evidence requirements.
- `contracts/tests/agroasysEscrow/deployment.ts` enforces the runtime and creation code limits for the escrow and registry.

Approval of this ADR requires Protocol, Security and Finance.
