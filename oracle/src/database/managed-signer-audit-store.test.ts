import type { Pool } from 'pg';
import { createPostgresManagedSignerAuditStore } from './managed-signer-audit-store';
import { Logger } from '../utils/logger';

afterEach(() => jest.restoreAllMocks());

test('emits the signer mismatch alarm event only after rejected evidence commits', async () => {
  const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => {});
  const query = jest.fn().mockResolvedValue({ rows: [] });
  const store = createPostgresManagedSignerAuditStore({
    connect: async () => ({ query, on: jest.fn(), removeListener: jest.fn(), release: jest.fn() }),
  } as unknown as Pool);
  const record = {
    requestId: 'oracle-rejection',
    intentHash: `0x${'1'.repeat(64)}`,
    signerAddress: '0x00000000000000000000000000000000000000A1',
    nonce: 9,
    transactionType: 2 as const,
    outcome: 'rejected' as const,
    failureReason: 'calldata' as const,
  };
  await store.append(record);
  expect(warn).toHaveBeenCalledWith('Managed signer transaction rejected before broadcast', {
    requestId: record.requestId,
    intentHash: record.intentHash,
    signerAddress: record.signerAddress,
    nonce: 9,
    transactionType: 2,
    failureReason: 'calldata',
  });
  expect(query.mock.invocationCallOrder[query.mock.invocationCallOrder.length - 1]).toBeLessThan(
    warn.mock.invocationCallOrder[0],
  );
  warn.mockClear();
  await store.append({ ...record, outcome: 'accepted', failureReason: undefined });
  expect(warn).not.toHaveBeenCalled();
  query.mockImplementation(async (sql: string) => {
    if (sql === 'COMMIT') throw new Error('audit commit unavailable');
    return { rows: [] };
  });
  await expect(store.append(record)).rejects.toThrow('audit commit unavailable');
  expect(warn).not.toHaveBeenCalled();
});

test('appends a rejected signer validation without retaining raw signer output', async () => {
  const query = jest.fn().mockResolvedValue({ rows: [] });
  const release = jest.fn();
  const connect = jest.fn(async () => ({
    query,
    on: jest.fn(),
    removeListener: jest.fn(),
    release,
  }));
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
