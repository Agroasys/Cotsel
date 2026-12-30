# The scheduled review of order escrow V2. Without it the service reviews version 1 only. One indexer reads one escrow
# into its own database, so this names the indexer of version 2 and never the one of version 1.
variable "order_v2_reconciliation" {
  description = "Reviewed order escrow V2 deployment and the source of its signed funding exports."
  type = object({
    escrow_address       = string
    codehash             = string
    deployment_block     = number
    governance_source    = string
    governance_codehash  = string
    indexer_graphql_url  = string
    indexer_coverage_url = string
    funding_bucket       = string
    funding_key_id       = string
    funding_public_key   = string
  })
  default = null

  validation {
    condition = var.order_v2_reconciliation == null || (
      alltrue([for value in [var.order_v2_reconciliation.escrow_address, var.order_v2_reconciliation.governance_source] : can(regex("^0x[0-9a-fA-F]{40}$", value))]) &&
      alltrue([for value in [var.order_v2_reconciliation.codehash, var.order_v2_reconciliation.governance_codehash] : can(regex("^0x[0-9a-f]{64}$", value))]) &&
      var.order_v2_reconciliation.deployment_block > 0 &&
      alltrue([for value in [var.order_v2_reconciliation.indexer_graphql_url, var.order_v2_reconciliation.indexer_coverage_url] : can(regex("^https?://[^/]+/", value)) && !can(regex("^https?://([^/@]*@)?indexer-graphql\\.cotsel-staging\\.internal\\.?([:/]|$)", lower(value)))]) &&
      alltrue([for value in [var.order_v2_reconciliation.funding_bucket, var.order_v2_reconciliation.funding_key_id, var.order_v2_reconciliation.funding_public_key] : length(value) > 0])
    )
    error_message = "order_v2_reconciliation needs every address, code hash and funding value, and the indexer of version 2, which is not the one of version 1."
  }
}
