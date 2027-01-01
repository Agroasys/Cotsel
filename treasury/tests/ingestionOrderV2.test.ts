const mockReadIngestionCursor = jest.fn();
const mockAdvanceIngestionCursor = jest.fn();

jest.mock('../src/database/queries', () => ({
  readIngestionCursor: mockReadIngestionCursor,
  advanceIngestionCursor: mockAdvanceIngestionCursor,
}));

process.env.PORT = process.env.PORT || '3001';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '5432';
process.env.DB_NAME = process.env.DB_NAME || 'treasury';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres';
process.env.INDEXER_GRAPHQL_URL =
  process.env.INDEXER_GRAPHQL_URL || 'http://localhost:3000/graphql';

import { ChainCanonicalityVerifier } from '../src/core/chainCanonicality';
import { TreasuryIngestionService } from '../src/core/ingestion';
import { type OrderV2Accounting } from '../src/core/orderV2Accounting';
import { attachIndexer, chainReader, FINALIZED_BLOCK } from './helpers/ingestion';

/** Version 2 has its own indexer, cursor and run. Nothing it does touches the cursors of version 1. */
describe('TreasuryIngestionService with Order Escrow V2', () => {
  const STARTED = { blockNumber: 210, losses: 1 };
  const ingest = jest.fn();
  const orphanMovedEvents = jest.fn();
  const orphanEveryMovedEvent = jest.fn();
  const fetchProcessedBlock = jest.fn();

  beforeEach(() => {
    jest.resetAllMocks();
    mockReadIngestionCursor.mockResolvedValue(STARTED);
    orphanEveryMovedEvent.mockResolvedValue(undefined);
    ingest.mockImplementation(async (_from: number, to: number) => ({
      fetched: 3,
      inserted: 2,
      nextBlockNumber: to + 1,
    }));
  });

  function makeV2Service(orderV2: OrderV2Accounting | null) {
    const service = new TreasuryIngestionService({
      verifier: new ChainCanonicalityVerifier({ provider: chainReader() }),
      orderV2,
    });
    attachIndexer(service, jest.fn().mockResolvedValue([]));
    return service;
  }
  const configured = () =>
    makeV2Service({
      indexer: { fetchProcessedBlock },
      ingestion: { ingest, orphanMovedEvents, orphanEveryMovedEvent },
    });

  it('reads only its own cursor, up to its own indexer', async () => {
    fetchProcessedBlock.mockResolvedValue(300);
    const result = await configured().ingestOnce('V2');

    expect(ingest).toHaveBeenCalledWith(210, 300);
    expect(mockAdvanceIngestionCursor.mock.calls).toEqual([
      ['order_v2_fee_events', STARTED, 301, 300],
    ]);
    expect(result).toMatchObject({
      fetched: 3,
      inserted: 2,
      nextOrderV2BlockNumber: 301,
      ingestedThroughBlockNumber: 300,
      windowExhausted: true,
    });
  });

  it('looks for a reorganized chain before it reads its cursor, and again before it saves it', async () => {
    const steps: string[] = [];
    fetchProcessedBlock.mockResolvedValue(300);
    orphanMovedEvents.mockImplementation(async () => steps.push('check'));
    mockReadIngestionCursor.mockImplementation(async () => {
      steps.push('cursor');
      return STARTED;
    });
    mockAdvanceIngestionCursor.mockImplementation(async () => void steps.push('save'));
    await configured().ingestOnce('V2');
    expect(steps).toEqual(['check', 'cursor', 'check', 'save']);
  });

  it('never reads past the finalized block', async () => {
    fetchProcessedBlock.mockResolvedValue(FINALIZED_BLOCK + 50);
    await configured().ingestOnce('V2');
    expect(ingest).toHaveBeenCalledWith(210, FINALIZED_BLOCK);
  });

  it('does not call the window exhausted while version 2 has more to read', async () => {
    fetchProcessedBlock.mockResolvedValue(300);
    ingest.mockResolvedValue({ fetched: 100, inserted: 100, nextBlockNumber: 250 });
    expect(await configured().ingestOnce('V2')).toMatchObject({
      windowExhausted: false,
      ingestedThroughBlockNumber: 249,
    });
  });

  it('refuses, and keeps its cursor, while its indexer reports no progress', async () => {
    fetchProcessedBlock.mockResolvedValue(null);
    expect(await configured().ingestOnce('V2')).toMatchObject({
      blockedReason: expect.stringContaining('Order escrow V2 indexer'),
      nextOrderV2BlockNumber: 210,
      ingestedThroughBlockNumber: null,
    });
    expect(ingest).not.toHaveBeenCalled();
    expect(mockAdvanceIngestionCursor).not.toHaveBeenCalled();
  });

  it('fails, and keeps its cursor, when an event cannot be proven', async () => {
    fetchProcessedBlock.mockResolvedValue(300);
    ingest.mockRejectedValue(new Error('not proven'));
    await expect(configured().ingestOnce('V2')).rejects.toThrow('not proven');
    expect(mockAdvanceIngestionCursor).not.toHaveBeenCalled();
    expect(orphanEveryMovedEvent).toHaveBeenCalledTimes(1);

    // The first error says what is wrong, also when the check after it fails as well.
    orphanEveryMovedEvent.mockRejectedValue(new Error('no answer'));
    await expect(configured().ingestOnce('V2')).rejects.toThrow('not proven');
  });

  it('needs the finalized block, as version 1 does', async () => {
    const service = new TreasuryIngestionService({
      verifier: new ChainCanonicalityVerifier({ provider: null }),
      orderV2: {
        indexer: { fetchProcessedBlock },
        ingestion: { ingest, orphanMovedEvents, orphanEveryMovedEvent },
      },
    });
    for (const scope of ['V1', 'V2'] as const)
      expect((await service.ingestOnce(scope)).blockedReason).toContain('finalized head');
    expect(ingest).not.toHaveBeenCalled();
  });

  it('is not read by a version 1 run', async () => {
    expect(await configured().ingestOnce('V1')).toMatchObject({
      nextOrderV2BlockNumber: null,
      ingestedThroughBlockNumber: FINALIZED_BLOCK,
      windowExhausted: true,
    });
    expect(mockAdvanceIngestionCursor.mock.calls.map(([cursor]) => cursor)).toEqual([
      'trade_events',
      'claim_events',
    ]);
    expect(fetchProcessedBlock).not.toHaveBeenCalled();
  });

  it('cannot be read while it is not configured', async () => {
    await expect(makeV2Service(null).ingestOnce('V2')).rejects.toThrow('not configured');
  });
});
