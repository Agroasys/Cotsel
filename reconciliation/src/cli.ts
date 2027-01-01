import { config } from './config';
import { Logger } from './utils/logger';
import { closeConnection, pool, testConnection } from './database/connection';
import { ReconciliationService } from './core/reconciler';
import { serviceNotifications } from './core/notifications';
import { assertRpcEndpointsReachable, redactRpcUrlForLogs } from './blockchain/rpc-preflight';
import { startHealthServer } from './health-server';
import { configuredFindingSigner } from './database/runManifest';
import { describeError } from './order-v2-inputs';
import { reviewFundingExport, runOrderV2Reviews } from './orderV2Daemon';
import { configuredOrderV2Review } from './orderV2Settings';

type Mode = 'once' | 'daemon';

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(argv: string[]): { mode: Mode; runKey?: string } {
  const mode = argv[2] as Mode | undefined;

  if (!mode || (mode !== 'once' && mode !== 'daemon')) {
    throw new Error('Usage: ts-node src/cli.ts <once|daemon> [--run-key=<value>]');
  }

  const runKeyArg = argv.find((arg) => arg.startsWith('--run-key='));
  return {
    mode,
    runKey: runKeyArg ? runKeyArg.replace('--run-key=', '') : undefined,
  };
}

/** Wrong settings of version 2 stop version 2 only. */
function startOrderV2Reviews(signal: AbortSignal): void {
  try {
    const configured = configuredOrderV2Review(config);
    if (!configured) return;
    const { settings, readExport } = configured;
    void runOrderV2Reviews(
      async () =>
        reviewFundingExport(pool, configuredFindingSigner(), settings, await readExport()),
      signal,
    );
  } catch (error) {
    Logger.error('Order escrow V2 reviews are not running; its payouts and closes stay blocked', {
      errorCode: 'ORDER_V2_REVIEW_SETTINGS',
      error: describeError(error),
    });
  }
}

async function bootstrap(): Promise<void> {
  const { mode, runKey } = parseArgs(process.argv);

  Logger.info('Starting reconciliation worker', {
    mode,
    runKey,
    indexerGraphqlUrl: config.indexerGraphqlUrl,
  });

  await testConnection();
  // Fails before any run: findings are never published unsigned (Cotsel#951).
  configuredFindingSigner();
  // Before the checks of version 1, which can end this process.
  const orderV2Reviews = new AbortController();
  if (mode === 'daemon') startOrderV2Reviews(orderV2Reviews.signal);

  Logger.info('Validating RPC endpoint for reconciliation startup', {
    rpcUrl: redactRpcUrlForLogs(config.rpcUrl),
    fallbackRpcUrls: config.rpcFallbackUrls.map(redactRpcUrlForLogs),
  });
  await assertRpcEndpointsReachable([config.rpcUrl, ...config.rpcFallbackUrls], {
    expectedChainId: config.chainId,
  });

  const service = new ReconciliationService();

  if (mode === 'once') {
    await service.reconcileOnce('ONCE', runKey);
    await closeConnection();
    return;
  }

  const healthServer = startHealthServer();

  const shutdown = async (signal: string): Promise<void> => {
    Logger.warn('Received shutdown signal', { signal });
    healthServer.close();
    orderV2Reviews.abort();
    await serviceNotifications.dispatcher.stop();
    await closeConnection();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  // The daemon drains the notification outbox on its own timer so a backlog
  // left by a webhook outage clears between runs, not only at the end of one.
  serviceNotifications.dispatcher.start();
  await service.runDaemon();
}

bootstrap().catch(async (error: unknown) => {
  Logger.error('Reconciliation bootstrap failed', {
    error: getErrorMessage(error),
  });

  try {
    await closeConnection();
  } finally {
    process.exit(1);
  }
});
