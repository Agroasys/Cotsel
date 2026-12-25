import { ethers } from 'hardhat';
import {
  buildOrderFundingTypedDataV2,
  escrowPolicyV2,
  hashOrderSettlementPolicyV2,
  parseOrderFundingBindingV2,
  type OrderSettlementPolicyV2,
} from '@agroasys/sdk';

const DAY = 86_400n;

/** Deploys version 2 beside the version 1 contract that supplies its roles. All values are synthetic. */
export async function deployOrderEscrow(remedies = false) {
  const [oracle, treasury, relayer, admin1, admin2, admin3, buyer, supplier] =
    await ethers.getSigners();
  const token = await ethers.deployContract('MockUSDC');
  await token.waitForDeployment();
  const asset = await token.getAddress();
  const recovery = {
    maxEvidenceAge: 3_600,
    maxCertificateLifetime: 600,
    verificationPolicyDigest: ethers.id('local review only'),
  };
  const governance = await ethers.deployContract('AgroasysEscrow', [
    asset,
    oracle.address,
    treasury.address,
    relayer.address,
    [admin1.address, admin2.address, admin3.address],
    2,
    recovery,
  ]);
  const marketplaceNamespace = ethers.id('synthetic marketplace');
  const escrow = await ethers.deployContract('OrderEscrowV2', [
    asset,
    marketplaceNamespace,
    await governance.getAddress(),
    3_600,
    {
      maxFundingLeadSeconds: 10n * DAY,
      maxTradeSeconds: 90n * DAY,
      minInspectionSeconds: DAY,
      maxInspectionSeconds: 7n * DAY,
      maxCureSeconds: 10n * DAY,
      permitsDeemedAcceptance: remedies,
      permitsOriginRefund: remedies,
    },
    recovery,
  ]);
  await escrow.waitForDeployment();
  const deployment = {
    chainId: (await ethers.provider.getNetwork()).chainId,
    escrow: await escrow.getAddress(),
    marketplaceNamespace,
    asset,
  };
  const admins = [admin1, admin2] as const;
  return { buyer, supplier, relayer, oracle, admins, token, escrow, governance, deployment };
}

export async function fundOrder(
  {
    buyer,
    supplier,
    relayer,
    token,
    escrow,
    deployment,
  }: Awaited<ReturnType<typeof deployOrderEscrow>>,
  order = 'synthetic order reference',
  signed: Partial<OrderSettlementPolicyV2> = {},
) {
  const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
  const policy = {
    fundingExpiresAt: now + 4n * DAY,
    originHandoverBy: now + 7n * DAY,
    dispatchBy: now + 9n * DAY,
    deliveryBy: now + 49n * DAY,
    longStopAt: now + 63n * DAY,
    minimumNetGrams: 2_000_000_000n,
    maximumNetGrams: 2_000_000_000n,
    inspectionSeconds: 3n * DAY,
    cureSeconds: 5n * DAY,
    allowsDeemedAcceptance: false,
    reinspectionSeconds: 0n,
    allowsOriginRefund: false,
    feesKeptBeforeOrigin: 0n,
    originEvidenceHash: ethers.id('origin requirements'),
    destinationEvidenceHash: ethers.id('destination requirements'),
    ...signed,
  };
  const agreement = {
    orderId: ethers.id(order),
    revision: 1n,
    buyer: buyer.address,
    supplier: supplier.address,
    ricardianHash: ethers.id('signed fixture'),
    policyHash: hashOrderSettlementPolicyV2(policy),
    total: 112_500_000n,
    logisticsFee: 8_000_000n,
    platformFees: 5_000_000n,
    firstTranche: 59_500_000n,
    finalTranche: 40_000_000n,
  };
  const funding = buildOrderFundingTypedDataV2(deployment, agreement);
  const [buyerConsent, supplierConsent] = await Promise.all([
    buyer.signTypedData(funding.domain, funding.types, funding.value),
    supplier.signTypedData(funding.domain, funding.types, funding.value),
  ]);
  const digest = await escrow.fundingDigest(agreement);
  const transfer = { validAfter: now - 1n, validBefore: now + DAY, nonce: digest };
  const { v, r, s } = ethers.Signature.from(
    await buyer.signTypedData(
      {
        name: 'Mock USDC',
        version: '2',
        chainId: deployment.chainId,
        verifyingContract: deployment.asset,
      },
      {
        ReceiveWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      { from: buyer.address, to: deployment.escrow, value: agreement.total, ...transfer },
    ),
  );
  await token.mint(buyer.address, agreement.total);
  await escrow.connect(relayer).approveEnrollment(agreement, now + 900n);
  const receipt = await (
    await escrow
      .connect(relayer)
      .fundOrder(agreement, escrowPolicyV2(policy), buyerConsent, supplierConsent, {
        ...transfer,
        v,
        r,
        s,
      })
  ).wait();
  if (!receipt) throw new Error('Missing local funding receipt.');
  return { agreement, policy, orderKey: funding.value.orderKey, digest, receipt };
}

/** The binding that the marketplace records after funding, built from the signed fixture. */
export function fundingBinding(
  { deployment }: Awaited<ReturnType<typeof deployOrderEscrow>>,
  { agreement, policy, orderKey, digest, receipt }: Awaited<ReturnType<typeof fundOrder>>,
) {
  return parseOrderFundingBindingV2({
    scopeVersion: 'agroasys.order-funding-binding.v2',
    chainId: String(deployment.chainId),
    escrowAddress: deployment.escrow,
    tokenAddress: deployment.asset,
    orderKey,
    revision: String(agreement.revision),
    agreementDigest: digest,
    policyHash: agreement.policyHash,
    ricardianHash: agreement.ricardianHash,
    buyerAddress: agreement.buyer,
    supplierAddress: agreement.supplier,
    totalAmount: String(agreement.total),
    logisticsAmount: String(agreement.logisticsFee),
    platformFeesAmount: String(agreement.platformFees),
    firstTranche: String(agreement.firstTranche),
    finalTranche: String(agreement.finalTranche),
    fundingTransactionHash: receipt.hash,
    fundingBlockNumber: String(receipt.blockNumber),
    fundingBlockHash: receipt.blockHash,
    policy: Object.fromEntries(
      Object.entries(policy).map(([key, value]) => [
        key,
        typeof value === 'bigint' ? String(value) : value,
      ]),
    ),
  });
}
