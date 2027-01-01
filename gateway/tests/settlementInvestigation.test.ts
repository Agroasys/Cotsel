/** SPDX-License-Identifier: Apache-2.0 */
import { createInvestigationReader, recordedFinality } from '../src/core/settlementInvestigation';

const tx = '0x' + '1'.repeat(64);
const block = '0x' + '2'.repeat(64);
const proof = {
  policyVersion: 'gasless_dual_rpc_finalized_v1' as const,
  transactionHash: tx,
  chainId: '1',
  blockHash: block,
  blockNumber: '55',
  finalizedBlockNumber: '55',
  finalizedBlockHash: block,
  rpcWitnesses: [tx, block],
};
const outcome = {
  proof,
  transactionHash: tx,
  observedHash: null,
  chainId: '1',
  operation: 'lock',
  status: 'confirmed' as const,
  blockNumber: '55',
  blockHash: block,
  observedAt: new Date(),
  failureCode: null,
};
test('binds retained dual RPC evidence and invalidates orphaned receipts', () => {
  expect(recordedFinality(outcome)).toBe('finalized');
  expect(recordedFinality({ ...outcome, status: 'reverted' })).toBe('finalized');
  expect(recordedFinality({ ...outcome, failureCode: 'FINALIZED_BLOCK_ORPHANED' })).toBe(
    'orphaned',
  );
  for (const patch of [
    { chainId: '2' },
    { transactionHash: block },
    { blockHash: tx },
    { rpcWitnesses: [tx, tx] },
    { finalizedBlockNumber: '54' },
    { blockNumber: '56' },
    { finalizedBlockHash: tx },
  ]) {
    expect(recordedFinality({ ...outcome, proof: { ...proof, ...patch } })).toBe('unknown');
  }
  expect(recordedFinality({ ...outcome, status: 'replaced' })).toBe('unknown');
});
test('isolates delivery failure, bounds attempts and removes private evidence', async () => {
  const query = jest
    .fn()
    .mockResolvedValueOnce({ rows: Array(26).fill(outcome) })
    .mockRejectedValueOnce(new Error('offline'));
  const result = await createInvestigationReader({ query })('selected');
  expect(result.attempts).toHaveLength(25);
  expect(result.attemptsTruncated).toBe(true);
  expect(result.attempts?.[0]).not.toHaveProperty('proof');
  expect(result.deliveries).toBeNull();
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining("resource_type='settlement_handoff'"),
    ['selected', 26],
  );
  expect(query).toHaveBeenCalledWith(expect.stringContaining('handoff_id=$1'), ['selected', 26]);
});
