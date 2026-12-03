# The foundation owns this execution role. The platform owns the new secrets,
# so attach only their startup permissions here without a reverse state dependency.
data "aws_iam_policy_document" "relayer_database_execution" {
  statement {
    sid     = "ReadRelayerDatabaseAndTlsSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      aws_secretsmanager_secret.platform["database/relayer/runtime"].arn,
      aws_secretsmanager_secret.platform["relayer-server-tls"].arn,
    ]
  }

  statement {
    sid       = "DecryptRelayerDatabaseAndTlsSecrets"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:SecretARN"
      values = [
        aws_secretsmanager_secret.platform["database/relayer/runtime"].arn,
        aws_secretsmanager_secret.platform["relayer-server-tls"].arn,
      ]
    }
  }
}

resource "aws_iam_role_policy" "relayer_database_execution" {
  name   = "${local.name_prefix}-relayer-database-execution"
  role   = basename(data.terraform_remote_state.foundation.outputs.runtime_execution_role_arns["relayer"])
  policy = data.aws_iam_policy_document.relayer_database_execution.json
}
