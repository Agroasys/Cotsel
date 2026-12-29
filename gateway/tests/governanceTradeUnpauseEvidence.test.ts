/** SPDX-License-Identifier: Apache-2.0 */
import type { UnpauseProposalState } from '../src/core/governanceStatusService';
import { createContainmentEvidenceService } from '../src/core/containmentEvidence';
import {
  AbiCoder,
  decodeBytes32String,
  encodeBytes32String,
  keccak256,
  toUtf8Bytes,
  ZeroHash,
} from 'ethers';
import { clearanceCertificateHash } from '@agroasys/sdk';
import {
  episodePolicyDigest,
  verifyReconciliationEpisode,
  type EpisodeReviewPolicy,
  type EpisodeReviewEvidence,
  type EpisodeReviewState,
} from '@agroasys/shared-db/reconciliationEpisode';
import { WRITE_RATE_LIMIT } from '../src/httpSecurity';
import type { ClearanceEpisodeReader } from '../src/core/governanceClearanceReview';
import {
  EVIDENCE_CONTEXT,
  EVIDENCE_KEYS,
  EVIDENCE_PUBLIC_KEYS,
  INCIDENT,
  INCIDENT_REF,
  recoveryBundle,
  attestResponse,
  servingFetch,
} from './support/reconciliationBundles';
import { startGovernanceEvidenceServer as startServer } from './support/governanceEvidenceHarness';
const SIGNER = '0x00000000000000000000000000000000000000aa';

async function approve(baseUrl: string, key: string, clearanceReview?: unknown) {
  const response = await fetch(`${baseUrl}/governance/unpause/proposal/approve/prepare`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer sess-admin',
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      signerWallet: SIGNER,
      clearanceReview,
      audit: {
        reason: 'Approve the governed unpause of a reconciled trade.',
        ticketRef: 'COTSEL-951',
        evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/COTSEL-951' }],
      },
    }),
  });
  return { status: response.status, body: await response.json() };
}

const TRADE_PROPOSAL: UnpauseProposalState = {
  hasActiveProposal: true,
  proposalNonce: '1',
  proposalHash: '0x' + '1'.repeat(64),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  approvalCount: 0,
  executed: false,
  scope: 'TRADE',
  tradeId: '42',
  incidentRef: INCIDENT_REF,
};

/** The real evidence service and verifier, fed signed bundles through fetch. */
function evidence(situation: Parameters<typeof recoveryBundle>[0]) {
  return createContainmentEvidenceService(
    {
      baseUrl: 'http://reconciliation.test',
      publicKeys: EVIDENCE_KEYS,
      timeoutMs: 1000,
      context: EVIDENCE_CONTEXT,
      maxAgeSeconds: 900,
    },
    servingFetch(recoveryBundle(situation)),
  );
}

describe('trade-scoped unpause approval is decided from signed reconciliation evidence (R02)', () => {
  it('refuses certificate approval without complete evidence', async () => {
    const service = evidence('cleared');
    const spy = jest.spyOn(service, 'requireRecovery');
    const { server, baseUrl } = await startServer(
      { ...TRADE_PROPOSAL, clearanceCertificateHash: '0x' + '2'.repeat(64) },
      service,
    );
    try {
      const result = await approve(baseUrl, 'certificate-requires-complete-evidence');
      expect(result.status).toBe(409);
      expect(result.body.error.details.reason).toBe('clearance_review_required');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it('Q2: prepares when the proposal incident has a verified, signed clearance', async () => {
    const { server, baseUrl } = await startServer(TRADE_PROPOSAL, evidence('cleared'));
    try {
      const result = await approve(baseUrl, 'trade-unpause-cleared');
      expect(result.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it.each([null, new Date(Date.now() - 86_400_000).toISOString()])(
    'refuses a proposal that was made before the last divergence (%s)',
    async (createdAt) => {
      const { server, baseUrl } = await startServer(
        { ...TRADE_PROPOSAL, createdAt },
        evidence('cleared'),
      );
      try {
        const result = await approve(baseUrl, 'trade-unpause-old-proposal');
        expect(result.status).toBe(409);
        expect(result.body.error.details.reason).toBe('proposal_predates_divergence');
      } finally {
        server.close();
      }
    },
  );

  it('Q1: prepares the normal quorum unpause when reconciliation positively has no containment', async () => {
    const { server, baseUrl } = await startServer(
      { ...TRADE_PROPOSAL, incidentRef: encodeBytes32String('OPS-20261124-MAINT') },
      evidence('no_containment'),
    );
    try {
      expect((await approve(baseUrl, 'trade-unpause-q1')).status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('refuses replay of an otherwise valid response from a different action lookup', async () => {
    let captured: Response | undefined;
    const live = servingFetch(recoveryBundle('no_containment'));
    const fetchReplay = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!captured) captured = await live(input, init);
      return captured.clone();
    }) as typeof fetch;
    const service = createContainmentEvidenceService(
      {
        baseUrl: 'http://reconciliation.test',
        publicKeys: EVIDENCE_KEYS,
        timeoutMs: 1000,
        context: EVIDENCE_CONTEXT,
        maxAgeSeconds: 900,
      },
      fetchReplay,
    );
    expect(
      (
        await service.requireRecovery({
          tradeId: '42',
          incidentRef: encodeBytes32String('manual-pause'),
        })
      ).decision,
    ).toBe('no_reconciliation_containment');
    await expect(
      service.requireRecovery({ tradeId: '42', incidentRef: encodeBytes32String('manual-pause') }),
    ).rejects.toMatchObject({ details: { detail: 'action_attestation_invalid' } });
  });

  it('rechecks recovery immediately before handing the transaction to the wallet', async () => {
    let reads = 0;
    const service = createContainmentEvidenceService(
      {
        baseUrl: 'http://reconciliation.test',
        publicKeys: EVIDENCE_KEYS,
        timeoutMs: 1000,
        context: EVIDENCE_CONTEXT,
        maxAgeSeconds: 900,
      },
      (async (input) =>
        new Response(
          JSON.stringify(
            await attestResponse(
              recoveryBundle(++reads === 1 ? 'cleared' : 'contained') as object,
              String(input),
            ),
          ),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )) as typeof fetch,
    );
    const { server, baseUrl } = await startServer(TRADE_PROPOSAL, service);
    try {
      const response = await approve(baseUrl, 'changed-before-handoff');
      expect(response.status).toBe(409);
      expect(response.body.error.details.reason).toBe('containment_not_cleared');
    } finally {
      server.close();
    }
  });

  it.each([
    ['still contained', 'contained', TRADE_PROPOSAL, 409, 'containment_not_cleared'],
    [
      'another incident',
      'cleared',
      { ...TRADE_PROPOSAL, incidentRef: encodeBytes32String('RECON-20261124-OTHER001') },
      409,
      'incident_mismatch',
    ],
    [
      'a RECON- incident reconciliation does not hold',
      'no_containment',
      TRADE_PROPOSAL,
      409,
      'reconciliation_incident_without_containment',
    ],
    ['stale evidence', 'stale', TRADE_PROPOSAL, 503, 'reconciliation_evidence_stale'],
  ] as const)(
    'refuses %s before anything is prepared',
    async (label, situation, proposal, status, reason) => {
      const { server, baseUrl } = await startServer(proposal, evidence(situation));
      try {
        const result = await approve(baseUrl, `trade-unpause-${label.replace(/\W+/gu, '-')}`);
        expect(result.status).toBe(status);
        expect(result.body.error.details).toMatchObject({ reason, tradeId: '42' });
      } finally {
        server.close();
      }
    },
  );

  it('fails closed when the gateway has no reconciliation evidence configured', async () => {
    const { server, baseUrl } = await startServer(TRADE_PROPOSAL, undefined);
    try {
      const result = await approve(baseUrl, 'trade-unpause-unconfigured');
      expect(result.status).toBe(503);
      expect(result.body.error.details).toMatchObject({
        reason: 'reconciliation_evidence_unconfigured',
      });
    } finally {
      server.close();
    }
  });

  it('does not consult reconciliation for a global unpause', async () => {
    const service = evidence('contained');
    const spy = jest.spyOn(service, 'requireRecovery');
    const { server, baseUrl } = await startServer(
      {
        ...TRADE_PROPOSAL,
        scope: 'GLOBAL',
        tradeId: '0',
        incidentRef: encodeBytes32String('OPS-GLOBAL'),
      },
      service,
    );
    try {
      expect((await approve(baseUrl, 'global-unpause')).status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});

function completeEpisode() {
  const time = Math.floor(Date.now() / 1000);
  const policy: EpisodeReviewPolicy = {
    schemaVersion: 'cotsel.reconciliation-clearance-policy.v1',
    maxEvidenceAgeSeconds: 900,
    maxCertificateLifetimeSeconds: 600,
    rulesVersion: 'cotsel.reconciliation-risk-rules.v1',
    publicKeys: EVIDENCE_PUBLIC_KEYS,
  };
  const chainId = BigInt(EVIDENCE_CONTEXT.chainId);
  const escrowAddress = EVIDENCE_CONTEXT.escrowAddress;
  const other = encodeBytes32String('RECON-OTHER');
  const entries = [other, INCIDENT_REF, INCIDENT_REF].map((incidentRef, index) => ({
    incidentRef,
    generation: BigInt(index + 1),
    observedAt: time - 360 + index,
  }));
  const incidentCommitment = entries.reduce(
    (commitment, entry) =>
      keccak256(
        AbiCoder.defaultAbiCoder().encode(
          ['bytes32', 'uint256', 'address', 'bytes32', 'uint256', 'bytes32', 'uint256', 'uint256'],
          [
            keccak256(toUtf8Bytes('agroasys.reconciliation-episode.v1')),
            chainId,
            escrowAddress,
            commitment,
            42n,
            entry.incidentRef,
            1n,
            entry.generation,
          ],
        ),
      ),
    ZeroHash,
  );
  const state: EpisodeReviewState = {
    chainId,
    escrowAddress,
    registryAddress: '0x0000000000000000000000000000000000000a01',
    tradeId: 42n,
    episode: 1n,
    generation: 3n,
    incidentCommitment,
    governanceEpoch: 2n,
    proposalNonce: 1n,
    maxEvidenceAge: 900n,
    maxCertificateLifetime: 600n,
    verificationPolicyDigest: episodePolicyDigest(policy),
    entries,
  };
  const evidence: EpisodeReviewEvidence = {
    schemaVersion: 'cotsel.reconciliation-episode-review.v1',
    records: entries.map((entry, i) => ({
      incidentRef: entry.incidentRef,
      generation: entry.generation.toString(),
      bundle: recoveryBundle('cleared', decodeBytes32String(entry.incidentRef), `event-${i}`),
    })),
  };
  const expiresAt = time + 60;
  const hash = clearanceCertificateHash(
    verifyReconciliationEpisode({
      policy,
      evidence,
      state,
      expiresAt,
      incidentRef: INCIDENT_REF,
    }).certificate,
  );
  const assertCurrent = jest.fn(async () => undefined);
  const readEpisode = jest.fn<
    ReturnType<ClearanceEpisodeReader>,
    Parameters<ClearanceEpisodeReader>
  >(async () => ({
    state,
    certificate: { hash, expiresAt },
    assertCurrent,
    block: { hash: INCIDENT_REF, number: 100, timestamp: time },
  }));
  const proposal = { ...TRADE_PROPOSAL, clearanceCertificateHash: hash };
  const review = { proposalHash: proposal.proposalHash, deploymentBlock: 1, policy, evidence };
  const fetchCurrent = jest.fn(servingFetch(evidence.records[evidence.records.length - 1].bundle));
  const live = createContainmentEvidenceService(
    {
      baseUrl: 'http://reconciliation.test',
      publicKeys: EVIDENCE_KEYS,
      timeoutMs: 1000,
      context: EVIDENCE_CONTEXT,
      maxAgeSeconds: 900,
    },
    fetchCurrent,
  );
  return { readEpisode, assertCurrent, proposal, review, live, fetchCurrent };
}

describe('certificate-backed unpause approval', () => {
  it('hands off an approval after verifying all entries, including repeated incidents', async () => {
    const fixture = completeEpisode();
    const { server, baseUrl, governanceActionStore } = await startServer(
      fixture.proposal,
      fixture.live,
      undefined,
      undefined,
      fixture.readEpisode,
    );
    try {
      const result = await approve(baseUrl, 'complete-episode', fixture.review);
      expect(result.status).toBe(200);
      const data = result.body.data;
      expect(
        (await governanceActionStore.get(data.actionId))?.audit.reconciliationEvidence,
      ).toMatchObject({
        decision: 'reconciliation_episode_verified',
        certificateHash: fixture.proposal.clearanceCertificateHash,
        incidents: [
          { incidentRef: encodeBytes32String('RECON-OTHER'), generation: '1' },
          { incidentRef: INCIDENT_REF, generation: '2' },
          { incidentRef: INCIDENT_REF, generation: '3' },
        ],
      });
      expect(fixture.assertCurrent).toHaveBeenCalledTimes(2);
      expect(fixture.fetchCurrent).toHaveBeenCalledTimes(2);
    } finally {
      server.close();
    }
  });

  it.each(['incomplete', 'stale', 'other proposal', 'other certificate'] as const)(
    'refuses %s review before signing preparation',
    async (scenario) => {
      const fixture = completeEpisode();
      if (scenario === 'incomplete') fixture.review.evidence.records.splice(0, 1);
      if (scenario === 'stale')
        fixture.review.evidence.records[0].bundle = recoveryBundle('stale', 'RECON-OTHER');
      if (scenario === 'other proposal') fixture.review.proposalHash = ZeroHash;
      if (scenario === 'other certificate') {
        fixture.review.evidence.records[1].bundle = recoveryBundle(
          'cleared',
          INCIDENT,
          'alternate',
        );
      }
      const { server, baseUrl, verifier } = await startServer(
        fixture.proposal,
        fixture.live,
        undefined,
        undefined,
        fixture.readEpisode,
      );
      try {
        const result = await approve(baseUrl, `refuse-${scenario}`, fixture.review);
        expect(result.status).toBe(409);
        expect(result.body.data).toBeUndefined();
        expect(verifier.simulateTransaction).not.toHaveBeenCalled();
      } finally {
        server.close();
      }
    },
  );

  it('limits repeated signed clearance checks before reading chain state', async () => {
    const fixture = completeEpisode();
    const { server, baseUrl } = await startServer(
      fixture.proposal,
      fixture.live,
      undefined,
      undefined,
      fixture.readEpisode,
    );
    try {
      const { limit } = WRITE_RATE_LIMIT.burst;
      for (let i = 0; i < limit; i += 1) {
        expect((await approve(baseUrl, 'repeated-clearance', fixture.review)).status).toBe(200);
      }
      const blocked = await approve(baseUrl, 'repeated-clearance', fixture.review);
      expect(blocked.status).toBe(429);
      expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);
      expect(fixture.readEpisode).toHaveBeenCalledTimes(limit);
    } finally {
      server.close();
    }
  });

  it('refuses a newly recorded containment before handoff and on replay', async () => {
    const fixture = completeEpisode();
    const { server, baseUrl } = await startServer(
      fixture.proposal,
      fixture.live,
      undefined,
      undefined,
      fixture.readEpisode,
    );
    try {
      fixture.assertCurrent
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('generation advanced'));
      const superseded = await approve(baseUrl, 'changed-before-handoff', fixture.review);
      expect(superseded.status).toBe(409);
      expect(superseded.body.error.details.reason).toBe('clearance_chain_state_changed');
      expect((await approve(baseUrl, 'changed-on-replay', fixture.review)).status).toBe(200);
      fixture.assertCurrent.mockRejectedValue(new Error('generation advanced'));
      const replay = await approve(baseUrl, 'changed-on-replay', fixture.review);
      expect(replay.status).toBe(409);
      expect(replay.body.error.details.reason).toBe('clearance_chain_state_changed');
    } finally {
      server.close();
    }
  });
});
