// SPDX-License-Identifier: Apache-2.0

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
export const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const SUCCESSOR_SCHEMA = 'cotsel.base-sepolia-staging-contract.v2';
export const ACCEPTANCE_ISSUE = 'https://github.com/Agroasys/Cotsel/issues/639';
export const LEGACY_ACCEPTANCE_EVIDENCE = `${ACCEPTANCE_ISSUE}#issuecomment-5426793276`;

export function fail(message) {
  throw new Error(message);
}

export function requireString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} is required`);
  return value;
}

export function requireAddress(value, label) {
  const address = requireString(value, label);
  if (!ADDRESS_PATTERN.test(address)) fail(`${label} must be an EVM address`);
  return address.toLowerCase();
}

export function requirePositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) fail(`${label} must be a positive integer`);
  return value;
}

export function requireEqual(actual, expected, label) {
  if (actual !== expected) fail(`${label} does not match the accepted contract selection`);
}

export function requireSha256(value, label) {
  const hash = requireString(value, label);
  if (!SHA256_PATTERN.test(hash)) fail(`${label} must be a SHA-256 digest`);
  return hash;
}

export function requireVerified(report, label) {
  if (report?.requested !== true || !['verified', 'already-verified'].includes(report.status)) {
    fail(`${label} must be verified`);
  }
}

function requireHash(value, label) {
  if (!HASH_PATTERN.test(value ?? '') || /^0x0{64}$/i.test(value)) {
    fail(`${label} must be a nonzero bytes32 digest`);
  }
  return value.toLowerCase();
}

export function validateSuccessorSelection({
  manifest,
  deployment,
  deploymentEvidenceSha256,
  requested,
  address,
}) {
  const evidence = manifest.acceptance.evidence;
  if (
    typeof evidence !== 'string' ||
    !evidence.startsWith(`${ACCEPTANCE_ISSUE}#issuecomment-`) ||
    !/^[1-9][0-9]*$/.test(evidence.slice(`${ACCEPTANCE_ISSUE}#issuecomment-`.length)) ||
    evidence === LEGACY_ACCEPTANCE_EVIDENCE
  ) {
    fail(
      'successor acceptance evidence must identify the independent decision for this deployment',
    );
  }
  const verifiedAt = Date.parse(deployment.generatedAt);
  const acceptedAt = Date.parse(manifest.acceptance.acceptedAt);
  if (!Number.isFinite(verifiedAt) || !Number.isFinite(acceptedAt) || acceptedAt < verifiedAt) {
    fail('successor approval date must follow deployment verification');
  }
  requireEqual(
    requireSha256(deploymentEvidenceSha256, 'deployment evidence digest'),
    requireSha256(manifest.deploymentEvidenceSha256, 'accepted deployment evidence digest'),
    'deployment evidence digest',
  );
  requireEqual(requested.gatewayImageTag, manifest.sourceCommit, 'requested Gateway image');
  const registry = requireRecoveryRegistry(manifest, requested.recoveryRegistry);
  const deployed = deployment.contract?.recoveryModule;
  if (!deployed || registry === 'none' || registry === address || /^0x0{40}$/i.test(registry)) {
    fail('successor requires a verified recovery registry distinct from the escrow');
  }
  requireVerified(deployed.verification, 'recovery registry verification');
  requireEqual(
    requireAddress(deployed.address, 'deployed recovery registry'),
    registry,
    'recovery registry',
  );
  requireEqual(
    requireAddress(deployed.escrowAddress, 'recovery registry escrow'),
    address,
    'recovery registry escrow',
  );

  const module = manifest.recoveryModule;
  for (const field of ['abiSha256', 'deployedBytecodeSha256']) {
    requireEqual(
      requireSha256(deployed[field], `recovery registry ${field}`),
      requireSha256(module?.[field], `accepted recovery registry ${field}`),
      `recovery registry ${field}`,
    );
  }
  const policy = module?.policy;
  const constructorPolicy = deployment.contract.constructorArguments?.recoveryPolicy;
  for (const [field, limit] of [
    ['maxEvidenceAge', 2 ** 48 - 1],
    ['maxCertificateLifetime', 604800],
  ]) {
    const duration = requirePositiveInteger(policy?.[field], `recovery policy ${field}`);
    if (duration > limit) fail(`recovery policy ${field} exceeds its limit`);
    requireEqual(deployed[field], duration, `recovery policy ${field}`);
    requireEqual(constructorPolicy?.[field], duration, `constructor recovery policy ${field}`);
  }
  const digest = requireHash(policy.verificationPolicyDigest, 'recovery policy digest');
  requireEqual(
    requireHash(deployed.verificationPolicyDigest, 'registry recovery policy digest'),
    digest,
    'registry recovery policy digest',
  );
  requireEqual(
    requireHash(constructorPolicy?.verificationPolicyDigest, 'constructor recovery policy digest'),
    digest,
    'constructor recovery policy digest',
  );

  const codehash = requireHash(manifest.runtimeCodehash, 'accepted runtime codehash');
  requireEqual(
    requireHash(deployment.artifact.runtimeCodehash, 'verified runtime codehash'),
    codehash,
    'verified runtime codehash',
  );
  requireEqual(
    requireHash(requested.runtimeCodehash, 'requested runtime codehash'),
    codehash,
    'requested runtime codehash',
  );
  const abiFingerprint = requireSha256(
    manifest.indexerAbiFingerprint,
    'accepted indexer ABI fingerprint',
  );
  requireEqual(
    deployment.artifact.indexerAbiFingerprint,
    abiFingerprint,
    'verified indexer ABI fingerprint',
  );
  requireEqual(
    requested.indexerAbiFingerprint,
    abiFingerprint,
    'requested indexer ABI fingerprint',
  );
}

/**
 * The governance scan's expected recovery registry follows the accepted cohort: the manifest's
 * `recoveryRegistry`, or `none` when the accepted escrow has no registry.
 */
export function requireRecoveryRegistry(manifest, requestedRegistry) {
  const expected =
    manifest.recoveryRegistry === undefined || manifest.recoveryRegistry === null
      ? 'none'
      : requireAddress(manifest.recoveryRegistry, 'recoveryRegistry');
  const requested = requireString(requestedRegistry, '--recovery-registry');
  requireEqual(
    requested === 'none' ? 'none' : requireAddress(requested, 'requested recovery registry'),
    expected,
    'requested recovery registry',
  );
  return expected;
}
