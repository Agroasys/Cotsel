# Agroasys escrow contracts

This package contains the non-upgradeable Agroasys escrow contract, deployment tooling, and contract tests for Base.

## Settlement authority

- A buyer creates a trade through an EIP-712 authorization and a USDC transfer authorization.
- The Oracle may release stage one after the approved custody and document checks, then open the configured inspection window.
- The protected final tranche is released either through a buyer-signed inspection acceptance or after the inspection deadline. The Oracle cannot submit an early acceptance.
- Buyer dispute, timeout, and finalization authorizations are scoped to the chain, contract, trade, action, nonce, and deadline.
- Redis, the Oracle service, and off-chain projections are not financial truth. Contract state and finalized canonical events remain authoritative.

## Governance

The Base Sepolia baseline is three distinct administrators with a two-approval threshold. Governance supports administrator add, remove, and atomic replacement; threshold changes; relayer rotation; Oracle rotation; and treasury payout receiver rotation.

Every governance proposal records the current governance epoch. A successful authority change advances the epoch, so approvals collected under an old authority set cannot execute later. Governance changes use the contract timelock. Administrator removal must retain a spare administrator above the threshold.

Any administrator may pause the global protocol, claims, or one trade immediately. Recovery is quorum controlled through `proposeUnpause`, `approveUnpause`, and `cancelUnpauseProposal`. An unpause proposal must identify its scope and a non-zero incident reference. Global recovery also requires an active Oracle.

The #641 candidate binds approval and cancellation to the reviewed `proposalNonce`.
Approval fails after the proposal lifetime or a governance epoch change.
An expired proposal remains cancellable. The shorter gateway preparation deadline remains off-chain policy.
This candidate changes bytecode and recovery ABI. Existing deployments remain unchanged.
See [ADR 0641](../docs/adr/adr-0641-bound-unpause-recovery.md) for compatibility and acceptance boundaries.

The Oracle, treasury, relayer, deployer, administrators, and any declared buyer or supplier wallets must remain separate identities. Deployment validation and contract execution both reject unsafe overlaps.

## Source layout

```text
src/AgroasysEscrow.sol                 Hardhat deployment source
foundry/src/AgroasysEscrow.sol         Foundry test mirror
scripts/deploy-base.ts                  Canonical Base deployment path
scripts/lib/baseDeploymentConfig.ts     Network and role validation
tests/                                  Hardhat unit and deployment tests
foundry/test/                            Fuzz and invariant tests
```

The Hardhat and Foundry escrow sources must be byte-for-byte identical. A test enforces this rule. Hardhat is the canonical compiler and deployment path; the repository does not use a second Ignition deployment definition.

## Local verification

From the repository root:

```bash
pnpm --dir contracts compile
pnpm --dir contracts sync:consumers
pnpm --dir contracts lint
pnpm --dir contracts typecheck
pnpm --dir contracts test
pnpm --dir contracts test:foundry
```

Foundry uses the pinned `forge-std` submodule. It reuses OpenZeppelin from the pnpm installation.
Run `git submodule update --init --recursive` after a new checkout.

The deployable runtime must remain below the EVM 24,576-byte limit and the repository's 24,000-byte engineering ceiling.

## Base Sepolia deployment

Set the required environment values through the protected deployment environment:

```text
BASE_SEPOLIA_RPC_URL
BASESCAN_API_KEY
DEPLOYER_ADDRESS
DEPLOY_ORACLE_ADDRESS
DEPLOY_TREASURY_ADDRESS
DEPLOY_RELAYER_ADDRESS
DEPLOY_ADMINS
DEPLOY_REQUIRED_APPROVALS=2
DEPLOY_VERIFY=true
```

`DEPLOY_ADMINS` must contain exactly three distinct hardware-wallet administrator addresses.
Prepare the exact unsigned contract-creation request:

```bash
pnpm --dir contracts prepare:base-sepolia
```

The canonical deployer is a separate hardware-controlled wallet. The preparation script
rejects configured raw private keys, records the exact constructor data, estimates gas, and
predicts the contract address from the reviewed deployer address and pending nonce. It does
not sign or broadcast.

Use the protected `Contract Deployment Evidence` workflow for shared preparation. Select
`main`, choose `prepare`, and enter its exact reviewed commit. The staging environment
requires another participant to approve the job. The workflow verifies only the Oracle and
relayer KMS addresses. It records the treasury, deployer, and administrator addresses as
reviewed non-KMS identities.

After a custodian reviews the request, sign and broadcast that exact transaction with the
approved hardware wallet. Then run the workflow with `action=verify` and the transaction
hash. Verification rejects a changed signer, destination, value, constructor payload,
contract address, runtime bytecode, or role matrix.

The preparation and verification scripts require a clean Git commit. Verification records
compiler settings and source hashes, verifies explorer source and constructor arguments,
compares local and live runtime bytecode, and attests the token and all runtime roles. Do not
propagate an address before independent acceptance.

## Rollback

Non-upgradeable contracts cannot transfer active trades to another address. Follow [contract-cohort-rollback.md](../docs/runbooks/contract-cohort-rollback.md): stop intake, inventory and reconcile every active cohort, pin compatible consumer artifacts, and keep indexing every address with non-zero exposure.
