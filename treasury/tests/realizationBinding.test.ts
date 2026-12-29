/** SPDX-License-Identifier: Apache-2.0 */
jest.mock('../src/database/queries', () => ({
  getLedgerEntryById: jest.fn(),
  listStandingEntryIds: jest.fn(),
}));

import { resolveRealizationBinding } from '../src/api/realizationBinding';
import { getLedgerEntryById, listStandingEntryIds } from '../src/database/queries';

const ESCROW = `0x${'e2'.repeat(20)}`;
const entry = { trade_id: 'order', block_number: 40, log_address: ESCROW.toUpperCase() };
const clear = { status: 'CLEAR', runKey: 'run', coverageToBlock: 100, escrowAddress: ESCROW };
const resolve = (gate: object | null, stored: object | null = entry) => {
  jest.mocked(listStandingEntryIds).mockResolvedValue(stored ? [2] : []);
  jest.mocked(getLedgerEntryById).mockResolvedValue(stored as never);
  const verdicts = new Map(gate ? [['order', gate]] : []);
  return resolveRealizationBinding({ assessTrades: async () => verdicts as never }, 1);
};

describe('the reconciliation evidence of a realization', () => {
  it('names the run that covers the entry of its own escrow', async () => {
    const binding = { runKey: 'run', coverageToBlock: 100, entryBlockNumber: 40 };
    expect(await resolve(clear)).toEqual(binding);
    // The entry that stands for this one now, which is another one after its block was replaced.
    expect(getLedgerEntryById).toHaveBeenCalledWith(2);
    // A version 1 run names no escrow.
    expect(await resolve({ ...clear, escrowAddress: undefined })).toEqual(binding);
  });

  it.each([
    ['a run of another escrow', { ...clear, escrowAddress: `0x${'11'.repeat(20)}` }],
    ['a run that did not clear the order', { ...clear, status: 'BLOCKED' }],
    ['a run without coverage', { ...clear, coverageToBlock: null }],
    ['no run', null],
  ])('is missing for %s', async (_name, gate) => {
    expect(await resolve(gate)).toBeNull();
  });

  it('is missing for an entry without an escrow, and for no entry', async () => {
    expect(await resolve(clear, { ...entry, log_address: null })).toBeNull();
    expect(await resolve(clear, null)).toBeNull();
  });
});
