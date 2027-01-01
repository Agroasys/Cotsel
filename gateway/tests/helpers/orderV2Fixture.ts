/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderCommand } from '../../src/core/orderV2/orderCommandRow';
import type { OrderCommandView } from '../../src/core/orderV2/orderCommandView';
import type { Pool } from 'pg';
import { id, JsonRpcProvider, ZeroHash } from 'ethers';
import {
  buildOrderAcceptanceTypedDataV2,
  buildOrderDisputeTypedDataV2,
  encodeOrderInstructionV2,
  type OrderFundingBindingV2,
  type OrderInstructionV2,
  type OrderOracleActionV2,
} from '@agroasys/sdk';
import { createPostgresRelayerKeyLock } from '../../src/core/gaslessRelayerBroadcastLock';
import {
  OrderCommandService,
  type OrderCommandServiceDependencies,
} from '../../src/core/orderV2/orderCommandService';
import { createOrderCommandStore } from '../../src/core/orderV2/orderCommandStore';
import { oracleRequestId } from '../../src/core/orderV2/orderOracleClient';
import type {
  OrderOracleAnswer,
  OrderOracleClient,
  OrderOracleReply,
} from '../../src/core/orderV2/orderOracleClient';
import { OrderRelayer } from '../../src/core/orderV2/orderRelayer';
import { createLocalOrderSigner, type OrderSigner } from '../../src/core/orderV2/orderSigner';
import { OrderChain } from '../../../oracle/tests/helpers/orderChain';
import { createUserActionEnginePostgres } from './userActionEnginePostgres';

export const OWNER = 'marketplace';
export const GRAMS = '2000000000';

/**
 * Stands in for the Oracle service, whose own suite proves its storage and approval rules. It signs with
 * the real Oracle role on the real contracts, and it can lose a request or an answer.
 */
export class LocalOracle implements OrderOracleClient {
  mode: 'normal' | 'lose_request' | 'lose_answer' | 'decline' = 'normal';
  readonly asked: string[] = [];
  /** What happened to each request. The real Oracle also remembers a request that it cancelled. */
  private readonly known = new Map<string, OrderOracleAnswer>();

  constructor(private readonly chain: OrderChain) {}

  async execute(command: OrderCommand): Promise<OrderOracleReply> {
    this.asked.push(`execute:${command.action}`);
    if (this.mode === 'lose_request') return { kind: 'unknown' };
    if (this.mode === 'decline') return { kind: 'declined', reason: 'declined' };
    const known = this.known.get(oracleRequestId(command));
    if (known) return { kind: 'answer', answer: known };
    const answer = await this.send(command);
    return this.mode === 'lose_answer' ? { kind: 'unknown' } : { kind: 'answer', answer };
  }

  async observe(command: OrderCommand): Promise<OrderOracleReply> {
    this.asked.push(`observe:${command.action}`);
    const answer = this.known.get(oracleRequestId(command));
    return answer ? { kind: 'answer', answer } : { kind: 'unknown' };
  }

  async cancel(command: OrderCommand): Promise<OrderOracleReply> {
    this.asked.push(`cancel:${command.action}`);
    if (this.mode !== 'normal') return { kind: 'unknown' };
    const answer: OrderOracleAnswer = this.known.get(oracleRequestId(command)) ?? {
      idempotencyKey: `${command.actionKey}:${oracleRequestId(command)}`,
      outcome: 'rejected',
      transactionHash: null,
      refusal: null,
      reason: 'cancelled',
    };
    this.known.set(oracleRequestId(command), answer);
    return { kind: 'answer', answer };
  }

  private async send(command: OrderCommand): Promise<OrderOracleAnswer> {
    const call = {
      to: command.escrowAddress,
      data: encodeOrderInstructionV2(
        command.instruction as OrderInstructionV2<OrderOracleActionV2>,
      ),
    };
    const answer = {
      idempotencyKey: `${command.actionKey}:${oracleRequestId(command)}`,
      reason: null,
      refusal: null,
      transactionHash: null,
    };
    let estimate: bigint;
    try {
      estimate = await this.chain.oracle.estimateGas(call);
    } catch (error) {
      const refusal = this.chain.escrow.interface.parseError((error as { data: string }).data);
      return { ...answer, outcome: 'unsent', refusal: refusal!.name, reason: 'refused' };
    }
    // The margin of the real Oracle. Held time costs more gas one second later, so a bare estimate can fail.
    const gasLimit = (estimate * 12n) / 10n;
    const { hash } = await this.chain.oracle.sendTransaction({ ...call, gasLimit });
    const submitted = { ...answer, outcome: 'submitted' as const, transactionHash: hash };
    this.known.set(oracleRequestId(command), submitted);
    return submitted;
  }
}

/**
 * Real contracts, a real database with the shipped migrations, and the real command service. A suite can
 * bring its own chain together with the real Oracle service on it.
 */
export async function createOrderV2Fixture(
  given?: {
    chain: OrderChain;
    oracle: OrderOracleClient;
  },
  managed?: (chain: OrderChain, database: Pool) => Promise<OrderSigner>,
) {
  const database = await createUserActionEnginePostgres();
  const chain = given?.chain ?? (await OrderChain.start());
  const signer = await managed?.(chain, database.runtime);
  const witnesses = ['127.0.0.1', 'localhost'].map(
    (host) => new JsonRpcProvider(`http://${host}:${chain.port}`, undefined, { cacheTimeout: -1 }),
  );
  const relayer = new OrderRelayer(
    chain.deployment,
    chain.provider,
    signer ?? createLocalOrderSigner(chain.relayerWallet),
    witnesses,
    {
      maxGasLimit: 2_000_000n,
      maxFeePerGasWei: 50_000_000_000n,
      maxNativeCostWei: 100_000_000_000_000_000n,
    },
  );
  const oracle = new LocalOracle(chain);
  const store = createOrderCommandStore(database.runtime);
  const dependencies: OrderCommandServiceDependencies = {
    gate: { assertEnabled: () => undefined },
    store,
    relayer,
    oracle: given?.oracle ?? oracle,
    broadcastLock: createPostgresRelayerKeyLock(database.runtime),
    requireSignedTerms: async () => undefined,
    containment: async () => null,
    isPaused: () => false,
  };
  const service = new OrderCommandService(dependencies);
  let operations = 0;
  const operation = () => `operation-${(operations += 1)}`;

  const refresh = (command: OrderCommandView) => service.refresh(OWNER, command.commandId);
  /** Follows one command until two witnesses call it final. */
  const settle = async (command: OrderCommandView): Promise<OrderCommandView> => {
    let current = command;
    for (let round = 0; round < 8 && current.state !== 'finalized'; round += 1) {
      await chain.finalize();
      current = await refresh(current);
    }
    expect(current).toMatchObject({ state: 'finalized', refusal: null });
    return current;
  };
  const instruct = (binding: OrderFundingBindingV2, action: object, id = operation()) =>
    service.instruct(OWNER, id, { binding, action });

  const domain = () => ({ chainId: BigInt(chain.deployment.chainId), escrow: chain.escrowAddress });
  const actions = {
    origin: async () => ({
      type: 'release_origin',
      evidence: id('custody'),
      netGrams: GRAMS,
      handedOverAt: String(await chain.now()),
    }),
    acceptance: async (binding: OrderFundingBindingV2) => {
      const trade = await chain.escrow.getTrade(binding.orderKey);
      const expiresAt = BigInt(await chain.now()) + 86_400n;
      const {
        domain: d,
        types,
        value,
      } = buildOrderAcceptanceTypedDataV2(domain(), {
        orderKey: binding.orderKey,
        fundedAgreement: binding.agreementDigest,
        deliveryEvidence: trade.deliveryEvidence,
        inspectionOpenedAt: trade.inspectionOpenedAt,
        expiresAt,
      });
      return {
        type: 'release_accepted',
        deliveryEvidence: trade.deliveryEvidence,
        expiresAt: String(expiresAt),
        signature: await chain.buyer.signTypedData(d, types, value),
      };
    },
    dispute: async (binding: OrderFundingBindingV2, name = 'complaint') => {
      const expiresAt = BigInt(await chain.now()) + 30n * 86_400n;
      const {
        domain: d,
        types,
        value,
      } = buildOrderDisputeTypedDataV2(domain(), {
        orderKey: binding.orderKey,
        fundedAgreement: binding.agreementDigest,
        evidence: id(name),
        expiresAt,
      });
      return {
        type: 'protect_dispute',
        evidence: id(name),
        expiresAt: String(expiresAt),
        signature: await chain.buyer.signTypedData(d, types, value),
      };
    },
    /** Raised before every deadline, unless a test names a later time. */
    hold: (name: string, raisedAt = 1) => ({
      type: 'hold_correction',
      correction: id(name),
      raisedAt: String(raisedAt),
    }),
    resolve: (name: string) => ({
      type: 'resolve_correction',
      correction: id(name),
      review: id('review'),
      outcome: 'unchanged',
      evidence: ZeroHash,
      notice: ZeroHash,
      netGrams: '0',
      happenedAt: '0',
    }),
  };
  /** Funds an order through the service, because the finalized funding decides who owns the order. */
  const fund = async (): Promise<OrderFundingBindingV2> => {
    const request = await chain.signedRequest();
    const funding = await settle(await service.fund(OWNER, operation(), request));
    return funding.evidence!.binding!;
  };
  /** Funds an order through the service and moves it to an open inspection. */
  const deliver = async (): Promise<OrderFundingBindingV2> => {
    const binding = await fund();
    await settle(await instruct(binding, await actions.origin()));
    const at = String(await chain.now());
    await settle(
      await instruct(binding, {
        type: 'confirm_dispatch',
        evidence: id('departed'),
        dispatchedAt: at,
      }),
    );
    await settle(
      await instruct(binding, {
        type: 'open_inspection',
        evidence: id('delivered'),
        notice: id('notice'),
        netGrams: GRAMS,
        deliveredAt: at,
        silenceAgreed: true,
      }),
    );
    return binding;
  };
  const relayedTransactions = () =>
    chain.provider.getTransactionCount(chain.relayerWallet.address, 'latest');

  return {
    actions,
    chain,
    database,
    deliver,
    dependencies,
    fund,
    instruct,
    operation,
    oracle,
    refresh,
    relayedTransactions,
    relayer,
    service,
    settle,
    store,
    async close() {
      witnesses.forEach((witness) => witness.destroy());
      if (!given) await chain.stop();
      await database.close();
    },
  };
}
export type OrderV2Fixture = Awaited<ReturnType<typeof createOrderV2Fixture>>;
