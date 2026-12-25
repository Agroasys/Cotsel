/** SPDX-License-Identifier: Apache-2.0 */
import { ZeroHash } from 'ethers';
import { ORDER_DELIVERY_TERMS_V2, type OrderSettlementPolicyV2 } from './orderEscrowV2';
import { invalid, record, uint, UINT64, word } from './orderFieldsV2';

const policyNumbers = [
  'fundingExpiresAt',
  'originHandoverBy',
  'dispatchBy',
  'deliveryBy',
  'longStopAt',
  'minimumNetGrams',
  'maximumNetGrams',
  'inspectionSeconds',
  'cureSeconds',
  'reinspectionSeconds',
  'feesKeptBeforeOrigin',
] as const;
const policyFlags = ['allowsDeemedAcceptance', 'allowsOriginRefund'] as const;
const policyHashes = ['originEvidenceHash', 'destinationEvidenceHash'] as const;
const deliveryNumbers = ['deliveryTerm', 'lossReviewSeconds'] as const;

export type OrderPolicyRecordV2 = Record<
  (typeof policyNumbers)[number] | (typeof policyHashes)[number],
  string
> &
  Record<(typeof policyFlags)[number], boolean> &
  // All three together, or none for an order that was signed before delivery terms existed.
  Partial<Record<(typeof deliveryNumbers)[number] | 'lossEvidenceHash', string>>;

export function parseOrderPolicyV2(value: unknown): OrderPolicyRecordV2 {
  const named = Object.hasOwn((value ?? {}), 'deliveryTerm');
  const row = record(
    value,
    [
      ...policyNumbers,
      ...policyFlags,
      ...policyHashes,
      ...(named ? [...deliveryNumbers, 'lossEvidenceHash'] : []),
    ],
    'policy',
  );
  const flag = (key: string) => {
    const given = row[key];
    return typeof given === 'boolean' ? given : invalid(`policy ${key}`);
  };
  return Object.fromEntries([
    ...policyNumbers.map((key) => [key, uint(row[key], UINT64, `policy ${key}`)]),
    ...policyFlags.map((key) => [key, flag(key)]),
    ...policyHashes.map((key) => [key, word(row[key], `policy ${key}`)]),
    ...(named ? parseDeliveryPolicy(row) : []),
  ]) as OrderPolicyRecordV2;
}

function parseDeliveryPolicy(row: Record<string, unknown>): [string, string][] {
  const term = uint(row.deliveryTerm, UINT64, 'policy deliveryTerm');
  const loss = uint(row.lossReviewSeconds, UINT64, 'policy lossReviewSeconds');
  const evidence = word(row.lossEvidenceHash, 'policy lossEvidenceHash', true);
  if (term === '0' || BigInt(term) > BigInt(ORDER_DELIVERY_TERMS_V2.length))
    return invalid('policy deliveryTerm');
  if ((loss === '0') !== (evidence === ZeroHash)) return invalid('policy loss review');
  return [
    ['deliveryTerm', term],
    ['lossReviewSeconds', loss],
    ['lossEvidenceHash', evidence],
  ];
}

export function orderPolicyOfBindingV2({
  policy,
}: {
  policy: OrderPolicyRecordV2;
}): OrderSettlementPolicyV2 {
  const present = [...policyNumbers, ...deliveryNumbers].filter((key) => policy[key] !== undefined);
  const numbers = Object.fromEntries(present.map((key) => [key, BigInt(policy[key]!)]));
  return { ...policy, ...numbers } as unknown as OrderSettlementPolicyV2;
}
