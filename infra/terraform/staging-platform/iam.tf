data "aws_iam_policy_document" "ecs_tasks_assume_role" {
  statement {
    sid     = "AllowEcsTasksAssumeRole"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

resource "aws_iam_role" "gateway_execution" {
  name                 = "${local.name_prefix}-gateway-execution"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume_role.json
  permissions_boundary = var.service_role_permissions_boundary_arn

  tags = {
    Environment = var.environment
    Service     = "gateway"
  }
}

resource "aws_iam_role" "gateway_task" {
  name                 = "${local.name_prefix}-gateway-task"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume_role.json
  permissions_boundary = var.service_role_permissions_boundary_arn

  tags = {
    Environment = var.environment
    Service     = "gateway"
  }
}

data "aws_iam_policy_document" "gateway_execution" {
  statement {
    sid       = "GetRuntimeImageAuthorization"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid    = "PullRuntimeImages"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
    ]
    resources = [
      for service in local.gateway_runtime_service_names : aws_ecr_repository.service[service].arn
    ]
  }

  statement {
    sid    = "WriteRuntimeLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      for service in local.gateway_runtime_service_names : "${aws_cloudwatch_log_group.service[service].arn}:*"
    ]
  }

  statement {
    sid     = "ReadRuntimeStartupSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat([
      aws_secretsmanager_secret.platform["database/gateway/runtime"].arn,
      aws_secretsmanager_secret.platform["database/auth/runtime"].arn,
      aws_secretsmanager_secret.platform["gateway-settlement-callback"].arn,
      aws_secretsmanager_secret.platform["gateway-settlement-ingress"].arn,
      aws_secretsmanager_secret.platform["gateway-to-oracle-auth"].arn,
      aws_secretsmanager_secret.platform["gateway-to-ricardian-auth"].arn,
      aws_secretsmanager_secret.platform["gateway-to-treasury-auth"].arn,
      aws_secretsmanager_secret.platform["rpc-base-sepolia-fallback"].arn,
      aws_secretsmanager_secret.platform["rpc-base-sepolia-primary"].arn,
      ], var.trusted_session_exchange_enabled ? [
      aws_secretsmanager_secret.platform["auth-upstream-exchange"].arn,
      ] : [], var.admin_control_enabled ? [
      aws_secretsmanager_secret.platform["auth-admin-control"].arn,
      ] : [], local.relayer_kms_enabled ? [
      aws_secretsmanager_secret.platform["gateway-managed-signer"].arn,
      aws_secretsmanager_secret.platform["relayer-server-ca"].arn,
    ] : [])
  }

  statement {
    sid       = "DecryptGatewayStartupSecrets"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
}

resource "aws_iam_role_policy" "gateway_execution" {
  name   = "${local.name_prefix}-gateway-execution"
  role   = aws_iam_role.gateway_execution.id
  policy = data.aws_iam_policy_document.gateway_execution.json
}

resource "aws_iam_role_policy" "gateway_governance_alerts" {
  name = "${local.name_prefix}-gateway-governance-alerts"
  role = aws_iam_role.gateway_task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:PutLogEvents"]
      Resource = aws_cloudwatch_log_stream.gateway_governance_alerts.arn
    }]
  })
}
