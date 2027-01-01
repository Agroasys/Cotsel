/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderCommand } from './orderCommandRow';
import type { OrderCommandServiceDependencies } from './orderCommandService';
import { isPaymentContained } from './orderContainment';

/** What the chain says about an instruction that was sent, and what follows from it. */
export class OrderChainOutcome {
  constructor(
    private readonly dependencies: Pick<
      OrderCommandServiceDependencies,
      'store' | 'relayer' | 'broadcastLock' | 'isPaused' | 'containment' | 'requireSignedTerms'
    >,
    private readonly then: {
      /** Whether the Oracle proves that its transaction can never run. */
      oracleGaveUp(command: OrderCommand, lost: 'resend' | 'observe'): Promise<boolean>;
      inRelayQueue<T>(work: () => Promise<T>): Promise<T>;
    },
  ) {}

  /**
   * Reads what the chain says. With `resend` a lost transaction is sent again. With `observe` that happens
   * only while the contract refuses the payment, because it then uses up its nonce and pays nobody.
   */
  async confirm(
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
    if (seen.replacedBy)
      return store.returnToWaiting(
        command,
        `Transaction ${seen.replacedBy.hash} used this nonce, so it never ran`,
        null,
        true,
        seen.replacedBy,
      );
    if (await this.then.oracleGaveUp(command, lost))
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
    // Recheck enrollment and funding before replaying stored bytes. A conflict
    // cannot prove the original submission failed, so leave it observable.
    if ('request' in command.instruction)
      await this.dependencies.requireSignedTerms(
        command.instruction.request,
        command.ownerServiceId,
      );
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
    await this.then.inRelayQueue(() => broadcastLock.runExclusive(repeat));
  }

  /** Whether the contract certainly refuses this payment now, so that sending it only uses up its nonce. */
  async paysNobody(command: OrderCommand): Promise<boolean> {
    const { store, relayer } = this.dependencies;
    if (await store.isHeldOnChain(command)) return true;
    if (relayer.replacesNonces || 'request' in command.instruction) return false;
    return (await relayer.finalizedState(command.instruction.binding)).phase === 'closed';
  }

  /**
   * A protection ends only on final evidence. The refusal may come from a payment that is not final yet,
   * and that payment can still fail.
   */
  async endIfDecided(command: OrderCommand, refusal: string): Promise<OrderCommand> {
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
}
