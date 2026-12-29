/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { ethers } = require('hardhat');
const { fixture } = require('./helpers/clearanceFixture.cjs');
const original = require('./helpers/originalCohortArtifact.cjs')(path.resolve(__dirname, '../..'));

const cases = [
  { proposalInRecoveryBlock: false, creationTiming: 'before' },
  { proposalInRecoveryBlock: true, creationTiming: 'in' },
];

describe('Reconciliation recovery consumer', () => {
  for (const variant of ['successor', 'original']) {
    for (const { proposalInRecoveryBlock, creationTiming } of cases) {
      const run = variant === 'original' && !original ? it.skip : it;
      run(
        `verifies the ${variant} proposal created ${creationTiming} the recovery block despite a later proposal in that block`,
        async () => {
          const legacy = variant === 'original';
          const f = await fixture({ fund: true, artifact: legacy ? original.artifact : undefined });
          const governance = legacy ? f.escrow : f.registry;
          const savedEnvironment = { ...process.env };
          let config, EscrowGovernanceReader;
          try {
            require('../../reconciliation/src/tests/helpers/reconciliationEnv');
            ({ config } = require('../../reconciliation/src/config'));
            ({
              EscrowGovernanceReader,
            } = require('../../reconciliation/src/blockchain/escrowGovernance'));
          } finally {
            for (const key of Object.keys(process.env))
              if (!(key in savedEnvironment)) delete process.env[key];
            Object.assign(process.env, savedEnvironment);
          }
          const before = { ...config };
          try {
            Object.assign(config, {
              chainId: 31337,
              escrowAddress: await f.escrow.getAddress(),
              coverageBoundary: 'latest',
            });
            const reader = new EscrowGovernanceReader();
            // Replace only the RPC transport with the actual in-process chain and its contract.
            reader.provider.destroy();
            reader.provider = ethers.provider;
            reader.contract = f.escrow;
            const incidentReference = 'RECON-CONSUMER';
            const incidentRef = ethers.encodeBytes32String(incidentReference);
            await f.escrow.connect(f.first).pauseTrade(0);
            const opened = await ethers.provider.getBlock('latest');
            await f.escrow.connect(f.first).pause();
            const nextTimestamp = opened.timestamp + 30;
            const snapshot =
              proposalInRecoveryBlock && (await ethers.provider.send('evm_snapshot', []));
            await ethers.provider.send('evm_setNextBlockTimestamp', [nextTimestamp]);
            await governance.connect(f.first).proposeUnpause(2, 0, incidentRef);
            const approvalArgs = legacy
              ? []
              : [await governance.proposalNonce(), await governance.proposalHash()];
            if (snapshot) {
              await ethers.provider.send('evm_revert', [snapshot]);
              await ethers.provider.send('evm_setNextBlockTimestamp', [nextTimestamp]);
            }
            let receipt, proposalReceipt, laterReceipt;
            await ethers.provider.send('evm_setAutomine', [false]);
            try {
              const proposal =
                proposalInRecoveryBlock &&
                (await governance.connect(f.first).proposeUnpause(2, 0, incidentRef, {
                  gasLimit: 1_000_000,
                  gasPrice: 11_000_000_000,
                }));
              const transaction = await governance
                .connect(f.second)
                .approveUnpause(...approvalArgs, { gasLimit: 1_000_000, gasPrice: 10_000_000_000 });
              const laterProposal = await governance
                .connect(f.first)
                .proposeUnpause(0, 0, ethers.id('later unrelated proposal'), {
                  gasLimit: 1_000_000,
                  gasPrice: 9_000_000_000,
                });
              await ethers.provider.send('evm_mine', []);
              if (proposal) proposalReceipt = await proposal.wait();
              receipt = await transaction.wait();
              laterReceipt = await laterProposal.wait();
            } finally {
              await ethers.provider.send('evm_setAutomine', [true]);
            }
            if (proposalInRecoveryBlock) {
              assert.equal(proposalReceipt.blockNumber, receipt.blockNumber);
              assert.ok(proposalReceipt.index < receipt.index);
            }
            assert.equal(laterReceipt.blockNumber, receipt.blockNumber);
            assert.ok(laterReceipt.index > receipt.index);
            const facts = await reader.readGovernedUnpause(receipt.hash);
            const {
              evaluateGovernedUnpause,
            } = require('../../reconciliation/src/core/governedApproval');
            const accepted = evaluateGovernedUnpause(facts, {
              tradeId: '0',
              incidentReference,
              lastDivergenceAt: new Date(opened.timestamp * 1000),
              pauseObservedBlock: opened.number,
            });
            assert.equal(accepted.txHash, receipt.hash);
            assert.equal(accepted.contractAddress, await f.escrow.getAddress());
            assert.equal(accepted.incidentRef, incidentRef);
            assert.equal(accepted.approvalCount, 2);
            assert.ok(
              facts.approvalLogs.every(
                (log) => log.address.toLowerCase() === config.escrowAddress.toLowerCase(),
              ),
            );
            reader.provider = new Proxy(ethers.provider, {
              get(target, key) {
                if (key === 'getBlock')
                  return async (tag) => {
                    const block = await target.getBlock(tag);
                    return tag === receipt.blockNumber
                      ? { ...block, hash: ethers.ZeroHash }
                      : block;
                  };
                const value = target[key];
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
            await assert.rejects(reader.readGovernedUnpause(receipt.hash), /canonical block/);
          } finally {
            Object.assign(config, before);
          }
        },
      );
    }
  }
});
