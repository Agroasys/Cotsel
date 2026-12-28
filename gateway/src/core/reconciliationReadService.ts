/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { exceptionPriority, type Queue } from './settlementQueue';
import type { Pool } from 'pg';
import { createInvestigationReader, type InvestigationReader } from './settlementInvestigation';
import type {
  SettlementExecutionEventRecord,
  SettlementExecutionStatus,
  SettlementHandoffRecord,
  SettlementReconciliationStatus,
  SettlementStore,
  TradeSettlementProjection,
} from './settlementStore';

export interface ReconciliationSourceFreshness {
  source: 'gateway_settlement_ledger';
  sourceFreshAt: string | null;
  queriedAt: string;
  available: boolean;
  degradedReason?: string;
}

export interface ReconciliationRecord {
  priority?: ReturnType<typeof exceptionPriority>;
  exactAmounts?: SettlementHandoffRecord['exactAmounts'];
  handoffId: string;
  tradeId: string;
  platformId: string;
  platformHandoffId: string;
  phase: string;
  settlementChannel: string;
  displayCurrency: string;
  displayAmount: number;
  assetSymbol: string | null;
  assetAmount: number | null;
  ricardianHash: string | null;
  externalReference: string | null;
  executionStatus: SettlementExecutionStatus;
  reconciliationStatus: SettlementReconciliationStatus;
  callbackStatus: SettlementHandoffRecord['callbackStatus'];
  undeliveredCallback: 'dead_letter' | 'failed' | null;
  stalled: boolean;
  providerStatus: string | null;
  txHash: string | null;
  latestEventType: SettlementHandoffRecord['latestEventType'];
  latestEventDetail: string | null;
  latestEventAt: string | null;
  callbackDeliveredAt: string | null;
  createdAt: string;
  updatedAt: string;
  tradeProjection: TradeSettlementProjection | null;
}

export interface ReconciliationListResult {
  items: ReconciliationRecord[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
  };
  freshness: ReconciliationSourceFreshness;
}

export interface ReconciliationDetailResult {
  supplierTranches?: { firstBaseUnits: string; secondBaseUnits: string; asset: 'USDC' };
  investigation?: Awaited<ReturnType<InvestigationReader>>;
  handoff: ReconciliationRecord | null;
  events: SettlementExecutionEventRecord[];
  freshness: ReconciliationSourceFreshness;
}

export interface ReconciliationListQuery {
  queue?: Queue;
  tradeId?: string;
  reconciliationStatus?: SettlementReconciliationStatus;
  executionStatus?: SettlementExecutionStatus;
  limit: number;
  offset: number;
}

export interface ReconciliationReadReader {
  listReconciliation(query: ReconciliationListQuery): Promise<ReconciliationListResult>;
  getReconciliationHandoff(handoffId: string): Promise<ReconciliationDetailResult>;
}

function maxTimestamp(values: Array<string | null | undefined>): string | null {
  let latestMs = Number.NEGATIVE_INFINITY;
  let latestValue: string | null = null;

  for (const value of values) {
    if (!value) {
      continue;
    }

    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      continue;
    }

    if (parsed > latestMs) {
      latestMs = parsed;
      latestValue = new Date(parsed).toISOString();
    }
  }

  return latestValue;
}

function mapReconciliationRecord(
  handoff: SettlementHandoffRecord,
  tradeProjection: TradeSettlementProjection | null,
): ReconciliationRecord {
  return {
    handoffId: handoff.handoffId,
    tradeId: handoff.tradeId,
    platformId: handoff.platformId,
    platformHandoffId: handoff.platformHandoffId,
    phase: handoff.phase,
    settlementChannel: handoff.settlementChannel,
    displayCurrency: handoff.displayCurrency,
    displayAmount: handoff.displayAmount,
    exactAmounts: handoff.exactAmounts,
    priority: exceptionPriority(handoff),
    assetSymbol: handoff.assetSymbol,
    assetAmount: handoff.assetAmount,
    ricardianHash: handoff.ricardianHash,
    externalReference: handoff.externalReference,
    executionStatus: handoff.executionStatus,
    reconciliationStatus: handoff.reconciliationStatus,
    callbackStatus: handoff.callbackStatus,
    undeliveredCallback: handoff.undeliveredCallback ?? null,
    stalled: handoff.stalled ?? false,
    providerStatus: handoff.providerStatus,
    txHash: handoff.txHash,
    latestEventType: handoff.latestEventType,
    latestEventDetail: handoff.latestEventDetail,
    latestEventAt: handoff.latestEventAt,
    callbackDeliveredAt: handoff.callbackDeliveredAt,
    createdAt: handoff.createdAt,
    updatedAt: handoff.updatedAt,
    tradeProjection,
  };
}

function combineDegradedReasons(reasons: Array<string | null | undefined>): string | undefined {
  const values = [
    ...new Set(
      reasons
        .filter((reason): reason is string => Boolean(reason?.trim()))
        .map((reason) => reason.trim()),
    ),
  ];
  if (values.length === 0) {
    return undefined;
  }

  return values.join('; ');
}

export class ReconciliationReadService implements ReconciliationReadReader {
  static fromPostgres(store: SettlementStore, pool: Pool) {
    return new ReconciliationReadService(store, undefined, createInvestigationReader(pool));
  }

  constructor(
    private readonly settlementStore: SettlementStore,
    private readonly now: () => Date = () => new Date(),
    private readonly investigate?: InvestigationReader,
  ) {}

  async listReconciliation(query: ReconciliationListQuery): Promise<ReconciliationListResult> {
    const queriedAt = this.now().toISOString();

    try {
      const handoffs = await this.settlementStore.listHandoffs(query);
      const projectionResult = await this.settlementStore
        .getTradeSettlementProjectionMap([...new Set(handoffs.items.map((item) => item.tradeId))])
        .then((value) => ({ ok: true as const, value }))
        .catch(() => ({
          ok: false as const,
          error: 'Trade settlement projection is unavailable',
        }));

      const items = handoffs.items.map((handoff) =>
        mapReconciliationRecord(
          handoff,
          projectionResult.ok ? (projectionResult.value.get(handoff.tradeId) ?? null) : null,
        ),
      );
      const responseDegradedReason = combineDegradedReasons([
        !projectionResult.ok ? projectionResult.error : undefined,
      ]);

      return {
        items,
        pagination: {
          limit: query.limit,
          offset: query.offset,
          total: handoffs.total,
        },
        freshness: {
          source: 'gateway_settlement_ledger',
          sourceFreshAt: maxTimestamp([
            handoffs.sourceFreshAt,
            ...items.map((item) =>
              item.tradeProjection?.handoffId === item.handoffId
                ? item.tradeProjection.updatedAt
                : null,
            ),
          ]),
          queriedAt,
          available: responseDegradedReason ? false : true,
          ...(responseDegradedReason ? { degradedReason: responseDegradedReason } : {}),
        },
      };
    } catch {
      return {
        items: [],
        pagination: {
          limit: query.limit,
          offset: query.offset,
          total: 0,
        },
        freshness: {
          source: 'gateway_settlement_ledger',
          sourceFreshAt: null,
          queriedAt,
          available: false,
          degradedReason: 'Settlement ledger is unavailable',
        },
      };
    }
  }

  async getReconciliationHandoff(handoffId: string): Promise<ReconciliationDetailResult> {
    const queriedAt = this.now().toISOString();

    try {
      const handoff = await this.settlementStore.getHandoff(handoffId);
      if (!handoff) {
        return {
          handoff: null,
          events: [],
          freshness: {
            source: 'gateway_settlement_ledger',
            sourceFreshAt: null,
            queriedAt,
            available: true,
          },
        };
      }

      const [eventsResult, projectionsResult, investigation] = await Promise.allSettled([
        this.settlementStore.listExecutionEvents(handoffId),
        this.settlementStore.getTradeSettlementProjectionMap([handoff.tradeId]),
        this.investigate?.(handoffId, handoff.executionBinding?.chainId),
      ]);

      const events = eventsResult.status === 'fulfilled' ? eventsResult.value : [];
      const tradeProjection =
        projectionsResult.status === 'fulfilled'
          ? (projectionsResult.value.get(handoff.tradeId) ?? null)
          : null;
      const responseDegradedReason = combineDegradedReasons([
        eventsResult.status === 'rejected' ? 'Settlement events are unavailable' : undefined,
        projectionsResult.status === 'rejected'
          ? 'Trade settlement projection is unavailable'
          : undefined,
      ]);

      return {
        handoff: mapReconciliationRecord(handoff, tradeProjection),
        ...(handoff.assetSymbol === 'USDC' &&
        handoff.executionBinding &&
        'supplierFirstTranche' in handoff.executionBinding
          ? {
              supplierTranches: {
                asset: 'USDC' as const,
                firstBaseUnits: handoff.executionBinding.supplierFirstTranche,
                secondBaseUnits: handoff.executionBinding.supplierSecondTranche,
              },
            }
          : {}),
        events,
        ...(investigation.status === 'fulfilled' && investigation.value?.handoffId === handoffId
          ? { investigation: investigation.value }
          : {}),
        freshness: {
          source: 'gateway_settlement_ledger',
          sourceFreshAt: maxTimestamp([
            handoff.updatedAt,
            tradeProjection?.handoffId === handoffId ? tradeProjection.updatedAt : null,
            ...events.map((event) => event.observedAt),
          ]),
          queriedAt,
          available: responseDegradedReason ? false : true,
          ...(responseDegradedReason ? { degradedReason: responseDegradedReason } : {}),
        },
      };
    } catch {
      return {
        handoff: null,
        events: [],
        freshness: {
          source: 'gateway_settlement_ledger',
          sourceFreshAt: null,
          queriedAt,
          available: false,
          degradedReason: 'Settlement ledger is unavailable',
        },
      };
    }
  }
}
