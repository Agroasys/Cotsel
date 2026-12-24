import { isDeepStrictEqual } from 'node:util';
import { EscrowRecoveryRegistry__factory, OrderEscrowV2__factory } from '@agroasys/sdk';
import type { JsonRpcProvider } from 'ethers';
import type { OrderIdentity } from '@agroasys/shared-db/orderContainment';
import {
  GovernedApprovalError,
  PAUSE_SCOPE_TRADE,
  type GovernedUnpauseFacts,
} from '../core/governedApproval';

const escrowAbi = OrderEscrowV2__factory.createInterface();

/** Reads one governed recovery of a version 2 order. Two witnesses must give the same facts. */
export async function readOrderRecovery(
  witnesses: readonly JsonRpcProvider[],
  order: OrderIdentity,
  txHash: string,
): Promise<GovernedUnpauseFacts> {
  if (witnesses.length !== 2) throw new GovernedApprovalError('Two chain witnesses are required');
  // The heads differ between nodes, so the lower one is what both call final.
  const heads = await Promise.all(witnesses.map((witness) => witness.getBlock('finalized')));
  if (!heads[0] || !heads[1]) throw new GovernedApprovalError('No finalized block is available');
  const finalized = Math.min(heads[0].number, heads[1].number);
  const [first, second] = await Promise.all(
    witnesses.map((witness) => readFrom(witness, order, txHash, finalized)),
  );
  if (!isDeepStrictEqual(first, second))
    throw new GovernedApprovalError('The chain witnesses disagree about this recovery');
  return first;
}

async function readFrom(
  provider: JsonRpcProvider,
  { chainId, escrowAddress, orderKey }: OrderIdentity,
  txHash: string,
  finalityBlockNumber: number,
): Promise<GovernedUnpauseFacts> {
  if ((await provider.getNetwork()).chainId !== BigInt(chainId))
    throw new GovernedApprovalError('A chain witness serves a different chain');
  const receipt = await provider.getTransactionReceipt(txHash);
  const facts: GovernedUnpauseFacts = {
    txHash,
    chainId,
    escrowAddress,
    receiptStatus: receipt?.status ?? null,
    blockNumber: receipt?.blockNumber ?? 0,
    blockHash: receipt?.blockHash ?? '',
    blockTimestamp: 0,
    finalityBlockNumber,
    unpausedLogs: [],
    approvalLogs: [],
    proposal: null,
  };
  if (!receipt || receipt.status !== 1 || receipt.blockNumber > finalityBlockNumber) return facts;

  const at = { blockTag: receipt.blockNumber };
  const escrow = OrderEscrowV2__factory.connect(escrowAddress, provider);
  const registry = EscrowRecoveryRegistry__factory.connect(
    await escrow.recoveryRegistry(at),
    provider,
  );
  const [block, quorum, [proposal], changes] = await Promise.all([
    provider.getBlock(receipt.blockNumber),
    escrow.governanceApprovals(at),
    registry.recoverySnapshot(at),
    escrow.queryFilter(
      escrow.filters.OrderProtectionChanged(PAUSE_SCOPE_TRADE, BigInt(orderKey)),
      receipt.blockNumber,
      receipt.blockNumber,
    ),
  ]);
  if (block?.hash !== receipt.blockHash)
    throw new GovernedApprovalError('The recovery is not in the canonical chain');
  // The registry shows only the last proposal of a block, so an earlier recovery in it cannot be proven.
  const last = changes[changes.length - 1];
  const provable =
    changes.length > 0 && last.transactionHash === receipt.hash && !last.args.restricted;

  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== escrowAddress) continue;
    const event = escrowAbi.parseLog(log);
    if (event?.name === 'OrderProtectionChanged' && !event.args.restricted) {
      if (event.args.scope === BigInt(PAUSE_SCOPE_TRADE))
        facts.unpausedLogs.push({
          address: log.address,
          tradeId: String(event.args.tradeId),
          logIndex: log.index,
        });
    } else if (event?.name === 'RecoveryApprovalRecorded' && !event.args.cancelled)
      facts.approvalLogs.push({
        address: log.address,
        approver: event.args.actor as string,
        approvalCount: Number(event.args.count),
        requiredApprovals: Number(quorum),
        logIndex: log.index,
      });
  }
  return {
    ...facts,
    blockTimestamp: block.timestamp,
    proposal: provable
      ? {
          scope: Number(proposal.scope),
          tradeId: String(proposal.tradeId),
          incidentRef: proposal.incidentRef,
          createdAt: Number(proposal.createdAt),
          executed: proposal.executed,
        }
      : null,
  };
}
