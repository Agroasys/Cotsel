import {
  ABANDONED_SIGNING_SECONDS,
  endUnsignedOrderDispatch,
  getUnresolvedSignerDispatch,
  resolveSignerDispatch,
} from '../database/queries';
import type { OracleDispatchFinality } from '../blockchain/dispatch-finality';
import { ValidationError } from '../utils/errors';

/**
 * One signer has one nonce sequence, whichever escrow it serves. An earlier dispatch must be proven
 * final before the signer may send again.
 */
export async function settleEarlierSignerDispatch(
  client: {
    verifyDispatchFinality(
      signerScope: string,
      transactionHash: string,
    ): Promise<OracleDispatchFinality>;
  },
  signerScope: string,
  idempotencyKey: string,
): Promise<void> {
  const unresolved = await getUnresolvedSignerDispatch(signerScope);
  if (!unresolved || unresolved.idempotency_key === idempotencyKey) return;
  if (
    !unresolved.tx_hash &&
    (await endUnsignedOrderDispatch(unresolved.idempotency_key, ABANDONED_SIGNING_SECONDS))
  )
    return;
  if (!unresolved.tx_hash || unresolved.dispatch_signer_scope !== signerScope)
    throw new ValidationError(
      'Oracle signer has an unresolved original dispatch; new sends are blocked',
    );
  await resolveSignerDispatch(
    unresolved.idempotency_key,
    await client.verifyDispatchFinality(signerScope, unresolved.tx_hash),
  );
}
