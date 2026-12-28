/** SPDX-License-Identifier: Apache-2.0 */
import type { IndexerDiagnostic } from './operationsDiagnosticsService';
import {
  createRpcObserver,
  rpcEndpoints,
  rpcHex,
  rpcQuantity,
  type RpcObservationConfig,
  type RpcObserver,
} from './rpcObservation';

export interface RpcProviderPosture {
  label: string;
  state: 'responding' | 'unavailable' | 'wrong_chain' | 'contract_missing';
  latestBlock: string | null;
  finalizedBlock: string | null;
  comparedHash: string | null;
}

export interface ChainPosture {
  source: 'gateway_rpc';
  queriedAt: string;
  agreement: 'agreed' | 'diverged' | 'not_compared';
  comparedBlock: string | null;
  providers: RpcProviderPosture[];
  indexer: {
    checkpointBlock: string | null;
    finalizedBlock: string | null;
    lagBlocks: string | null;
    /** Whether every responding provider holds the checkpoint block under the same hash. */
    canonical: boolean | null;
  };
}

export interface ChainPostureReader {
  getChainPosture(): Promise<ChainPosture>;
}

interface Endpoint {
  url: string;
  posture: RpcProviderPosture;
}

function blockHeader(value: unknown): { number: bigint; hash: string } {
  const { number, hash } = (value ?? {}) as { number?: unknown; hash?: unknown };
  if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) {
    throw new Error('Invalid RPC block');
  }
  return { number: rpcQuantity(number), hash: hash.toLowerCase() };
}

/** Read-only. Asks each provider separately: the managed provider would hide a disagreement. */
export class ChainPostureService implements ChainPostureReader {
  private readonly observe: RpcObserver;

  constructor(
    private readonly config: RpcObservationConfig,
    private readonly readIndexer: () => Promise<IndexerDiagnostic>,
    observe?: RpcObserver,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.observe = observe ?? createRpcObserver(Math.min(config.rpcReadTimeoutMs, 5000));
  }

  async getChainPosture(): Promise<ChainPosture> {
    const [endpoints, indexer] = await Promise.all([
      Promise.all(rpcEndpoints(this.config).map((endpoint) => this.inspect(endpoint))),
      this.readIndexer(),
    ]);
    const responding = endpoints.filter(({ posture }) => posture.state === 'responding');
    const finalized = responding.map(({ posture }) => BigInt(posture.finalizedBlock!));
    // The highest block that every responding provider reports as final.
    const shared = finalized.length ? finalized.reduce((a, b) => (a < b ? a : b)) : null;
    if (shared !== null) {
      await Promise.all(
        responding.map(async ({ url, posture }) => {
          posture.comparedHash = await this.hashAt(url, shared);
        }),
      );
    }
    return {
      source: 'gateway_rpc',
      queriedAt: this.now().toISOString(),
      agreement: this.agreement(responding),
      comparedBlock: shared?.toString() ?? null,
      providers: endpoints.map(({ posture }) => posture),
      indexer: await this.indexerPosture(indexer, responding),
    };
  }

  private async inspect({ label, url }: { label: string; url: string }): Promise<Endpoint> {
    const posture: RpcProviderPosture = {
      label,
      state: 'unavailable',
      latestBlock: null,
      finalizedBlock: null,
      comparedHash: null,
    };
    try {
      const [chainId, latest, finalized, code] = await Promise.all([
        this.observe(url, 'eth_chainId', []),
        this.observe(url, 'eth_blockNumber', []),
        this.observe(url, 'eth_getBlockByNumber', ['finalized', false]),
        this.observe(url, 'eth_getCode', [this.config.escrowAddress, 'latest']),
      ]);
      if (rpcQuantity(chainId) !== BigInt(this.config.chainId)) {
        return { url, posture: { ...posture, state: 'wrong_chain' } };
      }
      return {
        url,
        posture: {
          ...posture,
          state: code === '0x' ? 'contract_missing' : 'responding',
          latestBlock: rpcQuantity(latest).toString(),
          finalizedBlock: blockHeader(finalized).number.toString(),
        },
      };
    } catch {
      return { url, posture };
    }
  }

  private async hashAt(url: string, block: bigint): Promise<string | null> {
    try {
      const header = blockHeader(
        await this.observe(url, 'eth_getBlockByNumber', [rpcHex(block), false]),
      );
      return header.number === block ? header.hash : null;
    } catch {
      return null;
    }
  }

  private agreement(responding: Endpoint[]): ChainPosture['agreement'] {
    const hashes = responding.map(({ posture }) => posture.comparedHash);
    // Two URLs of one host are one provider, so they cannot confirm each other.
    const hosts = new Set(responding.map(({ url }) => new URL(url).hostname.toLowerCase()));
    if (hosts.size < 2 || hashes.includes(null)) return 'not_compared';
    return new Set(hashes).size === 1 ? 'agreed' : 'diverged';
  }

  private async indexerPosture(
    indexer: IndexerDiagnostic,
    responding: Endpoint[],
  ): Promise<ChainPosture['indexer']> {
    const { checkpoint } = indexer;
    // Lag is measured to the highest final block, so a provider that is behind cannot hide it.
    const finalizedBlock = responding
      .map(({ posture }) => BigInt(posture.finalizedBlock!))
      .reduce<bigint | null>((high, block) => (high === null || block > high ? block : high), null);
    if (!checkpoint || finalizedBlock === null) {
      return {
        checkpointBlock: checkpoint?.blockNumber ?? null,
        finalizedBlock: finalizedBlock?.toString() ?? null,
        lagBlocks: null,
        canonical: null,
      };
    }
    const block = BigInt(checkpoint.blockNumber);
    const hashes = await Promise.all(responding.map(({ url }) => this.hashAt(url, block)));
    return {
      checkpointBlock: checkpoint.blockNumber,
      finalizedBlock: finalizedBlock.toString(),
      lagBlocks: (finalizedBlock > block ? finalizedBlock - block : 0n).toString(),
      canonical: hashes.includes(null)
        ? null
        : hashes.every((hash) => hash === checkpoint.blockHash.toLowerCase()),
    };
  }
}
