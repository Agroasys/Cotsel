/** SPDX-License-Identifier: Apache-2.0 */
import type { GatewayConfig } from '../config/gatewayConfig';
import type { IndexerGraphqlClient } from './indexerGraphqlClient';
import type { ServiceProbeDefinition } from './operationsSummaryService';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

export function createOperationsHealthChecks(
  config: GatewayConfig,
  orchestrator: Pick<DownstreamServiceOrchestrator, 'probeHealth'>,
  indexerClient: Pick<IndexerGraphqlClient, 'checkHealth'>,
): ServiceProbeDefinition[] {
  return [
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
    // Notifications is a library inside each service. Only a deployment that runs it alone has a probe.
    ...(config.notificationsBaseUrl
      ? [
          {
            key: 'notifications' as const,
            name: 'Notifications',
            source: 'notifications_http',
            staleAfterMs: 120_000,
            timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
            check: async () => orchestrator.probeHealth('notifications'),
          },
        ]
      : []),
  ];
}
