// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { Contract, getAddress } from 'ethers';
import { exactKeys, sha256Bytes } from './cohort-archive-object.mjs';

export function validateRecoveryModuleIdentity(module, escrowAddress) {
  exactKeys(module, ['name', 'address', 'escrowAddress', 'abiSha256', 'deployedBytecodeSha256',
    'verificationStatus', 'policy'], 'Recovery module');
  assert.equal(module.name, 'EscrowRecoveryRegistry');
  assert.equal(getAddress(module.escrowAddress), getAddress(escrowAddress), 'Recovery escrow binding differs');
  assert.notEqual(getAddress(module.address), getAddress(escrowAddress), 'Recovery module cannot be its escrow');
  assert.doesNotMatch(module.address, /^0x0{40}$/i, 'Recovery module cannot be zero');
  getAddress(module.address);
  for (const field of ['abiSha256', 'deployedBytecodeSha256']) assert.match(module[field], /^[a-f0-9]{64}$/);
  assert.ok(['verified', 'unverified'].includes(module.verificationStatus));
  exactKeys(module.policy, ['maxEvidenceAge', 'maxCertificateLifetime', 'verificationPolicyDigest'], 'Recovery policy');
  for (const field of ['maxEvidenceAge', 'maxCertificateLifetime']) {
    assert.ok(Number.isSafeInteger(module.policy[field]) && module.policy[field] > 0
      && module.policy[field] < 2 ** 48, 'Recovery policy duration is invalid');
  }
  assert.ok(module.policy.maxCertificateLifetime <= 604800, 'Recovery certificate lifetime exceeds proposal lifetime');
  assert.match(module.policy.verificationPolicyDigest, /^0x[a-f0-9]{64}$/i);
  assert.doesNotMatch(module.policy.verificationPolicyDigest, /^0x0{64}$/i);
}

export async function validateRecoveryModuleArchives(module, proofs, load) {
  assert.equal(module.verificationStatus, 'verified', 'Recovery module must have a verified deployment');
  exactKeys(proofs, ['abi', 'deployedBytecode'], 'Archived recovery module identity');
  assert.equal(proofs.abi.object.sha256, module.abiSha256, 'Recovery module ABI archive differs');
  assert.equal(proofs.deployedBytecode.object.sha256, module.deployedBytecodeSha256, 'Recovery module code archive differs');
  const abi = JSON.parse((await load(proofs.abi)).toString('utf8'));
  assert.ok(Array.isArray(abi) && abi.some(entry => entry.type === 'function' && entry.name === 'escrow'), 'Recovery module ABI missing escrow binding');
  assert.match((await load(proofs.deployedBytecode)).toString('utf8'), /^0x(?:[a-f0-9]{2})+$/, 'Recovery module bytecode missing');
}

/** Verify both immutable directions and actual policy/code at the same finalized observation block. */
export async function observeRecoveryModule(provider, escrow, manifest, blockTag) {
  const supportsRecovery = escrow.interface.hasFunction('recoveryRegistry()');
  const module = manifest.contract.recoveryModule;
  assert.equal(Boolean(module), supportsRecovery, 'Recovery module manifest identity is missing or unexpected');
  if (!module) return;
  validateRecoveryModuleIdentity(module, manifest.contract.address);
  assert.equal(module.verificationStatus, 'verified', 'Recovery module deployment is unverified');
  assert.equal(getAddress(await escrow.recoveryRegistry({ blockTag })), getAddress(module.address), 'Recovery module address differs');
  assert.equal(sha256Bytes(await provider.getCode(module.address, blockTag)), module.deployedBytecodeSha256, 'Recovery module runtime differs');
  const registry = new Contract(module.address, ['function escrow() view returns(address)',
    'function maxEvidenceAge() view returns(uint48)', 'function maxCertificateLifetime() view returns(uint48)',
    'function verificationPolicyDigest() view returns(bytes32)'], provider);
  const options = { blockTag };
  const [parent, age, lifetime, digest] = await Promise.all([registry.escrow(options), registry.maxEvidenceAge(options),
    registry.maxCertificateLifetime(options), registry.verificationPolicyDigest(options)]);
  assert.equal(getAddress(parent), getAddress(manifest.contract.address), 'Recovery module belongs to another escrow');
  assert.equal(age, BigInt(module.policy.maxEvidenceAge), 'Recovery evidence age differs');
  assert.equal(lifetime, BigInt(module.policy.maxCertificateLifetime), 'Recovery lifetime differs');
  assert.equal(digest.toLowerCase(), module.policy.verificationPolicyDigest.toLowerCase(), 'Recovery policy differs');
}
