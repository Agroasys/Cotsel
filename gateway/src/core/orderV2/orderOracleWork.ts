/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../../errors';
import type { OrderCommandServiceDependencies } from './orderCommandService';
import type { OrderCommand } from './orderCommandRow';
import type { OrderOracleReply } from './orderOracleClient';

/** Work that the Oracle signs. A lost answer never counts as an answer here. */
export class OrderOracleWork {
  constructor(
    private readonly dependencies: Pick<
      OrderCommandServiceDependencies,
      'store' | 'oracle' | 'isPaused'
    >,
    private readonly then: {
      confirm(command: OrderCommand): Promise<OrderCommand>;
      endIfDecided(command: OrderCommand, refusal: string): Promise<OrderCommand>;
      settlePayment(command: OrderCommand): Promise<OrderCommand>;
    },
  ) {}

  async forward(command: OrderCommand): Promise<OrderCommand> {
    const { store, oracle } = this.dependencies;
    if (this.isStopped(command)) return store.note(command, 'New sends are paused');
    // The hold still stops them. They must be over before this review lifts it.
    if (command.action === 'resolve_correction')
      for (const payment of await store.unresolvedPayments(command))
        await this.then.settlePayment(payment);
    const claim = await store.claim(command, null);
    if (!claim.claimed) return claim.command;
    const reply = await oracle.execute(claim.command);
    if (reply.kind === 'declined') return store.returnToWaiting(claim.command, reply.reason);
    return this.apply(claim.command, reply);
  }

  async askAgain(command: OrderCommand): Promise<OrderCommand> {
    const { store, oracle } = this.dependencies;
    // The first request may never have arrived. Then asking again would send the old facts.
    const overtaken = command.effect === 'payout' && (await store.isReplacementReserved(command));
    if (!overtaken && !(await this.mayOnlyAsk(command)))
      return this.apply(command, await oracle.execute(command));
    const reply = await oracle.observe(command);
    // The request that asked for it can still be at work, so `unsent` proves nothing here.
    return reply.kind === 'answer' && reply.answer.outcome === 'unsent'
      ? store.note(command, 'Not sent yet, and stopped by a protection, newer facts or a pause')
      : this.apply(command, reply);
  }

  /** Only the Oracle can rule out a request that timed out here, because it can still be at work there. */
  async cancel(command: OrderCommand, reason: string): Promise<OrderCommand> {
    const { store, oracle } = this.dependencies;
    const reply = await oracle.cancel(command);
    if (reply.kind !== 'answer')
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'The Oracle did not confirm this');
    const { outcome, transactionHash } = reply.answer;
    if (transactionHash)
      return command.state === 'waiting'
        ? store.recordLateSubmission(command, transactionHash)
        : store.recordSubmitted(command, transactionHash, null);
    return outcome === 'rejected' || outcome === 'reverted'
      ? store.end(command, 'withdrawn', reason)
      : store.note(command, 'The outcome is not proven yet');
  }

  /** The Oracle proves that a different transaction took the nonce. Asking also lets it send again. */
  async gaveUp(command: OrderCommand, lost: 'resend' | 'observe'): Promise<boolean> {
    if (command.executor !== 'oracle') return false;
    const { oracle } = this.dependencies;
    const reply =
      lost === 'observe' || (await this.mayOnlyAsk(command))
        ? await oracle.observe(command)
        : await oracle.execute(command);
    return (
      reply.kind === 'answer' &&
      reply.answer.outcome === 'reverted' &&
      reply.answer.transactionHash?.toLowerCase() === command.transactionHash
    );
  }

  /** A pause stops work of the Oracle too, except a hold, which only keeps money where it is. */
  private isStopped({ effect }: OrderCommand): boolean {
    return effect !== 'protect' && this.dependencies.isPaused(effect);
  }

  /** Repeating a request could send it for the first time. After a protection or in a pause only ask. */
  private async mayOnlyAsk(command: OrderCommand): Promise<boolean> {
    return (
      this.isStopped(command) ||
      (command.effect === 'payout' && (await this.dependencies.store.isProtected(command)))
    );
  }

  private async apply(command: OrderCommand, reply: OrderOracleReply): Promise<OrderCommand> {
    const { store } = this.dependencies;
    if (reply.kind !== 'answer')
      return store.note(command, 'The Oracle did not confirm what happened to this instruction');
    const { answer } = reply;
    if (answer.transactionHash) {
      const submitted = await store.recordSubmitted(command, answer.transactionHash, null);
      return this.then.confirm(submitted);
    }
    switch (answer.outcome) {
      case 'unsent': {
        const waiting = await store.returnToWaiting(
          command,
          answer.reason ?? 'The Oracle did not send this instruction',
          answer.refusal,
        );
        return command.action === 'hold_correction' && answer.refusal === 'InvalidOrderState'
          ? this.then.endIfDecided(waiting, answer.refusal)
          : waiting;
      }
      case 'rejected':
        return store.end(
          await store.returnToWaiting(command, 'A reviewer rejected this instruction'),
          'refused',
          'A reviewer rejected this instruction',
        );
      case 'reverted':
        return store.returnToWaiting(
          command,
          answer.reason ?? 'The Oracle never signed this instruction',
          null,
          true,
        );
      case 'awaiting_approval':
        return store.note(command, 'Waiting for a reviewer of the Oracle');
      default:
        return store.note(command, answer.reason ?? 'The outcome is not proven yet');
    }
  }
}
