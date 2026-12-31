#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  matchesVerifiedDisposition,
  productionDispositionFailure,
} from './dependency-disposition.mjs';
import { verifiedProductionDispositions } from './production-dependency-dispositions.mjs';

const locallyPatchedAdvisories = new Map([
  [
    'GHSA-c6wh-w8c3-cv3g',
    {
      moduleName: 'glob',
      severity: 'moderate',
      versions: new Set(['5.0.15', '7.1.7', '7.2.3', '8.1.0', '10.5.0', '13.0.6']),
      vulnerableVersions: '<=14.0.5',
      patchedVersions: '>=14.0.6',
      overviewHash: '0df3103b7dcb67980591399e57a75cb52bd2780922674762d8df9473753b8839',
      upstreamCommit: 'd8b40c210067cbdc29cfb6615e5a750f2106ba86',
      disposition:
        'hash-pinned installed ignore implementations predate the affected root-pattern construction',
    },
  ],
  [
    'GHSA-qxr8-q827-836c',
    {
      moduleName: 'glob',
      severity: 'moderate',
      versions: new Set(['13.0.6']),
      vulnerableVersions: '>=13.0.5 <=14.0.5',
      patchedVersions: '>=14.0.6',
      overviewHash: '9eb18517067e2de611427e73a639af256a4c0d8d74579a7684f1752cf4315a4e',
      patchFile: 'patches/glob@13.0.6.patch',
      disposition:
        'ignore expansion uses the same 10000-row bound as ordinary patterns; regression tested',
    },
  ],
  [
    'GHSA-c859-jr93-m5j4',
    {
      moduleName: 'minimatch',
      severity: 'moderate',
      versions: new Set(['9.0.9', '10.2.5', '10.2.6']),
      vulnerableVersions: '>=7.4.0 <=11.0.7',
      patchedVersions: '>=11.0.8',
      overviewHash: '6d734a00f351b38e996917e7cf343b77a7be895ddc747a9f2adb86d9fded97b8',
      upstreamCommit: 'npm:minimatch@11.0.8',
      disposition:
        'published escape and brace-expansion fixes backported to both distributed module formats; literal-path regressions tested',
    },
  ],
  [
    'GHSA-6jcc-5g8w-32mx',
    {
      moduleName: 'i18next',
      severity: 'moderate',
      versions: new Set(['25.8.12']),
      vulnerableVersions: '<26.3.4',
      patchedVersions: '>=26.3.4',
      overviewHash: '8bc45d72c3fc812f9bdf165bbe05998e0839391853024496db30b8b934acc925',
      patchFile: 'patches/i18next@25.8.12.patch',
      upstreamCommit: '642137b',
      disposition:
        'upstream own-property merge fix backported and tested across all seven distributed JavaScript builds',
    },
  ],
  [
    'GHSA-848j-6mx2-7j84',
    {
      moduleName: 'elliptic',
      severity: 'low',
      versions: new Set(['6.6.1']),
      vulnerableVersions: '<=6.6.1',
      patchedVersions: '<0.0.0',
      overviewHash: 'a426af33fd4534e3c56764c2c49dca780c7834f3d8d19746881d3c6dc23e17cc',
      upstreamCommit: '99a867dc935324e06498f1acec6b7d70310bd551',
      disposition:
        'proposed upstream nonce byte-length fix; published P-521 vector and independent verification',
    },
  ],
  [
    'GHSA-gcqx-w48m-w2h4',
    {
      moduleName: 'deepmerge',
      severity: 'low',
      versions: new Set(['4.3.1']),
      vulnerableVersions: '>=4.2.0 <=4.3.1',
      patchedVersions: '<0.0.0',
      overviewHash: 'a6ad5816ac31713fcb857502d8d59a6d562c9e93478e79135906075ce681e725',
      patchFile: 'patches/deepmerge@4.3.1.patch',
      disposition:
        'issue 273 recommended key guards, own-property writes and fail-closed target inspection',
    },
  ],
  [
    'GHSA-hqr4-qq8f-hg3x',
    {
      moduleName: 'stream-json',
      severity: 'moderate',
      versions: new Set(['1.9.1']),
      vulnerableVersions: '<=3.5.0',
      patchedVersions: '>=3.6.0',
      overviewHash: '9eeb8ffedaa79721198d8635cfb20a8474498fc450d6ae7a1809b79665d86256',
      patchFile: 'patches/stream-json@1.9.1.patch',
      disposition: 'hash-pinned legacy source has no JSONC entry points and rejects comments',
    },
  ],
  [
    'GHSA-g3hv-75wg-m249',
    {
      moduleName: 'minimatch',
      severity: 'moderate',
      versions: new Set(['3.1.5', '5.1.9', '9.0.9', '10.2.5', '10.2.6']),
      patchedVersions: '>=11.0.1',
      vulnerableVersions: '>=7.0.0 <11.0.1',
      overviewHash: '864649cfe8b481d0f1de3513fe2ce8d7be9dc660d35c7d1497e3275d29616c75',
      upstreamCommit: '77a0f5c4b80bdc641c3c930a1d9edf5ad2db57f8',
      disposition:
        '9/10 backport tested; 3.1.5/5.1.9 lack the reported algorithm in hash-pinned sources',
    },
  ],
  [
    'GHSA-ph72-6qx5-m2gq',
    {
      moduleName: 'glob',
      severity: 'moderate',
      versions: new Set(['10.5.0', '13.0.6']),
      patchedVersions: '>=15.0.5',
      vulnerableVersions: '>=10.4.0 <=15.0.4',
      overviewHash: 'cfc972f0e4a8b2cb2830448d3c7e9d84f2f369f5328af6ec4c08041458c51d6d',
      upstreamCommit: 'dd6000d3dcf3abdaf8eee039974d06520398b709',
    },
  ],
  [
    'GHSA-w4g8-mp59-hhc3',
    {
      moduleName: 'glob',
      severity: 'low',
      versions: new Set(['10.5.0', '13.0.6']),
      patchedVersions: '>=15.0.14',
      vulnerableVersions: '>=9.2.0 <15.0.14',
      overviewHash: '900d809d006e4b206b81657ae5d5afdd298b9d5a9666f2399ee2fc9fde621fd5',
      upstreamCommit: 'cfe7176472407aee0ea8f46c72a7f9617bbd62a8',
    },
  ],
  [
    'GHSA-3g3m-2fjr-6pw4',
    {
      moduleName: 'glob',
      severity: 'moderate',
      versions: new Set(['10.5.0', '13.0.6']),
      patchedVersions: '>=13.0.7',
      vulnerableVersions: '>=9.0.0 <13.0.7',
      overviewHash: '679f0f73955b7c1c604131cc13407088cd31bc3f1416118ec70083b24ec4e675',
      upstreamCommit: '4682e8c9babee1b385202ede36389634e12076d7',
    },
  ],
  [
    'GHSA-vfj7-8cjw-p6xm',
    {
      moduleName: 'braces',
      severity: 'high',
      versions: new Set(['3.0.3']),
      patchedVersions: '<0.0.0',
      patchFile: 'patches/braces@3.0.3.patch',
    },
  ],
  [
    'GHSA-528h-pc64-c93x',
    {
      moduleName: 'stream-json',
      severity: 'moderate',
      versions: new Set(['1.9.1']),
      patchedVersions: '>=3.5.0',
      upstreamCommit: 'a869fb98aaef9225556f49901a8f55954ff856e6',
    },
  ],
  [
    'GHSA-mjw6-4jj6-33hc',
    {
      moduleName: 'stream-json',
      severity: 'moderate',
      versions: new Set(['1.9.1']),
      patchedVersions: '>=3.6.0',
      patchFile: 'patches/stream-json@1.9.1.patch',
    },
  ],
]);

function runPnpm(args) {
  try {
    const stdout = execFileSync('pnpm', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      exitCode: typeof error?.status === 'number' ? error.status : 1,
      stdout: typeof error?.stdout === 'string' ? error.stdout : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr : '',
    };
  }
}

function parseAudit(stdout) {
  try {
    const report = JSON.parse(stdout);
    const summary = report?.metadata?.vulnerabilities;
    if (
      !summary ||
      !report.advisories ||
      Array.isArray(report.advisories) ||
      typeof report.advisories !== 'object' ||
      report.error
    )
      return null;
    if (
      !['critical', 'high', 'moderate', 'low', 'info'].every(
        (severity) => Number.isSafeInteger(summary[severity]) && summary[severity] >= 0,
      )
    )
      return null;
    return report;
  } catch {
    return null;
  }
}

function vulnerabilities(report) {
  const summary = report?.metadata?.vulnerabilities ?? {
    critical: 0,
    high: 0,
    moderate: 0,
    low: 0,
  };
  return {
    critical: summary.critical ?? 0,
    high: summary.high ?? 0,
    moderate: summary.moderate ?? 0,
    low: summary.low ?? 0,
    info: summary.info ?? 0,
    total:
      summary.total ??
      (summary.critical ?? 0) +
        (summary.high ?? 0) +
        (summary.moderate ?? 0) +
        (summary.low ?? 0) +
        (summary.info ?? 0),
  };
}

function advisories(report) {
  return Object.values(report?.advisories ?? {});
}

function advisoryId(advisory) {
  return advisory?.github_advisory_id ?? String(advisory?.id ?? 'unknown');
}

function matchesLocalPatch(advisory) {
  const allowed = locallyPatchedAdvisories.get(advisoryId(advisory));
  return matchesVerifiedDisposition(advisory, allowed);
}

function auditDescription(advisory) {
  const versions = [...new Set((advisory.findings ?? []).map((finding) => finding.version))];
  return `${advisoryId(advisory)} ${advisory.module_name ?? 'unknown-package'}@${versions.join(',') || 'unknown'} (${advisory.severity ?? 'unknown-severity'})`;
}

const auditProd = runPnpm(['audit', '--prod', '--json']);
const auditProdReport = parseAudit(auditProd.stdout);
const prodSummary = vulnerabilities(auditProdReport);
const auditAll = runPnpm(['audit', '--json']);
const auditAllReport = parseAudit(auditAll.stdout);
const allSummary = vulnerabilities(auditAllReport);
const dependencyCompatibility = runPnpm(['run', 'security:deps:compat']);
const lsAll = runPnpm(['list', '--depth', 'Infinity']);

console.log('Security dependency release gate');
console.log(`Generated: ${new Date().toISOString()}`);
console.log(
  `pnpm audit --prod: critical=${prodSummary.critical} high=${prodSummary.high} moderate=${prodSummary.moderate} low=${prodSummary.low} total=${prodSummary.total}`,
);
console.log(
  `pnpm audit: critical=${allSummary.critical} high=${allSummary.high} moderate=${allSummary.moderate} low=${allSummary.low} total=${allSummary.total}`,
);
console.log(`dependency compatibility: exit=${dependencyCompatibility.exitCode}`);
console.log(`pnpm list --depth Infinity: exit=${lsAll.exitCode}`);

let failed = false;
for (const [label, result] of [
  ['production audit', auditProd],
  ['full audit', auditAll],
]) {
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    console.error(`Release gate failed: ${label} command failed with exit ${result.exitCode}.`);
    failed = true;
  }
}
const prodAdvisories = advisories(auditProdReport);
const prodFailures = prodAdvisories
  .map((advisory) => ({
    advisory,
    reason: productionDispositionFailure(
      advisory,
      verifiedProductionDispositions.get(advisoryId(advisory)),
    ),
  }))
  .filter(({ reason }) => reason !== undefined);
const prodFindingCount =
  prodSummary.critical +
  prodSummary.high +
  prodSummary.moderate +
  prodSummary.low +
  prodSummary.info;
if (prodFindingCount !== prodAdvisories.length || prodFailures.length > 0) {
  console.error('Release gate failed: production dependency audit has findings.');
  for (const { advisory, reason } of prodFailures) {
    console.error(`  ${auditDescription(advisory)}: ${reason}`);
  }
  failed = true;
}
for (const advisory of prodAdvisories.filter(
  (candidate) => !prodFailures.some(({ advisory: failure }) => failure === candidate),
)) {
  const disposition = verifiedProductionDispositions.get(advisoryId(advisory));
  console.log(
    `Verified production disposition: ${auditDescription(advisory)}; patch-source=${disposition.patchFile}; expires=${disposition.expiresOn}; compatibility-check=${dependencyCompatibility.exitCode === 0 ? 'passed' : 'FAILED'}`,
  );
}

if (auditAllReport) {
  const allAdvisories = advisories(auditAllReport);
  const patchedAdvisories = allAdvisories.filter(matchesLocalPatch);
  const unexpectedAdvisories = allAdvisories.filter((advisory) => !matchesLocalPatch(advisory));

  if (allSummary.total > 0 && allAdvisories.length === 0) {
    console.error('Release gate failed: full dependency audit findings could not be classified.');
    failed = true;
  }

  for (const advisory of patchedAdvisories) {
    const patch = locallyPatchedAdvisories.get(advisoryId(advisory));
    console.log(
      `Verified dependency disposition: ${auditDescription(advisory)}; patch-source=${patch.upstreamCommit ?? patch.patchFile}; ${patch.disposition ?? 'local backport'}; compatibility-check=${dependencyCompatibility.exitCode === 0 ? 'passed' : 'FAILED'}`,
    );
  }

  for (const advisory of unexpectedAdvisories) {
    console.error(
      `Release gate failed: unexpected dependency advisory: ${auditDescription(advisory)}`,
    );
    failed = true;
  }
}

if (dependencyCompatibility.exitCode !== 0) {
  const tail = (dependencyCompatibility.stderr || dependencyCompatibility.stdout)
    .trim()
    .split('\n')
    .slice(-20)
    .join('\n');
  console.error('Release gate failed: dependency compatibility check failed.');
  if (tail) {
    console.error(tail);
  }
  failed = true;
}

if (lsAll.exitCode !== 0) {
  const tail = (lsAll.stderr || lsAll.stdout).trim().split('\n').slice(-20).join('\n');
  console.error('Release gate failed: pnpm dependency tree is invalid.');
  if (tail) {
    console.error(tail);
  }
  failed = true;
}

if (!auditProdReport) {
  console.error('Release gate failed: production dependency audit did not return parseable JSON.');
  failed = true;
}

if (!auditAllReport) {
  console.error('Release gate failed: full dependency audit did not return parseable JSON.');
  failed = true;
}

if (failed) {
  process.exit(1);
}

console.log('Result: dependency security gate passed.');
