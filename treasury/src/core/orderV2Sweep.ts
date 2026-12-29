/** SPDX-License-Identifier: Apache-2.0 */
import { EscrowRecoveryRegistry__factory, OrderEscrowV2__factory } from '@agroasys/sdk';
import type { FinalizedTransactionVerdict } from './finalizedTransaction';
import { movesExactly } from './treasuryClaimLog';

const escrowAbi = OrderEscrowV2__factory.createInterface();
const registryAbi = EscrowRecoveryRegistry__factory.createInterface();
type FinalizedSweep = Extract<FinalizedTransactionVerdict, { finalized: true }>;

/**
 * Null when the finalized transaction is the approved sweep of an order escrow V2: the treasury role called the
 * escrow itself with this batch, receiver and amount, one event says the same, and only that money moved. In an
 * emergency an administrator calls the recovery registry of the escrow instead, which confirms who executed it.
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
  const sweep = call && readSweepCall(call);
  if (
    !sweep ||
    String(sweep.batchReference).toLowerCase() !== expected.batchReference ||
    String(sweep.receiver).toLowerCase() !== expected.receiver ||
    String(sweep.amount) !== expected.amountRaw
  )
    return 'the call differs from the approved batch';
  if (call.emergencyRegistry) {
    const confirmed = logs
      .filter(({ address }) => address?.toLowerCase() === call.emergencyRegistry)
      .map((log) =>
        registryAbi.parseLog({ topics: [...(log.topics ?? [])], data: log.data ?? '0x' }),
      )
      .filter((logged) => logged?.name === 'EmergencyTreasurySweepExecuted');
    if (
      confirmed.length !== 1 ||
      String(confirmed[0]!.args.batchReference).toLowerCase() !== expected.batchReference ||
      String(confirmed[0]!.args.administrator).toLowerCase() !== call.sender
    )
      return 'the recovery registry does not confirm this emergency execution';
  } else if (call.sender !== treasuryIdentity)
    return 'the caller is not the treasury role of the escrow';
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

function readSweepCall({ data, emergencyRegistry }: NonNullable<FinalizedSweep['call']>) {
  if (!emergencyRegistry) {
    const parsed = escrowAbi.parseTransaction({ data });
    return parsed?.name === 'claimTreasuryExact' ? parsed.args : null;
  }
  const parsed = registryAbi.parseTransaction({ data });
  return parsed?.name === 'executeEmergencyTreasurySweep' ? parsed.args.sweep : null;
}
