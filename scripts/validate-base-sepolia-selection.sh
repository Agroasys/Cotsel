#!/usr/bin/env bash
set -euo pipefail

if [ "${DEMO_MODE:-false}" = true ]; then
  test "${GATEWAY_IMAGE_TAG:-}" = "${GITHUB_SHA:-}" && test -n "${GITHUB_SHA:-}" || {
    echo 'The demo image must be built from this exact main commit.' >&2
    exit 1
  }
  node scripts/validate-base-sepolia-staging-contract.mjs \
    --demo-mode true \
    --manifest integration/base-sepolia-demo-contract.json \
    --deployment contracts/reports/deploy/base-sepolia/demo-deployment.json \
    --address "$BASE_SEPOLIA_ESCROW_ADDRESS" \
    --start-block "$BASE_SEPOLIA_CONTRACT_START_BLOCK" \
    --usdc "$BASE_SEPOLIA_USDC_ADDRESS" \
    --recovery-registry "$BASE_SEPOLIA_RECOVERY_REGISTRY"
  node scripts/verify-base-sepolia-demo-rpc.mjs \
    integration/base-sepolia-demo-contract.json \
    contracts/reports/deploy/base-sepolia/demo-deployment.json \
    contracts/reports/deploy/base-sepolia/demo-preparation.json \
    "$BASE_SEPOLIA_ESCROW_CODEHASH" "$ESCROW_ABI_FINGERPRINT"
elif [ "${DEMO_MODE:-false}" = false ]; then
  manifest=integration/base-sepolia-staging-contract.json
  deployment=contracts/reports/deploy/base-sepolia/agroasysescrow-deploy.json
  if [ "${BASE_SEPOLIA_RECOVERY_REGISTRY:-none}" != none ]; then
    manifest=integration/base-sepolia-staging-successor-contract.json
    deployment=contracts/reports/deploy/base-sepolia/successor-deployment.json
    test -f "$manifest" && test -f "$deployment" || {
      echo 'The independently accepted successor manifest and verified deployment report are required.' >&2
      exit 1
    }
  fi
  node scripts/validate-base-sepolia-staging-contract.mjs \
    --manifest "$manifest" \
    --deployment "$deployment" \
    --address "$BASE_SEPOLIA_ESCROW_ADDRESS" \
    --start-block "$BASE_SEPOLIA_CONTRACT_START_BLOCK" \
    --usdc "$BASE_SEPOLIA_USDC_ADDRESS" \
    --recovery-registry "$BASE_SEPOLIA_RECOVERY_REGISTRY" \
    --gateway-image-tag "${GATEWAY_IMAGE_TAG:-}" \
    --runtime-codehash "${BASE_SEPOLIA_ESCROW_CODEHASH:-}" \
    --abi-fingerprint "${ESCROW_ABI_FINGERPRINT:-}"
else
  echo 'COTSEL_STAGING_TEST_ONLY_DEMO must be true or false.' >&2
  exit 1
fi
