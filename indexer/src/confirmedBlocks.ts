import { setTimeout as delay } from 'node:timers/promises';
import type { TypeormDatabase } from '@subsquid/typeorm-store';
import type { IndexerConfig } from './config';
import type { IndexerAlerts } from './alerts';
import {
  ChainDivergedError,
  ChainReadinessError,
  type CheckpointQueryExecutor,
  DEFAULT_TIMEOUT_MS,
  assertCheckpointOnChain,
  getChainHead,
  type ProcessorCheckpoint,
} from './chainReadiness';
import type { IndexerContext } from './handlerContext';
import type { processor as EscrowProcessor } from './processor';
import { RpcUnavailableError } from './rpc-preflight';
import { logBootstrapEvent } from './startup';

const GAP_CHECK_CONCURRENCY = 10;

interface BlockReference {
  height: number;
  hash: string;
  parentHash: string;
}

/**
 * Link adjacent blocks locally. A sparse archive cannot prove its own finality:
 * verify each segment tip against the selected RPC before the first write.
 */
export async function assertBatchExtendsCheckpoint(input: {
  blocks: readonly BlockReference[];
  readCheckpoint: () => Promise<ProcessorCheckpoint | null>;
  rpcUrl: string;
  startBlock: number;
  finalityConfirmationBlocks: number;
  timeoutMs?: number;
}): Promise<void> {
  const last = input.blocks[input.blocks.length - 1];
  if (!last) return;
  const [stored, head] = await Promise.all([
    input.readCheckpoint(),
    getChainHead(input.rpcUrl, input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  ]);
  const confirmedHeight = head - BigInt(input.finalityConfirmationBlocks);
  const verify = (checkpoint: ProcessorCheckpoint) =>
    assertCheckpointOnChain({ ...input, checkpoint, confirmedHeight });
  const tips: BlockReference[] = [];
  let previous = stored;
  for (const [index, block] of input.blocks.entries()) {
    if (
      !Number.isSafeInteger(block.height) ||
      block.height < input.startBlock ||
      (previous && block.height <= previous.height)
    ) {
      throw new ChainReadinessError('Invalid or non-increasing batch height');
    }
    if (!/^0x[0-9a-f]{64}$/i.test(block.hash)) throw new ChainReadinessError('Invalid batch hash');
    if (previous && previous.hash !== '0x') {
      const adjacent = block.height === previous.height + 1;
      const linked = adjacent && block.parentHash.toLowerCase() === previous.hash.toLowerCase();
      if (!linked) {
        // Only a disagreement about persisted state requires a database rebuild.
        if (previous === stored) await verify(previous);
        if (adjacent) throw new ChainReadinessError('Inconsistent batch parent hash');
      }
    }
    if (input.blocks[index + 1]?.height !== block.height + 1) tips.push(block);
    previous = block;
  }
  if (BigInt(last.height) > confirmedHeight) {
    throw new RpcUnavailableError('Batch exceeds the RPC confirmation boundary');
  }
  for (let offset = 0; offset < tips.length; offset += GAP_CHECK_CONCURRENCY) {
    await Promise.all(
      tips.slice(offset, offset + GAP_CHECK_CONCURRENCY).map(async (tip) => {
        try {
          await verify(tip);
        } catch (error) {
          if (!(error instanceof ChainDivergedError)) throw error;
          // The incoming data may be stale while the retained projection is sound.
          throw new ChainReadinessError(
            `Incoming batch hash differs from RPC at block ${tip.height}`,
          );
        }
      }),
    );
  }
}

/**
 * The processor stores confirmed blocks only. The installed runner exits when it
 * starts with no confirmed block to process, so a caught-up restart waits here.
 */
export async function waitForUnprocessedConfirmedBlock(input: {
  rpcUrl: string;
  readCheckpoint: () => Promise<ProcessorCheckpoint | null>;
  finalityConfirmationBlocks: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
}): Promise<void> {
  const checkpoint = await input.readCheckpoint();
  if (!checkpoint) return;
  const required = BigInt(checkpoint.height) + BigInt(input.finalityConfirmationBlocks);
  for (;;) {
    try {
      if ((await getChainHead(input.rpcUrl, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)) > required) {
        return;
      }
    } catch (error) {
      // Readiness reports the outage. The process has nothing to do until the RPC returns.
      if (!(error instanceof RpcUnavailableError)) throw error;
    }
    await delay(input.pollIntervalMs ?? 1000);
  }
}

export async function runConfirmedBlocks(input: {
  processor: typeof EscrowProcessor;
  database: TypeormDatabase;
  config: IndexerConfig;
  rpcUrl: string;
  readCheckpoint: () => Promise<ProcessorCheckpoint | null>;
  handler: (ctx: IndexerContext) => Promise<void>;
  alerts: Pick<IndexerAlerts, 'chainDiverged'>;
  evidence: CheckpointQueryExecutor;
}): Promise<void> {
  const { config, rpcUrl, readCheckpoint } = input;
  const timeoutMs = config.rpcRequestTimeoutMs ?? undefined;
  if (!config.rpcIngestDisabled) {
    await waitForUnprocessedConfirmedBlock({
      rpcUrl,
      readCheckpoint,
      finalityConfirmationBlocks: config.finalityConfirmationBlocks,
      pollIntervalMs: config.rpcHeadPollIntervalMs ?? undefined,
      timeoutMs,
    });
  }
  // `run` starts the processor. It returns before the first batch.
  input.processor.run(input.database, async (ctx) => {
    await assertBatchExtendsCheckpoint({
      blocks: ctx.blocks.map((block) => block.header),
      readCheckpoint,
      rpcUrl,
      startBlock: config.startBlock,
      finalityConfirmationBlocks: config.finalityConfirmationBlocks,
      timeoutMs,
    }).catch((error: unknown) => reportDivergence(input.alerts, error, input.evidence));
    await input.handler(ctx);
  });
}

/** Commits the alert before the process exits. It never replaces the original error. */
export async function reportDivergence(
  alerts: Pick<IndexerAlerts, 'chainDiverged'>,
  error: unknown,
  evidence: CheckpointQueryExecutor,
): Promise<never> {
  if (error instanceof ChainDivergedError) {
    // Use an independent connection. Neither a processor rollback nor outbox delivery clears this hold.
    await evidence
      .query('INSERT INTO public.indexer_rebuild_hold(reason) VALUES ($1) ON CONFLICT DO NOTHING', [
        error.message,
      ])
      .catch((failure: unknown) =>
        logBootstrapEvent(
          'error',
          'chain.hold_failed',
          'Could not persist the rebuild requirement',
          {
            error: failure instanceof Error ? failure.message : String(failure),
          },
        ),
      );
    await alerts.chainDiverged(error.message).catch((failure: unknown) =>
      logBootstrapEvent('error', 'chain.alert_failed', 'Chain divergence alert was not stored', {
        error: failure instanceof Error ? failure.message : String(failure),
      }),
    );
  }
  throw error;
}
