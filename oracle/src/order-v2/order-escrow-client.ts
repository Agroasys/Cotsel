/** SPDX-License-Identifier: Apache-2.0 */
import { Transaction, type Provider, type Signer, type TransactionLike } from 'ethers';
import {
  encodeOrderInstructionV2,
  isContractRevert,
  OrderEscrowV2__factory,
  requireReviewedOrderEscrowCode,
  verifyOrderInstructionReceiptV2,
  type OrderInstructionV2,
  type OrderOracleActionV2,
} from '@agroasys/sdk';
import {
  verifyOracleDispatchFinality,
  type createOracleDispatchWitnesses,
  type OracleDispatchFinality,
} from '../blockchain/dispatch-finality';
import { ContractError, ValidationError } from '../utils/errors';

const escrowAbi = OrderEscrowV2__factory.createInterface();
/** Only in this phase can the escrow pay from the origin or refund. Each later phase is permanent. */
const PHASE_LOCKED = 1n;
const WITNESS_TIMEOUT_MS = 10_000;

type Instruction = OrderInstructionV2<OrderOracleActionV2>;

/** The contract refused the call. `refusal` is its error name, which tells the caller what to wait for. */
export class OrderActionRefusedError extends ContractError {
  constructor(readonly refusal: string) {
    super(`The order escrow refused this action: ${refusal}`);
    this.name = 'OrderActionRefusedError';
  }
}

export interface OrderEscrowDeployment {
  chainId: number;
  escrowAddress: string;
  tokenAddress: string;
  codehash: string;
}

function refusalOf(error: unknown): string | null {
  if (!isContractRevert(error)) return null;
  const parsed = error.data ? escrowAbi.parseError(error.data) : null;
  return parsed?.name ?? 'UnknownRefusal';
}

export class OrderEscrowClient {
  constructor(
    readonly deployment: OrderEscrowDeployment,
    private readonly provider: Provider,
    private readonly signer: Signer,
    private readonly witnesses: ReturnType<typeof createOracleDispatchWitnesses>,
  ) {}

  assertDeployment({ binding }: Instruction): void {
    const { chainId, escrowAddress, tokenAddress } = this.deployment;
    if (
      binding.chainId !== String(chainId) ||
      binding.escrowAddress !== escrowAddress.toLowerCase() ||
      binding.tokenAddress !== tokenAddress.toLowerCase()
    )
      throw new ValidationError('The order belongs to a different escrow deployment');
  }

  requireReviewedCode(): Promise<void> {
    return requireReviewedOrderEscrowCode(this.provider, this.deployment);
  }

  async signerScope(): Promise<string> {
    return `${this.deployment.chainId}:${(await this.signer.getAddress()).toLowerCase()}`;
  }

  /**
   * Asks the contract itself whether it would accept the call now, and prices it. Everything that can
   * fail without a signature happens here, before the signer is reserved.
   */
  async prepare(instruction: Instruction): Promise<TransactionLike<string>> {
    const { orderKey, agreementDigest, escrowAddress } = instruction.binding;
    await this.requireReviewedCode();
    const escrow = OrderEscrowV2__factory.connect(escrowAddress, this.provider);
    if ((await escrow.fundedAgreement(orderKey)) !== agreementDigest)
      throw new ValidationError('The escrow holds no order with this signed agreement');
    const call = {
      from: await this.signer.getAddress(),
      to: escrowAddress,
      data: encodeOrderInstructionV2(instruction),
    };
    let estimate: bigint;
    try {
      estimate = await this.provider.estimateGas(call);
    } catch (error: unknown) {
      const refusal = refusalOf(error);
      throw refusal ? new OrderActionRefusedError(refusal) : error;
    }
    return this.signer.populateTransaction({
      ...call,
      chainId: this.deployment.chainId,
      value: 0n,
      gasLimit: (estimate * 12n) / 10n,
    });
  }

  /** Signs once. The caller must already hold the durable dispatch claim. */
  async sign(transaction: TransactionLike<string>): Promise<{ hash: string; raw: string }> {
    const raw = await this.signer.signTransaction(transaction);
    const { hash } = Transaction.from(raw);
    if (!hash) throw new Error('The signer returned an unsigned order transaction');
    return { hash, raw };
  }

  /** True while no node of this service knows a transaction at the nonce that these bytes use. */
  async isMissing(raw: string, storedHash: string | null): Promise<boolean> {
    const { hash, nonce } = Transaction.from(raw);
    if (hash !== storedHash) throw new Error('The stored transaction differs from its hash');
    const [next, known] = await Promise.all([
      this.provider.getTransactionCount(await this.signer.getAddress(), 'pending'),
      Promise.all(this.witnesses.map(({ provider }) => provider.getTransaction(hash!))),
    ]);
    return next === nonce && known.every((transaction) => transaction === null);
  }

  async broadcast(raw: string): Promise<void> {
    await this.provider.broadcastTransaction(raw);
  }

  verifyDispatchFinality(
    signerScope: string,
    transactionHash: string,
  ): Promise<OracleDispatchFinality> {
    return verifyOracleDispatchFinality(this.witnesses, signerScope, transactionHash);
  }

  /**
   * Whether the escrow can never again pay this order from the origin. Both witnesses must show it at a final
   * block. A pause does not count: once it is lifted, a transaction that still waits in a node would pay.
   */
  async isOriginPaymentStopped({ binding }: Instruction): Promise<boolean> {
    const stopped = await Promise.all(
      this.witnesses.map(({ provider }) =>
        withTimeout(async () => {
          const escrow = OrderEscrowV2__factory.connect(
            binding.escrowAddress,
            provider as Provider,
          );
          const at = { blockTag: 'finalized' };
          const [network, trade] = await Promise.all([
            provider.getNetwork(),
            escrow.getTrade(binding.orderKey, at),
          ]);
          if (network.chainId !== BigInt(this.deployment.chainId))
            throw new Error('A chain witness serves a different chain');
          return trade.phase > PHASE_LOCKED || BigInt(trade.disputeEvidence) !== 0n;
        }),
      ),
    );
    return stopped.length === 2 && stopped.every(Boolean);
  }

  /** Requires both witnesses to show this exact call, its events and its token movements. */
  async verifyExecution(
    instruction: Instruction,
    signerScope: string,
    transactionHash: string,
  ): Promise<OracleDispatchFinality> {
    const finality = await this.verifyDispatchFinality(signerScope, transactionHash);
    if (finality.receiptStatus === 0) return finality;
    const results = await Promise.all(
      this.witnesses.map(({ provider }) =>
        withTimeout(async () => {
          const [transaction, receipt] = await Promise.all([
            provider.getTransaction(transactionHash),
            provider.getTransactionReceipt(transactionHash),
          ]);
          return (
            transaction &&
            receipt?.blockHash.toLowerCase() === finality.blockHash &&
            verifyOrderInstructionReceiptV2(instruction, transaction, receipt)
          );
        }),
      ),
    );
    if (!results.every(Boolean))
      throw new ValidationError('The finalized transaction differs from the order instruction');
    return finality;
  }
}

async function withTimeout<T>(work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Independent order evidence is unavailable')),
          WITNESS_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
