/** SPDX-License-Identifier: Apache-2.0 */
import { expect } from 'chai';
import { ethers } from 'hardhat';
import { createRequire } from 'node:module';
import { time } from '@nomicfoundation/hardhat-network-helpers';
import type { AgroasysEscrowHarness } from '../AgroasysEscrow';

export function registerEmergencyTreasurySweepTests(getHarness: () => AgroasysEscrowHarness) {
  it('requires a separate quorum for an emergency Treasury sweep', async function () {
    const {
      escrow,
      usdc,
      treasury,
      oracle,
      admin1,
      admin2,
      operator2,
      createDefaultTrade,
      rotateTreasuryPayoutReceiver,
    } = getHarness();
    const { tradeId, logisticsAmount, platformFeesAmount } = await createDefaultTrade(
      ethers.id('exact-sweep-admin-trade'),
    );
    await escrow.connect(oracle).releaseFundsStage1(tradeId);
    await rotateTreasuryPayoutReceiver(operator2.address);
    const amount = logisticsAmount + platformFeesAmount;
    const batchReference = ethers.id('admin-collected-batch');
    const deadline = (await time.latest()) + 300;

    await expect(
      escrow
        .connect(admin1)
        .claimTreasuryExact(batchReference, amount, operator2.address, deadline),
    ).to.be.revertedWithCustomError(escrow, 'EscrowOnlyTreasuryOrAdmin');
    expect(await escrow.treasurySweepExecuted(batchReference)).to.be.false;
    const registry = await ethers.getContractAt(
      'EscrowRecoveryRegistry',
      await escrow.recoveryRegistry(),
    );
    const sweep = {
      batchReference,
      amount,
      receiver: operator2.address,
      deadline,
      epoch: await escrow.governanceEpoch(),
    };
    const balance = await usdc.balanceOf(operator2.address);
    await expect(
      registry.connect(admin2).executeEmergencyTreasurySweep(sweep),
    ).to.be.revertedWithCustomError(registry, 'EscrowInvalidEmergencyTreasurySweep');
    await registry.connect(admin1).approveEmergencyTreasurySweep(sweep);
    await expect(
      registry.connect(admin1).approveEmergencyTreasurySweep(sweep),
    ).to.be.revertedWithCustomError(registry, 'EscrowAlreadyApproved');
    await expect(
      registry.connect(admin1).executeEmergencyTreasurySweep(sweep),
    ).to.be.revertedWithCustomError(registry, 'EscrowNotEnoughApprovals');
    await expect(
      registry.connect(admin2).executeEmergencyTreasurySweep({ ...sweep, amount: amount - 1n }),
    ).to.be.revertedWithCustomError(registry, 'EscrowInvalidEmergencyTreasurySweep');
    expect(await usdc.balanceOf(operator2.address)).to.equal(balance);
    expect(await escrow.treasurySweepExecuted(batchReference)).to.be.false;

    await registry.connect(admin2).approveEmergencyTreasurySweep({ ...sweep, amount: amount - 1n });
    const execution = await registry.connect(admin2).executeEmergencyTreasurySweep(sweep);
    await expect(execution)
      .to.emit(registry, 'EmergencyTreasurySweepExecuted')
      .withArgs(batchReference, admin2.address)
      .and.to.emit(escrow, 'TreasuryClaimed')
      .withArgs(treasury.address, operator2.address, amount, await registry.getAddress());
    expect(await usdc.balanceOf(operator2.address)).to.equal(balance + amount);
    const receipt = await execution.wait();
    const { verifyTreasuryClaimLog } = createRequire(__filename)(
      '../../../treasury/src/core/treasuryClaimLog',
    );
    const registryAddress = await registry.getAddress();
    const evidence = {
      logs: receipt!.logs,
      emitter: await escrow.getAddress(),
      tokenAddress: await usdc.getAddress(),
      treasuryIdentity: treasury.address,
      expectedBatchReference: batchReference,
      expected: {
        treasuryIdentity: treasury.address,
        payoutReceiver: operator2.address,
        amountRaw: amount.toString(),
        triggeredBy: registryAddress,
      },
    };
    expect(verifyTreasuryClaimLog(evidence).matched).to.be.false;
    expect(
      verifyTreasuryClaimLog({
        ...evidence,
        emergencyExecution: { registry: registryAddress, administrator: admin2.address },
      }),
    ).to.include({ matched: true, exactBatch: true });
    await expect(
      registry.connect(admin2).executeEmergencyTreasurySweep(sweep),
    ).to.be.revertedWithCustomError(registry, 'EscrowInvalidEmergencyTreasurySweep');
  });

  it('rejects an unapproved receiver and drops approvals after their exact deadline', async () => {
    const { escrow, treasury, oracle, admin1, admin2, buyer, createDefaultTrade } = getHarness();
    const trade = await createDefaultTrade(ethers.id('expired-emergency-treasury-sweep'));
    await escrow.connect(oracle).releaseFundsStage1(trade.tradeId);
    const registry = await ethers.getContractAt(
      'EscrowRecoveryRegistry',
      await escrow.recoveryRegistry(),
    );
    const reference = ethers.id('expired-emergency-batch');
    const amount = trade.logisticsAmount + trade.platformFeesAmount;
    const epoch = await escrow.governanceEpoch();
    const deadline = (await time.latest()) + 250;
    const sweep = {
      batchReference: reference,
      amount,
      receiver: treasury.address,
      deadline,
      epoch,
    };
    await expect(
      registry.connect(buyer).approveEmergencyTreasurySweep(sweep),
    ).to.be.revertedWithCustomError(registry, 'EscrowOnlyAdmin');
    await expect(
      registry.connect(admin1).approveEmergencyTreasurySweep({ ...sweep, receiver: buyer.address }),
    ).to.be.revertedWithCustomError(registry, 'EscrowInvalidEmergencyTreasurySweep');
    await expect(
      registry.connect(admin1).approveEmergencyTreasurySweep({ ...sweep, epoch: epoch - 1n }),
    ).to.be.revertedWithCustomError(registry, 'EscrowInvalidEmergencyTreasurySweep');
    await registry.connect(admin1).approveEmergencyTreasurySweep(sweep);
    await time.setNextBlockTimestamp(deadline);
    await expect(
      registry.connect(admin2).executeEmergencyTreasurySweep(sweep),
    ).to.be.revertedWithCustomError(registry, 'EscrowInvalidEmergencyTreasurySweep');
    const replacement = { ...sweep, deadline: deadline + 250 };
    await registry.connect(admin2).approveEmergencyTreasurySweep(replacement);
    await expect(
      registry.connect(admin2).executeEmergencyTreasurySweep(replacement),
    ).to.be.revertedWithCustomError(registry, 'EscrowNotEnoughApprovals');
    expect(await escrow.treasurySweepExecuted(reference)).to.be.false;
  });
}
