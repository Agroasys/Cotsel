#!/usr/bin/env bash
set -euo pipefail

checker=infra/terraform/scripts/verify-runtime-deployment-stage.mjs
node "$checker" --inputs "$ROOT" "$DEPLOYMENT_STAGE"
if [[ $DEPLOYMENT_STAGE == database-metadata-preflight ]]; then
  case "${1-}" in
    --inputs) ;;
    --plan)
      node "$checker" --plan "$ROOT" "$DEPLOYMENT_STAGE" < "infra/terraform/$ROOT/plan.json"
      ;;
    --saved-plan)
      terraform -chdir="infra/terraform/$ROOT" show -json tfplan |
        node "$checker" --plan "$ROOT" "$DEPLOYMENT_STAGE"
      ;;
    *) exit 2 ;;
  esac
fi
