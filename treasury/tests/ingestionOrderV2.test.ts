const mockGetIngestionWatermark = jest.fn();
const mockSetIngestionWatermark = jest.fn();
const mockReadOrderV2Cursor = jest.fn();
const mockAdvanceOrderV2Cursor = jest.fn();

jest.mock('../src/database/queries', () => ({
  getIngestionWatermark: mockGetIngestionWatermark,
  setIngestionWatermark: mockSetIngestionWatermark,
  readOrderV2Cursor: mockReadOrderV2Cursor,
  advanceOrderV2Cursor: mockAdvanceOrderV2Cursor,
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
import { TreasuryIngestionService, type OrderV2Accounting } from '../src/core/ingestion';
import { attachIndexer, chainReader, FINALIZED_BLOCK } from './helpers/ingestion';

/** Version 2 has its own indexer and cursor, and Treasury may not call its evidence complete without it. */
describe('TreasuryIngestionService with Order Escrow V2', () => {
  const STARTED = { blockNumber: 210, orphanedFees: 1 };
  const ingest = jest.fn();
  const fetchProcessedBlock = jest.fn();

  beforeEach(() => {
    jest.resetAllMocks();
    mockGetIngestionWatermark.mockResolvedValue(0);
    mockReadOrderV2Cursor.mockResolvedValue(STARTED);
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
    makeV2Service({ indexer: { fetchProcessedBlock }, ingestion: { ingest } });

  it('reads from its own cursor to its own indexer, and bounds what the run claims', async () => {
    fetchProcessedBlock.mockResolvedValue(300);
    const result = await configured().ingestOnce();

    expect(ingest).toHaveBeenCalledWith(210, 300);
    expect(mockSetIngestionWatermark.mock.calls).toEqual([
      [FINALIZED_BLOCK + 1, 'trade_events', FINALIZED_BLOCK],
      [FINALIZED_BLOCK + 1, 'claim_events', FINALIZED_BLOCK],
    ]);
    expect(mockAdvanceOrderV2Cursor.mock.calls).toEqual([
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

  it('never reads past the finalized block', async () => {
    fetchProcessedBlock.mockResolvedValue(FINALIZED_BLOCK + 50);
    await configured().ingestOnce();
    expect(ingest).toHaveBeenCalledWith(210, FINALIZED_BLOCK);
  });

  it('does not call the window exhausted while version 2 has more to read', async () => {
    fetchProcessedBlock.mockResolvedValue(300);
    ingest.mockResolvedValue({ fetched: 100, inserted: 100, nextBlockNumber: 250 });
    expect(await configured().ingestOnce()).toMatchObject({
      windowExhausted: false,
      ingestedThroughBlockNumber: 249,
    });
  });

  it.each([
    ['its indexer reports no progress', () => fetchProcessedBlock.mockResolvedValue(null)],
    [
      'an event cannot be proven',
      () => {
        fetchProcessedBlock.mockResolvedValue(300);
        ingest.mockRejectedValue(new Error('not proven'));
      },
    ],
  ])(
    'fails the run and keeps its cursor when %s, after version 1 is stored',
    async (_, arrange) => {
      arrange();
      await expect(configured().ingestOnce()).rejects.toThrow();
      expect(mockSetIngestionWatermark.mock.calls.map(([, cursor]) => cursor)).toEqual([
        'trade_events',
        'claim_events',
      ]);
      expect(mockAdvanceOrderV2Cursor).not.toHaveBeenCalled();
    },
  );

  it('changes nothing for version 1 while version 2 is not configured', async () => {
    const result = await makeV2Service(null).ingestOnce();
    expect(result).toMatchObject({
      nextOrderV2BlockNumber: null,
      ingestedThroughBlockNumber: FINALIZED_BLOCK,
      windowExhausted: true,
    });
    expect(mockSetIngestionWatermark).toHaveBeenCalledTimes(2);
    expect(mockAdvanceOrderV2Cursor).not.toHaveBeenCalled();
  });
});
