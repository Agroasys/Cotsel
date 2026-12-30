/** SPDX-License-Identifier: Apache-2.0 */
import { id, type ParamType, ZeroAddress, ZeroHash } from 'ethers';
import { AgroasysEscrow__factory, OrderEscrowV2__factory } from '../src/index';
import { investigateSignerAttempt, type SignerAttempt } from '../src/signerIncident';
import { reportSignerIncidents } from '../src/signerIncidentReport';

const order = OrderEscrowV2__factory.createInterface();
const roles = AgroasysEscrow__factory.createInterface();
const address = (digit: string) => `0x${digit.repeat(40)}`;
const [SIGNER, ESCROW, GOVERNANCE] = [address('1'), address('9'), address('7')];
const HASH = id('original');
const FINAL = 100;

const attempt = (change: Partial<SignerAttempt> = {}): SignerAttempt => ({
  chainId: 1,
  escrowAddress: ESCROW,
  orderKey: id('order'),
  role: 'relayer',
  signerAddress: SIGNER,
  nonce: 7,
  transactionHash: null,
  callData: '0x1234',
  ...change,
});

/** One node. With `minedAt`, the original transaction is in that block. */
function node(given: {
  chainId?: number;
  final?: number;
  minedAt?: number;
  allowed?: boolean;
  remaining?: bigint;
  keepsState?: boolean;
  fails?: Error;
}) {
  const { chainId = 1, final = FINAL, minedAt, allowed = true, remaining = 5n } = given;
  const struct = order.getFunction('getTrade').outputs[0]!.components!;
  const empty = ({ name, type, components }: ParamType): unknown =>
    name === 'remaining'
      ? remaining
      : components
        ? components.map(empty)
        : type === 'address'
          ? ZeroAddress
          : type.startsWith('bytes')
            ? ZeroHash
            : type === 'bool'
              ? false
              : 0;
  const trade = struct.map(empty);
  return {
    getNetwork: async () => {
      if (given.fails) throw given.fails;
      return { chainId: BigInt(chainId) };
    },
    getBlock: async (block: number | string) => {
      const number = block === 'finalized' ? final : Number(block);
      return {
        number,
        hash: id(`block ${number}`),
        prefetchedTransactions: number === minedAt ? [{ from: SIGNER, nonce: 7, hash: HASH }] : [],
      };
    },
    getTransactionCount: async (_signer: string, block: number) => {
      if (given.keepsState === false && block < FINAL) throw new Error('state is not available');
      return minedAt !== undefined && block >= minedAt ? 8 : 7;
    },
    getTransactionReceipt: async (hash: string) =>
      minedAt !== undefined && hash === HASH
        ? { hash, blockNumber: minedAt, blockHash: id(`block ${minedAt}`), status: 1 }
        : null,
    getTransaction: async (hash: string) => ({ hash, from: SIGNER, to: ESCROW, data: '0x1234' }),
    call: async ({ data }: { data: string }) => {
      const name = (order.parseTransaction({ data }) ?? roles.parseTransaction({ data }))?.name;
      if (name === 'getTrade') return order.encodeFunctionResult('getTrade', [trade]);
      if (name === 'governanceSource')
        return order.encodeFunctionResult('governanceSource', [GOVERNANCE]);
      if (name === 'isRelayer') return roles.encodeFunctionResult('isRelayer', [allowed]);
      return roles.encodeFunctionResult('oracleAddress', [allowed ? SIGNER : GOVERNANCE]);
    },
  } as never;
}
const investigate = (first: never, second: never = first, change: Partial<SignerAttempt> = {}) =>
  investigateSignerAttempt([first, second], attempt(change));

describe('what two nodes prove about an unclear signer transaction', () => {
  test.each(['relayer', 'oracle'] as const)('a removed %s cannot run its bytes', async (role) => {
    expect(await investigate(node({ allowed: false }), undefined, { role })).toMatchObject({
      finding: 'SIGNER_REMOVED',
      originalCanRun: false,
    });
    expect(await investigate(node({}), undefined, { role })).toMatchObject({
      finding: 'NOT_CLEAR',
      originalCanRun: true,
    });
  });

  test('a removed signer proves nothing without the nonce, because the payment may have run before', async () => {
    const paid = node({ allowed: false, remaining: 0n, minedAt: 40 });
    expect(await investigate(paid, undefined, { nonce: null })).toMatchObject({
      finding: 'NOT_CLEAR',
      originalCanRun: null,
      missing: 'The nonce of the original is not recorded',
      observation: { order: { remaining: '0' } },
    });
  });

  test('a stored hash is enough for a node that no longer has the older state', async () => {
    const pruned = node({ minedAt: 40, keepsState: false });
    expect(await investigate(pruned, undefined, { transactionHash: HASH })).toMatchObject({
      finding: 'ORIGINAL_SUCCEEDED',
    });
    expect(await investigate(pruned)).toMatchObject({ finding: 'NOT_CLEAR', originalCanRun: null });
  });

  test('a mined transaction only waits for finality', async () => {
    expect(
      await investigate(node({ minedAt: FINAL + 1 }), undefined, { transactionHash: HASH }),
    ).toMatchObject({
      finding: 'NOT_CLEAR',
      originalCanRun: true,
      missing: 'The original is mined, but not final',
      proposal: expect.stringContaining('Wait until the transaction is final'),
    });
  });

  test('the nodes are compared at a block that both call final', async () => {
    expect(
      await investigate(node({ minedAt: 40 }), node({ minedAt: 40, final: 90 })),
    ).toMatchObject({ finding: 'ORIGINAL_SUCCEEDED', finalBlock: { number: 90 } });
    expect(
      await investigate(node({ minedAt: 95 }), node({ minedAt: 95, final: 90 })),
    ).toMatchObject({ finding: 'NOT_CLEAR' });
  });

  test.each([
    ['they disagree', node({ minedAt: 40 }), node({})],
    ['one is on another chain', node({ minedAt: 40 }), node({ minedAt: 40, chainId: 2 })],
    [
      'one fails',
      node({ minedAt: 40 }),
      node({ fails: new Error('https://node.example/v2/secret-key') }),
    ],
  ])('nothing is clear when %s', async (_name, first, second) => {
    const evidence = await investigate(first, second);
    expect(evidence).toMatchObject({
      finding: 'NOT_CLEAR',
      originalCanRun: null,
      observation: null,
    });
    expect(JSON.stringify(evidence)).not.toContain('secret-key');
  });

  test('one node alone proves nothing', async () => {
    expect(await investigateSignerAttempt([node({ minedAt: 40 })], attempt())).toMatchObject({
      finding: 'NOT_CLEAR',
      missing: 'Two independent nodes are needed',
    });
  });

  test('the report leaves out the call and keeps the signer stopped while anything is open', async () => {
    const run = (witness: never, waits: boolean) =>
      reportSignerIncidents({
        witnesses: [witness, witness],
        rows: ['readable', 'broken'],
        recordOf: (row) => row,
        read: (record) => {
          if (record === 'broken') throw new Error('broken');
          return {
            ...{ record, requestId: 'r', intentDigest: 'd', action: 'a', state: 's', since: 't' },
            attempt: attempt(),
          };
        },
        waitsForOwnTransaction: () => waits,
        isRecorded: async () => false,
        version1: [],
      });
    const open = await run(node({}), false);
    expect(open).toMatchObject({ unreadable: ['broken'], incidents: [{ stopsSigner: true }] });
    expect(open.incidents[0]!.attempt).not.toHaveProperty('callData');
    expect((await run(node({ minedAt: 40 }), false)).incidents[0]!.stopsSigner).toBe(false);
    expect((await run(node({ minedAt: 40 }), true)).incidents[0]!.stopsSigner).toBe(true);
  });
});
