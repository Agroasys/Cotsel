# Cotsel Dashboard Gateway

Use the [Gateway operations runbook](../docs/runbooks/dashboard-gateway-operations.md) to configure and operate the service. The [OpenAPI index](../docs/api/cotsel-dashboard-gateway.openapi.yml) links to the path and schema definitions.

## Settlement investigation

The [V1 Oracle execution endpoint](../docs/runbooks/api-gateway-boundary.md) returns HTTP 409 with `error.details.reason` set to `compliance_hold` when Compliance blocks progression. It returns HTTP 503 if the compliance read fails. Neither response dispatches to the Oracle. Retry the same request with its original progression key only after the block clears or the read recovers.

- The reconciliation list provides bounded exception queues. Open a handoff by its handoff ID. The detail carries exact units when the source supplies them and preserves attempt and delivery evidence separately.
- The trade evidence read supplies the trade projection and compliance records. Governance records are optional. Use the handoff detail for a particular handoff and keep the trade-level projection labeled separately.
- The containment read relates verified signed findings and freeze-review information to recorded resumption actions. The upstream commercial owner supplies evidence for business corrections and acceptance.

## Reviews and recovery

- The approvals ledger reads recorded actions. The proposal review route only labels a signer eligible after binding and permission checks and successful read-only simulation against the configured contract. Preparation, signing and broadcast remain separate.
- The evidence registry lists unsigned manifests. Retrieval and download preserve the manifest ID and digest. Generation requires Gateway write authorization and an idempotency key.
- Inspect a durable command by ID. The operator may schedule one eligible pre-signing recovery with a current generation, replay grant, recent step-up and idempotency key. HTTP 202 records scheduling. Read command status for the outcome.
