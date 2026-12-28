#!/usr/bin/env node
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { runGatewayDeadLetterWorkflow } from './lib/gateway-dead-letter-workflow-lib.mjs';
const require = createRequire(import.meta.url);
// ts-node and its compiler settings belong to the gateway, not to this folder.
process.env.TS_NODE_PROJECT ??= fileURLToPath(new URL('../gateway/tsconfig.json', import.meta.url));
createRequire(new URL('../gateway/package.json', import.meta.url))(
  'ts-node/register/transpile-only',
);

const { loadConfig } = require('../gateway/src/config/env');
const { createPool, closeConnection } = require('../gateway/src/database/index');
const { createPostgresFailedOperationStore } = require('../gateway/src/core/failedOperationStore');
const { createPostgresComplianceStore } = require('../gateway/src/core/complianceStore');
const { createPostgresComplianceWriteStore } = require('../gateway/src/core/complianceWriteStore');
const { ComplianceService } = require('../gateway/src/core/complianceService');
const { createPostgresSettlementStore } = require('../gateway/src/core/settlementStore');
const {
  SettlementCallbackDispatcher,
} = require('../gateway/src/core/settlementCallbackDispatcher');
const {
  GatewayErrorHandlerWorkflow,
  GatewayFailedOperationReplayer,
} = require('../gateway/src/core/errorHandlerWorkflow');

async function main() {
  const config = loadConfig();
  const pool = createPool(config);

  try {
    const failedOperationStore = createPostgresFailedOperationStore(pool);
    const complianceStore = createPostgresComplianceStore(pool);
    const complianceWriteStore = createPostgresComplianceWriteStore(pool, complianceStore);
    const complianceService = new ComplianceService(complianceStore, complianceWriteStore);
    const settlementStore = createPostgresSettlementStore(pool);
    const settlementCallbackDispatcher = new SettlementCallbackDispatcher(config, settlementStore, {
      failedOperationWorkflow: new GatewayErrorHandlerWorkflow(failedOperationStore),
    });
    const replayer = new GatewayFailedOperationReplayer(
      failedOperationStore,
      complianceService,
      settlementCallbackDispatcher,
    );

    await runGatewayDeadLetterWorkflow(process.argv.slice(2), {
      listFailedOperations: (input) => failedOperationStore.list(input),
      replayFailedOperation: (failedOperationId) => replayer.replay(failedOperationId),
    });
  } finally {
    await closeConnection(pool);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
