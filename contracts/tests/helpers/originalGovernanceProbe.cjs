/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { ethers } = require('hardhat');
const { fixture } = require('./clearanceFixture.cjs');
const loadOriginal = require('./originalCohortArtifact.cjs');

async function run() {
  const original = loadOriginal(path.resolve(__dirname, '../../..'));
  assert.ok(original, 'An exact original contract artifact is required');
  const f = await fixture();
  const old = await new ethers.ContractFactory(
    original.artifact.abi,
    original.artifact.bytecode,
    f.deployer,
  ).deploy(
    await f.token.getAddress(),
    f.oracle.address,
    f.treasury.address,
    f.relayer.address,
    [f.first.address, f.second.address, f.third.address],
    2,
  );
  const incident = ethers.encodeBytes32String('RECOVERY-PROBE');
  await old.connect(f.first).pause();
  await old.connect(f.first).proposeUnpause(0, 0, incident);
  const expired = await old.unpauseProposal();
  await ethers.provider.send('evm_setNextBlockTimestamp', [Number(expired.createdAt) + 604801]);
  await old.connect(f.second).approveUnpause();
  assert.equal(await old.paused(), false, 'Original expired approval defect was not reproduced');

  await f.escrow.connect(f.first).pause();
  await f.registry.connect(f.first).proposeUnpause(0, 0, incident);
  const current = await f.registry.unpauseProposal();
  const nonce = await f.registry.proposalNonce(),
    hash = await f.registry.proposalHash();
  await ethers.provider.send('evm_setNextBlockTimestamp', [Number(current.createdAt) + 604801]);
  await assert.rejects(f.registry.connect(f.second).approveUnpause(nonce, hash));
  assert.equal(await f.escrow.paused(), true);
  await f.registry.connect(f.first).cancelUnpauseProposal(nonce, hash);

  await old.connect(f.first).pause();
  await old.connect(f.first).proposeUnpause(0, 0, incident);
  const oldData = old.interface.encodeFunctionData('approveUnpause', []);
  await old.connect(f.first).cancelUnpauseProposal();
  await old.connect(f.first).pauseClaims();
  await old.connect(f.first).proposeUnpause(1, 0, ethers.id('replacement'));
  await f.second.sendTransaction({ to: await old.getAddress(), data: oldData });
  assert.equal(
    await old.claimsPaused(),
    false,
    'Original replacement approval defect was not reproduced',
  );

  await f.registry.connect(f.first).proposeUnpause(0, 0, incident);
  const reviewedNonce = await f.registry.proposalNonce(),
    reviewedHash = await f.registry.proposalHash();
  const boundData = f.registry.interface.encodeFunctionData('approveUnpause', [
    reviewedNonce,
    reviewedHash,
  ]);
  await f.registry.connect(f.first).cancelUnpauseProposal(reviewedNonce, reviewedHash);
  await f.escrow.connect(f.first).pauseClaims();
  await f.registry.connect(f.first).proposeUnpause(1, 0, ethers.id('replacement'));
  await assert.rejects(
    f.second.sendTransaction({ to: await f.registry.getAddress(), data: boundData }),
  );
  assert.equal(await f.escrow.claimsPaused(), true);
  console.log(
    JSON.stringify({
      originalSource: original.sourceCommit,
      originalArtifactSha256: original.artifactSha256,
      expiredApproval: { originalExecuted: true, candidateRejected: true },
      replacementApproval: { originalExecuted: true, candidateRejected: true },
      network: 'in-process Hardhat',
      runtimeAcceptance: false,
    }),
  );
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
