/** SPDX-License-Identifier: Apache-2.0 */
import { Interface } from 'ethers';
import { TriggerType } from '../types/trigger';
import {
  createOracleTransactionAuthority,
  parseOracleSigningPolicy,
  withOracleSigningCommand,
} from './oracle-signing-policy';

const signer = '0x3333333333333333333333333333333333333333';
const escrow = '0x1111111111111111111111111111111111111111';
const policy = {
  expectedSignerAddress: signer,
  transactionTypes: [0, 2],
  maxGasLimit: '100000',
  maxFeePerGasWei: '2000000000',
  maxNativeCostWei: '200000000000000',
};
const command = {
  commandId: 'approved-operation',
  triggerType: TriggerType.RELEASE_STAGE_1,
  tradeId: '1',
};
const abi = new Interface([
  'function releaseFundsStage1(uint256)',
  'function confirmInspectionAvailable(uint256,uint256)',
]);
const transaction = {
  chainId: 31337,
  to: escrow,
  nonce: 7,
  type: 2,
  gasLimit: 100000n,
  maxFeePerGas: 2000000000n,
  maxPriorityFeePerGas: 1n,
  value: 0n,
  data: abi.encodeFunctionData('releaseFundsStage1', [1]),
};

describe('Oracle command signing policy', () => {
  const configured = () => parseOracleSigningPolicy(JSON.stringify(policy));
  test('requires explicit reviewed limits and rejects unknown fields and unsupported types', () => {
    expect(() => parseOracleSigningPolicy(undefined)).toThrow('required');
    for (const changed of [
      { ...policy, maxGasLimit: '0' },
      { ...policy, maxNativeCostWei: '-1' },
      { ...policy, maxFeePerGasWei: '01' },
      { ...policy, transactionTypes: [1] },
      { ...policy, unreviewed: true },
    ])
      expect(() => parseOracleSigningPolicy(JSON.stringify(changed))).toThrow();
  });
  test('requires command context and commits the exact immutable intent before returning authority', async () => {
    const claim = jest.fn(async () => {});
    const authority = createOracleTransactionAuthority(
      { chainId: 31337, escrowAddress: escrow, policy: configured() },
      claim,
    );
    await expect(authority.prepare(transaction, signer)).rejects.toThrow('durably dispatched');
    expect(claim).not.toHaveBeenCalled();
    const intent = await withOracleSigningCommand(command, () =>
      authority.prepare(transaction, signer),
    );
    expect(claim).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        intent,
        intentHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        policyDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
    const retry = await withOracleSigningCommand(command, () =>
      authority.prepare(transaction, signer),
    );
    expect(retry.requestId).toBe(intent.requestId);
  });
  test.each([
    ['chain', { chainId: 1 }],
    ['contract', { to: signer }],
    ['value', { value: 1n }],
    ['trade', { data: abi.encodeFunctionData('releaseFundsStage1', [2]) }],
    ['operation', { data: abi.encodeFunctionData('confirmInspectionAvailable', [1, 72 * 3600]) }],
    ['trailing calldata', { data: `${transaction.data}00` }],
    ['gas', { gasLimit: 100001n }],
    ['fee', { maxFeePerGas: 2000000001n }],
    ['type', { type: 1 }],
    ['access list', { accessList: [] }],
    ['authorization', { authorizationList: [] }],
  ])('rejects changed %s before consuming a request', async (_name, mutation) => {
    const claim = jest.fn(async () => {});
    const authority = createOracleTransactionAuthority(
      { chainId: 31337, escrowAddress: escrow, policy: configured() },
      claim,
    );
    await expect(
      withOracleSigningCommand(command, () =>
        authority.prepare({ ...transaction, ...mutation }, signer),
      ),
    ).rejects.toThrow();
    expect(claim).not.toHaveBeenCalled();
  });
  test('rejects native-cost excess, unpermitted type, wrong key, and mismatched inspection window', async () => {
    const claim = jest.fn(async () => {});
    const authority = createOracleTransactionAuthority(
      { chainId: 31337, escrowAddress: escrow, policy: { ...configured(), maxNativeCostWei: '1' } },
      claim,
    );
    await expect(
      withOracleSigningCommand(command, () => authority.prepare(transaction, signer)),
    ).rejects.toThrow('policy');
    await expect(
      withOracleSigningCommand(command, () => authority.prepare(transaction, escrow)),
    ).rejects.toThrow('identity');
    const inspection = {
      ...command,
      triggerType: TriggerType.CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL,
    };
    await expect(
      withOracleSigningCommand(inspection, () =>
        authority.prepare(
          {
            ...transaction,
            data: abi.encodeFunctionData('confirmInspectionAvailable', [1, 72 * 3600]),
          },
          signer,
        ),
      ),
    ).rejects.toThrow();
    expect(claim).not.toHaveBeenCalled();
  });
  test('does not return signing authority after an ambiguous durable claim failure', async () => {
    const authority = createOracleTransactionAuthority(
      { chainId: 31337, escrowAddress: escrow, policy: configured() },
      async () => {
        throw new Error('ambiguous commit');
      },
    );
    await expect(
      withOracleSigningCommand(command, () => authority.prepare(transaction, signer)),
    ).rejects.toThrow('ambiguous commit');
  });
});
