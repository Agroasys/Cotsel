import { isDeepStrictEqual } from 'node:util';
import { OrderEscrowV2__factory } from '@agroasys/sdk';
import { Contract, toBeHex, zeroPadValue, type JsonRpcProvider, type Log } from 'ethers';
import { inGroups } from '../utils/inGroups';
import {
  blockRanges,
  LOG_REQUESTS_AT_ONCE,
  requireFinalizedCheckpoint,
  requireReviewedCode,
  type ReviewScope,
} from './orderEscrowV2Evidence';
import type { IndexedOrderObservation } from './orderEscrowV2Reconciliation';

const escrowAbi = OrderEscrowV2__factory.createInterface();
export const orderEscrowEvents = escrowAbi.fragments.flatMap((fragment) =>
  fragment.type === 'event' ? [(fragment as unknown as { name: string }).name] : [],
);

/** One deployment from its first block. No order is named here: finding them is the purpose. */
export type DeploymentScope = Omit<ReviewScope, 'orderKey' | 'fundingBlock' | 'originalFunding'> & {
  deploymentBlock: number;
};
export type DeploymentEvent = Omit<IndexedOrderObservation, 'orderKey'> & {
  /** `null` for an event that does not carry the order key, such as a sweep or the approval of a resolution. */
  orderKey: string | null;
};
export type CoverageGap = {
  kind: 'missing_in_indexer' | 'unknown_on_chain' | 'differs';
  orderKey: string | null;
  eventName: string;
  txHash: string;
  logIndex: number;
};

/**
 * Every event of the deployment up to the final checkpoint, from one witness. A provider that leaves out an
 * event with money looks the same as a quiet escrow, so the events must explain the balances that the contract
 * keeps itself. That cannot show hidden events whose amounts cancel out: only the other witness and the indexer
 * can. Every failure is a plain error: incomplete evidence says nothing about any order.
 */
export async function collectDeploymentEvidence(provider: JsonRpcProvider, scope: DeploymentScope) {
  const { checkpoint, deploymentBlock } = scope;
  const { chainId } = await provider.getNetwork();
  if (chainId !== scope.chainId || deploymentBlock > checkpoint.number)
    throw new Error('Order coverage scope does not match the chain');
  await requireFinalizedCheckpoint(provider, checkpoint);
  const escrow = await requireReviewedCode(provider, scope);
  // A start after the deployment would hide the oldest orders.
  const [before, at] = await Promise.all([
    deploymentBlock === 0 ? '0x' : provider.getCode(scope.escrow, deploymentBlock - 1),
    provider.getCode(scope.escrow, deploymentBlock),
  ]);
  if (before !== '0x' || at === '0x')
    throw new Error('The escrow was not deployed in the given block');

  const ranges = blockRanges(deploymentBlock, checkpoint.number, scope.logRange);
  const events = (
    await inGroups(ranges, LOG_REQUESTS_AT_ONCE, async ({ fromBlock, toBlock }) => {
      const logs = await provider.getLogs({ address: scope.escrow, fromBlock, toBlock });
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
      if (logs.some(({ blockNumber }) => blockNumber < fromBlock || blockNumber > toBlock))
        throw new Error('The chain witness answered with events of another range');
      return logs.map((log) => describeEvent(scope, log));
    })
  ).flat();

  const blockTag = checkpoint.number;
  const token = new Contract(
    scope.asset,
    ['function balanceOf(address) view returns (uint256)'],
    provider,
  );
  const [asset, totalProtected, treasuryAccrued, balance, block] = await Promise.all([
    escrow.asset({ blockTag }),
    escrow.totalProtected({ blockTag }),
    escrow.treasuryAccrued({ blockTag }),
    token.getFunction('balanceOf')(scope.escrow, { blockTag }) as Promise<bigint>,
    provider.getBlock(blockTag),
  ]);
  if (!block) throw new Error('The chain witness does not have the checkpoint');
  if (asset.toLowerCase() !== scope.asset) throw new Error('The escrow holds a different asset');
  const explained = explainBalances(events);
  if (explained.protected !== totalProtected || explained.accrued !== treasuryAccrued)
    throw new Error('The chain witness has an incomplete event history of this deployment');
  // The node may have moved to another chain while it answered.
  const finalizedBlock = await requireFinalizedCheckpoint(provider, checkpoint);
  const funded = events.filter(({ eventName }) => eventName === 'OrderFunded');
  return {
    finalizedBlock,
    checkpointAt: new Date(block.timestamp * 1000).toISOString(),
    events,
    orders: funded.map(({ orderKey }) => String(orderKey)).sort(),
    totalProtected: String(totalProtected),
    treasuryAccrued: String(treasuryAccrued),
    /** Tokens that no order and no fee explains. A negative number means that money is missing. */
    unexplainedBalance: String(balance - totalProtected - treasuryAccrued),
  };
}

/** What the events say that the escrow still holds. */
function explainBalances(events: DeploymentEvent[]) {
  const held = { protected: 0n, accrued: 0n };
  for (const { eventName, parameters } of events) {
    const amount = (name: string) => BigInt(String(parameters[name]));
    if (eventName === 'OrderFunded') held.protected += amount('amount');
    if (eventName === 'OriginReleased') {
      held.protected -= amount('principal') + amount('fees');
      held.accrued += amount('fees');
    }
    if (eventName === 'FinalRelease') held.protected -= amount('amount');
    if (eventName === 'UnperformedOrderRefunded') {
      held.protected -= amount('amount') + amount('feesKept');
      held.accrued += amount('feesKept');
    }
    if (eventName === 'DisputeSettled') {
      held.protected -= amount('supplierAmount') + amount('buyerAmount') + amount('feesKept');
      held.accrued += amount('feesKept');
    }
    if (eventName === 'TreasurySwept') held.accrued -= amount('amount');
  }
  return held;
}

/** In the format of the indexer. */
function describeEvent({ chainId, escrow }: DeploymentScope, log: Log): DeploymentEvent {
  const event = escrowAbi.parseLog(log);
  if (!event || log.address.toLowerCase() !== escrow || log.removed)
    throw new Error('The chain witness returned an event that this escrow cannot emit');
  const parameters = Object.fromEntries(
    event.fragment.inputs.map((input, index) => {
      const value: unknown = event.args[index];
      return [input.name, typeof value === 'boolean' ? value : String(value).toLowerCase()];
    }),
  );
  const isOrderPause = event.name === 'OrderProtectionChanged' && parameters.scope === '2';
  return {
    chainId: String(chainId),
    escrowAddress: escrow,
    orderKey:
      typeof parameters.key === 'string'
        ? parameters.key
        : isOrderPause
          ? zeroPadValue(toBeHex(BigInt(String(parameters.tradeId))), 32)
          : null,
    eventName: event.name,
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    txHash: log.transactionHash,
    logIndex: log.index,
    parameters,
  };
}

/** Compares both lists in both directions, so neither one decides what is looked at. */
export function findCoverageGaps(
  onChain: DeploymentEvent[],
  indexed: DeploymentEvent[],
): CoverageGap[] {
  const identity = ({ txHash, logIndex }: DeploymentEvent) => `${txHash}:${logIndex}`;
  const gap = (kind: CoverageGap['kind'], event: DeploymentEvent): CoverageGap => ({
    kind,
    orderKey: event.orderKey,
    eventName: event.eventName,
    txHash: event.txHash,
    logIndex: event.logIndex,
  });
  const rows = new Map(indexed.map((row) => [identity(row), row]));
  if (rows.size !== indexed.length) throw new Error('The indexer returned one event twice');
  const gaps = onChain.flatMap((event) => {
    const row = rows.get(identity(event));
    rows.delete(identity(event));
    if (!row) return [gap('missing_in_indexer', event)];
    return isDeepStrictEqual({ ...row }, event) ? [] : [gap('differs', event)];
  });
  return [...gaps, ...[...rows.values()].map((row) => gap('unknown_on_chain', row))];
}
