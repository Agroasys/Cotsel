/** SPDX-License-Identifier: Apache-2.0 */
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';

const describePostgres = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;

describePostgres('upstream order projection through the migrated runtime database', () => {
  jest.setTimeout(120_000);
  test('reads only allowlisted references with runtime privileges and preserves legacy nulls', async () => {
    const db = await createUserActionEnginePostgres();
    try {
      const store = createPostgresSettlementStore(db.runtime);
      for (const [index, metadata] of [
        { orderId: 42, orderReference: 'AG-42', privateProviderToken: 'hidden' },
        {},
      ].entries()) {
        await store.createHandoff({
          platformId: 'agroasys',
          platformHandoffId: `h-${index}`,
          tradeId: String(index),
          phase: 'lock',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: '1.00',
          assetSymbol: 'USDC',
          assetAmount: '1.000000',
          metadata,
          requestId: `req-${index}`,
        });
      }
      const records = await store.getTradeSettlementProjectionMap(['0', '1']);
      expect(records.get('0')).toMatchObject({
        upstreamOrderId: '42',
        upstreamOrderReference: 'AG-42',
      });
      expect(records.get('1')).toMatchObject({
        upstreamOrderId: null,
        upstreamOrderReference: null,
      });
      expect(JSON.stringify([...records.values()])).not.toContain('hidden');
      expect(records.get('0')).not.toHaveProperty('metadata');
    } finally {
      await db.close();
    }
  });
});
