import { createHash } from 'node:crypto';
import type { QuarantinedLogEntry } from './quarantine';

type LogIdentity = Pick<
  QuarantinedLogEntry,
  | 'blockNumber'
  | 'blockHash'
  | 'txHash'
  | 'logIndex'
  | 'transactionIndex'
  | 'contractAddress'
  | 'topics'
  | 'data'
>;

export function logDigest(entry: LogIdentity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.blockNumber,
        entry.blockHash.toLowerCase(),
        entry.txHash.toLowerCase(),
        entry.logIndex,
        entry.transactionIndex,
        entry.contractAddress.toLowerCase(),
        entry.topics.map((topic) => topic.toLowerCase()),
        entry.data.toLowerCase(),
      ]),
    )
    .digest('hex');
}
