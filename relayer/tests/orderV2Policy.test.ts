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
import { validateSigningRequest } from '../src/signingPolicy';
import { config as base, escrowAddress, relayerWallet, usdcAddress } from './helpers';

const buyer = new Wallet(id('synthetic buyer'));
const supplier = new Wallet(id('synthetic supplier'));
const orderEscrowV2Address = '0x3000000000000000000000000000000000000003';
const config = { ...base, orderEscrowV2Address, newTradeIntakePaused: false };
const NOW = 1_800_000_000;
const now = new Date(NOW * 1000);
const open = { assertEnabled: () => undefined };
const openedAt = String(NOW - 100);
const hash = (name: string) => id(name);

const policy = {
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
const terms = {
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
function bind(changes: Partial<typeof terms> = {}) {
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
const binding = bind();

async function acceptance(signer = buyer, bound = binding) {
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

function request(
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

test('signs an acceptance of the buyer for the approved order escrow', async () => {
  const signed = validateSigningRequest(request(await acceptance()), config, now, open);
  expect(signed.policyContext).toMatchObject({ kind: 'order_v2' });
});

test('stays closed while version 2 is not activated, and without its escrow address', async () => {
  const valid = request(await acceptance());
  expect(() => validateSigningRequest(valid, config, now)).toThrow('not activated');
  const unconfigured = { ...config, orderEscrowV2Address: undefined };
  expect(() => validateSigningRequest(valid, unconfigured, now, open)).toThrow('not approved');
});

test('refuses everything that it cannot derive from the signed order', async () => {
  const valid = await acceptance();
  const silence = parseOrderRelayInstructionV2({ binding, action: { type: 'release_expired' } });
  const refused: [unknown, string][] = [
    [request(valid, { to: escrowAddress }), 'recipient is not approved'],
    [request(valid, { to: usdcAddress }), 'recipient is not approved'],
    [
      request(valid, { data: encodeOrderInstructionV2(silence as never) }),
      'does not match the order',
    ],
    [request(valid, { operation: 'order_v2_release_expired' }), 'policy shape'],
    [
      request(valid, { operation: 'order_v2_release_origin' }),
      'not approved for the gasless relayer',
    ],
    [request(valid, { operation: 'create_trade', to: escrowAddress }), 'does not match operation'],
    [request(await acceptance(supplier)), 'did not sign'],
    [request(valid, { context: { inspectionOpenedAt: String(NOW) } }), 'did not sign'],
    [request(valid, { context: { signBefore: String(NOW) } }), 'signing time'],
    [request(valid, { context: { signBefore: String(NOW + 901) } }), 'signing time'],
    [request(valid, { context: { extra: 'field' } }), 'policy shape'],
    [
      request(await acceptance(buyer, bind({ tokenAddress: escrowAddress }))),
      'different deployment',
    ],
    [request(await acceptance(buyer, bind({ escrowAddress }))), 'different deployment'],
    [
      request(silence, { context: { instruction: { binding, action: { type: 'pay' } } } }),
      'not valid',
    ],
  ];
  for (const [input, reason] of refused)
    expect(() => validateSigningRequest(input, config, now, open)).toThrow(reason);
  expect(validateSigningRequest(request(silence), config, now, open).operation).toBe(
    'order_v2_release_expired',
  );
});

test('a pause of new trades stops funding before the instruction is read', () => {
  const paused = { ...config, newTradeIntakePaused: true };
  for (const operation of ['order_v2_fund_order', 'order_v2_approve_enrollment'])
    expect(() =>
      validateSigningRequest(
        { ...request({ binding, action: { type: 'release_expired' } } as never), operation },
        paused,
        now,
        open,
      ),
    ).toThrow('intake is paused');
});
