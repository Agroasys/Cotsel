import type { Pool } from 'pg';
import { createPostgresManagedSignerAuditStore } from './managed-signer-audit-store';

test('appends a rejected signer validation without retaining raw signer output', async () => {
  const query = jest.fn().mockResolvedValue({ rows: [] });
  const release = jest.fn();
  const connect = jest.fn(async () => ({ query, release }));
  const store = createPostgresManagedSignerAuditStore({ connect } as unknown as Pool);

  await store.append({
    requestId: 'oracle-signer-request-1',
    intentHash: `0x${'1'.repeat(64)}`,
    signedTransactionHash: `0x${'2'.repeat(64)}`,
    signerAddress: '0x00000000000000000000000000000000000000A1',
    nonce: 9,
    transactionType: 2,
    outcome: 'rejected',
    failureReason: 'calldata',
  });

  expect(query.mock.calls.map(([sql]) => sql)).toEqual([
    'BEGIN',
    'SET LOCAL synchronous_commit=on',
    "SET LOCAL lock_timeout='3s'",
    "SET LOCAL statement_timeout='5s'",
    expect.stringContaining('INSERT INTO managed_signer_validation_audit'),
    'COMMIT',
  ]);
  expect(release).toHaveBeenCalledWith(false);
  const [sql, values] = query.mock.calls[4];
  expect(sql).toContain('INSERT INTO managed_signer_validation_audit');
  expect(sql).not.toContain('signed_transaction,');
  expect(values).toEqual([
    'oracle-signer-request-1',
    `0x${'1'.repeat(64)}`,
    `0x${'2'.repeat(64)}`,
    '0x00000000000000000000000000000000000000A1',
    9,
    2,
    'rejected',
    'calldata',
  ]);
});
