# Exact Treasury sweep proposal

Status: Proposed for Finance, Protocol and Security review. Existing maker-checker policy applies.

The existing governance sweep call has no amount or receiver arguments. At
execution it transfers the full balance mapped to the immutable Treasury
accounting identity to the current payout receiver. A successful prepare
simulation cannot reserve that balance or freeze the receiver. An execution
match happens after funds move. ADR-0412 requires an independent approved
batch and a distinct executor. The existing Treasury matcher requires exact
approved and allocated amounts, destination and finalized token transfer.

Keep the unbounded Gateway route fail-closed. Preserve Treasury read,
batch preparation, independent approval, finalized evidence matching, and
reconciliation. An ordinary full-balance authorization would need an explicit
decision allowing the balance to vary with a defined exposure limit. It
would still need an execution-time receiver safeguard. No such policy is
active.

For a new contract version, propose one constrained full sweep taking
`expectedBalance` and `expectedReceiver`. Preserve the existing allowed
callers, claims pause and reentrancy checks. Before debiting the Treasury
claimable balance, require both current balance and current receiver to equal
the reviewed values. Revert on either mismatch. Subsequent accrual requires a
new approved batch. Use the existing claim event and canonical Treasury
receipt matcher. Remove the unbounded selector on new cohorts if exact batch
authorization is mandatory for every sweep.

The Gateway should derive the exact amount and receiver from the approved
Treasury batch, enforce the distinct executor and Cotsel signer, and bind the
batch ID and evidence to its prepared audit record. Receipt matching remains
necessary for canonicality, event/transfer proof and one-time accounting.
Keep mismatches, replacement, uncertainty and late broadcast as unresolved
evidence until the existing Treasury reconciliation proves the outcome.
Moving accrued assets to a receiver is a custody transfer. Realization and
classification remain tied to the applicable fee entry, liability and
external execution evidence.

Existing cohorts retain their deployed selector. Protocol and Finance must
decide the boundary for those balances before any legacy sweep is authorized.
The receiver-only Base #2 proposal does not change the immutable Treasury
identity. See [Treasury authority and evidence](adr-0412-treasury-revenue-controls-boundary.md).
