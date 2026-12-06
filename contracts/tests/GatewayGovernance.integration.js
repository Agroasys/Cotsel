/** SPDX-License-Identifier: Apache-2.0 */
const { expect } = require('chai');
const { ethers } = require('hardhat');
const {
  RpcGovernanceTransactionVerifier,
} = require('../../gateway/src/core/governanceTransactionVerifier');
const { buildSigningPayloadDraft } = require('../../gateway/src/core/governanceSigning');

describe('Gateway recovery transactions against the canonical escrow', () => {
  it('proposes claims recovery and rejects an approval after proposal replacement', async () => {
    const [, oracle, treasury, relayer, first, second, third] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory('MockUSDC')).deploy();
    const escrow = await (
      await ethers.getContractFactory('AgroasysEscrow')
    ).deploy(
      await token.getAddress(),
      oracle.address,
      treasury.address,
      relayer.address,
      [first.address, second.address, third.address],
      2,
      [3600, 600, ethers.id('fixture-only-clearance-policy')],
    );
    const recovery = await ethers.getContractAt(
      'EscrowRecoveryRegistry',
      await escrow.recoveryRegistry(),
    );
    await escrow.connect(first).pauseClaims();
    const config = { chainId: 31337, escrowAddress: await escrow.getAddress() };
    const verifier = new RpcGovernanceTransactionVerifier(
      ethers.provider,
      'local-synthetic-provider',
    );
    async function prepare(signer, method, binding) {
      return buildSigningPayloadDraft(
        config,
        {
          recoveryRegistryAddress: await verifier.resolveRecoveryRegistryAddress(
            config.escrowAddress,
            config.chainId,
          ),
          actionId: 'local-integration',
          intentKey: 'local-integration',
          actionType: 'unpause',
          contractMethod: method,
          unpauseBinding: binding,
          nonce: await signer.getNonce('pending'),
          expiresAt: '2099-01-01T00:00:00.000Z',
          auditReference: 'local-recovery-proof',
        },
        await signer.getAddress(),
      ).txRequest;
    }
    const original = {
      scope: 'CLAIMS',
      tradeId: '0',
      incidentRef: ethers.id('incident-A'),
    };
    await first.sendTransaction(await prepare(first, 'proposeUnpause', original));
    original.proposalHash = await recovery.proposalHash();
    original.proposalNonce = (await recovery.unpauseProposal()).proposalNonce.toString();
    const approval = await prepare(second, 'approveUnpause', original);
    await first.sendTransaction(await prepare(first, 'cancelUnpauseProposal', original));
    const replacement = {
      scope: 'CLAIMS',
      tradeId: '0',
      incidentRef: ethers.id('incident-B'),
    };
    await third.sendTransaction(await prepare(third, 'proposeUnpause', replacement));
    replacement.proposalHash = await recovery.proposalHash();
    replacement.proposalNonce = (await recovery.unpauseProposal()).proposalNonce.toString();
    await expect(second.sendTransaction(approval)).to.be.revertedWithCustomError(
      escrow,
      'EscrowStaleGovernanceProposal',
    );
    expect(await escrow.claimsPaused()).to.equal(true);
    await second.sendTransaction(await prepare(second, 'approveUnpause', replacement));
    expect(await escrow.claimsPaused()).to.equal(false);
    expect(await recovery.hasActiveUnpauseProposal()).to.equal(false);
  });
});
