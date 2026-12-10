# Operator Signer Authority Program

> **Current boundary (2026-09-12):** Signer authority is separate from the
> durable admin role. A privileged action requires an explicit active binding
> for the exact account, wallet, action class, and environment. Wildcard signer
> authority is forbidden. For the operational procedure, see
> [`auth-admin-provisioning.md`](./auth-admin-provisioning.md).

## Purpose

Lock the implementation target for operator signer authority across `Cotsel` and `Cotsel-Dash`.

This note is not a replacement for:

- [`docs/adr/adr-0411-human-governance-direct-wallet-signing.md`](../adr/adr-0411-human-governance-direct-wallet-signing.md)
- [`docs/adr/adr-0412-treasury-revenue-controls-boundary.md`](../adr/adr-0412-treasury-revenue-controls-boundary.md)

It exists to freeze the historical baseline and the completed Cotsel runtime truth
for the operator signer hardening program, including the signer-policy tail for
Cotsel#483, Cotsel#484, and Cotsel#485.

## Current Source State

### 1. Session access remains the operator identity boundary

- `auth` is still the authoritative session service.
- Production intent remains trusted upstream session exchange, not wallet-first operator login.
- `gateway` still resolves bearer sessions from `auth` and maps auth role `admin` into gateway operator roles.
- Trusted admin session exchange does not by itself manufacture signer authority. Session access and signer authority are distinct backend decisions.

Relevant runtime surfaces:

- `auth/src/api/sessionController.ts`
- `auth/src/core/sessionService.ts`
- `auth/src/database/queries.ts`
- `gateway/src/core/authSessionClient.ts`
- `gateway/src/middleware/auth.ts`

### 2. Operator capabilities and signer bindings are backend-managed session truth

- `auth/session` now emits both operator capabilities and approved signer bindings.
- `gateway` does not broaden missing capability data into full operator power.
- A durable admin profile receives the operator capability set, but no signer
  authorization is derived from that role.
- Signer authority is explicitly resolved from backend-managed signer bindings by:
  - operator account
  - wallet address
  - action class
  - environment

Relevant runtime surfaces:

- `auth/src/api/sessionController.ts`
- `auth/src/database/queries/sessions.ts`
- `auth/src/core/operatorSignerStore.ts`
- `auth/src/database/schema/002_operator_signer_register.sql`
- `gateway/src/core/authSessionClient.ts`
- `gateway/src/middleware/auth.ts`

### 2.1 Cotsel#489 staging provisioning flow

Use admin-control routes for staging rehearsal provisioning. Manual SQL was used once to unblock the first staging diagnosis, but it is not the production process and must not be repeated as the normal path.

Required admin-control calls:

1. `POST /admin/profiles/provision`, then a two-person admin grant
   - provision `accountId` (for example `demo-admin-001`) with a non-admin
     `role` and `walletAddress`: the address verified on the named custodian's
     hardware device
   - one human proposes `POST /admin/authority-changes/propose` with
     `change: "grant"` for the same account and environment; a second human
     approves it (see [auth admin provisioning](auth-admin-provisioning.md))
2. `POST /admin/signers/provision`
   - `accountId`: same rehearsal operator account
   - `walletAddress`: the same hardware-wallet address
   - `actionClass`: `governance`
   - `environment`: the exact gateway signer environment, for example `staging`
   - `custodianName`, `approvingAuthority`, `approvedAt`, and `approvalTicket`:
     exact approved custody evidence

The signer binding table columns used by the current schema are `account_id`,
`wallet_address`, `action_class`, `environment`, `custodian_name`,
`approving_authority`, `approved_at`, `approval_ticket`, `notes`, `active`,
`created_by`, `created_at`, `updated_at`, `revoked_at`, `revoked_by`, and
`revoked_reason`.

### 2.2 Dashboard operator session script base URL

For legacy wallet-login smoke checks only, `scripts/dashboard-operator-session.mjs` now supports both auth base styles:

- direct auth container base: `DASHBOARD_SMOKE_AUTH_BASE_URL=http://127.0.0.1:3005`
- routed public auth base: `DASHBOARD_SMOKE_AUTH_BASE_URL=https://cotsel.sys.agroasys.com/api/auth/v1`

If `/challenge` returns `404`, the script tries the alternate direct/routed path and reports every attempted challenge URL with status and a safe response-body preview. It writes the session artifact only after challenge, login, and `/session` validation succeed, so a failed login does not overwrite a previously valid `COTSEL_SESSION_ID` artifact with empty output.

### 2.4 Failure meanings

- `FORBIDDEN Operator capability 'governance:write' is required`: the session may be admin, but backend capability truth does not grant governance write authority.
- `SIGNER_NOT_AUTHORIZED`: the session has the governance capability, but the requested signer wallet is not actively approved for action class `governance` in the gateway signer environment.
- `disabled_or_not_allowlisted`: the session has capability truth, but gateway mutation enablement or write allowlist posture blocks writes before action-specific signer policy.

### 3. Governance direct-sign requires an approved governance signer wallet

- Human governance uses `prepare -> wallet sign/broadcast -> confirm -> verify/monitor`.
- Governance prepare and confirm both require an approved signer binding for action class `governance`.
- Human queue-style governance POST routes are retired and fail closed.
- Prepared governance payloads are bound to the expected signer wallet, and confirm verifies the same signer wallet against the observed chain transaction.
- A successful prepare-only staging response has this proof shape:
  - `success: true`
  - `data.status: prepared`
  - `data.category: pause`
  - `data.signing.chainId: 84532`
  - `data.signing.contractAddress`: the release's verified canonical address
  - `data.signing.contractMethod: pause`
  - `data.signing.txRequest.data: 0x8456cb59`
  - `data.signing.signerWallet`: the exact registered hardware-wallet address
  - `data.signing.preparedPayloadHash`: non-empty hash
  - no broadcast or execution step

Relevant runtime surfaces:

- `gateway/src/routes/governanceDirectSignMutations.ts`
- `gateway/src/routes/governanceCorePrepareRoutes.ts`
- `gateway/src/core/governanceMutationService.ts`
- `gateway/src/core/governanceStore.ts`
- `gateway/tests/governanceDirectSignService.test.ts`

### 4. Treasury has an explicit session-only vs signer-required policy

- Treasury preparatory actions remain session/capability/write-posture controlled.
- Treasury close-, approval-, and execution-sensitive actions require explicit signer bindings.
- Treasury signer policy is carried into downstream metadata and gateway audit records.
- Governance and treasury signer evidence now use the same core fields:
  operator account/user/session identity, request/correlation IDs where
  available, action class, signer environment, signer binding ID, approved
  binding wallet, actual signer wallet where known, signer policy result,
  policy reason, and break-glass context.

Relevant runtime surfaces:

- `gateway/src/routes/treasury.ts`
- `gateway/src/core/treasuryWorkflowService.ts`
- `gateway/tests/signerPolicyCoverage.test.ts`
- `docs/adr/adr-0412-treasury-revenue-controls-boundary.md`

Future governance, treasury, or emergency signer-required route additions must
extend the centralized signer policy path and update
`gateway/tests/signerPolicyCoverage.test.ts`. A privileged route that bypasses
`requireAuthorizedSignerBinding` is a security regression, even if it still has
operator session or write-allowlist checks.

### 5. Break-glass admin posture is not ordinary signer posture

Break-glass elevation can make a session effective-admin for emergency-safe
operator access, but it does not silently inherit normal governance or treasury
signing authority. Gateway signer policy restricts ordinary signer-required
action classes while `auth` reports `breakGlass.active = true`.

Restricted under break-glass:

- `governance`
- `treasury_approve`
- `treasury_execute`
- `treasury_close`
- `compliance_sensitive`

Allowed under break-glass only by explicit backend policy:

- `emergency_admin`, and only when the account also has an active
  `emergency_admin` signer binding for the active signer environment. Outside an
  active break-glass session, `emergency_admin` is restricted even if such a
  binding exists.

Runtime evidence for privileged actions must mark whether break-glass was
active, why it was active, when it expires, which signer policy result was
applied, which review status applies, and which approved binding was used. A
reviewer should never need to infer whether a privileged signer action came from
normal durable admin posture or incident posture.

Gateway-auth contracts require the review status to be present on every
break-glass session context. Missing or unknown review status is treated as an
invalid upstream auth payload and is rejected fail-closed.

## Historical Baseline Before Signer Hardening

### 1. Historical authoritative session model

- Session auth is the authoritative operator identity/access boundary.
- `auth` remains the Cotsel session service.
- Production intent is trusted upstream session exchange, not wallet-first login.
- `gateway` resolves bearer sessions from `auth` and maps auth role `admin` to gateway operator roles.
- Wallet connection alone does not create operator authority.

Relevant runtime surfaces:

- `auth/src/api/sessionController.ts`
- `auth/src/core/sessionService.ts`
- `gateway/src/core/authSessionClient.ts`
- `gateway/src/middleware/auth.ts`

### 2. Historical signer model

- Governance already has a real `prepare -> wallet sign/broadcast -> confirm -> verify/monitor` backend path.
- Governance signer verification was anchored to the wallet bound to the authenticated admin session.
- There is no explicit backend-managed operator signer authorization model that answers:
  - which wallet is approved
  - for which action class
  - in which environment
- Treasury signer posture is inconsistent. Some sensitive actions require a wallet-bound session; others do not.
- `Cotsel-Dash` already distinguishes session access from signing readiness in UI/state, but that is not the same as backend-enforced signer authority.

Relevant runtime surfaces:

- `gateway/src/core/governanceMutationService.ts`
- `gateway/src/routes/governanceMutations.ts`
- `gateway/src/routes/treasury.ts`
- `Cotsel-Dash/src/lib/api/auth-session.ts`
- `Cotsel-Dash/src/pages/Governance.tsx`

### 3. Privileged actions that already required wallet-bound behavior

Historical backend wallet-bound enforcement existed for:

- governance direct-sign preparation
- governance direct-sign confirmation
- queued governance approval/cancel preflight checks that inspect approver wallet identity
- treasury sweep-batch approval
- treasury execution match
- treasury sweep-batch close

Relevant runtime surfaces:

- `gateway/src/routes/governanceMutations.ts`
- `gateway/src/routes/treasury.ts`

### 4. Privileged actions that did not require wallet-bound behavior and needed explicit policy review

Historical backend session/capability/write-allowlist gating existed without signer enforcement for:

- treasury accounting-period close request
- treasury accounting-period close
- treasury sweep-batch approval request
- treasury external handoff recording
- treasury realization creation
- compliance mutation/control actions

These are not automatically all signer-required, but they must be deliberately classified and can no longer remain in an accidental mixed state.

Relevant runtime surfaces:

- `gateway/src/routes/treasury.ts`
- `gateway/src/routes/compliance.ts`
- `gateway/src/core/treasuryWorkflowService.ts`

### 5. Historical operator wallet path in Dash

- Connected-mode wallet usage currently flows through `src/lib/integrations/web3layer-sdk.ts`.
- That adapter imports `@agroasys/sdk/buyer` and expects `BuyerSDK` plus `createSignerFromEip1193Provider`.
- The SDK also exposes the Web3Auth-backed `web3Wallet` helper for non-crypto-native buyer signer bootstrap.
- Session bootstrap prefers platform session exchange when configured, but falls back to a legacy wallet-signed admin bootstrap path when it is not.

Relevant runtime surfaces:

- `Cotsel-Dash/src/lib/integrations/web3layer-sdk.ts`
- `Cotsel-Dash/src/lib/api/auth-session.ts`
- `sdk/src/wallet/eip1193.ts`
- `sdk/src/wallet/wallet-provider.ts`

### 6. Suitability of the historical wallet path for the target operator model

The current wallet path is not yet suitable as the final internal-operator signer model.

Reasons:

- it is transitional
- it is legacy-shaped
- it is not a dedicated external operator wallet connector
- it is too close to an embedded-wallet compatibility path
- it does not by itself prove backend signer authorization truth

### 7. Runtime surfaces that already hint at signer truth but do not fully enforce it

- trusted wallet/account linkage in `auth`
- gateway global write allowlist
- treasury capability partitions in `gateway`
- governance prepared signer wallet and post-broadcast verification
- platform signing readiness shape in `Cotsel-Dash`
- UI separation of session access vs signing readiness in `Cotsel-Dash`

These are useful building blocks, but they do not yet form an explicit backend-approved operator signer model.

## Target End-State

The target professional model is:

- session auth remains the identity/access boundary for the dashboard
- backend remains the source of role and signer authorization truth
- session exchange or admin session issuance must not silently expand into full operator capability or signer authority without explicit backend provisioning
- sensitive actions require step-up signing through an approved external wallet
- the approved signer wallet is explicitly bound to an operator identity
- signer authorization is action-class-aware
- signer authorization is environment-scoped
- governance is the first complete reference implementation
- treasury and other sensitive operator actions are classified deliberately as either session-only or signer-required
- MetaMask Extension is the approved corporate signing interface. Connect the registered Trezor account through the official hardware wallet flow.
- Verify physical custody and supported device behavior using the [corporate hardware wallet custody runbook](../readiness/corporate-hardware-wallet-custody.md).
- transitional/legacy operator signing paths must not remain a competing trust model once the hardened path is complete
- audit evidence must show operator identity, signer wallet, policy decision, action class, environment, and execution artifact

## Architecture Correction Check

The implementation must preserve two distinct backend decisions:

1. Session access authority
   `auth` and trusted upstream session exchange decide whether the operator can enter the dashboard and under which internal account/role context.
2. Signer authority
   `auth`-managed capability and signer-binding truth, consumed by `gateway`, decide whether the connected wallet is approved to sign a privileged action class in the current environment.

Implications:

- a connected wallet is a signing instrument, not an identity system
- a trusted admin session must not, by itself, auto-grant signer authority
- governance/treasury/compliance-sensitive routes must check backend signer truth explicitly
- `Cotsel-Dash` operator wallet work must remain downstream of this backend authority model, not define it

## Non-Goals

This program must not:

- replace session auth with wallet auth
- treat wallet connection as role truth
- build a second operator identity system
- redesign buyer or participant wallet flows
- redesign settlement contracts for a dashboard/operator signing problem
- over-harden every treasury click without policy justification
- preserve stale transition paths as if they were production truth

## Implementation Order

The execution order for this program is:

1. freeze baseline and issue structure
2. introduce backend signer authorization truth
3. align capability truth and session payload behavior
4. harden governance against the new signer model
5. classify treasury actions by signer policy
6. enforce treasury signer policy in backend
7. replace the operator wallet connector in `Cotsel-Dash`
8. align governance UX to the hardened model
9. align treasury UX to the hardened model
10. review compliance and other privileged mutation surfaces
11. encode break-glass signer policy
12. harden audit/observability evidence
13. finish cleanup, validation, and PR hygiene

## Treasury Action Policy Matrix

This matrix is the Batch 4 policy decision for the current treasury mutation surface.

### Session-only operator actions

- `POST /treasury/accounting-periods`
  Reason: period creation is preparatory workflow state, not a final approval or execution attestation.
- `POST /treasury/sweep-batches`
  Reason: batch creation is preparatory and does not finalize sensitive treasury state.
- `POST /treasury/sweep-batches/:batchId/entries`
  Reason: entry allocation is an internal preparation step that remains subject to later approval and close controls.

### Signer-required privileged actions

- `POST /treasury/accounting-periods/:periodId/request-close`
  Signer class: `treasury_close`
  Reason: requesting close is a sensitive attestation that the period is ready to enter close control.
- `POST /treasury/accounting-periods/:periodId/close`
  Signer class: `treasury_close`
  Reason: closing a period finalizes sensitive accounting state.
- `POST /treasury/sweep-batches/:batchId/request-approval`
  Signer class: `treasury_approve`
  Reason: moving a batch into approval posture is a privileged approval step, not simple preparation.
- `POST /treasury/sweep-batches/:batchId/approve`
  Signer class: `treasury_approve`
  Reason: approval is a direct privileged control decision.
- `POST /treasury/sweep-batches/:batchId/match-execution`
  Signer class: `treasury_execute`
  Reason: execution matching attests that sensitive on-chain sweep evidence matches treasury state.
- `POST /treasury/sweep-batches/:batchId/external-handoff`
  Signer class: `treasury_execute`
  Reason: partner-handoff recording is an execution-stage attestation with external control significance.
- `POST /treasury/sweep-batches/:batchId/close`
  Signer class: `treasury_close`
  Reason: closing a batch finalizes a sensitive treasury workflow stage.
- `POST /treasury/entries/:entryId/realizations`
  Signer class: `treasury_close`
  Reason: realization creation finalizes revenue recognition state and must not remain session-only.
