import type { Trade } from '@agroasys/sdk';
import { SDKClient } from '../src/blockchain/sdk-client';

const buyer = `0x${'3'.repeat(40)}`;

function clientReturning(trade: Partial<Trade>): SDKClient {
  return Object.assign(Object.create(SDKClient.prototype) as SDKClient, {
    sdk: { getTrade: jest.fn().mockResolvedValue(trade) },
  });
}

describe('on-chain trade lookup', () => {
  it('reads the first trade of the escrow, which has ID 0', async () => {
    const trade = { tradeId: '0', buyer };
    await expect(clientReturning(trade).getTrade('0')).resolves.toEqual(trade);
  });

  it.each(['0', '7'])('refuses trade %s when the escrow has no such trade', async (tradeId) => {
    const empty = { tradeId: '0', buyer: `0x${'0'.repeat(40)}` };
    await expect(clientReturning(empty).getTrade(tradeId)).rejects.toThrow(
      `Trade ${tradeId} does not exist on-chain`,
    );
  });
});
