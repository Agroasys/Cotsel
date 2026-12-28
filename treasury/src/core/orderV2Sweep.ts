/** SPDX-License-Identifier: Apache-2.0 */
import { OrderEscrowV2__factory } from '@agroasys/sdk';
import type { FinalizedTransactionVerdict } from './finalizedTransaction';
import { movesExactly } from './treasuryClaimLog';

const escrowAbi = OrderEscrowV2__factory.createInterface();
type FinalizedSweep = Extract<FinalizedTransactionVerdict, { finalized: true }>;

/**
 * Null when the finalized transaction is the approved sweep of an order escrow V2: the treasury role called the
 * escrow itself with this batch, receiver and amount, one event says the same, and only that money moved.
 * Otherwise the reason. The event leaves the caller out, so the caller is read from the transaction.
 */
export function verifyOrderV2Sweep(
  { logs, escrowAddress, tokenAddress, treasuryIdentity, call }: FinalizedSweep,
  expected: { batchReference: string; receiver: string; amountRaw: string },
): string | null {
  const agrees = (values: { [index: number]: unknown }) =>
    String(values[0]).toLowerCase() === expected.batchReference;
  const sweeps = logs
    .filter(({ address }) => address?.toLowerCase() === escrowAddress)
    .map((log) => escrowAbi.parseLog({ topics: [...(log.topics ?? [])], data: log.data ?? '0x' }))
    .filter((event) => event?.name === 'TreasurySwept');
  const [event] = sweeps;
  if (sweeps.length !== 1 || !event) return `the receipt has ${sweeps.length} TreasurySwept events`;
  if (
    !agrees(event.args) ||
    String(event.args.receiver).toLowerCase() !== expected.receiver ||
    String(event.args.amount) !== expected.amountRaw
  )
    return 'the event differs from the approved batch';
  const sweep = call && escrowAbi.parseTransaction({ data: call.data });
  if (
    sweep?.name !== 'claimTreasuryExact' ||
    !agrees(sweep.args) ||
    String(sweep.args.receiver).toLowerCase() !== expected.receiver ||
    String(sweep.args.amount) !== expected.amountRaw
  )
    return 'the call differs from the approved batch';
  if (call?.sender !== treasuryIdentity) return 'the caller is not the treasury role of the escrow';
  if (
    !movesExactly(logs, tokenAddress, {
      from: escrowAddress,
      to: expected.receiver,
      amountRaw: expected.amountRaw,
    })
  )
    return 'the token movement differs from the approved batch';
  return null;
}
