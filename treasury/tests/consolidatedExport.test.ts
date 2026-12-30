import { consolidateExports } from '../src/core/consolidatedExport';
import type { ExportJob } from '../src/database/exportSnapshotStore';

const CUTOFF = new Date('2026-12-28T00:00:00.000Z');
const setAside = (orphaned: string, blocked: string, reversed = '0') => ({
  orphanedCount: orphaned === '0' ? '0' : '1',
  orphanedAmountRaw: orphaned,
  blockedCount: blocked === '0' ? '0' : '1',
  blockedAmountRaw: blocked,
  reversedCount: reversed === '0' ? '0' : '1',
  reversedAmountRaw: reversed,
});
const job = (amount: string, changes: object = {}) =>
  ({
    id: 'job',
    cutoff: CUTOFF,
    status: 'COMPLETE',
    candidate_count: '1',
    candidate_amount_raw: amount,
    reconciliation_context: {
      setAside: setAside('0', '0'),
      omittedOrderV2: { quarantinedFeeCount: '0', quarantinedFeeAmountRaw: '0' },
    },
    ...changes,
  }) as unknown as ExportJob;
const judged = (orphaned: string, blocked: string) => ({
  reconciliation_context: { setAside: setAside(orphaned, blocked) },
});
const quarantined = {
  reconciliation_context: {
    setAside: setAside('0', '0'),
    omittedOrderV2: { quarantinedFeeCount: '1', quarantinedFeeAmountRaw: '5' },
  },
};

describe('the consolidated export', () => {
  it('adds up both versions exactly', () => {
    expect(consolidateExports(job('9007199254740993'), job('10'))).toMatchObject({
      cutoff: CUTOFF,
      complete: true,
      incompleteReasons: [],
      totalAmountRaw: '9007199254741003',
    });
  });

  it('leaves money that left the chain out of the total, and shows it', () => {
    expect(consolidateExports(job('50'), job('40', judged('23', '0')))).toMatchObject({
      complete: true,
      totalAmountRaw: '67',
      scopes: { V2: { candidateAmountRaw: '40', setAside: { orphanedAmountRaw: '23' } } },
    });
  });

  it('gives no total while version 1 has a fee that left the chain, because nobody can say if it came back', () => {
    expect(consolidateExports(job('70', judged('50', '0')), job('40'))).toMatchObject({
      complete: false,
      incompleteReasons: ['VERSION_1_ENTRIES_LEFT_CHAIN'],
      totalAmountRaw: null,
      scopes: { V1: { setAside: { orphanedAmountRaw: '50' } } },
    });
  });

  it('counts a fee that was reversed and booked again once', () => {
    const v2 = job('80', { reconciliation_context: { setAside: setAside('0', '0', '40') } });
    expect(consolidateExports(job('50'), v2)).toMatchObject({
      complete: true,
      incompleteReasons: [],
      totalAmountRaw: '90',
      scopes: { V2: { setAside: { reversedAmountRaw: '40' } } },
    });
  });

  it.each([
    ['version 1 is missing', null, job('10'), ['VERSION_1_MISSING']],
    ['version 2 is missing', job('10'), null, ['ORDER_V2_MISSING']],
    ['version 2 failed', job('10'), job('0', { status: 'FAILED' }), ['ORDER_V2_MISSING']],
    ['an order is refused', job('9'), job('40', judged('0', '23')), ['ORDER_V2_ENTRIES_BLOCKED']],
    [
      'an export never judged its entries',
      job('9', { reconciliation_context: {} }),
      job('4'),
      ['VERSION_1_NOT_CLASSIFIED'],
    ],
    ['a fee is set aside', job('10'), job('10', quarantined), ['ORDER_V2_FEES_QUARANTINED']],
  ])('gives no total when %s', (_, version1, version2, incompleteReasons) => {
    expect(consolidateExports(version1, version2)).toMatchObject({
      complete: false,
      incompleteReasons,
      totalAmountRaw: null,
    });
  });
});
