# Contract static analysis policy

`ci/contracts` runs the pinned version of Slither. `scripts/contract-static-analysis-gate.mjs` reads its report.
Each high finding stops the release check. The only exception is a finding with a complete decision in `REVIEWED_FINDINGS`.

## Rules for a decision

- It names one finding by its Slither identifier, check, function and file. Other findings of the same type still fail.
- It pins the hash of each source and test file that the review used. A change to one of them ends the decision.
- It has an owner, a review document and an expiry date. The expiry date is not more than 90 days ahead.
- It names an independent reviewer, who is not the owner, and the date of the review.
- It stays in the list only while Slither reports the finding.

Do not use a source comment, a triage file, a path filter or a lower failure level to hide a finding.
The analysis also reports findings that a comment or a triage file ignores.
Do not remove a financial check to satisfy the analysis.

## How to record a decision

1. The owner adds the entry with `independentReview: null` and writes the review document. The check fails.
2. The independent reviewer examines the contract, its call paths, the token assumptions and the attack tests.
3. If the reviewer agrees, the reviewer records the decision in the pull request.
4. The entry then gets the GitHub name of the reviewer and the review date. The reviewer approves that final commit.

If the reviewer finds a vulnerability, correct the contract. Do not record a decision.
