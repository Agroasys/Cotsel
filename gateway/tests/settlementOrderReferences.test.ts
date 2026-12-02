/** SPDX-License-Identifier: Apache-2.0 */
import { createInMemorySettlementStore } from '../src/core/settlementStore';

export const orderHandoff = (id: string, metadata: Record<string, unknown>) => ({
  platformId: 'agroasys',
  platformHandoffId: `handoff-${id}`,
  tradeId: id,
  phase: 'lock',
  settlementChannel: 'cotsel_escrow',
  displayCurrency: 'USD',
  displayAmount: '1.00',
  assetSymbol: 'USDC',
  assetAmount: '1.000000',
  requestId: `request-${id}`,
  metadata,
});

describe('allowlisted upstream order references', () => {
  test('normalizes owner references without exposing other handoff metadata', async () => {
    const store = createInMemorySettlementStore();
    await store.createHandoff(
      orderHandoff('1', { orderId: 42, orderReference: ' AG-42 ', providerSecret: 'hidden' }),
    );
    const record = (await store.getTradeSettlementProjectionMap(['1'])).get('1');
    expect(record).toMatchObject({ upstreamOrderId: '42', upstreamOrderReference: 'AG-42' });
    expect(record).not.toHaveProperty('metadata');
    expect(JSON.stringify(record)).not.toContain('hidden');
  });

  test('keeps unsafe or missing references explicitly absent', async () => {
    const store = createInMemorySettlementStore();
    const invalid = [
      {},
      { orderId: Number.MAX_SAFE_INTEGER + 1, orderReference: 'x'.repeat(201) },
      { orderId: '../another-order', orderReference: 'AG\u0000-42' },
      { orderId: { id: 42 }, orderReference: ['AG-42'] },
    ];
    for (const [index, metadata] of invalid.entries()) {
      await store.createHandoff(orderHandoff(String(index), metadata));
    }
    const records = await store.getTradeSettlementProjectionMap(['0', '1', '2', '3']);
    expect([...records.values()]).toHaveLength(4);
    for (const record of records.values()) {
      expect(record).toMatchObject({ upstreamOrderId: null, upstreamOrderReference: null });
    }
  });
});
