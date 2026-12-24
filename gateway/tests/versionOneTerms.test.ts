/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../src/errors';
import { GaslessSettlementExecutionService } from '../src/core/gaslessSettlementExecutionService';
import { createVersionOneTermsCheck } from '../src/core/versionOneTerms';

const hash = 'ab'.repeat(32);
const trade = { ricardianHash: `0x${hash}`, sourceApiKeyId: 'platform-main' };
const handoff = { ...trade, metadata: { orderId: 42 } };
const getUntenantedReference = async () => {
  throw new GatewayError(404, 'NOT_FOUND', 'unknown');
};
const check = (document: unknown, storedHash = hash) => {
  // The service stores and returns the canonical document as text.
  const canonicalJson = typeof document === 'string' ? document : JSON.stringify(document);
  const getDocument = jest.fn(async () => ({ hash: storedHash, canonicalJson }) as never);
  return { getDocument, run: createVersionOneTermsCheck({ getDocument, getUntenantedReference }) };
};

describe('version 1 trade terms', () => {
  it('admits registered terms without verified fulfillment', async () => {
    const { getDocument, run } = check({ terms: { price: '1' } });
    await expect(run(trade, handoff)).resolves.toBeUndefined();
    expect(getDocument).toHaveBeenCalledWith(hash, 'platform-main');
  });

  it.each([{ settlementPolicy: { protocol: 'order_v2' } }, { version: 1 }, null])(
    'refuses verified fulfillment terms (%j)',
    async (fulfillment_verification) => {
      await expect(
        check({ terms: { fulfillment_verification } }).run(trade, handoff),
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { reason: 'order_escrow_required' },
      });
    },
  );

  it('refuses terms it cannot read, match or attribute', async () => {
    await expect(check({}).run(trade, handoff)).rejects.toThrow('could not be verified');
    await expect(check('not json').run(trade, handoff)).rejects.toThrow('could not be verified');
    await expect(check({ terms: {} }, 'cd'.repeat(32)).run(trade, handoff)).rejects.toThrow(
      'could not be verified',
    );
    await expect(
      check({ terms: {} }).run({ ...trade, sourceApiKeyId: null }, handoff),
    ).rejects.toThrow('no owning service identity');
  });

  it('refuses when the terms are unknown or the service is down', async () => {
    for (const status of [404, 502] as const) {
      const run = createVersionOneTermsCheck({
        getDocument: jest.fn(async () => {
          throw new GatewayError(status, 'NOT_FOUND', 'unavailable');
        }),
        getUntenantedReference,
      });
      await expect(run(trade, handoff)).rejects.toMatchObject({ statusCode: status });
    }
  });

  it('stops create-trade before it records, simulates or broadcasts anything', async () => {
    const untouched = new Proxy(
      {},
      {
        get: (_target, name) => {
          throw new Error(`Unexpected use of ${String(name)}`);
        },
      },
    ) as never;
    const service = new GaslessSettlementExecutionService(untouched, untouched, untouched, {
      chainId: 31337,
      escrowAddress: '0x1111111111111111111111111111111111111111',
      usdcAddress: '0x2222222222222222222222222222222222222222',
      requestMaxTtlSeconds: 900,
      requireVersionOneTerms: check({ terms: { fulfillment_verification: {} } }).run,
    });
    await expect(service.executeCreateTrade(trade as never)).rejects.toMatchObject({
      details: { reason: 'order_escrow_required' },
    });
  });

  describe('for terms registered before owners were recorded', () => {
    const reference = {
      hash,
      documentRef: 'agroasys-order:42:terms:3',
      termKeys: ['price', 'quantity'],
    };
    const legacy = (change: Partial<typeof reference> = {}, owner = 'platform-main') =>
      createVersionOneTermsCheck(
        {
          getDocument: getUntenantedReference,
          getUntenantedReference: async () => ({ ...reference, ...change }),
        },
        new Map([[owner, ['untenanted']]]),
      );

    it('accepts them when the caller holds a handoff for the same order and hash', async () => {
      await expect(legacy()(trade, handoff)).resolves.toBeUndefined();
    });

    it('refuses a service the operator did not name, even with matching claims of its own', async () => {
      await expect(legacy({}, 'platform-other')(trade, handoff)).rejects.toMatchObject({
        statusCode: 409,
        details: { reason: 'legacy_terms_unattributed' },
      });
    });

    it('still sends verified fulfillment terms to the order escrow', async () => {
      await expect(
        legacy({ termKeys: ['fulfillment_verification'] })(trade, handoff),
      ).rejects.toMatchObject({ details: { reason: 'order_escrow_required' } });
    });

    it.each([
      ['another order', {}, { ...handoff, metadata: { orderId: 43 } }],
      ['no order', {}, { ...handoff, metadata: {} }],
      ['another service', {}, { ...handoff, sourceApiKeyId: 'platform-other' }],
      ['another hash', {}, { ...handoff, ricardianHash: `0x${'cd'.repeat(32)}` }],
      ['no handoff', {}, null],
      ['a longer order number', { documentRef: 'agroasys-order:421:terms:3' }, handoff],
      ['an unknown document name', { documentRef: 'doc://trade-42' }, handoff],
    ])('leaves them for reconciliation with %s', async (_case, change, record) => {
      await expect(legacy(change)(trade, record as never)).rejects.toMatchObject({
        statusCode: 409,
        details: { reason: 'legacy_terms_unattributed' },
      });
    });
  });
});
