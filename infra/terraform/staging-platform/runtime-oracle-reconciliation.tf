locals {
  base_sepolia_chain_id     = 84532
  base_sepolia_explorer_url = "https://sepolia.basescan.org"
  oracle_kms_enabled        = var.oracle_kms_expected_address != ""

  oracle_environment = concat([
    { name = "AWS_REGION", value = var.region },
    { name = "COTSEL_ENVIRONMENT", value = "staging" },
    { name = "CHAIN_ID", value = tostring(local.base_sepolia_chain_id) },
    { name = "DB_HOST", value = local.postgres_host },
    { name = "DB_NAME", value = "cotsel_oracle" },
    { name = "DB_PORT", value = "5432" },
    { name = "DB_SSL_MODE", value = "verify-full" },
    # Read-only PRES-11 containment gate. Its dedicated reader role presents
    # reconciliation's service identity for RLS, but cannot alter incidents.
    { name = "RECONCILIATION_DB_HOST", value = local.postgres_host },
    { name = "RECONCILIATION_DB_NAME", value = "cotsel_reconciliation" },
    { name = "RECONCILIATION_DB_PORT", value = "5432" },
    { name = "RECONCILIATION_DB_SSL_MODE", value = "verify-full" },
    { name = "ESCROW_ADDRESS", value = var.base_sepolia_escrow_address },
    { name = "EXPLORER_BASE_URL", value = local.base_sepolia_explorer_url },
    { name = "HMAC_NONCE_TTL_SECONDS", value = "600" },
    { name = "INDEXER_GQL_TIMEOUT_MS", value = "10000" },
    { name = "INDEXER_GRAPHQL_URL", value = "http://indexer-graphql.cotsel-staging.internal:4350/graphql" },
    { name = "NODE_ENV", value = "production" },
    { name = "NOTIFICATIONS_COOLDOWN_MS", value = "300000" },
    { name = "NOTIFICATIONS_ENABLED", value = "false" },
    { name = "NOTIFICATIONS_REQUEST_TIMEOUT_MS", value = "5000" },
    { name = "ORACLE_MANUAL_APPROVAL_ENABLED", value = "false" },
    { name = "ORACLE_RATE_LIMIT_ENABLED", value = "false" },
    { name = "PGSSLMODE", value = "verify-full" },
    { name = "PORT", value = "3001" },
    { name = "RETRY_ATTEMPTS", value = "3" },
    { name = "RETRY_DELAY", value = "1000" },
    { name = "SETTLEMENT_RUNTIME", value = "base-sepolia" },
    { name = "USDC_ADDRESS", value = var.base_sepolia_usdc_address },
    ], local.oracle_kms_enabled ? [
    { name = "ORACLE_KMS_EXPECTED_ADDRESS", value = var.oracle_kms_expected_address },
    { name = "ORACLE_SIGNING_POLICY_JSON", value = var.oracle_signing_policy_json },
    { name = "ORACLE_KMS_KEY_ID", value = local.managed_signer_aliases["oracle"] },
    { name = "ORACLE_SIGNER_CUSTODY_MODE", value = "kms" },
  ] : [])

  oracle_secrets = concat([
    { name = "API_KEY", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-oracle-auth"].arn}:id::" },
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.platform["database/oracle/runtime"].arn}:password::" },
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.platform["database/oracle/runtime"].arn}:username::" },
    { name = "HMAC_SECRET", valueFrom = "${aws_secretsmanager_secret.platform["gateway-to-oracle-auth"].arn}:secret::" },
    { name = "RECONCILIATION_DB_PASSWORD", valueFrom = "${local.foundation_secret_arns["database/reconciliation/reader"]}:password::" },
    { name = "RECONCILIATION_DB_USER", valueFrom = "${local.foundation_secret_arns["database/reconciliation/reader"]}:username::" },
    { name = "RPC_FALLBACK_URLS", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-fallback"].arn },
    { name = "RPC_URL", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-primary"].arn },
  ])

  oracle_container = {
    name                   = "oracle"
    image                  = local.runtime_images["oracle"]
    essential              = true
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "oracle-tmp", containerPath = "/tmp", readOnly = false }]
    portMappings           = [{ containerPort = 3001, hostPort = 3001, protocol = "tcp" }]
    environment            = local.oracle_environment
    secrets                = local.oracle_secrets
    healthCheck = {
      command     = ["CMD-SHELL", "node -e 'const p=process.env.PORT||3001;fetch(\"http://127.0.0.1:\"+p+\"/api/oracle/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 45
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service["oracle"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "oracle"
      }
    }
  }

  # Version 2 keeps its own evidence. Its second node is the fallback provider of version 1, so that secret must
  # hold one URL.
  order_v2_reconciliation_environment = var.order_v2_reconciliation == null ? {} : {
    ADDRESS              = var.order_v2_reconciliation.escrow_address
    CODEHASH             = var.order_v2_reconciliation.codehash
    DEPLOYMENT_BLOCK     = tostring(var.order_v2_reconciliation.deployment_block)
    GOVERNANCE_SOURCE    = var.order_v2_reconciliation.governance_source
    GOVERNANCE_CODEHASH  = var.order_v2_reconciliation.governance_codehash
    INDEXER_GRAPHQL_URL  = "http://indexer-graphql.cotsel-staging.internal:4350/graphql"
    INDEXER_COVERAGE_URL = "http://indexer-graphql.cotsel-staging.internal:8090/coverage"
    FUNDING_BUCKET       = var.order_v2_reconciliation.funding_bucket
    FUNDING_REGION       = var.region
    FUNDING_PUBLIC_KEYS  = jsonencode({ (var.order_v2_reconciliation.funding_key_id) = var.order_v2_reconciliation.funding_public_key })
  }

  reconciliation_environment = concat([
    { name = "COTSEL_ENVIRONMENT", value = "staging" },
    { name = "CHAIN_ID", value = tostring(local.base_sepolia_chain_id) },
    { name = "DB_HOST", value = local.postgres_host },
    { name = "DB_NAME", value = "cotsel_reconciliation" },
    { name = "DB_PORT", value = "5432" },
    { name = "DB_SSL_MODE", value = "verify-full" },
    { name = "ESCROW_ADDRESS", value = var.base_sepolia_escrow_address },
    { name = "EXPLORER_BASE_URL", value = local.base_sepolia_explorer_url },
    { name = "INDEXER_GQL_TIMEOUT_MS", value = "10000" },
    { name = "INDEXER_GRAPHQL_URL", value = "http://indexer-graphql.cotsel-staging.internal:4350/graphql" },
    { name = "NODE_ENV", value = "production" },
    { name = "NOTIFICATIONS_COOLDOWN_MS", value = "300000" },
    { name = "NOTIFICATIONS_ENABLED", value = "false" },
    { name = "NOTIFICATIONS_REQUEST_TIMEOUT_MS", value = "5000" },
    { name = "PGSSLMODE", value = "verify-full" },
    { name = "RECONCILIATION_BATCH_SIZE", value = "100" },
    { name = "RECONCILIATION_DAEMON_INTERVAL_MS", value = "60000" },
    { name = "RECONCILIATION_ENABLED", value = "true" },
    # Cotsel#951: every completed run is sealed with the foundation's evidence key.
    { name = "RECONCILIATION_FINDING_SIGN_TIMEOUT_MS", value = "5000" },
    { name = "RECONCILIATION_FINDING_SIGNER", value = "kms:${data.terraform_remote_state.foundation.outputs.reconciliation_finding_key_arn}" },
    # containment-cli release verifies the incident's signed evidence first.
    { name = "RECONCILIATION_FINDING_PUBLIC_KEYS", value = jsonencode({ (data.terraform_remote_state.foundation.outputs.reconciliation_finding_key_arn) = data.terraform_remote_state.foundation.outputs.reconciliation_finding_public_key }) },
    { name = "RECONCILIATION_HEALTH_PORT", value = "9090" },
    { name = "RECONCILIATION_CHAIN_READ_CONCURRENCY", value = "8" },
    { name = "RECONCILIATION_COVERAGE_BOUNDARY", value = "finalized" },
    { name = "RECONCILIATION_COVERAGE_MAX_AGE_MS", value = "3600000" },
    { name = "RECONCILIATION_LEASE_HEARTBEAT_MS", value = "30000" },
    { name = "RECONCILIATION_LEASE_TTL_MS", value = "300000" },
    { name = "RECONCILIATION_MAX_TRADES_PER_RUN", value = "1000" },
    { name = "RECONCILIATION_REQUIRE_CONTAINER_SAFE_INDEXER_URL", value = "true" },
    { name = "SETTLEMENT_RUNTIME", value = "base-sepolia" },
    { name = "USDC_ADDRESS", value = var.base_sepolia_usdc_address },
    ], [
    for name, value in local.order_v2_reconciliation_environment :
    { name = "RECONCILIATION_ORDER_ESCROW_V2_${name}", value = value }
  ])

  reconciliation_secrets = concat([
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.platform["database/reconciliation/runtime"].arn}:password::" },
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.platform["database/reconciliation/runtime"].arn}:username::" },
    { name = "RPC_FALLBACK_URLS", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-fallback"].arn },
    { name = "RPC_URL", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-primary"].arn },
    ], var.order_v2_reconciliation == null ? [] : [
    { name = "RECONCILIATION_ORDER_ESCROW_V2_WITNESS_RPC_URL", valueFrom = aws_secretsmanager_secret.platform["rpc-base-sepolia-fallback"].arn },
  ])

  reconciliation_container = {
    name                   = "reconciliation"
    image                  = local.runtime_images["reconciliation"]
    essential              = true
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "reconciliation-tmp", containerPath = "/tmp", readOnly = false }]
    command                = ["node", "reconciliation/dist/cli.js", "daemon"]
    portMappings           = [{ containerPort = 9090, hostPort = 9090, protocol = "tcp" }]
    environment            = local.reconciliation_environment
    secrets                = local.reconciliation_secrets
    healthCheck = {
      command     = ["CMD-SHELL", "node -e 'const p=process.env.RECONCILIATION_HEALTH_PORT||9090;fetch(\"http://127.0.0.1:\"+p+\"/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 45
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service["reconciliation"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "reconciliation"
      }
    }
  }
}
