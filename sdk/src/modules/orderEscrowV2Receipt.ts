import { Interface, type TransactionReceipt } from 'ethers';
import { OrderEscrowV2__factory } from '../types/typechain-types/factories/src/OrderEscrowV2.sol/OrderEscrowV2__factory';

type Deployment = {
  chainId: bigint;
  escrow: string;
  asset: string;
};

type FundedParties = {
  orderKey: string;
  buyer: string;
  supplier: string;
};

export type ExpectedOrderEvent = FundedParties &
  (
    | { action: 'fund'; amount: bigint; fundedAgreement: string; policyHash: string }
    | { action: 'release_origin'; amount: bigint; accruedFees: bigint }
    | { action: 'release_final'; amount: bigint; byExpiry: boolean }
    | { action: 'protect_dispute'; evidence: string }
    | { action: 'refund_unperformed'; amount: bigint; feesKept: bigint }
    | {
        action: 'resolve_dispute';
        remaining: bigint;
        supplierAmount: bigint;
        buyerAmount: bigint;
        feesKept: bigint;
        evidence: string;
      }
    // The remaining actions record facts. They must not move any money.
    | { action: 'confirm_dispatch'; evidence: string; dispatchedAt: bigint }
    | { action: 'record_notice'; milestone: bigint; evidence: string }
    | { action: 'open_inspection'; evidence: string; notice: string; deliveredAt: bigint }
    | { action: 'open_loss_review'; evidence: string; notice: string; lostAt: bigint }
    | { action: 'hold_correction'; correction: string }
    | {
        action: 'resolve_correction';
        correction: string;
        review: string;
        kind: bigint;
        evidence: string;
        notice: string;
        happenedAt: bigint;
      }
  );

type Transfer = {
  from: string;
  to: string;
  amount: bigint;
};

const escrowInterface = OrderEscrowV2__factory.createInterface();
const tokenInterface = new Interface([
  'event Transfer(address indexed from, address indexed to, uint256 amount)',
]);
export const orderEventNameV2 = {
  fund: 'OrderFunded',
  release_origin: 'OriginReleased',
  release_final: 'FinalRelease',
  protect_dispute: 'DisputeProtected',
  refund_unperformed: 'UnperformedOrderRefunded',
  resolve_dispute: 'DisputeSettled',
  confirm_dispatch: 'DispatchConfirmed',
  record_notice: 'DeadlineNoticeProved',
  open_inspection: 'InspectionOpened',
  open_loss_review: 'LossReviewOpened',
  hold_correction: 'CorrectionHeld',
  resolve_correction: 'CorrectionResolved',
} as const;
const settlementEvents = new Set<string>(Object.values(orderEventNameV2));
const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Compare exact contract and token events. The caller must independently establish chain finality. */
export function verifyOrderEscrowV2Receipt(
  deployment: Deployment,
  observedChainId: bigint,
  receipt: Pick<TransactionReceipt, 'status' | 'to' | 'hash' | 'blockHash' | 'logs'>,
  expected: ExpectedOrderEvent,
) {
  const escrow = deployment.escrow;
  if (
    observedChainId !== deployment.chainId ||
    receipt.status !== 1 ||
    // Governance may settle through its own multisig contract. Every other call goes to the escrow.
    (expected.action !== 'resolve_dispute' && (!receipt.to || !sameHex(receipt.to, escrow)))
  ) {
    return null;
  }

  const orderEvents = receipt.logs.flatMap((log) => {
    if (!sameHex(log.address, escrow)) return [];
    const event = escrowInterface.parseLog(log);
    return event && settlementEvents.has(event.name) ? [{ event, index: log.index }] : [];
  });
  if (orderEvents.length !== 1) return null;

  const { event, index } = orderEvents[0];
  if (
    event.name !== orderEventNameV2[expected.action] ||
    !sameHex(event.args.key, expected.orderKey)
  ) {
    return null;
  }

  const transfers: Transfer[] = [];
  const paysSupplier = (amount: bigint) =>
    transfers.push({ from: escrow, to: expected.supplier, amount });
  switch (expected.action) {
    case 'fund':
      if (
        event.args.amount !== expected.amount ||
        !sameHex(event.args.agreement, expected.fundedAgreement) ||
        !sameHex(event.args.policy, expected.policyHash)
      )
        return null;
      transfers.push({ from: expected.buyer, to: escrow, amount: expected.amount });
      break;
    case 'release_origin':
      if (
        !sameHex(event.args.supplier, expected.supplier) ||
        event.args.principal !== expected.amount ||
        event.args.fees !== expected.accruedFees
      )
        return null;
      paysSupplier(expected.amount);
      break;
    case 'release_final':
      if (
        !sameHex(event.args.supplier, expected.supplier) ||
        event.args.amount !== expected.amount ||
        event.args.byExpiry !== expected.byExpiry
      )
        return null;
      paysSupplier(expected.amount);
      break;
    case 'protect_dispute':
      if (
        !(
          sameHex(event.args.raisedBy, expected.buyer) ||
          sameHex(event.args.raisedBy, expected.supplier)
        ) ||
        !sameHex(event.args.evidence, expected.evidence)
      ) {
        return null;
      }
      break;
    case 'refund_unperformed':
      if (
        !sameHex(event.args.buyer, expected.buyer) ||
        event.args.amount !== expected.amount ||
        event.args.feesKept !== expected.feesKept
      )
        return null;
      transfers.push({ from: escrow, to: expected.buyer, amount: expected.amount });
      break;
    case 'resolve_dispute':
      if (
        expected.supplierAmount < 0n ||
        expected.buyerAmount < 0n ||
        expected.feesKept < 0n ||
        expected.supplierAmount + expected.buyerAmount + expected.feesKept !== expected.remaining ||
        event.args.feesKept !== expected.feesKept ||
        event.args.supplierAmount !== expected.supplierAmount ||
        event.args.buyerAmount !== expected.buyerAmount ||
        !sameHex(event.args.resolution, expected.evidence)
      )
        return null;
      if (expected.supplierAmount > 0n) paysSupplier(expected.supplierAmount);
      if (expected.buyerAmount > 0n) {
        transfers.push({ from: escrow, to: expected.buyer, amount: expected.buyerAmount });
      }
      break;
    case 'confirm_dispatch':
      if (
        !sameHex(event.args.evidence, expected.evidence) ||
        event.args.dispatchedAt !== expected.dispatchedAt
      )
        return null;
      break;
    case 'record_notice':
      if (
        event.args.milestone !== expected.milestone ||
        !sameHex(event.args.evidence, expected.evidence)
      )
        return null;
      break;
    case 'open_inspection':
      if (
        !sameHex(event.args.evidence, expected.evidence) ||
        !sameHex(event.args.notice, expected.notice) ||
        event.args.deliveredAt !== expected.deliveredAt
      )
        return null;
      break;
    case 'open_loss_review':
      if (
        !sameHex(event.args.evidence, expected.evidence) ||
        !sameHex(event.args.notice, expected.notice) ||
        event.args.lostAt !== expected.lostAt
      )
        return null;
      break;
    case 'hold_correction':
      if (!sameHex(event.args.correction, expected.correction)) return null;
      break;
    case 'resolve_correction':
      if (
        !sameHex(event.args.correction, expected.correction) ||
        !sameHex(event.args.review, expected.review) ||
        event.args.kind !== expected.kind ||
        !sameHex(event.args.evidence, expected.evidence) ||
        !sameHex(event.args.notice, expected.notice) ||
        event.args.happenedAt !== expected.happenedAt
      )
        return null;
      break;
  }

  const realizedTransfers = receipt.logs.flatMap((log) => {
    if (!sameHex(log.address, deployment.asset)) return [];
    const parsed = tokenInterface.parseLog(log);
    if (!parsed) return [];
    const { from, to, amount } = parsed.args;
    return sameHex(from, escrow) || sameHex(to, escrow) ? [{ from, to, amount }] : [];
  });
  if (
    realizedTransfers.length !== transfers.length ||
    !transfers.every((expectedTransfer, i) => {
      const actual = realizedTransfers[i];
      return (
        sameHex(actual.from, expectedTransfer.from) &&
        sameHex(actual.to, expectedTransfer.to) &&
        actual.amount === expectedTransfer.amount
      );
    })
  )
    return null;

  return {
    action: expected.action,
    orderKey: expected.orderKey,
    transactionHash: receipt.hash,
    blockHash: receipt.blockHash,
    eventIndex: index,
  };
}
