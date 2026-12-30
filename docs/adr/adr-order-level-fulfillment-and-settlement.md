# Order-level fulfillment and settlement

**Decision date:** 17 December 2026. This record applies the approved commercial model to the current repositories. It confers no deployment or execution authority.

**Change log**

- 22 December 2026: one active order per company pair. The inspector both companies appoint verifies quantity and quality at every agreed handover. A carrier, facility or operator can no longer verify its own evidence. This replaces the earlier rule on documentary proof from carriers and facilities.
- 22 December 2026, second revision: an independent inspector is required only at the stages the signed terms name. Where the signed terms authorize it, a carrier or facility can establish custody, delivery and weight from its own records. The inspection period starts without any action by the buyer. Version 2 enforces the signed remedies for non-performance, corrections, silence and disputes.
- 23 December 2026: the inspection pauses during every review, and the buyer gets that time back. An issue that ended no longer stops the signed silence rule. The marketplace and the escrow use the same rules for silence and cure. Governance can execute an earned payment in full if the Oracle is lost after the long stop.
- 25 December 2026: an order can sign a delivery term. The term decides which evidence shows that the supplier delivered. Payment then depends on the agreed scope and documents, and a weight is only a record. The companies can also sign a review of loss documents for goods that were totally lost after risk passed. Orders signed before this keep their policy and hash.

## Scope

The initial release uses two order-level payments and one acceptance workflow. It keeps the existing 60/40 settlement economics and fees. Partial and shared physical movements keep independent evidence and quantities. Payments per movement are out of scope.

## Business identity and data ownership

- Agroasys Marketplace owns the commercial order. The stable Agroasys Order ID anchors one buyer company, one supplier company, one obligation, and the applicable immutable terms history. Keep the current one-product rule for new orders. A buyer company and a supplier company have at most one active order. A new order can start once the earlier one is closed and holds no open obligation. Resolve the supplier via the listing and preserve the agreed party snapshot. Use existing company membership and permissions for access. Legacy records can have nullable company identifiers and require their existing compatibility paths.
- A commercial order has one logical Ricardian agreement with signed revisions. Bind each consequential action to the exact revision. Profile edits, operational addresses, tracking details and estimates never rewrite a signed agreement.
- Fulfillment owns assigned-provider quotations, order events and reported cargo quantities. A quotation is a commercial offer for services. A booking is an operational confirmation. Each order can have several booking and tracking references and optional equipment, seal and document references. A reference may recur across orders. Orders, evidence and access are always scoped by Order ID.
- Documents and Evidence owns stored objects, clearance and retrieval. Fulfillment owns the order-specific assertion made with a document. A clean attachment is evidence that the file was screened and associated with the order. Documentary admissibility and quantity allocation require their own decision. A shared commercial document needs independently verified order-specific quantity attribution. Never infer equivalent goods from identical booking numbers.
- Fulfillment maintains one customer-visible timeline. Preserve exact reported quantities and their issuer's units. Derive canonical net commodity quantities through authorized validation. Keep original terms and evidence history, including corrections and disputed observations. Compare eligible receipt evidence with agreed coverage, location, access and documentary prerequisites before establishing inspection eligibility. Signed terms state applicable tolerances and payment-adjustment rules.
- Settlement owns the order handoff and its funded binding. Use one canonical order commitment, one reservation and one funded identity for a prospectively enrolled order. The identity includes version, chain, deployment, on-chain trade, parties, asset, amounts, policy and contract hashes. Reuse the existing execution identity and reconciliation paths. Chain events establish payment outcomes. Finance posts the confirmed outcomes to the ledger. Keep legacy funded bindings with their original protocol, deployment and asset.
- Disputes remain order-level. The case can reference specific evidence and disputed quantities. On-chain protection, governance approval, financial execution and reconciliation remain distinct records.

## Carrier updates and delivery evidence

The logistics partner supplies physical movement and custody evidence for its booked service. An agreed receiving facility can attest handover and net quantity. Where the signed terms require independent inspection, the buyer and supplier appoint one inspector before funding. The inspector verifies net quantity and quality at the stages those terms name. Competent authorities issue regulatory documents. The buyer or authorized representative establishes contractual acceptance. Agroasys checks each source and associates the evidence with its order. The initial release uses authorized manual reporting, supporting documents and standard tracking references.

Read locations from the booking, the carrier update and the signed order terms as applicable. Use the same workflow for every port and corridor.

| Timeline milestone                   | Source and meaning                                                                                                                                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arrived at destination port          | The ocean carrier confirms arrival at the named port. Terminal release and onward transportation have their own events when available.                                                                                  |
| Cleared by customs                   | Record evidence issued by the competent authority. The logistics provider may relay it for the relevant order.                                                                                                          |
| Delivered to the agreed recipient    | When the booked carrier handles inland delivery, use its proof of delivery. When the buyer arranges collection or inland transport, use evidence from the buyer or its designated haulier as agreed in the order terms. |
| Available for contractual inspection | Apply the signed requirements for delivery coverage, named location, verified access, supporting documents and delivered notice. Use the signed duration for the order.                                                 |
| Accepted                             | The buyer records contractual acceptance through the order workflow. The carrier's delivery evidence establishes physical handover.                                                                                     |

Before relying on a carrier's records, confirm the proof-of-delivery format and whether it is issued per booking, per delivery or per order. Confirm which fields show receipt time, receiving party, delivery location, covered quantity and a source reference. Keep carrier names, quotes and account details in private documentation.

## Customer delivery updates

Show one order status and the next buyer action. Keep raw carrier reports, quantity reconciliation, and provisional exceptions in Operations and the assigned carrier workflow. Operations publishes a concise update when confirmed information changes the delivery plan or the buyer's next action. For a planned partial handover, show that part of the order is ready and display the estimated date for the remainder if known. Publish a confirmed shortage that affects fulfillment. An estimated date does not amend the signed delivery deadline.

Use one order-level Report a problem action. An authorized buyer can report missed delivery once the signed deadline has passed. After a verified handover, the buyer can report shortages even if the full-order inspection clock has not opened. Intake creates an operational and commercial review. Only the approved protocol and governance can authorize financial protection and relief.

## Verified quantity coverage

Use one admissible receipt for the entire order when it identifies the order and confirms the required coverage. Where the carrier supplies partial receipts, combine the quantities supported by eligible, distinct evidence against the same order. For a shared transport document, require the issuer or the designated receiving party to identify the portion attributable to each order. A shared document without that breakdown stays available for review and cannot establish coverage.

Check source, authorization, order and terms revision, quantity and unit, named delivery point and document identity. Use the issuer's stable receipt identifier and distinguishable line when sharing requires one. Apply only the agreed tolerance. Prevent repeated or overlapping evidence from increasing verified coverage. Preserve corrections, and limit shared-document access to the parties entitled to see it. Carrier bookings, equipment numbers and individual movements remain operational references.

Treat evidence from the agreed carrier or receiving facility as a report of the handover point, recipient and quantity. At a stage where the signed terms name an inspector, only that inspector verifies the order-attributable net quantity and quality. Require the signed supporting documents and the inspector's report there. At other stages, the source that the signed terms authorize can establish custody, delivery and weight from its own records. That evidence never establishes quality or acceptance. Replacing the inspector needs a revision both companies accept. Preserve the source quantity and unit. Use exact conversions between weight units. Define conversions involving package counts or gross weight in the agreement or require documented net weight.

Inspect partial cargo as soon as it is available. Record acceptance of the inspected portion separately from order-level acceptance. Start the order-level clock when verified coverage and access meet the signed conditions and the applicable notice has been delivered. Use the readiness and notice timestamps. The buyer does not have to confirm receipt, and Operations does not have to approve the start. The buyer can accept or report a problem at any time in the period. Valid order-level acceptance makes the final payment eligible immediately. If the buyer stays silent for the whole period, the order is accepted only when both companies signed that rule and no dispute, correction or access problem is open.

Not responding is different from being unable to inspect. A buyer who cannot reach or inspect the goods reports an access problem. Payment then waits until the report is reviewed. The buyer gets back the time that the review took if the goods were accessible all along. Otherwise it replaces the evidence, and silence counts only after a new signed inspection period.

When a material correction invalidates a prerequisite, suspend affected outstanding eligibility and route the case for review. Preserve the earlier evidence, previously finalized payments and vested entitlements. Preserve the contractual clock history. Apply any adjustment only under a signed rule, agreed amendment or authorized resolution.

## Transition authority

| Concern               | Transition                                                         | Authority and prerequisite                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commercial            | Created → terms agreed → agreement signed                          | Authorized company actors, current version and evidence of applicable bilateral consent                                                                                                                             |
| Logistics             | Quote offered → accepted → booking confirmed                       | Existing quotation and assignment workflow, then assigned operator with booking evidence and estimated schedule recorded separately                                                                                 |
| Origin custody        | Reported receipt → verified origin coverage                        | Assigned party records evidence. Authorized verification applies order-specific attribution, agreed named custody, measured quantity and required documents                                                         |
| Documentary readiness | Submitted → verified, rejected or superseded                       | Order-authorized verifier records the issuer, document version, reason and evidence. Screening alone never authorizes a transition                                                                                  |
| Settlement            | Funding reserved → funded → first tranche confirmed                | Signed deployment-bound buyer authorization and reconciled funding, then authorized release against the signed origin conditions                                                                                    |
| Logistics             | Dispatched → in transit → arrived → contractual delivery           | Assigned operator records occurrences. Verify contractual recipient, named delivery point, admissible proof and aggregate coverage before full delivery                                                             |
| Inspection            | Unavailable → available → accepted, disputed or eligible by expiry | Verify access, location, coverage, documents and applicable notice. Buyer acceptance makes the remaining tranche eligible immediately. Signed expiry rules and absence of a hold are required for deemed acceptance |
| Dispute               | Reported → protection pending → protected → resolved               | Authorized intake, confirmed on-chain hold, then governed allocation bound to the trade, policy, balance, governance epoch and protection state                                                                     |
| Execution             | Eligible → authorized → submitted → confirmed → reconciled         | Existing execution boundaries and idempotency. Reserve ambiguous instructions and reconcile before retry. Suspend competing actions when chain state is uncertain                                                   |
| Closure               | Active → closed                                                    | Confirmed terminal financial outcome and reconciliation. Continue servicing protected or ambiguous obligations                                                                                                      |

Generic status edits and operator events must be incapable of asserting verified acceptance or independently granting a payment. Legacy behavior must be explicitly routed and reviewed before enabling any new cohort. A missing evidence or policy approval fails closed.

## Settlement policy and accounting

Implement a prospective immutable escrow version only after the fulfillment prerequisites are verified. Bind a typed policy and readable agreement to the same parties, order, exact funding values, asset and deployment. EIP-712 provides the encoding and domain separation. Nonces, expiry, version checks and one-time execution protect against replay separately. Preserve the existing recovery registry principles, role separation and approval thresholds. The SDK policy engine provides application rules and is not the on-chain implementation of a party-signed policy. [EIP-712](https://eips.ethereum.org/EIPS/eip-712)

Use deterministic integer amounts. Current launch code rounds percentage calculations to cents, with a 0.5% fee for each party, a 60% gross first tranche less the supplier fee, the balance of gross goods value as the final tranche, and 4 USDC in order-level support fees. Explicitly funded logistics and platform fees accrue to treasury at stage one in the legacy implementation. Preserve ordinary economics. Require approval for exceptional fee allocation and for terminal remedies affecting previously transferred funds.

Funded value equals confirmed supplier payment, confirmed buyer refund, accrued or withdrawn funded fee liabilities, and remaining protected value. Governed split resolution consumes the applicable remaining refundable amount exactly under the signed rules and pays only bound recipients. Account for earlier payouts and prevent competing terminal actions. Retain automatic direct transfer unless a separately evidenced transfer failure requirement warrants changing the model.

Keep operational estimates separate from signed deadlines. Require bounded policy inputs and approved rules for notice, cure, amendments, dispute authority and long-stop remedies. The authoritative timestamp for a financial deadline must be aligned with confirmed eligibility and applicable notice. Retain the occurrence time as a separate audit fact. Delayed recording cannot retroactively consume the buyer's inspection opportunity. Preserve the existing activation hold. Shared references, application reservations and unconfirmed transactions convey no on-chain protection.

### Delivery term and total loss

A policy without a delivery term keeps the original typed hash and pays on the signed weight range. A policy with a term (FCA, FOB, CIP or CIF) hashes that original policy together with the term, the loss review period and the required loss documents. The two forms have different type hashes, so a signature for one never authorizes the other.

The Oracle can open the loss review only after the origin release, only when both companies signed one, and only against the signed document requirements. It records a loss and never a delivery. The buyer has the signed period to accept or dispute, and corrections, disputes and signed silence work as in an inspection. A loss after the delivery deadline leaves payment to acceptance or governance. If the goods arrive after all, the correction starts the full signed inspection period. A transport incident alone changes no payment.

A governed correction names what it puts in the place of the reviewed evidence: the same evidence, a delivery or a loss. The contract checks the replacement as strictly as the first report. A delivery cannot be dated before the recorded handover or dispatch, and needs the dispatch evidence. A loss needs the signed loss documents. The new evidence and its notice are bound to the correction.

One exception applies. If silence already earned the payment before the issue was raised, a correction gives no new review period. The contract records the new evidence, and the payment stays earned. The buyer can still claim under the signed contract. An issue raised in time keeps its full review.

In all other cases, the buyer never loses time through a correction. New loss documents start the full signed loss review again. Goods that appear after a reported loss get at least the full inspection period. A corrected delivery gets the signed reinspection period. Without a signed reinspection period, silence no longer accepts, so the payment waits for the buyer or for governance. A correction never moves a deadline to an earlier time.

Freight and insurance are separate from the goods value. They never enter the fee base or the two supplier payments.

## Compatibility and rollout

The escrow is immutable. A new correction form needs a new deployment, and an existing deployment keeps its own ABI. The activation hold keeps version 2 from holding real funds, so this change moves no order.

The SDK still reads the earlier form of a correction. When it names no corrected delivery, it means `unchanged`. When it names one, the SDK refuses it and asks for the new form, because the earlier form states no notice for the buyer.

Before a rollout, stop the Oracle mutation workers and let every submitted order command reach a final result. A stored command in the earlier form no longer matches its digest, so the services refuse it. Then apply the Oracle schema change, deploy the Oracle, and deploy the Gateway and the callers last. For a rollback, stop the workers and drain the commands again. Restore the earlier services only while no loss review is stored, because they cannot read one. Keep the schema change, because it only permits more values. Keep the activation hold closed in both directions.

Keep additive persistence and wire changes. Retain historical order terms, shipments, agreements and funded bindings. Use explicit deployment and capability routing before new enrollment. Keep migration, ABI parity, cross-language vectors, protected execution and independent audit as promotion evidence. Deployment, real funds, production changes and removal of the activation hold remain outside this implementation authority.
