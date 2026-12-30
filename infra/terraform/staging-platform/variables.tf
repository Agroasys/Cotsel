variable "account_id" {
  description = "AWS account that owns the Agroasys staging control plane."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "AWS workload region approved for Agroasys and Cotsel staging."
  type        = string
  default     = "ap-south-1"

  validation {
    condition     = var.region == "ap-south-1"
    error_message = "Cotsel staging is approved only for ap-south-1."
  }
}

variable "environment" {
  description = "Deployment environment. This root is intentionally staging-only."
  type        = string
  default     = "staging"

  validation {
    condition     = var.environment == "staging"
    error_message = "This Terraform root may only manage staging."
  }
}

variable "state_bucket" {
  description = "Shared Agroasys Terraform state bucket."
  type        = string
  default     = "agroasys-tfstate-655177116834"
}

variable "state_bucket_region" {
  description = "Region of the shared Terraform state bucket."
  type        = string
  default     = "eu-north-1"
}

variable "origin_certificate_arn" {
  description = "ACM certificate in ap-south-1 for the CloudFront-to-ALB origin hostname."
  type        = string

  validation {
    condition = can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):acm:ap-south-1:[0-9]{12}:certificate/[0-9a-f-]+$",
      var.origin_certificate_arn,
    ))
    error_message = "origin_certificate_arn must identify an ap-south-1 ACM certificate."
  }
}

variable "edge_certificate_arn" {
  description = "ACM certificate in us-east-1 for the public CloudFront gateway hostname."
  type        = string

  validation {
    condition = can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):acm:us-east-1:[0-9]{12}:certificate/[0-9a-f-]+$",
      var.edge_certificate_arn,
    ))
    error_message = "edge_certificate_arn must identify a us-east-1 ACM certificate for CloudFront."
  }
}

variable "public_gateway_domain_name" {
  description = "Canonical public staging hostname for the Cotsel gateway edge."
  type        = string
  default     = "cotsel.sys.agroasys.com"

  validation {
    condition     = var.public_gateway_domain_name == "cotsel.sys.agroasys.com"
    error_message = "The Cotsel staging gateway hostname must remain cotsel.sys.agroasys.com."
  }
}

variable "gateway_image_tag" {
  description = "Immutable Git commit SHA image tag shared by the bundled Cotsel runtime containers."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.gateway_image_tag))
    error_message = "gateway_image_tag must be a 40-character lowercase Git commit SHA."
  }
}

variable "base_sepolia_escrow_codehash" {
  description = "Reviewed keccak256 of the deployed escrow runtime bytecode. The indexer refuses to start when the address serves different code."
  type        = string

  validation {
    condition = (
      can(regex("^0x[0-9a-fA-F]{64}$", var.base_sepolia_escrow_codehash)) &&
      lower(var.base_sepolia_escrow_codehash) != "0x0000000000000000000000000000000000000000000000000000000000000000"
    )
    error_message = "base_sepolia_escrow_codehash must be a non-zero 32-byte hex string."
  }
}

variable "escrow_abi_fingerprint" {
  description = "Reviewed sha256 over the sorted escrow event signature set. The indexer refuses to start when its built ABI differs."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.escrow_abi_fingerprint))
    error_message = "escrow_abi_fingerprint must be a lowercase sha256 hex digest."
  }
}

variable "base_sepolia_escrow_address" {
  description = "Reviewed Base Sepolia escrow deployment consumed by the staging runtime."
  type        = string

  validation {
    condition = (
      can(regex("^0x[0-9a-fA-F]{40}$", var.base_sepolia_escrow_address)) &&
      lower(var.base_sepolia_escrow_address) != "0x0000000000000000000000000000000000000000"
    )
    error_message = "base_sepolia_escrow_address must be a non-zero EVM address."
  }
}

variable "base_sepolia_contract_start_block" {
  description = "Deployment block from which the Base Sepolia indexer starts."
  type        = number

  validation {
    condition = (
      var.base_sepolia_contract_start_block >= 1 &&
      floor(var.base_sepolia_contract_start_block) == var.base_sepolia_contract_start_block
    )
    error_message = "base_sepolia_contract_start_block must be a positive integer."
  }
}

variable "base_sepolia_usdc_address" {
  description = "Reviewed Base Sepolia USDC address consumed by the staging runtime."
  type        = string

  validation {
    condition = (
      can(regex("^0x[0-9a-fA-F]{40}$", var.base_sepolia_usdc_address)) &&
      lower(var.base_sepolia_usdc_address) != "0x0000000000000000000000000000000000000000"
    )
    error_message = "base_sepolia_usdc_address must be a non-zero EVM address."
  }
}

variable "oracle_signing_policy_json" {
  description = "Reviewed Oracle signer identity, transaction types and explicit gas, fee and native-cost limits. Empty prevents managed Oracle startup."
  type        = string
  default     = ""
  validation {
    condition     = var.oracle_signing_policy_json == "" || can(jsondecode(var.oracle_signing_policy_json))
    error_message = "oracle_signing_policy_json must be empty or valid JSON. Runtime enforces the exact policy schema."
  }
}

variable "oracle_kms_expected_address" {
  description = "Independently reviewed EVM address derived from the staging Oracle KMS key. Empty keeps the legacy signer disabled from KMS activation."
  type        = string
  default     = ""

  validation {
    condition = (
      var.oracle_kms_expected_address == "" ||
      (
        can(regex("^0x[0-9a-fA-F]{40}$", var.oracle_kms_expected_address)) &&
        lower(var.oracle_kms_expected_address) != "0x0000000000000000000000000000000000000000"
      )
    )
    error_message = "oracle_kms_expected_address must be empty or a non-zero EVM address."
  }
}

variable "relayer_kms_expected_address" {
  description = "Independently reviewed EVM address derived from the staging relayer KMS key. Empty keeps relayer signing inactive."
  type        = string
  default     = ""

  validation {
    condition = (
      var.relayer_kms_expected_address == "" ||
      (
        can(regex("^0x[0-9a-fA-F]{40}$", var.relayer_kms_expected_address)) &&
        lower(var.relayer_kms_expected_address) != "0x0000000000000000000000000000000000000000"
      )
    )
    error_message = "relayer_kms_expected_address must be empty or a non-zero EVM address."
  }
}

variable "gasless_execution_enabled" {
  description = "Enables gas-sponsored execution only after durable nonce and relayer runtime evidence is accepted."
  type        = bool
  default     = false

  validation {
    condition = !var.gasless_execution_enabled || (
      var.gasless_execution_policy != null &&
      var.gateway_desired_count == 1 &&
      var.relayer_kms_expected_address != ""
    )
    error_message = "Gasless activation requires an explicit execution spending and capacity policy, exactly one gateway writer, and a reviewed relayer KMS address."
  }
}

variable "gasless_execution_policy" {
  description = "Shared gateway and relayer spend caps, plus the gateway balance and burst-hour capacity policy. Null preserves the stopped execution defaults. Wei values are canonical decimal strings."
  type = object({
    max_gas_limit                          = number
    max_fee_per_gas_wei                    = string
    max_native_cost_wei                    = string
    min_executor_balance_wei               = string
    low_balance_alert_wei                  = string
    capacity_target_tx_per_day             = number
    capacity_burst_multiplier_basis_points = number
    capacity_safety_margin_basis_points    = number
  })
  default = null

  validation {
    condition = var.gasless_execution_policy == null ? true : alltrue([
      for value in [
        var.gasless_execution_policy.max_fee_per_gas_wei,
        var.gasless_execution_policy.max_native_cost_wei,
        var.gasless_execution_policy.min_executor_balance_wei,
        var.gasless_execution_policy.low_balance_alert_wei,
      ] : can(regex("^[1-9][0-9]*$", value))
    ])
    error_message = "Every gasless wei limit must be a positive canonical decimal string."
  }

  validation {
    condition = var.gasless_execution_policy == null ? true : alltrue([
      for value in [
        var.gasless_execution_policy.max_gas_limit,
        var.gasless_execution_policy.capacity_target_tx_per_day,
        var.gasless_execution_policy.capacity_burst_multiplier_basis_points,
        var.gasless_execution_policy.capacity_safety_margin_basis_points,
      ] : value > 0 && floor(value) == value
    ]) && var.gasless_execution_policy.capacity_safety_margin_basis_points >= 10000
    error_message = "Gas and capacity settings must be positive integers, with a safety margin of at least 10000 basis points."
  }

  validation {
    condition = var.gasless_execution_policy == null ? true : try(
      tonumber(var.gasless_execution_policy.max_native_cost_wei) >= var.gasless_execution_policy.max_gas_limit * tonumber(var.gasless_execution_policy.max_fee_per_gas_wei) &&
      tonumber(var.gasless_execution_policy.low_balance_alert_wei) >= tonumber(var.gasless_execution_policy.min_executor_balance_wei),
      false,
    )
    error_message = "The native spend cap must cover gas times fee, and the alert threshold must cover the minimum balance."
  }
}

variable "backend_settlement_callback_url" {
  description = "Canonical Agroasys staging callback endpoint for Cotsel execution events."
  type        = string
  default     = "https://api.staging.agroasys.com/api/v1/settlement-handoffs/cotsel/callbacks/execution-events"

  validation {
    condition = (
      var.backend_settlement_callback_url ==
      "https://api.staging.agroasys.com/api/v1/settlement-handoffs/cotsel/callbacks/execution-events"
    )
    error_message = "backend_settlement_callback_url must remain the canonical direct staging callback URL."
  }
}

variable "gateway_desired_count" {
  description = "Number of Cotsel gateway tasks to run in staging. Keep zero until the runtime-convergence plan is accepted."
  type        = number
  default     = 0

  validation {
    condition     = contains([0, 1, 2], var.gateway_desired_count)
    error_message = "gateway_desired_count must be 0, 1, or 2 for the staged convergence sequence."
  }
}

variable "indexer_desired_count" {
  description = "Number of Cotsel indexer tasks to run in staging. Keep zero until database migration and RPC preflight evidence are accepted."
  type        = number
  default     = 0

  validation {
    condition     = contains([0, 1], var.indexer_desired_count)
    error_message = "indexer_desired_count must be 0 or 1 for the staged cutover."
  }
}

variable "reconciliation_desired_count" {
  description = "Number of Cotsel reconciliation tasks to run in staging. Keep zero until indexer catch-up and database migration evidence are accepted."
  type        = number
  default     = 0

  validation {
    condition     = contains([0, 1], var.reconciliation_desired_count)
    error_message = "reconciliation_desired_count must be 0 or 1 for the staged cutover."
  }
}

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

variable "oracle_desired_count" {
  description = "Number of KMS-backed Oracle tasks to run in staging. Keep zero until signer isolation and address-binding evidence are accepted."
  type        = number
  default     = 0

  validation {
    condition     = contains([0, 1], var.oracle_desired_count)
    error_message = "oracle_desired_count must be 0 or 1 for the staged cutover."
  }
}

variable "relayer_desired_count" {
  description = "Number of KMS-backed relayer tasks to run in staging. Keep zero until signer isolation and nonce-safety evidence are accepted."
  type        = number
  default     = 0

  validation {
    condition     = contains([0, 1], var.relayer_desired_count)
    error_message = "relayer_desired_count must be 0 or 1 for the staged cutover."
  }
}

variable "ricardian_desired_count" {
  description = "Number of Cotsel Ricardian tasks to run in staging. Keep zero until its runtime preflight is accepted."
  type        = number
  default     = 0

  validation {
    condition     = var.ricardian_desired_count >= 0 && var.ricardian_desired_count <= 1
    error_message = "ricardian_desired_count must be 0 or 1 for the staged cutover."
  }
}

variable "treasury_desired_count" {
  description = "Number of Cotsel Treasury tasks to run in staging. Keep zero until the database bootstrap evidence is accepted."
  type        = number
  default     = 0

  validation {
    condition     = var.treasury_desired_count >= 0 && var.treasury_desired_count <= 1
    error_message = "treasury_desired_count must be 0 or 1 for the staged cutover."
  }
}

variable "treasury_gateway_api_key_id" {
  description = "Service API key identifier the dashboard gateway presents to Treasury. Treasury accepts a delegated operator identity only from this caller, so the value is a reviewed control decision and not a credential."
  type        = string
  default     = "cotsel-gateway-treasury-staging-v1"

  validation {
    condition     = length(trimspace(var.treasury_gateway_api_key_id)) > 0
    error_message = "treasury_gateway_api_key_id must name the configured gateway-to-treasury API key."
  }
}

variable "ricardian_gateway_api_key_id" {
  description = "Service API key identifier the dashboard gateway presents to Ricardian. Ricardian accepts a delegated platform tenant only from this caller, so the value is a reviewed control decision and not a credential."
  type        = string
  default     = "cotsel-gateway-ricardian-staging-v1"

  validation {
    condition     = length(trimspace(var.ricardian_gateway_api_key_id)) > 0
    error_message = "ricardian_gateway_api_key_id must name the configured gateway-to-ricardian API key."
  }
}

variable "treasury_provider_callback_secret_populated" {
  description = "Set true only after the treasury-provider-callback secret holds a current version. The Treasury task references that secret when true; an unresolvable secret reference fails task startup, so the default leaves callbacks verified and refused rather than unverified and accepted."
  type        = bool
  default     = false
}

variable "service_role_permissions_boundary_arn" {
  description = "Permissions boundary required for Cotsel staging ECS task and execution roles."
  type        = string
  default     = "arn:aws:iam::655177116834:policy/agroasys-cotsel-staging-service-role-boundary"

  validation {
    condition = can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):iam::[0-9]{12}:policy/agroasys-cotsel-staging-service-role-boundary$",
      var.service_role_permissions_boundary_arn,
    ))
    error_message = "service_role_permissions_boundary_arn must be the Cotsel staging service role boundary policy ARN."
  }
}

variable "database_bootstrap_permissions_boundary_arn" {
  description = "Permissions boundary required for the one-off Cotsel staging database bootstrap execution role."
  type        = string
  default     = "arn:aws:iam::655177116834:policy/agroasys-cotsel-staging-db-bootstrap-boundary"

  validation {
    condition = can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):iam::[0-9]{12}:policy/agroasys-cotsel-staging-db-bootstrap-boundary$",
      var.database_bootstrap_permissions_boundary_arn,
    ))
    error_message = "database_bootstrap_permissions_boundary_arn must be the dedicated Cotsel staging database bootstrap boundary policy ARN."
  }
}

variable "database_entitlement_verification_permissions_boundary_arn" {
  description = "Permissions boundary required for the one-off Cotsel staging database entitlement verifier execution role."
  type        = string
  default     = "arn:aws:iam::655177116834:policy/agroasys-cotsel-staging-db-entitlement-verification-boundary"

  validation {
    condition = can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):iam::[0-9]{12}:policy/agroasys-cotsel-staging-db-entitlement-verification-boundary$",
      var.database_entitlement_verification_permissions_boundary_arn,
    ))
    error_message = "database_entitlement_verification_permissions_boundary_arn must be the dedicated Cotsel staging database entitlement verifier boundary policy ARN."
  }
}

variable "database_parity_verification_permissions_boundary_arn" {
  description = "Permissions boundary required for the one-off Cotsel staging database parity verifier execution role."
  type        = string
  default     = "arn:aws:iam::655177116834:policy/agroasys-cotsel-staging-db-parity-verification-boundary"

  validation {
    condition = can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):iam::[0-9]{12}:policy/agroasys-cotsel-staging-db-parity-verification-boundary$",
      var.database_parity_verification_permissions_boundary_arn,
    ))
    error_message = "database_parity_verification_permissions_boundary_arn must be the dedicated Cotsel staging database parity verifier boundary policy ARN."
  }
}

variable "log_retention_days" {
  description = "CloudWatch retention for staging service logs."
  type        = number
  default     = 30

  validation {
    condition     = contains([30, 60, 90, 120, 150, 180, 365], var.log_retention_days)
    error_message = "log_retention_days must be an AWS-supported value of at least 30 days."
  }
}

# The edge policy starts managed groups in count mode. A group moves to blocking only after
# reviewers inspect redacted staging matches and record the false-positive decision.
variable "managed_rule_groups" {
  description = "AWS managed WAF rule groups for the Cotsel CloudFront gateway."
  type        = list(string)
  default = [
    "AWSManagedRulesAmazonIpReputationList",
    "AWSManagedRulesKnownBadInputsRuleSet",
    "AWSManagedRulesCommonRuleSet",
    "AWSManagedRulesSQLiRuleSet",
  ]
}

variable "blocking_rule_groups" {
  description = "Managed WAF rule groups approved to block after count-mode review."
  type        = list(string)
  default     = []
}

variable "edge_rate_limit_per_five_minutes" {
  description = "CloudFront viewer requests per IP in five minutes before the edge blocks."
  type        = number
  default     = 2000

  validation {
    condition     = var.edge_rate_limit_per_five_minutes >= 100
    error_message = "edge_rate_limit_per_five_minutes must be at least 100."
  }
}

variable "demo_disable_indexer_alerts" {
  description = "Disable indexer alert delivery only for the selected Base Sepolia demo deployment."
  type        = bool
  default     = false

  validation {
    condition = (
      !var.demo_disable_indexer_alerts || (
        var.environment == "staging" &&
        lower(var.base_sepolia_escrow_address) == "0xe8787748547a6ce40287cde678a58e385b65d069"
      )
    )
    error_message = "Disabling alerts is permitted only for the selected Base Sepolia staging demo."
  }
}

variable "new_trade_intake_paused" {
  type        = bool
  default     = true
  description = "Stop new escrow exposure while preserving existing-trade processing. Resume only after accepted cohort evidence."
}
