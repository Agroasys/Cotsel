import type { Server } from 'node:http';
import { createInMemoryNonceStore, createRedisNonceStore } from '@agroasys/shared-auth';
import { createRelayerApp } from './app';
import { loadRelayerConfig } from './config';
import { createKmsRelayerSigner } from './kmsRelayerSigner';
import { logger } from './logger';
import { createOrderEscrowCodeCheck } from './orderEscrowCode';
import { createRelayerReadinessCheck } from './readiness';
import { connectSigningDatabase } from './database';
import { createPostgresSigningRequestLedger } from './signingRequestLedger';
import { createRelayerServers } from './tlsServer';

const PROOF_FOR_READINESS_MS = 60_000;

async function listen(server: Server, port: number, host?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function bootstrap(): Promise<void> {
  const config = loadRelayerConfig();
  const authNonceStore = config.redisUrl
    ? createRedisNonceStore({ redisUrl: config.redisUrl, keyPrefix: 'cotsel:relayer:auth' })
    : createInMemoryNonceStore();
  let pool: Awaited<ReturnType<typeof connectSigningDatabase>> | undefined;
  let servers: ReturnType<typeof createRelayerServers> | undefined;
  try {
    pool = await connectSigningDatabase();
    const signingRequests = createPostgresSigningRequestLedger(pool);
    await signingRequests.checkReadiness();
    const signer = createKmsRelayerSigner(config);
    const signerAddress = await signer.getAddress();
    const orderEscrowCode = createOrderEscrowCodeCheck(config);
    const readinessCheck = createRelayerReadinessCheck({
      signerProbe: () => signer.checkReadiness(),
      replayStore: config.redisUrl ? authNonceStore : undefined,
      ledgerProbe: () => signingRequests.checkReadiness(),
      orderEscrowProbe: orderEscrowCode && (() => orderEscrowCode(PROOF_FOR_READINESS_MS)),
    });
    const app = createRelayerApp(config, {
      signer,
      authNonceStore,
      signingRequests,
      readinessCheck,
      orderEscrowCode,
    });
    servers = createRelayerServers(app);
    await listen(servers.service, config.port);
    await listen(servers.health, 3301, '127.0.0.1');
    logger.info('Gasless relayer started', {
      port: config.port,
      chainId: config.chainId,
      signerAddress,
      custodyMode: 'kms',
    });
  } catch (error) {
    // A rejected TLS certificate, ledger or KMS identity must leave no listening service.
    if (servers) {
      servers.service.close();
      servers.health.close();
    }
    await Promise.allSettled([authNonceStore.close(), ...(pool ? [pool.end()] : [])]);
    throw error;
  }
  const { service: server, health } = servers;
  const database = pool;
  let stopping = false;

  async function shutdown(signal: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    logger.info('Gasless relayer shutdown started', { signal });
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await new Promise<void>((resolve) => health.close(() => resolve()));
      await Promise.all([authNonceStore.close(), database.end()]);
    } catch (error) {
      logger.error('Gasless relayer shutdown failed', {
        signal,
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void bootstrap().catch((error: unknown) => {
  logger.error('Gasless relayer failed to start', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
});
