/** SPDX-License-Identifier: Apache-2.0 */
import { JsonRpcProvider, Wallet, type Provider } from 'ethers';
import type { Pool } from 'pg';
import {
  HELD_ORDER_EXECUTION,
  requireReviewedOrderEscrowCode,
  type OrderExecutionGate,
} from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { cacheSuccessfulCheck } from '@agroasys/shared-edge';
import type { GatewayConfig } from '../../config/gatewayConfig';
import type { ReconciliationEvidenceConfig } from '../../config/reconciliationEvidenceConfig';
import { createPostgresGaslessNonceReservationStore } from '../gaslessNonceReservationStore';
import { createPostgresRelayerKeyLock } from '../gaslessRelayerBroadcastLock';
import { createPostgresManagedSignerValidationRecorder } from '../managedSignerAuditStore';
import { createManagedSignerTransport } from '../managedSignerTransport';
import type { RicardianClient } from '../ricardianClient';
import type { DownstreamServiceOrchestrator } from '../serviceOrchestrator';
import { OrderCommandService } from './orderCommandService';
import { createOrderContainmentReader } from './orderContainment';
import { createOrderCommandStore } from './orderCommandStore';
import { createOrderOracleClient } from './orderOracleClient';
import { OrderRelayer } from './orderRelayer';
import { createLocalOrderSigner, createManagedOrderSigner, type OrderSigner } from './orderSigner';
import { createOrderSignedTermsCheck } from './orderSignedTerms';

const CODE_PROOF_MS = 60_000;

/**
 * Builds the version 2 service, or returns `null` when it is not fully configured. The approved relayer
 * service signs. A local key works only outside production.
 */
export function createOrderCommandService(
  config: GatewayConfig,
  dependencies: {
    pool: Pool;
    orchestrator: DownstreamServiceOrchestrator;
    ricardian: Pick<RicardianClient, 'getDocument'>;
    gate: OrderExecutionGate;
    /** Without it no payment of a version 2 order can be sent. */
    reconciliation: ReconciliationEvidenceConfig | null;
  },
): OrderCommandService | null {
  const { pool, orchestrator, ricardian, gate, reconciliation } = dependencies;
  const { orderEscrowV2Address, orderEscrowV2Codehash } = config;
  if (!orderEscrowV2Address || !orderEscrowV2Codehash || !config.gaslessExecutionEnabled)
    return null;

  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
  });
  const signer = createSigner(config, pool, provider);
  if (!signer) return null;
  const witnesses = createOrderWitnesses(config);

  return new OrderCommandService({
    gate,
    store: createOrderCommandStore(pool),
    relayer: new OrderRelayer(
      {
        chainId: config.chainId,
        escrowAddress: orderEscrowV2Address,
        tokenAddress: config.usdcAddress,
        codehash: orderEscrowV2Codehash,
      },
      provider,
      signer,
      witnesses,
      {
        maxGasLimit: config.gaslessMaxGasLimit ?? 1_500_000n,
        maxFeePerGasWei: config.gaslessMaxFeePerGasWei ?? 50_000_000_000n,
        maxNativeCostWei: config.gaslessMaxNativeCostWei ?? 100_000_000_000_000_000n,
      },
    ),
    oracle: createOrderOracleClient(orchestrator),
    broadcastLock: createPostgresRelayerKeyLock(pool),
    requireSignedTerms: createOrderSignedTermsCheck(ricardian),
    containment: createOrderContainmentReader(reconciliation),
    isPaused: (effect) =>
      Boolean(config.gaslessBroadcastPaused) ||
      (effect === 'fund' && Boolean(config.newTradeIntakePaused)),
  });
}

/** For readiness: whether the reviewed contract answers. Undefined when this Gateway has no version 2 escrow. */
export function createOrderEscrowProbe(config: GatewayConfig): (() => Promise<void>) | undefined {
  const { orderEscrowV2Address: escrowAddress, orderEscrowV2Codehash: codehash } = config;
  if (!escrowAddress || !codehash) return undefined;
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
  });
  return cacheSuccessfulCheck(
    () => requireReviewedOrderEscrowCode(provider, { escrowAddress, codehash }),
    CODE_PROOF_MS,
  );
}

/** Up to two nodes of different hosts. Each one is asked by itself. */
export function createOrderWitnesses({
  rpcUrl,
  rpcFallbackUrls,
}: Pick<GatewayConfig, 'rpcUrl' | 'rpcFallbackUrls'>): JsonRpcProvider[] {
  const hosts = new Map<string, string>();
  for (const url of [rpcUrl, ...rpcFallbackUrls]) {
    const { hostname } = new URL(url);
    if (!hosts.has(hostname)) hosts.set(hostname, url);
  }
  return [...hosts.values()]
    .slice(0, 2)
    .map((url) => new JsonRpcProvider(url, undefined, { cacheTimeout: -1 }));
}

function createSigner(config: GatewayConfig, pool: Pool, provider: Provider): OrderSigner | null {
  const { gaslessSignerCustodyMode: mode, gaslessKmsExpectedAddress: expectedAddress } = config;
  if (mode === 'kms')
    return expectedAddress && config.gaslessManagedSignerUrl
      ? createManagedOrderSigner({
          transport: createManagedSignerTransport(config),
          expectedAddress,
          reservations: createPostgresGaslessNonceReservationStore(pool),
          recordValidation: createPostgresManagedSignerValidationRecorder(pool),
        })
      : null;
  const key = config.gaslessExecutorPrivateKey;
  if (!key || config.nodeEnv === 'production' || (mode && mode !== 'raw_private_key')) return null;
  return createLocalOrderSigner(new Wallet(key, provider));
}

/** What every deployed Gateway serves. No setting can open the gate, so opening it needs a reviewed change. */
export function createHeldOrderRuntime(
  config: GatewayConfig,
  dependencies: Omit<Parameters<typeof createOrderCommandService>[1], 'gate'>,
) {
  const gate = HELD_ORDER_EXECUTION;
  return { gate, service: createOrderCommandService(config, { ...dependencies, gate }) };
}
