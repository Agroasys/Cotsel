/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { getLedgerEntriesForExport, getLedgerExportSnapshot } from '../database/queries';
import type { LedgerEntryForExport } from '../database/queries/ledger';
import { buildExportPage, type ExportPage, type ExportRequest } from './ledgerExport';

/**
 * Annotation is supplied by the caller because eligibility needs the RPC head
 * and the reconciliation gate, which belong to the controller's wiring rather
 * than to the export contract.
 */
export type AnnotatedLedgerEntry = LedgerEntryForExport & { eligibleForExport: boolean };

export interface LedgerExportReader {
  loadSnapshot: typeof getLedgerExportSnapshot;
  loadCandidates: typeof getLedgerEntriesForExport;
}

/** `complete` speaks about version 1 only, so the page names its scope and what it leaves out. */
export interface LedgerExportPage<TEntry> extends ExportPage<TEntry> {
  scope: 'V1';
  omittedOrderV2: Awaited<ReturnType<typeof getLedgerExportSnapshot>>['omittedOrderV2'];
}

const defaultReader: LedgerExportReader = {
  loadSnapshot: getLedgerExportSnapshot,
  loadCandidates: getLedgerEntriesForExport,
};

/**
 * Reads one keyset page at the request's cutoff, annotates it, and folds it into
 * an export page. The snapshot and page are separate database reads, so a
 * concurrent commit may make them disagree despite the common cutoff. The
 * page builder rejects count and amount contradictions before completion.
 * Matching totals do not establish a stable set of rows or eligibility.
 */
export async function loadLedgerExportPage<TEntry extends AnnotatedLedgerEntry>(
  request: ExportRequest,
  annotate: (entries: LedgerEntryForExport[]) => Promise<TEntry[]>,
  reader: LedgerExportReader = defaultReader,
): Promise<LedgerExportPage<TEntry>> {
  const [{ omittedOrderV2, ...snapshot }, candidatePage] = await Promise.all([
    reader.loadSnapshot(request.cutoff),
    reader.loadCandidates({
      cutoff: request.cutoff,
      cursor: request.cursor,
      limit: request.limit,
    }),
  ]);

  const annotated = await annotate(candidatePage.entries);

  const page = buildExportPage({
    request,
    snapshot,
    candidates: annotated,
    hasMore: candidatePage.hasMore,
    selectExportable: (entry) => entry.eligibleForExport,
    readAmountRaw: (entry) => entry.amount_raw,
    readCursor: (entry) => ({ createdAt: new Date(entry.created_at), id: entry.id }),
  });
  return { scope: 'V1', omittedOrderV2, ...page };
}
