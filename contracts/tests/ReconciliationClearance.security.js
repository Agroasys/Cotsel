/** SPDX-License-Identifier: Apache-2.0 */
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');
const { fixture, certificate, encodeCertificate } = require('./helpers/clearanceFixture.cjs');
describe('Revocable reconciliation clearance', () => {
  it('rejects a prepared approval after protective authority is reasserted', async () => {
    const f = await fixture();
    await f.escrow.connect(f.first).pauseClaims();
    await f.registry.connect(f.first).proposeUnpause(1, 0, ethers.id('ordinary-incident'));
    const proposal = await f.registry.unpauseProposal();
    const prepared = await f.registry
      .connect(f.second)
      .approveUnpause.populateTransaction(proposal.proposalNonce, await f.registry.proposalHash());
    await f.registry.connect(f.third).refreshProtection(1, 0);
    await expect(f.second.sendTransaction(prepared)).to.be.revertedWithCustomError(
      f.escrow,
      'EscrowStaleGovernanceProposal',
    );
    expect(await f.escrow.claimsPaused()).to.equal(true);
  });
  it('prevents a generic proposal from bypassing reconciliation containment on trade zero', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident-A'));
    await expect(
      f.registry.connect(f.second).proposeUnpause(2, 0, ethers.id('unrelated-reason')),
    ).to.be.revertedWithCustomError(f.escrow, 'EscrowClearanceRequired');
    expect(await f.escrow.tradePaused(0)).to.equal(true);
  });
  it('requires another current administrator and consumes the exact clearance', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident-A'));
    const cert = await certificate(f);
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, ethers.id('recovery-A'), encodeCertificate(cert));
    await expect(
      f.registry
        .connect(f.first)
        .approveUnpause(cert.proposalNonce, await f.registry.proposalHash()),
    ).to.be.revertedWithCustomError(f.escrow, 'EscrowAlreadyApproved');
    await f.registry
      .connect(f.second)
      .approveUnpause(cert.proposalNonce, await f.registry.proposalHash());
    expect(await f.escrow.tradePaused(0)).to.equal(false);
    expect((await f.registry.protection(2, 0)).restricted).to.equal(false);
    expect((await f.registry.unpauseProposal()).executed).to.equal(true);
    await expect(
      f.registry
        .connect(f.third)
        .approveUnpause(cert.proposalNonce, await f.registry.proposalHash()),
    ).to.be.revertedWithCustomError(f.escrow, 'EscrowNoActiveProposal');
  });
  it('revokes a handed-off approval even when the trade is already paused', async () => {
    const f = await fixture({ fund: true });
    const incident = ethers.id('incident-A');
    await f.registry.connect(f.first).containReconciliation(0, incident);
    const cert = await certificate(f);
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, incident, encodeCertificate(cert));
    const prepared = await f.registry
      .connect(f.second)
      .approveUnpause.populateTransaction(cert.proposalNonce, await f.registry.proposalHash());
    await f.registry.connect(f.third).containReconciliation(0, incident);
    await expect(f.second.sendTransaction(prepared)).to.be.revertedWithCustomError(
      f.escrow,
      'EscrowStaleGovernanceProposal',
    );
    expect(await f.escrow.tradePaused(0)).to.equal(true);
  });
  for (const offset of [-1n, 0n, 1n])
    it(`enforces exclusive certificate expiry at offset ${offset}`, async () => {
      const f = await fixture({ fund: true });
      await f.registry.connect(f.first).containReconciliation(0, ethers.id('expiry-incident'));
      const cert = await certificate(f);
      await f.registry
        .connect(f.first)
        .proposeReconciliationUnpause(0, ethers.id('expiry-recovery'), encodeCertificate(cert));
      await time.setNextBlockTimestamp(cert.expiresAt + offset);
      const approval = f.registry
        .connect(f.second)
        .approveUnpause(cert.proposalNonce, await f.registry.proposalHash());
      if (offset < 0) {
        await approval;
        expect(await f.escrow.tradePaused(0)).to.equal(false);
      } else {
        await expect(approval).to.be.revertedWithCustomError(f.escrow, 'EscrowClearanceExpired');
        expect(await f.escrow.tradePaused(0)).to.equal(true);
      }
    });

  it('denies direct pause callbacks and internal protection hooks to administrators and outsiders', async () => {
    const f = await fixture({ fund: true });
    for (const actor of [f.first, f.outsider]) {
      await expect(
        f.escrow
          .connect(actor)
          .recordRecoveryProposal(f.first.address, 2, 0, ethers.id('forged'), 1, false),
      ).to.be.revertedWithCustomError(f.escrow, 'EscrowOnlyRecoveryEscrow');
      await expect(
        f.escrow.connect(actor).recordRecoveryApproval(f.first.address, 2, false),
      ).to.be.revertedWithCustomError(f.escrow, 'EscrowOnlyRecoveryEscrow');
      await expect(
        f.escrow.connect(actor).applyRecovery(2, 0, false, f.first.address),
      ).to.be.revertedWithCustomError(f.escrow, 'EscrowOnlyRecoveryEscrow');
      await expect(f.registry.connect(actor).protect(2, 0)).to.be.revertedWithCustomError(
        f.registry,
        'EscrowOnlyRecoveryEscrow',
      );
    }
    await expect(
      f.registry.connect(f.outsider).containReconciliation(0, ethers.id('forged')),
    ).to.be.revertedWithCustomError(f.registry, 'EscrowOnlyAdmin');
  });

  it('commits every repeated or concurrent containment without overwriting an earlier incident', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('A'));
    const old = await certificate(f);
    await f.registry.connect(f.second).containReconciliation(0, ethers.id('B'));
    await f.registry.connect(f.third).containReconciliation(0, ethers.id('A'));
    const state = await f.registry.protection(2, 0);
    expect(state.episode).to.equal(old.episode);
    expect(state.generation).to.equal(old.protectionGeneration + 2n);
    expect(state.incidentCommitment).not.to.equal(old.incidentCommitment);
    await expect(
      f.registry
        .connect(f.first)
        .proposeReconciliationUnpause(0, ethers.id('incomplete'), encodeCertificate(old)),
    ).to.be.revertedWithCustomError(f.registry, 'EscrowInvalidClearance');
  });

  const changed = {
    chainId: 84532n,
    escrowAddress: '0x1000000000000000000000000000000000000001',
    scope: 1,
    tradeId: 1n,
    episode: 999n,
    protectionGeneration: 999n,
    incidentCommitment: ethers.id('incomplete-incident-set'),
    evidenceDigest: ethers.ZeroHash,
    verificationPolicyDigest: ethers.id('unreviewed-policy'),
    proposalNonce: 999n,
    governanceEpoch: 999n,
  };
  for (const [field, value] of Object.entries(changed))
    it(`rejects an independently altered certificate ${field}`, async () => {
      const f = await fixture({ fund: true });
      await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident'));
      const cert = await certificate(f, { [field]: value });
      await expect(
        f.registry
          .connect(f.first)
          .proposeReconciliationUnpause(0, ethers.id('recovery'), encodeCertificate(cert)),
      ).to.be.revertedWithCustomError(f.registry, 'EscrowInvalidClearance');
      expect(await f.registry.proposalNonce()).to.equal(0);
      expect(await f.escrow.tradePaused(0)).to.equal(true);
    });

  it('rejects future evidence, stale evidence, excessive lifetime and noncanonical certificate bytes', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident'));
    const now = BigInt((await ethers.provider.getBlock('latest')).timestamp);
    for (const changes of [
      { observedAt: now + 100n },
      { observedAt: now - 3601n },
      { expiresAt: now + 1000n },
      { expiresAt: now },
    ]) {
      const cert = await certificate(f, changes);
      await expect(
        f.registry
          .connect(f.first)
          .proposeReconciliationUnpause(0, ethers.id('recovery'), encodeCertificate(cert)),
      ).to.be.revertedWithCustomError(f.registry, 'EscrowInvalidClearance');
    }
    const encoded = encodeCertificate(await certificate(f));
    await expect(
      f.registry
        .connect(f.first)
        .proposeReconciliationUnpause(0, ethers.id('recovery'), encoded + '00'),
    ).to.be.revertedWithCustomError(f.registry, 'EscrowInvalidClearance');
  });

  it('does not transfer a cancelled certificate or prepared approval to its replacement', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident'));
    const old = await certificate(f);
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, ethers.id('first'), encodeCertificate(old));
    const prepared = await f.registry
      .connect(f.second)
      .approveUnpause.populateTransaction(old.proposalNonce, await f.registry.proposalHash());
    await f.registry
      .connect(f.first)
      .cancelUnpauseProposal(old.proposalNonce, await f.registry.proposalHash());
    await expect(
      f.registry
        .connect(f.third)
        .proposeReconciliationUnpause(0, ethers.id('replay'), encodeCertificate(old)),
    ).to.be.revertedWithCustomError(f.registry, 'EscrowInvalidClearance');
    const replacement = await certificate(f, {
      evidenceDigest: ethers.id('replacement-reviewed-evidence'),
    });
    await f.registry
      .connect(f.third)
      .proposeReconciliationUnpause(0, ethers.id('replacement'), encodeCertificate(replacement));
    await expect(f.second.sendTransaction(prepared)).to.be.revertedWithCustomError(
      f.registry,
      'EscrowStaleGovernanceProposal',
    );
    expect(await f.escrow.tradePaused(0)).to.equal(true);
  });

  it('preserves reconciliation containment through unrelated GLOBAL and CLAIMS recovery', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident'));
    for (const scope of [0, 1]) {
      if (scope === 0) await f.escrow.connect(f.first).pause();
      else await f.escrow.connect(f.first).pauseClaims();
      await f.registry.connect(f.first).proposeUnpause(scope, 0, ethers.id('ordinary-recovery'));
      await f.registry
        .connect(f.second)
        .approveUnpause(
          (await f.registry.unpauseProposal()).proposalNonce,
          await f.registry.proposalHash(),
        );
      expect(await f.escrow.tradePaused(0)).to.equal(true);
      expect((await f.registry.protection(2, 0)).restricted).to.equal(true);
    }
  });

  it('recontains after recovery executes first and opens a new, never-reused episode', async () => {
    const f = await fixture({ fund: true });
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('incident'));
    const cert = await certificate(f);
    const balance = await f.token.balanceOf(await f.escrow.getAddress());
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, ethers.id('recovery'), encodeCertificate(cert));
    await f.registry
      .connect(f.second)
      .approveUnpause(cert.proposalNonce, await f.registry.proposalHash());
    await f.registry.connect(f.third).containReconciliation(0, ethers.id('new-incident'));
    const state = await f.registry.protection(2, 0);
    expect(state.episode).to.equal(cert.episode + 1n);
    expect(state.generation).to.equal(cert.protectionGeneration + 1n);
    expect(await f.escrow.tradePaused(0)).to.equal(true);
    expect(await f.token.balanceOf(await f.escrow.getAddress())).to.equal(balance);
  });

  it('rejects the old approval if a reorganization recreates the same proposal nonce with different facts', async () => {
    const f = await fixture({ fund: true });
    const checkpoint = await ethers.provider.send('evm_snapshot', []);
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('branch-A'));
    const old = await certificate(f);
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, ethers.id('recovery-A'), encodeCertificate(old));
    const reviewedHash = await f.registry.proposalHash();
    const prepared = await f.registry
      .connect(f.second)
      .approveUnpause.populateTransaction(old.proposalNonce, reviewedHash);
    await ethers.provider.send('evm_revert', [checkpoint]);
    await f.registry.connect(f.first).containReconciliation(0, ethers.id('branch-B'));
    const replacement = await certificate(f, { evidenceDigest: ethers.id('branch-B-evidence') });
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, ethers.id('recovery-B'), encodeCertificate(replacement));
    expect(replacement.proposalNonce).to.equal(old.proposalNonce);
    expect(await f.registry.proposalHash()).not.to.equal(reviewedHash);
    await expect(f.second.sendTransaction(prepared)).to.be.revertedWithCustomError(
      f.registry,
      'EscrowStaleGovernanceProposal',
    );
    expect(await f.escrow.tradePaused(0)).to.equal(true);
  });
});
