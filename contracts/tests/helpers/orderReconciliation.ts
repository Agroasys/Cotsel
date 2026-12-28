import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ethers, network } from 'hardhat';
import { time } from '@nomicfoundation/hardhat-network-helpers';
import { buildOrderAcceptanceTypedDataV2, OrderEscrowV2__factory } from '@agroasys/sdk';
import type { IndexedOrderObservation } from '../../../reconciliation/src/core/orderEscrowV2Reconciliation';
import { deployOrderEscrow, fundOrder } from './orderEscrowV2';

type Reply = { result?: unknown; error?: unknown };
export type RpcCall = { id: number; method: string; params: unknown[] };
const GRAMS = 2_000_000_000n;
const events = OrderEscrowV2__factory.createInterface();

/** Real HTTP servers for one test each. Call this inside a `describe`. */
export function useLocalServers() {
  const servers: Server[] = [];

  const listen = async (answer: (body: string) => Promise<unknown>) => {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        void answer(Buffer.concat(chunks).toString()).then((body) => {
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(body));
        });
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  /** One RPC endpoint on the local chain. `alter` plays a provider that answers differently. */
  const rpc = (
    alter: (call: RpcCall, result: unknown) => unknown = (_call, result) => result,
    seen: RpcCall[] = [],
  ) =>
    listen(async (body) => {
      const calls = JSON.parse(body) as RpcCall | RpcCall[];
      const reply = async (call: RpcCall) => {
        seen.push(call);
        const answer: Reply = await network.provider
          .send(call.method, call.params)
          .then((result) => ({ result: alter(call, result) }))
          .catch((error: Error) => ({ error: { code: -32000, message: error.message } }));
        return { jsonrpc: '2.0', id: call.id, ...answer };
      };
      return Array.isArray(calls) ? Promise.all(calls.map(reply)) : reply(calls);
    });

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });
  return { listen, rpc };
}

export async function remedies() {
  return deployOrderEscrow(true);
}
export type Local = Awaited<ReturnType<typeof remedies>>;
export type Funded = Awaited<ReturnType<typeof fundOrder>>;

export const releaseOrigin = async ({ escrow, oracle }: Local, { orderKey, policy }: Funded) =>
  escrow
    .connect(oracle)
    .releaseOrigin(
      orderKey,
      policy.originEvidenceHash,
      ethers.id('custody'),
      GRAMS,
      await time.latest(),
    );
export const accept = async (local: Local, order: Funded) => {
  const { escrow, oracle, relayer, buyer, deployment } = local;
  const at = (await escrow.getTrade(order.orderKey)).handedOverAt;
  await escrow.connect(oracle).confirmDispatch(order.orderKey, ethers.id('departed'), at);
  const delivery = ethers.id('delivered');
  await escrow
    .connect(oracle)
    .openInspection(
      order.orderKey,
      order.policy.destinationEvidenceHash,
      delivery,
      ethers.id('notice'),
      GRAMS,
      at,
      true,
    );
  const opened = (await escrow.getTrade(order.orderKey)).inspectionOpenedAt;
  const expiresAt = opened + 3_600n;
  const { domain, types, value } = buildOrderAcceptanceTypedDataV2(deployment, {
    orderKey: order.orderKey,
    fundedAgreement: order.digest,
    deliveryEvidence: delivery,
    inspectionOpenedAt: opened,
    expiresAt,
  });
  const signature = await buyer.signTypedData(domain, types, value);
  await escrow.connect(relayer).releaseAfterAcceptance(order.orderKey, expiresAt, signature);
};
export const resolve = async (
  { escrow, admins }: Local,
  { orderKey }: Funded,
  supplier: bigint,
  buyer: bigint,
) => {
  await escrow
    .connect(admins[0])
    .proposeResolution(orderKey, supplier, buyer, ethers.id('decision'));
  await escrow.connect(admins[1]).approveResolution(await escrow.activeResolution(orderKey));
};
export const refund = async (local: Local, order: Funded) => {
  const { escrow, oracle } = local;
  await time.increaseTo(order.policy.originHandoverBy + 1n);
  await escrow.connect(oracle).recordDeadlineNotice(order.orderKey, 0, ethers.id('late'));
  await time.increase(order.policy.cureSeconds + 1n);
  await escrow.connect(oracle).refundUnperformed(order.orderKey, ethers.id('no handover'));
};

/** What the indexer stores for the whole escrow, in its own format. */
export const observeDeployment = async ({ deployment }: Local) => {
  const logs = await ethers.provider.getLogs({ address: deployment.escrow, fromBlock: 0 });
  return logs.map((log) => {
    const event = events.parseLog(log)!;
    const parameters = Object.fromEntries(
      event.fragment.inputs.map((input, index) => {
        const value: unknown = event.args[index];
        if (typeof value === 'boolean') return [input.name, value];
        return [input.name, String(value).toLowerCase()];
      }),
    );
    return {
      chainId: String(deployment.chainId),
      escrowAddress: deployment.escrow.toLowerCase(),
      orderKey: (event.args.toObject().key as string | undefined) ?? null,
      eventName: event.name,
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      txHash: log.transactionHash,
      logIndex: log.index,
      parameters,
    };
  });
};
/** The rows of one order. */
export const observe = async (local: Local, { orderKey }: Funded) =>
  (await observeDeployment(local)).filter(
    (row): row is IndexedOrderObservation => row.orderKey === orderKey,
  );
export const scopeOf = async (
  { governance, deployment }: Local,
  order: Funded,
  logRange = 10_000,
) => {
  const block = (await ethers.provider.getBlock('finalized'))!;
  const governanceSource = (await governance.getAddress()).toLowerCase();
  const { agreement } = order;
  return {
    chainId: deployment.chainId,
    escrow: deployment.escrow.toLowerCase(),
    asset: deployment.asset.toLowerCase(),
    codehash: ethers.keccak256(await ethers.provider.getCode(deployment.escrow)),
    governanceSource,
    governanceCodehash: ethers.keccak256(await ethers.provider.getCode(governanceSource)),
    logRange,
    orderKey: order.orderKey,
    fundingBlock: order.receipt.blockNumber,
    originalFunding: {
      fundingTxHash: order.receipt.hash,
      fundingBlockHash: order.receipt.blockHash,
      fundedAgreementDigest: order.digest,
      settlementPolicyHash: agreement.policyHash,
      revision: agreement.revision,
      ricardianHash: agreement.ricardianHash,
      logisticsFee: agreement.logisticsFee,
      platformFees: agreement.platformFees,
      buyerAddress: agreement.buyer.toLowerCase(),
      supplierAddress: agreement.supplier.toLowerCase(),
      totalAmount: agreement.total,
      firstTranche: agreement.firstTranche,
      finalTranche: agreement.finalTranche,
    },
    checkpoint: { number: block.number, hash: block.hash! },
  };
};
