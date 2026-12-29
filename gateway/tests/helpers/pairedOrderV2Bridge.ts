/** SPDX-License-Identifier: Apache-2.0 */
// Version 2 composition for the paired HTTPS harness. Production modules never import this file.
// Real: contracts, Gateway routes, request authentication, migrations, relayer and command store.
// Controlled: the execution gate is open, the Oracle signs in this process, and signed terms are accepted.
// Left out: the request rate limit, because a test sends in seconds what production sends in hours.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createServer, type Server } from 'node:https';
import type { RequestHandler } from 'express';
import type { BaseContract } from 'ethers';
import { AgroasysEscrow__factory } from '@agroasys/sdk';
import { createInMemoryNonceStore } from '@agroasys/shared-auth';
import { createApp } from '../../src/app';
import { createPostgresIdempotencyStore } from '../../src/core/idempotencyStore';
import { createServiceApiKeyLookup } from '../../src/core/serviceAuth';
import { createSettlementRouter } from '../../src/routes/settlement';
import { config } from './gaslessManagedSignerFixtures';
import { parsePublicKeys } from '@agroasys/shared-db/reconciliationEvidence';
import { verifyFundingExport } from '../../../reconciliation/src/core/orderFundingExport';
import { reviewDeployment } from './orderDeploymentReview';
import { startManagedRelayer } from './localManagedRelayer';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './orderV2Fixture';

type Failure = 'none' | 'outage' | 'lose_answer' | 'lose_broadcast' | 'lose_oracle_request';
type Command = { id: string; name: string; input: Record<string, string> };

let fixture: OrderV2Fixture | undefined;
let managedRelayer: Awaited<ReturnType<typeof startManagedRelayer>> | undefined;
let server: Server | undefined;
let failure: Failure = 'none';
let clockOffsetMs = 0;
/** What reconciliation says about each order. Its own suites prove how it finds that out. */
const incidents = new Map<string, string>();
/** Incidents that reconciliation records right after the signature of a payment, before it is sent. */
const incidentsAfterSigning = new Map<string, string>();
const systemNow = Date.now;
Date.now = () => systemNow() + clockOffsetMs;

/** An outage never reaches the service. A lost answer reaches it, and only the caller learns nothing. */
const failOnRequest: RequestHandler = (req, res, next) => {
  if (failure === 'outage') return void req.socket.destroy();
  if (failure !== 'lose_answer') return next();
  res.json = () => {
    req.socket.destroy();
    return res;
  };
  next();
};

async function start(secret: string) {
  if (!process.send || process.env.COTSEL_PAIRED_LIFECYCLE_FIXTURE !== 'true')
    throw new Error('The explicit paired fixture is required');
  // The local key can replace a nonce. The managed relayer service never does, so both are tested.
  fixture = await createOrderV2Fixture(
    undefined,
    process.env.PAIRED_MANAGED_RELAYER === 'true'
      ? async (chain, database) => {
          managedRelayer = await startManagedRelayer(chain, database);
          return managedRelayer.signer;
        }
      : undefined,
  );
  const { chain, database, dependencies, relayer, service } = fixture;
  dependencies.containment = async ({ orderKey }) => {
    const incident = incidents.get(orderKey);
    if (incident === 'unreadable') throw new Error('Reconciliation is unavailable');
    return incident ? { incidentReference: incident, state: 'CONTAINED' } : null;
  };
  const sign = relayer.sign.bind(relayer);
  relayer.sign = async (transaction, command) => {
    const signed = await sign(transaction, command);
    const incident = incidentsAfterSigning.get(command.orderKey);
    if (incident && command.effect === 'payout') {
      incidents.set(command.orderKey, incident);
      incidentsAfterSigning.delete(command.orderKey);
    }
    return signed;
  };
  const broadcast = relayer.broadcast.bind(relayer);
  relayer.broadcast = (raw) =>
    failure === 'lose_broadcast' ? Promise.reject(new Error('timeout')) : broadcast(raw);
  const gatewayConfig = {
    ...config,
    chainId: chain.deployment.chainId,
    escrowAddress: chain.escrowAddress,
    usdcAddress: chain.tokenAddress,
    orderEscrowV2Address: chain.escrowAddress,
  };
  const router = createSettlementRouter({
    config: gatewayConfig,
    settlementService: {} as never,
    settlementStore: {} as never,
    nonceStore: createInMemoryNonceStore(),
    idempotencyStore: createPostgresIdempotencyStore(database.runtime),
    lookupServiceApiKey: createServiceApiKeyLookup(
      JSON.stringify([{ id: OWNER, secret, active: true }]),
    ),
    orderV2: { service, gate: dependencies.gate },
  });
  const app = createApp(gatewayConfig, {
    version: 'paired-order-v2-fixture',
    commitSha: 'fixture',
    buildTime: 'fixture',
    readinessCheck: async () => [],
    requestRateLimitMiddleware: failOnRequest,
    extraRouter: router,
  });
  const tls = process.env.PAIRED_TEST_TLS_DIRECTORY!;
  server = createServer(
    {
      key: readFileSync(path.join(tls, 'server.key')),
      cert: readFileSync(path.join(tls, 'server.crt')),
    },
    app,
  );
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `https://127.0.0.1:${port}/api/dashboard-gateway/v1`,
    apiKey: OWNER,
    chainId: chain.deployment.chainId,
    escrowAddress: chain.escrowAddress.toLowerCase(),
    tokenAddress: chain.tokenAddress.toLowerCase(),
    rpcUrls: ['127.0.0.1', 'localhost'].map((host) => `http://${host}:${chain.port}`),
  };
}

const contract = (value: unknown) => value as BaseContract;

const commands: Record<string, (input: Record<string, string>) => Promise<unknown>> = {
  start: ({ secret }) => start(secret!),
  finalize: () => fixture!.chain.finalize(),
  async mint({ amount }) {
    const { chain } = fixture!;
    const mint = contract(chain.token.connect(chain.admins[2]!)).getFunction('mint');
    await (await mint(chain.buyer.address, BigInt(amount!))).wait();
  },
  /** Moves both this process and the chain. The caller moves its own clock. */
  async advance({ seconds }) {
    clockOffsetMs += Number(seconds) * 1000;
    await fixture!.chain.advance(Number(seconds));
  },
  async fail({ mode }) {
    failure = mode as Failure;
    fixture!.oracle.mode = failure === 'lose_oracle_request' ? 'lose_request' : 'normal';
  },
  async contain({ key, incident, afterSigning }) {
    if (incident) (afterSigning ? incidentsAfterSigning : incidents).set(key!, incident);
    else incidents.delete(key!);
  },
  /** One administrator stops the payments of one order on chain. */
  async pauseOrder({ key }) {
    const { chain } = fixture!;
    await (await chain.escrow.connect(chain.admins[0]!).pauseTrade(BigInt(key!))).wait();
    await chain.finalize();
  },
  /** One administrator stops the payments of every order on chain. */
  async pauseEscrow() {
    const { chain } = fixture!;
    await (await chain.escrow.connect(chain.admins[0]!).pause()).wait();
    await chain.finalize();
  },
  /** Asks the contract itself, without a transaction, whether silence would pay this order now. */
  async wouldPayOnSilence({ key }) {
    const { chain } = fixture!;
    return chain.escrow
      .connect(chain.relayerWallet)
      .releaseAfterInspectionExpiry.staticCall(key!)
      .then(
        () => true,
        () => false,
      );
  },
  /** An administrator stops the Oracle role, as after a key loss. */
  async stopOracle() {
    const { chain } = fixture!;
    const roles = AgroasysEscrow__factory.connect(
      await chain.escrow.governanceSource(),
      chain.admins[0]!,
    );
    await (await roles.disableOracleEmergency()).wait();
  },
  /** Two of the three administrators approve one exact split on the real contract. */
  async settleDispute({ key, supplier, buyer, evidence }) {
    const { chain } = fixture!;
    const [first, second] = chain.admins;
    const proposed = await chain.escrow
      .connect(first!)
      .proposeResolution(key!, BigInt(supplier!), BigInt(buyer!), evidence!);
    await proposed.wait();
    const approved = await chain.escrow
      .connect(second!)
      .approveResolution(await chain.escrow.resolutionCounter());
    return (await approved.wait())!.hash.toLowerCase();
  },
  /** One administrator sends a call that the backend prepared, exactly as it is. */
  async govern({ administrator, data }) {
    const { chain } = fixture!;
    const sent = await chain.admins[Number(administrator)]!.sendTransaction({
      to: chain.escrowAddress,
      data: data!,
    });
    return (await sent.wait())!.hash.toLowerCase();
  },
  /** The review that Cotsel signs, on this chain and with the export that the marketplace signed and stored. */
  review: async ({ body, publicKeys }) => {
    const { chain } = fixture!;
    const { evidence, bindings } = verifyFundingExport(
      body!,
      parsePublicKeys(publicKeys!),
      { chainId: chain.deployment.chainId, escrowAddress: chain.escrowAddress.toLowerCase() },
      new Date(),
    );
    return { evidence, ...(await reviewDeployment(chain, bindings)) };
  },
  async inspect() {
    const { chain, relayedTransactions, oracle } = fixture!;
    return {
      relayed: await relayedTransactions(),
      oracle: await chain.oracleTransactions(),
      asked: oracle.asked,
      escrowBalance: String(
        await contract(chain.token).getFunction('balanceOf')(chain.escrowAddress),
      ),
      supplierBalance: String(
        await contract(chain.token).getFunction('balanceOf')(chain.supplier.address),
      ),
      buyerBalance: String(
        await contract(chain.token).getFunction('balanceOf')(chain.buyer.address),
      ),
    };
  },
  close,
};

async function close() {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  await managedRelayer?.close();
  managedRelayer = undefined;
  await fixture?.close();
  fixture = undefined;
}

let queue = Promise.resolve();
process.on('message', ({ id, name, input }: Command) => {
  queue = queue.then(async () => {
    try {
      const command = commands[name];
      if (!command) throw new Error(`Unknown paired command ${name}`);
      process.send!({ id, result: (await command(input)) ?? null });
      if (name === 'close') process.disconnect?.();
    } catch (error) {
      process.send?.({ id, error: error instanceof Error ? error.message : 'failed' });
    }
  });
});
process.once('disconnect', () => {
  void close().finally(() => process.exit());
});
