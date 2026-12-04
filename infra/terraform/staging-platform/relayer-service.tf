locals {
  relayer_kms_enabled = var.relayer_kms_expected_address != ""
  relayer_environment = [
    { name = "AWS_REGION", value = var.region },
    { name = "DB_HOST", value = local.postgres_host },
    { name = "DB_NAME", value = "cotsel_relayer" },
    { name = "DB_PORT", value = "5432" },
    { name = "DB_SSL_MODE", value = "verify-full" },
    { name = "PGSSLMODE", value = "verify-full" },
    { name = "NODE_ENV", value = "production" },
    { name = "PORT", value = "3300" },
    { name = "RELAYER_AUTH_MAX_SKEW_SECONDS", value = "300" },
    { name = "RELAYER_AUTH_NONCE_TTL_SECONDS", value = "600" },
    { name = "RELAYER_CHAIN_ID", value = tostring(local.base_sepolia_chain_id) },
    { name = "RELAYER_ESCROW_ADDRESS", value = var.base_sepolia_escrow_address },
    { name = "RELAYER_KMS_EXPECTED_ADDRESS", value = var.relayer_kms_expected_address },
    { name = "RELAYER_KMS_KEY_ID", value = local.managed_signer_aliases["relayer"] },
    { name = "RELAYER_MAX_FEE_PER_GAS_WEI", value = try(var.gasless_execution_policy.max_fee_per_gas_wei, "50000000000") },
    { name = "RELAYER_MAX_GAS_LIMIT", value = tostring(try(var.gasless_execution_policy.max_gas_limit, 1500000)) },
    { name = "RELAYER_MAX_NATIVE_COST_WEI", value = try(var.gasless_execution_policy.max_native_cost_wei, "100000000000000000") },
    { name = "RELAYER_REDIS_URL", value = "rediss://${local.redis_primary_endpoint}:6379" },
    { name = "RELAYER_SIGNER_CUSTODY_MODE", value = "kms" },
    { name = "RELAYER_NEW_TRADE_INTAKE_PAUSED", value = tostring(var.new_trade_intake_paused) },
    { name = "RELAYER_USDC_ADDRESS", value = var.base_sepolia_usdc_address },
  ]
  relayer_secrets = [
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.platform["database/relayer/runtime"].arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.platform["database/relayer/runtime"].arn}:password::" },
    { name = "RELAYER_TLS_CERT_PEM", valueFrom = "${aws_secretsmanager_secret.platform["relayer-server-tls"].arn}:cert::" },
    { name = "RELAYER_TLS_KEY_PEM", valueFrom = "${aws_secretsmanager_secret.platform["relayer-server-tls"].arn}:key::" },
    { name = "RELAYER_API_KEYS_JSON", valueFrom = aws_secretsmanager_secret.platform["gateway-managed-signer"].arn },
  ]
  relayer_container = {
    name                   = "relayer"
    image                  = local.runtime_images["relayer"]
    essential              = true
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "relayer-tmp", containerPath = "/tmp", readOnly = false }]
    portMappings           = [{ containerPort = 3300, hostPort = 3300, protocol = "tcp" }]
    environment            = local.relayer_environment
    secrets                = local.relayer_secrets
    healthCheck = {
      command     = ["CMD-SHELL", "node -e 'fetch(\"http://127.0.0.1:3301/api/relayer/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 30
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = data.terraform_remote_state.foundation.outputs.runtime_prerequisite_log_groups["relayer"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "relayer"
      }
    }
  }
  relayer_reviewed_config_sha256 = sha256(jsonencode({
    environment       = local.relayer_environment
    secret_references = local.relayer_secrets
    task_role_arn     = local.managed_signer_task_role_arns["relayer"]
  }))
}

check "relayer_activation_requires_reviewed_kms_address" {
  assert {
    condition     = var.relayer_desired_count == 0 || local.relayer_kms_enabled
    error_message = "Relayer activation requires the independently reviewed KMS address."
  }
}

data "aws_iam_policy_document" "relayer_kms_signing" {
  count = local.relayer_kms_enabled ? 1 : 0

  statement {
    sid       = "ReadRelayerSignerPublicKey"
    effect    = "Allow"
    actions   = ["kms:GetPublicKey"]
    resources = [local.managed_signer_key_arns["relayer"]]
  }

  statement {
    sid       = "SignGaslessTransactionDigests"
    effect    = "Allow"
    actions   = ["kms:Sign"]
    resources = [local.managed_signer_key_arns["relayer"]]

    condition {
      test     = "StringEquals"
      variable = "kms:MessageType"
      values   = ["DIGEST"]
    }

    condition {
      test     = "StringEquals"
      variable = "kms:SigningAlgorithm"
      values   = ["ECDSA_SHA_256"]
    }
  }
}

resource "aws_iam_role_policy" "relayer_kms_signing" {
  count  = local.relayer_kms_enabled ? 1 : 0
  name   = "${local.name_prefix}-relayer-kms-signing"
  role   = local.managed_signer_task_role_names["relayer"]
  policy = data.aws_iam_policy_document.relayer_kms_signing[0].json
}

resource "aws_ecs_task_definition" "relayer" {
  family                   = "${local.name_prefix}-relayer"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = data.terraform_remote_state.foundation.outputs.runtime_execution_role_arns["relayer"]
  task_role_arn            = local.managed_signer_task_role_arns["relayer"]
  skip_destroy             = true

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  volume {
    name = "relayer-tmp"
  }

  container_definitions = jsonencode([local.relayer_container])

  lifecycle {
    create_before_destroy = true
  }

  tags = { ReviewedConfigSha256 = local.relayer_reviewed_config_sha256 }
}

resource "aws_ecs_service" "relayer" {
  name                               = "${local.name_prefix}-relayer"
  cluster                            = aws_ecs_cluster.staging.id
  task_definition                    = aws_ecs_task_definition.relayer.arn
  desired_count                      = var.relayer_desired_count
  launch_type                        = "FARGATE"
  enable_execute_command             = false
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = 0
  health_check_grace_period_seconds  = 60

  deployment_circuit_breaker {
    enable = true
    # A prior TTL-based signer can bypass the permanent ledger. Stop on failed rollout.
    rollback = false
  }

  network_configuration {
    assign_public_ip = false
    security_groups  = [aws_security_group.internal_services.id, local.data_client_sg_id]
    subnets          = local.private_subnet_ids
  }

  service_registries {
    registry_arn = data.terraform_remote_state.foundation.outputs.runtime_service_discovery_arns["relayer"]
  }

  depends_on = [aws_iam_role_policy.relayer_kms_signing, aws_iam_role_policy.relayer_database_execution]
}
