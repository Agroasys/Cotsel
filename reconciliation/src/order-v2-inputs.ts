import { FetchRequest, JsonRpcProvider } from 'ethers';
import { fetchWithTimeout } from './utils/fetchWithTimeout';
import type { DeploymentEvent } from './core/orderEscrowV2Coverage';

/** What the operator commands of version 2 read from their arguments and from the indexer. */
export const WORD = /^0x[a-f0-9]{64}$/;
export const ADDRESS = /^0x[a-f0-9]{40}$/;

/**
 * For the log, without any HTTP endpoint, the only kind these commands accept: the address of an RPC provider or an indexer can contain its key. The full
 * message of an ethers error also contains the request, so only its short form is used.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const { shortMessage } = error as { shortMessage?: unknown };
  const reason = typeof shortMessage === 'string' ? shortMessage : error.message;
  return reason.replace(/https?:\/\/[^\s"']+/gi, '[endpoint]');
}

export function requireValue(value: string | undefined, pattern: RegExp, name: string) {
  if (!value || !pattern.test(value)) throw new Error(`Invalid or missing --${name}`);
  return value;
}

/** Whether the indexer gave this row in its own format. Any other row is no statement about the escrow. */
export function isIndexedEvent(
  value: unknown,
  events: readonly string[],
): value is DeploymentEvent {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  const text = (name: string, pattern: RegExp) =>
    typeof row[name] === 'string' && pattern.test(row[name]);
  const { parameters } = row;
  return (
    text('chainId', /^[1-9][0-9]{0,15}$/) &&
    text('escrowAddress', ADDRESS) &&
    ['blockHash', 'txHash'].every((name) => text(name, WORD)) &&
    (row.orderKey === null || text('orderKey', WORD)) &&
    events.some((name) => name === row.eventName) &&
    [row.blockNumber, row.logIndex].every((at) => Number.isSafeInteger(at) && Number(at) >= 0) &&
    typeof parameters === 'object' &&
    parameters !== null &&
    Object.values(parameters).every((given) => ['string', 'boolean'].includes(typeof given))
  );
}

/** `internal` also accepts plain HTTP: a service of the same private network has no certificate. */
export function safeEndpoint(value: string | undefined, name: string, internal = false): URL {
  if (!value) throw new Error(`Missing --${name}`);
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        (internal || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      ))
  )
    throw new Error(`Invalid --${name} endpoint`);
  return url;
}

export function witnessEndpoints(rpc: string | undefined, witness: string | undefined): URL[] {
  const endpoints = [safeEndpoint(rpc, 'rpc'), safeEndpoint(witness, 'witness-rpc')];
  if (endpoints[0].origin === endpoints[1].origin)
    throw new Error('Order reconciliation requires distinct RPC origins');
  return endpoints;
}

export function connectWitnesses(endpoints: URL[], chainId: bigint): JsonRpcProvider[] {
  return endpoints.map((endpoint) => {
    const request = new FetchRequest(endpoint.href);
    request.timeout = 10_000;
    return new JsonRpcProvider(request, chainId, { cacheTimeout: -1 });
  });
}

/** The final block up to which the indexer of this deployment has read the chain. */
export async function readIndexerCheckpoint(
  endpoint: URL,
  { chainId, escrow }: { chainId: bigint; escrow: string },
): Promise<{ number: number; hash: string }> {
  const indexedCoverage = await fetchWithTimeout(endpoint.href, { redirect: 'error' }, 10_000);
  if (!indexedCoverage.ok) throw new Error('Finalized indexer coverage is unavailable');
  const report = (await indexedCoverage.json()) as {
    ready?: unknown;
    checkpoint?: {
      protocolVersion?: string;
      escrowAddress?: string;
      chainId?: string;
      blockNumber?: string;
      blockHash?: string;
    };
  } | null;
  const checkpoint = report?.checkpoint;
  if (report?.ready !== true) throw new Error('The indexer has no finalized coverage yet');
  if (
    checkpoint?.protocolVersion !== 'order_v2' ||
    checkpoint.escrowAddress !== escrow ||
    checkpoint.chainId !== String(chainId)
  )
    throw new Error('The indexer checkpoint belongs to a different protocol deployment');
  const number = Number(
    requireValue(checkpoint.blockNumber, /^[1-9][0-9]{0,9}$/, 'indexer-height'),
  );
  const hash = requireValue(checkpoint.blockHash, WORD, 'indexer-block-hash');
  return { number, hash };
}
