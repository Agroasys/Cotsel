import type { Request, Response } from 'express';
import type {
  LedgerEntry,
  LedgerEntryWithState,
  PayoutLifecycleEvent,
  PayoutState,
} from '../src/types';

process.env.PORT = process.env.PORT || '3200';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '5432';
process.env.DB_NAME = process.env.DB_NAME || 'treasury_test';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres';
process.env.INDEXER_GRAPHQL_URL =
  process.env.INDEXER_GRAPHQL_URL || 'http://127.0.0.1:3100/graphql';

jest.mock('../src/database/queries', () => ({
  ...jest.requireActual('../src/database/queries'),
  getLedgerEntriesForEligibilityByIds: jest.fn(),
  listStandingEntryIds: jest.fn(),
  getLedgerEntriesForExport: jest.fn(),
  getLedgerExportSnapshot: jest.fn(),
  getLedgerEntryById: jest.fn(),
  getLatestPayoutState: jest.fn(),
  listDistinctLedgerTradeIds: jest.fn(),
  appendPayoutState: jest.fn(),
}));

type TreasuryControllerType = typeof import('../src/api/controller').TreasuryController;
type TreasuryEligibilityServiceType =
  typeof import('../src/core/exportEligibility').TreasuryEligibilityService;
type ReconciliationGateServiceType =
  typeof import('../src/core/reconciliationGate').ReconciliationGateService;
type QueriesModule = typeof import('../src/database/queries');

type MockResponse = Response & {
  status: jest.MockedFunction<(code: number) => MockResponse>;
  json: jest.MockedFunction<(body: unknown) => MockResponse>;
  send: jest.MockedFunction<(body?: unknown) => MockResponse>;
  setHeader: jest.Mock;
};

type AppendStateRequest = Request<{ entryId: string }, unknown, { state: string }>;
type ExportEntriesRequest = Request<Record<string, never>, unknown, unknown, { format: string }>;

let LoadedTreasuryController: TreasuryControllerType;
let LoadedTreasuryEligibilityService: TreasuryEligibilityServiceType;
let LoadedReconciliationGateService: ReconciliationGateServiceType;
let queriesModule: QueriesModule;

function mockResponse(): MockResponse {
  const response = {} as MockResponse;
  response.status = jest.fn().mockReturnValue(response);
  response.json = jest.fn().mockReturnValue(response);
  response.send = jest.fn().mockReturnValue(response);
  response.setHeader = jest.fn();
  return response;
}

function makeEntry(id: number): LedgerEntryWithState {
  return {
    id,
    entry_key: `entry-${id}`,
    trade_id: `trade-${id}`,
    tx_hash: `0xtx-${id}`,
    block_number: 100,
    event_name: 'PlatformFeesPaidStage1',
    component_type: 'PLATFORM_FEE',
    amount_raw: '42',
    source_timestamp: new Date('2026-03-31T00:00:00.000Z'),
    metadata: {},
    created_at: new Date('2026-03-31T00:00:00.000Z'),
    block_hash: `0x${'ab'.repeat(32)}`,
    log_index: 0,
    log_address: `0x${'11'.repeat(20)}`,
    log_identity_hash: 'a'.repeat(64),
    canonicality_state: 'CANONICAL',
    canonicality_verified_at: new Date('2026-03-31T00:00:00.000Z'),
    canonicality_observed_block_hash: `0x${'ab'.repeat(32)}`,
    canonicality_depth: null,
    canonicality_stable_block_number: 100,
    latest_state: 'READY_FOR_EXTERNAL_HANDOFF' satisfies PayoutState,
    latest_state_at: new Date('2026-03-31T00:00:00.000Z'),
  };
}

function makeLedgerEntry(id: number, tradeId: string): LedgerEntry {
  return {
    id,
    entry_key: `entry-${id}`,
    trade_id: tradeId,
    tx_hash: `0xtx-${id}`,
    block_number: 100,
    event_name: 'PlatformFeesPaidStage1',
    component_type: 'PLATFORM_FEE',
    amount_raw: '42',
    source_timestamp: new Date('2026-03-31T00:00:00.000Z'),
    metadata: {},
    created_at: new Date('2026-03-31T00:00:00.000Z'),
    block_hash: `0x${'ab'.repeat(32)}`,
    log_index: 0,
    log_address: `0x${'11'.repeat(20)}`,
    log_identity_hash: 'a'.repeat(64),
    canonicality_state: 'CANONICAL',
    canonicality_verified_at: new Date('2026-03-31T00:00:00.000Z'),
    canonicality_observed_block_hash: `0x${'ab'.repeat(32)}`,
    canonicality_depth: null,
    canonicality_stable_block_number: 100,
  };
}

function makePayoutEvent(state: PayoutState): PayoutLifecycleEvent {
  return {
    id: 1,
    ledger_entry_id: 11,
    state,
    note: null,
    actor: null,
    created_at: new Date('2026-03-31T00:00:00.000Z'),
  };
}

describe('TreasuryController eligibility gates', () => {
  beforeEach(async () => {
    jest.resetModules();
    ({ TreasuryController: LoadedTreasuryController } = await import('../src/api/controller'));
    ({ TreasuryEligibilityService: LoadedTreasuryEligibilityService } =
      await import('../src/core/exportEligibility'));
    ({ ReconciliationGateService: LoadedReconciliationGateService } =
      await import('../src/core/reconciliationGate'));
    queriesModule = await import('../src/database/queries');

    jest.clearAllMocks();
  });

  test('appendState blocks READY_FOR_EXTERNAL_HANDOFF when eligibility is not clear', async () => {
    jest.spyOn(LoadedTreasuryEligibilityService.prototype, 'assessEntries').mockResolvedValue(
      new Map([
        [
          11,
          {
            entryId: 11,
            tradeId: 'trade-1',
            payoutState: 'PENDING_REVIEW',
            confirmationStage: 'SAFE',
            latestBlockNumber: 120,
            safeBlockNumber: 115,
            finalizedBlockNumber: 100,
            reconciliationStatus: 'BLOCKED',
            reconciliationRunKey: 'run-1',
            reconciliationFreshness: 'STALE',
            reconciliationCompletedAt: new Date('2026-03-31T00:00:00.000Z'),
            staleRunningRunCount: 1,
            reconciliationCoverageToBlock: 1_000_000,
            reconciliationCoverageComplete: true,
            canonicalityState: 'CANONICAL',
            canonicalityDepth: null,
            canonicalityStableBlockNumber: 100,
            eligibleForPayout: false,
            eligibleForExport: false,
            blockedReasons: ['Entry has not reached Base finalized stage (current stage: SAFE)'],
          },
        ],
      ]),
    );

    jest.mocked(queriesModule.getLedgerEntryById).mockResolvedValue(makeLedgerEntry(11, 'trade-1'));
    jest.mocked(queriesModule.listStandingEntryIds).mockResolvedValue([11]);
    jest
      .mocked(queriesModule.getLedgerEntriesForEligibilityByIds)
      .mockResolvedValue([makeEntry(11)]);
    jest
      .mocked(queriesModule.getLatestPayoutState)
      .mockResolvedValue(makePayoutEvent('PENDING_REVIEW'));

    const controller = new LoadedTreasuryController();
    const res = mockResponse();
    const req = {
      params: { entryId: '11' },
      body: { state: 'READY_FOR_EXTERNAL_HANDOFF' },
    } as unknown as AppendStateRequest;

    await controller.appendState(req, res);

    expect(queriesModule.appendPayoutState).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: 'EligibilityBlocked',
        message: expect.stringContaining('Ledger entry is not eligible for payout'),
      }),
    );
  });

  test('appendState blocks manual completion without confirmed payout evidence', async () => {
    jest.mocked(queriesModule.getLedgerEntryById).mockResolvedValue(makeLedgerEntry(11, 'trade-1'));
    jest
      .mocked(queriesModule.getLatestPayoutState)
      .mockResolvedValue(makePayoutEvent('AWAITING_EXTERNAL_CONFIRMATION'));

    const controller = new LoadedTreasuryController();
    const res = mockResponse();
    const req = {
      params: { entryId: '11' },
      body: { state: 'EXTERNAL_EXECUTION_CONFIRMED' },
    } as unknown as AppendStateRequest;

    await controller.appendState(req, res);

    expect(queriesModule.appendPayoutState).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: 'EvidenceRequired',
      }),
    );
  });

  test('exportEntries returns only entries that passed confirmation and reconciliation gates', async () => {
    jest.spyOn(LoadedTreasuryEligibilityService.prototype, 'assessEntries').mockResolvedValue(
      new Map([
        [
          11,
          {
            entryId: 11,
            tradeId: 'trade-11',
            payoutState: 'READY_FOR_EXTERNAL_HANDOFF',
            confirmationStage: 'FINALIZED',
            latestBlockNumber: 120,
            safeBlockNumber: 115,
            finalizedBlockNumber: 110,
            reconciliationStatus: 'CLEAR',
            reconciliationRunKey: 'run-1',
            reconciliationFreshness: 'FRESH',
            reconciliationCompletedAt: new Date('2026-03-31T00:05:00.000Z'),
            staleRunningRunCount: 0,
            reconciliationCoverageToBlock: 1_000_000,
            reconciliationCoverageComplete: true,
            canonicalityState: 'CANONICAL',
            canonicalityDepth: null,
            canonicalityStableBlockNumber: 100,
            eligibleForPayout: true,
            eligibleForExport: true,
            blockedReasons: [],
          },
        ],
        [
          12,
          {
            entryId: 12,
            tradeId: 'trade-12',
            payoutState: 'READY_FOR_EXTERNAL_HANDOFF',
            confirmationStage: 'SAFE',
            latestBlockNumber: 120,
            safeBlockNumber: 115,
            finalizedBlockNumber: 110,
            reconciliationStatus: 'CLEAR',
            reconciliationRunKey: 'run-1',
            reconciliationFreshness: 'FRESH',
            reconciliationCompletedAt: new Date('2026-03-31T00:05:00.000Z'),
            staleRunningRunCount: 0,
            reconciliationCoverageToBlock: 1_000_000,
            reconciliationCoverageComplete: true,
            canonicalityState: 'CANONICAL',
            canonicalityDepth: null,
            canonicalityStableBlockNumber: 100,
            eligibleForPayout: false,
            eligibleForExport: false,
            blockedReasons: ['Entry has not reached Base finalized stage (current stage: SAFE)'],
          },
        ],
      ]),
    );

    jest.mocked(queriesModule.getLedgerEntriesForExport).mockResolvedValue({
      entries: [makeEntry(11), makeEntry(12)],
      hasMore: false,
    });
    jest.mocked(queriesModule.getLedgerExportSnapshot).mockResolvedValue({
      rowCount: 2,
      totalAmountRaw: '84',
      omittedOrderV2: { entryCount: '1', entryAmountRaw: '1004' },
    });

    const controller = new LoadedTreasuryController();
    const res = mockResponse();
    const req = { query: { format: 'json' } } as unknown as ExportEntriesRequest;

    await controller.exportEntries(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          entries: [
            expect.objectContaining({
              id: 11,
              eligibleForExport: true,
              reconciliationFreshness: 'FRESH',
              reconciliationCompletedAt: '2026-03-31T00:05:00.000Z',
            }),
          ],
          // Entry 12 was scanned and rejected by the gates, so the scanned and
          // exported counts must differ for the page to reconcile.
          scannedRowCount: 2,
          exportedRowCount: 1,
          exportedAmountRaw: '42',
          scope: 'V1',
          omittedOrderV2: { entryCount: '1', entryAmountRaw: '1004' },
          snapshot: { rowCount: 2, totalAmountRaw: '84' },
          nextCursor: null,
          complete: true,
        }),
      }),
    );

    const csv = mockResponse();
    await controller.exportEntries(
      { query: { format: 'csv' } } as unknown as ExportEntriesRequest,
      csv,
    );
    expect(csv.setHeader.mock.calls).toEqual(
      expect.arrayContaining([
        ['X-Treasury-Export-Scope', 'V1'],
        ['X-Treasury-Export-Omitted-V2-Count', '1'],
        ['X-Treasury-Export-Omitted-V2-Amount-Raw', '1004'],
      ]),
    );
  });

  test('exportEntries returns a conflict when a completed page contradicts its snapshot', async () => {
    jest
      .spyOn(LoadedTreasuryEligibilityService.prototype, 'assessEntries')
      .mockResolvedValue(new Map());
    jest.mocked(queriesModule.getLedgerEntriesForExport).mockResolvedValue({
      entries: [makeEntry(11)],
      hasMore: false,
    });
    jest.mocked(queriesModule.getLedgerExportSnapshot).mockResolvedValue({
      rowCount: 0,
      totalAmountRaw: '0',
      omittedOrderV2: { entryCount: '1', entryAmountRaw: '1004' },
    });

    const controller = new LoadedTreasuryController();
    const res = mockResponse();
    const req = { query: { format: 'json' } } as unknown as ExportEntriesRequest;

    await controller.exportEntries(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: 'InconsistentExportSnapshot' }),
    );
  });

  test.each(['v1|old', 'v2|old'])(
    'rejects legacy %s continuation before reading the ledger',
    async (cursor) => {
      const controller = new LoadedTreasuryController();
      const res = mockResponse();
      const req = {
        query: { format: 'json', cursor: Buffer.from(cursor).toString('base64url') },
      } as unknown as ExportEntriesRequest;

      await controller.exportEntries(req, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: 'ExportContinuationRequiresSnapshot' }),
      );
      expect(queriesModule.getLedgerEntriesForExport).not.toHaveBeenCalled();
    },
  );

  test.each(['json', 'csv'])(
    'refuses incomplete %s export even when partial delivery is requested',
    async (format) => {
      jest
        .spyOn(LoadedTreasuryEligibilityService.prototype, 'assessEntries')
        .mockResolvedValue(new Map());
      jest.mocked(queriesModule.getLedgerEntriesForExport).mockResolvedValue({
        entries: [makeEntry(11)],
        hasMore: true,
      });
      jest.mocked(queriesModule.getLedgerExportSnapshot).mockResolvedValue({
        rowCount: 2,
        totalAmountRaw: '84',
        omittedOrderV2: { entryCount: '1', entryAmountRaw: '1004' },
      });
      const controller = new LoadedTreasuryController();
      const res = mockResponse();
      const req = { query: { format, allowPartial: 'true' } } as unknown as ExportEntriesRequest;

      await controller.exportEntries(req, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: 'ExportContinuationRequiresSnapshot' }),
      );
      expect(res.send).not.toHaveBeenCalled();
    },
  );

  test('reconciliation control summary exposes upstream freshness and coverage state', async () => {
    jest.spyOn(LoadedReconciliationGateService.prototype, 'summarizeTrades').mockResolvedValue({
      status: 'UNKNOWN',
      freshness: 'FRESH',
      latestCompletedRunKey: 'run-88',
      latestCompletedRunAt: new Date('2026-03-31T00:10:00.000Z'),
      latestCompletedRunAgeSeconds: 300,
      coverageToBlock: 1_000_000,
      coverageComplete: true,
      staleRunningRunCount: 0,
      trackedTradeCount: 12,
      clearTradeCount: 9,
      blockedTradeCount: 1,
      unknownTradeCount: 2,
      driftBlockedTradeCount: 1,
      blockedReasons: ['Trade is not covered by the latest completed reconciliation run'],
    });
    jest
      .mocked(queriesModule.listDistinctLedgerTradeIds)
      .mockResolvedValue(['trade-1', 'trade-2', 'trade-3']);

    const controller = new LoadedTreasuryController();
    const res = mockResponse();

    await controller.getReconciliationControlSummary({} as Request, res);

    expect(queriesModule.listDistinctLedgerTradeIds).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          status: 'UNKNOWN',
          freshness: 'FRESH',
          latestCompletedRunKey: 'run-88',
          latestCompletedRunAt: '2026-03-31T00:10:00.000Z',
          latestCompletedRunAgeSeconds: 300,
          staleRunningRunCount: 0,
          coverageToBlock: 1_000_000,
          coverageComplete: true,
          trackedTradeCount: 12,
          unknownTradeCount: 2,
        }),
      }),
    );
  });
});
