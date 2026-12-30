/** SPDX-License-Identifier: Apache-2.0 */
import {
  isHexString,
  recoverAddress,
  Signature,
  type TransactionReceipt,
  type TransactionResponse,
} from 'ethers';
import { OrderEscrowV2__factory } from '../types/typechain-types/factories/src/OrderEscrowV2.sol/OrderEscrowV2__factory';
import {
  escrowPolicyV2,
  hashOrderFundingV2,
  hashOrderSettlementPolicyV2,
  orderKeyV2,
  type OrderFundingAgreementV2,
} from './orderEscrowV2';
import { verifyOrderEscrowV2Receipt } from './orderEscrowV2Receipt';
import { address, invalid, record, uint, UINT256, UINT64, word } from './orderFieldsV2';
import {
  parseOrderFundingBindingV2,
  type OrderFundingBindingV2,
  type OrderInstructionV2,
  type OrderRelayActionV2,
} from './orderInstructionV2';
import {
  orderPolicyOfBindingV2,
  parseOrderPolicyV2,
  type OrderPolicyRecordV2,
} from './orderPolicyRecordV2';

const escrow = OrderEscrowV2__factory.createInterface();
const words = ['marketplaceNamespace', 'orderId', 'ricardianHash'] as const;
const addresses = ['escrowAddress', 'tokenAddress', 'buyerAddress', 'supplierAddress'] as const;
const numbers = [
  'chainId',
  'revision',
  'totalAmount',
  'logisticsAmount',
  'platformFeesAmount',
  'firstTranche',
  'finalTranche',
  'transferValidAfter',
  'transferValidBefore',
] as const;
const signatures = ['buyerSignature', 'supplierSignature', 'transferSignature'] as const;

/** Everything both companies signed to fund one order, in the form the relayer submits. */
export type OrderFundingRequestV2 = {
  version: 'agroasys.order-funding-request.v2';
  policy: OrderPolicyRecordV2;
} & Record<
  | (typeof words)[number]
  | (typeof addresses)[number]
  | (typeof numbers)[number]
  | (typeof signatures)[number],
  string
>;

/** Everything that the relayer key can be asked to send. */
export type OrderRelayRequestV2 =
  | { action: { type: 'fund_order' }; request: OrderFundingRequestV2 }
  | { action: { type: 'approve_enrollment'; expiresAt: string }; request: OrderFundingRequestV2 }
  | OrderInstructionV2<OrderRelayActionV2>;

/** Every time after which this request can no longer run. A signature for it must be made before all of them. */
export function orderRelayExpiriesV2(instruction: OrderRelayRequestV2): bigint[] {
  return [
    ...('expiresAt' in instruction.action ? [instruction.action.expiresAt] : []),
    ...('request' in instruction
      ? [instruction.request.transferValidBefore, instruction.request.policy.fundingExpiresAt]
      : []),
  ].map(BigInt);
}

function agreementOf(request: OrderFundingRequestV2): OrderFundingAgreementV2 {
  return {
    orderId: request.orderId,
    revision: BigInt(request.revision),
    buyer: request.buyerAddress,
    supplier: request.supplierAddress,
    ricardianHash: request.ricardianHash,
    policyHash: hashOrderSettlementPolicyV2(orderPolicyOfBindingV2(request)),
    total: BigInt(request.totalAmount),
    logisticsFee: BigInt(request.logisticsAmount),
    platformFees: BigInt(request.platformFeesAmount),
    firstTranche: BigInt(request.firstTranche),
    finalTranche: BigInt(request.finalTranche),
  };
}

/** The identities that the two companies signed. They come from the request itself, never from a claim. */
export function orderFundingIdentityV2(request: OrderFundingRequestV2) {
  const { orderId, ...terms } = agreementOf(request);
  const orderKey = orderKeyV2(request.marketplaceNamespace, orderId);
  const agreementDigest = hashOrderFundingV2(
    {
      chainId: BigInt(request.chainId),
      escrow: request.escrowAddress,
      asset: request.tokenAddress,
    },
    { ...terms, orderKey },
  );
  return { orderKey, agreementDigest, policyHash: terms.policyHash };
}

function signature(value: unknown, what: string): string {
  if (!isHexString(value, 65)) return invalid(what);
  try {
    return Signature.from(value).serialized;
  } catch {
    return invalid(what);
  }
}

/** Accepts a request only when both company signatures belong to exactly these terms. */
export function parseOrderFundingRequestV2(value: unknown): OrderFundingRequestV2 {
  const row = record(
    value,
    ['version', 'policy', ...words, ...addresses, ...numbers, ...signatures],
    'funding request',
  );
  if (row.version !== 'agroasys.order-funding-request.v2')
    return invalid('funding request version');
  const request = Object.fromEntries([
    ['version', row.version],
    ...words.map((key) => [key, word(row[key], key)]),
    ...addresses.map((key) => [key, address(row[key], key)]),
    ...numbers.map((key) => [key, uint(row[key], UINT256, key)]),
    ['policy', parseOrderPolicyV2(row.policy)],
    ...signatures.map((key) => [key, signature(row[key], key)]),
  ]) as unknown as OrderFundingRequestV2;

  const chainId = BigInt(request.chainId);
  if (chainId === 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) return invalid('chainId');
  const revision = BigInt(request.revision);
  if (revision === 0n || revision > UINT64) return invalid('revision');
  if (request.buyerAddress === request.supplierAddress) return invalid('supplierAddress');
  const { total, firstTranche, finalTranche, logisticsFee, platformFees } = agreementOf(request);
  if (total !== firstTranche + finalTranche + logisticsFee + platformFees)
    return invalid('amount total');

  const { agreementDigest } = orderFundingIdentityV2(request);
  const signedBy = (key: 'buyerSignature' | 'supplierSignature') =>
    recoverAddress(agreementDigest, request[key]).toLowerCase();
  if (signedBy('buyerSignature') !== request.buyerAddress) return invalid('buyerSignature');
  if (signedBy('supplierSignature') !== request.supplierAddress)
    return invalid('supplierSignature');
  return request;
}

export function encodeOrderEnrollmentV2(request: OrderFundingRequestV2, expiresAt: bigint): string {
  return escrow.encodeFunctionData('approveEnrollment', [agreementOf(request), expiresAt]);
}

export function encodeOrderFundingV2(request: OrderFundingRequestV2): string {
  const { v, r, s } = Signature.from(request.transferSignature);
  return escrow.encodeFunctionData('fundOrder', [
    agreementOf(request),
    escrowPolicyV2(orderPolicyOfBindingV2(request)),
    request.buyerSignature,
    request.supplierSignature,
    {
      validAfter: request.transferValidAfter,
      validBefore: request.transferValidBefore,
      // The token authorization names the signed agreement, so it cannot fund another order.
      nonce: orderFundingIdentityV2(request).agreementDigest,
      v,
      r,
      s,
    },
  ]);
}

/**
 * Builds the binding that every later instruction names, but only from a mined transaction that funded
 * exactly this request. The caller must establish finality.
 */
export function verifyOrderFundingReceiptV2(
  request: OrderFundingRequestV2,
  transaction: Pick<TransactionResponse, 'hash' | 'to' | 'data' | 'value' | 'chainId'>,
  receipt: Pick<
    TransactionReceipt,
    'status' | 'to' | 'hash' | 'blockHash' | 'blockNumber' | 'logs'
  >,
): OrderFundingBindingV2 | null {
  const { orderKey, agreementDigest, policyHash } = orderFundingIdentityV2(request);
  const funded =
    transaction.hash.toLowerCase() === receipt.hash.toLowerCase() &&
    transaction.to?.toLowerCase() === request.escrowAddress &&
    transaction.value === 0n &&
    transaction.data.toLowerCase() === encodeOrderFundingV2(request).toLowerCase() &&
    verifyOrderEscrowV2Receipt(
      {
        chainId: BigInt(request.chainId),
        escrow: request.escrowAddress,
        asset: request.tokenAddress,
      },
      transaction.chainId,
      receipt,
      {
        action: 'fund',
        orderKey,
        buyer: request.buyerAddress,
        supplier: request.supplierAddress,
        amount: BigInt(request.totalAmount),
        fundedAgreement: agreementDigest,
        policyHash,
      },
    );
  if (!funded) return null;
  return parseOrderFundingBindingV2({
    scopeVersion: 'agroasys.order-funding-binding.v2',
    chainId: request.chainId,
    escrowAddress: request.escrowAddress,
    tokenAddress: request.tokenAddress,
    orderKey,
    revision: request.revision,
    agreementDigest,
    policyHash,
    ricardianHash: request.ricardianHash,
    buyerAddress: request.buyerAddress,
    supplierAddress: request.supplierAddress,
    totalAmount: request.totalAmount,
    logisticsAmount: request.logisticsAmount,
    platformFeesAmount: request.platformFeesAmount,
    firstTranche: request.firstTranche,
    finalTranche: request.finalTranche,
    fundingTransactionHash: receipt.hash,
    fundingBlockNumber: String(receipt.blockNumber),
    fundingBlockHash: receipt.blockHash,
    policy: request.policy,
  });
}
