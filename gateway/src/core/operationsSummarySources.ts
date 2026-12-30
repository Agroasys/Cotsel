/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { GatewayConfig } from '../config/env';
import type { IndexerGraphqlClient } from './indexerGraphqlClient';
import { OperationsSummaryService } from './operationsSummaryService';
import type { ServiceOrchestrator } from './serviceOrchestrator';

/** The services whose health the operations page shows. A service without an address is not checked. */
export function createOperationsSummaryService(
  config: GatewayConfig,
  orchestrator: ServiceOrchestrator,
  indexerClient: IndexerGraphqlClient,
): OperationsSummaryService {
  return new OperationsSummaryService([
    {
      key: 'oracle',
      name: 'Oracle',
      source: 'oracle_http',
      staleAfterMs: 120_000,
      timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
      check: config.oracleBaseUrl ? async () => orchestrator.probeHealth('oracle') : undefined,
    },
    {
      key: 'indexer',
      name: 'Indexer',
      source: 'indexer_graphql',
      staleAfterMs: 120_000,
      timeoutMs: config.indexerRequestTimeoutMs,
      check: async () => indexerClient.checkHealth(120_000),
    },
    {
      key: 'reconciliation',
      name: 'Reconciliation',
      source: 'reconciliation_http',
      staleAfterMs: 120_000,
      timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
      check: config.reconciliationBaseUrl
        ? async () => orchestrator.probeHealth('reconciliation')
        : undefined,
    },
    {
      key: 'treasury',
      name: 'Treasury',
      source: 'treasury_http',
      staleAfterMs: 120_000,
      timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
      check: config.treasuryBaseUrl ? async () => orchestrator.probeHealth('treasury') : undefined,
    },
    {
      key: 'ricardian',
      name: 'Ricardian Engine',
      source: 'ricardian_http',
      staleAfterMs: 120_000,
      timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
      check: config.ricardianBaseUrl
        ? async () => orchestrator.probeHealth('ricardian')
        : undefined,
    },
    {
      key: 'notifications',
      name: 'Notifications',
      source: 'notifications_http',
      staleAfterMs: 120_000,
      timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
      check: config.notificationsBaseUrl
        ? async () => orchestrator.probeHealth('notifications')
        : undefined,
    },
  ]);
}
