# ADR 0647: Revocable reconciliation clearance at execution

Status: **Release requirement selected. Independent implementation review and production acceptance are pending.**

Audience: Protocol, Security, contract and Gateway reviewers, Finance, Operations, and Release.
Scope: The execution boundary for trade-scoped reconciliation recovery under issue #641.
Prerequisite: Review [ADR 0641](adr-0641-bound-unpause-recovery.md) and the existing signed evidence verifier.
Outcome: Enforce applicable on-chain containment against outstanding recovery approvals at execution.

## Decision

**Require on-chain revocation for trade-scoped reconciliation recovery.**
If applicable containment executes first on the canonical chain, the escrow must reject approvals for the previous protection generation.
This rule applies within a block and across blocks.
The trade remains restricted. Lifting the restriction must never restore an invalidated approval.

Execution must satisfy current protocol authority and protection rules.
An administrator's signature establishes what they approved. The contract checks whether that approval still authorizes recovery.
Recording or reasserting containment and advancing the affected protection generation must occur in one atomic transaction.

Production activation of the affected reconciliation-recovery path depends on this requirement.
Unrelated engineering, review, and controlled testnet exercises can proceed.
The release-scope decision does not grant independent design approval or deployment authority.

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

Identify the funded trade by chain ID, escrow contract address, and trade ID.
Apply trade-specific containment only to the affected trade and recovery scope.
Preserve tenant checks at the existing service boundaries. The escrow scope does not add an on-chain tenant identifier.
Changes to global authority retain their existing, explicitly defined effects.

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
Protective authority grants no additional recovery or fund-release privilege.
Review repeated use of that authority through the incident record and existing administrator replacement process.
The operations procedure must name an owner for disputed or prolonged restrictions.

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
The response procedure must define monitoring, escalation, and a measured time from detection to canonical containment.
Protocol and Security must assess whether that window requires an execution delay or other enforced restriction.

## Bytecode and architecture decision

The published proposal-binding candidate has a compiled escrow runtime of 23,983 bytes.
The repository test ceiling is 24,000 bytes.
Preserve that ceiling and measure the complete compiled candidate before acceptance.

The local candidate uses an immutable escrow-bound recovery module.
The escrow constructs the module and fixes its address at deployment.
The module reads administrator membership, governance epoch, and quorum from the escrow.
It holds no funds and has no upgrade entry point.
Review the module's privileged callback boundary, escrow binding, availability, and changed wallet destination.
The enforcement requirement also permits an integrated design that fits and preserves the same guarantees.

Local measurements for the complete experimental candidate are 23,528 bytes for escrow and 8,584 bytes for the module.
Those measurements apply to source `589dc1da` and fixture policy only.
Review the full implementation and deployment identities before approving an architecture or activating recovery.

Gateway evidence checks remain required for review and preparation.
The contract must also enforce the current generation and restriction at execution for production reconciliation recovery.

## Mandatory acceptance criteria

Record evidence for each criterion against the exact implementation and release candidate.

- [ ] An approval prepared before renewed containment fails when containment executes first. An already-paused trade can be protected again.
- [ ] Recording containment advances the affected generation and records the incident commitment atomically.
- [ ] Lifting containment leaves earlier approvals invalid. Test cancellation, replacement, and a later recovery cycle.
- [ ] Fresh approvals require current quorum, a valid proposal, complete incident coverage, and an unexpired, unconsumed clearance. Test both expiry boundaries, repeated incidents, and incomplete evidence.
- [ ] Trade-specific containment leaves unrelated trades and cohorts unaffected. Test overlapping trade IDs across contracts, trade ID zero, and tenant access checks in the affected services.
- [ ] Both transaction orderings are tested, including within the same block. When containment executes first, recovery fails without clearing the restriction.
- [ ] Reject replay, repeated execution, stale proposal identity, and mismatched domain, scope, trade, episode, or evidence and policy digests.
- [ ] Every recovery execution path enforces the invariant. Verify membership and threshold changes, removed administrators, lost-key replacement, and the separation between protective authority and recovery quorum. Ordinary GLOBAL and CLAIMS recovery leaves trade containment intact.
- [ ] Verify the Gateway, direct-wallet review, Dashboard, SDK, indexer, and reconciliation readers against the selected ABI and deployment identities. Assess relayer and signing-service compatibility, including refusal to grant automated financial signers recovery authority.
- [ ] Identify existing approvals and every supported contract and protocol version. Reject incompatible signing and routing. Keep existing funds and trades bound to their original contract cohort.
- [ ] Pass contract invariants, fuzz tests, negative integration tests, generated binding and Foundry parity checks, and bytecode limits. Verify that funding authority, accepted trade terms, and payout behavior are unchanged.
- [ ] Document and rehearse the ordering window, delayed submission, and canonical-state recovery after a reorganization. Record the observed block identity, order, finality policy, detection time, and containment time.

Keep the checklist open until reviewers accept the evidence for the selected release.

## Review and release conditions

Protocol and Security must review implementation architecture, certificate timing, evidence policy, and protective-submission authority.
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
