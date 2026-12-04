# ADR 0641: Bind recovery approval to one unpause proposal

Status: Implementation candidate; independent Protocol and Security review pending.

## Scope

This decision addresses Cotsel issue #641. It applies to contract recovery,
SDK signing and gateway preparation. It does not authorize deployment or issue closure.

## Problem

The previous no-argument approval could execute against a replacement proposal.
The contract also permitted approval after the proposal lifetime.
Gateway preparation used obsolete recovery function signatures.

## Decision

Each proposal receives a monotonically increasing `proposalNonce`.
Cancellation does not reset the counter. The proposal getter returns the nonce
with its scope, trade, incident and governance epoch in one response.

`approveUnpause(expectedProposalNonce)` and
`cancelUnpauseProposal(expectedProposalNonce)` reject a different active proposal.
The candidate exposes no no-argument fallback for either operation.

Approval requires the current governance epoch and an unexpired proposal.
Approval at `createdAt + GOVERNANCE_PROPOSAL_TTL` remains valid.
Approval after that timestamp fails. Expired proposals remain cancellable.

The gateway binds scope, trade, incident and proposal nonce to its signing payload,
intent identity and durable audit evidence. It revalidates before wallet handoff.
Claims recovery prepares a claims-scoped proposal and requires independent approval.
Trade zero is valid. Reconciliation recovery requirements remain unchanged.

SDK version 3 requires the reviewed proposal nonce explicitly. Callers must not
fetch a replacement automatically after an approval fails.

## Enforcement boundary

The contract enforces proposal identity, membership epoch, lifetime and quorum.
Gateway evidence checks do not establish contract-wide reconciliation enforcement.
An already broadcast transaction cannot be stopped by gateway confirmation.
The shorter gateway preparation deadline remains an off-chain policy.

## Compatibility and rollout

This change creates new bytecode and a breaking recovery ABI.
An existing non-upgradeable deployment does not receive these repairs.
Do not point the new gateway or SDK at an older contract.

Compile with the pinned toolchain. Run `pnpm --filter ./contracts run sync:consumers`
to regenerate the SDK bindings, indexer artifact and Foundry mirror.
Retain the existing bytecode-size limits and deployment-provenance checks.

Deployment requires a reviewed candidate, contract verification and consumer identity updates.
Use the contract-cohort rollback procedure for existing funds.
Keep historical deployment records and accepted contract identities unchanged.

## Verification

Retain regressions for expiry and replaced approvals from the previous implementation.
Test stale cancellations, repeated incident references, membership changes and legacy selectors.
Execute real gateway-generated calldata against the local contract.
Run SDK, gateway, contract, database, ABI and Foundry checks on the combined candidate.
Named-custodian exercises and release-specific acceptance remain outstanding.
