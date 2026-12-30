import { CallerSafeError } from '@agroasys/shared-http';
import { findUnreadOrderV2, requiredScopes } from './orderV2PeriodCoverage';
import {
  buildEntryIssues,
  buildReconciliationIssues,
  dedupeIssues,
  periodIssue,
} from './closeIssues';
import { loadOrderV2PeriodIssues } from './orderV2CloseIssues';
import { isOrderKey, scopeOfTrade, type SettlementScope } from './settlementScope';
import {
  getAccountingPeriodById,
  getSweepBatchDetail,
  getTreasuryClaimEventByBatchId,
  listSharedAuthorityFindings,
  listOrderV2EntriesNotCounted,
  listLedgerEntryAccountingProjections,
  listSweepBatches,
  readOrderV2EvidenceMarks,
  readOrderV2Liability,
} from '../database/queries';

import {
  AccountingPeriod,
  LedgerEntryAccountingProjection,
  SweepBatchWithPeriod,
  TreasuryAccountingPeriodClosePacket,
  TreasuryBatchTraceEntry,
  TreasuryBatchTraceReport,
  TreasuryCloseIssue,
  TreasuryPeriodRollforwardReport,
} from '../types';
import { ReconciliationGateService } from './reconciliationGate';
import { TradeReconciliationGate } from './reconciliationGateTypes';

const PAGE_SIZE = 500;

function sumRaw(values: Iterable<string | null | undefined>): string {
  let total = 0n;
  for (const value of values) {
    if (!value) {
      continue;
    }
    total += BigInt(value);
  }
  return total.toString();
}

function entrySourceAmount(entry: LedgerEntryAccountingProjection): string {
  return entry.amount_raw;
}

function entryAllocatedAmount(entry: LedgerEntryAccountingProjection): string {
  return entry.allocated_amount_raw ?? entry.amount_raw;
}

function isWithinWindow(timestamp: Date | null | undefined, startsAt: Date, endsAt: Date): boolean {
  return Boolean(timestamp && timestamp >= startsAt && timestamp <= endsAt);
}

function serializeBatchTraceEntry(entry: LedgerEntryAccountingProjection): TreasuryBatchTraceEntry {
  return {
    ledger_entry_id: entry.ledger_entry_id,
    trade_id: entry.trade_id,
    component_type: entry.component_type,
    source_amount_raw: entry.amount_raw,
    allocated_amount_raw: entry.allocated_amount_raw,
    earned_at: entry.earned_at.toISOString(),
    accounting_state: entry.accounting_state,
    accounting_state_reason: entry.accounting_state_reason,
    matched_sweep_tx_hash: entry.matched_sweep_tx_hash,
    matched_swept_at: entry.matched_swept_at ? entry.matched_swept_at.toISOString() : null,
    partner_reference: entry.partner_reference,
    partner_handoff_status: entry.partner_handoff_status,
    latest_bank_reference: entry.latest_bank_reference ?? null,
    latest_bank_payout_state: entry.latest_bank_payout_state,
    latest_bank_confirmed_at: entry.latest_bank_confirmed_at
      ? entry.latest_bank_confirmed_at.toISOString()
      : null,
    revenue_realization_status: entry.revenue_realization_status,
    realized_at: entry.realized_at ? entry.realized_at.toISOString() : null,
  };
}

export function buildTreasuryBatchTraceReport(params: {
  batch: TreasuryBatchTraceReport['batch'];
  claimEvent: TreasuryBatchTraceReport['claim_event'];
  partnerHandoff: TreasuryBatchTraceReport['partner_handoff'];
  entries: LedgerEntryAccountingProjection[];
}): TreasuryBatchTraceReport {
  const entryIssues = params.entries.flatMap((entry) => buildEntryIssues(entry));
  const batchIssues: TreasuryCloseIssue[] = [];

  if (params.batch.status === 'EXECUTED' && !params.claimEvent) {
    batchIssues.push({
      code: 'SWEEP_TX_UNMATCHED',
      severity: 'BLOCKING',
      owner: 'TREASURY',
      message: 'Sweep batch is marked executed without matched treasury claim evidence',
      trade_id: null,
      sweep_batch_id: params.batch.id,
      ledger_entry_id: null,
      details: {
        batchStatus: params.batch.status,
      },
    });
  }

  if (params.batch.status === 'HANDED_OFF' && !params.partnerHandoff?.partner_reference) {
    batchIssues.push({
      code: 'EXTERNAL_HANDOFF_MISSING',
      severity: 'BLOCKING',
      owner: 'TREASURY',
      message: 'Sweep batch is marked handed off without an external handoff reference',
      trade_id: null,
      sweep_batch_id: params.batch.id,
      ledger_entry_id: null,
      details: {
        batchStatus: params.batch.status,
      },
    });
  }

  const blockingIssues = dedupeIssues(
    [...entryIssues, ...batchIssues].filter((issue) => issue.severity === 'BLOCKING'),
  );
  const warningIssues = dedupeIssues(
    [...entryIssues, ...batchIssues].filter((issue) => issue.severity === 'WARNING'),
  );

  return {
    batch: params.batch,
    claim_event: params.claimEvent,
    partner_handoff: params.partnerHandoff,
    totals: {
      expected_total_raw: params.batch.expected_total_raw,
      allocated_total_raw: sumRaw(params.entries.map((entry) => entryAllocatedAmount(entry))),
      entry_count: params.entries.length,
    },
    entries: params.entries.map((entry) => serializeBatchTraceEntry(entry)),
    blocking_issues: blockingIssues,
    warning_issues: warningIssues,
  };
}

export function buildTreasuryPeriodRollforwardReport(params: {
  period: AccountingPeriod;
  entries: LedgerEntryAccountingProjection[];
  reconciliationAssessments: Map<string, TradeReconciliationGate>;
  batchReports: TreasuryBatchTraceReport[];
  generatedAt?: Date;
}): TreasuryPeriodRollforwardReport {
  const { period, entries } = params;
  const startsAt = period.starts_at;
  const endsAt = period.ends_at;

  const entryIssues = entries.flatMap((entry) => buildEntryIssues(entry));
  const reconciliationIssues = buildReconciliationIssues(params.reconciliationAssessments);
  const openBatchIssues = params.batchReports
    .filter((batch) => !['CLOSED', 'VOID'].includes(batch.batch.status))
    .map<TreasuryCloseIssue>((batch) => ({
      code: 'BATCH_NOT_CLOSED',
      severity: 'BLOCKING',
      owner: 'TREASURY',
      message: 'Sweep batch remains open for the accounting period',
      trade_id: null,
      sweep_batch_id: batch.batch.id,
      ledger_entry_id: null,
      details: {
        batchStatus: batch.batch.status,
      },
    }));

  const allIssues = dedupeIssues([
    ...entryIssues,
    ...reconciliationIssues,
    ...openBatchIssues,
    ...params.batchReports.flatMap((batch) => [...batch.blocking_issues, ...batch.warning_issues]),
  ]);

  const openingHeldEntries = entries.filter(
    (entry) =>
      entry.earned_at < startsAt && (!entry.matched_swept_at || entry.matched_swept_at >= startsAt),
  );
  const newAccrualEntries = entries.filter((entry) =>
    isWithinWindow(entry.earned_at, startsAt, endsAt),
  );
  const allocatedEntries = entries.filter((entry) =>
    isWithinWindow(entry.allocated_at ?? null, startsAt, endsAt),
  );
  const sweptEntries = entries.filter((entry) =>
    isWithinWindow(entry.matched_swept_at ?? null, startsAt, endsAt),
  );
  const handedOffEntries = entries.filter((entry) =>
    isWithinWindow(
      entry.partner_submitted_at ??
        entry.partner_acknowledged_at ??
        entry.partner_completed_at ??
        entry.partner_failed_at ??
        null,
      startsAt,
      endsAt,
    ),
  );
  const realizedEntries = entries.filter((entry) =>
    isWithinWindow(entry.realized_at ?? null, startsAt, endsAt),
  );
  const endingHeldEntries = entries.filter(
    (entry) =>
      entry.earned_at <= endsAt && (!entry.matched_swept_at || entry.matched_swept_at > endsAt),
  );
  const unresolvedExceptions = entries.filter(
    (entry) =>
      entry.earned_at <= endsAt &&
      entry.accounting_state === 'EXCEPTION' &&
      entry.revenue_realization_status !== 'REALIZED',
  );

  const blockingIssues = allIssues.filter((issue) => issue.severity === 'BLOCKING');
  const warningIssues = allIssues.filter((issue) => issue.severity === 'WARNING');

  return {
    period,
    generated_at: (params.generatedAt ?? new Date()).toISOString(),
    opening_held_raw: sumRaw(openingHeldEntries.map((entry) => entrySourceAmount(entry))),
    new_accruals_raw: sumRaw(newAccrualEntries.map((entry) => entrySourceAmount(entry))),
    allocated_to_batches_raw: sumRaw(allocatedEntries.map((entry) => entryAllocatedAmount(entry))),
    swept_onchain_raw: sumRaw(
      sweptEntries.map((entry) => entry.matched_claim_amount_raw ?? entryAllocatedAmount(entry)),
    ),
    handed_off_raw: sumRaw(handedOffEntries.map((entry) => entryAllocatedAmount(entry))),
    realized_raw: sumRaw(realizedEntries.map((entry) => entryAllocatedAmount(entry))),
    ending_held_raw: sumRaw(endingHeldEntries.map((entry) => entrySourceAmount(entry))),
    unresolved_exception_raw: sumRaw(
      unresolvedExceptions.map((entry) => entryAllocatedAmount(entry)),
    ),
    blocking_issue_count: blockingIssues.length,
    warning_issue_count: warningIssues.length,
    blocking_issues: blockingIssues,
    warning_issues: warningIssues,
  };
}

async function loadAllAccountingEntriesUpTo(
  endsAt: Date,
): Promise<LedgerEntryAccountingProjection[]> {
  const rows: LedgerEntryAccountingProjection[] = [];
  let offset = 0;

  for (;;) {
    const page = await listLedgerEntryAccountingProjections({
      limit: PAGE_SIZE,
      offset,
    });
    if (page.length === 0) {
      break;
    }

    rows.push(...page.filter((entry) => entry.earned_at <= endsAt));

    if (page.length < PAGE_SIZE) {
      break;
    }

    offset += PAGE_SIZE;
  }

  return rows;
}

async function loadAllSweepBatchesForPeriod(periodId: number) {
  const rows: SweepBatchWithPeriod[] = [];
  let offset = 0;

  for (;;) {
    const page = await listSweepBatches({
      accountingPeriodId: periodId,
      limit: PAGE_SIZE,
      offset,
    });
    if (page.length === 0) {
      break;
    }

    rows.push(...page);

    if (page.length < PAGE_SIZE) {
      break;
    }

    offset += PAGE_SIZE;
  }

  return rows;
}

export async function loadTreasuryBatchTraceReport(
  batchId: number,
): Promise<TreasuryBatchTraceReport> {
  const detail = await getSweepBatchDetail(batchId);
  if (!detail) {
    throw new CallerSafeError('Sweep batch not found');
  }
  const claimEvent = await getTreasuryClaimEventByBatchId(batchId);

  return buildTreasuryBatchTraceReport({
    batch: detail.batch,
    claimEvent,
    partnerHandoff: detail.partnerHandoff,
    entries: detail.entries,
  });
}

/** A batch without entries belongs to no version yet, so every scope sees it. */
const batchScopes = (batch: TreasuryBatchTraceReport) =>
  new Set(batch.entries.map((entry) => scopeOfTrade(entry.trade_id)));

/** Without `onlyScope` the packet covers every version, as closing the period needs. */
export async function loadTreasuryAccountingPeriodClosePacket(
  periodId: number,
  reconciliationGate: ReconciliationGateService,
  onlyScope?: SettlementScope,
): Promise<TreasuryAccountingPeriodClosePacket> {
  const period = await getAccountingPeriodById(periodId);
  if (!period) {
    throw new CallerSafeError('Accounting period not found');
  }

  const scopes = onlyScope ? [onlyScope] : await requiredScopes();
  const withOrderV2 = scopes.includes('V2');
  // Before the events are read, so that the close sees whatever changed since.
  const orderV2Marks = withOrderV2 ? await readOrderV2EvidenceMarks(period.ends_at) : null;
  const unreadOrderV2 = orderV2Marks
    ? ((await findUnreadOrderV2(period.ends_at, undefined, orderV2Marks.next_block))?.reason ??
      null)
    : null;
  const [allEntries, batches, sharedFindings, orderV2Issues, orderV2Liability, notCounted] =
    await Promise.all([
      loadAllAccountingEntriesUpTo(period.ends_at),
      loadAllSweepBatchesForPeriod(periodId),
      listSharedAuthorityFindings(),
      withOrderV2 ? loadOrderV2PeriodIssues(period.ends_at, unreadOrderV2, reconciliationGate) : [],
      withOrderV2 ? readOrderV2Liability(period.starts_at, period.ends_at) : null,
      withOrderV2 ? listOrderV2EntriesNotCounted() : new Set<number>(),
    ]);
  const entries = allEntries.filter(
    (entry) =>
      scopes.includes(scopeOfTrade(entry.trade_id)) && !notCounted.has(entry.ledger_entry_id),
  );

  const batchReports = (
    await Promise.all(batches.map((batch) => loadTreasuryBatchTraceReport(batch.id)))
  ).filter((batch) => {
    const inBatch = batchScopes(batch);
    return inBatch.size === 0 || scopes.some((scope) => inBatch.has(scope));
  });

  // A version 2 fee must be reconciled also while no batch holds it.
  const tradeIds = Array.from(
    new Set([
      ...batchReports.flatMap((batch) => batch.entries.map((entry) => entry.trade_id)),
      ...entries.map((entry) => entry.trade_id).filter(isOrderKey),
    ]),
  ).sort((a, b) => a.localeCompare(b));

  const [reconciliationAssessments, reconciliationSummary] =
    tradeIds.length === 0
      ? [
          new Map<string, TradeReconciliationGate>(),
          {
            status: 'CLEAR' as const,
            freshness: 'FRESH' as const,
            latestCompletedRunKey: null,
            latestCompletedRunAt: null,
            latestCompletedRunAgeSeconds: null,
            staleRunningRunCount: 0,
            trackedTradeCount: 0,
            clearTradeCount: 0,
            blockedTradeCount: 0,
            unknownTradeCount: 0,
            driftBlockedTradeCount: 0,
            blockedReasons: [],
          },
        ]
      : await Promise.all([
          reconciliationGate.assessTrades(tradeIds),
          reconciliationGate.summarizeTrades(tradeIds),
        ]);

  const rollforward = buildTreasuryPeriodRollforwardReport({
    period,
    entries,
    reconciliationAssessments,
    batchReports,
  });

  const blockingIssues = dedupeIssues([
    ...rollforward.blocking_issues,
    ...(reconciliationSummary.status !== 'CLEAR'
      ? [
          {
            code: `PERIOD_RECONCILIATION_${reconciliationSummary.status}`,
            severity: 'BLOCKING',
            owner: 'RECONCILIATION',
            message:
              reconciliationSummary.blockedReasons.join('; ') ||
              'Accounting period is not reconciliation-clear',
            trade_id: null,
            sweep_batch_id: null,
            ledger_entry_id: null,
            details: {
              reconciliationStatus: reconciliationSummary.status,
              freshness: reconciliationSummary.freshness,
              latestCompletedRunKey: reconciliationSummary.latestCompletedRunKey,
            },
          } satisfies TreasuryCloseIssue,
        ]
      : []),
  ]);
  // Not merged by the key above: several of these can have no trade, batch or entry that tells them apart.
  blockingIssues.push(
    ...orderV2Issues,
    ...sharedFindings.map((finding) =>
      periodIssue(
        'SHARED_AUTHORITY_UNDER_INVESTIGATION',
        'TREASURY',
        'Custody and security look at the authority that both escrow versions share',
        { resolutionId: finding.resolution_id, feeEventId: finding.fee_event_id },
      ),
    ),
  );
  const unassessed = entries.filter(
    (entry) => !entry.matched_swept_at && !tradeIds.includes(entry.trade_id),
  );
  const warningIssues = dedupeIssues([
    ...(unassessed.length > 0
      ? [
          {
            ...periodIssue(
              'VERSION_1_FEES_NOT_ASSESSED',
              'RECONCILIATION',
              'Version 1 fees are in no batch, and this packet does not show whether they are reconciled',
              {
                entryCount: unassessed.length,
                amountRaw: sumRaw(unassessed.map((entry) => entrySourceAmount(entry))),
              },
            ),
            severity: 'WARNING' as const,
          },
        ]
      : []),
    ...rollforward.warning_issues,
    ...batchReports.flatMap((batch) => batch.warning_issues),
  ]);

  return {
    scopes,
    period,
    generated_at: new Date().toISOString(),
    ready_for_close: blockingIssues.length === 0,
    rollforward,
    order_v2_liability: orderV2Liability,
    order_v2_marks: orderV2Marks,
    reconciliation: {
      status: reconciliationSummary.status,
      freshness: reconciliationSummary.freshness,
      latest_completed_run_key: reconciliationSummary.latestCompletedRunKey,
      latest_completed_run_at: reconciliationSummary.latestCompletedRunAt
        ? reconciliationSummary.latestCompletedRunAt.toISOString()
        : null,
      stale_running_run_count: reconciliationSummary.staleRunningRunCount,
      blocked_reasons: reconciliationSummary.blockedReasons,
    },
    batches: batchReports,
    blocking_issues: blockingIssues,
    warning_issues: warningIssues,
  };
}
