/** SPDX-License-Identifier: Apache-2.0 */
import { verifyTypedData } from 'ethers';
import {
  buildOrderAcceptanceTypedDataV2,
  buildOrderDisputeTypedDataV2,
  encodeOrderEnrollmentV2,
  encodeOrderFundingV2,
  encodeOrderInstructionV2,
  parseOrderFundingRequestV2,
  parseOrderRelayInstructionV2,
  type ManagedSignerPolicyContext,
  type OrderRelayRequestV2,
} from '@agroasys/sdk';
import type { RelayerConfig } from './config';
import { RelayerError } from './errors';

export const ORDER_V2_OPERATIONS = [
  'order_v2_fund_order',
  'order_v2_approve_enrollment',
  'order_v2_release_accepted',
  'order_v2_release_expired',
  'order_v2_protect_dispute',
] as const;
export type OrderV2Operation = (typeof ORDER_V2_OPERATIONS)[number];
export const isOrderV2Operation = (operation: string): operation is OrderV2Operation =>
  ORDER_V2_OPERATIONS.includes(operation as OrderV2Operation);

const LONGEST_SIGNING_WINDOW_SECONDS = 900n;
type OrderContext = Extract<ManagedSignerPolicyContext, { kind: 'order_v2' }>;

function reject(message: string): never {
  throw new RelayerError(403, 'SIGNING_POLICY_REJECTED', message);
}

function seconds(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value))
    reject(`${field} must be a time in seconds`);
  return BigInt(value);
}

/** Reads the instruction again with the strict parsers. They also check both funding signatures. */
function readInstruction(value: unknown): OrderRelayRequestV2 {
  const stored = value as OrderRelayRequestV2 | null;
  try {
    if (stored && 'request' in stored) {
      const request = parseOrderFundingRequestV2(stored.request);
      if (stored.action.type === 'fund_order') return { action: { type: 'fund_order' }, request };
      if (stored.action.type !== 'approve_enrollment') throw new Error('Unknown funding action');
      const expiresAt = String(seconds(stored.action.expiresAt, 'enrollment expiry'));
      return { action: { type: 'approve_enrollment', expiresAt }, request };
    }
    return parseOrderRelayInstructionV2(value);
  } catch {
    return reject('the order instruction is not valid');
  }
}

/** The company that the action needs must have signed it. A release after silence has no signature. */
function requireCompanySignature(
  instruction: OrderRelayRequestV2,
  inspectionOpenedAt: string | undefined,
): void {
  if ('request' in instruction) return;
  const { binding, action } = instruction;
  if (action.type === 'release_expired') return;
  const domain = { chainId: BigInt(binding.chainId), escrow: binding.escrowAddress };
  const order = {
    orderKey: binding.orderKey,
    fundedAgreement: binding.agreementDigest,
    expiresAt: BigInt(action.expiresAt),
  };
  const data =
    action.type === 'release_accepted'
      ? buildOrderAcceptanceTypedDataV2(domain, {
          ...order,
          deliveryEvidence: action.deliveryEvidence,
          inspectionOpenedAt: seconds(inspectionOpenedAt, 'policyContext.inspectionOpenedAt'),
        })
      : buildOrderDisputeTypedDataV2(domain, { ...order, evidence: action.evidence });
  let signer = '';
  try {
    signer = verifyTypedData(data.domain, data.types, data.value, action.signature).toLowerCase();
  } catch {
    reject('the company signature is invalid');
  }
  const companies =
    action.type === 'release_accepted'
      ? [binding.buyerAddress]
      : [binding.buyerAddress, binding.supplierAddress];
  if (!companies.includes(signer)) reject('the company of the order did not sign this action');
}

function encode(instruction: OrderRelayRequestV2): string {
  if (!('request' in instruction)) return encodeOrderInstructionV2(instruction);
  return instruction.action.type === 'approve_enrollment'
    ? encodeOrderEnrollmentV2(instruction.request, BigInt(instruction.action.expiresAt))
    : encodeOrderFundingV2(instruction.request);
}

/** Signs only what the relayer can derive itself from the instruction, for the one approved deployment. */
export function validateOrderV2Policy(
  operation: OrderV2Operation,
  data: string,
  value: unknown,
  config: RelayerConfig,
  now: Date,
): OrderContext {
  const context = (value ?? {}) as Partial<OrderContext>;
  const accepted = operation === 'order_v2_release_accepted';
  const fields = ['kind', 'resourceId', 'signBefore', 'instruction'];
  if (accepted) fields.push('inspectionOpenedAt');
  if (Object.keys(context).sort().join() !== fields.sort().join())
    reject('policyContext fields do not match the approved policy shape');
  if (context.kind !== 'order_v2') reject('policyContext kind does not match operation');
  if (typeof context.resourceId !== 'string' || !/^[0-9a-f-]{36}$/.test(context.resourceId))
    reject('policyContext.resourceId must be an order command id');

  const instruction = readInstruction(context.instruction);
  if (operation !== `order_v2_${instruction.action.type}`)
    reject('the order instruction does not match operation');
  const scope = 'request' in instruction ? instruction.request : instruction.binding;
  if (
    scope.chainId !== String(config.chainId) ||
    scope.escrowAddress !== config.orderEscrowV2Address?.toLowerCase() ||
    scope.tokenAddress !== config.usdcAddress.toLowerCase()
  )
    reject('the order belongs to a different deployment');
  if (encode(instruction).toLowerCase() !== data.toLowerCase())
    reject('transaction calldata does not match the order instruction');

  const signBefore = seconds(context.signBefore, 'policyContext.signBefore');
  const nowSeconds = BigInt(Math.floor(now.getTime() / 1000));
  if (signBefore <= nowSeconds || signBefore > nowSeconds + LONGEST_SIGNING_WINDOW_SECONDS)
    reject('the signing time is not valid');
  const ends = [
    ...('expiresAt' in instruction.action ? [instruction.action.expiresAt] : []),
    ...('request' in instruction
      ? [instruction.request.transferValidBefore, instruction.request.policy.fundingExpiresAt]
      : []),
  ];
  if (ends.some((end) => BigInt(end) < signBefore)) reject('the authorization ends too soon');
  requireCompanySignature(instruction, context.inspectionOpenedAt);

  return {
    kind: 'order_v2',
    resourceId: context.resourceId,
    signBefore: String(signBefore),
    instruction,
    ...(accepted ? { inspectionOpenedAt: context.inspectionOpenedAt! } : {}),
  };
}
