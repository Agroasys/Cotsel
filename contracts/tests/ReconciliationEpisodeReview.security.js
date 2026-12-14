/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { fixture } = require('./helpers/clearanceFixture.cjs');
const { policy, bundle } = require('./helpers/episodeEvidence.cjs');
const {
  episodePolicyDigest,
  reviewReconciliationEpisode,
} = require('../scripts/lib/reconciliationEpisodeReview');
const { loadReconciliationEpisode } = require('../scripts/lib/loadReconciliationEpisode');

describe('Complete signed reconciliation episode review', () => {
  let f, state, evidence, now, secondIncident;
  beforeEach(async () => {
    f = await fixture({ fund: true, customPolicy: [3600, 600, episodePolicyDigest(policy)] });
    const first = ethers.encodeBytes32String('RECON-FIRST');
    secondIncident = ethers.encodeBytes32String('RECON-SECOND');
    await f.registry.connect(f.first).containReconciliation(0, first);
    await f.registry.connect(f.first).containReconciliation(0, secondIncident);
    await f.registry.connect(f.first).containReconciliation(0, first);
    const deployment = await f.escrow.deploymentTransaction().wait();
    const block = await ethers.provider.getBlock('latest');
    now = (block.timestamp + 10) * 1000;
    state = await loadReconciliationEpisode({
      provider: ethers.provider,
      chainId: 31337,
      escrowAddress: await f.escrow.getAddress(),
      tradeId: 0n,
      deploymentBlock: deployment.blockNumber,
      asOfBlock: block.number,
      asOfBlockHash: block.hash,
    });
    evidence = {
      schemaVersion: 'cotsel.reconciliation-episode-review.v1',
      records: state.entries.map((entry, index) => ({
        incidentRef: entry.incidentRef,
        generation: entry.generation.toString(),
        bundle: bundle({
          incident: ethers.decodeBytes32String(entry.incidentRef),
          prefix: `incident-${index}`,
          context: { chainId: 31337, escrowAddress: state.escrowAddress },
          tradeId: '0',
          completedAt: block.timestamp + 5,
        }),
      })),
    };
    await ethers.provider.send('evm_setNextBlockTimestamp', [Math.floor(now / 1000)]);
    await ethers.provider.send('evm_mine', []);
  });
  function review(overrides = {}) {
    return reviewReconciliationEpisode({
      policy,
      state,
      evidence,
      now,
      incidentRef: secondIncident,
      expiresAt: Math.floor(now / 1000) + 60,
      ...overrides,
    });
  }
  it('reconstructs all registered entries and executes the exact reviewed certificate under quorum', async () => {
    const checked = review();
    assert.equal(checked.incidents.length, 3);
    assert.equal(checked.signingAuthorized, false);
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, secondIncident, checked.encodedCertificate);
    assert.equal(await f.registry.certificateHash(), checked.certificateHash);
    await f.registry
      .connect(f.second)
      .approveUnpause(await f.registry.proposalNonce(), await f.registry.proposalHash());
    assert.equal(await f.escrow.tradePaused(0), false);
  });
  it('rejects omitted, extra, reordered and reassigned incident evidence', () => {
    for (const records of [
      evidence.records.slice(1),
      [...evidence.records, evidence.records[0]],
      [...evidence.records].reverse(),
      evidence.records.map((record, i) => (i === 1 ? { ...record, generation: '999' } : record)),
    ]) {
      assert.throws(
        () => review({ evidence: { ...evidence, records } }),
        /Clearance review refused/,
      );
    }
  });
  it('rejects altered signed findings, another context, unknown keys and unapproved policy', () => {
    const altered = structuredClone(evidence);
    const run = Object.values(altered.records[0].bundle.runs)[0];
    run.evidence.findings[0].indexedValue = '999';
    assert.throws(() => review({ evidence: altered }), /reconciliation_evidence_invalid/);
    assert.throws(
      () => review({ state: { ...state, escrowAddress: f.outsider.address } }),
      /reconciliation_evidence_invalid/,
    );
    assert.throws(() => review({ policy: { ...policy, publicKeys: {} } }), /trusted keys missing/);
    assert.throws(
      () => review({ policy: { ...policy, maxEvidenceAgeSeconds: 3601 } }),
      /policy commitment/,
    );
  });
  it('rejects stale evidence, evidence before renewed containment, excess expiry and changed commitment', () => {
    assert.throws(() => review({ now: now + 3601000 }), /reconciliation_evidence_stale/);
    const entries = state.entries.map((entry) => ({
      ...entry,
      observedAt: Math.floor(now / 1000),
    }));
    assert.throws(() => review({ state: { ...state, entries } }), /predates containment/);
    assert.throws(() => review({ expiresAt: Math.floor(now / 1000) + 601 }), /expiration/);
    assert.throws(
      () => review({ state: { ...state, incidentCommitment: ethers.ZeroHash } }),
      /episode commitment/,
    );
  });
  it('fails safely if a registered incident is reasserted after the review', async () => {
    const checked = review();
    await f.registry.connect(f.first).containReconciliation(0, secondIncident);
    await assert.rejects(
      f.registry
        .connect(f.first)
        .proposeReconciliationUnpause(0, secondIncident, checked.encodedCertificate),
    );
    assert.equal(await f.escrow.tradePaused(0), true);
  });
  it('rechecks the active certificate and rejects containment recorded after approval review', async () => {
    const checked = review();
    await f.registry
      .connect(f.first)
      .proposeReconciliationUnpause(0, secondIncident, checked.encodedCertificate);
    const nonce = await f.registry.proposalNonce();
    const hash = await f.registry.proposalHash();
    const { loadReconciliationEpisode: readEpisode } = require('@agroasys/sdk');
    const active = await readEpisode({
      provider: ethers.provider,
      chainId: 31337,
      escrowAddress: state.escrowAddress,
      tradeId: 0n,
      deploymentBlock: (await f.escrow.deploymentTransaction().wait()).blockNumber,
      activeProposal: {
        nonce,
        hash,
        certificateHash: checked.certificateHash,
        incidentRef: secondIncident,
      },
    });
    assert.equal(active.certificate.hash, checked.certificateHash);
    assert.equal(active.state.proposalNonce, nonce);
    assert.equal(active.state.entries.length, 3);
    await active.assertCurrent();

    await f.registry.connect(f.first).containReconciliation(0, secondIncident);

    await assert.rejects(active.assertCurrent(), /Recovery state changed/);
    await assert.rejects(f.registry.connect(f.second).approveUnpause(nonce, hash));
    assert.equal(await f.escrow.tradePaused(0), true);
  });
  it('rejects a wrong deployment block or replaced canonical block', async () => {
    const deployment = await f.escrow.deploymentTransaction().wait();
    const block = await ethers.provider.getBlock('latest');
    const input = {
      provider: ethers.provider,
      chainId: 31337,
      escrowAddress: state.escrowAddress,
      tradeId: 0n,
      deploymentBlock: deployment.blockNumber,
      asOfBlock: block.number,
      asOfBlockHash: block.hash,
    };
    await assert.rejects(
      loadReconciliationEpisode({ ...input, deploymentBlock: deployment.blockNumber + 1 }),
      /deployment block/,
    );
    await assert.rejects(
      loadReconciliationEpisode({ ...input, asOfBlockHash: ethers.ZeroHash }),
      /block changed/,
    );
  });
});
