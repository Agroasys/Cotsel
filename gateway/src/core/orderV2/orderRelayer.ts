/** SPDX-License-Identifier: Apache-2.0 */
import { type Provider, type TransactionReceipt, type TransactionResponse } from 'ethers';
import {
  findNonceUser,
  isContractRevert,
  OrderEscrowV2__factory,
  requireReviewedOrderEscrowCode,
  orderEventNameV2,
  verifyOrderEscrowV2Receipt,
  type NonceOwner,
  type NonceUser,
  type OrderFundingBindingV2,
} from '@agroasys/sdk';
import {
  describeOrderInstruction,
  encodeOrderCommand,
  verifyOrderCommandReceipt,
  type OrderCommandEvidence,
  type StoredOrderInstruction,
} from './orderCommand';
import type { OrderCommand } from './orderCommandRow';
import { OrderNotSignedError, type OrderSigner, type SignableTransaction } from './orderSigner';

const escrowAbi = OrderEscrowV2__factory.createInterface();
const WITNESS_TIMEOUT_MS = 10_000;
const ENROLLMENT_SECONDS = 900n;

export interface OrderEscrowDeployment {
  chainId: number;
  escrowAddress: string;
  tokenAddress: string;
  codehash: string;
}
export interface OrderRelayLimits {
  maxGasLimit: bigint;
  maxFeePerGasWei: bigint;
  maxNativeCostWei: bigint;
}

/** The contract refused the call before anything was signed. */
export class OrderCallRefusedError extends Error {
  constructor(readonly refusal: string) {
    super(`The order escrow refused this instruction: ${refusal}`);
    this.name = 'OrderCallRefusedError';
  }
}

export type OrderTransactionObservation =
  | { state: 'finalized' | 'reverted'; evidence: OrderCommandEvidence }
  /** Known to a witness but not final yet, or the two witnesses do not agree yet. */
  | { state: 'pending' }
  /** No witness knows it. It may still arrive, unless both saw which transaction used its nonce. */
  | { state: 'absent'; replacedBy: NonceUser | null };

export interface OrderChainState {
  blockNumber: number;
  phase: 'unfunded' | 'locked' | 'origin_released' | 'inspection_open' | 'closed';
  remaining: string;
  inspectionOpenedAt: string;
  inspectionEndsAt: string;
  silenceCounts: boolean;
  deliveryEvidence: string;
  openCorrections: string;
  disputeEvidence: string;
  /** Governance stopped the payments of this order on chain. */
  /** Administrators stopped this order or the whole escrow. The contract refuses every payment of it. */
  orderPaused: boolean;
}
const phases = ['unfunded', 'locked', 'origin_released', 'inspection_open', 'closed'] as const;

function sameWitness<T>([first, second]: T[]): T | null {
  return JSON.stringify(first) === JSON.stringify(second) ? first : null;
}

export class OrderRelayer {
  constructor(
    readonly deployment: OrderEscrowDeployment,
    private readonly provider: Provider,
    private readonly signer: OrderSigner,
    private readonly witnesses: readonly Provider[],
    private readonly limits: OrderRelayLimits,
  ) {}

  signerAddress(): Promise<string> {
    return this.signer.address();
  }

  get replacesNonces(): boolean {
    return this.signer.replacesNonces;
  }

  async chainTime(): Promise<number> {
    const block = await this.provider.getBlock('latest');
    if (!block) throw new Error('The chain has no readable block');
    return block.timestamp;
  }

  async enrollmentExpiry(): Promise<bigint> {
    const escrow = OrderEscrowV2__factory.connect(this.deployment.escrowAddress, this.provider);
    const longest = await escrow.maxFundingApprovalLifetime();
    const seconds = longest < ENROLLMENT_SECONDS ? longest : ENROLLMENT_SECONDS;
    return BigInt(await this.chainTime()) + seconds;
  }

  /** Asks the contract whether it accepts the call now, and prices it. Nothing is signed here. */
  async prepare(instruction: StoredOrderInstruction): Promise<Omit<SignableTransaction, 'nonce'>> {
    const { escrowAddress, chainId } = this.deployment;
    await requireReviewedOrderEscrowCode(this.provider, this.deployment);
    if (!('request' in instruction)) {
      const { orderKey, agreementDigest } = instruction.binding;
      const escrow = OrderEscrowV2__factory.connect(escrowAddress, this.provider);
      if ((await escrow.fundedAgreement(orderKey)) !== agreementDigest)
        throw new OrderCallRefusedError('UnknownAgreement');
    }
    const call = {
      from: await this.signer.address(),
      to: escrowAddress,
      data: encodeOrderCommand(instruction),
    };
    let estimate: bigint;
    try {
      estimate = await this.provider.estimateGas(call);
    } catch (error: unknown) {
      if (!isContractRevert(error)) throw error;
      const refusal = error.data ? escrowAbi.parseError(error.data)?.name : undefined;
      throw new OrderCallRefusedError(refusal ?? 'UnknownRefusal');
    }
    const gasLimit = (estimate * 12n) / 10n;
    const fees = await this.provider.getFeeData();
    const price = fees.maxFeePerGas ?? fees.gasPrice;
    if (
      !price ||
      gasLimit > this.limits.maxGasLimit ||
      price > this.limits.maxFeePerGasWei ||
      gasLimit * price > this.limits.maxNativeCostWei
    )
      throw new Error('The relayer cost limits do not allow this call now');
    return {
      to: call.to,
      data: call.data,
      chainId,
      value: 0n,
      gasLimit,
      ...(fees.maxFeePerGas === null
        ? { type: 0, gasPrice: price }
        : {
            type: 2,
            maxFeePerGas: price,
            maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n,
          }),
    };
  }

  async nextNonce(): Promise<number> {
    return this.provider.getTransactionCount(await this.signer.address(), 'pending');
  }

  async sign(
    transaction: SignableTransaction,
    command: OrderCommand,
  ): Promise<{ hash: string; raw: string }> {
    if (this.replacesNonces || command.action !== 'release_accepted')
      return this.signer.sign(transaction, command);
    // The buyer signed this time too, and the managed signer checks the signature.
    const escrow = OrderEscrowV2__factory.connect(this.deployment.escrowAddress, this.provider);
    const { inspectionOpenedAt } = await escrow.getTrade(command.orderKey).catch(() => {
      throw new OrderNotSignedError('The chain could not be read');
    });
    return this.signer.sign(transaction, command, String(inspectionOpenedAt));
  }

  async broadcast(raw: string): Promise<void> {
    await this.provider.broadcastTransaction(raw);
  }

  /** Two independent endpoints must agree before an outcome counts. */
  async observe(
    instruction: StoredOrderInstruction,
    hash: string,
    sender: NonceOwner | null,
  ): Promise<OrderTransactionObservation> {
    const seen = await this.ask(async (witness) => {
      const [transaction, receipt, finalized] = await Promise.all([
        witness.getTransaction(hash),
        witness.getTransactionReceipt(hash),
        witness.getBlock('finalized'),
      ]);
      const canonical = receipt && (await witness.getBlock(receipt.blockNumber));
      return { transaction, receipt, finalized, canonical };
    });
    if (seen.every(({ transaction, receipt }) => !transaction && !receipt))
      return {
        state: 'absent',
        replacedBy: sender ? await this.findReplacement(hash, sender) : null,
      };

    const wanted = hash.toLowerCase();
    const outcomes = seen.map(({ transaction, receipt, finalized, canonical }) => {
      if (
        transaction?.hash.toLowerCase() !== wanted ||
        receipt?.hash.toLowerCase() !== wanted ||
        (receipt.status !== 0 && receipt.status !== 1) ||
        !finalized ||
        finalized.number < receipt.blockNumber ||
        canonical?.hash !== receipt.blockHash
      )
        return null;
      const different = () =>
        new Error('The finalized transaction differs from the order instruction');
      // A reverted transaction has no events, so only its own content says that it was this instruction.
      if (
        !this.isCallOf(instruction, transaction) ||
        (sender &&
          (transaction.from.toLowerCase() !== sender.address.toLowerCase() ||
            transaction.nonce !== sender.nonce))
      )
        throw different();
      const verified =
        receipt.status === 1 ? verifyOrderCommandReceipt(instruction, transaction, receipt) : null;
      if (receipt.status === 1 && !verified) throw different();
      return {
        status: receipt.status,
        transactionHash: receipt.hash.toLowerCase(),
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash.toLowerCase(),
        events: verified?.events ?? [],
        ...(verified?.binding ? { binding: verified.binding } : {}),
      };
    });
    const agreed = outcomes.every(Boolean) ? sameWitness(outcomes) : null;
    if (!agreed) return { state: 'pending' };
    const { status, ...evidence } = agreed;
    return {
      state: status === 1 ? 'finalized' : 'reverted',
      evidence: {
        ...evidence,
        finalizedBlockNumber: Math.min(...seen.map(({ finalized }) => finalized!.number)),
      },
    };
  }

  private isCallOf(instruction: StoredOrderInstruction, transaction: TransactionResponse): boolean {
    const { chainId, escrowAddress } = this.deployment;
    return (
      transaction.chainId === BigInt(chainId) &&
      transaction.to?.toLowerCase() === escrowAddress.toLowerCase() &&
      transaction.value === 0n &&
      transaction.data.toLowerCase() === encodeOrderCommand(instruction).toLowerCase()
    );
  }

  /**
   * The different transaction that used this nonce, when both witnesses show the same one. That a nonce is
   * used proves nothing by itself, because a node can lack the history of the transaction that is wanted.
   */
  private async findReplacement(hash: string, sender: NonceOwner): Promise<NonceUser | null> {
    const users = await this.ask((witness) => findNonceUser(witness, sender).catch(() => null));
    const agreed = users.every(Boolean) ? sameWitness(users) : null;
    return agreed && agreed.hash !== hash.toLowerCase() ? agreed : null;
  }

  /** The state of one funded order at a block that both witnesses call final. */
  async finalizedState({
    orderKey,
    agreementDigest,
  }: OrderFundingBindingV2): Promise<OrderChainState> {
    const heads = await this.ask((witness) => witness.getBlock('finalized'));
    if (!heads.every(Boolean)) throw new Error('No finalized block is available');
    const blockNumber = Math.min(...heads.map((head) => head!.number));
    const states = await this.ask(async (witness) => {
      const escrow = OrderEscrowV2__factory.connect(this.deployment.escrowAddress, witness);
      const at = { blockTag: blockNumber };
      const [block, funded, trade, orderPaused, escrowPaused] = await Promise.all([
        witness.getBlock(blockNumber),
        escrow.fundedAgreement(orderKey, at),
        escrow.getTrade(orderKey, at),
        escrow.orderPaused(orderKey, at),
        escrow.globallyPaused(at),
      ]);
      if (funded !== agreementDigest) throw new Error('The escrow holds no such funded order');
      return {
        blockHash: block?.hash,
        blockNumber,
        phase: phases[Number(trade.phase)],
        remaining: String(trade.remaining),
        inspectionOpenedAt: String(trade.inspectionOpenedAt),
        inspectionEndsAt: String(trade.inspectionEndsAt),
        silenceCounts: trade.silenceCounts,
        deliveryEvidence: trade.deliveryEvidence,
        openCorrections: String(trade.openCorrections),
        disputeEvidence: trade.disputeEvidence,
        orderPaused: orderPaused || escrowPaused,
      };
    });
    const agreed = sameWitness(states);
    if (!agreed) throw new Error('The chain witnesses disagree about this order');
    const { blockHash: _blockHash, ...state } = agreed;
    return state;
  }

  /**
   * Governance settles a dispute with its own wallets, so no instruction of this service describes it.
   * The caller supplies a transaction hash and this checks it. A wrong hash proves nothing.
   */
  async verifyGovernedSettlement(binding: OrderFundingBindingV2, hash: string) {
    const results = await this.ask(async (witness) => {
      const [transaction, receipt, finalized] = await Promise.all([
        witness.getTransaction(hash),
        witness.getTransactionReceipt(hash),
        witness.getBlock('finalized'),
      ]);
      const canonical = receipt && (await witness.getBlock(receipt.blockNumber));
      if (
        transaction?.hash.toLowerCase() !== hash.toLowerCase() ||
        receipt?.hash.toLowerCase() !== hash.toLowerCase() ||
        !finalized ||
        finalized.number < receipt.blockNumber ||
        canonical?.hash !== receipt.blockHash
      )
        return null;
      return this.readGovernedSettlement(binding, transaction, receipt);
    });
    return results.every(Boolean) ? sameWitness(results) : null;
  }

  private readGovernedSettlement(
    binding: OrderFundingBindingV2,
    transaction: TransactionResponse,
    receipt: TransactionReceipt,
  ) {
    const settled = receipt.logs
      .filter((log) => log.address.toLowerCase() === binding.escrowAddress)
      .map((log) => escrowAbi.parseLog(log))
      .find(
        (event) =>
          event?.name === orderEventNameV2.resolve_dispute && event.args.key === binding.orderKey,
      );
    if (!settled) return null;
    const { supplierAmount, buyerAmount, feesKept, resolution } = settled.args;
    // Before the origin release the whole deposit is allocated. After it, only the final tranche is left.
    for (const remaining of [BigInt(binding.totalAmount), BigInt(binding.finalTranche)]) {
      const verified = verifyOrderEscrowV2Receipt(
        {
          chainId: BigInt(binding.chainId),
          escrow: binding.escrowAddress,
          asset: binding.tokenAddress,
        },
        transaction.chainId,
        receipt,
        {
          action: 'resolve_dispute',
          orderKey: binding.orderKey,
          buyer: binding.buyerAddress,
          supplier: binding.supplierAddress,
          remaining,
          supplierAmount,
          buyerAmount,
          feesKept,
          evidence: resolution,
        },
      );
      if (verified)
        return {
          transactionHash: receipt.hash.toLowerCase(),
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash.toLowerCase(),
          supplierAmount: String(supplierAmount),
          buyerAmount: String(buyerAmount),
          feesKept: String(feesKept),
          resolution: String(resolution),
        };
    }
    return null;
  }

  private async ask<T>(question: (witness: Provider) => Promise<T>): Promise<T[]> {
    if (this.witnesses.length !== 2)
      throw new Error('Two independent chain witnesses are required');
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.all(
          this.witnesses.map(async (witness) => {
            if ((await witness.getNetwork()).chainId !== BigInt(this.deployment.chainId))
              throw new Error('A chain witness serves a different chain');
            return question(witness);
          }),
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Independent chain evidence is unavailable')),
            WITNESS_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  serves(instruction: StoredOrderInstruction): boolean {
    const { chainId, escrowAddress, tokenAddress } = describeOrderInstruction(instruction);
    return (
      chainId === this.deployment.chainId &&
      escrowAddress === this.deployment.escrowAddress.toLowerCase() &&
      tokenAddress === this.deployment.tokenAddress.toLowerCase()
    );
  }
}
