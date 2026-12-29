# The marketplace publishes the signed funding of version 2 orders to its own bucket. Only the
# reconciliation task may read it, and it may do nothing else there. Off until both values are set.
variable "order_v2_funding_source" {
  description = "Bucket and storage key of the signed funding exports, from the marketplace documents root."
  type = object({
    bucket_arn      = string
    storage_key_arn = string
  })
  default = null

  validation {
    condition = var.order_v2_funding_source == null || (
      can(regex("^arn:aws:s3:::[a-z0-9.-]+$", var.order_v2_funding_source.bucket_arn)) &&
      can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/[0-9a-f-]{36}$", var.order_v2_funding_source.storage_key_arn))
    )
    error_message = "order_v2_funding_source needs the exact ARN of one bucket and of one key."
  }
}

data "aws_iam_policy_document" "order_v2_funding_reader" {
  count = var.order_v2_funding_source == null ? 0 : 1

  statement {
    sid       = "ReadSignedFundingExports"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${var.order_v2_funding_source.bucket_arn}/order-v2-funding/*"]
  }

  statement {
    sid       = "DecryptSignedFundingExports"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [var.order_v2_funding_source.storage_key_arn]
  }
}

resource "aws_iam_role_policy" "order_v2_funding_reader" {
  count = var.order_v2_funding_source == null ? 0 : 1

  name   = "${local.name_prefix}-order-v2-funding-reader"
  role   = aws_iam_role.runtime_task["reconciliation"].name
  policy = data.aws_iam_policy_document.order_v2_funding_reader[0].json
}

# The review also asks the indexer how far it has read. Its answer is on the probe port of the same task.
resource "aws_vpc_security_group_ingress_rule" "indexer_coverage_from_services" {
  count = var.order_v2_funding_source == null ? 0 : 1

  security_group_id            = data.aws_security_group.internal_services.id
  description                  = "Read-only indexer coverage access from private Cotsel services."
  referenced_security_group_id = data.aws_security_group.internal_services.id
  from_port                    = 8090
  to_port                      = 8090
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "services_to_indexer_coverage" {
  count = var.order_v2_funding_source == null ? 0 : 1

  security_group_id            = data.aws_security_group.internal_services.id
  description                  = "Read-only coverage calls between private services and the isolated indexer."
  referenced_security_group_id = data.aws_security_group.internal_services.id
  from_port                    = 8090
  to_port                      = 8090
  ip_protocol                  = "tcp"
}
