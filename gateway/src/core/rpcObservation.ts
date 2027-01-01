/** SPDX-License-Identifier: Apache-2.0 */
import type { GatewayConfig } from '../config/env';

export type RpcObservationConfig = Pick<
  GatewayConfig,
  'rpcUrl' | 'rpcFallbackUrls' | 'rpcReadTimeoutMs' | 'chainId' | 'escrowAddress'
>;
export type RpcObserver = (url: string, method: string, params: unknown[]) => Promise<unknown>;

/** Configured order. The label is the only provider identity that may leave the gateway. */
export function rpcEndpoints(config: RpcObservationConfig): Array<{ label: string; url: string }> {
  return [config.rpcUrl, ...config.rpcFallbackUrls].map((url, index) => ({
    label: index === 0 ? 'Primary' : `Fallback ${index}`,
    url,
  }));
}

/** One read against one endpoint, without failover, so that providers can be compared. */
export function createRpcObserver(timeoutMs: number, fetcher: typeof fetch = fetch): RpcObserver {
  return async (url, method, params) => {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error('RPC read failed');
    const body = (await response.json()) as { result?: unknown; error?: unknown } | null;
    if (!body || body.error !== undefined || body.result === undefined) {
      throw new Error('RPC read failed');
    }
    return body.result;
  };
}

export function rpcQuantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error('Invalid RPC quantity');
  }
  return BigInt(value);
}

export function rpcHex(value: bigint): string {
  return `0x${value.toString(16)}`;
}
