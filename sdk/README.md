# TypeScript SDK for Frontend Integration

## Overview

This SDK provides a **type-safe, role-based interface** to the Agroasys smart contract.

## Version 3 recovery candidate

Version 3 targets the #641 contract candidate. It is incompatible with older recovery ABIs.
Publishing, deployment and independent acceptance remain separate steps.

Read `getUnpauseProposal()` and review its scope, trade, incident and `proposalNonce`.
Pass that nonce to `approveUnpause(proposalNonce, signer)` or
`cancelUnpauseProposal(proposalNonce, signer)`. Retain the reviewed nonce across wallet handoff.
If the proposal changes, the transaction fails. Review a new proposal before preparing another action.

Approval expires at the contract proposal lifetime. Cancellation can retire an expired proposal.
The gateway preparation deadline remains a separate off-chain policy.
See [ADR 0641](../docs/adr/adr-0641-bound-unpause-recovery.md).

## Version 2 Governance Migration

Version 2 introduces the scoped, quorum-controlled unpause API. This change is
not backward compatible with version 1:

- Replace `proposeUnpause(signer)` with `proposeGlobalUnpause(incidentRef, signer)`.
- Replace `unpauseClaims(signer)` with `proposeClaimsUnpause(incidentRef, signer)`.
- Use `proposeTradeUnpause(tradeId, incidentRef, signer)` for one trade.
- In version 2, a different administrator called `approveUnpause(signer)` to complete the proposal.

`incidentRef` must be a non-zero `bytes32` value that maps to an incident or
change record. Do not invent a reference in application code. Derive it from a
required operator ticket or incident identifier and retain that identifier in
the audit record.

Version 2 does not expose immediate unpause methods. This is intentional. A
single administrator can pause the protocol, but recovery requires a scoped
proposal and a second approval.

## Architecture

The SDK is organized into **three role-based modules**:

- **BuyerSDK** - Create gasless settlement authorization packages and buyer/supplier user-action authorization packages
- **OracleSDK** - Release Stage 1 after custody and document verification and start the inspection window (**Auth verification**)
- **AdminSDK** - Solve frozen trades, operate protocol controls, manage treasury payout governance, and propose/approve/execute governance actions (**Auth verification**)

All modules extend a shared **Client** base class, which handles provider initialization and common contract reads.

### Project Structure

```
.
├── jest.config.js
├── package.json
├── README.md
├── src
│   ├── client.ts
│   ├── config.ts
│   ├── index.ts
│   ├── modules
│   │   ├── adminSDK.ts
│   │   ├── buyerSDK.ts
│   │   └── oracleSDK.ts
│   ├── types
│   │   ├── dispute.ts
│   │   ├── errors.ts
│   │   ├── governance.ts
│   │   ├── oracle.ts
│   │   ├── trade.ts
│   │   └── typechain-types
│   │       └── // copied from contract module
│   └── utils
│       ├── signature.ts
│       └── validation.ts
├── tests
│   ├── adminSDK.test.ts
│   ├── adminSDK.smoke.test.ts
│   ├── buyerSDK.test.ts
│   ├── oracleSDK.test.ts
│   └── setup.ts
└── tsconfig.json
```

## Installation & Configuration

```
import { BuyerSDK } from '@agroasys/sdk';
import type { BuyerLockPayload } from '@agroasys/sdk';

const config = {
  rpc: '',
  chainId: 84532,
  escrowAddress: '',
  usdcAddress: ''
};

const buyerSDK = new BuyerSDK(config);

const payload: BuyerLockPayload = {
  supplier: '',
  totalAmount: 0n,
  logisticsAmount: 0n,
  platformFeesAmount: 0n,
  supplierFirstTranche: 0n,
  supplierSecondTranche: 0n,
  ricardianHash: ''
};

const request = await buyerSDK.createGaslessTradeExecutionRequest(payload, buyerSigner, {
  handoffId: '',
  expiresAt: new Date(Date.now() + 15 * 60 * 1000),
});
```

### Recommended: external Agroasys-managed signer

The production SDK boundary should accept a signer that Agroasys already owns.
That keeps:

- Agroasys auth as the identity authority
- embedded-wallet bootstrap outside the SDK
- Ricardian signing and settlement initiation on the same signer path

Example:

```ts
import { BuyerLockPayload, BuyerSDK, createSignerFromEip1193Provider } from '@agroasys/sdk';

const buyerSDK = new BuyerSDK(config);
const buyerSigner = await createSignerFromEip1193Provider(agroasysManagedProvider);
const payload: BuyerLockPayload = {
  supplier: '0xSupplierAddress...',
  totalAmount: 1_064_000_000n,
  logisticsAmount: 50_000_000n,
  platformFeesAmount: 19_000_000n,
  supplierFirstTranche: 595_000_000n,
  supplierSecondTranche: 400_000_000n,
  ricardianHash: '0x3a4b5c6d...f1e2d3',
};

const request = await buyerSDK.createGaslessTradeExecutionRequest(payload, buyerSigner, {
  handoffId: 'handoff-from-cotsel-gateway',
  expiresAt: new Date(Date.now() + 15 * 60 * 1000),
});
```

Canonical buyer lock payload contract:

- `BuyerLockPayload` is the preferred public type for new integrations.
- `TradeParameters` remains available as a backward-compatible alias.
- Source of truth: `docs/runbooks/buyer-lock-payload.md`

### Recommended: gasless settlement execution

New integrations should ask the buyer signer for typed authorizations only, then
submit the generated package to the Cotsel gasless execution service from a
server-side caller. The buyer does not need native gas for the create-trade,
dispute, lock-timeout cancel, in-transit refund, or dispute-window finalization
paths.

Buyer and supplier `claim()` flows are not exposed because active settlement
versions transfer buyer refunds and supplier payouts directly. Treasury sweeps
remain explicit through `AdminSDK.claimTreasury(...)`.

```ts
import { BuyerSDK, GaslessSettlementClient, SponsoredAction } from '@agroasys/sdk';

const buyerSDK = new BuyerSDK(config);
const gaslessClient = new GaslessSettlementClient(config);

const createTradeRequest = await buyerSDK.createGaslessTradeExecutionRequest(payload, buyerSigner, {
  handoffId: 'handoff-from-cotsel-gateway',
  expiresAt: new Date(Date.now() + 15 * 60 * 1000),
});

await gaslessClient.submitCreateTradeExecution(createTradeRequest, {
  baseUrl: process.env.COTSEL_GATEWAY_URL!,
  idempotencyKey: 'stable-order-or-handoff-key',
  serviceAuth: {
    apiKey: process.env.COTSEL_SERVICE_API_KEY!,
    apiSecret: process.env.COTSEL_SERVICE_API_SECRET!,
  },
});

const refundRequest = await buyerSDK.createGaslessUserActionExecutionRequest(
  SponsoredAction.REFUND_IN_TRANSIT_TIMEOUT,
  tradeId,
  buyerSigner,
  {
    handoffId: 'handoff-from-cotsel-gateway',
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
  },
);

await gaslessClient.submitUserActionExecution(refundRequest, {
  baseUrl: process.env.COTSEL_GATEWAY_URL!,
  idempotencyKey: 'stable-user-action-key',
  serviceAuth: {
    apiKey: process.env.COTSEL_SERVICE_API_KEY!,
    apiSecret: process.env.COTSEL_SERVICE_API_SECRET!,
  },
});
```

Keep service-auth API secrets on the backend only. Browser/frontend callers
should generate typed authorizations with the buyer signer, then hand those
authorization packages to a trusted backend for submission.

### Web3Auth / embedded-wallet signer contract

The recommended embedded-wallet path for non-crypto-native users is Web3Auth.
The SDK exposes `web3Wallet` to bootstrap a Web3Auth signer, and also exposes
`createSignerFromEip1193Provider(...)` for hosts that already own an EIP-1193
provider.

```ts
import { BuyerSDK, web3Wallet } from '@agroasys/sdk';

const buyerSDK = new BuyerSDK(config);
const buyerSigner = await web3Wallet.connect();

const request = await buyerSDK.createGaslessTradeExecutionRequest(payload, buyerSigner, {
  handoffId: 'handoff-from-cotsel-gateway',
  expiresAt: new Date(Date.now() + 15 * 60 * 1000),
});
```

Minimum provider capabilities required by the buyer flow:

- `request({ method: "eth_chainId" })` for network verification
- `request({ method: "eth_accounts" })` or `eth_requestAccounts` for signer resolution
- `request({ method: "eth_signTypedData_v4" })` for trade and USDC authorizations

Buyer and supplier wallets do not submit settlement transactions in the gasless
flow. They sign typed authorizations, then a trusted backend submits the package
through the relayer/gateway.

Deterministic compatibility harness:

```bash
pnpm --filter ./sdk run test -- --runTestsByPath tests/web3AuthSignerCompatibility.test.ts
```

The harness proves that an EIP-1193/embedded-wallet signer can pass through the
SDK lock flow and produce the typed authorizations expected by the gasless
settlement gateway.

## Functions

Call `preflightRuntime()` before an SDK instance enters service. Configure `expectedRuntimeRoles`.
The preflight verifies the chain, contract code, canonical USDC, active Oracle, treasury and payout receivers, administrator set, relayers, and quorum.
It returns explicit failure codes and does not convert a mismatch into a successful startup.

### BuyerSDK

| Method                                                                    | Description                                             |
| ------------------------------------------------------------------------- | ------------------------------------------------------- |
| `getAuthorizationNonce(address)`                                          | Retrieve the current typed-authorization nonce          |
| `getUSDCBalance(address)`                                                 | Check USDC balance                                      |
| `createGaslessTradeExecutionRequest(params, signer, input)`               | Build typed create-trade and USDC authorization package |
| `createGaslessUserActionExecutionRequest(action, tradeId, signer, input)` | Build typed dispute/refund/cancel/finalize package      |

### OracleSDK

| Method                                                       | Description                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `releaseFundsStage1(tradeId, signer)`                        | Release net supplier 60% plus logistics and fees after custody/document verification |
| `confirmInspectionAvailable(tradeId, windowSeconds, signer)` | Start an explicit 48- or 72-hour inspection-notice window                            |
| `finalizeAfterDisputeWindow(tradeId, signer)`                | Release final 40% after the notice deadline without a dispute                        |

### AdminSDK

| Method                                                         | Description                                            |
| -------------------------------------------------------------- | ------------------------------------------------------ |
| `pause(signer)`                                                | Pause normal protocol operations                       |
| `proposeUnpause(scope, tradeId, incidentRef, signer)`          | Propose scoped recovery with an incident reference     |
| `getUnpauseProposal()`                                         | Read the exact recovery proposal                       |
| `approveUnpause(proposalNonce, signer)`                        | Approve the reviewed scoped recovery proposal          |
| `cancelUnpauseProposal(proposalNonce, signer)`                 | Cancel the reviewed recovery proposal                  |
| `disableOracleEmergency(signer)`                               | Emergency disable oracle + pause                       |
| `pauseClaims(signer)`                                          | Pause treasury/partner claims                          |
| `proposeClaimsUnpause(incidentRef, signer)`                    | Propose quorum recovery of treasury/partner claims     |
| `claimTreasury(signer)`                                        | Sweep accrued treasury USDC with treasury/admin signer |
| `proposeTreasuryPayoutAddressUpdate(address, signer)`          | Propose treasury payout receiver update                |
| `approveTreasuryPayoutAddressUpdate(id, signer)`               | Approve payout receiver update proposal                |
| `executeTreasuryPayoutAddressUpdate(id, signer)`               | Execute approved payout receiver update                |
| `cancelExpiredTreasuryPayoutAddressUpdateProposal(id, signer)` | Cancel expired payout receiver proposal                |
| `proposeDisputeSolution(tradeId, status, signer)`              | Propose dispute resolution (`REFUND` or `RESOLVE`)     |
| `approveDisputeSolution(proposalId, signer)`                   | Approve dispute proposal                               |
| `cancelExpiredDisputeProposal(proposalId, signer)`             | Cancel expired dispute proposal                        |
| `proposeOracleUpdate(newOracle, signer)`                       | Propose oracle update                                  |
| `approveOracleUpdate(proposalId, signer)`                      | Approve oracle update                                  |
| `executeOracleUpdate(proposalId, signer)`                      | Execute approved oracle update                         |
| `cancelExpiredOracleUpdateProposal(proposalId, signer)`        | Cancel expired oracle-update proposal                  |
| `proposeAddAdmin(newAdmin, signer)`                            | Propose adding an administrator                        |
| `proposeRemoveAdmin(admin, signer)`                            | Propose removing an administrator                      |
| `proposeReplaceAdmin(current, replacement, signer)`            | Propose atomic administrator replacement               |
| `proposeApprovalThreshold(threshold, signer)`                  | Propose a quorum-threshold change                      |
| `proposeAddRelayer(relayer, signer)`                           | Propose authorizing a relayer                          |
| `proposeRemoveRelayer(relayer, signer)`                        | Propose revoking a relayer                             |
| `approveAdminChange(proposalId, signer)`                       | Approve an administrator, threshold, or relayer change |
| `executeAdminChange(proposalId, signer)`                       | Execute an approved change after the timelock          |
| `cancelAdminChangeProposal(proposalId, signer)`                | Cancel an expired change proposal                      |

## Auth ownership boundary

Production integrations should follow this boundary:

- Agroasys auth owns user identity
- Web3Auth provides the non-custodial embedded signer for buyer authorizations
- this SDK consumes the Web3Auth signer or another injected EIP-1193 signer
- Cotsel remains the settlement engine, not the identity root

## Testing

Integration tests require the `.env` values below. If required values are missing, the SDK integration suites are skipped.

```
pnpm run test:buyer
pnpm run test:oracle
pnpm run test:admin
```

## Environment Variables

Create a `.env` file at the project root:

```
# Network configuration
SETTLEMENT_RUNTIME=
RPC_URL=
RPC_FALLBACK_URLS=
CHAIN_ID=
EXPLORER_BASE_URL=

# Contract addresses
ESCROW_ADDRESS=
USDC_ADDRESS=

# Test wallets
BUYER_PRIVATE_KEY=
ORACLE_PRIVATE_KEY=
ADMIN1_PRIVATE_KEY=
ADMIN2_PRIVATE_KEY=

# Web3Auth wallet provider
CLIENT_ID=
WEB3AUTH_NETWORK=SAPPHIRE_DEVNET

```

## License

Licensed under Apache-2.0.
See the repository root `LICENSE` file.
