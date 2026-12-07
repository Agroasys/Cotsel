# Exact Treasury sweep

Status: Implemented for the successor cohort. Independent review and deployment approval remain open.

## Execution

The immutable escrow exposes `claimTreasuryExact(batchReference, amount, receiver, deadline)`. The immutable Treasury identity sends the transaction. The escrow checks the current receiver, the claim pause, available Treasury accrual, a positive amount, expiry, and unique batch use. It debits only the approved amount. The escrow's immutable USDC pays the receiver. Additional accrual remains available for a later batch.

The transaction emits the existing `TreasuryClaimed` event and a `TreasurySweepExecuted` event with the batch reference. The reference is the Keccak-256 hash of the UTF-8 JSON tuple `["cotsel:treasury-sweep:v1", batchId, batchKey]`. A reverted transfer leaves the batch and balance unspent.

The Treasury service verifies approval, distinct approval and execution actors, exact allocation, canonical ledger entries, and one escrow. Gateway checks recent strong authentication, the registered execution signer, the configured token and escrow, and the current on-chain state. It simulates the exact calldata and records the approved handoff. Dash independently checks the approval details and calldata before sending through MetaMask.

The receipt matcher verifies the batch reference, exact claim and token transfer using finalized canonical evidence. Gateway correlates finalized exact sweeps with its preparation audit. Unmatched activity follows the existing incident process. The contract does not authenticate the off-chain maker or checker. The application enforces that separation and reconciles the canonical outcome.

## Cohorts and receiver

The exact sweep is available only on the new immutable deployment. New deployments reject the unbounded selector. Prior bytecode retains its original behavior, and the Gateway continues to refuse new legacy sweep preparations. Existing eligible legacy receipts remain supported by the independent matcher.

Deploy using the existing distinct Treasury accounting identity. Before Gateway permits preparation, rotate the payout receiver through the normal proposal, independent quorum, timelock and execution process. Confirm the receiver and role separation in finalized state. Keep the exact deployment and receipt evidence with the release.

A sweep moves assets into corporate custody. Treasury retains allocation and receipt evidence under ADR-0412. Finance classifies platform fees, settlement support, logistics, liabilities and participant funds separately. External disbursement and revenue realization keep their existing evidence requirements.
