import './secureLogger';
import { checkReplay } from './replay';
import { isDeepStrictEqual } from 'node:util';
import { TypeormDatabase } from '@subsquid/typeorm-store';
import { processor, applyReachableRpcEndpoint, ESCROW_ADDRESS } from './processor';
import { contractInterface } from './abi';
import {
  Trade,
  TradeEvent,
  DisputeProposal,
  DisputeEvent,
  OracleUpdateProposal,
  OracleEvent,
  AdminChangeProposal,
  AdminEvent,
  SystemEvent,
  OverviewSnapshot,
  TradeStatus,
  DisputeStatus,
} from './model';
import {
  OVERVIEW_SNAPSHOT_ID,
  buildCountersFromExistingState,
  applyTradeCreated,
  applyTradeCancelled,
  applyTradeTransition,
  isCancellationEvent,
  type PreviousTradeStatus,
} from './overviewAggregate';
import { buildEvmEventId, compareOrderedEvmEvents } from './eventIdentity';
import { markGovernanceProposalExecuted } from './governanceProjection';
import { isNonRetryablePersistenceError, persistIndexerBatch } from './persistence';
import {
  CLAIM_TYPE_VALUES,
  assertSameTradeLock,
  safeTransactionHash,
  splitPlatformFeeComponents,
  getOrLoadTrade,
  type DecodedEscrowLog,
  type IndexerBlock,
  type IndexerContext,
} from './handlerContext';
import {
  handleClaimableAccrued,
  handleClaimsPaused,
  handleClaimsUnpaused,
  handleTreasuryClaimed,
  handleTreasuryPayoutAddressUpdateApproved,
  handleTreasuryPayoutAddressUpdateProposalExpiredCancelled,
  handleTreasuryPayoutAddressUpdateProposed,
  handleTreasuryPayoutAddressUpdated,
} from './handlers/claims';
import { handleReferenceEvent } from './handlers/references';
import { loadConfig } from './config';
import { createIndexerAlerts } from './alerts';
import { createQuarantinePool, QuarantineStore } from './quarantine';
import {
  describeError,
  haltOnPoisonLog,
  reportPoisonLog,
  PoisonLogHaltError,
  type PoisonLogDeps,
  type PoisonLogInput,
} from './poisonLog';
import { ESCROW_ABI_FINGERPRINT, ORDER_ESCROW_V2_ABI_FINGERPRINT } from './preflight';
import { orderEscrowV2Observation } from './orderEscrowV2Projection';
import { assertIndexerDeploymentIdentity } from './deploymentIdentity';
import type { OrderEscrowV2Event } from './model';
import { readProcessorCheckpoint } from './chainReadiness';
import { reportDivergence, runConfirmedBlocks } from './confirmedBlocks';
import { createIndexerProbeOptions, startProbeServer } from './probeServer';
import { logBootstrapEvent, runStartupGates } from './startup';

const config = loadConfig();

const quarantinePool = createQuarantinePool({
  host: config.dbHost,
  port: config.dbPort,
  database: config.dbName,
  user: config.dbUser,
  password: config.dbPassword,
  sslMode: config.dbSslMode,
});
const quarantine = new QuarantineStore(quarantinePool);
const readCheckpoint = () => readProcessorCheckpoint(quarantinePool);
const { alerts, dispatcher: notificationDispatcher } = createIndexerAlerts(config, quarantinePool);

function poisonLogDeps(ctx: IndexerContext): PoisonLogDeps {
  return {
    quarantine,
    alerts,
    logger: {
      error: (message, meta) => ctx.log.error(meta ?? {}, message),
    },
  };
}

const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function processBatch(
  ctx: IndexerContext,
  poisonDeps: PoisonLogDeps = poisonLogDeps(ctx),
): Promise<void> {
  const trades: Map<string, Trade> = new Map();
  const tradeEvents: TradeEvent[] = [];
  const disputeProposals: Map<string, DisputeProposal> = new Map();
  const disputeEvents: DisputeEvent[] = [];
  const oracleUpdateProposals: Map<string, OracleUpdateProposal> = new Map();
  const oracleEvents: OracleEvent[] = [];
  const adminChangeProposals: Map<string, AdminChangeProposal> = new Map();
  const adminEvents: AdminEvent[] = [];
  const systemEvents: SystemEvent[] = [];
  const persistenceLogs = new Map<string, Omit<PoisonLogInput, 'reason' | 'error'>>();
  let overviewSnapshot = await getOrLoadOverviewSnapshot(ctx);

  for (const block of ctx.blocks) {
    const indexedAt = new Date(block.header.timestamp || 0);
    overviewSnapshot.lastProcessedBlock = BigInt(block.header.height);
    overviewSnapshot.lastIndexedAt = indexedAt;

    for (const log of block.logs) {
      if (log.address.toLowerCase() !== ESCROW_ADDRESS) {
        continue;
      }

      const poisonContext = {
        abiFingerprint: ESCROW_ABI_FINGERPRINT,
        blockNumber: block.header.height,
        blockHash: block.header.hash,
        txHash: safeTransactionHash(log),
        log: {
          address: log.address,
          topics: log.topics,
          data: log.data,
          logIndex: log.logIndex,
          transactionIndex: log.transactionIndex,
        },
      };

      let decoded: DecodedEscrowLog | null;
      try {
        decoded = contractInterface.parseLog({ topics: log.topics, data: log.data });
      } catch (error) {
        return haltOnPoisonLog(poisonDeps, {
          ...poisonContext,
          reason: 'UNDECODABLE',
          error,
        });
      }

      if (!decoded) {
        return haltOnPoisonLog(poisonDeps, {
          ...poisonContext,
          reason: 'UNDECODABLE',
          error: new Error('Escrow ABI produced no decoding for a matching event topic'),
        });
      }

      try {
        const transaction = log.getTransaction();
        const txHash = transaction.hash.toLowerCase();
        const logIndex = log.logIndex;
        const transactionIndex = log.transactionIndex;
        const eventId = buildEvmEventId(txHash, logIndex);
        const input = { ...poisonContext, eventName: decoded.name };
        const previous = persistenceLogs.get(eventId);
        if (previous) {
          if (isDeepStrictEqual(previous, input)) continue;
          throw new Error('Conflicting escrow logs have the same event identity');
        }
        persistenceLogs.set(eventId, input);
        const timestamp = new Date(block.header.timestamp || 0);

        switch (decoded.name) {
          // Trade events
          case 'TradeLocked':
            overviewSnapshot = await handleTradeLocked(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'FundsReleasedStage1':
            overviewSnapshot = await handleFundsReleasedStage1(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'PlatformFeesPaidStage1':
            overviewSnapshot = await handlePlatformFeesPaidStage1(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'InspectionAvailable':
            overviewSnapshot = await handleInspectionAvailable(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'InspectionAcceptedForFinalRelease':
            overviewSnapshot = await handleInspectionAcceptedForFinalRelease(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'FinalTrancheReleased':
            overviewSnapshot = await handleFinalTrancheReleased(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'DisputeOpenedByBuyer':
            overviewSnapshot = await handleDisputeOpenedByBuyer(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TradeCancelledAfterLockTimeout':
            overviewSnapshot = await handleTradeCancelledAfterLockTimeout(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TradePaused':
            overviewSnapshot = await handleTradePaused(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TradeUnpaused':
            overviewSnapshot = await handleTradeUnpaused(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'InTransitTimeoutRefunded':
            overviewSnapshot = await handleInTransitTimeoutRefunded(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'RelayedActionExecuted':
            overviewSnapshot = await handleRelayedActionExecuted(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'GaslessTradeFunded':
            overviewSnapshot = await handleGaslessTradeFunded(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'SupplierPayoutTransferred':
            overviewSnapshot = await handleSupplierPayoutTransferred(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'BuyerRefundTransferred':
            overviewSnapshot = await handleBuyerRefundTransferred(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;

          // Dispute events
          case 'DisputeSolutionProposed':
            await handleDisputeSolutionProposed(
              decoded,
              trades,
              disputeProposals,
              disputeEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'DisputeApproved':
            await handleDisputeApproved(
              decoded,
              disputeProposals,
              disputeEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'DisputeFinalized':
            await handleDisputeFinalized(
              decoded,
              disputeProposals,
              disputeEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'DisputeProposalExpiredCancelled':
            await handleDisputeProposalExpiredCancelled(
              decoded,
              disputeProposals,
              disputeEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'DisputePayout':
            overviewSnapshot = await handleDisputePayout(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;

          // Oracle events
          case 'OracleUpdateProposed':
            await handleOracleUpdateProposed(
              decoded,
              oracleUpdateProposals,
              oracleEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'OracleUpdateApproved':
            await handleOracleUpdateApproved(
              decoded,
              oracleUpdateProposals,
              oracleEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'OracleUpdated':
            await handleOracleUpdated(
              decoded,
              oracleEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'OracleUpdateProposalExpiredCancelled':
            await handleOracleUpdateProposalExpiredCancelled(
              decoded,
              oracleUpdateProposals,
              oracleEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'OracleDisabledEmergency':
            await handleOracleDisabledEmergency(
              decoded,
              oracleEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;

          // Admin events
          case 'AdminChangeProposed':
            await handleAdminChangeProposed(
              decoded,
              adminChangeProposals,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AdminChangeApproved':
            await handleAdminChangeApproved(
              decoded,
              adminChangeProposals,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AdminChangeExecuted':
            await handleAdminChangeExecuted(
              decoded,
              adminChangeProposals,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AdminAdded':
            await handleAdminAdded(
              decoded,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AdminRemoved':
            await handleAdminRemoved(
              decoded,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AdminReplaced':
            await handleAdminReplaced(
              decoded,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AdminChangeProposalCancelled':
            await handleAdminChangeProposalCancelled(
              decoded,
              adminChangeProposals,
              adminEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;

          // System events
          case 'Paused':
            await handlePaused(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'UnpauseProposed':
            await handleUnpauseProposed(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'UnpauseApproved':
            await handleUnpauseApproved(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'UnpauseProposalCancelled':
            await handleUnpauseProposalCancelled(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'Unpaused':
            await handleUnpaused(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'ClaimsPaused':
            await handleClaimsPaused(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'ClaimsUnpaused':
            await handleClaimsUnpaused(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TreasuryClaimed':
            await handleTreasuryClaimed(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TreasuryPayoutAddressUpdateProposed':
            await handleTreasuryPayoutAddressUpdateProposed(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TreasuryPayoutAddressUpdateApproved':
            await handleTreasuryPayoutAddressUpdateApproved(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TreasuryPayoutAddressUpdated':
            await handleTreasuryPayoutAddressUpdated(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'TreasuryPayoutAddressUpdateProposalExpiredCancelled':
            await handleTreasuryPayoutAddressUpdateProposalExpiredCancelled(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'AuthorizationConsumed':
            await handleAuthorizationConsumed(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'RelayerUpdated':
            await handleRelayerUpdated(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'RequiredApprovalsUpdated':
            await handleRequiredApprovalsUpdated(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'GovernanceEpochAdvanced':
            await handleGovernanceEpochAdvanced(
              decoded,
              systemEvents,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;
          case 'ClaimableAccrued':
            overviewSnapshot = await handleClaimableAccrued(
              decoded,
              trades,
              tradeEvents,
              overviewSnapshot,
              eventId,
              block,
              timestamp,
              txHash,
              logIndex,
              transactionIndex,
              ctx,
            );
            break;

          case 'UnpauseProposalBound':
          case 'TreasurySweepExecuted': {
            const reference = { id: eventId, block, txHash, source: log };
            handleReferenceEvent(decoded, systemEvents, reference, ctx);
            break;
          }

          default:
            return haltOnPoisonLog(poisonDeps, {
              ...poisonContext,
              reason: 'UNKNOWN_EVENT',
              eventName: decoded.name,
              error: new Error(`Decoded escrow event ${decoded.name} has no projection handler`),
            });
        }
      } catch (error) {
        if (error instanceof PoisonLogHaltError) {
          throw error;
        }

        return haltOnPoisonLog(poisonDeps, {
          ...poisonContext,
          reason: 'HANDLER_FAILURE',
          eventName: decoded.name,
          error,
        });
      }
    }
  }

  const { conflict, additions } = await checkReplay(
    ctx.store,
    [...tradeEvents, ...disputeEvents, ...oracleEvents, ...adminEvents, ...systemEvents],
    persistenceLogs,
  );
  if (conflict) {
    const input = persistenceLogs.get(conflict);
    if (!input) throw new Error('Missing source log for conflicting persisted event');
    return haltOnPoisonLog(poisonDeps, {
      ...input,
      reason: 'HANDLER_FAILURE',
      error: new Error('Replay conflicts with persisted event'),
    });
  }

  try {
    if (additions.length) await ctx.store.insert(additions);
    await persistIndexerBatch(ctx.store, {
      trades: trades.values(),
      tradeEvents,
      disputeProposals: disputeProposals.values(),
      disputeEvents,
      oracleUpdateProposals: oracleUpdateProposals.values(),
      oracleEvents,
      adminChangeProposals: adminChangeProposals.values(),
      adminEvents,
      systemEvents,
      overviewSnapshot,
    });
  } catch (error) {
    if (!isNonRetryablePersistenceError(error)) throw error;
    // No individual log can be blamed when the atomic projection write fails.
    // Retain every matched log through independent connections before rollback.
    const persistenceError = new Error(`Batch persistence failed: ${describeError(error)}`);
    for (const input of persistenceLogs.values()) {
      await reportPoisonLog(poisonDeps, {
        ...input,
        reason: 'HANDLER_FAILURE',
        error: persistenceError,
      });
    }
    // An empty batch has no raw log to quarantine. Never invent event evidence.
    // Preserve the database error, including its retry classification, for Subsquid.
    throw error;
  }

  ctx.log.info(
    `Processed ${trades.size} trades, ${tradeEvents.length} trade events, ${disputeProposals.size} dispute proposals, ${disputeEvents.length} dispute events, ${oracleUpdateProposals.size} oracle proposals, ${oracleEvents.length} oracle events, ${adminChangeProposals.size} admin proposals, ${adminEvents.length} admin events, ${systemEvents.length} system events`,
  );
}

export async function processOrderEscrowV2Batch(
  ctx: IndexerContext,
  poisonDeps: PoisonLogDeps = poisonLogDeps(ctx),
): Promise<void> {
  const events: OrderEscrowV2Event[] = [];
  const logs: Omit<PoisonLogInput, 'reason' | 'error'>[] = [];
  for (const block of ctx.blocks) {
    for (const log of block.logs) {
      if (log.address.toLowerCase() !== ESCROW_ADDRESS) continue;
      const raw = {
        abiFingerprint: ORDER_ESCROW_V2_ABI_FINGERPRINT,
        blockNumber: block.header.height,
        blockHash: block.header.hash,
        txHash: safeTransactionHash(log),
        log,
      };
      try {
        const event = orderEscrowV2Observation(
          config.chainId,
          ESCROW_ADDRESS,
          block.header,
          log,
          raw.txHash,
        );
        events.push(event);
        logs.push({ ...raw, eventName: event.eventName });
      } catch (error) {
        return haltOnPoisonLog(poisonDeps, { ...raw, reason: 'UNDECODABLE', error });
      }
    }
  }

  try {
    if (events.length) await ctx.store.upsert(events);
  } catch (error) {
    if (isNonRetryablePersistenceError(error)) {
      const failure = new Error(
        `Order escrow V2 batch persistence failed: ${describeError(error)}`,
      );
      for (const log of logs)
        await reportPoisonLog(poisonDeps, { ...log, reason: 'HANDLER_FAILURE', error: failure });
    }
    throw error;
  }
}

let selectedRpcUrl: string | null = null;
let startupComplete = false;

export async function bootstrap(
  database = new TypeormDatabase({ initializeStateSchema: false, supportHotBlocks: false }),
): Promise<void> {
  await startProbeServer(
    createIndexerProbeOptions(config, {
      startupComplete: () => startupComplete,
      rpcUrl: () => selectedRpcUrl,
      readCheckpoint: () => readProcessorCheckpoint(quarantinePool, 'readiness'),
      countUnresolvedQuarantine: () => quarantine.countUnresolved(),
    }),
  );

  selectedRpcUrl = (
    await applyReachableRpcEndpoint(async (rpcUrl) => {
      await runStartupGates({ config, rpcUrl, quarantine, alerts, readCheckpoint });
    }).catch((error: unknown) => reportDivergence(alerts, error, quarantinePool))
  ).url;
  await assertIndexerDeploymentIdentity(quarantinePool, config);
  startupComplete = true;

  await runConfirmedBlocks({
    processor,
    database,
    config,
    rpcUrl: selectedRpcUrl,
    readCheckpoint,
    alerts,
    evidence: quarantinePool,
    handler: config.protocolVersion === 'order_v2' ? processOrderEscrowV2Batch : processBatch,
  });
}

if (require.main === module) {
  notificationDispatcher.start();
  void bootstrap().catch(async (error: unknown) => {
    logBootstrapEvent('error', 'indexer.bootstrap_failed', 'Indexer bootstrap failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    await notificationDispatcher.stop();
    await quarantinePool.end().catch(() => undefined);
    process.exit(1);
  });
}

async function getOrLoadOverviewSnapshot(ctx: IndexerContext): Promise<OverviewSnapshot> {
  const snapshot = await ctx.store.get(OverviewSnapshot, OVERVIEW_SNAPSHOT_ID);
  if (snapshot) {
    return snapshot;
  }

  const existingTrades = await ctx.store.find(Trade);
  const terminalEvents = await ctx.store.find(TradeEvent, { relations: { trade: true } });
  const counters = buildCountersFromExistingState(
    existingTrades.map((trade: Trade) => ({ id: trade.id, status: trade.status })),
    latestTerminalEventsByTradeId(terminalEvents),
  );
  return new OverviewSnapshot({
    id: OVERVIEW_SNAPSHOT_ID,
    ...counters,
    lastProcessedBlock: 0n,
    lastIndexedAt: new Date(0),
    lastTradeEventAt: null,
  });
}

// ########################### trade events ##########################

async function handleTradeLocked(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [
    tradeId,
    buyer,
    supplier,
    totalAmount,
    logisticsAmount,
    platformFeesAmount,
    supplierFirstTranche,
    supplierSecondTranche,
    ricardianHash,
  ] = log.args;

  const { platformFeeNetAmount, settlementSupportFeeAmount } =
    splitPlatformFeeComponents(platformFeesAmount);

  const trade = new Trade({
    id: tradeId.toString(),
    tradeId: tradeId.toString(),
    buyer: buyer.toLowerCase(),
    supplier: supplier.toLowerCase(),
    status: TradeStatus.LOCKED,
    totalAmountLocked: totalAmount,
    logisticsAmount,
    platformFeesAmount,
    platformFeeNetAmount,
    settlementSupportFeeAmount,
    supplierFirstTranche,
    supplierSecondTranche,
    ricardianHash,
    createdAt: timestamp,
    paused: false,
  });

  // A rewind retains the trade and its current lifecycle state. Only a new parent
  // contributes to the overview. Conflicting terms must hold the checkpoint.
  const previous = trades.get(trade.id) ?? (await ctx.store.get(Trade, trade.id));
  if (previous) {
    assertSameTradeLock(previous, trade);
  } else {
    const counters = applyTradeCreated(TradeStatus.LOCKED, snapshotCounters(overviewSnapshot));
    applySnapshotCounters(overviewSnapshot, counters);
  }
  overviewSnapshot.lastTradeEventAt = timestamp;
  trades.set(trade.id, previous ?? trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade: previous ?? trade,
      eventName: 'TradeLocked',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      totalAmount,
      logisticsAmount,
      platformFeesAmount,
      platformFeeNetAmount,
      settlementSupportFeeAmount,
      supplierFirstTranche,
      supplierSecondTranche,
    }),
  );

  ctx.log.info(`Trade ${tradeId} locked by ${buyer}`);
  return overviewSnapshot;
}

async function handleFundsReleasedStage1(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, , supplierFirstTranche, treasury, logisticsAmount] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const counters = applyTradeTransition(
    await previousTradeStatus(ctx, trade),
    TradeStatus.IN_TRANSIT,
    snapshotCounters(overviewSnapshot),
  );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.IN_TRANSIT;
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'FundsReleasedStage1',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      releasedFirstTranche: supplierFirstTranche,
      releasedLogisticsAmount: logisticsAmount,
      treasuryAddress: treasury.toLowerCase(),
    }),
  );

  ctx.log.info(`Trade ${tradeId} -> IN_TRANSIT`);
  return overviewSnapshot;
}

async function handlePlatformFeesPaidStage1(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, treasury, platformFeesAmount, eventPlatformFeeNet, eventSettlementSupportFee] =
    log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  overviewSnapshot.lastTradeEventAt = timestamp;
  const fallbackSplit = splitPlatformFeeComponents(platformFeesAmount);
  const platformFeeNetAmount = eventPlatformFeeNet ?? fallbackSplit.platformFeeNetAmount;
  const settlementSupportFeeAmount =
    eventSettlementSupportFee ?? fallbackSplit.settlementSupportFeeAmount;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'PlatformFeesPaidStage1',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      paidPlatformFees: platformFeesAmount,
      paidPlatformFeeNet: platformFeeNetAmount,
      paidSettlementSupportFee: settlementSupportFeeAmount,
      treasuryAddress: treasury.toLowerCase(),
    }),
  );

  ctx.log.info(`Trade ${tradeId} platform fees paid: ${platformFeesAmount}`);
  return overviewSnapshot;
}

async function handleInspectionAvailable(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, inspectionAvailableAt, inspectionWindowSeconds, noticeDeadline] = log.args;
  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const counters = applyTradeTransition(
    await previousTradeStatus(ctx, trade),
    TradeStatus.ARRIVAL_CONFIRMED,
    snapshotCounters(overviewSnapshot),
  );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.ARRIVAL_CONFIRMED;
  trade.arrivalTimestamp = new Date(Number(inspectionAvailableAt) * 1000);
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'InspectionAvailable',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      inspectionAvailableAt,
      inspectionWindowSeconds,
      inspectionNoticeDeadline: noticeDeadline,
    }),
  );

  ctx.log.info(
    `Trade ${tradeId} available for inspection at ${inspectionAvailableAt}; notice deadline ${noticeDeadline}`,
  );
  return overviewSnapshot;
}

async function handleInspectionAcceptedForFinalRelease(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, acceptedAt] = log.args;
  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  overviewSnapshot.lastTradeEventAt = timestamp;
  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'InspectionAcceptedForFinalRelease',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      inspectionAcceptedAt: acceptedAt,
    }),
  );

  ctx.log.info(`Trade ${tradeId} inspection accepted at ${acceptedAt}`);
  return overviewSnapshot;
}

async function handleFinalTrancheReleased(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, supplier, supplierSecondTranche] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const counters = applyTradeTransition(
    await previousTradeStatus(ctx, trade),
    TradeStatus.CLOSED,
    snapshotCounters(overviewSnapshot),
  );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.CLOSED;
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'FinalTrancheReleased',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      finalTranche: supplierSecondTranche,
      finalRecipient: supplier.toLowerCase(),
    }),
  );

  ctx.log.info(`Trade ${tradeId} finalized - final tranche released to ${supplier}`);
  return overviewSnapshot;
}

async function handleDisputeOpenedByBuyer(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const counters = applyTradeTransition(
    await previousTradeStatus(ctx, trade),
    TradeStatus.FROZEN,
    snapshotCounters(overviewSnapshot),
  );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.FROZEN;
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'DisputeOpenedByBuyer',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
    }),
  );

  ctx.log.info(`Trade ${tradeId} frozen - dispute opened by buyer`);
  return overviewSnapshot;
}

async function handleTradePaused(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, triggeredBy] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  // Per-trade pause is orthogonal to the LOCKED→…→CLOSED lifecycle, so the
  // trade status and overview counters are intentionally left unchanged.
  trade.paused = true;
  trades.set(tradeId.toString(), trade);
  overviewSnapshot.lastTradeEventAt = timestamp;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'TradePaused',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      pauseTriggeredBy: triggeredBy.toLowerCase(),
    }),
  );

  ctx.log.info(`Trade ${tradeId} paused by ${triggeredBy}`);
  return overviewSnapshot;
}

async function handleTradeUnpaused(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, triggeredBy] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  trade.paused = false;
  trades.set(tradeId.toString(), trade);
  overviewSnapshot.lastTradeEventAt = timestamp;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'TradeUnpaused',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      pauseTriggeredBy: triggeredBy.toLowerCase(),
    }),
  );

  ctx.log.info(`Trade ${tradeId} unpaused by ${triggeredBy}`);
  return overviewSnapshot;
}

async function handleTradeCancelledAfterLockTimeout(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, buyer, refundedAmount] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const counters = applyTradeCancelled(
    await previousTradeStatus(ctx, trade),
    snapshotCounters(overviewSnapshot),
  );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.CLOSED;
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'TradeCancelledAfterLockTimeout',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      refundedAmount,
      refundedTo: buyer.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Trade ${tradeId} cancelled after lock timeout - refunded ${refundedAmount} to ${buyer}`,
  );
  return overviewSnapshot;
}

async function handleInTransitTimeoutRefunded(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, buyer, refundedAmount] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const counters = applyTradeCancelled(
    await previousTradeStatus(ctx, trade),
    snapshotCounters(overviewSnapshot),
  );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.CLOSED;
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'InTransitTimeoutRefunded',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      refundedBuyerPrincipal: refundedAmount,
      refundedTo: buyer.toLowerCase(),
    }),
  );

  ctx.log.info(`Trade ${tradeId} in-transit timeout - refunded ${refundedAmount} to ${buyer}`);
  return overviewSnapshot;
}

async function handleRelayedActionExecuted(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [relayer, user, action, tradeId] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  overviewSnapshot.lastTradeEventAt = timestamp;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'RelayedActionExecuted',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      relayedAction: action,
      relayedUser: user.toLowerCase(),
      relayedRelayer: relayer.toLowerCase(),
    }),
  );

  ctx.log.info(`Relayed action ${action} executed for trade ${tradeId} by ${relayer}`);
  return overviewSnapshot;
}

async function handleGaslessTradeFunded(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, buyer, usdcAuthorizationNonce, amount] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  overviewSnapshot.lastTradeEventAt = timestamp;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'GaslessTradeFunded',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      gaslessBuyer: buyer.toLowerCase(),
      usdcAuthorizationNonce,
      totalAmount: amount,
    }),
  );

  ctx.log.info(`Gasless trade ${tradeId} funded for ${amount} from ${buyer}`);
  return overviewSnapshot;
}

async function handleSupplierPayoutTransferred(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, supplier, amount, claimType, triggeredBy] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const claimTypeEnum = CLAIM_TYPE_VALUES[Number(claimType)] ?? null;
  overviewSnapshot.lastTradeEventAt = timestamp;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'SupplierPayoutTransferred',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      supplierPayoutRecipient: supplier.toLowerCase(),
      supplierPayoutAmount: amount,
      supplierPayoutType: claimTypeEnum,
      supplierPayoutTriggeredBy: triggeredBy.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Supplier payout transferred for trade ${tradeId}: ${amount} to ${supplier} (${claimTypeEnum})`,
  );
  return overviewSnapshot;
}

async function handleBuyerRefundTransferred(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, buyer, amount, claimType, triggeredBy] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const claimTypeEnum = CLAIM_TYPE_VALUES[Number(claimType)] ?? null;
  overviewSnapshot.lastTradeEventAt = timestamp;

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'BuyerRefundTransferred',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      buyerRefundRecipient: buyer.toLowerCase(),
      buyerRefundAmount: amount,
      buyerRefundType: claimTypeEnum,
      buyerRefundTriggeredBy: triggeredBy.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Buyer refund transferred for trade ${tradeId}: ${amount} to ${buyer} (${claimTypeEnum})`,
  );
  return overviewSnapshot;
}

async function previousTradeStatus(
  ctx: IndexerContext,
  trade: Trade,
): Promise<PreviousTradeStatus> {
  if (trade.status !== TradeStatus.CLOSED) return trade.status;

  // During replay a closed trade can already be counted in the cancellation bucket.
  const events = await ctx.store.find(TradeEvent, {
    where: { trade: { id: trade.id } },
    relations: { trade: true },
  });
  const terminal = latestTerminalEventsByTradeId(events).get(trade.id);
  return isCancellationEvent(terminal) ? 'CANCELLED' : TradeStatus.CLOSED;
}

function snapshotCounters(snapshot: OverviewSnapshot) {
  return {
    totalTrades: snapshot.totalTrades,
    lockedTrades: snapshot.lockedTrades,
    stage1Trades: snapshot.stage1Trades,
    stage2Trades: snapshot.stage2Trades,
    completedTrades: snapshot.completedTrades,
    disputedTrades: snapshot.disputedTrades,
    cancelledTrades: snapshot.cancelledTrades,
  };
}

function latestTerminalEventsByTradeId(events: TradeEvent[]): Map<string, string> {
  const terminalEventByTradeId = new Map<string, TradeEvent>();

  for (const event of events) {
    if (!event.trade?.id || !isTerminalTradeEvent(event.eventName)) {
      continue;
    }

    const existing = terminalEventByTradeId.get(event.trade.id);
    if (!existing || compareTradeEvents(event, existing) > 0) {
      terminalEventByTradeId.set(event.trade.id, event);
    }
  }

  return new Map(
    Array.from(terminalEventByTradeId.entries()).map(([tradeId, event]) => {
      const key =
        event.eventName === 'DisputePayout' && event.payoutType === DisputeStatus.REFUND
          ? 'DisputePayout:REFUND'
          : event.eventName;
      return [tradeId, key];
    }),
  );
}

function isTerminalTradeEvent(eventName: string): boolean {
  return (
    eventName === 'FinalTrancheReleased' ||
    eventName === 'TradeCancelledAfterLockTimeout' ||
    eventName === 'InTransitTimeoutRefunded' ||
    eventName === 'DisputePayout'
  );
}

function compareTradeEvents(left: TradeEvent, right: TradeEvent): number {
  return compareOrderedEvmEvents(left, right);
}

function applySnapshotCounters(
  snapshot: OverviewSnapshot,
  counters: ReturnType<typeof snapshotCounters>,
) {
  snapshot.totalTrades = counters.totalTrades;
  snapshot.lockedTrades = counters.lockedTrades;
  snapshot.stage1Trades = counters.stage1Trades;
  snapshot.stage2Trades = counters.stage2Trades;
  snapshot.completedTrades = counters.completedTrades;
  snapshot.disputedTrades = counters.disputedTrades;
  snapshot.cancelledTrades = counters.cancelledTrades;
}

// ########################### dispute events ##########################

async function handleDisputeSolutionProposed(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  disputeProposals: Map<string, DisputeProposal>,
  events: DisputeEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, tradeId, disputeStatus, proposer] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const disputeStatusEnum = disputeStatus === 0n ? DisputeStatus.REFUND : DisputeStatus.RESOLVE;

  const expiresAt = new Date(timestamp.getTime() + PROPOSAL_TTL_MS);

  const proposal = new DisputeProposal({
    id: proposalId.toString(),
    proposalId: proposalId.toString(),
    trade,
    disputeStatus: disputeStatusEnum,
    approvalCount: 1,
    executed: false,
    createdAt: timestamp,
    proposer: proposer.toLowerCase(),
    expiresAt,
    cancelled: false,
  });

  disputeProposals.set(proposalId.toString(), proposal);

  events.push(
    new DisputeEvent({
      id: eventId,
      dispute: proposal,
      eventName: 'DisputeSolutionProposed',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      proposedDisputeStatus: disputeStatusEnum,
      proposer: proposer.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Dispute solution proposed: proposal ${proposalId} for trade ${tradeId} with status ${disputeStatusEnum}`,
  );
}

async function handleDisputeApproved(
  log: DecodedEscrowLog,
  disputeProposals: Map<string, DisputeProposal>,
  events: DisputeEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, approver, approvalCount, requiredApprovals] = log.args;

  let proposal = disputeProposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(DisputeProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(
        `Required parent dispute proposal ${proposalId} is missing for DisputeApproved event`,
      );
    }
    disputeProposals.set(proposalId.toString(), proposal);
  }

  proposal.approvalCount = Number(approvalCount);
  disputeProposals.set(proposalId.toString(), proposal);

  events.push(
    new DisputeEvent({
      id: eventId,
      dispute: proposal,
      eventName: 'DisputeApproved',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      approver: approver.toLowerCase(),
      approvalCount: Number(approvalCount),
      requiredApprovals: Number(requiredApprovals),
    }),
  );

  ctx.log.info(
    `Dispute proposal ${proposalId} approved by ${approver} - ${approvalCount}/${requiredApprovals}`,
  );
}

async function handleDisputeFinalized(
  log: DecodedEscrowLog,
  disputeProposals: Map<string, DisputeProposal>,
  events: DisputeEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, tradeId, disputeStatus] = log.args;

  let proposal = disputeProposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(DisputeProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(
        `Required parent dispute proposal ${proposalId} is missing for DisputeFinalized event`,
      );
    }
    disputeProposals.set(proposalId.toString(), proposal);
  }

  proposal.executed = true;
  disputeProposals.set(proposalId.toString(), proposal);

  const disputeStatusEnum = disputeStatus === 0n ? DisputeStatus.REFUND : DisputeStatus.RESOLVE;

  events.push(
    new DisputeEvent({
      id: eventId,
      dispute: proposal,
      eventName: 'DisputeFinalized',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      finalDisputeStatus: disputeStatusEnum,
    }),
  );

  ctx.log.info(
    `Dispute ${proposalId} finalized for trade ${tradeId} with status ${disputeStatusEnum}`,
  );
}

async function handleDisputeProposalExpiredCancelled(
  log: DecodedEscrowLog,
  disputeProposals: Map<string, DisputeProposal>,
  events: DisputeEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, tradeId, cancelledBy] = log.args;

  let proposal = disputeProposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(DisputeProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(
        `Required parent dispute proposal ${proposalId} is missing for ExpiredCancelled event`,
      );
    }
    disputeProposals.set(proposalId.toString(), proposal);
  }

  proposal.cancelled = true;
  disputeProposals.set(proposalId.toString(), proposal);

  events.push(
    new DisputeEvent({
      id: eventId,
      dispute: proposal,
      eventName: 'DisputeProposalExpiredCancelled',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      cancelledBy: cancelledBy.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Dispute proposal ${proposalId} for trade ${tradeId} expired and cancelled by ${cancelledBy}`,
  );
}

async function handleDisputePayout(
  log: DecodedEscrowLog,
  trades: Map<string, Trade>,
  events: TradeEvent[],
  overviewSnapshot: OverviewSnapshot,
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [tradeId, proposalId, recipient, amount, payoutType] = log.args;

  const trade = await getOrLoadTrade(tradeId.toString(), trades, ctx);

  const payoutTypeEnum = payoutType === 0n ? DisputeStatus.REFUND : DisputeStatus.RESOLVE;
  const counters =
    payoutTypeEnum === DisputeStatus.REFUND
      ? applyTradeCancelled(
          await previousTradeStatus(ctx, trade),
          snapshotCounters(overviewSnapshot),
        )
      : applyTradeTransition(
          await previousTradeStatus(ctx, trade),
          TradeStatus.CLOSED,
          snapshotCounters(overviewSnapshot),
        );
  applySnapshotCounters(overviewSnapshot, counters);
  overviewSnapshot.lastTradeEventAt = timestamp;

  trade.status = TradeStatus.CLOSED;
  trades.set(tradeId.toString(), trade);

  events.push(
    new TradeEvent({
      id: eventId,
      trade,
      eventName: 'DisputePayout',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      payoutRecipient: recipient.toLowerCase(),
      payoutAmount: amount,
      payoutType: payoutTypeEnum,
      relatedProposalId: proposalId.toString(),
    }),
  );

  ctx.log.info(
    `Dispute payout for trade ${tradeId}: ${amount} to ${recipient} (type: ${payoutTypeEnum})`,
  );
  return overviewSnapshot;
}

// ########################### oracle events ##########################

async function handleOracleUpdateProposed(
  log: DecodedEscrowLog,
  proposals: Map<string, OracleUpdateProposal>,
  events: OracleEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, proposer, newOracle, eta, emergencyFastTrack] = log.args;

  const expiresAt = new Date(timestamp.getTime() + PROPOSAL_TTL_MS);

  const proposal = new OracleUpdateProposal({
    id: proposalId.toString(),
    proposalId: proposalId.toString(),
    newOracle: newOracle.toLowerCase(),
    approvalCount: 1,
    executed: false,
    createdAt: timestamp,
    eta,
    proposer: proposer.toLowerCase(),
    emergencyFastTrack: Boolean(emergencyFastTrack),
    expiresAt,
    cancelled: false,
  });

  proposals.set(proposalId.toString(), proposal);

  events.push(
    new OracleEvent({
      id: eventId,
      oracleUpdate: proposal,
      eventName: 'OracleUpdateProposed',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      proposedOracle: newOracle.toLowerCase(),
      eta,
      proposer: proposer.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Oracle update proposed: ${proposalId} to ${newOracle} by ${proposer} (fastTrack=${emergencyFastTrack})`,
  );
}

async function handleOracleUpdateApproved(
  log: DecodedEscrowLog,
  proposals: Map<string, OracleUpdateProposal>,
  events: OracleEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, approver, approvalCount, requiredApprovals] = log.args;

  let proposal = proposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(OracleUpdateProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(`Required parent Oracle update proposal ${proposalId} is missing`);
    }
    proposals.set(proposalId.toString(), proposal);
  }

  proposal.approvalCount = Number(approvalCount);
  proposals.set(proposalId.toString(), proposal);

  events.push(
    new OracleEvent({
      id: eventId,
      oracleUpdate: proposal,
      eventName: 'OracleUpdateApproved',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      approver: approver.toLowerCase(),
      approvalCount: Number(approvalCount),
      requiredApprovals: Number(requiredApprovals),
    }),
  );

  ctx.log.info(`Oracle update ${proposalId} approved by ${approver}`);
}

async function handleOracleUpdated(
  log: DecodedEscrowLog,
  events: OracleEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [oldOracle, newOracle] = log.args;

  events.push(
    new OracleEvent({
      id: eventId,
      oracleUpdate: null,
      eventName: 'OracleUpdated',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      oldOracle: oldOracle.toLowerCase(),
      newOracle: newOracle.toLowerCase(),
    }),
  );

  ctx.log.info(`Oracle updated from ${oldOracle} to ${newOracle}`);
}

async function handleOracleUpdateProposalExpiredCancelled(
  log: DecodedEscrowLog,
  proposals: Map<string, OracleUpdateProposal>,
  events: OracleEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, cancelledBy] = log.args;

  let proposal = proposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(OracleUpdateProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(`Required parent Oracle update proposal ${proposalId} is missing`);
    }
    proposals.set(proposalId.toString(), proposal);
  }

  proposal.cancelled = true;
  proposals.set(proposalId.toString(), proposal);

  events.push(
    new OracleEvent({
      id: eventId,
      oracleUpdate: proposal,
      eventName: 'OracleUpdateProposalExpiredCancelled',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      cancelledBy: cancelledBy.toLowerCase(),
    }),
  );

  ctx.log.info(`Oracle update proposal ${proposalId} expired and cancelled by ${cancelledBy}`);
}

async function handleOracleDisabledEmergency(
  log: DecodedEscrowLog,
  events: OracleEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [disabledBy, previousOracle] = log.args;

  events.push(
    new OracleEvent({
      id: eventId,
      oracleUpdate: null,
      eventName: 'OracleDisabledEmergency',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      disabledBy: disabledBy.toLowerCase(),
      previousOracle: previousOracle.toLowerCase(),
    }),
  );

  ctx.log.info(
    `Oracle disabled in emergency by ${disabledBy} - previous oracle: ${previousOracle}`,
  );
}

// ########################### admin events ##########################

async function handleAdminChangeProposed(
  log: DecodedEscrowLog,
  proposals: Map<string, AdminChangeProposal>,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, proposer, kind, currentAdmin, newAdmin, newThreshold, eta, epoch] = log.args;

  const expiresAt = new Date(timestamp.getTime() + PROPOSAL_TTL_MS);

  const proposal = new AdminChangeProposal({
    id: proposalId.toString(),
    proposalId: proposalId.toString(),
    kind: Number(kind),
    currentAdmin: currentAdmin.toLowerCase(),
    newAdmin: newAdmin.toLowerCase(),
    newThreshold,
    approvalCount: 1,
    executed: false,
    createdAt: timestamp,
    eta,
    proposer: proposer.toLowerCase(),
    epoch,
    expiresAt,
    cancelled: false,
  });

  proposals.set(proposalId.toString(), proposal);

  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: proposal,
      eventName: 'AdminChangeProposed',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      adminChangeKind: Number(kind),
      currentAdmin: currentAdmin.toLowerCase(),
      newAdmin: newAdmin.toLowerCase(),
      newThreshold,
      governanceEpoch: epoch,
      eta,
      proposer: proposer.toLowerCase(),
    }),
  );

  ctx.log.info(`Admin change proposed: ${proposalId} kind ${kind}`);
}

async function handleAdminChangeApproved(
  log: DecodedEscrowLog,
  proposals: Map<string, AdminChangeProposal>,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, approver, approvalCount, requiredApprovals] = log.args;

  let proposal = proposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(AdminChangeProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(`Required parent Admin change proposal ${proposalId} is missing`);
    }
    proposals.set(proposalId.toString(), proposal);
  }

  proposal.approvalCount = Number(approvalCount);
  proposals.set(proposalId.toString(), proposal);

  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: proposal,
      eventName: 'AdminChangeApproved',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      approver: approver.toLowerCase(),
      approvalCount: Number(approvalCount),
      requiredApprovals: Number(requiredApprovals),
    }),
  );

  ctx.log.info(`Admin change ${proposalId} approved by ${approver}`);
}

async function handleAdminChangeExecuted(
  log: DecodedEscrowLog,
  proposals: Map<string, AdminChangeProposal>,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, kind, currentAdmin, newAdmin, newThreshold] = log.args;
  const proposalKey = proposalId.toString();

  let proposal = proposals.get(proposalKey);
  if (!proposal) {
    proposal = await ctx.store.get(AdminChangeProposal, proposalKey);
    if (!proposal) {
      throw new Error(`Admin change proposal ${proposalId} not found for execution`);
    }
  }

  markGovernanceProposalExecuted(proposals, proposalKey, proposal);
  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: proposal,
      eventName: 'AdminChangeExecuted',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      adminChangeKind: Number(kind),
      currentAdmin: currentAdmin.toLowerCase(),
      newAdmin: newAdmin.toLowerCase(),
      newThreshold,
    }),
  );

  ctx.log.info(`Admin change ${proposalId} executed`);
}

async function handleAdminAdded(
  log: DecodedEscrowLog,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [newAdmin] = log.args;

  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: null,
      eventName: 'AdminAdded',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      addedAdmin: newAdmin.toLowerCase(),
    }),
  );

  ctx.log.info(`Admin added: ${newAdmin}`);
}

async function handleAdminRemoved(
  log: DecodedEscrowLog,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [oldAdmin] = log.args;
  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: null,
      eventName: 'AdminRemoved',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      removedAdmin: oldAdmin.toLowerCase(),
    }),
  );
  ctx.log.info(`Admin removed: ${oldAdmin}`);
}

async function handleAdminReplaced(
  log: DecodedEscrowLog,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [oldAdmin, newAdmin] = log.args;
  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: null,
      eventName: 'AdminReplaced',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      oldAdmin: oldAdmin.toLowerCase(),
      replacementAdmin: newAdmin.toLowerCase(),
    }),
  );
  ctx.log.info(`Admin replaced: ${oldAdmin} with ${newAdmin}`);
}

async function handleAdminChangeProposalCancelled(
  log: DecodedEscrowLog,
  proposals: Map<string, AdminChangeProposal>,
  events: AdminEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposalId, cancelledBy] = log.args;

  let proposal = proposals.get(proposalId.toString());
  if (!proposal) {
    proposal = await ctx.store.get(AdminChangeProposal, proposalId.toString());
    if (!proposal) {
      throw new Error(`Required parent Admin change proposal ${proposalId} is missing`);
    }
    proposals.set(proposalId.toString(), proposal);
  }

  proposal.cancelled = true;
  proposals.set(proposalId.toString(), proposal);

  events.push(
    new AdminEvent({
      id: eventId,
      adminChangeProposal: proposal,
      eventName: 'AdminChangeProposalCancelled',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      cancelledBy: cancelledBy.toLowerCase(),
    }),
  );

  ctx.log.info(`Admin change proposal ${proposalId} cancelled by ${cancelledBy}`);
}

// ########################### system events ##########################

async function handlePaused(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [triggeredBy] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'Paused',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: triggeredBy.toLowerCase(),
    }),
  );

  ctx.log.info(`System paused by ${triggeredBy}`);
}

async function handleUnpauseProposed(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [proposer, scope, tradeId, incidentRef, epoch] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'UnpauseProposed',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: proposer.toLowerCase(),
      pauseScope: Number(scope),
      pauseTradeId: tradeId,
      incidentRef,
      governanceEpoch: epoch,
    }),
  );

  ctx.log.info(`Scoped unpause proposed by ${proposer} for scope ${scope}`);
}

async function handleUnpauseApproved(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [approver, approvalCount, requiredApprovals] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'UnpauseApproved',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: approver.toLowerCase(),
      approvalCount: Number(approvalCount),
      requiredApprovals: Number(requiredApprovals),
    }),
  );

  ctx.log.info(`Unpause approved by ${approver} (${approvalCount}/${requiredApprovals})`);
}

async function handleUnpauseProposalCancelled(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [cancelledBy] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'UnpauseProposalCancelled',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: cancelledBy.toLowerCase(),
    }),
  );

  ctx.log.info(`Unpause proposal cancelled by ${cancelledBy}`);
}

async function handleUnpaused(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [account] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'Unpaused',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: account.toLowerCase(),
    }),
  );

  ctx.log.info(`System unpaused by ${account}`);
}

async function handleAuthorizationConsumed(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [user, action, nonce, relayer, deadline] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'AuthorizationConsumed',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: relayer.toLowerCase(),
      authorizationUser: user.toLowerCase(),
      authorizationAction: action,
      authorizationNonce: nonce,
      authorizationRelayer: relayer.toLowerCase(),
      authorizationDeadline: deadline,
    }),
  );

  ctx.log.info(`Authorization ${action} consumed for ${user} by ${relayer}`);
}

async function handleRelayerUpdated(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [relayer, allowed, updatedBy] = log.args;

  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'RelayerUpdated',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      triggeredBy: updatedBy.toLowerCase(),
      authorizationRelayer: relayer.toLowerCase(),
      authorizationAction: allowed ? 'RELAYER_ALLOWED' : 'RELAYER_REVOKED',
    }),
  );

  ctx.log.info(`Relayer ${relayer} ${allowed ? 'allowed' : 'revoked'} by ${updatedBy}`);
}

async function handleRequiredApprovalsUpdated(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [oldThreshold, newThreshold] = log.args;
  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'RequiredApprovalsUpdated',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      oldThreshold,
      newThreshold,
    }),
  );
  ctx.log.info(`Required approvals updated from ${oldThreshold} to ${newThreshold}`);
}

async function handleGovernanceEpochAdvanced(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  eventId: string,
  block: IndexerBlock,
  timestamp: Date,
  txHash: string,
  logIndex: number,
  transactionIndex: number,
  ctx: IndexerContext,
) {
  const [newEpoch] = log.args;
  events.push(
    new SystemEvent({
      id: eventId,
      eventName: 'GovernanceEpochAdvanced',
      blockNumber: block.header.height,
      timestamp,
      txHash,
      logIndex,
      transactionIndex,
      governanceEpoch: newEpoch,
    }),
  );
  ctx.log.info(`Governance epoch advanced to ${newEpoch}`);
}
