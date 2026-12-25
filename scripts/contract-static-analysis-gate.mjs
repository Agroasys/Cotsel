// SPDX-License-Identifier: Apache-2.0
// Reads the Slither report of the contracts. Every high finding fails, unless a reviewed decision names it.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MAX_DAYS = 90;
const DAY = 86_400_000;

/**
 * Reviewed decisions about single findings, keyed by the identifier that Slither gives the finding.
 * Rules: docs/security/contract-static-analysis-policy.md. `sources` pins each file that the decision
 * relied on, so a change to one of them needs a new decision.
 */
export const REVIEWED_FINDINGS = new Map([
  [
    '32c16cfc37de607734120e30482b424ee4e95c2009ca11c07569428ce7e7138e',
    {
      check: 'reentrancy-balance',
      function: '_fundOrderAgreement',
      file: 'src/OrderEscrowFunding.sol',
      sources: {
        'contracts/src/OrderEscrowFunding.sol':
          '8663083d2db1fc0aa18a5d074ca2e8ee5adf76505152c215a4a2c2b6d00f5096',
        'contracts/src/OrderEscrowLifecycle.sol':
          '04340e7956cd20698fe799c397090a68a312233e0ac2c3911bc43078927aa153',
        'contracts/src/OrderEscrowControls.sol':
          'a2f5d1a72dc1b3e9ec0f16cd06b9f7c51edc73653d945f83a9b20f8416ae239b',
        'contracts/src/OrderEscrowV2.sol':
          '3cfe85104efdea4e8a9907828317821528e7000bbfd8c073a7220ede36e46d81',
        'contracts/src/OrderEscrowSignatures.sol':
          'ee9d06f0d3d48457db5d48cac1faf817fd480c5bc9fa0a05ba4461f2ee3de39b',
        'contracts/src/OrderSettlementPolicy.sol':
          '34c0948fdb5bfa9558af08f9a212f2cdafe9ef50c685c29f3b876fcd8df71728',
        'contracts/src/AgroasysEscrow.sol':
          '579b11616c38ffe6a389ca383a8a4d11f777a80ffae3df987853d86ac85fb638',
        'contracts/foundry/test/OrderEscrowReentrancy.t.sol':
          '1eeda21b72a51a757020bcaa1a066f0488f3d65a8b5e12a043985b43cabb480a',
      },
      document: 'docs/security/order-v2-funding-slither-review-2026-12-24.md',
      owner: 'Astton',
      // The independent reviewer fills this in after the review: { reviewer, reviewedOn }.
      independentReview: null,
      expiresOn: '2027-03-20',
    },
  ],
]);

const digest = (file) =>
  createHash('sha256')
    .update(readFileSync(path.join(ROOT, file)))
    .digest('hex');

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The problems that must stop the release. An empty list passes. */
export function evaluateFindings(
  report,
  { reviewed = REVIEWED_FINDINGS, today = new Date(), hash = digest, exists = existsSync } = {},
) {
  if (report?.success !== true || !Array.isArray(report.results?.detectors ?? null))
    return ['The Slither report is missing or incomplete'];
  const problems = [];
  const found = new Set();
  for (const finding of report.results.detectors) {
    if (finding.impact !== 'High') continue;
    const decision = reviewed.get(finding.id);
    const target = finding.elements?.find(({ type }) => type === 'function');
    if (!decision) {
      problems.push(`${finding.check} ${finding.id} has no reviewed decision`);
      continue;
    }
    if (found.has(finding.id)) problems.push(`${finding.id} is reported twice`);
    found.add(finding.id);
    if (
      finding.check !== decision.check ||
      target?.name !== decision.function ||
      target?.source_mapping?.filename_relative !== decision.file
    )
      problems.push(`${finding.id} is not the finding that was reviewed`);
  }
  for (const [id, decision] of reviewed) {
    if (!found.has(id)) problems.push(`${id} is not reported any more. Remove its decision`);
    const expires = Date.parse(`${decision.expiresOn}T00:00:00Z`);
    const days = (expires - today.getTime()) / DAY;
    if (!(days > 0)) problems.push(`The decision about ${id} has expired`);
    if (days > MAX_DAYS)
      problems.push(`The decision about ${id} is valid for more than ${MAX_DAYS} days`);
    const { reviewer = '', reviewedOn = '' } = decision.independentReview ?? {};
    const reviewed = Date.parse(`${reviewedOn}T00:00:00Z`);
    const independent = reviewer.trim() && !sameName(reviewer, decision.owner);
    // A review also cannot be older than the decision could ever last.
    if (!independent || !(reviewed <= today.getTime() && expires - reviewed <= MAX_DAYS * DAY))
      problems.push(`${id} waits for the independent review that ${decision.document} describes`);
    if (!decision.owner) problems.push(`The decision about ${id} has no owner`);
    if (!exists(path.join(ROOT, decision.document)))
      problems.push(`The decision about ${id} has no document`);
    for (const [file, expected] of Object.entries(decision.sources))
      if (hash(file) !== expected) problems.push(`${file} changed after the decision about ${id}`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let report = null;
  try {
    report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  } catch {
    // The evaluation below reports the missing file.
  }
  const problems = evaluateFindings(report);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log(`High findings: ${REVIEWED_FINDINGS.size}, each with a reviewed decision`);
}
