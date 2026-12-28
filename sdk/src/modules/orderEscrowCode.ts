/** SPDX-License-Identifier: Apache-2.0 */
import { keccak256, type Provider } from 'ethers';

/**
 * An address alone does not say which contract answers there. The runtime code holds the immutable role source too,
 * so its hash pins both. `codehash` is the reviewed value, in lower case.
 */
export async function requireReviewedOrderEscrowCode(
  provider: Pick<Provider, 'getCode'>,
  { escrowAddress, codehash }: { escrowAddress: string; codehash: string },
  blockTag?: number,
): Promise<void> {
  if (keccak256(await provider.getCode(escrowAddress, blockTag)) !== codehash)
    throw new Error('Order escrow deployment code does not match its reviewed identity');
}

export const isCodehash = (value: string): boolean => /^0x[0-9a-f]{64}$/.test(value);
