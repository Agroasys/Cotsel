# Prepare a reconciliation clearance review

Audience: Protocol, Security, Finance, and authorized administrator reviewers.
Scope: Read-only preparation for the local immutable recovery-module candidate.
Prerequisites: An explicit policy, complete signed evidence, a canonical block identity, and a restricted trade.
Outcome: An unsigned review file. This procedure grants no transaction, deployment, funding, or intake authority.

## Required inputs

Use Node 22 and the candidate's frozen dependencies and generated SDK.
Use the existing deployment evidence for the escrow's actual deployment block.
Do not select a deployment block from an estimate.

The policy file has these fields:

| Field                           | Required value                                                 |
| ------------------------------- | -------------------------------------------------------------- |
| `schemaVersion`                 | `cotsel.reconciliation-clearance-policy.v1`                    |
| `maxEvidenceAgeSeconds`         | Explicit positive duration approved for the release            |
| `maxCertificateLifetimeSeconds` | Explicit positive duration, at most seven days                 |
| `rulesVersion`                  | A supported signed reconciliation risk-rules version           |
| `publicKeys`                    | A key-ID map of trusted public keys encoded as base64 SPKI DER |

The canonical SHA-256 policy digest must equal the module's `verificationPolicyDigest`.
The two policy durations must equal the module's immutable values.
Missing policy values cause refusal. Tests supply fixture values only.

The input file has these fields:

| Field                                 | Required value                                                   |
| ------------------------------------- | ---------------------------------------------------------------- |
| `chainId`, `escrowAddress`, `tradeId` | Original funded context; encode the trade ID as a decimal string |
| `deploymentBlock`                     | Actual escrow creation block                                     |
| `asOfBlock`, `asOfBlockHash`          | Explicit canonical review block and its hash                     |
| `incidentRef`                         | Nonzero bytes32 reference for the reviewed recovery proposal     |
| `expiresAt`                           | Explicit certificate deadline as Unix seconds                    |
| `evidence`                            | Complete ordered episode evidence described below                |

Set `evidence.schemaVersion` to `cotsel.reconciliation-episode-review.v1`.
Each `evidence.records` entry contains `incidentRef`, decimal-string `generation`, and its signed recovery `bundle`.
Include one entry for each current-episode containment event, in contract order.
Retain repeated containment entries. Do not collapse them by incident reference.

Each bundle must verify under the existing signed reconciliation verifier.
Its latest signed state must clear the exact incident and trade.
Its evidence must remain fresh and must follow the corresponding containment.
Unavailable fresh evidence causes refusal. An unsigned row cannot replace it.

## Prepare the file

1. Confirm that no active recovery proposal exists.
2. Set `RECOVERY_REVIEW_INPUT` to the input file's absolute path.
3. Set `RECOVERY_REVIEW_POLICY` to the policy file's absolute path.
4. Set `RECOVERY_REVIEW_OUTPUT` to a new output file's absolute path.
5. Select the original contract's reviewed RPC network.
6. Run the command from `contracts`:

```sh
pnpm exec hardhat run scripts/prepare-reconciliation-clearance.ts --network <reviewed-network>
```

The tool reads chain state and verifies evidence. It does not acquire a wallet or submit a transaction.
It refuses an existing output file and any detected state change during preparation.
The output preserves evidence, policy, block identity, certificate bytes, and the unsigned module transaction together.

## Review and retention

Review the original contract, module address, trade, every incident, certificate deadline, and complete underlying signed evidence.
Keep the output with the incident record and candidate-bound archive evidence.
Follow the separately authorized direct-wallet process for any proposal or approval.
Require each approver to review the exact proposal nonce and proposal hash.

Reassert protection if a new problem is identified. A recorded protection change invalidates the earlier certificate's authority.
A local file cannot establish that every external incident was registered or that no newer signed run exists.
Revocation prevents recovery only when its transaction executes first.
Later recontainment cannot reverse a financial effect that already executed.

## Prepare a Gateway approval

Submit `clearanceReview` with the authorized signer and audit fields to
`POST /governance/unpause/proposal/approve/prepare`.

1. Copy `policy` and `evidence` from the unsigned review file.
2. Set `deploymentBlock` to the same escrow creation block used for the review.
3. Set `proposalHash` to the exact hash of the active proposal you reviewed.
4. Verify that the prepared transaction uses the reviewed proposal nonce and hash.

The Gateway reads the current episode and checks all signed records against the certificate.
The Gateway requires the configured recovery registry and checks the latest signed state before wallet handoff.
If another containment is recorded, review the new episode and obtain a new certificate.
Independent review, custody proof, and witnessed recovery are still required.

## Record independent review of a protection action

Use the Gateway review endpoints for `containReconciliation` and `refreshProtection` on the configured recovery registry.
The Gateway simulates the exact unsigned transaction and records its signer, nonce, chain, registry, activity evidence, and expiration.

1. Prepare the action with `POST /governance/registry-protection/prepare`.
2. Give the action ID to a different registered governance operator through the restricted incident record.
3. Retrieve the saved terms with `GET /governance/registry-protection/{actionId}`.
4. Review the action, transaction fields, and incident evidence.
5. Record the decision with `POST /governance/registry-protection/{actionId}/review` and the exact `reviewHash`.
6. If execution is authorized, use the original signer's hardware wallet to broadcast the reviewed transaction before it expires.

Use a fresh step-up and an idempotency key for each request.
The Gateway refuses the signer's own review and rechecks the registry, nonce, and simulation at review.
The finalized monitor verifies the exact transaction against the review.
Missing, altered, and late intent still raises a critical alert.
Immediate protective authority remains available on the contract under the incident procedure.
Staging selection requires a separately accepted deployment manifest.
