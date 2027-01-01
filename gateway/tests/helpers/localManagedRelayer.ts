/** SPDX-License-Identifier: Apache-2.0 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { createInMemoryNonceStore } from '@agroasys/shared-auth';
import type { OrderExecutionGate } from '@agroasys/sdk';
import { createRelayerApp } from '../../../relayer/src/app';
import type { RelayerConfig } from '../../../relayer/src/config';
import { createOrderEscrowCodeCheck } from '../../../relayer/src/orderEscrowCode';
import type { RelayerSigningRequest } from '../../../relayer/src/signingPolicy';
import { createPostgresSigningRequestLedger } from '../../../relayer/src/signingRequestLedger';
import { createRelayerServers } from '../../../relayer/src/tlsServer';
import type { OrderChain } from '../../../oracle/tests/helpers/orderChain';
import { createPostgresGaslessNonceReservationStore } from '../../src/core/gaslessNonceReservationStore';
import { createPostgresManagedSignerValidationRecorder } from '../../src/core/managedSignerAuditStore';
import { createHttpManagedSignerTransport } from '../../src/core/managedSignerTransport';
import { createManagedOrderSigner } from '../../src/core/orderV2/orderSigner';
import { config as gatewayConfig } from './gaslessManagedSignerFixtures';
import { testPostgresPort } from './userActionEnginePostgres';

function certificate() {
  const directory = mkdtempSync(path.join(tmpdir(), 'relayer-tls-'));
  const [key, cert] = ['key', 'crt'].map((name) => path.join(directory, name));
  try {
    execFileSync(
      'openssl',
      [
        ...[
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
        ],
        ...['-keyout', key, '-out', cert, '-addext', 'subjectAltName=DNS:localhost'],
      ],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/**
 * The real relayer service: its TLS server, service authentication, signing policy and permanent ledger.
 * Only KMS is replaced, by a local key that stands behind the same checks.
 */
export async function startManagedRelayer(chain: OrderChain, gatewayDatabase: Pool) {
  const connection = { host: '127.0.0.1', port: testPostgresPort(), user: 'postgres' };
  const admin = new Pool({ ...connection, password: 'postgres', database: 'postgres' });
  const name = `mr_${randomUUID().replace(/-/g, '')}_relayer`;
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD 'local-test-only' NOBYPASSRLS`);
  await admin.query(`CREATE DATABASE ${name}`);
  const owner = new Pool({
    ...connection,
    password: 'postgres',
    database: name,
    options: `-c app.runtime_db_user=${name}`,
  });
  await runVersionedMigrations({
    pool: owner,
    serviceName: 'relayer',
    manifestPath: path.resolve(__dirname, '../../../relayer/src/database/migrations.json'),
    runtimeDbUser: name,
  });
  const runtime = new Pool({
    ...connection,
    user: name,
    password: 'local-test-only',
    database: name,
    options: '-c app.service_name=relayer',
  });

  const secret = randomUUID() + randomUUID();
  const { chainId, escrowAddress, tokenAddress } = chain.deployment;
  const config: RelayerConfig = {
    port: 0,
    nodeEnv: 'test',
    chainId,
    escrowAddress: '0x1000000000000000000000000000000000000001',
    orderEscrowV2: {
      escrowAddress,
      codehash: chain.codehash,
      rpcUrl: chain.provider._getConnection().url,
    },
    usdcAddress: tokenAddress,
    kmsKeyId: 'local-test-key',
    kmsExpectedAddress: chain.relayerWallet.address,
    apiKeysJson: JSON.stringify({ id: 'gateway', secret, active: true }),
    authMaxSkewSeconds: 300,
    authNonceTtlSeconds: 600,
    maxGasLimit: 2_000_000n,
    maxFeePerGasWei: 50_000_000_000n,
    maxNativeCostWei: 100_000_000_000_000_000n,
  };
  /** What the key was used for, and whether its answer gets lost. */
  const control = { loseAnswer: false, signed: [] as RelayerSigningRequest[] };
  const nonces = createInMemoryNonceStore();
  let clock = Date.now();
  const createApp = (orderExecution?: OrderExecutionGate) =>
    createRelayerApp(config, {
      authNonceStore: nonces,
      signingRequests: createPostgresSigningRequestLedger(runtime),
      now: () => new Date(clock),
      orderEscrowCode: createOrderEscrowCodeCheck(config),
      ...(orderExecution ? { orderExecution } : {}),
      signer: {
        getAddress: async () => chain.relayerWallet.address,
        async signTransaction(request) {
          control.signed.push(request);
          const { data, to, nonce, gasLimit, type, ...fees } = request.transaction;
          const raw = await chain.relayerWallet.signTransaction({
            ...{ chainId, data, to, nonce, gasLimit, type, value: 0n },
            maxFeePerGas: fees.maxFeePerGasWei,
            maxPriorityFeePerGas: fees.maxPriorityFeePerGasWei,
          });
          if (control.loseAnswer) throw new Error('The connection to the key was lost');
          return raw;
        },
      },
    });

  const tls = certificate();
  const earlier = { ...process.env };
  Object.assign(process.env, { RELAYER_TLS_CERT_PEM: tls.cert, RELAYER_TLS_KEY_PEM: tls.key });
  const open = createRelayerServers(createApp({ assertEnabled: () => undefined })).service;
  const held = createRelayerServers(createApp()).service;
  process.env = earlier;
  const signerOf = async (server: typeof open) => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const transport = createHttpManagedSignerTransport({
      ...gatewayConfig,
      gaslessManagedSignerUrl: `https://localhost:${(server.address() as AddressInfo).port}`,
      gaslessManagedSignerCaPem: tls.cert,
      gaslessManagedSignerApiKey: 'gateway',
      gaslessManagedSignerApiSecret: secret,
    });
    const signer = createManagedOrderSigner({
      expectedAddress: chain.relayerWallet.address,
      reservations: createPostgresGaslessNonceReservationStore(gatewayDatabase),
      recordValidation: createPostgresManagedSignerValidationRecorder(gatewayDatabase),
      now: () => clock,
      transport: {
        getSignerAddress: async () => {
          clock = (await chain.now()) * 1000;
          return transport.getSignerAddress();
        },
        checkTransaction: (request) => transport.checkTransaction!(request),
        signTransaction: (request) => transport.signTransaction(request),
      },
    });
    return { signer, transport };
  };

  return {
    ...(await signerOf(open)),
    held: await signerOf(held),
    control,
    async close() {
      for (const server of [open, held]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await Promise.all([runtime.end(), owner.end(), nonces.close()]);
      await admin.query(`DROP DATABASE ${name}`);
      await admin.query(`DROP ROLE ${name}`);
      await admin.end();
    },
  };
}
