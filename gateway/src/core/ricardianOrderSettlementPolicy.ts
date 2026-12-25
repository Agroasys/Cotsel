/** SPDX-License-Identifier: Apache-2.0 */
import { hashOrderSettlementPolicyV2, type OrderSettlementPolicyV2 } from '@agroasys/sdk';
import { id } from 'ethers';
import { GatewayError } from '../errors';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const invalid = (): never => {
  throw new GatewayError(
    400,
    'VALIDATION_ERROR',
    'Order settlement policy differs from the Ricardian terms',
  );
};

function uint(value: unknown, bits: number): bigint {
  const decimal = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof decimal !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(decimal)) return invalid();
  const amount = BigInt(decimal);
  return amount < 1n << BigInt(bits) ? amount : invalid();
}

function hash(value: unknown): string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value) ? value : invalid();
}

/**
 * The signed terms say where an independent inspection is due. Each of those places needs the appointed
 * inspector. Carriers and facilities confirm their own records elsewhere, so no other stage needs one.
 */
function coversAgreedInspections(readable: Record<string, unknown>): boolean {
  const required = [
    ...(readable.originIndependentInspectionRequired === true ? ['origin_custody'] : []),
    ...(readable.destinationIndependentInspectionRequired === true ? ['destination_receipt'] : []),
  ];
  if (readable.inspectorAppointment === undefined) return required.length === 0;
  return isInspectorAppointment(readable.inspectorAppointment, required);
}

function isInspectorAppointment(value: unknown, required: string[]): boolean {
  const appointment = asRecord(value);
  const stages = appointment?.stages;
  return (
    typeof appointment?.inspectorUserId === 'number' &&
    Number.isSafeInteger(appointment.inspectorUserId) &&
    appointment.inspectorUserId > 0 &&
    Array.isArray(stages) &&
    stages.length > 0 &&
    new Set(stages).size === stages.length &&
    stages.every((stage) => stage === 'origin_custody' || stage === 'destination_receipt') &&
    required.every((stage) => stages.includes(stage)) &&
    typeof appointment.validFrom === 'string' &&
    typeof appointment.validUntil === 'string' &&
    Date.parse(appointment.validFrom) < Date.parse(appointment.validUntil)
  );
}

/** The normal Ricardian registry hashes the supplied snapshot after this consistency check. */
export function assertRicardianOrderSettlementPolicy(document: Record<string, unknown>): void {
  const readable = asRecord(document.fulfillment_verification);
  if (!readable || !Object.prototype.hasOwnProperty.call(readable, 'settlementPolicy')) return;
  const commitment = asRecord(readable.settlementPolicy);
  const executable = asRecord(commitment?.terms);
  if (
    readable.version !== 1 ||
    commitment?.protocol !== 'order_v2' ||
    !executable ||
    typeof executable.allowsDeemedAcceptance !== 'boolean' ||
    typeof executable.allowsOriginRefund !== 'boolean' ||
    Object.keys(executable).length !== 15 ||
    executable.allowsDeemedAcceptance !== (readable.deemedAcceptanceAllowed ?? false) ||
    !coversAgreedInspections(readable) ||
    !['platform', 'documented', undefined].includes(readable.inspectionNotice as string | undefined)
  )
    return invalid();

  const policy: OrderSettlementPolicyV2 = {
    fundingExpiresAt: uint(executable.fundingExpiresAt, 64),
    originHandoverBy: uint(executable.originHandoverBy, 64),
    dispatchBy: uint(executable.dispatchBy, 64),
    deliveryBy: uint(executable.deliveryBy, 64),
    longStopAt: uint(executable.longStopAt, 64),
    minimumNetGrams: uint(executable.minimumNetGrams, 64),
    maximumNetGrams: uint(executable.maximumNetGrams, 64),
    inspectionSeconds: uint(executable.inspectionSeconds, 32),
    cureSeconds: uint(executable.cureSeconds, 32),
    allowsDeemedAcceptance: executable.allowsDeemedAcceptance === true,
    reinspectionSeconds: uint(executable.reinspectionSeconds, 32),
    allowsOriginRefund: executable.allowsOriginRefund === true,
    feesKeptBeforeOrigin: uint(executable.feesKeptBeforeOrigin, 64),
    originEvidenceHash: hash(executable.originEvidenceHash),
    destinationEvidenceHash: hash(executable.destinationEvidenceHash),
  };
  const signedDelivery =
    typeof readable.destinationDeliveryDeadline === 'string'
      ? Date.parse(readable.destinationDeliveryDeadline) / 1000
      : NaN;
  const signedInspection = uint(readable.inspectionHours, 32) * 3600n;
  const remaining = policy.longStopAt - policy.deliveryBy;
  if (
    !Number.isSafeInteger(signedDelivery) ||
    BigInt(signedDelivery) !== policy.deliveryBy ||
    uint(readable.minimumNetGrams, 64) !== policy.minimumNetGrams ||
    uint(readable.maximumNetGrams, 64) !== policy.maximumNetGrams ||
    signedInspection !== policy.inspectionSeconds ||
    signedInspection === 0n ||
    policy.minimumNetGrams === 0n ||
    policy.minimumNetGrams > policy.maximumNetGrams ||
    policy.fundingExpiresAt === 0n ||
    policy.fundingExpiresAt >= policy.originHandoverBy ||
    policy.originHandoverBy > policy.dispatchBy ||
    policy.dispatchBy >= policy.deliveryBy ||
    remaining < signedInspection ||
    remaining < policy.cureSeconds ||
    (policy.reinspectionSeconds !== 0n && !policy.allowsDeemedAcceptance) ||
    hash(commitment.policyHash) !== hashOrderSettlementPolicyV2(policy)
  )
    return invalid();

  const origin = asRecord(readable.originCustody);
  if (
    !origin ||
    !nonEmpty(origin.location) ||
    !nonEmpty(origin.receivingParty) ||
    !nonEmpty(readable.destinationHandoverLocation) ||
    !nonEmpty(readable.destinationReceivingParty) ||
    !nonEmpty(readable.inspectionLocation)
  )
    return invalid();

  const documents = readable.requiredDocuments === undefined ? [] : readable.requiredDocuments;
  if (!Array.isArray(documents) || documents.length > 24) return invalid();
  const byStage = {
    origin_custody: new Map<string, string[]>(),
    destination_receipt: new Map<string, string[]>(),
  };
  for (const value of documents) {
    const rule = asRecord(value);
    if (
      !rule ||
      (rule.stage !== 'origin_custody' && rule.stage !== 'destination_receipt') ||
      typeof rule.key !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(rule.key) ||
      !nonEmpty(rule.issuer) ||
      typeof rule.responsibleParty !== 'string' ||
      !['buyer', 'supplier', 'carrier', 'operations'].includes(rule.responsibleParty)
    )
      return invalid();
    const stage = byStage[rule.stage];
    if (stage.has(rule.key)) return invalid();
    stage.set(rule.key, [rule.key, rule.issuer, rule.responsibleParty]);
  }
  const ordered = (rules: Map<string, string[]>) =>
    [...rules.entries()]
      .sort(([left], [right]) => (left < right ? -1 : Number(left > right)))
      .map(([, rule]) => rule);
  const receiver = readable.destinationReceivingFacilityUserId;
  if (
    (receiver === undefined && readable.destinationReceiptMode !== 'assigned_carrier') ||
    (receiver !== undefined &&
      (readable.destinationReceiptMode !== 'receiving_facility' ||
        typeof receiver !== 'number' ||
        !Number.isSafeInteger(receiver) ||
        receiver < 1 ||
        receiver > 2147483647))
  )
    return invalid();
  if (
    policy.originEvidenceHash !==
      id(
        JSON.stringify([
          'agroasys.origin-evidence.v1',
          origin.location,
          origin.receivingParty,
          readable.originIndependentInspectionRequired === true,
          ordered(byStage.origin_custody),
        ]),
      ) ||
    policy.destinationEvidenceHash !==
      id(
        JSON.stringify([
          'agroasys.destination-evidence.v1',
          readable.destinationHandoverLocation,
          readable.destinationReceivingParty,
          readable.inspectionLocation,
          receiver ?? null,
          readable.destinationIndependentInspectionRequired === true,
          readable.inspectionNotice ?? 'documented',
          ordered(byStage.destination_receipt),
        ]),
      )
  )
    return invalid();
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
