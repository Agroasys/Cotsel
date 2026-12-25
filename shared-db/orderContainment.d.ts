import type { KeyObject } from 'node:crypto';

/** One version 2 order. The same key can exist in another escrow or on another chain. */
export interface OrderIdentity {
  chainId: number;
  escrowAddress: string;
  orderKey: string;
}
export interface OrderContainmentStatus {
  incidentReference: string;
  state: 'CONTAINED' | 'RECONCILED_PENDING_APPROVAL';
}
export function attestOrderContainment(
  order: OrderIdentity,
  containment: OrderContainmentStatus | null,
  options: {
    challenge: string;
    now?: number;
    signer: { keyId: string; sign(message: Buffer): Promise<Buffer> };
  },
): Promise<{ payload: unknown; keyId: string; signature: string }>;
/** Returns the incident, or `null` for a signed answer that there is none. Every other answer throws. */
export function readOrderContainment(
  response: unknown,
  order: OrderIdentity,
  options: { challenge: string; now?: number; publicKeys: ReadonlyMap<string, KeyObject> },
): OrderContainmentStatus | null;
