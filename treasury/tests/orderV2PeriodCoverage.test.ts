/** SPDX-License-Identifier: Apache-2.0 */
jest.mock('../src/config', () => ({ config: { orderEscrowV2: {} } }));
jest.mock('../src/database/queries', () => ({ listIngestionCursorStates: jest.fn() }));
jest.mock('../src/core/ingestion', () => ({ ORDER_V2_FEE_CURSOR: 'order_v2_fee_events' }));
jest.mock('../src/core/settlementProvider', () => ({ createSettlementProvider: jest.fn() }));

import { config } from '../src/config';
import { findUnreadOrderV2Period } from '../src/core/orderV2PeriodCoverage';
import { createSettlementProvider } from '../src/core/settlementProvider';
import { listIngestionCursorStates } from '../src/database/queries';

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
    expect(await findUnreadOrderV2Period(END)).toBeNull();
    expect(getBlock).toHaveBeenCalledWith(99);
  });

  it('does not know without a cursor, a provider or a block', async () => {
    given(null);
    expect(await findUnreadOrderV2Period(END)).toMatch(/not read any block/);
    given(0);
    expect(await findUnreadOrderV2Period(END)).toMatch(/not read any block/);
    given(100, null);
    expect(await findUnreadOrderV2Period(END)).toMatch(/cannot say/);
    given(100);
    getBlock.mockResolvedValue(null);
    expect(await findUnreadOrderV2Period(END)).toMatch(/cannot say/);
  });

  it('does not know when the provider fails, and does not repeat its message', async () => {
    given(100);
    getBlock.mockRejectedValue(new Error('https://rpc.example.test/v2/key'));
    const reason = await findUnreadOrderV2Period(END);
    expect(reason).toMatch(/cannot say/);
    expect(reason).not.toContain('key');
  });

  it('asks nothing while version 2 is not configured', async () => {
    const { orderEscrowV2 } = config;
    config.orderEscrowV2 = null;
    jest.mocked(listIngestionCursorStates).mockClear();
    expect(await findUnreadOrderV2Period(END)).toBeNull();
    expect(listIngestionCursorStates).not.toHaveBeenCalled();
    config.orderEscrowV2 = orderEscrowV2;
  });
});
