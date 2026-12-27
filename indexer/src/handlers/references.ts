import type { DecodedEscrowLog, IndexerBlock, IndexerContext } from '../handlerContext';
import { SystemEvent } from '../model';

/** Events that bind an off-chain reference to an action another event projects. */
export function handleReferenceEvent(
  log: DecodedEscrowLog,
  events: SystemEvent[],
  {
    id,
    block,
    txHash,
    source,
  }: {
    id: string;
    block: IndexerBlock;
    txHash: string;
    source: Pick<IndexerBlock['logs'][number], 'logIndex' | 'transactionIndex'>;
  },
  ctx: IndexerContext,
): void {
  const unpause = log.name === 'UnpauseProposalBound';
  events.push(
    new SystemEvent({
      id,
      blockNumber: block.header.height,
      timestamp: new Date(block.header.timestamp || 0),
      txHash,
      logIndex: source.logIndex,
      transactionIndex: source.transactionIndex,
      eventName: log.name,
      // Treasury reads the sweep batch reference from the receipt of this transaction.
      ...(unpause && { proposalId: log.args[0].toString(), incidentRef: log.args[1] }),
    }),
  );
  ctx.log.info(`${log.name} recorded in ${txHash}`);
}
