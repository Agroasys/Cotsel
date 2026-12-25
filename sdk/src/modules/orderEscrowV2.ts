import { AbiCoder, id, keccak256, TypedDataEncoder, type TypedDataField } from 'ethers';

export type OrderSettlementPolicyV2 = {
  fundingExpiresAt: bigint;
  originHandoverBy: bigint;
  dispatchBy: bigint;
  deliveryBy: bigint;
  longStopAt: bigint;
  minimumNetGrams: bigint;
  maximumNetGrams: bigint;
  inspectionSeconds: bigint;
  cureSeconds: bigint;
  allowsDeemedAcceptance: boolean;
  /** Inspection time after a material delivery correction. Zero means silence never counts then. */
  reinspectionSeconds: bigint;
  /** Whether the buyer is refunded when the supplier never hands the goods over. */
  allowsOriginRefund: boolean;
  /** Fees kept if the order ends before the origin release, in token base units. */
  feesKeptBeforeOrigin: bigint;
  originEvidenceHash: string;
  destinationEvidenceHash: string;
};

export type OrderFundingAgreementV2 = {
  orderId: string;
  revision: bigint;
  buyer: string;
  supplier: string;
  ricardianHash: string;
  policyHash: string;
  total: bigint;
  logisticsFee: bigint;
  platformFees: bigint;
  firstTranche: bigint;
  finalTranche: bigint;
};

export type OrderEscrowDomainV2 = {
  chainId: bigint;
  escrow: string;
};

const identityTypeHash = id('CotselOrderIdentity(bytes32 marketplaceNamespace,bytes32 orderId)');

function policyFields(): TypedDataField[] {
  return [
    { name: 'fundingExpiresAt', type: 'uint64' },
    { name: 'originHandoverBy', type: 'uint64' },
    { name: 'dispatchBy', type: 'uint64' },
    { name: 'deliveryBy', type: 'uint64' },
    { name: 'longStopAt', type: 'uint64' },
    { name: 'minimumNetGrams', type: 'uint64' },
    { name: 'maximumNetGrams', type: 'uint64' },
    { name: 'inspectionSeconds', type: 'uint32' },
    { name: 'cureSeconds', type: 'uint32' },
    { name: 'allowsDeemedAcceptance', type: 'bool' },
    { name: 'reinspectionSeconds', type: 'uint32' },
    { name: 'allowsOriginRefund', type: 'bool' },
    { name: 'feesKeptBeforeOrigin', type: 'uint64' },
    { name: 'originEvidenceHash', type: 'bytes32' },
    { name: 'destinationEvidenceHash', type: 'bytes32' },
  ];
}

function domainFor({ chainId, escrow }: OrderEscrowDomainV2) {
  return { name: 'Cotsel Order Escrow', version: '2', chainId, verifyingContract: escrow };
}

export function hashOrderSettlementPolicyV2(policy: OrderSettlementPolicyV2): string {
  return TypedDataEncoder.hashStruct(
    'OrderSettlementPolicy',
    { OrderSettlementPolicy: policyFields() },
    policy,
  );
}

export function orderKeyV2(marketplaceNamespace: string, orderId: string): string {
  const encoded = AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'bytes32', 'bytes32'],
    [identityTypeHash, marketplaceNamespace, orderId],
  );
  return keccak256(encoded);
}

export function buildOrderFundingTypedDataV2(
  deployment: OrderEscrowDomainV2 & { marketplaceNamespace: string; asset: string },
  agreement: OrderFundingAgreementV2,
) {
  const { orderId, ...terms } = agreement;
  return orderFundingTypedData(deployment, {
    ...terms,
    orderKey: orderKeyV2(deployment.marketplaceNamespace, orderId),
  });
}

/** The digest both companies signed, for a reader that knows only the order key. */
export function hashOrderFundingV2(
  deployment: OrderEscrowDomainV2 & { asset: string },
  terms: Omit<OrderFundingAgreementV2, 'orderId'> & { orderKey: string },
): string {
  const { domain, types, value } = orderFundingTypedData(deployment, terms);
  return TypedDataEncoder.hash(domain, types, value);
}

function orderFundingTypedData(
  deployment: OrderEscrowDomainV2 & { asset: string },
  terms: Omit<OrderFundingAgreementV2, 'orderId'> & { orderKey: string },
) {
  return {
    domain: domainFor(deployment),
    types: {
      OrderFunding: [
        { name: 'orderKey', type: 'bytes32' },
        { name: 'revision', type: 'uint64' },
        { name: 'asset', type: 'address' },
        { name: 'buyer', type: 'address' },
        { name: 'supplier', type: 'address' },
        { name: 'ricardianHash', type: 'bytes32' },
        { name: 'policyHash', type: 'bytes32' },
        { name: 'total', type: 'uint256' },
        { name: 'logisticsFee', type: 'uint256' },
        { name: 'platformFees', type: 'uint256' },
        { name: 'firstTranche', type: 'uint256' },
        { name: 'finalTranche', type: 'uint256' },
      ],
    },
    value: { ...terms, asset: deployment.asset },
  };
}

export function buildOrderAcceptanceTypedDataV2(
  deployment: OrderEscrowDomainV2,
  acceptance: {
    orderKey: string;
    fundedAgreement: string;
    deliveryEvidence: string;
    inspectionOpenedAt: bigint;
    expiresAt: bigint;
  },
) {
  return {
    domain: domainFor(deployment),
    types: {
      OrderAcceptance: [
        { name: 'orderKey', type: 'bytes32' },
        { name: 'fundedAgreement', type: 'bytes32' },
        { name: 'deliveryEvidence', type: 'bytes32' },
        { name: 'inspectionOpenedAt', type: 'uint64' },
        { name: 'expiresAt', type: 'uint64' },
      ],
    },
    value: acceptance,
  };
}

/** Lets a company without gas protect an order. The relayer submits the signature. */
export function buildOrderDisputeTypedDataV2(
  deployment: OrderEscrowDomainV2,
  dispute: { orderKey: string; fundedAgreement: string; evidence: string; expiresAt: bigint },
) {
  return {
    domain: domainFor(deployment),
    types: {
      OrderDispute: [
        { name: 'orderKey', type: 'bytes32' },
        { name: 'fundedAgreement', type: 'bytes32' },
        { name: 'evidence', type: 'bytes32' },
        { name: 'expiresAt', type: 'uint64' },
      ],
    },
    value: dispute,
  };
}
