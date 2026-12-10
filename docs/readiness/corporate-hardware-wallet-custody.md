# Cotsel corporate hardware wallet custody

## A. Current-state assessment

This document states the custody policy for Cotsel governance hardware wallets. It is
public. Personal assignments, device inventory, addresses and verification status are
in the restricted custody record only. Do not add them here.

Each governance administrator holds a separate company Trezor Safe 3. Preserve an
initialized device and its existing accounts after independent verification. Treasury
and Deployer remain separate authorities. Track provisioning status in
[#642](https://github.com/Agroasys/Cotsel/issues/642) by reference to the restricted
record.

MetaMask Extension is the approved Cotsel Dash interface for the registered
Trezor accounts. Agroasys uses MetaMask Embedded Wallets for participants.
Oracle and relayer operations retain distinct AWS KMS keys and workload roles.

### Review baseline

The following source refs matched the remote default branches at review.

| Repository       | Ref                                                | Scope                                                                            |
| ---------------- | -------------------------------------------------- | -------------------------------------------------------------------------------- |
| Cotsel           | `main@46e4bdcf6aaf68604ac8fa5627deb735c5313353`    | Escrow, Auth, Gateway, Indexer, Treasury, deployment, custody and release policy |
| Cotsel.dash      | `main@b49a4a244450cb703563e0ff9c801189c1a41b1f`    | Browser signing, signer readiness, treasury workflow and rehearsal               |
| agroasys-backend | `develop@77e961704d2edd1d2cb0d66afb70e2a1049c21d8` | Platform session exchange, admin access and staging IAM bootstrap                |

| Classification                 | Finding                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Incorrect ownership assumption | The December proposal assigned the available devices to the wrong administrator roles. The owner directive corrects the assignment in the restricted custody record. Role numbers are neither device numbers nor a setup sequence. The September map was a staging-only exception and expired. Preserve both records.                                                                                                   |
| Documented policy              | Three independently held Admin devices, a separate Treasury device and separate deployment device are the current custody baseline. Treasury signing classification is open. The deployment account must have no runtime role. The newer shared-device proposal did not replace these requirements.                                                                                                                     |
| Implemented governance         | The constructor requires more admins than approvals, at least two approvals, unique nonzero admin addresses and separate runtime role addresses. The canonical Base Sepolia loader requires exactly three admins and two approvals. The generic mainnet loader permits other valid matrices. Apply the approved three/two baseline to the production release configuration and verify it in the release gate.           |
| Implemented custody boundaries | No physical device assignment is encoded in reviewed contract, deploy workflow, signer register or Dash. The numbered deployment variables supply public admin addresses. Auth manages application roles and signer bindings. Agroasys backend session exchange validates the platform user and current admin role. None of these surfaces can identify who holds a device or its backup from the address.              |
| Software defect                | Current main's gateway ABI encodes `proposeUnpause()` and `unpauseClaims()`. Current escrow expects scoped `proposeUnpause(scope, tradeId, incidentRef)` and governed approval. The custody ceremony does not exercise these routes. Align and test the paired recovery implementation under #641 before accepting that operational path.                                                                               |
| Operational gap                | Contract/admin SDK support administrator replacement, relayer membership and dispute governance. The current standard gateway/Dash direct-sign flow does not expose the complete procedures. Secure rotation and dispute operations need supported, approved paths before production acceptance.                                                                                                                        |
| Detection gap                  | Indexer ingests several relevant events including admin changes, governance epochs and treasury claims. The direct-sign monitor works from known gateway actions. No comprehensive finalized chain-to-intent join and alert for unmatched privileged activity was established in the reviewed source. Event ingestion alone does not provide that control.                                                              |
| Treasury workflow gap          | The sweep prepare route uses the governance binding and checks a positive available balance. It does not reserve or validate the approved sweep batch before signing. Treasury checks claim and token-transfer evidence against the batch after execution. Keep maker/checker, exact amounts and reconciliation controls.                                                                                               |
| Process overhead               | Prior instructions coupled permanent device setup to treasury/deployer decisions, a full deployment or a short staging expiry. Treat provisioning, signer activation, transaction execution and release acceptance as distinct stages. Dash's historical combined preflight checks four signer classes against one session. Scope exercises per role instead of giving one operator every permission simply to pass it. |
| Live evidence limits           | Verify people with corporate IAM or personnel records, then verify each complete address on its device. An owner directive establishes role ownership only. Independent verification of authenticity, firmware, addresses, backups, inventory location and canonical identity is required for each administrator. A GitHub identity does not prove any of these.                                                        |

Source records include [issue #642 and its history](https://github.com/Agroasys/Cotsel/issues/642),
the [expired staging exception](https://github.com/Agroasys/Cotsel/issues/642#issuecomment-6525297737),
the [superseded December proposal](https://github.com/Agroasys/Cotsel/issues/642#issuecomment-7454814090),
[ADR-0411](../adr/adr-0411-human-governance-direct-wallet-signing.md),
[escrow source](../../contracts/src/AgroasysEscrow.sol),
[deployment validation](../../contracts/scripts/lib/baseDeploymentConfig.ts),
[signer schema](../../auth/src/database/schema/003_operator_signer_two_person_activation.sql),
[gateway signing](../../gateway/src/core/governanceSigning.ts),
[indexer processing](../../indexer/src/main.ts),
[Dash signing](https://github.com/Agroasys/Cotsel.dash/blob/b49a4a244450cb703563e0ff9c801189c1a41b1f/src/lib/integrations/operator-wallet.ts),
and [platform identity exchange](https://github.com/Agroasys/agroasys-backend/blob/77e961704d2edd1d2cb0d66afb70e2a1049c21d8/src/modules/identity/session-exchange/session-exchange.service.ts).

### What was verified outside source

- The checked-in [Base Sepolia demo selection](../../integration/base-sepolia-demo-contract.json)
  records chain 84532, three admin addresses, threshold two and a deployment
  with `owner-authorized-test-only` status and `unattested` custody. Its role
  snapshot lists the same Treasury identity and payout receiver.
- The public explorer returned the demo's successful contract creation in
  block 53907534. Its deployed bytecode hash matches the manifest. The
  explorer used for this check did not mark the source verified. A subsequent
  Base RPC read at finalized block `0x40ffd05` matched the checked-in runtime
  code hash, three admin addresses, approval threshold of two, and governance
  epoch of one. Treat these as observations of the historical demo. Payout
  receiver control and current production readiness still require evidence.
  [Contract](https://base-sepolia.blockscout.com/address/0xE8787748547A6ce40287CDE678A58e385b65d069) and
  [creation receipt](https://base-sepolia.blockscout.com/tx/0x8e4e4f79f031baddb29faf077a29a0cf4c250e4b16e318b379081348210a3106).
- The latest visible deployment-evidence run attested a bundle and skipped
  prepare and verify jobs. Visible GitHub staging environment variables did
  not list the manual role addresses. Repository variables listed the Oracle
  and relayer address variable names. This is neither ECS task evidence nor
  proof of current effective IAM grants, AWS runtime addresses, deployed
  signer bindings or hardware custody. [Workflow run](https://github.com/Agroasys/Cotsel/actions/runs/46254002115).
- GitHub #642 remains open and Blocked. [Dash #58](https://github.com/Agroasys/Cotsel.dash/issues/58)
  and [#167](https://github.com/Agroasys/Cotsel.dash/issues/167) remain open.
  The May Rabby evidence applies to its historical action and environment.
  Unmerged recovery work does not establish default-branch or deployed
  recovery behavior.

## B. Corrected ownership architecture

The table lists the governance roles and their custody boundary. The restricted
custody record names the person who holds each role.

| Governance role | Company hardware and recovery boundary                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Admin 1         | Separate company device and independent backup. Independently verify the address and derivation before use.                    |
| Admin 2         | Separate company device and independent backup. Independently verify the address and derivation before use.                    |
| Admin 3         | Separate company device and independent backup. Independently verify the canonical account, address and derivation before use. |

The custody reviewer must not hold an administrator signing role. Under 2-of-3
governance, an administrator who verifies another administrator's device is not
independent.

For quorum actions the approved pair may be 1+2, 1+3 or 2+3. The contract checks
distinct admin addresses, rejects a repeat approval and applies action-specific
conditions including timelocks and epoch/expiry checks where applicable. The
three administrators have the same `onlyAdmin` privileges. An administrator
can independently pause the protocol, claims or one trade, or disable the
Oracle in an emergency. Governed recovery requires quorum. Owner authority
and technical review responsibilities are organizational assignments.

The records have separate lifecycles:

| Layer                               | Authority and term                                                                                                                |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1. Company asset                    | Asset register. Continue until documented retirement, replacement or return.                                                      |
| 2. Human custody assignment         | Account Owner appointment checked by IAM/personnel and independent custody review. Change on reassignment, departure or incident. |
| 3. Backup boundary                  | Private custodian control and approved recovery policy. Review on loss, compromise, transfer or recovery design change.           |
| 4. Blockchain account               | Public address, actual derivation path and evidence of hardware provenance. Retain a legitimate account until a rotation trigger. |
| 5. Organizational role              | Named person's corporate privilege and scope. Verify independently from address ownership.                                        |
| 6. Application signer authorization | Cotsel Auth binds the canonical account, address and approved action class. Other applications use their own authority.           |
| 7. Environment signer authorization | Apply the approved environment, chain, candidate target and policy. Revoke or time-bound the applicable permission.               |
| 8. On-chain authority               | Current contract state on an exact chain. Change with the authorized contract process.                                            |
| 9. Transaction authority            | One reviewed intent, permitted target and valid application preparation. Expiry limits workflow eligibility.                      |
| 10. Release acceptance              | Exact source, artifact, chain, contract, authority, environment and witness evidence. Renew affected proof after material change. |

Use the existing restricted corporate asset or custody record if available.
The Owner and Security should designate it before collecting inventory. Use
Auth for application bindings. Its schema records account, wallet address,
action class, environment, evidence, state and independent activation
principals. The reviewed schema does not put chain and contract scope on
each row. The gateway's configured runtime and transaction validation supply
those checks. Bind both layers in the approval evidence. If one environment
can serve multiple approved targets and policy cannot isolate a binding,
enforce the target in existing Gateway policy or binding scope before enabling
it. Do not create a parallel signer database.

Use an internal asset ID. Record identity and role, model, assignment/status,
authenticity and firmware evidence, backup check result, exact derivation path,
public address, account purpose, reviewer, authorization reference and history.
Keep environment, chain ID, target, actions and binding ID in the authorization
record. Preserve revocation history. Keep recovery words/shares, PINs,
passphrases, private keys, images, storage locations and unnecessary extended
public keys outside application and public records. A reviewer of a person's
custody entry must be independent of that person. Auth's proposer/approver
principal check is an additional control.

## C. Minimum persistent address inventory

| Account                               | Environment                                   | Quantity and trigger                                                                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Administrator governance              | Base Mainnet (8453)                           | One stable address per verified administrator, three in total. Derive or retain after production account policy approval. Keep disconnected from test applications.                                                               |
| Administrator governance              | Base Sepolia (84532)                          | At most one stable staging address per administrator for the approved hardware path, three when the complete official exercise requires them. Use the same physical devices and distinct signing keys from production by default. |
| Treasury identity and sweep authority | Each approved real escrow environment         | One distinct approved identity where deployment requires it. Separate device under current policy. Create after Finance, Protocol and Security classify the role.                                                                 |
| Treasury payout receiver              | Production; staging only as needed for parity | One approved destination when separated from the sweep authority. Evaluate a threshold-controlled contract receiver. Do not create a single-signer receiver just for tests.                                                       |
| Deployer                              | Each approved deployment environment          | Use a verified, segregated deployment account when an actual deployment is approved. Reuse an authorized existing account where appropriate. Keep limited gas and no ongoing runtime authority.                                   |
| Oracle and relayer                    | Approved runtime environments                 | Existing dedicated non-exportable KMS identities and workload roles. This decision creates no human device accounts for either.                                                                                                   |
| Development and CI                    | Local and mock                                | Deterministic or ephemeral test accounts with no corporate role. Never promote them into real roles.                                                                                                                              |

An approved Safe 3 can serve Base Sepolia and Base Mainnet with separate
derived accounts. The public address for the same EVM private key is usually
identical across networks. Balances, nonces and contract permissions belong
to each chain. Separate derived address keys reduce cross-environment key-use
exposure. A single device backup still recovers the keys derived from it.
An exception reusing the same exact staging and production key needs explicit
architecture and Security acceptance. Retain legitimate existing accounts
after checking derivation, custody, use, exposure and authorized scope.
[Ethereum accounts](https://ethereum.org/developers/docs/accounts/),
[Ethereum networks](https://ethereum.org/developers/docs/networks/) and
[Base chain IDs](https://docs.base.org/base-chain/api-reference/ethereum-json-rpc-api/eth_chainId).

### Designated early-stage payout receiver

The Admin 1 custodian keeps the existing Base #1 hardware account as Admin 1.
Agroasys owns the designated Base #2 receiver on Base Mainnet, chain ID 8453.
The restricted custody record names the receiver custodian. Record the
confirmed receiving address in the restricted custody record. Verify its address and actual derivation on the device.
Compare it with every privileged address in the approved deployment roster.
Both accounts share the device and recovery exposure. The separate Treasury
sweep authority remains in effect.

Required operating approval from Finance, Security, Protocol and the Account Owner:

- Receive settled Treasury assets on Base #2 on the expressly approved chain.
  Keep Admin 1, deployer, service, and immutable Treasury trigger privileges
  off Base #2. Follow approved Finance controls for withdrawals.
- Set the exposure limit at the lesser of the verified recoverable loss
  tolerance and the approved short-term operating requirement. Include current
  wallet assets, unsettled outgoing transfers and accrued amounts expected
  before the next controlled transfer. Finance proposes the valuation method
  and exact ceiling. The Account Owner and Security approve both before use.
- Require an independent Finance/Security reviewer to confirm public custody,
  address distinction, chain, exposure controls, transfer authority and
  recovery. Match finalized receipt and token transfer to the sweep batch
  before posting. Classify accrued fees, restricted amounts, revenue, and
  custody transfers in their proper ledger accounts.
- Review the decision before exceeding approved exposure, changing roles,
  increasing frequency or counterparties, or materially changing recovery or
  controls. Move to independently held Treasury custody or threshold protection
  before the exception no longer fits. A calendar review can reassess the
  decision without initializing hardware or replacing keys.
- On suspected backup compromise, treat both accounts as exposed. Freeze
  further routing through authorized controls. Use the remaining independent
  governance quorum to rotate Admin 1 and update the payout receiver. Resolve
  assets already at the receiver under the incident and Finance procedures.

The existing constructor starts the payout receiver at the immutable Treasury
identity. A receiver-only Base #2 therefore requires the existing governed
receiver change after deployment, or a separately reviewed constructor change
for a future deployment. The deployer stays independent. The existing receiver rotation provides a
quorum, timelock and execution record. Complete this rotation before releasing
the candidate for Treasury sweeps. Legacy cohorts also authorize admins to
trigger a sweep. The shared-device exception covers the receiver only.

### Treasury and deployer decision

Escrow accrues treasury proceeds against the immutable `treasuryAddress`.
`claimTreasury()` lets that address or an administrator trigger the full
available claim to `treasuryPayoutAddress`. The constructor initially sets
both to the same address. A governed proposal, quorum, timelock and execution
can change the receiver. The caller does not select the destination or amount
on each claim. Accounting batch allocations do not reserve the on-chain
balance. A claim can race with additional accruals. Treat a mismatch as an
exception and retain finalized receipt, claim event and transfer evidence.
[Escrow implementation](../../contracts/src/AgroasysEscrow.sol),
[sweep execution matcher](../../treasury/src/core/sweepExecutionMatcher.ts)
and [Treasury ADR-0412](../adr/adr-0412-treasury-revenue-controls-boundary.md).

If a single-signature receiver is approved, accumulated material USDC would
be spendable by that one signing key after settlement. Cotsel's receiver-change
quorum and off-chain sweep controls cannot restrict later transfers from the receiver.
The repository demo snapshot shows identical role addresses; production
accumulation, actual receiver control and custody are unconfirmed. Prefer
evaluating a distinct, independently governed threshold receiver for material
production revenue. A Safe is one compatible candidate because ERC-20
transfer can credit a contract address and the receiver need not invoke the
sweep. Finance and Security must choose owners, threshold, recovery, permitted
modules or allowances, operating cost and the downstream provider model.
Prove chain/address compatibility, gas, threshold execution, transfer/event
matching, internal ledger, Bridge/provider onboarding or source-wallet
constraints, reconciled handoff and emergency recovery before accepting it.
Disable initial sweeps until the intended receiver is verified. Retain
separate deployer custody and local constructor checks independently.
[Safe threshold model](https://docs.safe.global/advanced/smart-account-concepts)
and [Bridge treasury adapter boundary](../runbooks/bridge-treasury-adapter-boundary.md).

## D. Provisioning and operating procedures

The procedures are in the
[corporate hardware wallet provisioning runbook](../runbooks/corporate-hardware-wallet-provisioning.md).
It covers device verification, new-device setup, the recovery baseline, MetaMask
Extension pairing, the no-transaction connectivity check, signing, incident response,
offboarding and firmware maintenance.

## E. Monitoring requirement

On existing Indexer/Gateway infrastructure, join finalized
privileged events to expected action evidence by chain, contract and hash.
Include admin changes, epoch/quorum, Oracle and relayer changes, pause and
recovery, disputes, payout changes and treasury sweeps. Assess callers and
approved emergency exceptions, deduplicate events, retain reorg state and
route unmatched activity to Operations and Security. Recheck authority and
recipient after any change. Reuse existing audit and alerts before adding
infrastructure.

## F. Repository and policy corrections

| Surface                                                                                                                                                                      | Correction and disposition                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cotsel #642 and Dash #58                                                                                                                                                     | Append superseding role clarification. Keep previous comments and approval history. Keep binding Treasury/Deployer policy and incomplete activation status. Record restricted evidence references rather than personnel data or addresses publicly.                                                                                                |
| [Gateway custody runbook](../runbooks/gateway-governance-signer-custody.md) and [deploy runbook](../runbooks/base-sepolia-contract-deploy-verify.md)                         | Keep device assignments out of public runbooks, split corporate provisioning from complete activation, preserve separate role custody, require approved transport for exact deployment. Remove a generic Ledger command from the Trezor operating path.                                                                                            |
| [ADR-0411](../adr/adr-0411-human-governance-direct-wallet-signing.md) and [programmability runbook](../runbooks/programmability-governance.md)                               | Retain direct human signing. Update contract claims recovery terminology and flag the gateway dependency. Remove the obsolete queued-governance wording. Any material custody architecture change requires the ADR's independent review and renewed acceptance.                                                                                    |
| [Generated issue route](cotsel-production-readiness-issue-route-contract.json) and [readiness tests](../../scripts/readiness/cotsel-production-readiness-contracts.test.mjs) | Encode separation of individual provisioning, permanent custody validity and temporary activation, while retaining Treasury/Deployer policy and positive/negative evidence requirements.                                                                                                                                                           |
| Dash `docs/runbooks/base-sepolia-operator-rehearsal.md`                                                                                                                      | Replace historical test addresses and environment examples with approved inputs. Record the custodian map only in the restricted custody record. Record per-operator scope and exact-candidate evidence. The local script adds a read-only governance preflight for each operator. Review and verify it on the connected candidate under #58/#167. |
| `gateway/src/core/governanceSigning.ts`, core routes, SDK and Dash                                                                                                           | Align scoped recovery and protected approval with the reviewed #641 work. Confirm the ABI, policy and exact candidate. Provide supported admin rotation and dispute procedures or block those release claims.                                                                                                                                      |
| `gateway/src/routes/governanceCorePrepareRoutes.ts`, `gateway/src/routes/treasury.ts`, `treasury/src/core/sweepExecutionMatcher.ts`, Dash #43                                | Bind execution preparation to the independently approved batch, destination, expected claim and dedicated role. Preserve current canonical receipt and token transfer verification. Handle accrual changes and uncertain outcomes. Review Treasury receiver compatibility under #656/#657.                                                         |
| `.github/workflows/contract-deploy.yml`, `contracts/scripts/lib/baseDeploymentConfig.ts`, release checklist                                                                  | Preserve no deployment runtime role and exact three/two for intended cohorts. Before activation, record a reviewed role-to-address map, repo/environment variable placement, on-chain roles and immutable candidate. The variables carry addresses only.                                                                                           |
| Indexer event processors, gateway audit and release policy                                                                                                                   | Add the finalized chain-to-intent correlation and incident path through existing systems. Validate detection of unexpected direct on-chain actions before production.                                                                                                                                                                              |
| Agroasys backend identity and IAM                                                                                                                                            | Preserve trusted session exchange, independent canonical human identities and dedicated managed signing. Confirm receiving profiles and effective IAM policies against deployed records under #649/#795. Current source needs no hardware device ownership code.                                                                                   |

## G. Minimum acceptance evidence

Each release that uses corporate hardware custody needs this evidence. Record the
evidence in the restricted custody record and link it from the release evidence.

| Evidence                       | Minimum verification                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Constructor and deployment     | Duplicate or overlapping roles rejected, zero and placeholder identities rejected by configuration/custody review, two admins/two approvals rejected, chain and approved source/bytecode/role matrix checked, deployer has no runtime authority.                               |
| Auth and transaction policy    | Identity, exact signer and active binding, separate reviewer, wrong network/target/action, revoked access, expired prepare, altered data/value/nonce and replay rejected at appropriate layers. Verify separately that valid out-of-band transactions remain visible on chain. |
| Treasury and managed signing   | Approved batch and configured receiver, exact receipt/event/transfer and finality, amount/retry/reorg exceptions, different finance actors, distinct Oracle/relayer effective credentials, and managed signing denied for human custody.                                       |
| Operational and hardware proof | Independent verification of existing custody, full address and derivation evidence, supported display and negative account/network selection, independent signing, two unaffected admins, verified backup, scoped emergency recovery, rotation and offboarding.                |
| Monitoring and acceptance      | Finalized unmatched governance event alert with identity and cohort, reorg behavior, escalation and resolution evidence. Record candidate, chain, contract, account references and acceptance owners.                                                                          |

The [owner decision in #642](https://github.com/Agroasys/Cotsel/issues/642#issuecomment-7455357130)
authorizes individual provisioning subject to independent Security approval. Record
the reviewer and witnesses in the restricted custody record.

## H. Security assessment

- **Hardware protection** keeps private keys on the signing device during
  normal use. An approved backup can recover the same keys. Device possession,
  backup exposure and phishing remain different risks.
- **Account separation** provides distinct keys and addresses per purpose.
  Shared recovery material creates a shared compromise boundary. Geographic
  backup separation and independent control matter at least as much as account
  labels. Splitting one backup into shares does not create a second independent
  administrator.
- **Human separation** prevents a single person from controlling multiple
  independent governance identities. On-chain quorum enforces approved
  addresses. It cannot prove physical devices or humans.
- **Application enforcement** binds authenticated actor, active signer and
  prepared intent. On-chain authority survives an application revocation.
  Preparation expiry does not invalidate an otherwise valid chain transaction.
  Monitoring and supported contract rotation remain necessary.
- **Network separation** uses chain-aware transactions and verified targets.
  EIP-155 addresses classic cross-chain transaction replay. EIP-712 provides
  typed-domain separation and leaves replay policy to applications. The
  escrow's signed authorization domain includes chain ID and verifying contract.
  Keep method-specific nonce/deadline and replay tests. Neither standard
  protects a compromised account or authorizes a suspicious transaction.
  [EIP-155](https://eips.ethereum.org/EIPS/eip-155) and
  [EIP-712](https://eips.ethereum.org/EIPS/eip-712).
- **Financial custody** depends on who can spend from the receiver after a
  sweep. Maker/checker and quorum reduce unauthorized actions upstream.
  Threshold receiver custody reduces downstream single-key exposure where
  compatible. Each layer needs its own acceptance.

This assessment authorizes no funding, contract execution, signer activation,
provider change or device reset. Physical evidence and production acceptance
remain with the custodians and independent accountable functions.
