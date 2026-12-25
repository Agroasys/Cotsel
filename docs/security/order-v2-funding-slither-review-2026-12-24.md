# Order escrow V2 funding: Slither `reentrancy-balance`

This is the technical review packet for the high finding at `OrderEscrowFunding.sol:122–135`. It does not record independent approval.

`_fundOrderAgreement` reserves the order digest before calling the token. The complete function has `nonReentrant`. A failed token call reverts the reservation. It reads the token balance before `receiveWithAuthorization` and requires the increase to equal the agreement total. Removing the exact comparison would permit a token that returns without paying to mark an order funded.

The token callback can call the escrow while the funding function is active. `OrderEscrowReentrancyTest.testOnePaymentCannotFundTwoOrders` uses a hostile token that tries to fund a second order during the first payment. The call reverts with `ReentrancyGuardReentrantCall`, and neither order is funded. `testMissingPaymentCannotFund` uses a token that pays nothing; the exact balance check reverts and the order remains unfunded. On the isolated candidate, both Foundry tests passed with pinned `forge-std` and the workspace OpenZeppelin package.

Asset-moving entry points in `OrderEscrowLifecycle` and `claimTreasuryExact` carry `nonReentrant`; their token transfers follow the protected accounting changes. The funding constructor accepts a contract token address and uses its immutable address thereafter. This review assumes the deployed asset is the approved USDC contract and that its `balanceOf` and authorization semantics match the pinned interface. Deployment provenance and the actual asset address require separate verification.

## Decision

Finding `32c16cfc37de607734120e30482b424ee4e95c2009ca11c07569428ce7e7138e`. Proposed decision: false positive.

The owner accepts this decision provisionally. It has no effect until an independent reviewer agrees. Until then, `ci/contracts` fails on purpose, and so does each release check that includes it. See the [contract static analysis policy](contract-static-analysis-policy.md).

The independent reviewer examines:

- `_fundOrderAgreement` and each function that moves the asset;
- the calls that a dishonest token can make during a payment;
- the assumption that the asset is the approved USDC contract; and
- the two tests in `OrderEscrowReentrancyTest`.

`nonReentrant` and the exact balance check stay in the contract. This is not an external contract audit and does not authorize activation.
