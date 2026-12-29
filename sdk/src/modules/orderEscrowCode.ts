/** SPDX-License-Identifier: Apache-2.0 */
import { keccak256, type Provider } from 'ethers';

/** The node answered, and other code is there. An outage is any other error. */
export class OrderEscrowCodeMismatchError extends Error {
  /** What a readiness probe reports, so that nobody takes it for an outage. */
  readonly readinessReason = 'mismatch';

  constructor(message: string) {
    super(message);
    this.name = 'OrderEscrowCodeMismatchError';
  }
}

/**
 * An address alone does not say which contract answers there. The runtime code holds the immutable role source too,
 * so its hash pins both. `codehash` is the reviewed value, in lower case.
 */
export async function requireReviewedOrderEscrowCode(
  provider: Pick<Provider, 'getCode'>,
  { escrowAddress, codehash }: { escrowAddress: string; codehash: string },
  blockTag?: number,
): Promise<void> {
  const code = await provider.getCode(escrowAddress, blockTag);
  // The hash of no code is a valid hash, so it could have been configured by mistake.
  if (code === '0x')
    throw new OrderEscrowCodeMismatchError(
      'The node shows no contract code at the order escrow address',
    );
  if (keccak256(code) !== codehash)
    throw new OrderEscrowCodeMismatchError(
      'Order escrow deployment code does not match its reviewed identity',
    );
}

export const isCodehash = (value: string): boolean => /^0x[0-9a-f]{64}$/.test(value);
