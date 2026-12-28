/** SPDX-License-Identifier: Apache-2.0 */
import { id } from 'ethers';
import { encodeOrderCommand, type StoredOrderInstruction } from '../src/core/orderV2/orderCommand';
import { findNonceUser } from '../src/core/orderV2/orderNonceUser';
import { OrderRelayer } from '../src/core/orderV2/orderRelayer';
import { config } from './helpers/settlementRoutesFixture';

const address = (digit: string) => `0x${digit.repeat(40)}`;
const [WANTED, OTHER] = [id('wanted'), id('other')];
const SENDER = { address: address('1'), nonce: 7 };
const ESCROW = address('9');
const instruction = {
  binding: { orderKey: id('order'), escrowAddress: ESCROW, chainId: '31337' },
  action: { type: 'hold_correction', correction: id('issue'), raisedAt: '1' },
} as unknown as StoredOrderInstruction;

/** One node. The block at `minedAt` holds the transaction that used the nonce. */
const node = (change: Record<string, unknown> = {}, user = OTHER, minedAt = 40) => ({
  getNetwork: async () => ({ chainId: BigInt(config.chainId) }),
  getTransactionCount: async (_sender: string, block: number) => (block >= minedAt ? 8 : 7),
  getTransaction: async () => null,
  getTransactionReceipt: async () => null,
  getBlock: async (block: number | string) => {
    const number = block === 'finalized' ? 100 : Number(block);
    return {
      number,
      hash: id(`block ${number}`),
      prefetchedTransactions:
        number === minedAt ? [{ from: SENDER.address, nonce: SENDER.nonce, hash: user }] : [],
    };
  },
  ...change,
});
const observe = (first: object, second: object = first, sender = SENDER) =>
  new OrderRelayer(
    {
      chainId: config.chainId,
      escrowAddress: ESCROW,
      tokenAddress: address('8'),
      codehash: id('code'),
    },
    {} as never,
    {} as never,
    [first, second] as never,
    {} as never,
  ).observe(instruction, WANTED, sender);

describe('what counts as evidence about an order transaction', () => {
  describe('a transaction that no node knows', () => {
    const unresolved = { state: 'absent', replacedBy: null };

    test('is replaced once both nodes show the same other transaction with its nonce', async () => {
      expect(await observe(node())).toEqual({
        state: 'absent',
        replacedBy: { hash: OTHER, blockNumber: 40, blockHash: expect.any(String) },
      });
    });

    test.each([
      ['one node is behind', node({}, OTHER, 101)],
      ['the nodes name different transactions', node({}, id('third'))],
      ['the nodes name different blocks', node({}, OTHER, 41)],
      [
        'the block does not show it',
        node({ getBlock: async () => ({ number: 100, hash: 'x', prefetchedTransactions: [] }) }),
      ],
      [
        'old state is not available',
        node({
          getTransactionCount: async (_: string, at: number) => {
            if (at < 90) throw new Error('missing trie node');
            return 8;
          },
        }),
      ],
    ])('stays open when %s', async (_name, second) => {
      expect(await observe(node(), second)).toEqual(unresolved);
    });

    test('stays open when its history is missing but its own block is there', async () => {
      expect(await observe(node({}, WANTED))).toEqual(unresolved);
    });

    test('finds the first and the newest block', async () => {
      for (const minedAt of [1, 2, 3, 63, 99, 100])
        expect((await findNonceUser(node({}, OTHER, minedAt) as never, SENDER))?.blockNumber).toBe(
          minedAt,
        );
      expect(await findNonceUser(node({}, OTHER, 0) as never, SENDER)).toBeNull();
    });
  });

  describe('a transaction with a receipt', () => {
    const transaction = {
      hash: WANTED,
      from: SENDER.address,
      nonce: SENDER.nonce,
      chainId: BigInt(config.chainId),
      to: ESCROW,
      value: 0n,
      data: encodeOrderCommand(instruction),
    };
    const receipt = {
      hash: WANTED,
      blockNumber: 40,
      blockHash: id('block 40'),
      status: 0,
      logs: [],
    };
    const mined = (receiptChange: object, transactionChange: object = {}) =>
      node({
        getTransaction: async () => ({ ...transaction, ...transactionChange }),
        getTransactionReceipt: async () => ({ ...receipt, ...receiptChange }),
      });

    test('reverted only with an explicit status in both nodes', async () => {
      expect(await observe(mined({}))).toMatchObject({
        state: 'reverted',
        evidence: { transactionHash: WANTED },
      });
      expect(await observe(mined({}), mined({ status: null }))).toEqual({ state: 'pending' });
    });

    test.each([
      ['no status', { status: null }, {}],
      ['the receipt of another transaction', { hash: OTHER }, {}],
      ['another transaction', {}, { hash: OTHER }],
      ['a block that is not canonical', { blockHash: id('fork') }, {}],
      ['a block that is not final', { blockNumber: 101 }, {}],
    ])('proves nothing with %s', async (_name, receiptChange, transactionChange) => {
      expect(await observe(mined(receiptChange, transactionChange))).toEqual({ state: 'pending' });
    });

    test.each([
      ['sender', { from: address('2') }],
      ['nonce', { nonce: 8 }],
      ['chain', { chainId: 1n }],
      ['target', { to: address('3') }],
      ['value', { value: 1n }],
      ['call', { data: '0x' }],
    ])('is refused when it has a different %s, also when it reverted', async (_name, change) => {
      for (const status of [0, 1])
        await expect(observe(mined({ status }, change))).rejects.toThrow('differs from the order');
    });
  });
});
