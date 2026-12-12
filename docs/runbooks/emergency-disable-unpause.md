# Emergency Disable / Unpause Runbook

## Purpose

Operational playbook for emergency stop and controlled recovery path.

Automation-governance source of truth:

- `docs/runbooks/programmability-governance.md`

Signer custody source of truth:

- `docs/runbooks/gateway-governance-signer-custody.md`

## Preconditions

- Incident severity confirmed (security or correctness risk).
- Admin quorum availability confirmed.
- Incident channel and audit recording active.

## Commands

- Contract interactions must be executed through approved admin tooling and governance flow.
- Do not execute ad-hoc scripts outside approved signer path.
- Emergency disable may use break-glass admin access only for emergency-safe
  operator access. Ordinary governance and treasury signer action classes remain
  blocked under break-glass unless an explicit `emergency_admin` signer binding
  exists under the custody and evidence rules in
  `docs/runbooks/gateway-governance-signer-custody.md`.

## Expected outputs

- Emergency disable action emits audit events.
- Unpause requires quorum/governance sequence, not a single-key shortcut.

## Candidate recovery identity

Use these steps only with the independently accepted #641 contract and matching SDK version 3.
The implementation candidate does not authorize deployment or recovery.

1. Read the active proposal from the verified contract.
2. Review its scope, trade, incident, epoch, lifetime and `proposalNonce`.
3. Prepare approval with that exact nonce.
4. Reject a changed or expired proposal.
5. Record the executed transaction and retained incident evidence.

Do not fetch another proposal automatically after rejection.
Use the exact nonce when cancelling an expired proposal.
An existing non-upgradeable deployment retains its previous behavior.
Follow [ADR 0641](../adr/adr-0641-bound-unpause-recovery.md) for the candidate compatibility boundary.

## Common failure patterns

- Attempting recovery before root cause containment.
- Partial recovery without oracle reactivation governance.

## First 15 Minutes Checklist

- Execute `docs/incidents/first-15-minutes-checklist.md`.
- Confirm containment actions are complete before any recovery action.
- Verify reconciliation drift is stable before unpause proposal execution.

## Rollback / backout

1. Keep protocol paused if verification is incomplete.
2. Re-run reconciliation to verify state consistency before unpause.
3. Resume only after governance approvals are finalized.
4. Rotate or revoke any temporary break-glass signer session before reopening normal execution.

## Escalation criteria

- Suspected key compromise.
- Unexpected privileged-path behavior.
- Any mismatch between governance events and expected admin quorum.
- Any automation path that cannot be correlated to an approved change record or incident ticket.
