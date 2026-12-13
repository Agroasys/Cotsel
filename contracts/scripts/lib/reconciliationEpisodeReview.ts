// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { AbiCoder, encodeBytes32String, keccak256, toUtf8Bytes } from 'ethers';
import { canonicalJson, parsePublicKeys } from '@agroasys/shared-db/reconciliationEvidence';
import { verifyContainmentRecovery, ruleSetDigest } from '@agroasys/shared-db/containmentRecovery';
import { clearanceCertificateHash, encodeClearanceCertificate } from '@agroasys/sdk';

export interface EpisodeReviewPolicy {
  schemaVersion: 'cotsel.reconciliation-clearance-policy.v1';
  maxEvidenceAgeSeconds: number;
  maxCertificateLifetimeSeconds: number;
  rulesVersion: string;
  publicKeys: Record<string, string>;
}
export interface EpisodeReviewState {
  chainId: bigint;
  escrowAddress: string;
  registryAddress: string;
  tradeId: bigint;
  episode: bigint;
  generation: bigint;
  incidentCommitment: string;
  governanceEpoch: bigint;
  nextProposalNonce: bigint;
  maxEvidenceAge: bigint;
  maxCertificateLifetime: bigint;
  verificationPolicyDigest: string;
  entries: Array<{ incidentRef: string; generation: bigint; observedAt: number }>;
}
export interface EpisodeReviewEvidence {
  schemaVersion: 'cotsel.reconciliation-episode-review.v1';
  records: Array<{ incidentRef: string; generation: string; bundle: unknown }>;
}

function requireFact(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Clearance review refused: ${detail}`);
}
function sameKeys(value: object, keys: string[]) {
  requireFact(Object.keys(value).sort().join(',') === keys.sort().join(','), 'unexpected fields');
}
export function episodePolicyDigest(policy: EpisodeReviewPolicy): string {
  sameKeys(policy, ['schemaVersion', 'maxEvidenceAgeSeconds', 'maxCertificateLifetimeSeconds',
    'rulesVersion', 'publicKeys']);
  requireFact(policy.schemaVersion === 'cotsel.reconciliation-clearance-policy.v1', 'policy version');
  for (const value of [policy.maxEvidenceAgeSeconds, policy.maxCertificateLifetimeSeconds]) {
    requireFact(Number.isSafeInteger(value) && value > 0 && value < 2 ** 48, 'policy duration');
  }
  requireFact(policy.maxCertificateLifetimeSeconds <= 604800, 'certificate lifetime');
  requireFact(ruleSetDigest(policy.rulesVersion), 'unknown signed rules');
  requireFact(parsePublicKeys(JSON.stringify(policy.publicKeys)).size > 0, 'trusted keys missing');
  return '0x' + createHash('sha256').update(canonicalJson(policy)).digest('hex');
}
function matchesIncident(ref: string, reference: string): boolean {
  if (ref.toLowerCase() === keccak256(toUtf8Bytes(reference)).toLowerCase()) return true;
  try { return ref.toLowerCase() === encodeBytes32String(reference).toLowerCase(); }
  catch { return false; }
}

/** Offline signed-evidence review. It grants no signing, broadcast, deployment, or intake authority. */
export function reviewReconciliationEpisode(input: {
  policy: EpisodeReviewPolicy;
  state: EpisodeReviewState;
  evidence: EpisodeReviewEvidence;
  incidentRef: string;
  expiresAt: number;
  now?: number;
}) {
  const { policy, state, evidence } = input;
  const now = input.now ?? Date.now();
  const nowSeconds = Math.floor(now / 1000);
  requireFact(Number.isSafeInteger(now) && now > 0, 'invalid review clock');
  requireFact(state.chainId > 0n && state.chainId <= BigInt(Number.MAX_SAFE_INTEGER), 'chain identity');
  const policyDigest = episodePolicyDigest(policy);
  requireFact(policyDigest.toLowerCase() === state.verificationPolicyDigest.toLowerCase(), 'policy commitment');
  requireFact(BigInt(policy.maxEvidenceAgeSeconds) === state.maxEvidenceAge
    && BigInt(policy.maxCertificateLifetimeSeconds) === state.maxCertificateLifetime, 'policy timing');
  sameKeys(evidence, ['schemaVersion', 'records']);
  requireFact(evidence.schemaVersion === 'cotsel.reconciliation-episode-review.v1', 'evidence version');
  requireFact(state.episode > 0n && state.entries.length > 0 && state.entries.length <= 1000, 'episode size');
  requireFact(Array.isArray(evidence.records) && evidence.records.length === state.entries.length, 'complete incident coverage');
  const keys = parsePublicKeys(JSON.stringify(policy.publicKeys));
  const runs = new Map<string, string>();
  const coder = AbiCoder.defaultAbiCoder();
  let commitment = '0x' + '0'.repeat(64);
  let priorGeneration = 0n;
  let observedAt = nowSeconds;
  const summaries = [];
  for (const [index, entry] of state.entries.entries()) {
    requireFact(entry.generation > priorGeneration && entry.generation <= state.generation, 'protection order');
    requireFact(Number.isSafeInteger(entry.observedAt) && entry.observedAt > 0, 'containment time');
    priorGeneration = entry.generation;
    commitment = keccak256(coder.encode(
      ['bytes32','uint256','address','bytes32','uint256','bytes32','uint256','uint256'],
      [keccak256(toUtf8Bytes('agroasys.reconciliation-episode.v1')), state.chainId,
        state.escrowAddress, commitment, state.tradeId, entry.incidentRef, state.episode, entry.generation],
    ));
    const record = evidence.records[index];
    sameKeys(record, ['incidentRef', 'generation', 'bundle']);
    requireFact(record.generation === entry.generation.toString()
      && record.incidentRef.toLowerCase() === entry.incidentRef.toLowerCase(), 'registered incident order');
    const checked = verifyContainmentRecovery(record.bundle, {
      publicKeys: keys, context: { chainId: Number(state.chainId), escrowAddress: state.escrowAddress },
      maxAgeSeconds: policy.maxEvidenceAgeSeconds, now, expectedTradeId: state.tradeId.toString(),
      matchesIncident: (reference) => matchesIncident(entry.incidentRef, reference),
      incidentIsReconciliation: true,
    });
    requireFact(checked.decision === 'reconciliation_recovery_verified',
      checked.decision === 'refused' ? checked.reason : 'incident clearance missing');
    const at = Math.floor(Date.parse(`${checked.evidence.latestCompletedAt}Z`) / 1000);
    requireFact(at >= entry.observedAt && at <= nowSeconds, 'evidence predates containment or is in the future');
    observedAt = Math.min(observedAt, at);
    const bundle = record.bundle as { latest: { runKey: string; seal: { manifest: { rules: { version: string } } } };
      runs: Record<string, { runKey: string; seal: { manifest: unknown } }> };
    requireFact(bundle.latest.seal.manifest.rules.version === policy.rulesVersion, 'unapproved rules');
    for (const run of [bundle.latest, ...Object.values(bundle.runs)]) {
      const digest = canonicalJson(run.seal.manifest);
      requireFact(!runs.has(run.runKey) || runs.get(run.runKey) === digest, 'conflicting signed run identity');
      runs.set(run.runKey, digest);
    }
    summaries.push({ incidentRef: entry.incidentRef, generation: entry.generation.toString(), ...checked.evidence });
  }
  requireFact(commitment.toLowerCase() === state.incidentCommitment.toLowerCase(), 'registered episode commitment');
  requireFact(Number.isSafeInteger(input.expiresAt) && input.expiresAt > nowSeconds
    && input.expiresAt <= nowSeconds + policy.maxCertificateLifetimeSeconds
    && input.expiresAt <= observedAt + policy.maxEvidenceAgeSeconds, 'certificate expiration');
  const evidenceDigest = '0x' + createHash('sha256').update(canonicalJson({
    schemaVersion: evidence.schemaVersion, chainId: state.chainId.toString(),
    escrowAddress: state.escrowAddress.toLowerCase(), registryAddress: state.registryAddress.toLowerCase(),
    tradeId: state.tradeId.toString(), episode: state.episode.toString(),
    protectionGeneration: state.generation.toString(), policyDigest, records: evidence.records,
  })).digest('hex');
  const certificate = {
    chainId: state.chainId, escrowAddress: state.escrowAddress, scope: 2, tradeId: state.tradeId,
    episode: state.episode, protectionGeneration: state.generation,
    incidentCommitment: state.incidentCommitment, evidenceDigest, verificationPolicyDigest: policyDigest,
    observedAt, expiresAt: input.expiresAt, proposalNonce: state.nextProposalNonce,
    governanceEpoch: state.governanceEpoch,
  };
  requireFact(/^0x[0-9a-fA-F]{64}$/.test(input.incidentRef) && !/^0x0{64}$/i.test(input.incidentRef), 'proposal incident');
  return { certificate, certificateHash: clearanceCertificateHash(certificate),
    encodedCertificate: encodeClearanceCertificate(certificate), incidentRef: input.incidentRef,
    evidenceDigest, incidents: summaries, signingAuthorized: false as const };
}
