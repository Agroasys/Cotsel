/** SPDX-License-Identifier: Apache-2.0 */
const { expect } = require('chai');
const { ethers, artifacts } = require('hardhat');
const { buildSigningPayloadDraft } = require('../../gateway/src/core/governanceSigning');
const { vectors } = require('./fixtures/recovery-calldata.json');
describe('Compiled recovery ABI and paired Dashboard calldata vectors', () => {
  for (const [index, vector] of vectors.entries())
    it(`matches Gateway preparation and compiler ABI for vector ${index}`, async () => {
      const iface = new ethers.Interface(
        (await artifacts.readArtifact('EscrowRecoveryRegistry')).abi,
      );
      const draft = buildSigningPayloadDraft(
        { chainId: 31337, escrowAddress: '0x1000000000000000000000000000000000000001' },
        {
          actionId: 'fixture',
          intentKey: 'fixture',
          actionType: 'unpause',
          contractMethod: vector.method,
          unpauseBinding: vector.binding,
          recoveryRegistryAddress: '0x2000000000000000000000000000000000000002',
          expiresAt: '2099-01-01T00:00:00.000Z',
          auditReference: 'fixture',
          nonce: 1,
        },
        '0x3000000000000000000000000000000000000003',
      );
      expect(draft.txRequest.data).to.equal(iface.encodeFunctionData(vector.method, vector.args));
      expect(draft.txRequest.data).to.equal(vector.data);
      expect(draft.txRequest.to).to.equal('0x2000000000000000000000000000000000000002');
    });
});
