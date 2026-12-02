/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { createInMemoryComplianceStore } from '../src/core/complianceStore';
import { TradeReadService } from '../src/core/tradeReadService';

function rawTrade(id: string) {
  return {
    tradeId: id,
    buyer: 'buyer@example.test',
    supplier: 'supplier@example.test',
    status: 'LOCKED',
    paused: true,
    totalAmountLocked: '9007199254740993000001',
    logisticsAmount: '0',
    platformFeesAmount: '0',
    platformFeeNetAmount: '0',
    settlementSupportFeeAmount: '0',
    ricardianHash: 'hash',
    createdAt: '2026-12-02T00:00:00Z',
    events: [],
  };
}

describe('bounded trade registry reads', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('pushes search, status, exact numeric ordering and lookahead into one owner query', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          overviewSnapshotById: {
            lastIndexedAt: '2026-12-02T00:00:00Z',
            lastProcessedBlock: '100',
            lastTradeEventAt: null,
          },
          trades: [rawTrade('T-300'), rawTrade('T-301'), rawTrade('T-302')],
        },
      }),
    } as Response);
    const service = new TradeReadService(
      'http://127.0.0.1:4350/graphql',
      5000,
      createInMemoryComplianceStore([]),
    );
    // Keep this regression runnable against the original two-argument reader.
    const list = service.listTradesSnapshot.bind(service) as (
      limit: number,
      offset: number,
      query: { search: string; status: string; sort: string },
    ) => Promise<unknown>;
    const snapshot = await list(2, 300, {
      search: '  BUYER  ',
      status: 'PAUSED',
      sort: 'AMOUNT_DESC',
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const request = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(request.variables).toEqual({
      limit: 3,
      offset: 300,
      orderBy: ['totalAmountLocked_DESC', 'tradeId_ASC'],
      where: {
        AND: [
          {
            OR: [
              { tradeId_containsInsensitive: 'BUYER' },
              { buyer_containsInsensitive: 'BUYER' },
              { supplier_containsInsensitive: 'BUYER' },
            ],
          },
          { paused_eq: true },
        ],
      },
    });
    expect(request.query).toMatch(
      /events\(orderBy: \[timestamp_DESC, blockNumber_DESC, transactionIndex_DESC, logIndex_DESC, id_DESC\], limit: 20\)/,
    );
    expect(snapshot).toMatchObject({
      items: [
        { id: 'T-300', paused: true },
        { id: 'T-301', paused: true },
      ],
      pagination: { limit: 2, offset: 300, hasMore: true, nextOffset: 302 },
    });
  });
  test('does not collapse distinct owner events sharing a transaction and timestamp', async () => {
    const event = {
      eventName: 'RelayedActionExecuted',
      timestamp: '2026-12-02T00:00:00Z',
      txHash: '0x' + 'a'.repeat(64),
    };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          overviewSnapshotById: {
            lastIndexedAt: '2026-12-02T00:00:00Z',
            lastProcessedBlock: '100',
            lastTradeEventAt: null,
          },
          trades: [
            {
              ...rawTrade('T-300'),
              events: [
                { ...event, relayedUser: 'alice' },
                { ...event, relayedUser: 'bob' },
              ],
            },
          ],
        },
      }),
    } as Response);
    const service = new TradeReadService(
      'http://127.0.0.1:4350/graphql',
      5000,
      createInMemoryComplianceStore([]),
    );
    const detail = await service.getTradeSnapshot('T-300');
    expect(detail.item?.timeline).toHaveLength(2);
    expect(detail.item?.timeline[0].detail).toContain('alice');
    expect(detail.item?.timeline[1].detail).toContain('bob');
  });
});
