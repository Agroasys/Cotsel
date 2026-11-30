# Deterministic policy engine

Status: evaluator, decision contract and settlement policy bundle v1
implemented in `@agroasys/sdk` (`sdk/src/policy/`, issue #941). No service
routes through the evaluator yet. Equivalence tests run the existing gateway
and oracle checks and the bundle on the same inputs, and require the same
outcome. Routing the services through the evaluator and persisting decision
records are later slices of #941.

## Why

Cotsel decides whether a settlement command may proceed in many places:
gateway services, route handlers, middleware and oracle trigger code. Each
check has its own error, and nothing records which checks ran, on which
inputs, under which version. This module adds:

- one pure evaluator for every mutating command;
- a versioned policy bundle, bound to the settlement templates it governs
  (#940);
- a decision with an input digest, so a stored decision can be re-evaluated
  and reproduced;
- an inventory that maps every existing pre-mutation check to a rule.

The contract stays authoritative on-chain. The engine decides whether Cotsel
may submit a command. It never decides what the chain accepts.

## Decision contract

`evaluatePolicy(bundle, command, facts)` returns a `PolicyDecision`:

| Field                       | Meaning                                                                  |
| --------------------------- | ------------------------------------------------------------------------ |
| `schemaVersion`             | `cotsel.policy-decision.v1`                                              |
| `bundleId`, `bundleVersion` | The bundle that made the decision.                                       |
| `bundleHash`                | SHA-256 over the bundle's declared commands, facts, rules and templates. |
| `command`                   | The command evaluated, for example `oracle.trigger.execute`.             |
| `outcome`                   | `allow` or `deny`.                                                       |
| `reasonCodes`               | Reason codes of the failed rules, in rule order. Empty on `allow`.       |
| `failedRules`               | Identifiers of the failed rules.                                         |
| `skippedRules`              | Rules not evaluated because a rule they depend on failed or was skipped. |
| `inputDigest`               | SHA-256 over the canonical bundle identity, command and facts.           |
| `detail`                    | Present only on a fail-closed deny. States what was missing or failed.   |

Rules are evaluated in order. The first reason code is the error the existing
code raises today, because the existing code stops at its first failed check.
A rule can name the rules it depends on. When a dependency fails, the
dependent rule is skipped, so one cause produces one reason code.

Rule logic is code. The bundle hash covers the declared shape of the bundle,
not the logic. Any change to a rule's logic must increase the bundle
`version`.

### Failure behaviour

Every failure mode denies:

| Condition                                                   | Reason code             |
| ----------------------------------------------------------- | ----------------------- |
| The bundle has no such command.                             | `POL_COMMAND_UNKNOWN`   |
| A required fact is `undefined`, or facts is not an object.  | `POL_INPUT_MISSING`     |
| The caller could not load the facts (read error, timeout).  | `POL_INPUT_UNAVAILABLE` |
| A rule throws, returns a non-boolean or modifies its facts. | `POL_RULE_ERROR`        |

`null` is an explicit value, not a missing fact. For example, a handoff
without a funded binding has `fundedBinding: null`, and the rule
`progression.funded_binding_present` denies it.

Callers use `policyDecisionForUnavailableInput()` when a fact load fails. They
never evaluate with partial facts. Facts include the evaluation time
(`evaluatedAt`) where a rule compares times, so a decision does not depend on
the clock at replay.

`reproducesPolicyDecision(bundle, stored, facts)` re-evaluates stored facts
and reports whether the stored decision is reproduced.

## Settlement policy bundle v1

`SETTLEMENT_POLICY_BUNDLE_V1` (`cotsel.settlement-policy`, version 1) is bound
to `AGROASYS_LAUNCH_TEMPLATE_V1`. `resolveSettlementPolicyBundle()` returns
the bundle for a template identity, or `null` when no bundle governs the
template. A caller that receives `null` must deny.

| Command                                 | Restates                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------- |
| `settlement.oracle_progression.execute` | `OracleSettlementProgressionService.executeHandoff` (gateway)             |
| `oracle.trigger.execute`                | `StateValidator` and `TriggerManager.assertTradeMayProgress` (oracle)     |
| `compliance.decision.create`            | The decision rules in `validateComplianceDecisionCreateRequest` (gateway) |
| `compliance.oracle_progression.block`   | `ComplianceService.blockOracleProgression` (gateway)                      |
| `compliance.oracle_progression.resume`  | `ComplianceService.resumeOracleProgression` (gateway)                     |

Fact loaders that read the chain, a database or another service stay in the
services. Their results become facts. Examples are the funded-settlement
verifier, the escrow pause read and the reconciliation containment read.

## Equivalence

Equivalence tests run the existing check and the bundle on the same input.
For each case, the tests require the same outcome. For a deny, the tests also
require the first reason code to name the error the existing code raised.

| Test                                      | Cases                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `gateway/tests/policyEquivalence.test.ts` | 900 handoffs (phase, binding, deployment, trade identifier, Ricardian hash); every outcome |
|                                           | 144 compliance block and resume requests (block state, latest decision, named decision)    |
|                                           | 48 compliance decision requests (reason code, result, override window)                     |
| `oracle/tests/policy-equivalence.test.ts` | 840 trigger requests (trigger type, trade status, arrival, pause, containment)             |

## Findings from the inventory

- The gateway records `oracle_progression_blocks`, but no settlement execution
  path reads them. `OracleSettlementProgressionService` and the oracle do not
  check the compliance block before they progress a trade. Bundle v1 does not
  add the check, because #941 requires identical outcomes. Enforcing the block
  is a behaviour change and needs its own decision.
- A block in `resume_pending` state does not stop a second block, and it
  allows a resume. Bundle v1 keeps both behaviours.
- The oracle classifies errors by message text (`oracle/src/utils/errors.ts`).
  When the oracle routes through the evaluator, it must keep the current
  messages, or the retry classification changes.

## Next slices

1. Route the v1 commands through the evaluator in the gateway and the oracle.
   Map each reason code to the error the service returns today.
2. Persist an append-only decision record for each command: input digest,
   bundle version and hash, outcome and reason codes, linked to the idempotency
   key and the audit entry.
3. Add the planned rules in the inventory, one area at a time, each with its
   own equivalence corpus.
4. Run in shadow mode before enforcing. The proposed threshold is 14 days with
   zero mismatches.

## Check inventory

The inventory lists the existing pre-mutation checks in `gateway/src` and
`oracle/src` at Cotsel `main` `1b483b9b`. A check is a refusal that depends on
state, evidence, authority or exposure:

- every `403` and `409` `GatewayError`;
- every oracle `ValidationError` and `TradeContainedError` raised before a
  submission;
- the compliance decision rules, which return `400` today;
- the retained-rail refusal, which returns `503` today.

The inventory excludes request shape validation (`400`), record lookups
(`404`), transport and upstream failures (`5xx`), and internal errors. These
stay outside the engine.

Status `v1` means the rule is in bundle v1 and has an equivalence corpus.
Status `planned` means the check has a rule identifier but no rule yet. Line
numbers are at `1b483b9b`.

| Check                                                                                                                                                     | Refusal today              | Category   | Rule                                                                              | Status  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ---------- | --------------------------------------------------------------------------------- | ------- |
| `gateway/src/core/complianceService.ts:338` "${reasonCode} requires result=DENY"                                                                          | 400 VALIDATION_ERROR       | compliance | `compliance.deny_only_reason`                                                     | v1      |
| `gateway/src/core/complianceService.ts:343` "CMP_OVERRIDE_ACTIVE requires result=ALLOW"                                                                   | 400 VALIDATION_ERROR       | compliance | `compliance.override_requires_allow`                                              | v1      |
| `gateway/src/core/complianceService.ts:355` "overrideWindowEndsAt must be in the future"                                                                  | 400 VALIDATION_ERROR       | compliance | `compliance.override_window_future`                                               | v1      |
| `gateway/src/core/complianceService.ts:358` "overrideWindowEndsAt is allowed only when reasonCode=CMP_OVERRIDE_ACTIVE"                                    | 400 VALIDATION_ERROR       | compliance | `compliance.override_window_only_for_override`                                    | v1      |
| `gateway/src/core/complianceService.ts:347` "overrideWindowEndsAt is required when reasonCode=CMP_OVERRIDE_ACTIVE"                                        | 400 VALIDATION_ERROR       | compliance | `compliance.override_window_present`                                              | v1      |
| `gateway/src/core/complianceService.ts:666` "Oracle progression is not currently blocked for this trade"                                                  | 409 CONFLICT               | state      | `progression_control.currently_blocked`                                           | v1      |
| `gateway/src/core/complianceService.ts:778` "Compliance decision does not belong to the requested trade"                                                  | 409 CONFLICT               | state      | `progression_control.decision_belongs_to_trade`                                   | v1      |
| `gateway/src/core/complianceService.ts:617` "A compliance decision must exist before blocking oracle progression"                                         | 409 CONFLICT               | state      | `progression_control.decision_exists`                                             | v1      |
| `gateway/src/core/complianceService.ts:705` "The latest effective compliance decision must be ALLOW before resuming oracle progression"                   | 409 CONFLICT               | state      | `progression_control.latest_decision_allows`                                      | v1      |
| `gateway/src/core/complianceService.ts:681` "An ALLOW compliance decision is required before resuming oracle progression"                                 | 409 CONFLICT               | state      | `progression_control.latest_decision_exists`                                      | v1      |
| `gateway/src/core/complianceService.ts:605` "Oracle progression is already blocked for this trade"                                                        | 409 CONFLICT               | state      | `progression_control.not_already_blocked`                                         | v1      |
| `gateway/src/core/complianceService.ts:722` "The active override window has expired; oracle progression cannot be resumed"                                | 409 CONFLICT               | state      | `progression_control.override_window_open`                                        | v1      |
| `gateway/src/core/complianceService.ts:692` "The latest effective compliance decision must be used when resuming oracle progression"                      | 409 CONFLICT               | state      | `progression_control.requested_decision_is_latest`                                | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:88` "Stored progression differs from its immutable funded binding"                                | 409 CONFLICT               | state      | `progression.funded_binding_matches_handoff`                                      | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:79` "Original funded progression binding is required"                                             | 409 CONFLICT               | state      | `progression.funded_binding_present`                                              | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:204` "Buyer-signed inspection acceptance is required. Oracle execution cannot substitute dead..." | 409 CONFLICT               | state      | `progression.phase_not_acceptance_finalization`                                   | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:197` "settlement_activation_blocked: Governed Oracle deadline release requires approved enfor..." | 409 CONFLICT               | state      | `progression.phase_not_deadline_release`                                          | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:215` "This settlement phase does not support automatic oracle progression"                        | 409 CONFLICT               | state      | `progression.phase_oracle_executable`                                             | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:112` "Original funded deployment has no approved retained Oracle executor"                        | 503 UPSTREAM_UNAVAILABLE   | exposure   | `progression.rail_approved`                                                       | v1      |
| `gateway/src/core/oracleSettlementProgressionService.ts:67` "Settlement handoff is not bound to a numeric on-chain trade identifier"                      | 409 CONFLICT               | state      | `progression.trade_id_onchain`                                                    | v1      |
| `oracle/src/core/state-validator.ts:64` "Cannot finalize: Trade ${trade.tradeId} has no arrival timestamp"                                                | ValidationError            | state      | `trigger.arrival_recorded`                                                        | v1      |
| `oracle/src/core/containment-guard.ts:83` "Cannot confirm trade ${tradeId} is clear of a reconciliation containment"                                      | TradeContainedError        | state      | `trigger.containment_known`                                                       | v1      |
| `oracle/src/core/containment-guard.ts:100` "Trade ${tradeId} is under reconciliation containment ${incident} (${state}) ..."                              | TradeContainedError        | state      | `trigger.not_contained`                                                           | v1      |
| `oracle/src/core/state-validator.ts:73` "Invalid trade ID format: ${tradeId}"                                                                             | ValidationError            | state      | `trigger.trade_id_format`                                                         | v1      |
| `oracle/src/core/trigger-manager.ts:218` "Trade ${tradeId} is paused; oracle actions are blocked until an admin resumes it"                               | ValidationError            | state      | `trigger.trade_not_paused`                                                        | v1      |
| `oracle/src/core/state-validator.ts:42` "Cannot release stage 1: Trade ${trade.tradeId} is in status ${TradeStatus[trade.status]..."                      | ValidationError            | state      | `trigger.trade_state`                                                             | v1      |
| `oracle/src/core/state-validator.ts:50` "Cannot confirm arrival: Trade ${trade.tradeId} is in status ${TradeStatus[trade.status]..."                      | ValidationError            | state      | `trigger.trade_state`                                                             | v1      |
| `oracle/src/core/state-validator.ts:58` "Cannot finalize: Trade ${trade.tradeId} is in status ${TradeStatus[trade.status]}, expe..."                      | ValidationError            | state      | `trigger.trade_state`                                                             | v1      |
| `oracle/src/core/state-validator.ts:31` "Unknown trigger type: ${triggerType}"                                                                            | ValidationError            | state      | `trigger.type_known`                                                              | v1      |
| `gateway/src/middleware/idempotency.ts:273` "A request with this idempotency key is already in progress"                                                  | 409 CONFLICT               | integrity  | `command.idempotency.a_request_with_this_idempotency_key`                         | planned |
| `gateway/src/middleware/idempotency.ts:228` "Idempotency key is already in use for a different request"                                                   | 409 CONFLICT               | integrity  | `command.idempotency.idempotency_key_is_already_in_use`                           | planned |
| `gateway/src/core/containmentEvidence.ts:315` "The containment evidence for this trade does not verify against its signed manifest"                       | 409 CONFLICT               | evidence   | `containment.the_containment_evidence_for_this_trade`                             | planned |
| `gateway/src/core/freezeReviewStore.ts:118` "The freeze request already has a different recorded decision"                                                | 409 CONFLICT               | evidence   | `containment.the_freeze_request_already_has_a`                                    | planned |
| `gateway/src/core/containmentEvidence.ts:253` "The freeze request evidence does not verify"                                                               | 409 CONFLICT               | evidence   | `containment.the_freeze_request_evidence_does_not`                                | planned |
| `gateway/src/core/containmentEvidence.ts:304` "The trade has no reconciliation containment"                                                               | 409 CONFLICT               | evidence   | `containment.the_trade_has_no_reconciliation_containment`                         | planned |
| `gateway/src/core/settlementUserActionBinding.ts:97` "Authenticated handoff owner is required"                                                            | 403 FORBIDDEN              | evidence   | `gasless.authenticated_handoff_owner_is_required`                                 | planned |
| `gateway/src/core/gaslessExecutionValidation.ts:140` "gasless execution does not match the immutable handoff scope"                                       | 409 CONFLICT               | evidence   | `gasless.gasless_execution_does_not_match_the`                                    | planned |
| `gateway/src/core/gaslessExecutionValidation.ts:129` "gasless execution must use the handoff issuing service identity"                                    | 403 FORBIDDEN              | evidence   | `gasless.gasless_execution_must_use_the_handoff`                                  | planned |
| `gateway/src/core/gaslessExecutionValidation.ts:117` "gasless execution ricardianHash does not match settlement handoff"                                  | 409 CONFLICT               | evidence   | `gasless.gasless_execution_ricardianhash_does_not_match`                          | planned |
| `gateway/src/core/gaslessNonceReservationStore.ts:214` "Gasless nonce reservation is no longer active"                                                    | 409 CONFLICT               | evidence   | `gasless.gasless_nonce_reservation_is_no_longer`                                  | planned |
| `gateway/src/core/gaslessNonceReservationStore.ts:78` "Gasless signer nonce is already reserved by another transaction intent"                            | 409 CONFLICT               | evidence   | `gasless.gasless_signer_nonce_is_already_reserved`                                | planned |
| `gateway/src/core/userActionEngine/ingress.ts:44` "Issuing service identity is required"                                                                  | 403 FORBIDDEN              | evidence   | `gasless.issuing_service_identity_is_required`                                    | planned |
| `gateway/src/core/gaslessExecutionValidation.ts:219` "Original immutable owned user-action handoff is required"                                           | 409 CONFLICT               | evidence   | `gasless.original_immutable_owned_user_action_handoff`                            | planned |
| `gateway/src/core/gaslessExecutionValidation.ts:229` "Original user-action execution requires observation"                                                | 409 CONFLICT               | evidence   | `gasless.original_user_action_execution_requires_observation`                     | planned |
| `gateway/src/core/gaslessExecutionValidation.ts:152` "settlement_client_upgrade_required: A complete immutable user-action binding is required."          | 409 CONFLICT               | evidence   | `gasless.settlement_client_upgrade_required_a_complete`                           | planned |
| `gateway/src/core/settlementUserActionBinding.ts:79` "settlement_user_action_binding_invalid"                                                             | 409 CONFLICT               | evidence   | `gasless.settlement_user_action_binding_invalid`                                  | planned |
| `gateway/src/core/userActionEngine/ingress.ts:80` "User action is unsupported"                                                                            | 409 CONFLICT               | evidence   | `gasless.user_action_is_unsupported`                                              | planned |
| `gateway/src/core/settlementUserActionBinding.ts:107` "User-action owner differs from authenticated service"                                              | 403 FORBIDDEN              | evidence   | `gasless.user_action_owner_differs_from_authenticated`                            | planned |
| `gateway/src/middleware/stepUp.ts:135` "A recent step-up authentication is required"                                                                      | 403 FORBIDDEN              | authority  | `gateway.authority.a_recent_step_up_authentication_is`                            | planned |
| `gateway/src/middleware/auth.ts:333` "Admin session is required for gateway mutations"                                                                    | 403 FORBIDDEN              | authority  | `gateway.authority.admin_session_is_required_for_gateway`                         | planned |
| `gateway/src/middleware/auth.ts:339` "Gateway mutations are disabled or caller is not allowlisted"                                                        | 403 FORBIDDEN              | authority  | `gateway.authority.gateway_mutations_are_disabled_or_caller`                      | planned |
| `gateway/src/middleware/auth.ts:282` "Gateway role '${role}' is required"                                                                                 | 403 FORBIDDEN              | authority  | `gateway.authority.gateway_role_is_required`                                      | planned |
| `gateway/src/middleware/auth.ts:316` "Operator capability '${capability}' is required"                                                                    | 403 FORBIDDEN              | authority  | `gateway.authority.operator_capability_is_required`                               | planned |
| `gateway/src/middleware/auth.ts:116` "${actionDescription} requires a wallet-bound admin signer session"                                                  | 409 WALLET_SIGNER_REQUIRED | authority  | `gateway.authority.requires_a_wallet_bound_admin_signer`                          | planned |
| `gateway/src/middleware/auth.ts:393` "${actionDescription} requires an approved signer wallet binding for ${actionClass} in $..."                         | 403 SIGNER_NOT_AUTHORIZED  | authority  | `gateway.authority.requires_an_approved_signer_wallet_binding`                    | planned |
| `gateway/src/middleware/auth.ts:299` "Treasury capability '${capability}' is required"                                                                    | 403 FORBIDDEN              | authority  | `gateway.authority.treasury_capability_is_required`                               | planned |
| `gateway/src/routes/governanceFreezeRequests.ts:71` "A recorded human approval is required before preparing this freeze"                                  | 409 CONFLICT               | state      | `governance.proposal.a_recorded_human_approval_is_required`                       | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:112` "Caller has already approved the active unpause proposal"                                         | 409 CONFLICT               | state      | `governance.proposal.caller_has_already_approved_the_active`                      | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:104` "Caller has already approved this oracle update proposal"                                       | 409 CONFLICT               | state      | `governance.proposal.caller_has_already_approved_this_oracle`                     | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:89` "Caller has already approved this treasury payout receiver proposal"                           | 409 CONFLICT               | state      | `governance.proposal.caller_has_already_approved_this_treasury`                   | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:190` "Claims are already paused"                                                                       | 409 CONFLICT               | state      | `governance.proposal.claims_are_already_paused`                                   | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:213` "Claims are not currently paused"                                                                 | 409 CONFLICT               | state      | `governance.proposal.claims_are_not_currently_paused`                             | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:58` "New oracle address matches the current oracle address"                                          | 409 CONFLICT               | state      | `governance.proposal.new_oracle_address_matches_the_current`                      | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:37` "New payout receiver matches the current treasury payout receiver"                             | 409 CONFLICT               | state      | `governance.proposal.new_payout_receiver_matches_the_current`                     | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:79` "No active unpause proposal is available to approve"                                               | 409 CONFLICT               | state      | `governance.proposal.no_active_unpause_proposal_is_available`                     | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:163` "No active unpause proposal is available to cancel"                                               | 409 CONFLICT               | state      | `governance.proposal.no_active_unpause_proposal_is_available`                     | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:30` "Oracle is already disabled"                                                                     | 409 CONFLICT               | state      | `governance.proposal.oracle_is_already_disabled`                                  | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:52` "Oracle must be active before creating an unpause proposal"                                        | 409 CONFLICT               | state      | `governance.proposal.oracle_must_be_active_before_creating`                       | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:150` "Oracle update proposal does not have enough approvals"                                         | 409 CONFLICT               | state      | `governance.proposal.oracle_update_proposal_does_not_have`                        | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:95` "Oracle update proposal is no longer approvable"                                                 | 409 CONFLICT               | state      | `governance.proposal.oracle_update_proposal_is_no_longer`                         | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:197` "Oracle update proposal is not cancellable as expired"                                          | 409 CONFLICT               | state      | `governance.proposal.oracle_update_proposal_is_not_cancellable`                   | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:143` "Oracle update proposal is not executable"                                                      | 409 CONFLICT               | state      | `governance.proposal.oracle_update_proposal_is_not_executable`                    | planned |
| `gateway/src/routes/governanceOraclePrepareRoutes.ts:158` "Oracle update proposal timelock has not elapsed"                                               | 409 CONFLICT               | state      | `governance.proposal.oracle_update_proposal_timelock_has_not`                     | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:22` "Protocol is already paused"                                                                       | 409 CONFLICT               | state      | `governance.proposal.protocol_is_already_paused`                                  | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:45` "Protocol must be paused before creating an unpause proposal"                                      | 409 CONFLICT               | state      | `governance.proposal.protocol_must_be_paused_before_creating`                     | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:94` "The trade-scoped proposal names no trade or incident"                                             | 409 CONFLICT               | state      | `governance.proposal.the_trade_scoped_proposal_names_no`                          | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:135` "The unpause proposal changed before wallet handoff"                                              | 409 CONFLICT               | state      | `governance.proposal.the_unpause_proposal_changed_before_wallet`                  | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:245` "Treasury claimable balance is zero"                                                              | 409 CONFLICT               | state      | `governance.proposal.treasury_claimable_balance_is_zero`                          | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:139` "Treasury payout receiver proposal does not have enough approvals"                            | 409 CONFLICT               | state      | `governance.proposal.treasury_payout_receiver_proposal_does_not`                  | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:75` "Treasury payout receiver proposal is no longer approvable"                                    | 409 CONFLICT               | state      | `governance.proposal.treasury_payout_receiver_proposal_is_no`                     | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:129` "Treasury payout receiver proposal is not executable"                                         | 409 CONFLICT               | state      | `governance.proposal.treasury_payout_receiver_proposal_is_not`                    | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:187` "Treasury payout receiver proposal is not cancellable as expired"                             | 409 CONFLICT               | state      | `governance.proposal.treasury_payout_receiver_proposal_is_not`                    | planned |
| `gateway/src/routes/governanceTreasuryPrepareRoutes.ts:147` "Treasury payout receiver proposal timelock has not elapsed"                                  | 409 CONFLICT               | state      | `governance.proposal.treasury_payout_receiver_proposal_timelock_has`              | planned |
| `gateway/src/routes/governanceCorePrepareRoutes.ts:236` "Treasury sweep is unavailable while claims are paused"                                           | 409 CONFLICT               | state      | `governance.proposal.treasury_sweep_is_unavailable_while_claims`                  | planned |
| `gateway/src/core/governanceConfirmation.ts:77` "Governance action has already been confirmed with a different transaction hash"                          | 409 CONFLICT               | authority  | `governance.signer.governance_action_has_already_been_confirmed`                  | planned |
| `gateway/src/core/governanceConfirmation.ts:102` "Governance action is not in prepared status"                                                            | 409 CONFLICT               | authority  | `governance.signer.governance_action_is_not_in_prepared`                          | planned |
| `gateway/src/core/governanceSigning.ts:93` "Governance action requires the exact active signer-register binding"                                          | 403 SIGNER_NOT_AUTHORIZED  | authority  | `governance.signer.governance_action_requires_the_exact_active`                   | planned |
| `gateway/src/routes/governanceMutationRouteSupport.ts:128` "Governance authority changed during preparation"                                              | 403 FORBIDDEN              | authority  | `governance.signer.governance_authority_changed_during_preparation`               | planned |
| `gateway/src/core/governanceConfirmation.ts:56` "Governance confirmation requires the same active signer binding used for preparation"                    | 403 SIGNER_NOT_AUTHORIZED  | authority  | `governance.signer.governance_confirmation_requires_the_same_active`              | planned |
| `gateway/src/core/governanceConfirmation.ts:90` "Late governance transaction remains incident evidence and is not an approved confirmation"               | 409 CONFLICT               | authority  | `governance.signer.late_governance_transaction_remains_incident_evidence`         | planned |
| `gateway/src/core/governanceConfirmation.ts:65` "Only the expected prepared signer wallet may confirm broadcast of this action"                           | 403 FORBIDDEN              | authority  | `governance.signer.only_the_expected_prepared_signer_wallet`                      | planned |
| `gateway/src/core/governanceSigning.ts:374` "Prepared governance action is missing its immutable signing payload"                                         | 409 CONFLICT               | authority  | `governance.signer.prepared_governance_action_is_missing_its`                     | planned |
| `gateway/src/core/governanceSigning.ts:434` "Prepared governance signing payload failed its integrity check"                                              | 409 CONFLICT               | authority  | `governance.signer.prepared_governance_signing_payload_failed_its`                | planned |
| `gateway/src/routes/governanceMutationRouteSupport.ts:138` "Signer binding changed during preparation"                                                    | 403 SIGNER_NOT_AUTHORIZED  | authority  | `governance.signer.signer_binding_changed_during_preparation`                     | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:70` "Broadcast transaction calldata does not match the prepared governance action"                   | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_calldata_does_not_match`            | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:42` "Broadcast transaction chain does not match the prepared governance action"                      | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_chain_does_not_match`               | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:94` "Broadcast transaction nonce does not match the prepared governance action"                      | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_nonce_does_not_match`               | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:108` "Broadcast transaction signer could not be resolved"                                            | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_signer_could_not_be`                | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:114` "Broadcast transaction signer does not match the prepared signer wallet"                        | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_signer_does_not_match`              | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:56` "Broadcast transaction target does not match the prepared governance action"                     | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_target_does_not_match`              | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:81` "Broadcast transaction value does not match the prepared governance action"                      | 409 CONFLICT               | evidence   | `governance.transaction.broadcast_transaction_value_does_not_match`               | planned |
| `gateway/src/core/governanceMutationService.ts:97` "Exact governance transaction simulation reverted or could not be proven"                              | 409 CONFLICT               | evidence   | `governance.transaction.exact_governance_transaction_simulation_reverted_or`      | planned |
| `gateway/src/core/governanceMutationService.ts:286` "Governance chain changed before wallet handoff"                                                      | 409 CONFLICT               | evidence   | `governance.transaction.governance_chain_changed_before_wallet_handoff`           | planned |
| `gateway/src/core/governanceMutationService.ts:254` "Governance chain or contract changed before wallet handoff"                                          | 409 CONFLICT               | evidence   | `governance.transaction.governance_chain_or_contract_changed_before`              | planned |
| `gateway/src/core/governanceMutationService.ts:240` "Governance preparation expired before wallet handoff"                                                | 409 CONFLICT               | evidence   | `governance.transaction.governance_preparation_expired_before_wallet_handoff`     | planned |
| `gateway/src/core/governanceMutationService.ts:263` "Governance signer nonce changed before wallet handoff; prepare a new action"                         | 409 CONFLICT               | evidence   | `governance.transaction.governance_signer_nonce_changed_before_wallet`            | planned |
| `gateway/src/core/governanceMutationService.ts:278` "Governance transaction revalidation failed before wallet handoff"                                    | 409 CONFLICT               | evidence   | `governance.transaction.governance_transaction_revalidation_failed_before_wallet` | planned |
| `gateway/src/core/governanceBroadcastVerification.ts:127` "Submitted signer wallet does not match the verified broadcast transaction signer"              | 409 CONFLICT               | evidence   | `governance.transaction.submitted_signer_wallet_does_not_match`                   | planned |
| `gateway/src/core/governancePostgresTransitionStore.ts:131` "Transaction hash is already bound to another governance action"                              | 409 CONFLICT               | evidence   | `governance.transaction.transaction_hash_is_already_bound_to`                     | planned |
| `oracle/src/api/controller.ts:143` "A complete original funded binding is required"                                                                       | ValidationError            | evidence   | `oracle.dispatch.a_complete_original_funded_binding_is`                           | planned |
| `oracle/src/core/funded-settlement-instruction.ts:14` "An immutable original funded binding is required for financial execution"                          | ValidationError            | evidence   | `oracle.dispatch.an_immutable_original_funded_binding_is`                         | planned |
| `oracle/src/core/blockchain-actions.ts:32` "Buyer authorization is required; submit inspection acceptance through the gateway user-..."                   | ValidationError            | evidence   | `oracle.dispatch.buyer_authorization_is_required_submit_inspection`               | planned |
| `oracle/src/core/trigger-execution.ts:76` "Buyer authorization is required; submit inspection acceptance through the gateway user-..."                    | ValidationError            | evidence   | `oracle.dispatch.buyer_authorization_is_required_submit_inspection`               | planned |
| `oracle/src/blockchain/dispatch-finality.ts:50` "Independent Oracle signer evidence is required"                                                          | ValidationError            | evidence   | `oracle.dispatch.independent_oracle_signer_evidence_is_required`                  | planned |
| `oracle/src/core/trigger-execution.ts:112` "Oracle broadcast returned an invalid transaction identity"                                                    | ValidationError            | evidence   | `oracle.dispatch.oracle_broadcast_returned_an_invalid_transaction`                | planned |
| `oracle/src/blockchain/dispatch-finality.ts:99` "Oracle dispatch witnesses disagree"                                                                      | ValidationError            | evidence   | `oracle.dispatch.oracle_dispatch_witnesses_disagree`                              | planned |
| `oracle/src/blockchain/progression-receipt.ts:93` "Oracle inspection window differs from the approved instruction"                                        | ValidationError            | evidence   | `oracle.dispatch.oracle_inspection_window_differs_from_the`                       | planned |
| `oracle/src/blockchain/progression-receipt.ts:126` "Oracle payout movement is missing or contradictory"                                                   | ValidationError            | evidence   | `oracle.dispatch.oracle_payout_movement_is_missing_or`                            | planned |
| `oracle/src/blockchain/progression-receipt.ts:105` "Oracle payout recipient or amount differs from original funding"                                      | ValidationError            | evidence   | `oracle.dispatch.oracle_payout_recipient_or_amount_differs`                       | planned |
| `oracle/src/blockchain/progression-receipt.ts:158` "Oracle progression receipt witnesses disagree"                                                        | ValidationError            | evidence   | `oracle.dispatch.oracle_progression_receipt_witnesses_disagree`                   | planned |
| `oracle/src/blockchain/progression-receipt.ts:66` "Oracle receipt differs from the original funded instruction"                                           | ValidationError            | evidence   | `oracle.dispatch.oracle_receipt_differs_from_the_original`                        | planned |
| `oracle/src/blockchain/progression-receipt.ts:87` "Oracle semantic event differs from the original trade"                                                 | ValidationError            | evidence   | `oracle.dispatch.oracle_semantic_event_differs_from_the`                          | planned |
| `oracle/src/core/trigger-execution.ts:102` "Oracle signer dispatch is reserved; new sends are blocked"                                                    | ValidationError            | evidence   | `oracle.dispatch.oracle_signer_dispatch_is_reserved_new`                          | planned |
| `oracle/src/core/trigger-execution.ts:91` "Oracle signer has an unresolved original dispatch; new sends are blocked"                                      | ValidationError            | evidence   | `oracle.dispatch.oracle_signer_has_an_unresolved_original`                        | planned |
| `oracle/src/blockchain/progression-receipt.ts:139` "Oracle token movement differs from original funded supplier"                                          | ValidationError            | evidence   | `oracle.dispatch.oracle_token_movement_differs_from_original`                     | planned |
| `oracle/src/core/trigger-manager.ts:252` "Original execution requires independent reconciliation; re-drive cannot create another ..."                     | ValidationError            | evidence   | `oracle.dispatch.original_execution_requires_independent_reconciliation_re`       | planned |
| `oracle/src/blockchain/funded-settlement-verifier.ts:113` "Original funding event differs from the immutable trade binding"                               | ValidationError            | evidence   | `oracle.dispatch.original_funding_event_differs_from_the`                         | planned |
| `oracle/src/blockchain/funded-settlement-verifier.ts:82` "Original funding is not independently finalized and canonical"                                  | ValidationError            | evidence   | `oracle.dispatch.original_funding_is_not_independently_finalized`                 | planned |
| `oracle/src/blockchain/funded-settlement-verifier.ts:138` "Original funding token movement differs from its buyer and amount"                             | ValidationError            | evidence   | `oracle.dispatch.original_funding_token_movement_differs_from`                    | planned |
| `oracle/src/blockchain/funded-settlement-verifier.ts:163` "Original funding witnesses disagree"                                                           | ValidationError            | evidence   | `oracle.dispatch.original_funding_witnesses_disagree`                             | planned |
| `oracle/src/blockchain/dispatch-finality.ts:85` "Original Oracle dispatch is not canonical"                                                               | ValidationError            | evidence   | `oracle.dispatch.original_oracle_dispatch_is_not_canonical`                       | planned |
| `oracle/src/blockchain/dispatch-finality.ts:78` "Original Oracle dispatch remains unresolved"                                                             | ValidationError            | evidence   | `oracle.dispatch.original_oracle_dispatch_remains_unresolved`                     | planned |
| `oracle/src/blockchain/progression-receipt.ts:28` "Original Oracle transaction did not complete successfully"                                             | ValidationError            | evidence   | `oracle.dispatch.original_oracle_transaction_did_not_complete`                    | planned |
| `oracle/src/blockchain/funded-settlement-verifier.ts:54` "The funded trade does not belong to this independently witnessed Oracle deployment"             | ValidationError            | evidence   | `oracle.dispatch.the_funded_trade_does_not_belong`                                | planned |
| `oracle/src/core/trigger-manager.ts:96` "The original funded progression instruction cannot be replaced"                                                  | ValidationError            | evidence   | `oracle.dispatch.the_original_funded_progression_instruction_cannot`              | planned |
| `oracle/src/core/funded-settlement-instruction.ts:31` "The progression phase or trade differs from the original funded instruction"                       | ValidationError            | evidence   | `oracle.dispatch.the_progression_phase_or_trade_differs`                          | planned |
| `oracle/src/blockchain/progression-receipt.ts:33` "Unsupported Oracle progression receipt"                                                                | ValidationError            | evidence   | `oracle.dispatch.unsupported_oracle_progression_receipt`                          | planned |
| `gateway/src/core/ricardianClient.ts:157` "Ricardian document conflicts with history"                                                                     | 409 CONFLICT               | evidence   | `ricardian.ricardian_document_conflicts_with_history`                             | planned |
| `gateway/src/core/evidenceReadService.ts:131` "Trade has no Ricardian hash"                                                                               | 409 CONFLICT               | evidence   | `ricardian.trade_has_no_ricardian_hash`                                           | planned |
| `gateway/src/core/settlementStateMachine.ts:57` "Chain canonicality loss must retain the original operation for reconciliation"                           | 409 CONFLICT               | state      | `settlement.execution.chain_canonicality_loss_must_retain_the`                    | planned |
| `gateway/src/core/settlementStateMachine.ts:95` "Execution telemetry events cannot mutate settlement execution state"                                     | 409 CONFLICT               | state      | `settlement.execution.execution_telemetry_events_cannot_mutate_settlement`        | planned |
| `gateway/src/core/settlementStateMachine.ts:79` "Reconciliation events cannot mutate settlement execution state"                                          | 409 CONFLICT               | state      | `settlement.execution.reconciliation_events_cannot_mutate_settlement_execution`   | planned |
| `gateway/src/core/settlementStateMachine.ts:67` "Reconciliation events require a confirmed settlement handoff"                                            | 409 CONFLICT               | state      | `settlement.execution.reconciliation_events_require_a_confirmed_settlement`       | planned |
| `gateway/src/core/settlementStateMachine.ts:119` "Settlement execution event violates the handoff state machine"                                          | 409 CONFLICT               | state      | `settlement.execution.settlement_execution_event_violates_the_handoff`            | planned |
| `gateway/src/core/settlementExecutionBinding.ts:112` "An authenticated owning service is required"                                                        | 403 FORBIDDEN              | evidence   | `settlement.handoff.an_authenticated_owning_service_is_required`                  | planned |
| `gateway/src/core/settlementService.ts:207` "Execution binding correlation differs from handoff identity"                                                 | 409 CONFLICT               | evidence   | `settlement.handoff.execution_binding_correlation_differs_from_handoff`           | planned |
| `gateway/src/core/settlementExecutionBinding.ts:141` "Execution binding owner does not match authenticated service"                                       | 403 FORBIDDEN              | evidence   | `settlement.handoff.execution_binding_owner_does_not_match`                       | planned |
| `gateway/src/core/settlementExecutionBinding.ts:249` "Execution differs from the immutable typed handoff binding"                                         | 409 CONFLICT               | evidence   | `settlement.handoff.execution_differs_from_the_immutable_typed`                   | planned |
| `gateway/src/core/settlementExecutionBinding.ts:131` "Funded binding owner does not match authenticated service"                                          | 403 FORBIDDEN              | evidence   | `settlement.handoff.funded_binding_owner_does_not_match`                          | planned |
| `gateway/src/core/settlementExecutionBinding.ts:213` "Funding requires its original create-trade binding"                                                 | 409 CONFLICT               | evidence   | `settlement.handoff.funding_requires_its_original_create_trade`                   | planned |
| `gateway/src/core/inMemorySettlementStore.ts:74` "Handoff belongs to another service identity"                                                            | 403 FORBIDDEN              | evidence   | `settlement.handoff.handoff_belongs_to_another_service_identity`                  | planned |
| `gateway/src/core/settlementStore.ts:453` "Handoff belongs to another service identity"                                                                   | 403 FORBIDDEN              | evidence   | `settlement.handoff.handoff_belongs_to_another_service_identity`                  | planned |
| `gateway/src/core/inMemorySettlementStore.ts:84` "Handoff key belongs to a different execution binding"                                                   | 409 CONFLICT               | evidence   | `settlement.handoff.handoff_key_belongs_to_a_different`                           | planned |
| `gateway/src/core/settlementStore.ts:464` "Handoff key belongs to a different execution binding"                                                          | 409 CONFLICT               | evidence   | `settlement.handoff.handoff_key_belongs_to_a_different`                           | planned |
| `gateway/src/core/settlementService.ts:267` "Progression amount differs from its immutable funded instruction"                                            | 409 CONFLICT               | evidence   | `settlement.handoff.progression_amount_differs_from_its_immutable`                | planned |
| `gateway/src/core/settlementService.ts:240` "Progression differs from its original funded instruction"                                                    | 409 CONFLICT               | evidence   | `settlement.handoff.progression_differs_from_its_original_funded`                 | planned |
| `gateway/src/core/settlementAmount.ts:185` "Settlement handoff already exists with a different monetary intent"                                           | 409 CONFLICT               | evidence   | `settlement.handoff.settlement_handoff_already_exists_with_a`                     | planned |
| `gateway/src/core/settlementService.ts:221` "User-action handoff differs from immutable instructions"                                                     | 409 CONFLICT               | evidence   | `settlement.handoff.user_action_handoff_differs_from_immutable`                   | planned |
| `gateway/src/routes/settlement.ts:377` "Chain outcomes are recorded only from gateway-verified finalized evidence"                                        | 409 CONFLICT               | state      | `settlement.ingress.chain_outcomes_are_recorded_only_from`                        | planned |
| `gateway/src/routes/operations.ts:109` "Failed operation is not replayable"                                                                               | 409 CONFLICT               | state      | `settlement.ingress.failed_operation_is_not_replayable`                           | planned |
| `gateway/src/routes/settlement.ts:194` "Settlement ingress is disabled"                                                                                   | 403 FORBIDDEN              | state      | `settlement.ingress.settlement_ingress_is_disabled`                               | planned |
| `gateway/src/routes/settlement.ts:209` "Settlement ingress is disabled"                                                                                   | 403 FORBIDDEN              | state      | `settlement.ingress.settlement_ingress_is_disabled`                               | planned |
