// SPDX-License-Identifier: Apache-2.0
export interface RecoveryPolicy {
  maxEvidenceAge: number;
  maxCertificateLifetime: number;
  verificationPolicyDigest: string;
}

/** Deployment has no fallback values. Fixture policy belongs exclusively in tests. */
export function loadRecoveryPolicy(env: NodeJS.ProcessEnv): RecoveryPolicy {
  const seconds = (name: string): number => {
    const value = env[name]?.trim();
    if (!value || !/^[1-9][0-9]*$/.test(value) || BigInt(value) >= 2n ** 48n) {
      throw new Error(`${name} requires an explicit positive uint48 number of seconds`);
    }
    return Number(value);
  };
  const maxEvidenceAge = seconds('DEPLOY_RECOVERY_EVIDENCE_MAX_AGE_SECONDS');
  const maxCertificateLifetime = seconds('DEPLOY_RECOVERY_CERTIFICATE_MAX_LIFETIME_SECONDS');
  if (maxCertificateLifetime > 7 * 24 * 3600) {
    throw new Error('Recovery certificate lifetime exceeds the governance proposal lifetime');
  }
  const verificationPolicyDigest = env.DEPLOY_RECOVERY_POLICY_DIGEST?.trim();
  if (!verificationPolicyDigest || !/^0x[0-9a-fA-F]{64}$/.test(verificationPolicyDigest)
      || /^0x0{64}$/i.test(verificationPolicyDigest)) {
    throw new Error('DEPLOY_RECOVERY_POLICY_DIGEST requires the explicit nonzero bytes32 reviewed policy digest');
  }
  return { maxEvidenceAge, maxCertificateLifetime, verificationPolicyDigest: verificationPolicyDigest.toLowerCase() };
}
