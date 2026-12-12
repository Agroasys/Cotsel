/** SPDX-License-Identifier: Apache-2.0 */
import { expect } from 'chai';
import { loadRecoveryPolicy } from '../scripts/lib/recoveryPolicy';

const fixture = {
  DEPLOY_RECOVERY_EVIDENCE_MAX_AGE_SECONDS: '900',
  DEPLOY_RECOVERY_CERTIFICATE_MAX_LIFETIME_SECONDS: '300',
  DEPLOY_RECOVERY_POLICY_DIGEST: '0x' + '1'.repeat(64),
};
describe('Explicit recovery release policy', () => {
  it('rejects missing release values instead of inheriting test or Gateway defaults', () => {
    for (const key of Object.keys(fixture))
      expect(() => loadRecoveryPolicy({ ...fixture, [key]: undefined })).to.throw();
  });
  it('rejects malformed, excessive, zero and uncommitted policy values', () => {
    for (const value of ['0', '-1', '12abc', '1e3', '281474976710656'])
      expect(() =>
        loadRecoveryPolicy({ ...fixture, DEPLOY_RECOVERY_EVIDENCE_MAX_AGE_SECONDS: value }),
      ).to.throw();
    expect(() =>
      loadRecoveryPolicy({
        ...fixture,
        DEPLOY_RECOVERY_CERTIFICATE_MAX_LIFETIME_SECONDS: '604801',
      }),
    ).to.throw();
    expect(() =>
      loadRecoveryPolicy({ ...fixture, DEPLOY_RECOVERY_POLICY_DIGEST: '0x' + '0'.repeat(64) }),
    ).to.throw();
  });
  it('retains the exact explicitly provided policy', () => {
    expect(loadRecoveryPolicy(fixture)).to.deep.equal({
      maxEvidenceAge: 900,
      maxCertificateLifetime: 300,
      verificationPolicyDigest: fixture.DEPLOY_RECOVERY_POLICY_DIGEST,
    });
  });
});
