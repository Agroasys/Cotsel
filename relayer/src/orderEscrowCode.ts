/** SPDX-License-Identifier: Apache-2.0 */
import { OrderEscrowCodeMismatchError, requireReviewedOrderEscrowCode } from '@agroasys/sdk';
import { FetchRequest, JsonRpcProvider } from 'ethers';
import type { RelayerConfig } from './config';
import { RelayerError } from './errors';
import { logger } from './logger';

const RPC_TIMEOUT_MS = 5_000;

/**
 * Proves that the reviewed contract answers at the approved address. `maxAgeMs` accepts an earlier proof: a node
 * that stops answering between the check and the signature must not leave the caller with a reserved nonce.
 */
export type OrderEscrowCodeCheck = (maxAgeMs: number) => Promise<void>;

type ChainReader = Pick<JsonRpcProvider, 'send' | 'getCode'>;

function connect({ orderEscrowV2, chainId }: RelayerConfig): ChainReader {
  const request = new FetchRequest(orderEscrowV2!.rpcUrl);
  request.timeout = RPC_TIMEOUT_MS;
  return new JsonRpcProvider(request, chainId, { staticNetwork: true });
}

export function createOrderEscrowCodeCheck(
  config: RelayerConfig,
  chain: ChainReader | null = config.orderEscrowV2 ? connect(config) : null,
  now: () => number = Date.now,
): OrderEscrowCodeCheck | undefined {
  const { orderEscrowV2, chainId } = config;
  if (!orderEscrowV2 || !chain) return undefined;
  let provenAt = -Infinity;
  return async (maxAgeMs) => {
    if (now() - provenAt < maxAgeMs) return;
    const startedAt = now();
    const [answeredChain] = await Promise.all([
      chain.send('eth_chainId', []) as Promise<string>,
      requireReviewedOrderEscrowCode(chain, orderEscrowV2),
    ]);
    if (BigInt(answeredChain) !== BigInt(chainId)) throw new Error('The node serves another chain');
    provenAt = startedAt;
  };
}

/** Nothing was claimed or signed yet, so both answers are safe to repeat. */
export async function requireOrderEscrowCode(
  check: OrderEscrowCodeCheck | undefined,
  maxAgeMs: number,
): Promise<void> {
  try {
    if (!check) throw new Error('The code of the order escrow has no check');
    await check(maxAgeMs);
  } catch (error) {
    if (error instanceof OrderEscrowCodeMismatchError) {
      logger.error('The order escrow does not run its reviewed code');
      throw new RelayerError(403, 'SIGNING_POLICY_REJECTED', error.message);
    }
    throw new RelayerError(
      503,
      'CHAIN_UNAVAILABLE',
      'The code of the order escrow could not be verified',
    );
  }
}
