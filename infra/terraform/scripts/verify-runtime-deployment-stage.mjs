import { readFileSync } from 'node:fs';
import {
  assertDeploymentStage,
  assertMetadataPreflightPlan,
  METADATA_STAGE,
} from './runtime-deployment-stage.mjs';

try {
  const [operation, root, stage] = process.argv.slice(2);
  assertDeploymentStage(root, stage);
  if (operation === '--plan' && stage === METADATA_STAGE) {
    const plan = JSON.parse(readFileSync(0, 'utf8'));
    const script = readFileSync(
      new URL('../../../scripts/postgres-migration-preflight.sh', import.meta.url),
      'utf8',
    );
    assertMetadataPreflightPlan(plan, script);
    console.log('Database metadata preflight scope verified.');
  } else if (operation !== '--plan' && operation !== '--inputs') {
    throw new Error('Unknown deployment-stage verification operation.');
  }
} catch (error) {
  console.error(`Terraform deployment-stage verification failed: ${error.message}`);
  process.exitCode = 1;
}
