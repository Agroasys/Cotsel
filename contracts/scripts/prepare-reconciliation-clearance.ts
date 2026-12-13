// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import { ethers } from 'hardhat';
import { loadReconciliationEpisode } from './lib/loadReconciliationEpisode';
import {
  reviewReconciliationEpisode,
  type EpisodeReviewPolicy,
  type EpisodeReviewEvidence,
} from './lib/reconciliationEpisodeReview';

async function main(): Promise<void> {
  const required = (name: string) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} must name an explicit local file`);
    return value;
  };
  const input = JSON.parse(fs.readFileSync(required('RECOVERY_REVIEW_INPUT'), 'utf8')) as {
    chainId: number;
    escrowAddress: string;
    tradeId: string;
    deploymentBlock: number;
    asOfBlock: number;
    asOfBlockHash: string;
    incidentRef: string;
    expiresAt: number;
    evidence: EpisodeReviewEvidence;
  };
  const policy = JSON.parse(
    fs.readFileSync(required('RECOVERY_REVIEW_POLICY'), 'utf8'),
  ) as EpisodeReviewPolicy;
  const output = required('RECOVERY_REVIEW_OUTPUT');
  const state = await loadReconciliationEpisode({
    ...input,
    tradeId: BigInt(input.tradeId),
    provider: ethers.provider,
  });
  const review = reviewReconciliationEpisode({
    policy,
    state,
    evidence: input.evidence,
    incidentRef: input.incidentRef,
    expiresAt: input.expiresAt,
  });
  const registry = new ethers.Interface([
    'function proposeReconciliationUnpause(uint256 tradeId,bytes32 incidentRef,bytes certificate)',
  ]);
  const report = {
    schemaVersion: 'cotsel.reconciliation-clearance-review.v1',
    generatedAt: new Date().toISOString(),
    deploymentBlock: input.deploymentBlock,
    asOfBlock: input.asOfBlock,
    asOfBlockHash: input.asOfBlockHash,
    ...review,
    state,
    policy,
    evidence: input.evidence,
    transaction: {
      chainId: input.chainId,
      to: state.registryAddress,
      value: '0',
      data: registry.encodeFunctionData('proposeReconciliationUnpause', [
        state.tradeId,
        input.incidentRef,
        review.encodedCertificate,
      ]),
    },
    runtimeAcceptance: false,
    independentApproval: false,
  };
  // Never overwrite an earlier review, and never acquire a wallet or send a transaction.
  fs.writeFileSync(
    output,
    JSON.stringify(
      report,
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  console.log(`Prepared unsigned recovery review: ${output}`);
}
main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
