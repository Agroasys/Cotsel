import { setTimeout as delay } from 'node:timers/promises';
import type { TypeormDatabase } from '@subsquid/typeorm-store';
import type { IndexerConfig } from './config';
import type { IndexerAlerts } from './alerts';
import {
  ChainDivergedError,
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
 * The processor follows confirmed blocks without comparing parent hashes, so a
 * reorganization deeper than the confirmation depth would otherwise keep events
 * that left the chain. Check each batch against the stored checkpoint before any
 * write. Where blocks are not adjacent, ask the chain for the earlier one again.
 */
export async function assertBatchExtendsCheckpoint(input: {
  blocks: readonly BlockReference[];
  readCheckpoint: () => Promise<ProcessorCheckpoint | null>;
  rpcUrl: string;
  startBlock: number;
  timeoutMs?: number;
}): Promise<void> {
  const last = input.blocks[input.blocks.length - 1];
  if (!last) return;
  const gaps: (ProcessorCheckpoint | null)[] = [];
  let previous = await input.readCheckpoint();
  for (const block of input.blocks) {
    if (previous && block.height === previous.height + 1 && previous.hash !== '0x') {
      if (block.parentHash.toLowerCase() !== previous.hash.toLowerCase()) {
        throw new ChainDivergedError(
          `Confirmed block ${previous.height} left the chain; hold the checkpoint and rebuild the projection`,
        );
      }
    } else {
      gaps.push(previous);
    }
    previous = block;
  }
  // An archive batch can hold many gaps, and the batch transaction is open.
  for (let offset = 0; offset < gaps.length; offset += GAP_CHECK_CONCURRENCY) {
    await Promise.all(
      gaps
        .slice(offset, offset + GAP_CHECK_CONCURRENCY)
        .map((checkpoint) =>
          assertCheckpointOnChain({ ...input, checkpoint, confirmedHeight: BigInt(last.height) }),
        ),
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
      timeoutMs,
    }).catch((error: unknown) => reportDivergence(input.alerts, error));
    await input.handler(ctx);
  });
}

/** Commits the alert before the process exits. It never replaces the original error. */
export async function reportDivergence(
  alerts: Pick<IndexerAlerts, 'chainDiverged'>,
  error: unknown,
): Promise<never> {
  if (error instanceof ChainDivergedError) {
    await alerts.chainDiverged(error.message).catch((failure: unknown) =>
      logBootstrapEvent('error', 'chain.alert_failed', 'Chain divergence alert was not stored', {
        error: failure instanceof Error ? failure.message : String(failure),
      }),
    );
  }
  throw error;
}
