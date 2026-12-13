# Treasury Claim and Direct Payout Flow

## Purpose

This runbook describes escrow payouts for legacy and exact-sweep cohorts.
Confirm the chain and cohort before operating a Treasury sweep.

Current model:

- Supplier stage payouts are transferred directly by escrow transition functions.
- Buyer refunds are transferred directly by escrow refund functions.
- Treasury logistics/platform fee entitlements accrue in `claimableUsdc`.
- The configured Treasury payout receiver receives swept Treasury entitlements.

## Decision Record

- ADR: `docs/adr/adr-0142-pull-over-push-claim-settlement.md`
- Canonical implementation PR chain:
  - `#151`, `#154`, `#165`, `#166`, `#167`, `#168`

## Behavior Change

- Issue `#142`: treasury/logistics/platform fee entitlements accrue claimable balances.
- Issue `#528`: supplier payouts are no longer claim-based in active settlement flows. `releaseFundsStage1`, `finalizeAfterDisputeWindow`, and dispute `RESOLVE` transfer supplier proceeds directly and emit `SupplierPayoutTransferred`.
- PR `#530`: buyer refunds are no longer claim-based in active settlement flows. Lock-timeout cancellation, in-transit timeout refund, and dispute `REFUND` transfer buyer refunds directly and emit `BuyerRefundTransferred`.
- Legacy cohorts use `claimTreasury()`. The successor cohort uses `claimTreasuryExact()`.

## Payout Lifecycle

Legacy Treasury claim lifecycle:

1. Treasury-bearing transition executes.
2. Escrow emits `ClaimableAccrued(tradeId, treasuryAddress, amount, claimType)`.
3. Treasury identity/admin calls `claimTreasury()`.
4. Escrow emits `TreasuryClaimed(treasuryIdentity, payoutReceiver, amount, triggeredBy)`.

Successor Treasury sweep lifecycle:

1. Open the independently approved batch in Cotsel Dash.
2. Prepare the exact sweep with the approval evidence reference.
3. Review the amount, receiver, chain, escrow, signer, nonce, and expiry.
4. Authorize the reviewed request on the registered Treasury hardware wallet.
5. Match the transaction hash through the Treasury batch.
6. Confirm the finalized batch marker and token transfer before accounting progression.

After an uncertain submission, use **Check finalized outcome**. Keep the batch
on hold while the outcome is pending. Match the existing hash if the batch
executed. Escalate unmatched chain activity through the incident workflow.
Prepare again only after the Gateway records an expired and unexecuted result.
See [ADR 0648 exact sweep](../adr/adr-0648-exact-treasury-sweep.md).

Emergency Treasury sweep lifecycle on a successor escrow:

1. Obtain Finance approval for the exact batch.
2. Open the batch in separate authenticated browser profiles with independently held administrator hardware wallets.
3. For the first administrator, select **Emergency approval** in Treasury.
4. Review the batch, receiver, amount, expiry, and registry before signing the approval.
5. For the second administrator, select **Execute emergency sweep** in their own session.
6. Prepare the transfer when Gateway detects the first approval. Complete signing before the displayed deadline.
7. Match the execution hash through the Treasury batch after the transfer finalizes.

The first approval sets the deadline for both administrators. The remaining step-up or session
time can shorten the five-minute maximum.

In the witnessed rehearsal:

1. Record the first approval preparation time and the displayed deadline.
2. Record when Gateway detects the approval.
3. Record the execution block timestamp from the matched receipt.
4. Calculate the time remaining at detection and at execution.
5. Record a failed rehearsal if the execution block timestamp is at or after the original deadline.

Review a failed rehearsal before another attempt.

The first approval does not transfer funds. Its record can finalize after the deadline.
If an approval or execution outcome is uncertain, check the existing transaction before preparing again.
Retain both transaction hashes with the incident record.

Supplier payout lifecycle:

1. Supplier-bearing transition executes.
2. Escrow transfers USDC directly to the supplier.
3. Escrow emits `SupplierPayoutTransferred(tradeId, supplier, amount, claimType, triggeredBy)`.

Buyer refund lifecycle:

1. Buyer refund transition executes.
2. Escrow transfers refundable principal directly to the buyer.
3. Escrow emits `BuyerRefundTransferred(tradeId, buyer, amount, claimType, triggeredBy)`.

## Treasury Identity vs Payout Receiver

- `treasuryAddress` is the immutable treasury identity used in:
  - trade signature preimage verification
  - treasury fee accrual accounting (`claimableUsdc[treasuryAddress]`)
- `treasuryPayoutAddress` is the rotatable payout destination for treasury sweeps.
- On legacy cohorts, `claimTreasury()` is destination-locked:
  - callable only by `treasuryAddress` or an admin
  - no destination parameter
  - sweeps only `claimableUsdc[treasuryAddress]`
  - transfers only to current `treasuryPayoutAddress`
  - emits `TreasuryClaimed(treasuryIdentity, payoutReceiver, amount, triggeredBy)`
- Existing non-upgradeable escrow addresses keep the behavior they were deployed with until services
  and dashboards are pointed at a newly deployed escrow version.

Operational consequence:

- The legacy selector allows the Treasury identity or an administrator. Gateway withholds new unbounded preparation.
- On a successor escrow, the immutable Treasury identity can sweep directly. The immutable recovery registry can sweep after the administrator quorum approves the exact transfer. Each path leaves additional accrual in escrow.
- rotating payout destination does not change treasury identity and does not require signature-preimage changes.

## Safety Guarantees

- Supplier and buyer direct transfers happen inside `nonReentrant` escrow transition functions.
- Transition state is updated before the token transfer, and a failed token transfer reverts the whole transition.
- Legacy `claimTreasury()` uses checks-effects-interactions:
  - verifies `claimableUsdc[treasuryAddress] > 0`
  - sets treasury claimable balance to zero before token transfer
- `claimTreasury()` is `nonReentrant`.
- Failed treasury sweep transfer reverts that treasury transaction only; buyer/supplier direct payout paths do not use treasury claimable balances.

## Pause Policy Decision

- Policy split:
  - Global `paused` blocks protocol mutation paths (trade creation, stage transitions, dispute execution, timeout flows).
  - Direct buyer/supplier payout paths are blocked by global pause because they are protocol mutation paths.
  - `claimTreasury()` remains available during global pause unless dedicated `claimsPaused` is enabled.
  - Dedicated `claimsPaused` controls freeze treasury sweeps immediately with `pauseClaims()` and recover them only through scoped quorum unpause.
- Incident decision matrix:
  - Use `pause()` for protocol mutation incidents.
  - Use `pauseClaims()` only for treasury claim/accounting/token-transfer incidents.
  - Use both if both risk surfaces are impacted.
- This behavior is test-backed in the repository-root path `./contracts/tests/AgroasysEscrow.ts`:
  - `Should direct-transfer buyer refund before global pause`
  - `Should keep buyer refunds automatic even when treasury claims are paused`
  - `Should allow treasury sweep during global pause when claims are not paused`
  - `Should block treasury sweep when claims are paused`

## Incident Flow: Treasury Receiver Compromise

Use this sequence when payout destination is compromised/lost/frozen:

1. Freeze claim path:

Use the approved admin-controlled wallet to call `pauseClaims()` on the accepted
escrow address. Verify the wallet, chain ID, contract, and method in the signing
device before approval. Do not place an admin key in a command or environment
variable.

2. Rotate payout receiver via governance (propose -> approve -> execute after timelock):

Use distinct approved admin wallets to propose and approve
`proposeTreasuryPayoutAddressUpdate(address)`. After the governance timelock,
execute `executeTreasuryPayoutAddressUpdate(uint256)` through an approved admin
wallet. Record the proposal ID, signer addresses, transaction hashes, blocks,
new receiver, and approval evidence.

Illustrative AdminSDK sequence for an approved direct-wallet integration. The
signers remain external to Cotsel custody:

Use the following example only with SDK version 3 and the independently accepted #641 contract.
Confirm that the release manifest identifies both artifacts before signing.
Existing deployments require their pinned SDK and contract ABI.
The implementation candidate does not authorize rotation or recovery.

```ts
const adminSDK = new AdminSDK({ rpc, chainId, escrowAddress, usdcAddress });

await adminSDK.pauseClaims(admin1Signer);
const proposal = await adminSDK.proposeTreasuryPayoutAddressUpdate(newReceiver, admin1Signer);
await adminSDK.approveTreasuryPayoutAddressUpdate(proposal.proposalId!, admin2Signer);
// wait governance timelock
await adminSDK.executeTreasuryPayoutAddressUpdate(proposal.proposalId!, admin1Signer);
const incidentRef = '0x...'; // bytes32 reference to the retained incident record
await adminSDK.proposeClaimsUnpause(incidentRef, admin1Signer);
const recovery = await adminSDK.getUnpauseProposal();
// Review recovery.scope, recovery.incidentRef and recovery.proposalNonce before signing.
await adminSDK.approveUnpause(recovery.proposalNonce, admin2Signer);
```

3. Verify rotation on-chain:

```bash
cast call <ESCROW_ADDRESS> "treasuryPayoutAddress()(address)"
```

4. Unfreeze claim path:

Use distinct approved admin wallets to propose the scoped unpause with the
retained incident reference and to approve it. Verify the on-chain proposal,
quorum, and resulting claim-path state before closing the incident.

## Operator Verification

Use these checks during incident triage or release verification:

Use the read-only calls below to verify the receiver and accrued balance.
Record the approved deployment and rehearsal evidence before authorized live operation.

```bash
cast call <ESCROW_ADDRESS> "claimableUsdc(address)(uint256)" <RECIPIENT>
cast call <ESCROW_ADDRESS> "treasuryPayoutAddress()(address)"
```

Expected for active settlement balances:

- Treasury has non-zero value after fee accrual events.
- A legacy `claimTreasury()` transfers the entire eligible balance at execution.
- A successful successor sweep debits the exact approved amount and preserves any remaining accrual.
- Treasury sweep always pays the configured `treasuryPayoutAddress`.
- Supplier stage payouts should not create `claimableUsdc(supplier)` in active settlement flows.
- Buyer refund paths should not create `claimableUsdc(buyer)` in active settlement flows.

## Event Mapping

- `ClaimableAccrued`: deterministic entitlement creation.
- `TreasuryClaimed`: treasury-identity entitlement payout execution to payout receiver.
- `TreasurySweepExecuted`: exact Treasury sweep payout on a successor escrow.
- `EmergencyTreasurySweepApproved` / `EmergencyTreasurySweepExecuted`: registry approval and execution for an emergency batch.
- `SupplierPayoutTransferred`: successful direct supplier payout execution.
- `BuyerRefundTransferred`: successful direct buyer refund execution.
- `TreasuryPayoutAddressUpdateProposed` / `...Approved` / `...Updated` / `...ProposalExpiredCancelled`: payout receiver governance lineage.
- Existing business events (`FundsReleasedStage1`, `FinalTrancheReleased`, `DisputePayout`, timeout events) still mark trade-state transitions.

## Non-Upgradeable Migration Reality

- Existing escrow deployments are not upgraded in place.
- During migration windows, run dual monitoring for:
  - old escrow addresses with residual `claimableUsdc`
  - new escrow address with active flows
- Drain requirement before declaring migration complete:
  - `claimableUsdc(treasuryAddress) == 0` on all legacy escrow addresses
  - no unresolved incident tickets on payout receiver rotation
  - reconciliation report shows no treasury leakage across old/new escrows

## Rollback

If rollback is required, revert the relevant claim or supplier-payout PR commit chain and validate with:

```bash
pnpm --filter ./contracts run compile
pnpm --filter ./contracts run test
```

## Foundry Test Gate

- Hardhat test suites are the release gate for this migration:
  - `contracts/tests/AgroasysEscrow.ts`
  - `contracts/tests/AgroasysEscrow.claim-security.ts`
- Foundry coverage for claim and direct supplier-payout behavior exists in:
  - `contracts/foundry/test/AgroasysEscrowFuzz.t.sol`
  - `contracts/foundry/test/AgroasysEscrowInvariant.t.sol`
- Run Foundry with `pnpm --filter ./contracts run test:foundry` (requires `forge` on `PATH`).
- Keep Foundry migration/verification as a follow-up gate before promoting Foundry as a required merge check.
