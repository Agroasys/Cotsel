/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const { ethers, artifacts } = require('hardhat');
const { fixture } = require('./helpers/clearanceFixture.cjs');
const { attestRecoveryModule } = require('../scripts/lib/recoveryModuleAttestation');

describe('Recovery module deployment identity', () => {
  async function input() {
    const f = await fixture();
    const artifact = await artifacts.readArtifact('EscrowRecoveryRegistry');
    const info = await artifacts.getBuildInfo(
      'src/EscrowRecoveryRegistry.sol:EscrowRecoveryRegistry',
    );
    return {
      provider: ethers.provider,
      contract: f.registry,
      address: await f.registry.getAddress(),
      escrowAddress: await f.escrow.getAddress(),
      policy: {
        maxEvidenceAge: 3600,
        maxCertificateLifetime: 600,
        verificationPolicyDigest: f.policy[2],
      },
      artifact,
      immutableReferences:
        info.output.contracts[artifact.sourceName][artifact.contractName].evm.deployedBytecode
          .immutableReferences,
    };
  }
  it('records the exact deployed module and reviewed immutable authority and policy', async () => {
    const values = await input();
    const checked = await attestRecoveryModule(values);
    assert.equal(checked.address, values.address);
    assert.equal(checked.escrowAddress, values.escrowAddress);
    assert.match(checked.deployedBytecodeSha256, /^[0-9a-f]{64}$/);
  });
  it('rejects the wrong escrow or policy even when immutable bytecode slots are normalized', async () => {
    const values = await input();
    await assert.rejects(
      attestRecoveryModule({
        ...values,
        escrowAddress: '0x1000000000000000000000000000000000000001',
      }),
      /authority or policy/,
    );
    await assert.rejects(
      attestRecoveryModule({
        ...values,
        policy: { ...values.policy, maxCertificateLifetime: 601 },
      }),
      /authority or policy/,
    );
  });
  it('rejects absent or changed runtime code', async () => {
    const values = await input();
    const code = await values.provider.getCode(values.address);
    const changed = code.slice(0, -2) + (code.endsWith('00') ? '01' : '00');
    for (const bytes of ['0x', changed])
      await assert.rejects(
        attestRecoveryModule({ ...values, provider: { getCode: async () => bytes } }),
        /runtime differs/,
      );
  });
});
