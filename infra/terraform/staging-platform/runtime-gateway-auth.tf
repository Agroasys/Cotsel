variable "base_sepolia_recovery_registry" {
  description = "Recovery registry of the deployed staging escrow cohort: its address, or none for an escrow without one. The governance scan refuses an on-chain registry that differs."
  type        = string

  validation {
    condition = (
      var.base_sepolia_recovery_registry == "none" ||
      (
        can(regex("^0x[0-9a-fA-F]{40}$", var.base_sepolia_recovery_registry)) &&
        lower(var.base_sepolia_recovery_registry) != "0x0000000000000000000000000000000000000000"
      )
    )
    error_message = "base_sepolia_recovery_registry must be none or a non-zero EVM address."
  }
}

locals {
  dashboard_cors_allowed_origins = join(",", concat(
    ["https://agroasys.com", "https://app.agroasys.com"],
    var.dashboard_origin == "" ? [] : [var.dashboard_origin],
  ))

  gasless_policy_environment = var.gasless_execution_policy == null ? [] : [
    { name = "GATEWAY_GASLESS_MAX_GAS_LIMIT", value = tostring(var.gasless_execution_policy.max_gas_limit) },
    { name = "GATEWAY_GASLESS_MAX_FEE_PER_GAS_WEI", value = var.gasless_execution_policy.max_fee_per_gas_wei },
    { name = "GATEWAY_GASLESS_MAX_NATIVE_COST_WEI", value = var.gasless_execution_policy.max_native_cost_wei },
    { name = "GATEWAY_GASLESS_MIN_EXECUTOR_BALANCE_WEI", value = var.gasless_execution_policy.min_executor_balance_wei },
    { name = "GATEWAY_GASLESS_LOW_BALANCE_ALERT_WEI", value = var.gasless_execution_policy.low_balance_alert_wei },
    { name = "GATEWAY_GASLESS_CAPACITY_TARGET_TX_PER_DAY", value = tostring(var.gasless_execution_policy.capacity_target_tx_per_day) },
    { name = "GATEWAY_GASLESS_CAPACITY_BURST_MULTIPLIER_BASIS_POINTS", value = tostring(var.gasless_execution_policy.capacity_burst_multiplier_basis_points) },
    { name = "GATEWAY_GASLESS_CAPACITY_SAFETY_MARGIN_BASIS_POINTS", value = tostring(var.gasless_execution_policy.capacity_safety_margin_basis_points) },
    { name = "GATEWAY_GASLESS_CAPACITY_FAIL_CLOSED", value = "true" },
  ]
  gateway_environment = concat([
    { name = "AWS_REGION", value = var.region },
    { name = "COTSEL_ENVIRONMENT", value = "staging" },
    { name = "DB_HOST", value = local.postgres_host },
    { name = "DB_NAME", value = "cotsel_gateway" },
    { name = "DB_PORT", value = "5432" },
    { name = "DB_SSL_MODE", value = "verify-full" },
    { name = "GATEWAY_ALLOW_INSECURE_DOWNSTREAM_AUTH", value = "false" },
    { name = "GATEWAY_AUTH_BASE_URL", value = "http://127.0.0.1:3005" },
    { name = "GATEWAY_CHAIN_ID", value = tostring(local.base_sepolia_chain_id) },
    { name = "GATEWAY_COMMIT_SHA", value = var.gateway_image_tag },
    { name = "GATEWAY_CONTRACT_ADDRESS_REQUIRED", value = "true" },
    { name = "GATEWAY_CORS_ALLOWED_ORIGINS", value = local.dashboard_cors_allowed_origins },
    { name = "GATEWAY_ENABLE_MUTATIONS", value = tostring(var.gateway_enable_mutations) },
    { name = "GATEWAY_ESCROW_ADDRESS", value = var.base_sepolia_escrow_address },
    { name = "GATEWAY_EXPLORER_BASE_URL", value = local.base_sepolia_explorer_url },
    { name = "GATEWAY_GASLESS_EXECUTION_ENABLED", value = tostring(var.gasless_execution_enabled) },
    { name = "GATEWAY_GASLESS_SIGNER_CUSTODY_MODE", value = "kms" },
    { name = "GATEWAY_GOVERNANCE_ALERT_LOG_GROUP", value = aws_cloudwatch_log_group.service["gateway"].name },
    { name = "GATEWAY_GOVERNANCE_ALERT_LOG_STREAM", value = aws_cloudwatch_log_stream.gateway_governance_alerts.name },
    { name = "GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK", value = tostring(var.base_sepolia_contract_start_block) },
    { name = "GATEWAY_GOVERNANCE_RECOVERY_REGISTRY", value = var.base_sepolia_recovery_registry },
    { name = "GATEWAY_INDEXER_GRAPHQL_URL", value = "http://indexer-graphql.cotsel-staging.internal:4350/graphql" },
    { name = "GATEWAY_ORACLE_BASE_URL", value = "http://oracle.cotsel-staging.internal:3001" },
    { name = "GATEWAY_RATE_LIMIT_ENABLED", value = "true" },
    { name = "GATEWAY_RATE_LIMIT_FAIL_OPEN", value = "false" },
    { name = "GATEWAY_RATE_LIMIT_REDIS_URL", value = "rediss://${local.redis_primary_endpoint}:6379" },
    { name = "GATEWAY_RECONCILIATION_BASE_URL", value = "http://reconciliation.cotsel-staging.internal:9090" },
    { name = "GATEWAY_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS", value = "900" },
    # Cotsel#951. The gateway verifies the signed containment evidence that
    # reconciliation serves over HTTP with the foundation evidence key.
    { name = "RECONCILIATION_FINDING_PUBLIC_KEYS", value = jsonencode({ (data.terraform_remote_state.foundation.outputs.reconciliation_finding_key_arn) = data.terraform_remote_state.foundation.outputs.reconciliation_finding_public_key }) },
    { name = "GATEWAY_RICARDIAN_BASE_URL", value = "http://ricardian.cotsel-staging.internal:3100" },
    { name = "GATEWAY_SETTLEMENT_CALLBACK_ENABLED", value = "true" },
    { name = "GATEWAY_SETTLEMENT_CALLBACK_URL", value = var.backend_settlement_callback_url },
    { name = "GATEWAY_SETTLEMENT_INGRESS_ENABLED", value = "true" },
    { name = "GATEWAY_NEW_TRADE_INTAKE_PAUSED", value = tostring(var.new_trade_intake_paused) },
    { name = "GATEWAY_SETTLEMENT_RUNTIME", value = "base-sepolia" },
    { name = "GATEWAY_SETTLEMENT_SERVICE_AUTH_MAX_SKEW_SECONDS", value = "300" },
    { name = "GATEWAY_SETTLEMENT_SERVICE_AUTH_NONCE_TTL_SECONDS", value = "600" },
    { name = "GATEWAY_STEP_UP_ACCEPTED_STRENGTHS", value = "hardware_webauthn" },
    { name = "GATEWAY_STEP_UP_ENFORCEMENT", value = "enforce" },
    { name = "GATEWAY_TEMPLATE_ACTIVATION_ALLOWLIST", value = "agroasys.launch:1" },
    { name = "GATEWAY_STEP_UP_MAX_AGE_SECONDS", value = "300" },
    { name = "GATEWAY_TREASURY_BASE_URL", value = "http://treasury.cotsel-staging.internal:3200" },
    { name = "GATEWAY_USDC_ADDRESS", value = var.base_sepolia_usdc_address },
    { name = "NODE_ENV", value = "production" },
    { name = "PORT", value = "3600" },
    ], local.gasless_policy_environment, local.relayer_kms_enabled ? [
    { name = "GATEWAY_GASLESS_KMS_EXPECTED_ADDRESS", value = var.relayer_kms_expected_address },
    { name = "GATEWAY_GASLESS_MANAGED_SIGNER_URL", value = "https://relayer.cotsel-staging.internal:3300" },
  ] : [])

  gateway_secrets = concat([
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.platform["database/gateway/runtime"].arn}:password::" },
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.platform["database/gateway/runtime"].arn}:username::" },
    { name = "GATEWAY_ORACLE_SERVICE_API_KEY", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-oracle-auth"].arn}:id::" },
    { name = "GATEWAY_ORACLE_SERVICE_API_SECRET", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-oracle-auth"].arn}:secret::" },
    { name = "GATEWAY_RICARDIAN_SERVICE_API_KEY", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-ricardian-auth"].arn}:id::" },
    { name = "GATEWAY_RICARDIAN_SERVICE_API_SECRET", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-ricardian-auth"].arn}:secret::" },
    { name = "GATEWAY_RPC_FALLBACK_URLS", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-fallback"].arn },
    { name = "GATEWAY_RPC_URL", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-primary"].arn },
    { name = "GATEWAY_SETTLEMENT_CALLBACK_API_KEY", valueFrom = "${aws_secretsmanager_secret.platform["gateway-settlement-callback"].arn}:id::" },
    { name = "GATEWAY_SETTLEMENT_CALLBACK_API_SECRET", valueFrom = "${aws_secretsmanager_secret.platform["gateway-settlement-callback"].arn}:secret::" },
    { name = "GATEWAY_SETTLEMENT_SERVICE_API_KEYS_JSON", valueFrom = aws_secretsmanager_secret.platform["gateway-settlement-ingress"].arn },
    { name = "GATEWAY_TREASURY_SERVICE_API_KEY", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-treasury-auth"].arn}:id::" },
    { name = "GATEWAY_TREASURY_SERVICE_API_SECRET", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-treasury-auth"].arn}:secret::" },
    ], local.relayer_kms_enabled ? [
    { name = "GATEWAY_GASLESS_MANAGED_SIGNER_CA_PEM", valueFrom = aws_secretsmanager_secret.platform["relayer-server-ca"].arn },
    { name = "GATEWAY_GASLESS_MANAGED_SIGNER_API_KEY", valueFrom = "${aws_secretsmanager_secret.platform["gateway-managed-signer"].arn}:id::" },
    { name = "GATEWAY_GASLESS_MANAGED_SIGNER_API_SECRET", valueFrom = "${aws_secretsmanager_secret.platform["gateway-managed-signer"].arn}:secret::" },
  ] : [])

  gateway_container = {
    name                   = "gateway"
    image                  = local.runtime_images["gateway"]
    essential              = true
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "gateway-tmp", containerPath = "/tmp", readOnly = false }]
    portMappings           = [{ containerPort = 3600, hostPort = 3600, protocol = "tcp" }]
    environment            = local.gateway_environment
    secrets                = local.gateway_secrets
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service["gateway"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "ecs"
      }
    }
  }

  auth_environment = [
    { name = "AUTH_ADMIN_CONTROL_ENABLED", value = tostring(var.admin_control_enabled) },
    { name = "AUTH_ADMIN_CONTROL_ALLOWED_API_KEY_IDS", value = var.admin_control_allowed_api_key_ids },
    { name = "AUTH_CORS_ALLOWED_ORIGINS", value = local.dashboard_cors_allowed_origins },
    { name = "AUTH_CORS_ALLOW_NO_ORIGIN", value = "false" },
    { name = "AUTH_RATE_LIMIT_ENABLED", value = "true" },
    { name = "AUTH_RATE_LIMIT_FAIL_OPEN", value = "false" },
    { name = "AUTH_RATE_LIMIT_REDIS_URL", value = "rediss://${local.redis_primary_endpoint}:6379" },
    { name = "COTSEL_ENVIRONMENT", value = "staging" },
    { name = "DB_HOST", value = local.postgres_host },
    { name = "DB_NAME", value = "cotsel_auth" },
    { name = "DB_PORT", value = "5432" },
    { name = "DB_SSL_MODE", value = "verify-full" },
    { name = "NODE_ENV", value = "production" },
    { name = "PGSSLMODE", value = "verify-full" },
    { name = "PORT", value = "3005" },
    { name = "SESSION_TTL_SECONDS", value = "3600" },
    { name = "TRUSTED_SESSION_EXCHANGE_ENABLED", value = tostring(var.trusted_session_exchange_enabled) },
    { name = "TRUSTED_SESSION_EXCHANGE_KEY_POLICIES_JSON", value = var.trusted_session_exchange_key_policies_json },
    { name = "TRUSTED_SESSION_EXCHANGE_MAX_SKEW_SECONDS", value = "300" },
    { name = "TRUSTED_SESSION_EXCHANGE_NONCE_TTL_SECONDS", value = "600" },
  ]

  auth_secrets = concat([
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.platform["database/auth/runtime"].arn}:password::" },
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.platform["database/auth/runtime"].arn}:username::" },
    ], var.trusted_session_exchange_enabled ? [
    { name = "TRUSTED_SESSION_EXCHANGE_API_KEYS_JSON", valueFrom = aws_secretsmanager_secret.platform["auth-upstream-exchange"].arn },
    ] : [], var.admin_control_enabled ? [
    { name = "AUTH_ADMIN_CONTROL_API_KEYS_JSON", valueFrom = aws_secretsmanager_secret.platform["auth-admin-control"].arn },
  ] : [])

  auth_container = {
    name                   = "auth"
    image                  = local.runtime_images["auth"]
    essential              = true
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "auth-tmp", containerPath = "/tmp", readOnly = false }]
    portMappings           = [{ containerPort = 3005, hostPort = 3005, protocol = "tcp" }]
    environment            = local.auth_environment
    secrets                = local.auth_secrets
    healthCheck = {
      command     = ["CMD-SHELL", "node -e \"const p=process.env.PORT||3005;fetch(\\\"http://127.0.0.1:\\\"+p+\\\"/api/auth/v1/health\\\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 30
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service["auth"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "ecs"
      }
    }
  }
}
