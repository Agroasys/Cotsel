# Order escrow V2 funding: Slither `reentrancy-balance`

This is the technical review packet for the high finding at `OrderEscrowFunding.sol:122–135`. It does not waive the `ci/contracts` gate or record independent approval.

`_fundOrderAgreement` reserves the order digest before calling the token. The complete function has `nonReentrant`. A failed token call reverts the reservation. It reads the token balance before `receiveWithAuthorization` and requires the increase to equal the agreement total. Removing the exact comparison would permit a token that returns without paying to mark an order funded.

The token callback can call the escrow while the funding function is active. `OrderEscrowReentrancyTest.testOnePaymentCannotFundTwoOrders` uses a hostile token that tries to fund a second order during the first payment. The call reverts with `ReentrancyGuardReentrantCall`, and neither order is funded. `testMissingPaymentCannotFund` uses a token that pays nothing; the exact balance check reverts and the order remains unfunded. On the isolated candidate, both Foundry tests passed with pinned `forge-std` and the workspace OpenZeppelin package.

Asset-moving entry points in `OrderEscrowLifecycle` and `claimTreasuryExact` carry `nonReentrant`; their token transfers follow the protected accounting changes. The funding constructor accepts a contract token address and uses its immutable address thereafter. This review assumes the deployed asset is the approved USDC contract and that its `balanceOf` and authorization semantics match the pinned interface. Deployment provenance and the actual asset address require separate verification.

Disposition requested: an independent contract reviewer should inspect the complete asset-moving call graph, the callback behavior, the asset assumption and the two Foundry cases, then record a finding-specific decision under the existing security policy. Retain `nonReentrant` and exact balance accounting.
