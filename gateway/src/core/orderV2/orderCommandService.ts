/** SPDX-License-Identifier: Apache-2.0 */
import { keccak256, toUtf8Bytes } from 'ethers';
import type { OrderExecutionGate, OrderFundingRequestV2 } from '@agroasys/sdk';
import { parseOrderFundingRequestV2 } from '@agroasys/sdk';
import { GatewayError } from '../../errors';
import { gaslessBroadcastFailureCode } from '../gaslessTransactionOutcomeStore';
import { Logger } from '../../logging/logger';
import type { GaslessRelayerBroadcastLock } from '../gaslessSettlementExecutionService';
import {
  describeOrderInstruction,
  parseOrderInstruction,
  type OrderCommandDescription,
  type StoredOrderInstruction,
} from './orderCommand';
import type { OrderCommand } from './orderCommandRow';
import { isLive, type NonceHolder, type OrderCommandStore } from './orderCommandStore';
import { invalidRequest, viewOrderCommand, type OrderCommandView } from './orderCommandView';
import { isPaymentContained, type OrderContainmentReader } from './orderContainment';
import type { OrderOracleClient } from './orderOracleClient';
import { OrderOracleWork } from './orderOracleWork';
import { OrderCallRefusedError, type OrderRelayer } from './orderRelayer';
import { OrderNonceTakenError, OrderNotSignedError } from './orderSigner';
import { readOrderState } from './orderState';

const ABANDONED_AFTER_SECONDS = 300;

export interface OrderCommandServiceDependencies {
  gate: OrderExecutionGate;
  store: OrderCommandStore;
  relayer: OrderRelayer;
  oracle: OrderOracleClient;
  /** V1 uses the same key, so this excludes V1 around nonce, signature and broadcast. */
  broadcastLock: GaslessRelayerBroadcastLock;
  /** Confirms that the registered signed terms contain exactly this policy. It throws when it cannot. */
  requireSignedTerms(request: OrderFundingRequestV2, ownerServiceId: string): Promise<void>;
  /** Reconciliation incidents. An unreadable answer stops payments too, and never a protection. */
  containment: OrderContainmentReader;
  /** Operator stops. Funding also stops while intake of new trades is paused. */
  isPaused(effect: OrderCommand['effect']): boolean;
}

export class OrderCommandService {
  private relayQueue: Promise<unknown> = Promise.resolve();

  private readonly oracleWork: OrderOracleWork;

  constructor(private readonly dependencies: OrderCommandServiceDependencies) {
    this.oracleWork = new OrderOracleWork(dependencies, {
      confirm: (command) => this.confirm(command),
      settlePayment: (command) => this.takeBack(command, 'A correction of this order was reviewed'),
      endIfDecided: (command, refusal) => this.endIfDecided(command, refusal),
    });
  }

  fund(ownerServiceId: string, sourceOperationId: string, value: unknown) {
    this.dependencies.gate.assertEnabled('fund_order');
    let request: OrderFundingRequestV2;
    try {
      request = parseOrderFundingRequestV2(value);
    } catch (error) {
      throw invalidRequest(error);
    }
    return this.submit(ownerServiceId, sourceOperationId, {
      action: { type: 'fund_order' },
      request,
    });
  }

  instruct(ownerServiceId: string, sourceOperationId: string, value: unknown) {
    this.dependencies.gate.assertEnabled('every order instruction');
    let instruction: StoredOrderInstruction;
    try {
      instruction = parseOrderInstruction(value);
    } catch (error) {
      throw invalidRequest(error);
    }
    return this.submit(ownerServiceId, sourceOperationId, instruction);
  }

  /** Moves the command forward when that is safe, and returns what is known. Callers repeat this. */
  async refresh(ownerServiceId: string, commandId: string): Promise<OrderCommandView> {
    this.dependencies.gate.assertEnabled('every order instruction');
    return viewOrderCommand(await this.advance(await this.required(ownerServiceId, commandId)));
  }

  /**
   * Takes back an instruction, also when it is still on its way here. Only `withdrawn` says that it can
   * never run. Any other state says what happened to it instead. It never sends anything for the first
   * time, and it sends a lost payment again only while the contract refuses it.
   */
  async withdraw(
    ownerServiceId: string,
    sourceOperationId: string,
    value: unknown,
  ): Promise<OrderCommandView> {
    const { gate, store } = this.dependencies;
    gate.assertEnabled('every order instruction');
    const command = await store.submit(
      this.describe(() => parseOrderInstruction(value)),
      {
        ownerServiceId,
        sourceOperationId,
        chainTime: await this.chainTime(),
        withdrawn: true,
      },
    );
    if (command.state === 'submitted' && command.effect === 'payout')
      await store.giveUpNonce(command);
    return viewOrderCommand(await this.takeBack(command, 'Taken back by the owning service'));
  }

  private async takeBack(command: OrderCommand, reason: string): Promise<OrderCommand> {
    const { store } = this.dependencies;
    if (command.state === 'submitted') return this.confirm(command, 'observe');
    if (command.state !== 'waiting' && command.state !== 'sending') return command;
    if (command.executor === 'relayer') {
      const current = command.state === 'sending' ? await this.returnAbandoned(command) : command;
      return current.state === 'waiting' ? store.end(current, 'withdrawn', reason) : current;
    }
    return this.oracleWork.cancel(command, reason);
  }

  /** A hold of a dispute that ended keeps the payment stopped, and only this service knows of it. */
  private async leftoverHolds(order: Parameters<OrderCommandStore['leftoverHolds']>[0]) {
    const { store } = this.dependencies;
    for (const hold of await store.leftoverHolds(order)) {
      if (hold.state === 'submitted') await this.advance(hold);
      else
        await this.takeBack(hold, 'The dispute behind this hold has ended').catch(() => undefined);
    }
    return (await store.leftoverHolds(order)).flatMap(({ state, instruction: { action } }) =>
      state === 'finalized' && 'correction' in action ? [action.correction] : [],
    );
  }

  /** What two witnesses call final, next to the protection this service has recorded. */
  async orderState(ownerServiceId: string, value: unknown, settlementTransactionHash?: string) {
    this.dependencies.gate.assertEnabled('every order instruction');
    return readOrderState(
      this.dependencies,
      (order) => this.leftoverHolds(order),
      ownerServiceId,
      value,
      settlementTransactionHash,
    );
  }

  private async submit(
    ownerServiceId: string,
    sourceOperationId: string,
    instruction: StoredOrderInstruction,
  ): Promise<OrderCommandView> {
    const { store } = this.dependencies;
    const described = this.describe(() => instruction);
    const chainTime = await this.chainTime();
    const { action } = instruction;
    if (
      'expiresAt' in action &&
      Number(action.expiresAt) <= chainTime &&
      !(await store.byOperation(ownerServiceId, sourceOperationId))
    )
      throw new GatewayError(400, 'VALIDATION_ERROR', 'The signature of this instruction expired');
    // Newer facts replace an unsent instruction. The Oracle must rule out the earlier request first.
    const live = await store.live(ownerServiceId, described.actionKey);
    if (live?.executor === 'oracle' && live.digest !== described.digest)
      await this.takeBack(live, 'Replaced by a newer instruction before it was signed');
    const command = await store.submit(described, {
      ownerServiceId,
      sourceOperationId,
      chainTime,
    });
    return viewOrderCommand(await this.advance(command));
  }

  private describe(read: () => StoredOrderInstruction): OrderCommandDescription {
    let instruction: StoredOrderInstruction;
    let described: OrderCommandDescription;
    try {
      instruction = read();
      described = describeOrderInstruction(instruction);
    } catch (error) {
      throw invalidRequest(error);
    }
    if (!this.dependencies.relayer.serves(instruction))
      throw new GatewayError(
        400,
        'VALIDATION_ERROR',
        'The order belongs to a different deployment',
      );
    return described;
  }

  /** Without a chain the clock of this host decides. A report must not be lost because of an outage. */
  private chainTime(): Promise<number> {
    return this.dependencies.relayer.chainTime().catch(() => Math.floor(Date.now() / 1000));
  }

  private async required(ownerServiceId: string, commandId: string): Promise<OrderCommand> {
    const command = await this.dependencies.store.get(commandId, ownerServiceId);
    if (!command) throw new GatewayError(404, 'NOT_FOUND', 'The order instruction does not exist');
    return command;
  }

  /** A failure here leaves the stored command as it was, so the caller can ask again. */
  private async advance(command: OrderCommand): Promise<OrderCommand> {
    try {
      if (command.state === 'waiting')
        return command.executor === 'oracle'
          ? await this.oracleWork.forward(command)
          : await this.relay(command);
      if (command.state === 'sending')
        return command.executor === 'oracle'
          ? await this.oracleWork.askAgain(command)
          : await this.returnAbandoned(command);
      return command.state === 'submitted' ? await this.confirm(command) : command;
    } catch (error) {
      Logger.warn('Order instruction could not advance', {
        commandId: command.commandId,
        action: command.action,
        // Never the message. Node errors repeat the whole call with the signature in it.
        failureCode: gaslessBroadcastFailureCode(error),
      });
      const current = (await this.dependencies.store.get(
        command.commandId,
        command.ownerServiceId,
      ))!;
      return isLive(current)
        ? this.dependencies.store.note(current, 'A required service or check is unavailable')
        : current;
    }
  }

  /** One relayed instruction at a time in this process, so waiting requests cannot use up the pool. */
  private inRelayQueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.relayQueue.then(work);
    this.relayQueue = run.catch(() => undefined);
    return run;
  }

  /** The managed signer may have signed already, and it never signs for the same nonce again. */
  private async returnAbandoned(command: OrderCommand): Promise<OrderCommand> {
    const { store, relayer } = this.dependencies;
    if (relayer.replacesNonces || !(await store.reservedNonce(command)))
      return store.returnAbandoned(command, ABANDONED_AFTER_SECONDS);
    if (command.action === 'protect_dispute') await this.placeHold(command);
    return store.note(command, 'The managed signer gave no clear answer. Its nonce needs recovery');
  }

  private async relay(command: OrderCommand): Promise<OrderCommand> {
    const { store, relayer } = this.dependencies;
    const blockers: NonceHolder[] = [];
    const relayed = await this.inRelayQueue(() => this.relayNow(command, blockers));
    // The Oracle has its own key, so its hold protects the order while the relayer nonce is taken.
    if (blockers.length && !relayer.replacesNonces && command.action === 'protect_dispute')
      await this.placeHold(command);
    // Nobody else may be asking about the transaction in the way, so follow it here.
    for (const { commandId, givesWay } of blockers) {
      const blocker = commandId && (await store.byId(commandId));
      if (!blocker) continue;
      // Nobody wants this payment, and only its own transaction can use up the nonce. With a hold it
      // reverts and pays nobody.
      if (
        !relayer.replacesNonces &&
        givesWay &&
        blocker.state === 'submitted' &&
        blocker.effect === 'payout' &&
        !(await this.paysNobody(blocker))
      ) {
        const hold = await store.openHold(blocker);
        await (hold ? this.advance(hold) : this.placeHold(blocker));
      }
      // Only its own service knows whether a lost payment is still wanted.
      if (blocker.state === 'submitted')
        await this.confirm(blocker, blocker.effect === 'payout' ? 'observe' : 'resend').catch(
          () => undefined,
        );
    }
    return relayed;
  }

  private async relayNow(command: OrderCommand, blockers: NonceHolder[]): Promise<OrderCommand> {
    const { store, relayer, broadcastLock, isPaused, requireSignedTerms } = this.dependencies;
    if (isPaused(command.effect)) return store.note(command, 'The relayer is paused');
    // Asked before the lock, so an outage of reconciliation cannot hold up the other relayer work.
    if (await isPaymentContained(this.dependencies.containment, command))
      return store.note(command, 'Stopped by a reconciliation incident');
    const { instruction } = command;
    if ('request' in instruction)
      await requireSignedTerms(instruction.request, command.ownerServiceId);
    const result = await broadcastLock.runExclusive(async () => {
      let transaction: Awaited<ReturnType<OrderRelayer['prepare']>>;
      try {
        transaction = await relayer.prepare(instruction);
      } catch (error) {
        if (error instanceof OrderCallRefusedError) return error;
        throw error;
      }
      const address = await relayer.signerAddress();
      const nonce = await relayer.nextNonce();
      const holders = await store.nonceHolders(address, nonce);
      // No node offers this nonce as used, so an earlier transaction never arrived. One nonce admits one
      // transaction, so whoever takes it makes sure that the earlier one can never run.
      const mayTake = holders.every(
        ({ holder, givesWay }) =>
          relayer.replacesNonces &&
          (givesWay || (command.effect === 'protect' && holder !== 'protect')),
      );
      if (!mayTake) {
        blockers.push(...holders);
        return store.note(command, 'An earlier relayer transaction is unresolved');
      }

      const claim = await store.claim(command, { address, nonce });
      if (!claim.claimed) return claim.command;
      let signed: Awaited<ReturnType<OrderRelayer['sign']>>;
      try {
        signed = await relayer.sign({ ...transaction, nonce }, claim.command);
      } catch (error) {
        if (error instanceof OrderNotSignedError)
          return store.returnToWaiting(claim.command, error.reason);
        if (!(error instanceof OrderNonceTakenError)) throw error;
        blockers.push({ holder: 'v1', commandId: null, givesWay: false });
        return store.returnToWaiting(claim.command, 'Another transaction reserved this nonce');
      }
      const { hash, raw } = signed;
      const submitted = await store.recordSubmitted(claim.command, hash, raw);
      // A dispute may have been recorded while this was being signed.
      if (command.effect === 'payout' && (await store.isProtected(command)))
        return store.note(submitted, 'Not sent, because a dispute or correction was recorded');
      if (await isPaymentContained(this.dependencies.containment, command)) {
        await store.giveUpNonce(submitted);
        return store.note(submitted, 'Not sent, because of a reconciliation incident');
      }
      try {
        await relayer.broadcast(raw);
        return submitted;
      } catch (error) {
        Logger.warn('Order broadcast has no clear answer', {
          commandId: command.commandId,
          transactionHash: hash,
          failureCode: gaslessBroadcastFailureCode(error),
        });
        return store.note(submitted, 'The broadcast had no clear answer');
      }
    });
    return result instanceof OrderCallRefusedError ? this.refused(command, result.refusal) : result;
  }

  private async refused(command: OrderCommand, refusal: string): Promise<OrderCommand> {
    const { store, relayer } = this.dependencies;
    const { instruction } = command;
    if (refusal === 'EnrollmentNotApproved' && command.action === 'fund_order') {
      await this.approveEnrollment(command);
      return store.note(command, 'Waiting for the enrollment approval', refusal);
    }
    if (instruction.action.type === 'protect_dispute' && !('request' in instruction)) {
      if (refusal === 'InvalidOrderState') return this.endIfDecided(command, refusal);
      if (refusal === 'InspectionPeriodEnded') {
        const { inspectionEndsAt } = await relayer.finalizedState(instruction.binding);
        // Zero means that the opening of the inspection is not final yet.
        if (inspectionEndsAt !== '0' && command.receivedAtChainTime >= Number(inspectionEndsAt))
          return store.end(
            command,
            'refused',
            'The claim arrived after the signed inspection period',
            refusal,
          );
        // The company reported in time and only the delivery was late. A hold keeps the payment in the
        // escrow, and the contract accepts the dispute while the hold is open.
        await this.placeHold(command);
        return store.note(command, 'Reported in time. Waiting for the protective hold', refusal);
      }
    }
    return store.note(command, `The escrow refused this instruction: ${refusal}`, refusal);
  }

  /** The contract accepts a correction id once, so a hold after a reviewed one needs a new id. */
  private async placeHold(command: OrderCommand): Promise<void> {
    const { store } = this.dependencies;
    const { instruction, commandId, ownerServiceId } = command;
    if ('request' in instruction) return;
    const hold = `${commandId}:hold:${await store.endedHolds(commandId)}`;
    const described = describeOrderInstruction({
      binding: instruction.binding,
      action: { type: 'hold_correction', correction: keccak256(toUtf8Bytes(hold)) },
    });
    await this.advance(
      await store.submit(described, {
        ownerServiceId,
        sourceOperationId: hold,
        chainTime: command.receivedAtChainTime,
      }),
    );
  }

  /** Whether the contract certainly refuses this payment now, so that sending it only uses up its nonce. */
  private async paysNobody(command: OrderCommand): Promise<boolean> {
    const { store, relayer } = this.dependencies;
    if (await store.isHeldOnChain(command)) return true;
    if (relayer.replacesNonces || 'request' in command.instruction) return false;
    return (await relayer.finalizedState(command.instruction.binding)).phase === 'closed';
  }

  /**
   * A protection ends only on final evidence. The refusal may come from a payment that is not final yet,
   * and that payment can still fail.
   */
  private async endIfDecided(command: OrderCommand, refusal: string): Promise<OrderCommand> {
    const { store, relayer } = this.dependencies;
    const { instruction } = command;
    if ('request' in instruction) return command;
    const state = await relayer.finalizedState(instruction.binding);
    const decided =
      state.phase === 'closed' ||
      (command.action === 'protect_dispute' && BigInt(state.disputeEvidence) !== 0n);
    return decided
      ? store.end(command, 'refused', 'The order is closed or already disputed', refusal)
      : store.note(command, 'Waiting for an earlier transaction of this order', refusal);
  }

  private async approveEnrollment(command: OrderCommand): Promise<void> {
    const { store, relayer } = this.dependencies;
    const { instruction } = command;
    if (!('request' in instruction)) return;
    const expiresAt = String(await relayer.enrollmentExpiry());
    const approval: StoredOrderInstruction = {
      action: { type: 'approve_enrollment', expiresAt },
      request: instruction.request,
    };
    const described = describeOrderInstruction(approval);
    const live = await store.live(command.ownerServiceId, described.actionKey);
    const pending =
      live && live.state !== 'waiting'
        ? live
        : await store.submit(described, {
            ownerServiceId: command.ownerServiceId,
            sourceOperationId: `${command.commandId}:approval:${expiresAt}`,
            chainTime: command.receivedAtChainTime,
          });
    // It waits in the relay queue behind this call. The next refresh of the funding finds the approval.
    void this.advance(pending).catch(() => undefined);
  }

  /**
   * Reads what the chain says. With `resend` a lost transaction is sent again. With `observe` that happens
   * only while the contract refuses the payment, because it then uses up its nonce and pays nobody.
   */
  private async confirm(
    command: OrderCommand,
    lost: 'resend' | 'observe' = 'resend',
  ): Promise<OrderCommand> {
    const { store, relayer } = this.dependencies;
    const sender =
      command.signerAddress !== null && command.transactionNonce !== null
        ? { address: command.signerAddress, nonce: command.transactionNonce }
        : null;
    const seen = await relayer.observe(command.instruction, command.transactionHash!, sender);
    if (seen.state === 'pending') return command;
    // A reverted protection protects nothing. It keeps its time of report and keeps payments stopped
    // until the contract accepts it, or the order is proven to be decided.
    if (seen.state === 'reverted' && command.effect === 'protect')
      return store.returnToWaiting(command, 'The escrow reverted this protection. Trying again');
    if (seen.state !== 'absent') return store.settle(command, seen.state, seen.evidence);
    if (seen.replaced || (await this.oracleWork.gaveUp(command, lost)))
      return store.returnToWaiting(command, 'Another transaction used this nonce, so it never ran');
    if (lost === 'resend' || (await this.paysNobody(command))) await this.repeatBroadcast(command);
    return store.note(command, 'No witness knows this transaction yet');
  }

  /** The same signed bytes can run only once. They still need the pause, the fence and a free nonce. */
  private async repeatBroadcast(command: OrderCommand): Promise<void> {
    const { store, relayer, broadcastLock, isPaused } = this.dependencies;
    const { signedTransaction, signerAddress, transactionNonce, effect } = command;
    if (!signedTransaction || signerAddress === null || transactionNonce === null) return;
    const contained = await isPaymentContained(this.dependencies.containment, command);
    // Its nonce must not block the protections of other orders.
    if (contained) await store.giveUpNonce(command);
    const repeat = async () => {
      if (isPaused(effect)) return;
      if (
        effect === 'payout' &&
        (contained ||
          (await isPaymentContained(this.dependencies.containment, command)) ||
          (await store.isProtected(command))) &&
        !(await this.paysNobody(command))
      )
        return;
      const others = (await store.nonceHolders(signerAddress, transactionNonce)).filter(
        ({ commandId }) => commandId !== command.commandId,
      );
      if (others.some(({ givesWay }) => !givesWay) && effect !== 'protect') return;
      // Another transaction can hold this nonce by now. Sending this one again could push it out.
      if ((await relayer.nextNonce()) !== transactionNonce) return;
      await relayer.broadcast(signedTransaction).catch(() => undefined);
    };
    await this.inRelayQueue(() => broadcastLock.runExclusive(repeat));
  }
}
