import { orderEscrowV2Interface } from './abi';
import { buildEvmEventId } from './eventIdentity';
import { type IndexerBlock } from './handlerContext';
import { OrderEscrowV2Event } from './model';
import { zeroPadValue, toBeHex } from 'ethers';

export function orderEscrowV2Observation(
  chainId: number,
  address: string,
  block: IndexerBlock['header'],
  log: Pick<
    IndexerBlock['logs'][number],
    'data' | 'topics' | 'logIndex' | 'transactionIndex' | 'address'
  >,
  txHash: string,
): OrderEscrowV2Event {
  if (log.address.toLowerCase() !== address)
    throw new Error('Order escrow event came from an unbound deployment');
  if (!/^0x[0-9a-f]{64}$/i.test(txHash)) throw new Error('Missing escrow transaction identity');
  const event = orderEscrowV2Interface.parseLog(log);
  if (!event) throw new Error('Order escrow V2 event did not decode');
  const parameters: Record<string, string | boolean> = {};
  for (const [index, input] of event.fragment.inputs.entries()) {
    const value: unknown = event.args[index];
    if (typeof value === 'bigint') parameters[input.name] = value.toString();
    else if (typeof value === 'string') parameters[input.name] = value.toLowerCase();
    else if (typeof value === 'boolean') parameters[input.name] = value;
    else throw new Error('Order escrow V2 event parameter is not supported');
  }
  const orderKey =
    typeof parameters.key === 'string'
      ? parameters.key
      : event.name === 'OrderProtectionChanged' &&
          parameters.scope === '2' &&
          typeof parameters.tradeId === 'string'
        ? zeroPadValue(toBeHex(BigInt(parameters.tradeId)), 32)
        : null;
  return new OrderEscrowV2Event({
    id: `${chainId}:${address}:${buildEvmEventId(txHash.toLowerCase(), log.logIndex)}`,
    chainId: String(chainId),
    escrowAddress: address,
    orderKey,
    eventName: event.name,
    blockNumber: block.height,
    blockHash: block.hash.toLowerCase(),
    txHash: txHash.toLowerCase(),
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    occurredAt: new Date(block.timestamp),
    parameters,
  });
}
