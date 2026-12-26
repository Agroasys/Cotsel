import { evaluateReadiness, type ReadinessResult } from '@agroasys/shared-edge';
import { RpcUnavailableError, callRpc } from './rpc-preflight';

/**
 * Startup gates and runtime readiness for the indexer pipeline.
 *
 * Startup gates refuse to run at all when the chain cannot support the
 * projection (no finality tag, or a stored checkpoint that is not on this
 * chain). Readiness reports, while running, whether the projection may be
 * trusted: the RPC still serves the configured chain, the checkpoint is within
 * the allowed lag of the finalized head and still on that chain, and no poison
 * log is quarantined.
 */

export const PROCESSOR_STATUS_TABLE = 'squid_processor.status';

export const DEFAULT_TIMEOUT_MS = 3000;
const EMPTY_HASH = '0x';

export class ChainReadinessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChainReadinessError';
  }
}

/** A stored block is not on the chain any more. Only a rebuilt projection can continue. */
export class ChainDivergedError extends ChainReadinessError {}

export interface ProcessorCheckpoint {
  height: number;
  hash: string;
}

/** Minimal surface of a `pg` pool/client, so tests can supply a fake. */
export interface CheckpointQueryExecutor {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

const READ_CHECKPOINT_SQL = `SELECT status.height, status.hash, incident.held,
    EXISTS(SELECT 1 FROM squid_processor.hot_block) AS pending_rollback
  FROM (SELECT EXISTS(SELECT 1 FROM public.indexer_rebuild_hold) AS held) incident
  LEFT JOIN (SELECT height, hash FROM ${PROCESSOR_STATUS_TABLE} WHERE id = 0) status ON true`;

/** The finalized checkpoint Subsquid commits together with each batch, or null before the first batch. */
export async function readProcessorCheckpoint(
  executor: CheckpointQueryExecutor,
  purpose: 'processor' | 'readiness' = 'processor',
): Promise<ProcessorCheckpoint | null> {
  const result = await executor.query(READ_CHECKPOINT_SQL);
  const row = result.rows[0];
  if (row?.held) throw new ChainReadinessError('Chain divergence: projection rebuild required');
  // The processor must be able to undo legacy writes. Consumers must wait for that commit.
  if (purpose === 'readiness' && row?.pending_rollback) {
    throw new ChainReadinessError('Unconfirmed projection rows await rollback');
  }
  if (!row || (row.height === null && row.hash === null)) {
    return null;
  }

  const height =
    typeof row.height === 'string' && /^(?:-1|0|[1-9]\d*)$/.test(row.height)
      ? Number(row.height)
      : row.height;
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < -1) {
    throw new ChainReadinessError('Processor checkpoint height is not an integer');
  }
  if (
    typeof row.hash !== 'string' ||
    (row.hash !== EMPTY_HASH && !/^0x[0-9a-fA-F]{64}$/.test(row.hash))
  ) {
    throw new ChainReadinessError('Invalid processor checkpoint hash');
  }
  return { height, hash: row.hash };
}

function parseQuantity(value: unknown, method: string): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new ChainReadinessError(`Invalid ${method} result`);
  }
  return BigInt(value);
}

interface BlockHeader {
  number: bigint;
  hash: string;
}

async function getBlockHeader(
  rpcUrl: string,
  tag: string,
  timeoutMs: number,
): Promise<BlockHeader | null> {
  const result = await callRpc(rpcUrl, 'eth_getBlockByNumber', [tag, false], timeoutMs);
  if (result === null) {
    return null;
  }
  if (!result || typeof result !== 'object') {
    throw new ChainReadinessError('Invalid eth_getBlockByNumber result');
  }

  const block = result as { number?: unknown; hash?: unknown };
  if (typeof block.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(block.hash)) {
    throw new ChainReadinessError('Invalid eth_getBlockByNumber result');
  }
  return { number: parseQuantity(block.number, 'eth_getBlockByNumber'), hash: block.hash };
}

export async function getChainHead(rpcUrl: string, timeoutMs: number): Promise<bigint> {
  return parseQuantity(await callRpc(rpcUrl, 'eth_blockNumber', [], timeoutMs), 'eth_blockNumber');
}

/**
 * Reconciliation and treasury read the chain at the `finalized` tag. An endpoint
 * that cannot answer it would leave those consumers comparing against a weaker
 * state than the one this projection is reconciled to.
 */
export async function assertFinalitySupport(
  rpcUrl: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ finalizedBlock: bigint; head: bigint }> {
  let finalized: BlockHeader | null;
  try {
    finalized = await getBlockHeader(rpcUrl, 'finalized', timeoutMs);
  } catch (error) {
    if (error instanceof RpcUnavailableError) throw error;
    throw new ChainReadinessError(
      `RPC endpoint does not support the finalized block tag: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!finalized) {
    throw new ChainReadinessError('RPC endpoint returned no finalized block');
  }

  const head = await getChainHead(rpcUrl, timeoutMs);
  if (finalized.number > head) {
    throw new ChainReadinessError(
      `Finalized block ${finalized.number.toString()} is ahead of chain head ${head.toString()}`,
    );
  }
  return { finalizedBlock: finalized.number, head };
}

export interface CheckpointOnChainInput {
  rpcUrl: string;
  checkpoint: ProcessorCheckpoint | null;
  startBlock: number;
  confirmedHeight?: bigint;
  timeoutMs?: number;
}

/**
 * A stored checkpoint must name a block this chain actually has. A database
 * restored from another chain, another deployment, or a reorganised fork would
 * otherwise resume past blocks it never projected.
 */
export async function assertCheckpointOnChain(
  input: CheckpointOnChainInput,
): Promise<'none' | 'verified'> {
  const { checkpoint } = input;
  if (!checkpoint) return 'none';
  if (input.confirmedHeight !== undefined && BigInt(checkpoint.height) > input.confirmedHeight) {
    // A node can lag behind the one that confirmed the checkpoint. Try the next endpoint.
    throw new RpcUnavailableError('Stored checkpoint exceeds the confirmed height');
  }
  if (checkpoint.height < input.startBlock || checkpoint.hash === EMPTY_HASH) {
    return 'none';
  }

  const block = await getBlockHeader(
    input.rpcUrl,
    `0x${checkpoint.height.toString(16)}`,
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (!block) {
    // The chain is known to reach this height, so this node is behind the one that answered.
    if (input.confirmedHeight !== undefined) {
      throw new RpcUnavailableError(`RPC endpoint has no block ${checkpoint.height} yet`);
    }
    throw new ChainReadinessError(
      `Stored checkpoint ${checkpoint.height} is ahead of the chain; the database does not belong to this chain`,
    );
  }
  if (block.number !== BigInt(checkpoint.height)) {
    throw new ChainReadinessError('RPC returned a different checkpoint height');
  }
  if (block.hash.toLowerCase() !== checkpoint.hash.toLowerCase()) {
    throw new ChainDivergedError(
      `Stored checkpoint ${checkpoint.height} hash does not match the chain; the database does not belong to this chain or fork`,
    );
  }
  return 'verified';
}

export interface IndexerReadinessDependencies {
  /** True once every startup gate has passed and the processor has been started. */
  startupComplete: () => boolean;
  /** The endpoint selected at startup; the processor reads only from it. */
  rpcUrl: () => string | null;
  chainId: number;
  readCheckpoint: () => Promise<ProcessorCheckpoint | null>;
  countUnresolvedQuarantine: () => Promise<number>;
  finalityConfirmationBlocks: number;
  maxCheckpointLagBlocks: number;
  startBlock: number;
  rpcTimeoutMs?: number;
  timeoutMs?: number;
}

function requireRpcUrl(dependencies: IndexerReadinessDependencies): string {
  const url = dependencies.rpcUrl();
  if (!url) {
    throw new ChainReadinessError('No RPC endpoint selected');
  }
  return url;
}

/**
 * Lag is measured against the head minus the configured confirmations, which
 * is the newest block the processor is allowed to checkpoint. Anything further
 * behind than the allowance means consumers would read a stale projection.
 */
export function checkpointLagBlocks(
  head: bigint,
  checkpointHeight: number,
  finalityConfirmationBlocks: number,
): bigint {
  const newestCheckpointable = head - BigInt(finalityConfirmationBlocks);
  const lag = newestCheckpointable - BigInt(checkpointHeight);
  return lag > 0n ? lag : 0n;
}

export interface IndexerReadinessResult extends ReadinessResult {
  verifiedCheckpoint?: ProcessorCheckpoint;
}

export function createIndexerReadinessCheck(
  dependencies: IndexerReadinessDependencies,
): () => Promise<IndexerReadinessResult> {
  const rpcTimeoutMs = dependencies.rpcTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async () => {
    // Freshness, fork verification and the coverage response must use one database snapshot.
    let snapshot: Promise<ProcessorCheckpoint | null> | undefined;
    const readSnapshot = () => (snapshot ??= dependencies.readCheckpoint());
    const result = await evaluateReadiness(
      [
        {
          name: 'startup-preflight',
          check: async () => {
            if (!dependencies.startupComplete()) {
              throw new ChainReadinessError('Startup gates have not passed');
            }
          },
        },
        {
          name: 'chain-rpc',
          check: async () => {
            const url = requireRpcUrl(dependencies);
            const chainId = parseQuantity(
              await callRpc(url, 'eth_chainId', [], rpcTimeoutMs),
              'eth_chainId',
            );
            if (chainId !== BigInt(dependencies.chainId)) {
              throw new ChainReadinessError('RPC endpoint is on the wrong chain');
            }
          },
        },
        {
          name: 'quarantine',
          check: async () => {
            if ((await dependencies.countUnresolvedQuarantine()) > 0) {
              throw new ChainReadinessError('Unresolved quarantined escrow logs');
            }
          },
        },
        {
          name: 'checkpoint-freshness',
          check: async () => {
            const url = requireRpcUrl(dependencies);
            const [checkpoint, head] = await Promise.all([
              readSnapshot(),
              getChainHead(url, rpcTimeoutMs),
            ]);
            if (!checkpoint) {
              throw new ChainReadinessError('No processor checkpoint yet');
            }
            if (
              BigInt(checkpoint.height) >
              head - BigInt(dependencies.finalityConfirmationBlocks)
            ) {
              throw new ChainReadinessError('Processor checkpoint exceeds the confirmed height');
            }
            const lag = checkpointLagBlocks(
              head,
              checkpoint.height,
              dependencies.finalityConfirmationBlocks,
            );
            if (lag > BigInt(dependencies.maxCheckpointLagBlocks)) {
              throw new ChainReadinessError('Processor checkpoint is stale');
            }
          },
        },
        {
          // The startup gate only proves the checkpoint at boot. An RPC moved to
          // another fork, or a database restored from one at the same height,
          // must turn readiness red too, even when the lag is zero.
          name: 'checkpoint-on-chain',
          check: async () => {
            const state = await assertCheckpointOnChain({
              rpcUrl: requireRpcUrl(dependencies),
              checkpoint: await readSnapshot(),
              startBlock: dependencies.startBlock,
              timeoutMs: rpcTimeoutMs,
            });
            if (state !== 'verified') {
              throw new ChainReadinessError('Waiting for a verified processor checkpoint');
            }
          },
        },
      ],
      { defaultTimeoutMs: dependencies.timeoutMs },
    );
    if (!result.ready) return result;
    return { ...result, verifiedCheckpoint: (await readSnapshot()) ?? undefined };
  };
}
