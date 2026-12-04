# ADR 0647: Revocable reconciliation clearance at execution

Status: **Proposed for Protocol and Security review. Not implemented or deployment-approved.**

Audience: Protocol, Security, contract and Gateway reviewers, Finance, Operations, and Release.
Scope: The execution boundary for trade-scoped reconciliation recovery under issue #641.
Prerequisite: Review [ADR 0641](adr-0641-bound-unpause-recovery.md) and the existing signed evidence verifier.
Outcome: Select a reviewable enforcement design before preparing another contract candidate.

## Current boundary

The candidate at `6911d20710ba67215bfc967c766c6e7e9b37c508` binds approvals to a proposal nonce, governance epoch, scope, trade, and incident.
The contract also enforces proposal expiry and administrator quorum.
The Gateway verifies signed reconciliation evidence before wallet handoff.
The contract cannot read that evidence or a later database clearance change.

The shared verifier accepts normal governance when fresh signed evidence establishes no reconciliation containment.
Otherwise, the verifier requires incident-specific clearance and verified findings from signed runs.
The verifier cannot prove that no newer signed run exists.
Its freshness bound remains an operational dependency.

The proposed design adds an on-chain reconciliation restriction and revocable evidence commitment.
It preserves immediate protective action and independent recovery approval.
The contract enforces recorded authority and state; administrators remain responsible for evaluating the committed evidence.

## Assets, actors, and authority

The protected assets are escrow funds, protective restrictions, reconciliation evidence, and administrator authority.
Existing administrators retain protective authority and the current recovery quorum.
The reconciliation service supplies evidence but receives no new administrator key or recovery power.
The Gateway prepares transactions; administrators sign them directly.

The release profile appoints `czpyioe` for Protocol and `astton` for Finance, Operations, and Release.
That appointment does not approve this design or any recovery transaction.
GitHub identities do not establish on-chain administrator addresses or key custody.

## Proposed contract state

Use a monotonically increasing protection generation for each recoverable scope and trade.
Never reset or reuse a generation after recovery.
Each successful protective transition advances the affected generation and invalidates earlier recovery approvals.
Protective action must also succeed when the relevant restriction already exists.

For each trade, retain a reconciliation restriction independently from the generic trade-pause flag.
An administrator's reconciliation-containment transaction sets both restrictions atomically.
The transaction records the incident reference and advances the protection generation.
No caller-supplied reason on an unpause proposal can bypass an active reconciliation restriction.

Maintain a rolling commitment to all containment entries in the current episode.
Each entry commits to the previous commitment, trade, incident reference, episode identity, and new protection generation.
Each additional incident or repeated containment advances the generation and commitment.
Do not overwrite one active incident with another incident's reference.

Emit the entries needed to reconstruct and review the complete ordered commitment.
A recovery proposal must cover that exact commitment and every unresolved incident represented by it.
The commitment proves which entries were registered; it does not prove that every external incident was registered.
Avoid contract loops over an unbounded incident list.

## Clearance certificate and recovery proposal

A clearance certificate commits to these reviewed facts:

| Fact                 | Required binding                                                |
| -------------------- | --------------------------------------------------------------- |
| Domain               | Version, chain ID, and escrow contract address                  |
| Recovery target      | Scope, trade ID, and containment episode identity               |
| Registered incidents | Complete current episode commitment                             |
| Current authority    | Governance epoch and protection generation                      |
| Evidence             | Canonical evidence-bundle digest and verification-policy digest |
| Time                 | Evidence freshness policy and certificate expiry                |
| Proposal             | Exact proposal nonce                                            |

Define the canonical encoding and hash domain before implementation.
Do not hash ambiguous concatenated strings or unsigned row copies.
Retain the underlying signed evidence and trusted-key identities in the recovery record.
The evidence-bundle digest must cover every registered incident, its findings, clearing runs, and the reviewed freshness context.

Embed the certificate in one immutable recovery proposal.
Each distinct administrator approval endorses that exact proposal and certificate.
The existing quorum supplies the endorsement; this design does not introduce a separate signing service or automatic clearance authority.
The final valid approval consumes the certificate and executes the scoped recovery atomically.
Consumption does not authorize later recovery or cohort intake.

Changing the evidence, certificate, incident coverage, target, or expiry requires a new proposal nonce and new approvals.
Changing membership or threshold invalidates the previous governance epoch.
Removed administrators cannot approve or revoke under their former authority.

## Execution rules

Require these conditions at proposal creation, each approval, and final execution:

- The caller has the required current administrator authority.
- The proposal nonce, governance epoch, target, and protection generation match current state.
- The proposal remains active and unexpired.
- An active reconciliation restriction has the exact required certificate and current incident commitment.
- The certificate remains unexpired and unconsumed.
- Final execution has approvals from the current distinct-administrator quorum.

Preserve the proposal boundary in ADR 0641: its exact expiry timestamp remains valid.
For the proposed certificate, require `block.timestamp < certificateExpiresAt`.
Require the certificate deadline to precede or equal the proposal deadline.
Protocol and Security must approve the maximum evidence age and certificate lifetime before implementation.
An expired certificate requires a new proposal and fresh review.

An administrator can revoke a pending clearance through a protective transaction.
Revocation advances the generation, preserves the reconciliation restriction, and sets the relevant trade pause.
Revocation succeeds even when the trade is already paused or the proposal has expired.
One administrator can protect funds; one administrator cannot recover funds.

An unrelated pause still uses normal recovery governance when no reconciliation restriction exists.
Its recovery proposal also binds the applicable protection generation.
Removing GLOBAL or CLAIMS pause must not remove any trade's pause or reconciliation restriction.
Generic trade recovery must not remove a reconciliation restriction without its certificate.
Trade ID zero remains valid.

This first design supports reconciliation clearance only for TRADE scope.
Reject reconciliation-clearance requests for GLOBAL and CLAIMS until reviewers define aggregate evidence and incident coverage.
Existing unrelated GLOBAL and CLAIMS recovery remains available under normal governance.

## Ordering and detection limits

The contract can enforce revocation only after the revocation transaction executes on-chain.
It cannot observe a database change, an unsubmitted incident, or a transaction waiting in the mempool.
The deployment policy must define the authority and response time for submitting containment and revocation.
Do not give the existing financial relayer administrator authority to automate this step.

| Execution order                                   | Required result                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| Revocation, then final approval                   | Reject the stale approval; keep the trade restricted.                 |
| Final approval, then revocation                   | Recovery can execute first; revocation then contains the trade again. |
| New incident registration, then old approval      | Reject the old generation and incident commitment.                    |
| Database invalidation without on-chain submission | No new on-chain prevention guarantee exists.                          |

Recontainment cannot reverse a financial effect that already executed.
Evidence collection must record transaction ordering, block identity, and the accepted finality policy.
After a reorganization, operators must reconcile the canonical state before relying on a previous receipt.
Independent monitoring and timely protective submission remain acceptance requirements.

## Bytecode and architecture decision

The present candidate's compiled runtime is 23,983 bytes.
The repository test ceiling is 24,000 bytes, leaving 17 bytes.
No implementation can claim compatibility without measuring the complete compiled candidate.
Preserve the existing ceiling and all security controls.

The preferred logical design keeps enforcement with the escrow state.
Its implementation is conditional on measured bytecode capacity and review of any required restructuring.
Do not remove checks, weaken recovery, or raise the ceiling to fit the design.

A separate immutable clearance registry is an alternative if the integrated design cannot fit safely.
That alternative adds a trusted contract boundary, governance-epoch synchronization, and registry liveness requirements.
It also requires reviewed deployment ordering and exact escrow-to-registry identity binding.
No registry architecture, address, or deployment is approved by this proposal.

Retaining only Gateway checks preserves the current boundary but cannot enforce later on-chain revocation.
That alternative requires an explicit Protocol and Security disposition before recovery activation.

## Required verification before a new candidate

Retain these execution and compatibility cases:

- Approval before, at, and after proposal and certificate expiry.
- Revocation between preparation and final approval, including an already-paused trade.
- Both transaction orderings for final approval and revocation.
- Repeated containment, concurrent incidents, and incomplete incident coverage.
- Proposal replacement, cancellation, certificate replacement, and consumed-certificate replay.
- Wrong chain, contract, scope, trade, episode, evidence digest, and verification-policy digest.
- Membership and threshold changes, removed administrators, and lost-key replacement.
- Unilateral recovery refusal and immediate single-administrator protection.
- Ordinary pause recovery without reconciliation containment.
- GLOBAL or CLAIMS recovery while another trade remains reconciliation-contained.
- Trade ID zero, actual Gateway-generated calldata, and displayed wallet signing details.
- Canonical-state recovery after a reorganization and delayed protective submission.
- Contract size, generated SDK and indexer artifacts, Foundry parity, and consumer compatibility.
- Unchanged funding authority, accepted trade terms, payout behavior, and original-cohort servicing.

These cases are proposed acceptance criteria, not passing implementation tests.

## Review and release conditions

Protocol and Security must decide certificate timing, evidence policy, protective-submission authority, and the bytecode architecture.
Finance and Operations must review the ordering risk and incident-response procedure.
Independent source review must cover the selected implementation and all affected consumers.

Any implementation creates another contract candidate and breaking recovery interface.
Existing non-upgradeable deployments retain their current bytecode.
Use the [cohort rollback procedure](../runbooks/contract-cohort-rollback.md) to preserve existing trades and evidence.
Release acceptance requires new exact identities, governed deployment, and witnessed intended-environment exercises.
This proposal authorizes no merge, deployment, signing, funding, or intake resumption.

## Source references

The proposal uses the following current source boundaries:

- [Escrow governance and protection](../../contracts/src/AgroasysEscrow.sol)
- [Signed reconciliation recovery verifier](../../shared-db/containmentRecovery.js)
- [Runtime bytecode ceiling](../../contracts/tests/agroasysEscrow/deployment.ts)
- [Release authority profile](../../integration/release-authority-profile.json)
- [Recovery terminology](../../GLOSSARY.md)
