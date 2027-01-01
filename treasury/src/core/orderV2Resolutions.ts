/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proposes and decides resolutions of order escrow V2 fee events. The proposal carries what the chain says, and the
 * chain is asked again before the approval: a person decides only what the chain leaves open.
 */
import { CallerSafeError } from '@agroasys/shared-http';
import {
  decideOrderV2Resolution,
  findBatchOfMovedSweep,
  findOrderV2FeeEvent,
  findOrderV2Resolution,
  insertOrderV2Resolution,
} from '../database/queries';
import type { FinalizedTransactionVerifier } from './finalizedTransaction';
import type { OrderV2FeeComponent, OrderV2FeeReader } from './orderV2Fees';
import {
  allowsResolution,
  type OrderV2FeeEventRecord,
  type OrderV2Resolution,
  type OrderV2ResolutionAction,
  type OrderV2ResolutionFinding,
  type SweepEvidence,
} from './orderV2ResolutionPolicy';
import { verifyOrderV2Sweep } from './orderV2Sweep';

const COMPONENT_TYPES = new Set(['LOGISTICS', 'PLATFORM_FEE', 'SETTLEMENT_SUPPORT_FEE']);

export interface ProposeResolution {
  feeEventId: number;
  action: OrderV2ResolutionAction;
  finding: OrderV2ResolutionFinding | null;
  /** Only for ADJUST. */
  components: Array<{ componentType: string; amountRaw: string }> | null;
  reason: string;
  evidenceReference: string;
  actor: string;
}

type ChainFindings = Pick<OrderV2Resolution, 'components' | 'sweep_evidence'>;

export class OrderV2ResolutionService {
  constructor(
    private readonly reader: Pick<OrderV2FeeReader, 'read'>,
    private readonly sweepVerifier: Pick<FinalizedTransactionVerifier, 'verify'>,
  ) {}

  async propose({ components, ...proposal }: ProposeResolution): Promise<OrderV2Resolution> {
    if ((proposal.action === 'ESCALATE') !== (proposal.finding !== null))
      throw new CallerSafeError('A finding belongs to ESCALATE, and ESCALATE needs one');
    if ((proposal.action === 'ADJUST') !== (components !== null))
      throw new CallerSafeError('Components belong to ADJUST, and ADJUST needs them');
    const event = await findOrderV2FeeEvent(proposal.feeEventId);
    if (!event) throw new CallerSafeError('Order escrow V2 fee event not found');
    const refusal = allowsResolution(event, proposal);
    if (refusal) throw new CallerSafeError(refusal);
    const found = await this.readChain(event, proposal.action, () =>
      requireDivision(event.amount_raw, components),
    );
    return insertOrderV2Resolution({
      ...proposal,
      components: found.components,
      sweepEvidence: found.sweep_evidence,
    });
  }

  async decide(data: {
    resolutionId: number;
    decision: 'APPROVED' | 'REJECTED';
    actor: string;
    note: string | null;
  }): Promise<OrderV2Resolution> {
    const resolution = await findOrderV2Resolution(data.resolutionId);
    if (!resolution) throw new CallerSafeError('Resolution not found');
    if (data.decision === 'APPROVED' && !resolution.decision) {
      const event = (await findOrderV2FeeEvent(resolution.order_v2_fee_event_id))!;
      const refusal = allowsResolution(event, resolution);
      if (refusal) throw new CallerSafeError(refusal);
      const found = await this.readChain(event, resolution.action, () => resolution.components!);
      if (
        found.sweep_evidence?.blockHash !== resolution.sweep_evidence?.blockHash ||
        divisionOf(found.components) !== divisionOf(resolution.components)
      )
        throw new CallerSafeError('The chain no longer says what this resolution was proposed on');
    }
    return decideOrderV2Resolution(data);
  }

  private async readChain(
    event: OrderV2FeeEventRecord,
    action: OrderV2ResolutionAction,
    decidedDivision: () => OrderV2FeeComponent[],
  ): Promise<ChainFindings> {
    if (action === 'REBIND_SWEEP')
      return { components: null, sweep_evidence: await this.proveMovedSweep(event) };
    if (action !== 'RESTORE' && action !== 'ADJUST')
      return { components: null, sweep_evidence: null };

    const { effect } = await this.readSameEvent(event);
    if (action === 'RESTORE') {
      if (effect.disposition !== 'BOOKED')
        throw new CallerSafeError(
          'The signed agreement does not divide this fee, so it cannot be restored. Finance can propose ADJUST',
        );
      return { components: effect.components, sweep_evidence: null };
    }
    if (effect.disposition === 'BOOKED')
      throw new CallerSafeError(
        'The signed agreement divides this fee. Another division is not allowed; propose RESTORE',
      );
    return { components: decidedDivision(), sweep_evidence: null };
  }

  private async readSameEvent(event: OrderV2FeeEventRecord) {
    const read = await this.reader.read({
      eventName: event.event_name,
      txHash: event.tx_hash,
      logIndex: event.log_index,
      blockNumber: event.block_number,
    });
    if (
      !read ||
      read.blockHash !== event.block_hash ||
      read.logIdentityHash !== event.log_identity_hash ||
      read.amountRaw !== event.amount_raw
    )
      throw new CallerSafeError('The chain no longer has this fee event as Treasury recorded it');
    return read;
  }

  /** The same signed transaction, batch, receiver and amount as the executed batch, final in its new block. */
  private async proveMovedSweep(event: OrderV2FeeEventRecord): Promise<SweepEvidence> {
    const batch = await findBatchOfMovedSweep(event.id);
    if (!batch)
      throw new CallerSafeError(
        'No executed batch had this exact withdrawal before its block left the chain. Match it to its batch, or escalate it',
      );
    const verdict = await this.sweepVerifier.verify(event.tx_hash, event.block_number);
    if (!verdict.finalized) {
      const message = `The withdrawal is not final in its new block: ${verdict.detail}`;
      throw verdict.unavailable ? new Error(message) : new CallerSafeError(message);
    }
    const refusal = verifyOrderV2Sweep(verdict, {
      batchReference: event.sweep_batch_reference!,
      receiver: event.sweep_receiver!,
      amountRaw: event.amount_raw,
    });
    if (refusal || verdict.blockHash !== event.block_hash)
      throw new CallerSafeError(
        `The transaction does not prove this withdrawal: ${refusal ?? 'it is in another block'}`,
      );
    if (
      !batch.approved_at ||
      verdict.blockTimestamp === undefined ||
      verdict.blockTimestamp < Math.ceil(batch.approved_at.getTime() / 1000)
    )
      throw new CallerSafeError('The new block is older than the approval of the batch');
    return verdict.finalizedEvidence;
  }
}

function requireDivision(
  amountRaw: string,
  components: ProposeResolution['components'],
): OrderV2FeeComponent[] {
  const parts = components ?? [];
  if (
    parts.length === 0 ||
    new Set(parts.map(({ componentType }) => componentType)).size !== parts.length ||
    parts.some(
      ({ componentType, amountRaw: part }) =>
        !COMPONENT_TYPES.has(componentType) || !/^[1-9]\d*$/.test(part),
    )
  )
    throw new CallerSafeError('Each component is named once, with a positive amount in base units');
  const total = parts.reduce((sum, part) => sum + BigInt(part.amountRaw), 0n);
  if (total !== BigInt(amountRaw))
    throw new CallerSafeError(
      `The components add up to ${total}, but the escrow kept exactly ${amountRaw}`,
    );
  return parts.map(({ componentType, amountRaw: part }) => ({
    componentType: componentType as OrderV2FeeComponent['componentType'],
    amountRaw: part,
    metadata: {},
  }));
}

function divisionOf(components: OrderV2FeeComponent[] | null): string {
  return (components ?? [])
    .map(({ componentType, amountRaw }) => `${componentType}:${amountRaw}`)
    .sort()
    .join(',');
}
