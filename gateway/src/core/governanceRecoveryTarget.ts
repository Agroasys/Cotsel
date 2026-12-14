/** SPDX-License-Identifier: Apache-2.0 */
import { getAddress } from 'ethers';
import { GatewayError } from '../errors';
import type { GovernanceTransactionVerifier } from './governanceMutationTypes';

export function isRecoveryMethod(method: string): boolean {
  return [
    'proposeUnpause',
    'approveUnpause',
    'cancelUnpauseProposal',
    'containReconciliation',
    'refreshProtection',
  ].includes(method);
}

export async function resolveGovernanceTarget(
  verifier: GovernanceTransactionVerifier,
  escrowAddress: string,
  chainId: number,
  method: string,
): Promise<string> {
  if (!isRecoveryMethod(method)) return getAddress(escrowAddress);
  if (!verifier.resolveRecoveryRegistryAddress) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Immutable recovery module identity cannot be verified',
    );
  }
  const address = getAddress(await verifier.resolveRecoveryRegistryAddress(escrowAddress, chainId));
  if (address === getAddress(escrowAddress) || /^0x0{40}$/i.test(address)) {
    throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Invalid recovery module identity');
  }
  return address;
}
