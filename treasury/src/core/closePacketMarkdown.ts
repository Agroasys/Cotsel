/** SPDX-License-Identifier: Apache-2.0 */
import type { TreasuryAccountingPeriodClosePacket } from '../types';

export function renderTreasuryAccountingPeriodClosePacketMarkdown(
  packet: TreasuryAccountingPeriodClosePacket,
): string {
  const lines: string[] = [];

  lines.push(`# Treasury Close Packet: ${packet.period.period_key}`);
  lines.push('');
  lines.push(`- Generated at: ${packet.generated_at}`);
  lines.push(`- Settlement versions: ${packet.scopes.join(', ')}`);
  lines.push(`- Ready for close: ${packet.ready_for_close ? 'yes' : 'no'}`);
  lines.push(`- Reconciliation status: ${packet.reconciliation.status}`);
  lines.push(`- Reconciliation freshness: ${packet.reconciliation.freshness}`);
  lines.push('');
  lines.push('## Rollforward');
  lines.push('');
  lines.push(`- Opening held: ${packet.rollforward.opening_held_raw}`);
  lines.push(`- New accruals: ${packet.rollforward.new_accruals_raw}`);
  lines.push(`- Allocated to batches: ${packet.rollforward.allocated_to_batches_raw}`);
  lines.push(`- Swept on-chain: ${packet.rollforward.swept_onchain_raw}`);
  lines.push(`- Handed off externally: ${packet.rollforward.handed_off_raw}`);
  lines.push(`- Realized: ${packet.rollforward.realized_raw}`);
  lines.push(`- Ending held: ${packet.rollforward.ending_held_raw}`);
  lines.push(`- Unresolved exceptions: ${packet.rollforward.unresolved_exception_raw}`);
  if (packet.order_v2_liability) {
    const { opening_raw, accruals_raw, reversals_raw, withdrawals_raw, closing_raw } =
      packet.order_v2_liability;
    lines.push('');
    lines.push('## Fees held by the order escrow V2');
    lines.push('');
    lines.push(`- Opening: ${opening_raw}`);
    lines.push(`- Accruals: ${accruals_raw}`);
    lines.push(`- Reversals: ${reversals_raw}`);
    lines.push(`- Withdrawals: ${withdrawals_raw}`);
    lines.push(`- Closing: ${closing_raw}`);
  }
  lines.push('');
  lines.push('## Blocking Issues');
  lines.push('');

  if (packet.blocking_issues.length === 0) {
    lines.push('- None');
  } else {
    for (const issue of packet.blocking_issues) {
      lines.push(
        `- [${issue.owner}] ${issue.code}: ${issue.message}${
          issue.trade_id ? ` (trade ${issue.trade_id})` : ''
        }${issue.sweep_batch_id ? ` (batch ${issue.sweep_batch_id})` : ''}${
          issue.ledger_entry_id ? ` (entry ${issue.ledger_entry_id})` : ''
        }`,
      );
    }
  }

  lines.push('');
  lines.push('## Warning Issues');
  lines.push('');

  if (packet.warning_issues.length === 0) {
    lines.push('- None');
  } else {
    for (const issue of packet.warning_issues) {
      lines.push(
        `- [${issue.owner}] ${issue.code}: ${issue.message}${
          issue.trade_id ? ` (trade ${issue.trade_id})` : ''
        }${issue.sweep_batch_id ? ` (batch ${issue.sweep_batch_id})` : ''}${
          issue.ledger_entry_id ? ` (entry ${issue.ledger_entry_id})` : ''
        }`,
      );
    }
  }

  lines.push('');
  lines.push('## Batches');
  lines.push('');

  if (packet.batches.length === 0) {
    lines.push('- No sweep batches are linked to this accounting period.');
  } else {
    for (const batch of packet.batches) {
      lines.push(
        `- Batch ${batch.batch.batch_key} (${batch.batch.status}): expected ${batch.totals.expected_total_raw}, allocated ${batch.totals.allocated_total_raw}, entries ${batch.totals.entry_count}`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}
