import { expect } from 'chai';
import hre, { artifacts, ethers } from 'hardhat';
import {
  buildOrderAcceptanceTypedDataV2,
  buildOrderDisputeTypedDataV2,
  buildOrderFundingTypedDataV2,
  hashOrderSettlementPolicyV2,
  orderKeyV2,
  OrderEscrowV2__factory,
  verifyOrderEscrowV2Receipt,
} from '@agroasys/sdk';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { deployOrderEscrow, fundOrder } from './helpers/orderEscrowV2';

const DAY = 86_400n;

describe('OrderEscrowV2 bindings', () => {
  it('matches the separately versioned SDK and indexer ABIs with the compiler artifact', async () => {
    const artifact = await artifacts.readArtifact('OrderEscrowV2');
    const bundled = JSON.parse(
      await readFile(path.resolve(__dirname, '../../indexer/src/abi/OrderEscrowV2.json'), 'utf8'),
    );
    expect(bundled.abi).to.deep.equal(artifact.abi);
    // The coverage tool adds its own code to the contract. The ordinary test run compares the bytes.
    const coverageRunning = '__SOLIDITY_COVERAGE_RUNNING' in hre && hre.__SOLIDITY_COVERAGE_RUNNING;
    if (!coverageRunning) {
      expect(bundled.deployedBytecode).to.equal(artifact.deployedBytecode);
      expect((artifact.deployedBytecode.length - 2) / 2).to.be.lessThan(24_576);
    }
    expect(OrderEscrowV2__factory.createInterface().format(true)).to.deep.equal(
      new ethers.Interface(artifact.abi).format(true),
    );
  });

  it('matches policy, order identity, bilateral funding and buyer acceptance encodings', async () => {
    const { buyer, supplier, escrow, deployment } = await deployOrderEscrow();

    const policyHash = hashOrderSettlementPolicyV2({
      fundingExpiresAt: 4n * DAY,
      originHandoverBy: 7n * DAY,
      dispatchBy: 9n * DAY,
      deliveryBy: 49n * DAY,
      longStopAt: 63n * DAY,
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
    });
    expect(policyHash).to.equal(
      '0x06c972564e4925ac1aa146406821827903fc80e5b30836ad714bb6aafdb81888',
    );

    const agreement = {
      orderId: ethers.zeroPadValue('0x07a5', 32),
      revision: 1n,
      buyer: buyer.address,
      supplier: supplier.address,
      ricardianHash: ethers.id('signed fixture'),
      policyHash,
      total: 112_500_000n,
      logisticsFee: 8_000_000n,
      platformFees: 5_000_000n,
      firstTranche: 59_500_000n,
      finalTranche: 40_000_000n,
    };

    const key = orderKeyV2(deployment.marketplaceNamespace, agreement.orderId);
    expect(await escrow.orderKey(agreement.orderId)).to.equal(key);
    const funding = buildOrderFundingTypedDataV2(deployment, agreement);
    expect(await escrow.fundingDigest(agreement)).to.equal(
      ethers.TypedDataEncoder.hash(funding.domain, funding.types, funding.value),
    );
    const acceptance = buildOrderAcceptanceTypedDataV2(deployment, {
      orderKey: key,
      fundedAgreement: ethers.ZeroHash,
      deliveryEvidence: ethers.ZeroHash,
      inspectionOpenedAt: 0n,
      expiresAt: 123n,
    });
    expect(await escrow.acceptanceDigest(key, acceptance.value.expiresAt)).to.equal(
      ethers.TypedDataEncoder.hash(acceptance.domain, acceptance.types, acceptance.value),
    );
    const dispute = buildOrderDisputeTypedDataV2(deployment, {
      orderKey: key,
      fundedAgreement: ethers.ZeroHash,
      evidence: ethers.id('reported shortage'),
      expiresAt: 123n,
    });
    expect(await escrow.disputeDigest(key, dispute.value.evidence, 123n)).to.equal(
      ethers.TypedDataEncoder.hash(dispute.domain, dispute.types, dispute.value),
    );
  });

  it('requires actual escrow and token movements on the bound chain before exposing receipt evidence', async () => {
    const fixture = await deployOrderEscrow();
    const { buyer, supplier, relayer, oracle, escrow, deployment } = fixture;
    const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
    const { agreement, policy, orderKey, receipt: funded } = await fundOrder(fixture);

    const parties = { orderKey, buyer: buyer.address, supplier: supplier.address };
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId, funded, {
        ...parties,
        action: 'fund',
        amount: agreement.total,
        fundedAgreement: await escrow.fundingDigest(agreement),
        policyHash: agreement.policyHash,
      }),
    ).to.include({ action: 'fund', orderKey, transactionHash: funded.hash });

    const released = await (
      await escrow
        .connect(oracle)
        .releaseOrigin(
          orderKey,
          policy.originEvidenceHash,
          ethers.id('verified origin evidence'),
          policy.minimumNetGrams,
          now,
        )
    ).wait();
    if (!released) throw new Error('Missing local origin-release receipt.');
    const expected = {
      ...parties,
      action: 'release_origin' as const,
      amount: agreement.firstTranche,
      accruedFees: agreement.logisticsFee + agreement.platformFees,
    };
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId, released, expected),
    ).to.include({ action: 'release_origin', orderKey, blockHash: released.blockHash });
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId + 1n, released, expected),
    ).to.equal(null);
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId, released, {
        ...expected,
        orderKey: ethers.id('another order'),
      }),
    ).to.equal(null);
    expect(
      verifyOrderEscrowV2Receipt(
        deployment,
        deployment.chainId,
        {
          status: released.status,
          to: released.to,
          hash: released.hash,
          blockHash: released.blockHash,
          logs: released.logs.filter(
            ({ address }) => address.toLowerCase() !== deployment.asset.toLowerCase(),
          ),
        },
        expected,
      ),
    ).to.equal(null);

    const evidence = ethers.id('reported shortage');
    const dispute = buildOrderDisputeTypedDataV2(deployment, {
      orderKey,
      fundedAgreement: await escrow.fundingDigest(agreement),
      evidence,
      expiresAt: now + DAY,
    });
    const disputed = await (
      await escrow
        .connect(relayer)
        .protectDisputeWithAuthorization(
          orderKey,
          evidence,
          dispute.value.expiresAt,
          await buyer.signTypedData(dispute.domain, dispute.types, dispute.value),
        )
    ).wait();
    if (!disputed) throw new Error('Missing local dispute receipt.');
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId, disputed, {
        ...parties,
        action: 'protect_dispute',
        evidence,
      }),
    ).to.include({ action: 'protect_dispute', orderKey });

    // Governance can be a contract account, so its receipt can name another target than the escrow.
    const remaining = agreement.finalTranche;
    const evidenceOfResolution = ethers.id('signed resolution');
    const [first, second] = fixture.admins;
    await escrow
      .connect(first)
      .proposeResolution(orderKey, remaining - 10_000_000n, 10_000_000n, evidenceOfResolution);
    const settled = await (
      await escrow.connect(second).approveResolution(await escrow.activeResolution(orderKey))
    ).wait();
    if (!settled) throw new Error('Missing local resolution receipt.');
    const settlement = {
      ...parties,
      action: 'resolve_dispute' as const,
      remaining,
      supplierAmount: remaining - 10_000_000n,
      buyerAmount: 10_000_000n,
      feesKept: 0n,
      evidence: evidenceOfResolution,
    };
    const through = (to: string | null) => ({
      status: settled.status,
      to,
      hash: settled.hash,
      blockHash: settled.blockHash,
      logs: settled.logs,
    });
    const multisig = ethers.Wallet.createRandom().address;
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId, through(multisig), settlement),
    ).to.include({ action: 'resolve_dispute', orderKey });
    expect(
      verifyOrderEscrowV2Receipt(deployment, deployment.chainId, through(multisig), {
        ...settlement,
        supplierAmount: remaining,
        buyerAmount: 0n,
      }),
    ).to.equal(null);
    expect(
      verifyOrderEscrowV2Receipt(
        deployment,
        deployment.chainId,
        { ...through(multisig), hash: released.hash, logs: released.logs },
        expected,
      ),
    ).to.equal(null);
  });
});
