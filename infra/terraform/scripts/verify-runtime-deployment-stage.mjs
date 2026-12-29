import { readFileSync } from 'node:fs';
import {
  assertDeploymentStage,
  assertMetadataPreflightPlan,
  METADATA_STAGE,
  RELAYER_STAGE,
  assertRelayerSecretsPlan,
  assertFullRuntimeCounts,
} from './runtime-deployment-stage.mjs';

try {
  const [operation, root, stage] = process.argv.slice(2);
  assertDeploymentStage(root, stage);
  if (!['--plan', '--inputs'].includes(operation))
    throw new Error('Unknown deployment-stage verification operation.');
  const plan = operation === '--plan' ? JSON.parse(readFileSync(0, 'utf8')) : undefined;
  if (root === 'staging-platform' && stage === 'full') {
    assertFullRuntimeCounts(process.env, plan);
  } else if (operation === '--plan' && stage === RELAYER_STAGE) {
    assertRelayerSecretsPlan(plan);
    console.log('Relayer secret container scope verified.');
  } else if (operation === '--plan' && stage === METADATA_STAGE) {
    const script = readFileSync(
      new URL('../../../scripts/postgres-migration-preflight.sh', import.meta.url),
      'utf8',
    );
    assertMetadataPreflightPlan(plan, script);
    console.log('Database metadata preflight scope verified.');
  }
} catch (error) {
  const detail = error instanceof SyntaxError ? 'Malformed Terraform plan JSON.' : error.message;
  console.error(`Terraform deployment-stage verification failed: ${detail}`);
  process.exitCode = 1;
}
