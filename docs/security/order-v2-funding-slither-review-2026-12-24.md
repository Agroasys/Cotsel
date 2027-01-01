# Order escrow V2 funding: Slither `reentrancy-balance`

This is the technical review packet for the high finding at `OrderEscrowFunding.sol:122–135`. It does not record independent approval.

`_fundOrderAgreement` reserves the order digest before calling the token. The complete function has `nonReentrant`. A failed token call reverts the reservation. It reads the token balance before `receiveWithAuthorization` and requires the increase to equal the agreement total. Removing the exact comparison would permit a token that returns without paying to mark an order funded.

The token callback can call the escrow while the funding function is active. `OrderEscrowReentrancyTest.testOnePaymentCannotFundTwoOrders` uses a hostile token that tries to fund a second order during the first payment. The call reverts with `ReentrancyGuardReentrantCall`, and neither order is funded. `testMissingPaymentCannotFund` uses a token that pays nothing; the exact balance check reverts and the order remains unfunded. On the isolated candidate, both Foundry tests passed with pinned `forge-std` and the workspace OpenZeppelin package.

Asset-moving entry points in `OrderEscrowLifecycle` and `claimTreasuryExact` carry `nonReentrant`; their token transfers follow the protected accounting changes. The funding constructor accepts a contract token address and uses its immutable address thereafter. This review assumes the deployed asset is the approved USDC contract and that its `balanceOf` and authorization semantics match the pinned interface. Deployment provenance and the actual asset address require separate verification.

## What changed since this packet was written

The finding, its function and `OrderEscrowFunding.sol` are unchanged. Slither 0.11.6 still reports one high finding, this one.
Delivery terms and loss reviews changed the code around it:

| Source                                                                                                 | Change                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OrderEscrowFunding.sol`, `OrderEscrowControls.sol`, `OrderEscrowSignatures.sol`, `AgroasysEscrow.sol` | None                                                                                                                                                                                                                |
| `OrderEscrowLifecycle.sol`                                                                             | The correction review moved to `OrderEscrowCorrections.sol`. Opening an inspection and opening a loss review share one function. The departure of goods that were reported lost can be recorded during that review. |
| `OrderEscrowV2.sol`                                                                                    | It inherits `OrderEscrowLossReview` instead of `OrderEscrowLifecycle`                                                                                                                                               |
| `OrderSettlementPolicy.sol`                                                                            | A delivery term and a loss remedy extend the signed policy. A policy without them keeps its earlier hash.                                                                                                           |
| `OrderEscrowCorrections.sol`, `OrderEscrowLossReview.sol`                                              | New. Each external function is `nonReentrant` and requires the Oracle. They move no asset.                                                                                                                          |
| `OrderEscrowTypes.sol`                                                                                 | Types, errors and events of the delivery term, the loss review and the correction review. It has no function that moves an asset.                                                                                   |

The recorded decision names seven of these sources and one test, `OrderEscrowReentrancy.t.sol`, by hash. Three of the sources changed, so the gate refuses the old hashes, as intended.
It does not name `OrderEscrowCorrections.sol`, `OrderEscrowLossReview.sol`, `OrderEscrowTypes.sol`, `EscrowRecoveryRegistry.sol` and `LaunchSettlementSchedule.sol`. A new decision should add them, because the deployed escrow uses them.

These functions move the asset. Each one is `nonReentrant` and updates the protected amounts first:
`releaseOrigin`, `refundUnperformed`, `releaseAfterAcceptance`, `releaseAfterInspectionExpiry`, `approveResolution` and `claimTreasuryExact`.

## Can protected money become stuck?

| Situation                                                    | Result                                                                                                                                                                         | Test                                                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| An administrator proposes an allocation that nobody supports | The order waits at most seven days. The same administrator can then propose again, and the contract has no cancellation. Replacing that administrator frees the order at once. | `testAProposalWithoutSupportHoldsTheOrderUntilItExpires`, `testReplacingAnAdministratorFreesTheOrderAtOnce`             |
| New evidence arrives after an approval                       | The approval is stale. A new proposal is possible at once.                                                                                                                     | `testADispatchMakesAnEarlierApprovalStale`, `testACompletedReviewMakesAnEarlierApprovalStale`                           |
| The Oracle is lost while a payment is earned                 | After the long stop two administrators can execute only the earned result                                                                                                      | `testGovernancePaysOnlyTheEarnedResultWhenTheOracleIsLost`, `testALostOracleOpensNothingBeforeTheLongStopOrTheDeadline` |
| The Oracle and the relayer are replaced                      | The new ones pay an earned order                                                                                                                                               | `testReplacedOracleAndRelayerPayAnEarnedOrder`                                                                          |
| USDC refuses the transfer to a company                       | Nothing is recorded as paid. The payment stays earned and can be sent later.                                                                                                   | `testARefusedTransferKeepsAnEarnedPayment`                                                                              |
| USDC refuses one side of a split                             | Neither company is paid until both can receive. No function changes the payout address.                                                                                        | `testARefusedTransferPaysNeitherSideOfASplit`                                                                           |
| A claim after the order closed                               | It is refused. The final payment stands.                                                                                                                                       | `testAFinalizedPaymentCannotBeHeldOrDisputed`                                                                           |

Two remaining risks need an owner decision, not a review decision: an administrator who keeps proposing until replaced, and a company whose address USDC blocks.
Both delay money and neither can redirect it. A cancellation or a payout change would be a new authority in the contract.

## Decision

Finding `32c16cfc37de607734120e30482b424ee4e95c2009ca11c07569428ce7e7138e`. Proposed decision: false positive.

The owner accepts this decision provisionally. It has no effect until an independent reviewer agrees. Until then, `ci/contracts` fails on purpose, and so does each release check that includes it. See the [contract static analysis policy](contract-static-analysis-policy.md).

The independent reviewer examines:

- `_fundOrderAgreement` and each function that moves the asset;
- the calls that a dishonest token can make during a payment;
- the assumption that the asset is the approved USDC contract;
- the two tests in `OrderEscrowReentrancyTest`; and
- the changes and the remaining risks above.

`nonReentrant` and the exact balance check stay in the contract. This is not an external contract audit and does not authorize activation.
