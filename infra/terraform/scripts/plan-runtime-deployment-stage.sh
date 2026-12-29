#!/usr/bin/env bash
set -euo pipefail

bash infra/terraform/scripts/guard-runtime-deployment-stage.sh --inputs
args=(
  -input=false
  -lock-timeout=5m
  -no-color
  -out=tfplan
  -var="account_id=$AWS_ACCOUNT_ID"
)
if [[ $ROOT == staging-platform ]]; then
  # Scoped plans do not manage services. Leave missing counts at the root defaults.
  if [[ $DEPLOYMENT_STAGE != full ]]; then
    for service in gateway indexer reconciliation oracle relayer ricardian treasury; do
      variable="TF_VAR_${service}_desired_count"
      if [[ -z ${!variable:-} ]]; then unset "$variable"; fi
    done
  fi
  args+=(
    -var="edge_certificate_arn=$EDGE_CERTIFICATE_ARN"
    -var="origin_certificate_arn=$ORIGIN_CERTIFICATE_ARN"
    -var="gateway_image_tag=$GATEWAY_IMAGE_TAG"
    -var="base_sepolia_escrow_address=$BASE_SEPOLIA_ESCROW_ADDRESS"
    -var="base_sepolia_contract_start_block=$BASE_SEPOLIA_CONTRACT_START_BLOCK"
    -var="base_sepolia_usdc_address=$BASE_SEPOLIA_USDC_ADDRESS"
    -var="base_sepolia_escrow_codehash=$BASE_SEPOLIA_ESCROW_CODEHASH"
    -var="base_sepolia_recovery_registry=$BASE_SEPOLIA_RECOVERY_REGISTRY"
    -var="escrow_abi_fingerprint=$ESCROW_ABI_FINGERPRINT"
  )
fi
if [[ $DEPLOYMENT_STAGE == database-metadata-preflight ]]; then
  args+=(-target=aws_ecs_task_definition.database_metadata_verification)
elif [[ $DEPLOYMENT_STAGE == relayer-secrets ]]; then
  for key in database/relayer/migration database/relayer/runtime relayer-server-ca relayer-server-tls; do
    args+=("-target=aws_secretsmanager_secret.platform[\"$key\"]")
  done
fi

terraform -chdir="infra/terraform/$ROOT" plan "${args[@]}"
terraform -chdir="infra/terraform/$ROOT" show -no-color tfplan > "infra/terraform/$ROOT/plan.txt"
terraform -chdir="infra/terraform/$ROOT" show -json tfplan > "infra/terraform/$ROOT/plan.json"
