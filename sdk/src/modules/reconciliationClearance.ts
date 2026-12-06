/** SPDX-License-Identifier: Apache-2.0 */
import { AbiCoder, keccak256, toUtf8Bytes, type Signer } from 'ethers';
import type { AgroasysEscrow } from '../types/typechain-types/src/AgroasysEscrow.sol/AgroasysEscrow';
import type { EscrowRecoveryRegistry } from '../types/typechain-types/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry';
import type { GovernanceResult } from '../types/governance';
import { ContractError } from '../types/errors';
import { resolveRecoveryRegistry } from './adminRecovery';

export type ReconciliationClearanceCertificate = EscrowRecoveryRegistry.ClearanceCertificateStruct;
export const CLEARANCE_CERTIFICATE_TUPLE =
  'tuple(uint256 chainId,address escrowAddress,uint8 scope,uint256 tradeId,uint256 episode,uint256 protectionGeneration,bytes32 incidentCommitment,bytes32 evidenceDigest,bytes32 verificationPolicyDigest,uint48 observedAt,uint48 expiresAt,uint256 proposalNonce,uint256 governanceEpoch)';

/** A digest commits to submitted facts; administrators must verify the underlying signed evidence. */
export function encodeClearanceCertificate(
  certificate: ReconciliationClearanceCertificate,
): string {
  return AbiCoder.defaultAbiCoder().encode([CLEARANCE_CERTIFICATE_TUPLE], [certificate]);
}
export function clearanceCertificateHash(certificate: ReconciliationClearanceCertificate): string {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', CLEARANCE_CERTIFICATE_TUPLE],
      [keccak256(toUtf8Bytes('agroasys.reconciliation-clearance.v1')), certificate],
    ),
  );
}

export async function sendRecoveryTransaction(
  contract: AgroasysEscrow,
  signer: Signer,
  method:
    | 'proposeUnpause'
    | 'containReconciliation'
    | 'refreshProtection'
    | 'proposeReconciliationUnpause',
  args: readonly unknown[],
): Promise<GovernanceResult> {
  const registry = await resolveRecoveryRegistry(contract.connect(signer));
  const transaction = await registry.getFunction(method)(...args);
  const receipt = await transaction.wait();
  if (!receipt) throw new ContractError('Transaction receipt not available');
  return { txHash: receipt.hash, blockNumber: receipt.blockNumber };
}
