resource "aws_ecs_task_definition" "database_metadata_verification" {
  family                   = "${local.name_prefix}-database-metadata-verification"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.database_parity_verification_execution.arn
  enable_fault_injection   = false
  skip_destroy             = true

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  volume {
    name = "tmp"
  }

  container_definitions = jsonencode([
    {
      name                   = "database-metadata-verification"
      image                  = "public.ecr.aws/docker/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685"
      essential              = true
      readonlyRootFilesystem = true
      mountPoints            = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
      command                = ["/bin/sh", "-ec", file("${path.module}/../../../scripts/postgres-migration-preflight.sh")]
      environment            = [{ name = "COTSEL_POSTGRES_HOST", value = local.postgres_host }]
      secrets = flatten([
        for service_name, service in local.database_parity_verification_services : [
          { name = "${upper(service_name)}_RUNTIME_PASSWORD", valueFrom = "${service.runtime_secret}:password::" },
          { name = "${upper(service_name)}_RUNTIME_USERNAME", valueFrom = "${service.runtime_secret}:username::" },
        ]
      ])
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.database_parity_verification.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "metadata"
        }
      }
    },
  ])

  depends_on = [aws_iam_role_policy.database_parity_verification_execution]
}

output "database_metadata_verification_runtime" {
  description = "Private preflight task for migration ledger and legacy reconciliation metadata. Contains no secret values."
  value = {
    execution_role_arn = aws_iam_role.database_parity_verification_execution.arn
    task_family        = aws_ecs_task_definition.database_metadata_verification.family
    task_revision      = aws_ecs_task_definition.database_metadata_verification.revision
  }
}
