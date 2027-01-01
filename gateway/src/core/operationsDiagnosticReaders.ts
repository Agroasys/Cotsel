/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import type { GatewayConfig } from '../config/env';
import { ChainPostureService } from './chainPosture';
import { NotificationBacklogService } from './notificationBacklog';
import { OperationsDiagnosticsService } from './operationsDiagnosticsService';
import { OperationsServiceVersions } from './operationsServiceVersions';
import { RelayerNoncePostureService } from './relayerNoncePosture';

export function createOperationsDiagnosticReaders(
  config: GatewayConfig,
  version: string,
  pool: Pool,
  orchestrator: ConstructorParameters<typeof OperationsServiceVersions>[1],
) {
  const operationsDiagnosticsService = new OperationsDiagnosticsService(
    config,
    version,
    pool,
    undefined,
    undefined,
    new OperationsServiceVersions(config, orchestrator),
  );
  return {
    operationsDiagnosticsService,
    chainPostureService: new ChainPostureService(config, () =>
      operationsDiagnosticsService.readIndexer(),
    ),
    notificationBacklogService: new NotificationBacklogService(config, orchestrator),
    relayerNonceService: new RelayerNoncePostureService(config, pool),
  };
}
