/** SPDX-License-Identifier: Apache-2.0 */
import {
  id,
  keccak256,
  Signature,
  toUtf8Bytes,
  verifyTypedData,
  type TransactionReceipt,
  type TransactionResponse,
} from 'ethers';
import {
  buildOrderDisputeTypedDataV2,
  encodeOrderEnrollmentV2,
  encodeOrderFundingV2,
  encodeOrderInstructionV2,
  hashOrderInstructionV2,
  orderActionKeyV2,
  OrderEscrowV2__factory,
  orderFundingIdentityV2,
  parseOrderFundingRequestV2,
  parseOrderOracleInstructionV2,
  parseOrderRelayInstructionV2,
  verifyOrderFundingReceiptV2,
  verifyOrderInstructionReceiptV2,
  type OrderFundingBindingV2,
  type OrderInstructionV2,
  type OrderOracleActionV2,
  type OrderRelayActionV2,
  type OrderRelayRequestV2,
} from '@agroasys/sdk';

const escrow = OrderEscrowV2__factory.createInterface();

/** What the instruction does to the money. The payment fence depends on this and on nothing else. */
export type OrderCommandEffect = 'fund' | 'payout' | 'protect' | 'record';
export type OrderCommandState =
  'waiting' | 'sending' | 'submitted' | 'finalized' | 'reverted' | 'refused' | 'withdrawn';

export type StoredOrderInstruction = OrderRelayRequestV2 | OrderInstructionV2<OrderOracleActionV2>;

type ActionType = StoredOrderInstruction['action']['type'];

const effects: Record<ActionType, OrderCommandEffect> = {
  fund_order: 'fund',
  approve_enrollment: 'record',
  release_origin: 'payout',
  refund_unperformed: 'payout',
  release_accepted: 'payout',
  release_expired: 'payout',
  hold_correction: 'protect',
  protect_dispute: 'protect',
  confirm_dispatch: 'record',
  record_notice: 'record',
  open_inspection: 'record',
  open_loss_review: 'record',
  resolve_correction: 'record',
};
const relayed: ReadonlySet<ActionType> = new Set<ActionType>([
  'fund_order',
  'approve_enrollment',
  'release_accepted',
  'release_expired',
  'protect_dispute',
]);

export interface OrderCommandDescription {
  chainId: number;
  escrowAddress: string;
  tokenAddress: string;
  orderKey: string;
  action: ActionType;
  actionKey: string;
  executor: 'oracle' | 'relayer';
  effect: OrderCommandEffect;
  instruction: StoredOrderInstruction;
  digest: string;
}

export function describeOrderInstruction(
  instruction: StoredOrderInstruction,
): OrderCommandDescription {
  const action = instruction.action.type;
  const common = {
    action,
    executor: relayed.has(action) ? ('relayer' as const) : ('oracle' as const),
    effect: effects[action],
    instruction,
  };
  if ('request' in instruction) {
    const { request } = instruction;
    const { orderKey } = orderFundingIdentityV2(request);
    return {
      ...common,
      chainId: Number(request.chainId),
      escrowAddress: request.escrowAddress,
      tokenAddress: request.tokenAddress,
      orderKey,
      actionKey: `order_v2:${action}:${id([request.chainId, request.escrowAddress, orderKey, ''].join(':'))}`,
      digest: keccak256(toUtf8Bytes(JSON.stringify([instruction.action, request]))),
    };
  }
  return {
    ...common,
    chainId: Number(instruction.binding.chainId),
    escrowAddress: instruction.binding.escrowAddress,
    tokenAddress: instruction.binding.tokenAddress,
    orderKey: instruction.binding.orderKey,
    // Each company has its own dispute, so the report of one never replaces the report of the other.
    actionKey:
      instruction.action.type === 'protect_dispute'
        ? `${orderActionKeyV2(instruction)}:${disputingCompany(instruction)}`
        : orderActionKeyV2(instruction),
    digest: hashOrderInstructionV2(instruction),
  };
}

/** A dispute counts only with the signature of the buyer or the supplier. Anything else is refused here. */
function disputingCompany({ binding, action }: OrderInstructionV2): string {
  if (action.type !== 'protect_dispute') throw new Error('Only a dispute names a company');
  const { domain, types, value } = buildOrderDisputeTypedDataV2(
    { chainId: BigInt(binding.chainId), escrow: binding.escrowAddress },
    {
      orderKey: binding.orderKey,
      fundedAgreement: binding.agreementDigest,
      evidence: action.evidence,
      expiresAt: BigInt(action.expiresAt),
    },
  );
  const signer = verifyTypedData(domain, types, value, action.signature).toLowerCase();
  if (signer !== binding.buyerAddress && signer !== binding.supplierAddress)
    throw new Error('Neither company of the order signed this dispute');
  return signer;
}

/** A compact dispute signature is valid here, but the contract accepts only the 65 byte form. */
function withContractSignature({ binding, action }: OrderInstructionV2<OrderRelayActionV2>) {
  return action.type === 'protect_dispute'
    ? {
        binding,
        action: { ...action, signature: Signature.from(action.signature).serialized },
      }
    : { binding, action };
}

/** Reads a caller's instruction. Enrollment approval is internal, so no caller can ask for it. */
export function parseOrderInstruction(value: unknown): StoredOrderInstruction {
  const type = (value as { action?: { type?: unknown } } | null)?.action?.type;
  if (typeof type === 'string' && relayed.has(type as ActionType))
    return withContractSignature(parseOrderRelayInstructionV2(value));
  return parseOrderOracleInstructionV2(value);
}

/** Reads a stored row again with the same strict parsers, so an altered row can never be sent. */
export function readStoredInstruction(value: unknown): StoredOrderInstruction {
  const stored = value as StoredOrderInstruction;
  if (!('request' in stored)) return parseOrderInstruction(stored);
  const request = parseOrderFundingRequestV2(stored.request);
  return stored.action.type === 'approve_enrollment'
    ? { action: { type: 'approve_enrollment', expiresAt: stored.action.expiresAt }, request }
    : { action: { type: 'fund_order' }, request };
}

export function encodeOrderCommand(instruction: StoredOrderInstruction): string {
  if (!('request' in instruction)) return encodeOrderInstructionV2(instruction);
  return instruction.action.type === 'approve_enrollment'
    ? encodeOrderEnrollmentV2(instruction.request, BigInt(instruction.action.expiresAt))
    : encodeOrderFundingV2(instruction.request);
}

export interface OrderCommandEvidence {
  transactionHash: string;
  blockNumber: number;
  blockHash: string;
  finalizedBlockNumber: number;
  /** Escrow events of this order in the transaction, with every argument as text. */
  events: { name: string; args: Record<string, string> }[];
  /** Present after funding. Every later instruction names it. */
  binding?: OrderFundingBindingV2;
}

/** `null` unless the mined transaction is exactly this instruction with its events and token movements. */
export function verifyOrderCommandReceipt(
  instruction: StoredOrderInstruction,
  transaction: Pick<TransactionResponse, 'hash' | 'to' | 'data' | 'value' | 'chainId'>,
  receipt: Pick<
    TransactionReceipt,
    'status' | 'to' | 'hash' | 'blockHash' | 'blockNumber' | 'logs'
  >,
): Pick<OrderCommandEvidence, 'events' | 'binding'> | null {
  const { escrowAddress } = describeOrderInstruction(instruction);
  const events = receipt.logs.flatMap((log) => {
    const event = log.address.toLowerCase() === escrowAddress ? escrow.parseLog(log) : null;
    return event
      ? [
          {
            name: event.name,
            args: Object.fromEntries(
              event.fragment.inputs.map((input, index) => [input.name, String(event.args[index])]),
            ),
          },
        ]
      : [];
  });
  if (!('request' in instruction))
    return verifyOrderInstructionReceiptV2(instruction, transaction, receipt) ? { events } : null;
  if (instruction.action.type === 'fund_order') {
    const binding = verifyOrderFundingReceiptV2(instruction.request, transaction, receipt);
    return binding ? { events, binding } : null;
  }
  const { orderKey, agreementDigest } = orderFundingIdentityV2(instruction.request);
  const approved =
    transaction.to?.toLowerCase() === escrowAddress &&
    transaction.value === 0n &&
    transaction.data.toLowerCase() === encodeOrderCommand(instruction).toLowerCase() &&
    events.length === 1 &&
    events[0].name === 'EnrollmentApproved' &&
    events[0].args.key === orderKey &&
    events[0].args.digest === agreementDigest;
  return approved ? { events } : null;
}
