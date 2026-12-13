/** SPDX-License-Identifier: Apache-2.0 */
const { generateKeyPairSync, sign } = require('node:crypto');
const {
  buildRunManifest,
  manifestBytes,
  findingDigest,
} = require('@agroasys/shared-db/reconciliationEvidence');
const { ruleSetDigest } = require('@agroasys/shared-db/containmentRecovery');
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const rulesVersion = 'cotsel.reconciliation-risk-rules.v1';
const policy = {
  schemaVersion: 'cotsel.reconciliation-clearance-policy.v1',
  maxEvidenceAgeSeconds: 3600,
  maxCertificateLifetimeSeconds: 600,
  rulesVersion,
  publicKeys: { fixture: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
};

function bundle({ incident, context, tradeId, completedAt, prefix = incident }) {
  const opened = `${prefix}-open`,
    cleared = `${prefix}-clear`;
  const finding = {
    runKey: opened,
    tradeId,
    severity: 'CRITICAL',
    mismatchCode: 'AMOUNT_MISMATCH',
    comparedField: 'totalAmountLocked',
    onchainValue: '100',
    indexedValue: '101',
    details: {},
  };
  const entry = {
    tradeId,
    incidentReference: incident,
    episode: 1,
    state: 'RECONCILED_PENDING_APPROVAL',
    openedRunKey: opened,
    clearedRunKey: cleared,
    citedFindings: [{ runKey: opened, digest: findingDigest(finding) }],
  };
  const seal = (runKey, seconds, findings, containments, clearances) => {
    const evidence = {
      runKey,
      status: 'COMPLETED',
      completedAt: new Date(seconds * 1000).toISOString().replace('Z', '').padEnd(26, '0'),
      coverage: {
        fromBlock: '1',
        toBlock: '2',
        complete: true,
        fromTradeId: tradeId,
        toTradeId: tradeId,
      },
      findings,
      scopeTradeIds: [tradeId],
    };
    const manifest = buildRunManifest(evidence, {
      keyId: 'fixture',
      rulesVersion,
      rulesDigest: ruleSetDigest(rulesVersion),
      sealed: { context, containments, clearances },
    });
    return {
      runKey,
      evidence,
      seal: {
        manifest,
        keyId: 'fixture',
        signature: sign('sha256', manifestBytes(manifest), privateKey).toString('base64'),
      },
    };
  };
  const opening = seal(opened, completedAt - 100, [finding], [], []);
  const clearing = seal(
    cleared,
    completedAt,
    [],
    [entry],
    [{ tradeId, incidentReference: incident, episode: 1 }],
  );
  return { tradeId, latest: clearing, runs: { [opened]: opening, [cleared]: clearing } };
}
module.exports = { policy, bundle };
