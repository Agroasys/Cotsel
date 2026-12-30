/** SPDX-License-Identifier: Apache-2.0 */
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { createOracleDispatchWitnesses } from '../blockchain/dispatch-finality';
import { createOracleSigner, type OracleSignerConfig } from '../blockchain/sdk-client';
import type { OracleConfig } from '../types';
import { OrderEscrowClient } from './order-escrow-client';

/** The V2 client signs with the same Oracle key, but its signing policy is bound to the V2 escrow. */
export function createOrderEscrowClient(
  config: Pick<
    OracleConfig,
    'rpcUrl' | 'rpcFallbackUrls' | 'rpcQuorum' | 'rpcStallTimeoutMs' | 'chainId' | 'usdcAddress'
  >,
  { escrowAddress, codehash }: { escrowAddress: string; codehash: string },
  signerConfig: OracleSignerConfig,
): OrderEscrowClient {
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
    stallTimeoutMs: config.rpcStallTimeoutMs,
  });
  return new OrderEscrowClient(
    { chainId: config.chainId, escrowAddress, tokenAddress: config.usdcAddress, codehash },
    provider,
    createOracleSigner(signerConfig, provider, config.chainId, escrowAddress).signer,
    createOracleDispatchWitnesses([config.rpcUrl, ...config.rpcFallbackUrls]),
  );
}
