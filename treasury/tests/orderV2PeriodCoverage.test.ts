/** SPDX-License-Identifier: Apache-2.0 */
jest.mock('../src/config', () => ({
  config: { chainId: 31337, orderEscrowV2: { escrowAddress: '0xescrow' } },
}));
jest.mock('../src/database/queries', () => ({
  hasOrderV2FeeEvents: jest.fn(),
  listIngestionCursorStates: jest.fn(),
  sumOrderV2OutstandingFees: jest.fn(),
}));
jest.mock('../src/core/settlementProvider', () => ({ createSettlementProvider: jest.fn() }));

import { config } from '../src/config';
import {
  findOrderV2ReviewIssues,
  findUnreadOrderV2,
  requiredScopes,
} from '../src/core/orderV2PeriodCoverage';
import { createSettlementProvider } from '../src/core/settlementProvider';
import {
  hasOrderV2FeeEvents,
  listIngestionCursorStates,
  sumOrderV2OutstandingFees,
} from '../src/database/queries';

const END = new Date('2026-12-28T00:00:00.000Z');
const getBlock = jest.fn();
const given = (
  nextBlockNumber: number | null,
  provider: object | null = { getBlock, destroy() {} },
) => {
  const cursors = nextBlockNumber === null ? [] : [{ nextBlockNumber }];
  jest.mocked(listIngestionCursorStates).mockResolvedValue(cursors as never);
  jest.mocked(createSettlementProvider).mockReturnValue(provider as never);
};

describe('whether Treasury read order escrow V2 past the end of a period', () => {
  beforeEach(() => {
    getBlock.mockReset().mockResolvedValue({ timestamp: END.getTime() / 1000 + 1 });
  });

  it('asks for the last block below the cursor', async () => {
    given(100);
    expect(await findUnreadOrderV2(END)).toBeNull();
    expect(getBlock).toHaveBeenCalledWith(99);
  });

  it('does not know without a cursor, a provider or a block', async () => {
    given(null);
    expect(await findUnreadOrderV2(END)).toEqual({
      reason: expect.stringMatching(/not read any block/),
      isOutage: false,
    });
    given(0);
    expect(await findUnreadOrderV2(END)).toEqual({
      reason: expect.stringMatching(/not read any block/),
      isOutage: false,
    });
    given(100, null);
    expect(await findUnreadOrderV2(END)).toEqual({
      reason: expect.stringMatching(/cannot say/),
      isOutage: true,
    });
    given(100);
    getBlock.mockResolvedValue(null);
    expect(await findUnreadOrderV2(END)).toEqual({
      reason: expect.stringMatching(/cannot say/),
      isOutage: true,
    });
  });

  it('does not know when the provider fails, and does not repeat its message', async () => {
    given(100);
    getBlock.mockRejectedValue(new Error('https://rpc.example.test/v2/key'));
    const unread = await findUnreadOrderV2(END);
    expect(unread).toEqual({ reason: expect.stringMatching(/cannot say/), isOutage: true });
    expect(unread?.reason).not.toContain('key');
  });

  it('still counts version 2 when its settings are gone but its money was recorded', async () => {
    const { orderEscrowV2 } = config;
    config.orderEscrowV2 = null;
    jest.mocked(hasOrderV2FeeEvents).mockResolvedValue(true);
    expect(await requiredScopes()).toEqual(['V1', 'V2']);
    expect(await findUnreadOrderV2(END)).toEqual({
      reason: expect.stringMatching(/not configured/),
      isOutage: false,
    });
    jest.mocked(hasOrderV2FeeEvents).mockResolvedValue(false);
    expect(await requiredScopes()).toEqual(['V1']);
    config.orderEscrowV2 = orderEscrowV2;
  });
});

describe('what the signed review says against closing a period', () => {
  const AFTER_END = new Date(END.getTime() + 1000).toISOString();
  const issues = async ({ manifest = {}, blockedReasons = [] as string[], readTo = 100 } = {}) => {
    given(readTo + 1);
    jest.mocked(sumOrderV2OutstandingFees).mockResolvedValue(1_004n);
    const found = await findOrderV2ReviewIssues(END, async () => ({
      runKey: 'run',
      manifest: {
        checkpoint: { number: 100, hash: '0xhash' },
        checkpointAt: AFTER_END,
        treasuryAccrued: '1004',
        fundingExport: { exportId: 'export', cutoff: AFTER_END },
        ...manifest,
      } as never,
      completedAt: END,
      freshness: 'FRESH',
      staleRunningRunCount: 0,
      blockedReasons,
    }));
    return found.map(({ code, details }) => [code, details]);
  };

  it('has nothing against it when the escrow holds exactly the recorded fees', async () => {
    expect(await issues()).toEqual([]);
    expect(sumOrderV2OutstandingFees).toHaveBeenCalledWith(
      { chainId: 31337, escrowAddress: '0xescrow' },
      100,
    );
  });

  it.each([
    ['one unit less', '1003'],
    ['one unit more, as when Treasury never recorded a fee', '1005'],
    ['no total', undefined],
  ])('refuses %s', async (_, treasuryAccrued) => {
    expect(await issues({ manifest: { treasuryAccrued } })).toEqual([
      [
        'ORDER_V2_FEES_DIFFER',
        expect.objectContaining({ reviewedAmountRaw: treasuryAccrued, recordedAmountRaw: '1004' }),
      ],
    ]);
  });

  it.each([
    ['a run that cannot be relied on', { blockedReasons: ['old'] }, 'ORDER_V2_REVIEW_UNAVAILABLE'],
    [
      'a run that ends with the period',
      { manifest: { checkpointAt: END.toISOString() } },
      'ORDER_V2_REVIEW_BEFORE_PERIOD_END',
    ],
    [
      'a run without a block time',
      { manifest: { checkpointAt: undefined } },
      'ORDER_V2_REVIEW_BEFORE_PERIOD_END',
    ],
    [
      'a funding export that ends with the period, under a later block',
      { manifest: { fundingExport: { exportId: 'export', cutoff: END.toISOString() } } },
      'ORDER_V2_REVIEW_BEFORE_PERIOD_END',
    ],
    ['books that end before the review', { readTo: 99 }, 'ORDER_V2_REVIEW_AHEAD_OF_BOOKS'],
  ])('refuses %s', async (_, given, code) => {
    expect((await issues(given)).map(([found]) => found)).toEqual([code]);
  });
});
