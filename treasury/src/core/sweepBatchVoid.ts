/** SPDX-License-Identifier: Apache-2.0 */
import { CallerSafeError } from '@agroasys/shared-http';
import { getSweepBatchById, voidOrderV2SweepBatch } from '../database/queries';
import type { SweepBatch } from '../types';
import { findUnreadOrderV2 } from './orderV2PeriodCoverage';

/**
 * How long a prepared withdrawal can still arrive. The Gateway lets it be signed for at most 5 minutes, and the
 * contract refuses it afterwards. The other 5 minutes are for clocks that differ.
 */
const WITHDRAWAL_CAN_ARRIVE_MS = 10 * 60_000;

/**
 * Voids a batch once its money certainly did not move. Time alone never decides that: Treasury must have read the
 * final chain past the last moment at which the withdrawal could arrive.
 */
export async function voidOrderV2Batch(
  request: Omit<Parameters<typeof voidOrderV2SweepBatch>[0], 'authorizedAt'>,
): Promise<SweepBatch> {
  const batch = await getSweepBatchById(request.batchId);
  if (!batch) throw new CallerSafeError('Sweep batch not found');
  const authorizedAt = batch.exact_execution_authorized_at;
  const unread =
    authorizedAt &&
    (await findUnreadOrderV2(
      new Date(authorizedAt.getTime() + WITHDRAWAL_CAN_ARRIVE_MS),
      'the last moment at which the withdrawal of this batch can arrive',
    ));
  if (unread?.isOutage) throw new Error(unread.reason);
  if (unread) throw new CallerSafeError(unread.reason);
  return voidOrderV2SweepBatch({ ...request, authorizedAt });
}
