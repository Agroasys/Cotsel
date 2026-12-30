/** SPDX-License-Identifier: Apache-2.0 */
import {
  hashOrderInstructionV2,
  orderActionKeyV2,
  parseOrderOracleInstructionV2,
  type OrderExecutionGate,
  type OrderInstructionV2,
  type OrderOracleActionV2,
} from '@agroasys/sdk';
import { Transaction } from 'ethers';
import type { ContainmentGuard } from '../core/containment-guard';
import type { OracleActionLock } from '../core/oracle-action-lock';
import { settleEarlierSignerDispatch } from '../core/signer-reservation';
import { withOracleSigningCommand } from '../blockchain/oracle-signing-policy';
import {
  approveTrigger,
  claimTriggerDispatch,
  endUnsignedOrderDispatch,
  getUnresolvedSignerDispatch,
  rejectTrigger,
  updateTrigger,
} from '../database/queries';
import { ErrorType, TriggerStatus } from '../types/trigger';
import { classifyError, publicFailureMessage, ValidationError } from '../utils/errors';
import { Logger } from '../utils/logger';
import { OrderActionRefusedError, type OrderEscrowClient } from './order-escrow-client';
import type { RequirePaymentPermit } from './payment-permits';
import { isOrderTrigger, storedInstruction, type OrderTrigger } from './order-trigger';
import {
  insertOrderTrigger,
  isNonceSigned,
  latestOrderTrigger,
  orderTriggerByKey,
  recordSigned,
  recordUnsent,
} from './order-trigger-store';

type Instruction = OrderInstructionV2<OrderOracleActionV2>;

const orderOf = ({ binding }: Instruction) => ({
  chainId: Number(binding.chainId),
  escrowAddress: binding.escrowAddress,
  orderKey: binding.orderKey,
});

/**
 * `unsent` never reached the signer and may be asked for again. `unresolved` may have reached the chain,
 * so nothing is sent again until its outcome is proven. `reverted` is final and changed nothing. Without a
 * transaction hash it was never sent.
 */
export type OrderActionOutcome =
  | 'awaiting_approval'
  | 'rejected'
  | 'unsent'
  | 'unresolved'
  | 'submitted'
  | 'finalized'
  | 'reverted';

export interface OrderActionResult {
  idempotencyKey: string;
  action: string;
  orderKey: string;
  instructionDigest: string;
  outcome: OrderActionOutcome;
  transactionHash: string | null;
  /** The contract's own error name, when it refused the call. */
  refusal: string | null;
  reason: string | null;
}

export function orderActionOutcome(row: OrderTrigger): OrderActionOutcome {
  if (row.status === TriggerStatus.PENDING_APPROVAL) return 'awaiting_approval';
  if (row.status === TriggerStatus.REJECTED) return 'rejected';
  if (row.status === TriggerStatus.CONFIRMED) return 'finalized';
  if (row.status === TriggerStatus.TERMINAL_FAILURE) return 'reverted';
  if (!row.dispatch_started_at) return 'unsent';
  return row.tx_hash ? 'submitted' : 'unresolved';
}

function view(row: OrderTrigger, refusal: string | null = null): OrderActionResult {
  const outcome = orderActionOutcome(row);
  return {
    idempotencyKey: row.idempotency_key,
    action: row.trigger_type.slice('ORDER_V2_'.length).toLowerCase(),
    orderKey: row.trade_id,
    instructionDigest: row.order_instruction_digest,
    outcome,
    transactionHash: row.tx_hash,
    refusal,
    reason: outcome === 'finalized' || outcome === 'submitted' ? null : row.last_error,
  };
}

const PAYMENTS: ReadonlySet<string> = new Set(['release_origin', 'refund_unperformed']);
const isPayment = (row: OrderTrigger) => PAYMENTS.has(storedInstruction(row).action.type);
const NONCE_NEEDS_RECOVERY =
  'An earlier signed transaction still has the nonce of the managed signer. It needs recovery';
const ENDED: ReadonlySet<OrderActionOutcome> = new Set(['rejected', 'reverted']);

export class OrderActionService {
  constructor(
    private readonly dependencies: {
      client: OrderEscrowClient;
      gate: OrderExecutionGate;
      lock: OracleActionLock;
      containment: ContainmentGuard;
      /** Asked for payments only. A hold and a record never depend on the Gateway. */
      requirePermit: RequirePaymentPermit;
      manualApproval: boolean;
    },
  ) {}

  async execute(input: {
    requestId: string;
    requestHash: string | null;
    instruction: unknown;
  }): Promise<OrderActionResult> {
    const { lock } = this.dependencies;
    const instruction = this.parse(input.instruction);
    const actionKey = orderActionKeyV2(instruction);
    const digest = hashOrderInstructionV2(instruction);
    return lock.withLock(actionKey, async () => {
      const same = await orderTriggerByKey(`${actionKey}:${input.requestId}`);
      if (same && same.order_instruction_digest !== digest)
        throw new ValidationError('This request id already belongs to a different instruction');
      if (same && ENDED.has(orderActionOutcome(same))) return view(same);

      const latest = await latestOrderTrigger(actionKey);
      if (latest && !ENDED.has(orderActionOutcome(latest))) {
        if (latest.order_instruction_digest === digest) return this.advance(latest);
        if (latest.dispatch_started_at)
          throw new ValidationError('A different instruction for this action was already sent');
        // Nothing was signed for the earlier instruction, so the newer facts replace it.
        await this.rejectUnsent(latest, 'Replaced by a newer instruction before it was sent');
      }
      return this.advance(
        await insertOrderTrigger({
          ...input,
          actionKey,
          instruction,
          digest,
          status: TriggerStatus.PENDING,
        }),
      );
    });
  }

  /**
   * Makes sure that a request can never run, also when it is still on its way here. When the instruction
   * may already be on chain, nothing changes and the answer says what is known.
   */
  async cancel(input: {
    requestId: string;
    requestHash: string | null;
    instruction: unknown;
  }): Promise<OrderActionResult> {
    const instruction = this.parse(input.instruction);
    const actionKey = orderActionKeyV2(instruction);
    const digest = hashOrderInstructionV2(instruction);
    return this.dependencies.lock.withLock(actionKey, async () => {
      const key = `${actionKey}:${input.requestId}`;
      const same = await orderTriggerByKey(key);
      if (same && same.order_instruction_digest !== digest)
        throw new ValidationError('This request id already belongs to a different instruction');
      // A repeated or late cancel must not end a newer request that asks for the same.
      if (same && ENDED.has(orderActionOutcome(same))) return view(same);
      const latest = await latestOrderTrigger(actionKey);
      if (latest?.order_instruction_digest === digest && !ENDED.has(orderActionOutcome(latest))) {
        if (latest.tx_hash) return view(latest);
        // Nobody else can be signing it, because this call holds the lock of the action.
        if (latest.dispatch_started_at) await endUnsignedOrderDispatch(latest.idempotency_key, 0);
        else await this.rejectUnsent(latest, 'Taken back before it was sent');
      }
      return view(
        (await orderTriggerByKey(key)) ??
          (await insertOrderTrigger({
            ...input,
            actionKey,
            instruction,
            digest,
            status: TriggerStatus.REJECTED,
          })),
      );
    });
  }

  private rejectUnsent(row: OrderTrigger, reason: string): Promise<OrderTrigger> {
    return recordUnsent(row.idempotency_key, TriggerStatus.REJECTED, reason, ErrorType.VALIDATION);
  }

  /**
   * Reports what happened to an instruction and never sends it. `null` means that it never arrived here.
   */
  async observe(input: {
    requestId: string;
    instruction: unknown;
  }): Promise<OrderActionResult | null> {
    const instruction = this.parse(input.instruction);
    const actionKey = orderActionKeyV2(instruction);
    const latest =
      (await orderTriggerByKey(`${actionKey}:${input.requestId}`)) ??
      (await latestOrderTrigger(actionKey));
    return latest?.order_instruction_digest === hashOrderInstructionV2(instruction)
      ? view(latest)
      : null;
  }

  private parse(input: unknown): Instruction {
    let instruction: Instruction;
    try {
      instruction = parseOrderOracleInstructionV2(input);
    } catch (error: unknown) {
      throw new ValidationError((error as Error).message);
    }
    this.dependencies.gate.assertEnabled(instruction.action.type);
    this.dependencies.client.assertDeployment(instruction);
    return instruction;
  }

  async approve(idempotencyKey: string, actor: string): Promise<OrderActionResult> {
    const row = await this.required(idempotencyKey);
    this.dependencies.gate.assertEnabled(storedInstruction(row).action.type);
    return this.dependencies.lock.withLock(row.action_key, async () => {
      if (!(await approveTrigger(idempotencyKey, actor)))
        throw new ValidationError('The order instruction is not waiting for approval');
      const current = await this.required(idempotencyKey);
      // The Gateway knows the recorded disputes and this service does not. It asks for an approved
      // payment again only while none is recorded, so an approval alone never sends a payment.
      return isPayment(current) ? view(current) : this.advance(current);
    });
  }

  async reject(idempotencyKey: string, actor: string, reason?: string): Promise<OrderActionResult> {
    await rejectTrigger(idempotencyKey, actor, reason);
    return view(await this.required(idempotencyKey));
  }

  private async required(idempotencyKey: string): Promise<OrderTrigger> {
    const row = await orderTriggerByKey(idempotencyKey);
    if (!row) throw new ValidationError('The order instruction does not exist');
    return row;
  }

  /** Sends the instruction once, or returns the state of the attempt that already exists. */
  private async advance(row: OrderTrigger): Promise<OrderActionResult> {
    const { client, containment, manualApproval } = this.dependencies;
    const key = row.idempotency_key;
    if (row.status === TriggerStatus.PENDING_APPROVAL) return view(row);
    const instruction = storedInstruction(row);
    // A hold moves no money. Waiting for a person would leave the payment open to release.
    const protective = instruction.action.type === 'hold_correction';
    if (row.dispatch_started_at) {
      // This call holds the lock of the action, so the attempt without a hash has stopped for good.
      if (!row.tx_hash) {
        await endUnsignedOrderDispatch(key, 0);
        return view(await this.required(key));
      }
      if (await this.isStopped(row)) return view(row);
      await this.repeatBroadcast(row);
      return view(row);
    }
    if (manualApproval && !protective && !row.approved_by) {
      await updateTrigger(key, { status: TriggerStatus.PENDING_APPROVAL });
      return view(await this.required(key));
    }

    let transaction: Awaited<ReturnType<OrderEscrowClient['prepare']>>;
    try {
      if (!protective) await containment.assertOrderMayProgress(orderOf(instruction));
      const signerScope = await client.signerScope();
      const displaced = await this.freeSigner(signerScope, key);
      transaction = await client.prepare(instruction);
      // The lost payment may have arrived in the meantime. Then this is not the same nonce.
      if (displaced && transaction.nonce !== displaced.nonce)
        throw new ValidationError('The earlier payment is no longer lost; new sends are blocked');
      if (await isNonceSigned(signerScope, transaction.nonce!)) {
        Logger.error(NONCE_NEEDS_RECOVERY, { nonce: transaction.nonce });
        throw new ValidationError(NONCE_NEEDS_RECOVERY);
      }
      if (isPayment(row)) await this.dependencies.requirePermit(row, false);
      if (!(await claimTriggerDispatch(key, signerScope, displaced?.key)))
        throw new ValidationError('Oracle signer dispatch is reserved; new sends are blocked');
    } catch (error: unknown) {
      const failure = classifyError(error);
      const reason = publicFailureMessage(failure);
      Logger.warn('Order instruction was not sent', { actionKey: row.action_key, reason });
      return view(
        await recordUnsent(key, TriggerStatus.FAILED, reason, failure.errorType),
        error instanceof OrderActionRefusedError ? error.refusal : null,
      );
    }

    // From here the signer may have been used. No path below may send again.
    let stored = false;
    try {
      const { hash, raw } = await withOracleSigningCommand(
        {
          commandId: key,
          triggerType: row.trigger_type,
          tradeId: row.trade_id,
          orderInstruction: instruction,
        },
        () => client.sign(transaction),
      );
      // The hash is stored first. If the broadcast answer is lost, the worker still knows what to look for.
      await recordSigned(key, { hash, raw });
      stored = true;
      // An incident or a dispute may have been recorded while this was being signed. Then it waits unsent.
      if (await this.isStopped(row)) return view(await this.required(key));
      await client.broadcast(raw);
      Logger.audit('ORDER_INSTRUCTION_SUBMITTED', row.trade_id, {
        actionKey: row.action_key,
        hash,
      });
    } catch {
      if (stored)
        await updateTrigger(key, {
          last_error:
            'Original dispatch outcome requires independent reconciliation. Resubmission is blocked.',
          error_type: ErrorType.NETWORK,
        });
      // Nothing was broadcast. A new request can sign again, and this one never will.
      else await endUnsignedOrderDispatch(key, 0);
      Logger.error('Order instruction outcome is unknown', { actionKey: row.action_key });
    }
    return view(await this.required(key));
  }

  /** Whether something that was recorded by now stops a signed instruction. A hold always goes on. */
  private async isStopped(row: OrderTrigger): Promise<boolean> {
    if (storedInstruction(row).action.type === 'hold_correction') return false;
    if (await this.isContained(row)) return true;
    if (!isPayment(row)) return false;
    return this.dependencies.requirePermit(row, true).then(
      () => false,
      () => true,
    );
  }

  private async isContained(row: OrderTrigger): Promise<boolean> {
    return this.dependencies.containment
      .assertOrderMayProgress(orderOf(storedInstruction(row)))
      .then(
        () => false,
        () => true,
      );
  }

  /** The same signed bytes can run only once, so sending them again is safe after a lost broadcast. */
  private async repeatBroadcast(row: OrderTrigger): Promise<void> {
    const { client } = this.dependencies;
    const raw = row.order_signed_transaction;
    if (!raw || row.displaced_by || orderActionOutcome(row) !== 'submitted') return;
    try {
      if (await client.isMissing(raw, row.tx_hash)) await client.broadcast(raw);
    } catch {
      Logger.warn('A lost order transaction could not be sent again', {
        actionKey: row.action_key,
      });
    }
  }

  /**
   * Waits for the earlier transaction of this signer. A lost one is sent again if it moves no money. A
   * lost payment is not, because a dispute may be recorded by now. Nor is an instruction of an order that
   * an incident stops. The next instruction takes that nonce instead, so the lost one can then never run.
   * The result names it.
   *
   * The managed signer never signs a nonce twice, so there a lost payment has to use its nonce itself. It is
   * sent for that only once the escrow is certain to refuse it, and then no permit is needed.
   */
  private async freeSigner(
    signerScope: string,
    key: string,
  ): Promise<{ key: string; nonce: number } | null> {
    const { client } = this.dependencies;
    try {
      await settleEarlierSignerDispatch(client, signerScope, key);
      return null;
    } catch (error: unknown) {
      const earlier = await getUnresolvedSignerDispatch(signerScope);
      if (!earlier || !isOrderTrigger(earlier) || !earlier.order_signed_transaction) throw error;
      const instruction = storedInstruction(earlier);
      const { type } = instruction.action;
      const staysUnsent =
        PAYMENTS.has(type) || (type !== 'hold_correction' && (await this.isContained(earlier)));
      if (!staysUnsent) {
        await this.repeatBroadcast(earlier);
        throw error;
      }
      if (
        PAYMENTS.has(type) &&
        earlier.signing_request_id &&
        (await client.isOriginPaymentStopped(instruction).catch(() => false))
      ) {
        await this.repeatBroadcast(earlier);
        throw error;
      }
      const raw = earlier.order_signed_transaction;
      if (await client.isMissing(raw, earlier.tx_hash))
        return { key: earlier.idempotency_key, nonce: Transaction.from(raw).nonce };
      throw error;
    }
  }
}
