# Agent Instructions

These rules apply to every coding agent that works in this repository. They add to the
[hard safety guardrails](./CONTRIBUTING.md#hard-safety-guardrails) in the contribution guide. ESLint, Prettier, and CI
enforce the style rules, so this file does not repeat them.

## Protocol safety rules

- Fix a defect in the component that owns the behavior. Do not hide a protocol defect in a downstream reader or document.
- Enforce smart contract authority on-chain first. Gateway, backend, and dashboard checks are defense in depth.
- Validate each external payload at the service boundary, and again where protocol safety depends on it.
- Deny by default on treasury, governance, relayer, oracle, pause, signer, and settlement mutation paths.
- For each money movement, verify the recipient, amount, status transition, event, replay protection, and failure
  behavior together.
- Keep buyer refunds, supplier payouts, treasury fees, platform fees, logistics fees, and settlement fees separate in
  code, tests, documentation, and reconciliation.
- Do not make logistics, platform, or fixed settlement fees refundable unless an approved business rule changes.
- Do not add a claim, payout, refund, or treasury flow that requires users to hold gas unless a product decision says so.
- Base reconciliation on authoritative on-chain events and balances, not on inferred UI state.
- Make event handlers idempotent and replay-safe. Handle missing trade and system records explicitly.
- Do not log private keys, signatures, signed payload bodies, service-auth material, or sensitive treasury evidence.
- Do not edit generated ABI or TypeChain output by hand. Regenerate it from the source.
- Do not expose test-only contracts, fixtures, or mocks through the SDK.
- When settlement behavior changes, trace the contract, event, ABI, SDK, gateway, indexer, treasury, reconciliation,
  documentation, and tests.

## Completion rules

- Implemented and verified are different states. If end-to-end verification is not finished, say so.
- For privileged or financial changes, prove the blocked and failure paths as well as the normal path.
- Validate the final tree, after hooks and automatic edits.
- Check claims against the current repository, not against earlier summaries.
- If later verification finds a gap, treat the work as incomplete until the gap is fixed.
- Do not state that a check passed unless it ran and passed.

## Technical documentation standard

Use project-specific terminology and documentation rules first.

Select one standard before writing:

- Use ASD-STE100 Issue 9 for procedures, runbooks, operational instructions, security instructions, compliance instructions, safety text, and international documentation.
- Use Google Technical Writing and the Google developer documentation style guide for other technical documentation.

When strict ASD-STE100 conformance is required, apply its writing rules and controlled dictionary. Simplified wording alone is not conformance.

Before writing, identify the audience, scope, prerequisites, and intended outcome. Put essential information first. Add detail in a logical order.

Apply these rules:

- Use one term for one meaning.
- Define unfamiliar terms and abbreviations.
- Avoid ambiguous pronouns, idioms, unnecessary jargon, and vague qualifiers.
- Prefer active voice and specific verbs.
- Write instructions in the imperative.
- Put required conditions before the action.
- Use one action in each numbered step.
- Use no more than 20 words in an ASD-STE100 procedural sentence.
- Use no more than 25 words in an ASD-STE100 descriptive sentence.
- Keep one topic in each paragraph.
- Use numbered lists for ordered tasks.
- Use bulleted lists for unordered information.
- Keep list items parallel.
- Introduce each list and table.
- Use descriptive headings and link text.
- Add useful alternative text.
- Use sufficient contrast in diagrams.
- Use inclusive language.

Preserve exact API names, code identifiers, commands, configuration keys, schema fields, quoted UI text, and required legal terms.

Never remove constraints, exceptions, ownership boundaries, security controls, failure behavior, or recovery steps to simplify text.

Verify technical accuracy before style editing. Review the final document for correctness, completeness, consistency, readability, accessibility, and translation readiness.

Authoritative references:

- [ASD-STE100 Issue 9](https://www.asd-ste100.org/assets/files/ASD-STE100_ISSUE9.pdf)
- [Google Technical Writing](https://developers.google.com/tech-writing)
- [Google developer documentation style guide](https://developers.google.com/style)
