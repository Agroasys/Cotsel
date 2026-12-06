// SPDX-License-Identifier: Apache-2.0
import { Contract, getAddress, type Provider, type InterfaceAbi } from 'ethers';
import { normalizeRuntimeBytecode, sha256Hex } from './contractBytecode';
import type { RecoveryPolicy } from './recoveryPolicy';

export async function attestRecoveryModule(input: {
  provider: Pick<Provider, 'getCode'>;
  contract: Contract;
  address: string;
  escrowAddress: string;
  policy: RecoveryPolicy;
  artifact: { abi: InterfaceAbi; deployedBytecode: string };
  immutableReferences: Record<string, { start: number; length: number }[]>;
}) {
  const address = getAddress(input.address);
  if (address === getAddress(input.escrowAddress) || /^0x0{40}$/i.test(address)) {
    throw new Error('Recovery module identity is invalid');
  }
  const code = await input.provider.getCode(address);
  if (code === '0x' || normalizeRuntimeBytecode(code, input.immutableReferences)
      !== normalizeRuntimeBytecode(input.artifact.deployedBytecode, input.immutableReferences)) {
    throw new Error('Recovery module runtime differs from the reviewed artifact');
  }
  const [escrow, age, lifetime, digest] = await Promise.all([
    input.contract.escrow(), input.contract.maxEvidenceAge(), input.contract.maxCertificateLifetime(),
    input.contract.verificationPolicyDigest(),
  ]);
  if (getAddress(String(escrow)) !== getAddress(input.escrowAddress)
      || BigInt(age) !== BigInt(input.policy.maxEvidenceAge)
      || BigInt(lifetime) !== BigInt(input.policy.maxCertificateLifetime)
      || String(digest).toLowerCase() !== input.policy.verificationPolicyDigest.toLowerCase()) {
    throw new Error('Recovery module authority or policy differs from the reviewed deployment');
  }
  return { address, escrowAddress: getAddress(String(escrow)), deployedBytecodeSha256: sha256Hex(code),
    abiSha256: sha256Hex(JSON.stringify(input.artifact.abi)), ...input.policy };
}
