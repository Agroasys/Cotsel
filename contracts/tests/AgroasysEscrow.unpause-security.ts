/** SPDX-License-Identifier: Apache-2.0 */
import { expect } from 'chai';
import { ethers } from 'hardhat';
import { time } from '@nomicfoundation/hardhat-network-helpers';

async function fixture() {
  const [deployer, oracle, treasury, relayer, first, second, third] = await ethers.getSigners();
  const token = await (await ethers.getContractFactory('MockUSDC', deployer)).deploy();
  const escrow = await (
    await ethers.getContractFactory('AgroasysEscrow', deployer)
  ).deploy(
    await token.getAddress(),
    oracle.address,
    treasury.address,
    relayer.address,
    [first.address, second.address, third.address],
    2,
  );
  await escrow.connect(first).pauseClaims();
  return { escrow, first, second, third };
}

describe('Incident-bound unpause recovery', () => {
  it('keeps claims paused when approval arrives after the proposal lifetime', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('expired-incident'));
    const proposal = await escrow.unpauseProposal();
    await time.setNextBlockTimestamp(
      proposal.createdAt + (await escrow.GOVERNANCE_PROPOSAL_TTL()) + 1n,
    );
    await expect(escrow.connect(second).approveUnpause(1n)).to.be.revertedWithCustomError(
      escrow,
      'EscrowProposalExpired',
    );
    expect(await escrow.claimsPaused()).to.equal(true);
  });

  it('rejects an approval prepared for a cancelled incident after replacement', async () => {
    const { escrow, first, second, third } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('incident-A'));
    const prepared = await escrow.connect(second).approveUnpause.populateTransaction(1n);
    await escrow.connect(first).cancelUnpauseProposal(1n);
    await escrow.connect(third).proposeUnpause(1, 0, ethers.id('incident-B'));
    await expect(second.sendTransaction(prepared)).to.be.revertedWithCustomError(
      escrow,
      'EscrowStaleGovernanceProposal',
    );
    expect(await escrow.claimsPaused()).to.equal(true);
  });

  it('permits approval at the exact expiry boundary', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('boundary-incident'));
    const proposal = await escrow.unpauseProposal();
    await time.setNextBlockTimestamp(proposal.createdAt + (await escrow.GOVERNANCE_PROPOSAL_TTL()));
    await escrow.connect(second).approveUnpause(proposal.proposalNonce);
    expect(await escrow.claimsPaused()).to.equal(false);
  });

  it('does not reuse an approval identity when an incident reference is reused', async () => {
    const { escrow, first, second, third } = await fixture();
    const incident = ethers.id('same-incident');
    await escrow.connect(first).proposeUnpause(1, 0, incident);
    const original = await escrow.unpauseProposal();
    await escrow.connect(first).cancelUnpauseProposal(original.proposalNonce);
    await escrow.connect(third).proposeUnpause(1, 0, incident);
    const replacement = await escrow.unpauseProposal();
    expect(replacement.proposalNonce).to.equal(original.proposalNonce + 1n);
    await expect(
      escrow.connect(second).approveUnpause(original.proposalNonce),
    ).to.be.revertedWithCustomError(escrow, 'EscrowStaleGovernanceProposal');
    await escrow.connect(second).approveUnpause(replacement.proposalNonce);
    expect(await escrow.claimsPaused()).to.equal(false);
  });

  it('does not let a stale cancellation cancel another proposal', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('cancel-A'));
    const original = await escrow.unpauseProposal();
    const cancellation = await escrow
      .connect(first)
      .cancelUnpauseProposal.populateTransaction(original.proposalNonce);
    await escrow.connect(first).cancelUnpauseProposal(original.proposalNonce);
    await escrow.connect(second).proposeUnpause(1, 0, ethers.id('cancel-B'));
    await expect(first.sendTransaction(cancellation)).to.be.revertedWithCustomError(
      escrow,
      'EscrowStaleGovernanceProposal',
    );
    expect((await escrow.unpauseProposal()).incidentRef).to.equal(ethers.id('cancel-B'));
    expect(await escrow.hasActiveUnpauseProposal()).to.equal(true);
  });

  it('rejects the obsolete unbound approval selector', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('legacy-incident'));
    await expect(
      second.sendTransaction({
        to: await escrow.getAddress(),
        data: ethers.id('approveUnpause()').slice(0, 10),
      }),
    ).to.be.reverted;
    expect(await escrow.claimsPaused()).to.equal(true);
  });

  it('invalidates an unpause approval after membership changes', async () => {
    const { escrow, first, second, third } = await fixture();
    const [, , , , , , , replacement] = await ethers.getSigners();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('epoch-incident'));
    const original = await escrow.unpauseProposal();
    await escrow.connect(first).proposeAdminChange(2, third.address, replacement.address, 0);
    await escrow.connect(second).approveAdminChange(0);
    await time.increase(24 * 3600 + 1);
    await escrow.connect(first).executeAdminChange(0);
    await expect(
      escrow.connect(second).approveUnpause(original.proposalNonce),
    ).to.be.revertedWithCustomError(escrow, 'EscrowStaleGovernanceProposal');
    expect(await escrow.claimsPaused()).to.equal(true);
  });

  it('allows another administrator to cancel the exact expired proposal', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('cancel-expired'));
    const proposal = await escrow.unpauseProposal();
    await time.increase((await escrow.GOVERNANCE_PROPOSAL_TTL()) + 1n);
    await escrow.connect(second).cancelUnpauseProposal(proposal.proposalNonce);
    expect(await escrow.hasActiveUnpauseProposal()).to.equal(false);
    expect(await escrow.claimsPaused()).to.equal(true);
  });

  it('permits approval one second before the expiry boundary', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('before-boundary'));
    const proposal = await escrow.unpauseProposal();
    await time.setNextBlockTimestamp(
      proposal.createdAt + (await escrow.GOVERNANCE_PROPOSAL_TTL()) - 1n,
    );
    await escrow.connect(second).approveUnpause(proposal.proposalNonce);
    expect(await escrow.claimsPaused()).to.equal(false);
  });

  it('invalidates pending unpause approvals when the threshold changes', async () => {
    const { escrow, first, second } = await fixture();
    const [, , , , , , , fourth] = await ethers.getSigners();
    await escrow.connect(first).proposeAdminChange(0, ethers.ZeroAddress, fourth.address, 0);
    await escrow.connect(second).approveAdminChange(0);
    await time.increase(24 * 3600 + 1);
    await escrow.connect(first).executeAdminChange(0);
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('threshold-change'));
    const proposal = await escrow.unpauseProposal();
    await escrow.connect(first).proposeAdminChange(3, ethers.ZeroAddress, ethers.ZeroAddress, 3);
    await escrow.connect(second).approveAdminChange(1);
    await time.increase(24 * 3600 + 1);
    await escrow.connect(first).executeAdminChange(1);
    await expect(
      escrow.connect(second).approveUnpause(proposal.proposalNonce),
    ).to.be.revertedWithCustomError(escrow, 'EscrowStaleGovernanceProposal');
    expect(await escrow.claimsPaused()).to.equal(true);
  });

  it('refuses recovery approval from a removed administrator after replacement', async () => {
    const { escrow, first, second, third } = await fixture();
    const [, , , , , , , replacement] = await ethers.getSigners();
    await escrow.connect(first).proposeAdminChange(2, third.address, replacement.address, 0);
    await escrow.connect(second).approveAdminChange(0);
    await time.increase(24 * 3600 + 1);
    await escrow.connect(first).executeAdminChange(0);
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('removed-administrator'));
    const proposal = await escrow.unpauseProposal();
    await expect(
      escrow.connect(third).approveUnpause(proposal.proposalNonce),
    ).to.be.revertedWithCustomError(escrow, 'EscrowOnlyAdmin');
    expect(await escrow.claimsPaused()).to.equal(true);
    await escrow.connect(replacement).approveUnpause(proposal.proposalNonce);
    expect(await escrow.claimsPaused()).to.equal(false);
  });

  it('does not allow the proposer to supply the independent recovery approval', async () => {
    const { escrow, first, second } = await fixture();
    await escrow.connect(first).proposeUnpause(1, 0, ethers.id('independent-approval'));
    const proposal = await escrow.unpauseProposal();
    await expect(
      escrow.connect(first).approveUnpause(proposal.proposalNonce),
    ).to.be.revertedWithCustomError(escrow, 'EscrowAlreadyApproved');
    expect(await escrow.claimsPaused()).to.equal(true);
    await escrow.connect(second).approveUnpause(proposal.proposalNonce);
    expect(await escrow.claimsPaused()).to.equal(false);
  });
});
