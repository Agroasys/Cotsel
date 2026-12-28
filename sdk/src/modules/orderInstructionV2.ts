/** SPDX-License-Identifier: Apache-2.0 */
import {
  id,
  isHexString,
  keccak256,
  toUtf8Bytes,
  ZeroHash,
  type TransactionReceipt,
  type TransactionResponse,
} from 'ethers';
import { OrderEscrowV2__factory } from '../types/typechain-types/factories/src/OrderEscrowV2.sol/OrderEscrowV2__factory';
import { verifyOrderEscrowV2Receipt, type ExpectedOrderEvent } from './orderEscrowV2Receipt';
import { hashOrderFundingV2, hashOrderSettlementPolicyV2 } from './orderEscrowV2';
import {
  orderPolicyOfBindingV2,
  parseOrderPolicyV2,
  type OrderPolicyRecordV2,
} from './orderPolicyRecordV2';
import { address, invalid, record, uint, UINT256, UINT64, word } from './orderFieldsV2';

const escrow = OrderEscrowV2__factory.createInterface();

const bindingWords = [
  'orderKey',
  'agreementDigest',
  'policyHash',
  'ricardianHash',
  'fundingTransactionHash',
  'fundingBlockHash',
] as const;
const bindingAddresses = [
  'escrowAddress',
  'tokenAddress',
  'buyerAddress',
  'supplierAddress',
] as const;
const bindingNumbers = [
  'chainId',
  'revision',
  'totalAmount',
  'logisticsAmount',
  'platformFeesAmount',
  'firstTranche',
  'finalTranche',
  'fundingBlockNumber',
] as const;

/**
 * The funded order that every later instruction must name. It carries the signed terms, so a reader can
 * recompute the digest both companies signed instead of trusting the caller.
 */
export type OrderFundingBindingV2 = {
  scopeVersion: 'agroasys.order-funding-binding.v2';
  policy: OrderPolicyRecordV2;
} & Record<
  | (typeof bindingWords)[number]
  | (typeof bindingAddresses)[number]
  | (typeof bindingNumbers)[number],
  string
>;

const milestones = ['origin_custody', 'dispatch', 'delivery'] as const;

/** In the order of the contract's own list. */
const correctionOutcomes = ['unchanged', 'delivery', 'loss'] as const;
export type OrderCorrectionOutcomeV2 = (typeof correctionOutcomes)[number];

/** Calls that only the settlement Oracle may send. */
export type OrderOracleActionV2 =
  | { type: 'release_origin'; evidence: string; netGrams: string; handedOverAt: string }
  | { type: 'confirm_dispatch'; evidence: string; dispatchedAt: string }
  | { type: 'record_notice'; milestone: (typeof milestones)[number]; notice: string }
  | { type: 'refund_unperformed'; evidence: string }
  | {
      type: 'open_inspection';
      evidence: string;
      notice: string;
      netGrams: string;
      deliveredAt: string;
      /** False when the verified record ended silence. The escrow never starts silence on this word alone. */
      silenceAgreed: boolean;
    }
  /** The signed review of loss documents, when all goods were lost after risk passed to the buyer. */
  | {
      type: 'open_loss_review';
      evidence: string;
      notice: string;
      lostAt: string;
      silenceAgreed: boolean;
    }
  /** `raisedAt` is when the issue was raised. After the inspection ended it only delays an earned payment. */
  | { type: 'hold_correction'; correction: string; raisedAt: string }
  | {
      type: 'resolve_correction';
      correction: string;
      review: string;
      /** What the buyer reviews from now on. With `unchanged` the evidence still stands and the rest is zero. */
      outcome: OrderCorrectionOutcomeV2;
      evidence: string;
      notice: string;
      netGrams: string;
      /** When the goods arrived, or when they were lost. */
      happenedAt: string;
    };

/** Calls that the relayer sends. The company signature, when one is needed, travels inside. */
export type OrderRelayActionV2 =
  | { type: 'release_accepted'; deliveryEvidence: string; expiresAt: string; signature: string }
  | { type: 'release_expired' }
  | { type: 'protect_dispute'; evidence: string; expiresAt: string; signature: string };

export type OrderInstructionV2<Action = OrderOracleActionV2 | OrderRelayActionV2> = {
  binding: OrderFundingBindingV2;
  action: Action;
};

type FieldKind =
  'word' | 'word_or_zero' | 'uint64' | 'signature' | 'milestone' | 'flag' | 'correction_outcome';
const oracleActions: Record<OrderOracleActionV2['type'], Record<string, FieldKind>> = {
  release_origin: { evidence: 'word', netGrams: 'uint64', handedOverAt: 'uint64' },
  confirm_dispatch: { evidence: 'word', dispatchedAt: 'uint64' },
  record_notice: { milestone: 'milestone', notice: 'word' },
  refund_unperformed: { evidence: 'word' },
  open_inspection: {
    evidence: 'word',
    notice: 'word',
    netGrams: 'uint64',
    deliveredAt: 'uint64',
    silenceAgreed: 'flag',
  },
  open_loss_review: {
    evidence: 'word',
    notice: 'word',
    lostAt: 'uint64',
    silenceAgreed: 'flag',
  },
  hold_correction: { correction: 'word', raisedAt: 'uint64' },
  resolve_correction: {
    correction: 'word',
    review: 'word',
    outcome: 'correction_outcome',
    evidence: 'word_or_zero',
    notice: 'word_or_zero',
    netGrams: 'uint64',
    happenedAt: 'uint64',
  },
};
const relayActions: Record<OrderRelayActionV2['type'], Record<string, FieldKind>> = {
  release_accepted: { deliveryEvidence: 'word', expiresAt: 'uint64', signature: 'signature' },
  release_expired: {},
  protect_dispute: { evidence: 'word', expiresAt: 'uint64', signature: 'signature' },
};

/** Accepts a binding only if its own fields reproduce the policy hash and the signed agreement digest. */
export function parseOrderFundingBindingV2(value: unknown): OrderFundingBindingV2 {
  const row = record(
    value,
    ['scopeVersion', 'policy', ...bindingWords, ...bindingAddresses, ...bindingNumbers],
    'funding binding',
  );
  if (row.scopeVersion !== 'agroasys.order-funding-binding.v2')
    return invalid('funding binding version');
  const binding = Object.fromEntries([
    ['scopeVersion', row.scopeVersion],
    ...bindingWords.map((key) => [key, word(row[key], key)]),
    ...bindingAddresses.map((key) => [key, address(row[key], key)]),
    ...bindingNumbers.map((key) => [key, uint(row[key], UINT256, key)]),
    ['policy', parseOrderPolicyV2(row.policy)],
  ]) as unknown as OrderFundingBindingV2;

  const amount = (key: (typeof bindingNumbers)[number]) => BigInt(binding[key]);
  if (amount('chainId') === 0n || amount('chainId') > BigInt(Number.MAX_SAFE_INTEGER))
    return invalid('chainId');
  if (amount('revision') === 0n || amount('revision') > UINT64) return invalid('revision');
  if (
    amount('totalAmount') !==
    amount('logisticsAmount') +
      amount('platformFeesAmount') +
      amount('firstTranche') +
      amount('finalTranche')
  )
    return invalid('amount total');
  if (hashOrderSettlementPolicyV2(orderPolicyOfBindingV2(binding)) !== binding.policyHash)
    return invalid('policy hash');
  const signed = hashOrderFundingV2(
    {
      chainId: amount('chainId'),
      escrow: binding.escrowAddress,
      asset: binding.tokenAddress,
    },
    {
      orderKey: binding.orderKey,
      revision: amount('revision'),
      buyer: binding.buyerAddress,
      supplier: binding.supplierAddress,
      ricardianHash: binding.ricardianHash,
      policyHash: binding.policyHash,
      total: amount('totalAmount'),
      logisticsFee: amount('logisticsAmount'),
      platformFees: amount('platformFeesAmount'),
      firstTranche: amount('firstTranche'),
      finalTranche: amount('finalTranche'),
    },
  );
  return signed === binding.agreementDigest ? binding : invalid('signed agreement digest');
}

function parseAction<T extends { type: string }>(
  value: unknown,
  allowed: Record<string, Record<string, FieldKind>>,
): T {
  const type = (value as { type?: unknown } | null)?.type;
  if (typeof type !== 'string' || !Object.hasOwn(allowed, type)) return invalid('action');
  const fields = allowed[type];
  const row = record(value, ['type', ...Object.keys(fields)], `${type} action`);
  const parsed = Object.entries(fields).map(([key, kind]) => {
    const given = row[key];
    switch (kind) {
      case 'uint64':
        return [key, uint(given, UINT64, key)];
      case 'milestone':
        return [key, milestones.find((milestone) => milestone === given) ?? invalid(key)];
      case 'correction_outcome':
        return [key, correctionOutcomes.find((outcome) => outcome === given) ?? invalid(key)];
      case 'flag':
        return typeof given === 'boolean' ? [key, given] : invalid(key);
      case 'signature':
        // Contract wallets return longer signatures than the 65 bytes of a key.
        return isHexString(given) && given.length > 2 && given.length <= 8_194
          ? [key, given.toLowerCase()]
          : invalid(key);
      default:
        return [key, word(given, key, kind === 'word_or_zero')];
    }
  });
  return { type, ...Object.fromEntries(parsed) } as T;
}

const earlierCorrection = [
  'type',
  'correction',
  'review',
  'correctedDelivery',
  'netGrams',
  'deliveredAt',
];

/**
 * Before delivery terms existed, a correction named only a corrected delivery. Without one, it has the same
 * meaning as `unchanged`. A corrected delivery now also needs its notice, which the earlier form cannot state.
 */
function readEarlierCorrection(value: unknown): unknown {
  if ((value as { type?: unknown } | null)?.type !== 'resolve_correction') return value;
  if (!Object.hasOwn(value as object, 'correctedDelivery')) return value;
  const row = record(value, earlierCorrection, 'resolve_correction action');
  if (row.correctedDelivery !== ZeroHash || row.netGrams !== '0' || row.deliveredAt !== '0')
    throw new Error(
      'This correction uses the earlier form, which states no notice for the buyer. Send it again with an outcome.',
    );
  return {
    type: row.type,
    correction: row.correction,
    review: row.review,
    outcome: 'unchanged',
    evidence: ZeroHash,
    notice: ZeroHash,
    netGrams: '0',
    happenedAt: '0',
  };
}

/** An instruction that says two things at once is refused before anybody signs it. */
function requireOneOutcome(action: OrderOracleActionV2): OrderOracleActionV2 {
  if (action.type !== 'resolve_correction') return action;
  const { outcome, evidence, notice, netGrams, happenedAt } = action;
  const empty = [evidence === ZeroHash, notice === ZeroHash, happenedAt === '0'];
  const consistent =
    outcome === 'unchanged'
      ? empty.every(Boolean) && netGrams === '0'
      : !empty.some(Boolean) && (outcome === 'delivery' || netGrams === '0');
  return consistent ? action : invalid('correction outcome');
}

export function parseOrderOracleInstructionV2(
  value: unknown,
): OrderInstructionV2<OrderOracleActionV2> {
  const row = record(value, ['binding', 'action'], 'shape');
  return {
    binding: parseOrderFundingBindingV2(row.binding),
    action: requireOneOutcome(
      parseAction<OrderOracleActionV2>(readEarlierCorrection(row.action), oracleActions),
    ),
  };
}

export function parseOrderRelayInstructionV2(
  value: unknown,
): OrderInstructionV2<OrderRelayActionV2> {
  const row = record(value, ['binding', 'action'], 'shape');
  return {
    binding: parseOrderFundingBindingV2(row.binding),
    action: parseAction<OrderRelayActionV2>(row.action, relayActions),
  };
}

/** The exact contract call of a parsed instruction. Signing policies compare against this. */
export function encodeOrderInstructionV2({ binding, action }: OrderInstructionV2): string {
  const { orderKey, policy } = binding;
  switch (action.type) {
    case 'release_origin':
      return escrow.encodeFunctionData('releaseOrigin', [
        orderKey,
        policy.originEvidenceHash,
        action.evidence,
        action.netGrams,
        action.handedOverAt,
      ]);
    case 'confirm_dispatch':
      return escrow.encodeFunctionData('confirmDispatch', [
        orderKey,
        action.evidence,
        action.dispatchedAt,
      ]);
    case 'record_notice':
      return escrow.encodeFunctionData('recordDeadlineNotice', [
        orderKey,
        milestones.indexOf(action.milestone),
        action.notice,
      ]);
    case 'refund_unperformed':
      return escrow.encodeFunctionData('refundUnperformed', [orderKey, action.evidence]);
    case 'open_inspection':
      return escrow.encodeFunctionData('openInspection', [
        orderKey,
        policy.destinationEvidenceHash,
        action.evidence,
        action.notice,
        action.netGrams,
        action.deliveredAt,
        action.silenceAgreed,
      ]);
    case 'open_loss_review':
      return escrow.encodeFunctionData('openLossReview', [
        orderKey,
        policy.lossEvidenceHash ?? ZeroHash,
        action.evidence,
        action.notice,
        action.lostAt,
        action.silenceAgreed,
      ]);
    case 'hold_correction':
      return escrow.encodeFunctionData('holdForCorrection', [
        orderKey,
        action.correction,
        action.raisedAt,
      ]);
    case 'resolve_correction':
      return escrow.encodeFunctionData('resolveCorrection', [
        orderKey,
        action.correction,
        action.review,
        {
          kind: correctionOutcomes.indexOf(action.outcome),
          signedRequirements: {
            unchanged: ZeroHash,
            delivery: policy.destinationEvidenceHash,
            loss: policy.lossEvidenceHash ?? ZeroHash,
          }[action.outcome],
          evidence: action.evidence,
          notice: action.notice,
          verifiedNetGrams: action.netGrams,
          happenedAt: action.happenedAt,
        },
      ]);
    case 'release_accepted':
      return escrow.encodeFunctionData('releaseAfterAcceptance', [
        orderKey,
        action.expiresAt,
        action.signature,
      ]);
    case 'release_expired':
      return escrow.encodeFunctionData('releaseAfterInspectionExpiry', [orderKey]);
    case 'protect_dispute':
      return escrow.encodeFunctionData('protectDisputeWithAuthorization', [
        orderKey,
        action.evidence,
        action.expiresAt,
        action.signature,
      ]);
  }
}

/**
 * Names the thing that may happen once. One order can have several corrections and one notice for each
 * milestone, so those carry their own identity. The escrow is part of it because an order key is not.
 */
export function orderActionKeyV2({ binding, action }: OrderInstructionV2): string {
  const occurrence =
    'correction' in action ? action.correction : 'milestone' in action ? action.milestone : '';
  const identity = [binding.chainId, binding.escrowAddress, binding.orderKey, occurrence].join(':');
  return `order_v2:${action.type}:${id(identity)}`;
}

export function hashOrderInstructionV2(instruction: OrderInstructionV2): string {
  // Parsed instructions have a fixed field order, so equal instructions have equal text.
  return keccak256(toUtf8Bytes(JSON.stringify(instruction)));
}

function expectedEvent({ binding, action }: OrderInstructionV2): ExpectedOrderEvent {
  const parties = {
    orderKey: binding.orderKey,
    buyer: binding.buyerAddress,
    supplier: binding.supplierAddress,
  };
  const finalTranche = BigInt(binding.finalTranche);
  switch (action.type) {
    case 'release_origin':
      return {
        ...parties,
        action: 'release_origin',
        amount: BigInt(binding.firstTranche),
        accruedFees: BigInt(binding.logisticsAmount) + BigInt(binding.platformFeesAmount),
      };
    case 'refund_unperformed': {
      const feesKept = BigInt(binding.policy.feesKeptBeforeOrigin);
      const amount = BigInt(binding.totalAmount) - feesKept;
      return { ...parties, action: 'refund_unperformed', amount, feesKept };
    }
    case 'confirm_dispatch':
      return {
        ...parties,
        action: 'confirm_dispatch',
        evidence: action.evidence,
        dispatchedAt: BigInt(action.dispatchedAt),
      };
    case 'record_notice':
      return {
        ...parties,
        action: 'record_notice',
        milestone: BigInt(milestones.indexOf(action.milestone)),
        evidence: action.notice,
      };
    case 'open_inspection':
      return {
        ...parties,
        action: 'open_inspection',
        evidence: action.evidence,
        notice: action.notice,
        deliveredAt: BigInt(action.deliveredAt),
      };
    case 'open_loss_review':
      return {
        ...parties,
        action: 'open_loss_review',
        evidence: action.evidence,
        notice: action.notice,
        lostAt: BigInt(action.lostAt),
      };
    case 'hold_correction':
      return { ...parties, action: 'hold_correction', correction: action.correction };
    case 'resolve_correction':
      return {
        ...parties,
        action: 'resolve_correction',
        correction: action.correction,
        review: action.review,
        kind: BigInt(correctionOutcomes.indexOf(action.outcome)),
        evidence: action.evidence,
        notice: action.notice,
        happenedAt: BigInt(action.happenedAt),
      };
    case 'release_accepted':
      return { ...parties, action: 'release_final', amount: finalTranche, byExpiry: false };
    case 'release_expired':
      return { ...parties, action: 'release_final', amount: finalTranche, byExpiry: true };
    case 'protect_dispute':
      return { ...parties, action: 'protect_dispute', evidence: action.evidence };
  }
}

/**
 * Confirms that one mined transaction is exactly this instruction. Events leave out some arguments, such
 * as the verified weight, so the call itself must match too. The caller must establish finality.
 */
export function verifyOrderInstructionReceiptV2(
  instruction: OrderInstructionV2,
  transaction: Pick<TransactionResponse, 'hash' | 'to' | 'data' | 'value' | 'chainId'>,
  receipt: Pick<TransactionReceipt, 'status' | 'to' | 'hash' | 'blockHash' | 'logs'>,
) {
  const { binding } = instruction;
  if (
    transaction.hash.toLowerCase() !== receipt.hash.toLowerCase() ||
    transaction.to?.toLowerCase() !== binding.escrowAddress ||
    transaction.value !== 0n ||
    transaction.data.toLowerCase() !== encodeOrderInstructionV2(instruction).toLowerCase()
  )
    return null;
  return verifyOrderEscrowV2Receipt(
    {
      chainId: BigInt(binding.chainId),
      escrow: binding.escrowAddress,
      asset: binding.tokenAddress,
    },
    transaction.chainId,
    receipt,
    expectedEvent(instruction),
  );
}
