/** SPDX-License-Identifier: Apache-2.0 */
import { id, Wallet } from 'ethers';
import {
  buildManagedSignerIntentHash,
  buildOrderAcceptanceTypedDataV2,
  encodeOrderInstructionV2,
  hashOrderFundingV2,
  hashOrderSettlementPolicyV2,
  orderPolicyOfBindingV2,
  parseOrderRelayInstructionV2,
  type OrderRelayRequestV2,
} from '@agroasys/sdk';
import { config as base, relayerWallet, usdcAddress } from '../helpers';

export const buyer = new Wallet(id('synthetic buyer'));
export const supplier = new Wallet(id('synthetic supplier'));
export const orderEscrowV2Address = '0x3000000000000000000000000000000000000003';
export const config = {
  ...base,
  orderEscrowV2: {
    escrowAddress: orderEscrowV2Address,
    codehash: `0x${'c'.repeat(64)}`,
    rpcUrl: 'http://127.0.0.1:1',
  },
  newTradeIntakePaused: false,
};
export const NOW = 1_800_000_000;
export const now = new Date(NOW * 1000);
export const open = { assertEnabled: () => undefined };
export const openedAt = String(NOW - 100);
export const hash = (name: string) => id(name);

export const policy = {
  fundingExpiresAt: String(NOW + 1000),
  originHandoverBy: String(NOW + 2000),
  dispatchBy: String(NOW + 3000),
  deliveryBy: String(NOW + 4000),
  longStopAt: String(NOW + 5000),
  minimumNetGrams: '1',
  maximumNetGrams: '1',
  inspectionSeconds: '100',
  cureSeconds: '100',
  reinspectionSeconds: '100',
  feesKeptBeforeOrigin: '0',
  allowsOriginRefund: true,
  allowsDeemedAcceptance: true,
  originEvidenceHash: hash('origin'),
  destinationEvidenceHash: hash('destination'),
};
export const terms = {
  scopeVersion: 'agroasys.order-funding-binding.v2',
  chainId: String(config.chainId),
  escrowAddress: orderEscrowV2Address,
  tokenAddress: usdcAddress,
  orderKey: hash('order'),
  revision: '1',
  ricardianHash: hash('contract'),
  buyerAddress: buyer.address.toLowerCase(),
  supplierAddress: supplier.address.toLowerCase(),
  totalAmount: '100',
  logisticsAmount: '0',
  platformFeesAmount: '0',
  firstTranche: '60',
  finalTranche: '40',
  fundingTransactionHash: hash('funding'),
  fundingBlockNumber: '1',
  fundingBlockHash: hash('block'),
  policy,
};
/** A binding is valid only with the digest of its own terms, also for another deployment. */
export function bind(changes: Partial<typeof terms> = {}) {
  const bound = { ...terms, ...changes };
  const policyHash = hashOrderSettlementPolicyV2(orderPolicyOfBindingV2(bound as never));
  const agreementDigest = hashOrderFundingV2(
    {
      chainId: BigInt(bound.chainId),
      escrow: bound.escrowAddress,
      asset: bound.tokenAddress,
    },
    {
      orderKey: bound.orderKey,
      revision: BigInt(bound.revision),
      buyer: bound.buyerAddress,
      supplier: bound.supplierAddress,
      ricardianHash: bound.ricardianHash,
      policyHash,
      total: BigInt(bound.totalAmount),
      logisticsFee: BigInt(bound.logisticsAmount),
      platformFees: BigInt(bound.platformFeesAmount),
      firstTranche: BigInt(bound.firstTranche),
      finalTranche: BigInt(bound.finalTranche),
    },
  );
  return { ...bound, policyHash, agreementDigest };
}
export const binding = bind();

export async function acceptance(signer = buyer, bound = binding) {
  const expiresAt = String(NOW + 86_400);
  const { domain, types, value } = buildOrderAcceptanceTypedDataV2(
    { chainId: BigInt(config.chainId), escrow: orderEscrowV2Address },
    {
      orderKey: bound.orderKey,
      fundedAgreement: bound.agreementDigest,
      deliveryEvidence: hash('delivery'),
      inspectionOpenedAt: BigInt(openedAt),
      expiresAt: BigInt(expiresAt),
    },
  );
  return parseOrderRelayInstructionV2({
    binding: bound,
    action: {
      type: 'release_accepted',
      deliveryEvidence: hash('delivery'),
      expiresAt,
      signature: await signer.signTypedData(domain, types, value),
    },
  });
}

export function request(
  instruction: OrderRelayRequestV2,
  changes: { operation?: string; to?: string; data?: string; context?: object } = {},
) {
  const transaction = {
    chainId: config.chainId,
    to: changes.to ?? orderEscrowV2Address,
    data: changes.data ?? encodeOrderInstructionV2(instruction as never),
    value: '0',
    nonce: 3,
    gasLimit: '300000',
    type: 2 as const,
    maxFeePerGasWei: '1000000000',
    maxPriorityFeePerGasWei: '100000000',
  };
  const signerAddress = relayerWallet.address;
  const requestId = 'order-request';
  return {
    custodyMode: 'kms',
    operation: changes.operation ?? `order_v2_${instruction.action.type}`,
    signerAddress,
    requestId,
    intentHash: buildManagedSignerIntentHash({ requestId, signerAddress, ...transaction }),
    transaction,
    policyContext: {
      kind: 'order_v2',
      resourceId: '0a5e7a0e-0000-4000-8000-000000000001',
      signBefore: String(NOW + 300),
      instruction,
      ...(instruction.action.type === 'release_accepted' ? { inspectionOpenedAt: openedAt } : {}),
      ...changes.context,
    },
  };
}
