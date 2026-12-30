/** SPDX-License-Identifier: Apache-2.0 */
import { getAddress, ZeroAddress } from 'ethers';

export interface OracleSigningPolicy {
  expectedSignerAddress: string;
  transactionTypes: (0 | 2)[];
  maxGasLimit: string;
  maxFeePerGasWei: string;
  maxNativeCostWei: string;
}

function positiveAmount(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,77}$/.test(value) || BigInt(value) >= 2n ** 256n)
    throw new Error('Oracle signing policy requires positive uint256 decimal limits');
  return value;
}

/** No financial policy limit has a default. Operators must supply the reviewed policy. */
export function parseOracleSigningPolicy(
  value: string | undefined,
  expectedKmsAddress?: string,
): OracleSigningPolicy {
  if (!value) throw new Error('ORACLE_SIGNING_POLICY_JSON is required for managed Oracle custody');
  const policy = JSON.parse(value) as OracleSigningPolicy;
  const keys = [
    'expectedSignerAddress',
    'transactionTypes',
    'maxGasLimit',
    'maxFeePerGasWei',
    'maxNativeCostWei',
  ];
  if (
    !policy ||
    typeof policy !== 'object' ||
    Object.keys(policy).sort().join() !== keys.sort().join()
  )
    throw new Error('Oracle signing policy has unexpected or missing fields');
  const expectedSignerAddress = getAddress(policy.expectedSignerAddress);
  if (
    expectedSignerAddress === ZeroAddress ||
    !Array.isArray(policy.transactionTypes) ||
    policy.transactionTypes.length < 1 ||
    policy.transactionTypes.length > 2 ||
    new Set(policy.transactionTypes).size !== policy.transactionTypes.length ||
    policy.transactionTypes.some((type) => type !== 0 && type !== 2)
  )
    throw new Error(
      'Oracle signing policy requires a pinned signer and explicit transaction types',
    );
  if (expectedKmsAddress !== undefined && expectedSignerAddress !== getAddress(expectedKmsAddress))
    throw new Error('Oracle KMS identity must match ORACLE_SIGNING_POLICY_JSON');
  return {
    expectedSignerAddress,
    transactionTypes: [...policy.transactionTypes].sort(),
    maxGasLimit: positiveAmount(policy.maxGasLimit),
    maxFeePerGasWei: positiveAmount(policy.maxFeePerGasWei),
    maxNativeCostWei: positiveAmount(policy.maxNativeCostWei),
  };
}
