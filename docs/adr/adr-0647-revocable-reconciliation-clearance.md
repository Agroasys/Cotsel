# ADR 0647: Revocable reconciliation clearance at execution

Status: Proposed

Audience: Protocol, Security, contract and Gateway reviewers, Finance, Operations, and Release.
Scope: The execution boundary for trade-scoped reconciliation recovery under issue #641.
Prerequisite: Review [ADR 0641](adr-0641-bound-unpause-recovery.md) and the existing signed evidence verifier.
Outcome: Review the local enforcement candidate before selecting release policy or authorizing deployment.

## Candidate and open decisions

On-chain revocation is a release requirement. The candidate below uses fixture-only policy values.
Protocol and Security must review the immutable-module design and the release policy.
Release activation requires the decisions and acceptance evidence below.

The local measurements compare these implementations:

| Implementation                          | Escrow runtime bytes | Recovery module bytes | Result                                          |
| --------------------------------------- | -------------------: | --------------------: | ----------------------------------------------- |
| Earlier proposal-binding candidate      |               23,983 |                     — | Within the 24,000-byte repository ceiling       |
| Direct generation and reassertion probe |               24,467 |                     — | Exceeds the ceiling before certificate handling |
| Immutable recovery-module candidate     |               23,528 |                 8,584 | Both contracts remain within the ceiling        |

The escrow constructor creates the module, so the escrow creation code embeds the module.
The candidate's escrow creation code is 34,193 bytes and the module creation code is 9,118 bytes.
Both are within the EIP-3860 limit of 49,152 bytes. `contracts/tests/agroasysEscrow/deployment.ts` enforces both limits.

The direct probe does not establish that every possible integrated restructuring would fail.
It establishes the measured cost of the straightforward minimum extension.

The candidate moves recovery proposals and approvals to `EscrowRecoveryRegistry`.
The escrow constructs that module and retains its address immutably.
The module reads current administrator membership, governance epoch, and quorum from its escrow.
It has no token custody, private key, upgrade entry point, or delegatecall.
Only that module can invoke the escrow's recovery and recovery-event callbacks.
Existing financial and recovery events retain the escrow origin used by cohort indexers.

Approval and cancellation require the reviewed nonce and proposal hash.
The hash commits to version, chain, escrow, module, scope, trade, incident, authority, generation, time, proposer, nonce, and certificate hash.
An atomic snapshot supplies displayed proposal facts and their hashes together.
A local reorganization regression recreates one nonce with different facts and rejects the original approval.

The current Gateway rejects certificate approvals through its older single-incident review flow.
That Gateway path remains disabled. The local candidate supplies a separate read-only, complete-episode review tool for direct-wallet review.
The SDK exposes direct-wallet candidate methods; their availability does not establish that submitted evidence is correct.
Administrators must evaluate the evidence covered by the certificate.

The review tool reconstructs the current episode from canonical contract logs at an explicit block and hash.
It checks signed clearance for every ordered entry, including repeated incidents, against the pinned policy and key ring.
It rejects missing entries, conflicting signed run identities, stale evidence, and evidence that predates renewed containment.
It produces an unsigned transaction and preserves the reviewed policy, underlying evidence, certificate, and block identity together.
It acquires no wallet and sends no transaction. See [the local review procedure](../runbooks/reconciliation-clearance-review.md).

The policy digest commits to the existing risk-rules version, public-key identities, evidence age, and certificate lifetime.
Test values do not establish release policy. The tool cannot prove that a newer off-chain incident exists or has been registered.
All submitted incident proofs must satisfy freshness; unavailable historical refresh evidence causes refusal rather than partial recovery.

The release identity now includes the immutable recovery module in its artifact identity set.
Cohort resolution requires its archived ABI and runtime bytecode, and observation verifies both contract bindings and actual policy at one block.
Legacy cohorts without a recovery-module interface retain their original identity format.
Use their recorded compatibility release for unpause operations. See
[Service original-cohort recovery](../runbooks/contract-cohort-rollback.md#service-original-cohort-recovery).
The successor Gateway and SDK require the immutable registry for recovery.

Release configuration requires these explicit values:

- `DEPLOY_RECOVERY_EVIDENCE_MAX_AGE_SECONDS`
- `DEPLOY_RECOVERY_CERTIFICATE_MAX_LIFETIME_SECONDS`
- `DEPLOY_RECOVERY_POLICY_DIGEST`

There are no release defaults. Tests supply their own fixture policy.
The existing Gateway evidence default of 900 seconds is not approval of a new on-chain policy.
Deployment evidence must verify the child module's bytecode, escrow binding, policy, and explorer identity.

These decisions remain open:

| Decision              | Required review                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Architecture          | Protocol and Security review the measured immutable-module candidate and its changed signing destination.                   |
| Timing                | Protocol and Security select evidence freshness and certificate lifetime from operational evidence.                         |
| Evidence policy       | Protocol, Security, and Finance define complete incident coverage, trusted keys, canonical bundles, and policy commitments. |
| Protective submission | Protocol and Operations identify the current administrators and approve the measured detection-to-containment target.       |
| Execution delay       | Protocol and Security decide whether to require a delay based on the measured ordering risk before release acceptance.      |

Intended-image compatibility, archive custody, witnessed recovery, and release acceptance remain separate requirements.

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
Protocol and Security must approve the maximum evidence age and certificate lifetime before release configuration and activation.
An expired certificate requires a new proposal and fresh review.

An administrator can revoke a pending clearance through a protective transaction.
Revocation advances the generation, preserves the reconciliation restriction, and sets the relevant trade pause.
Revocation succeeds even when the trade is already paused or the proposal has expired.
One administrator can protect funds; one administrator cannot recover funds.

The Incident Commander owns escalation when repeated revocations block recovery.
Record each revocation and its evidence in the incident record.
Apply the existing [critical incident acknowledgement target](../runbooks/monitoring-alerting-baseline.md#severity-routing-and-escalation-policy).
Escalate suspected misuse to Protocol and Security for review under the existing administrator replacement process.
Keep the affected trade contained while reviewers investigate.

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
The deployment policy must define who submits containment and revocation and the target time from detection to canonical containment.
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

The earlier proposal-binding candidate's compiled runtime is 23,983 bytes.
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
- Measured time from incident detection to canonical containment in a witnessed rehearsal. Record detection, submission, inclusion, and the accepted finality milestone. Require Protocol and Operations to approve the measured response against the documented target before release acceptance.
- Contract size, generated SDK and indexer artifacts, Foundry parity, and consumer compatibility.
- Unchanged funding authority, accepted trade terms, and payout behavior.
- A paused original cohort can propose, approve, and cancel an unpause using its accepted compatibility release.
  Verify that those actions use the original chain and contract.
- On the successor cohort, exercise direct-wallet containment, protection refresh, and certificate
  proposal and approval with the finalized-activity monitor enabled. Verify that each legitimate
  transaction matches an independently reviewed action record bound to the exact registry and
  calldata. Missing or altered intent must still raise the critical governance alert.

These remain acceptance criteria. Local regression results cover a subset; they do not establish operational acceptance.

## Review and release conditions

Protocol and Security must decide certificate timing, evidence policy, protective-submission authority, and the bytecode architecture.
Finance and Operations must review the ordering risk and incident-response procedure.
Independent source review must cover the selected implementation and all affected consumers.
The current SDK-only registry actions do not create those Gateway records.
The Base Sepolia deployment selection and release promotion checks reject the successor cohort
until the Gateway records and matches reviewed registry actions.
Keep the existing certificate-review refusal until the Gateway supports complete-episode review.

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
