import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readCandidateSource, candidateSourceFile } from '../../lib/release-candidate-source.mjs';
import {
  candidateIdentity,
  candidateIdentityDigest,
} from '../../lib/release-candidate-manifest.mjs';
import { authorityProfileForManifest } from '../../lib/release-authority-profile.mjs';
import { approvalBindings } from '../../lib/contract-cohort-approvals.mjs';
import { sha256Bytes } from '../../lib/cohort-archive-object.mjs';
import { loadStrictRuntimeEnv } from '../../lib/strict-runtime-env.mjs';

const clone = (name) =>
  JSON.parse(
    fs.readFileSync(new URL(`../fixtures/release-evidence/${name}.json`, import.meta.url)),
  );
export const NOW = '2026-12-03T12:00:00.000Z';
export const REDACTED_RUNTIME = Buffer.from(
  'API_SECRET=<redacted:present>\nGATEWAY_NEW_TRADE_INTAKE_PAUSED=false\n',
);
function runtimeDigest() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-runtime-'));
  try {
    const schemaFile = path.join(directory, 'schema.env');
    const envFile = path.join(directory, 'runtime.env');
    fs.writeFileSync(schemaFile, 'API_SECRET=\nGATEWAY_NEW_TRADE_INTAKE_PAUSED=\n');
    fs.writeFileSync(envFile, 'API_SECRET=fixture-secret\nGATEWAY_NEW_TRADE_INTAKE_PAUSED=false\n');
    return loadStrictRuntimeEnv({ envFile, schemaFile, inheritedEnv: {} }).redactedConfigSha256;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
const EXPOSURE_TIME = '2026-12-03T11:45:00.000Z';
const CONTAINMENT_TIME = '2026-12-03T11:30:00.000Z';

export function cohortRollbackFixture(edit = () => {}) {
  const objects = new Map();
  let sequence = 0;
  const put = (candidateId, name, value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    const ref = {
      uri: `s3://fixture-only-archive/${candidateId}/${name}`,
      versionId: `fixture-${++sequence}`,
      sha256: sha256Bytes(bytes),
    };
    objects.set(`${ref.uri}#${ref.versionId}`, { reference: ref, bytes });
    return ref;
  };
  const archive = (candidateId, name, value) => {
    const object = put(candidateId, name, value);
    const receipt = put(candidateId, `${name}.receipt`, {
      schemaVersion: 'cotsel.archive-custody-receipt.v1',
      candidateId,
      object,
      readerIdentity: 'fixture-reader',
      writerIdentity: 'fixture-writer',
      verifiedAt: NOW,
      retentionMode: 'GOVERNANCE',
      retainUntil: '2099-01-01T00:00:00.000Z',
    });
    return { object, receipt };
  };
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const source = readCandidateSource(commit);
  const cohorts = {};
  const contracts = {};
  const identities = {};
  for (const [position, name] of ['current', 'rollback'].entries()) {
    const manifest = clone('candidate-manifest');
    const candidateId = `cotsel-2026-12-03-${name}`;
    manifest.candidateId = candidateId;
    manifest.source.commit = commit;
    manifest.contract.address = `0x${String(position + 1).repeat(40)}`;
    manifest.status = name === 'rollback' ? 'promoted' : 'candidate';
    const contractEvidence = {
      abi: archive(candidateId, 'abi', [{ type: 'function', name: 'syntheticFixture' }]),
      deployedBytecode: archive(candidateId, 'runtime-bytecode', Buffer.from('0x60006000')),
    };
    manifest.contract.abiSha256 = contractEvidence.abi.object.sha256;
    manifest.contract.deployedBytecodeSha256 = contractEvidence.deployedBytecode.object.sha256;
    edit('contractEvidence', name, {
      contract: manifest.contract,
      proofs: contractEvidence,
      archive: (label, value) => archive(candidateId, label, value),
    });
    manifest.rollbackTarget =
      name === 'current'
        ? {
            kind: 'candidate',
            candidateId: 'cotsel-2026-12-03-rollback',
            compatibilityNote: 'Fixture only.',
          }
        : { kind: 'none', compatibilityNote: 'Fixture only.' };
    if (name === 'rollback')
      manifest.approvals = [
        {
          role: 'Release Owner',
          identity: 'astton',
          decision: 'approved',
          decidedAt: '2026-08-06T11:00:00.000Z',
        },
        {
          role: 'Security reviewer',
          identity: 'czpyioe',
          decision: 'approved',
          decidedAt: '2026-08-06T11:00:00.000Z',
        },
        {
          role: 'Operations reviewer',
          identity: 'astton',
          decision: 'approved',
          decidedAt: '2026-08-06T11:00:00.000Z',
        },
      ];
    const artifactEvidence = manifest.artifacts.map((artifact) => {
      if (artifact.sourceRepository === 'Agroasys/Cotsel') artifact.sourceCommit = commit;
      const provenance = archive(
        candidateId,
        `${artifact.name}-provenance`,
        `Fixture provenance for ${artifact.name}`,
      );
      artifact.provenance.sha256 = provenance.object.sha256;
      const proof = { name: artifact.name, provenance };
      if (artifact.sbom.required) {
        proof.sbom = archive(
          candidateId,
          `${artifact.name}-sbom`,
          `Fixture SBOM for ${artifact.name}`,
        );
        artifact.sbom.sha256 = proof.sbom.object.sha256;
      }
      return proof;
    });
    const configuration = {
      schemaVersion: 'cotsel.isolated-contract-cohort.v2',
      tokenAddress: `0x${'7'.repeat(40)}`,
      runtimeConfigurationSha256: sha256Bytes(
        Buffer.from('API_SECRET=<redacted:present>\nGATEWAY_NEW_TRADE_INTAKE_PAUSED=true\n'),
      ),
      candidateId,
      chainId: manifest.chain.chainId,
      contractAddress: manifest.contract.address,
      namespace: `fixture-${name}`,
      intakeEnabled: false,
      retired: false,
      databases: Object.fromEntries(
        manifest.migrations.map((entry) => [entry.component, `${name}_${entry.component}`]),
      ),
      endpoints: Object.fromEntries(
        ['gateway', 'indexer', 'oracle', 'reconciliation', 'treasury', 'relayer'].map((service) => [
          service,
          `https://${name}-${service}.example.test${service === 'relayer' ? ':3300' : ''}`,
        ]),
      ),
      signers: {
        oracle: `0x${String(position + 3).repeat(40)}`,
        relayer: `0x${String(position + 5).repeat(40)}`,
      },
    };
    edit('configuration', name, configuration);
    const configProof = archive(candidateId, 'configuration', configuration);
    manifest.configDigest.sha256 = runtimeDigest();
    const runtimeConfiguration = archive(candidateId, 'runtime-configuration', REDACTED_RUNTIME);
    edit('manifest', name, manifest);
    const identitySha256 = candidateIdentityDigest(manifest);
    identities[name] = identitySha256;
    const index = clone('evidence-index');
    index.candidateId = candidateId;
    index.manifest.sha256 = identitySha256;
    index.environmentReport.manifestSha256 = identitySha256;
    index.environmentReport.configDigestSha256 = manifest.configDigest.sha256;
    const environmentReport = archive(candidateId, 'environment-report', {
      candidateIdentitySha256: identitySha256,
      fixture: true,
    });
    index.environmentReport.sha256 = environmentReport.object.sha256;
    const evidenceArtifacts = index.entries.map((entry, i) => {
      const proof =
        entry.artifact.uri === index.environmentReport.path
          ? environmentReport
          : archive(
              candidateId,
              `evidence-${i}`,
              Buffer.from(`Local simulated evidence ${name} ${i}`),
            );
      entry.artifact.sha256 = proof.object.sha256;
      entry.boundIdentity = candidateIdentity(manifest);
      return { uri: entry.artifact.uri, archive: proof };
    });
    edit('index', name, index);
    const exposure = {
      schemaVersion: 'cotsel.cohort-exposure.v1',
      candidateIdentitySha256: identitySha256,
      chainId: manifest.chain.chainId,
      contractAddress: manifest.contract.address,
      asOfBlock: manifest.contract.deploymentBlock + 10,
      asOfBlockHash: `0x${'3'.repeat(64)}`,
      observedAt: EXPOSURE_TIME,
      activeTradeCount: 1,
      usdcExposureBaseUnits: '100',
      balanceBaseUnits: '100',
      liabilitiesBaseUnits: '100',
      unexplainedExposureBaseUnits: '0',
      pendingUnknownTransactions: 0,
    };
    edit('exposure', name, exposure);
    contracts[name] = {
      address: manifest.contract.address,
      chainId: manifest.chain.chainId,
      deploymentBlock: manifest.contract.deploymentBlock,
      abiSha256: manifest.contract.abiSha256,
      bytecodeSha256: manifest.contract.deployedBytecodeSha256,
      applicationDigest: manifest.artifacts.find((a) => a.name === 'gateway').digest,
      indexerDigest: manifest.artifacts.find((a) => a.name === 'indexer-pipeline').digest,
      activeTradeCount: exposure.activeTradeCount,
      usdcExposureBaseUnits: exposure.usdcExposureBaseUnits,
      exposureAsOfBlock: exposure.asOfBlock,
    };
    cohorts[name] = {
      candidateId,
      manifest: archive(candidateId, 'manifest', manifest),
      evidenceIndex: archive(candidateId, 'evidence-index', index),
      runtimeConfiguration,
      configuration: configProof,
      exposure: archive(candidateId, 'exposure', exposure),
      environmentReport,
      evidenceArtifacts,
      artifactEvidence,
      contractEvidence,
      sourceFiles: source.paths.map((file) => ({
        path: file,
        archive: archive(candidateId, `source/${file}`, candidateSourceFile(source, file)),
      })),
    };
  }
  const controls = {
    intakeStopped: true,
    promotionDisabled: true,
    logsPreserved: true,
    addressQualifiedIndexing: true,
    independentReconciliation: true,
    perAddressMonitoring: true,
  };
  const profile = authorityProfileForManifest({ environment: { name: 'base-sepolia-staging' } });
  const containment = {
    schemaVersion: 'cotsel.cohort-containment.v1',
    recordId: 'fixture-only',
    incidentReference: 'FIXTURE',
    cohortIdentities: identities,
    configurationSha256: Object.fromEntries(
      Object.entries(cohorts).map(([name, cohort]) => [name, cohort.configuration.object.sha256]),
    ),
    controls: structuredClone(controls),
    observedAt: CONTAINMENT_TIME,
  };
  edit('containment', 'current', containment);
  const record = {
    schemaVersion: 'cotsel.contract-cohort-rollback.v2',
    recordId: 'fixture-only',
    incidentReference: 'FIXTURE',
    environment: 'base-sepolia-staging',
    releaseManifest: {
      candidateId: cohorts.current.candidateId,
      sha256: cohorts.current.manifest.object.sha256,
    },
    decision: {
      action: 'dual_cohort',
      owner: 'astton',
      decidedAt: NOW,
      rationale: 'Local simulated verification only.',
    },
    contracts,
    controls,
    compatibility: {
      windowStartsAt: '2026-12-03T00:00:00.000Z',
      windowEndsAt: '2026-12-04T00:00:00.000Z',
      knownLimits: ['No runtime acceptance.'],
    },
    reconciliation: { pendingUnknownTransactions: 0, unexplainedExposureBaseUnits: '0' },
    resumptionRequested: false,
    approvals: Object.entries(approvalBindings(profile)).map(([role, identity]) => ({
      role,
      identity,
      decision: 'pending',
    })),
    containmentEvidence: archive(cohorts.current.candidateId, 'containment', containment),
    cohorts,
    intakeCandidateId: null,
  };
  const readObject = async (ref) => {
    const item = objects.get(`${ref.uri}#${ref.versionId}`);
    if (!item) throw new Error('Archive version is unavailable');
    return Buffer.from(item.bytes);
  };
  return { record, objects, readObject, archive, profile };
}
