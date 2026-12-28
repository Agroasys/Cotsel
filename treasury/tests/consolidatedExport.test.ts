import { consolidateExports } from '../src/core/consolidatedExport';
import type { ExportJob } from '../src/database/exportSnapshotStore';

const CUTOFF = new Date('2026-12-28T00:00:00.000Z');
const job = (amount: string, changes: object = {}) =>
  ({
    id: 'job',
    cutoff: CUTOFF,
    status: 'COMPLETE',
    candidate_count: '1',
    candidate_amount_raw: amount,
    reconciliation_context: {
      omittedOrderV2: { quarantinedFeeCount: '0', quarantinedFeeAmountRaw: '0' },
    },
    ...changes,
  }) as unknown as ExportJob;
const quarantined = {
  reconciliation_context: {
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

  it.each([
    ['version 1 is missing', null, job('10'), ['VERSION_1_MISSING']],
    ['version 2 is missing', job('10'), null, ['ORDER_V2_MISSING']],
    ['version 2 failed', job('10'), job('0', { status: 'FAILED' }), ['ORDER_V2_MISSING']],
    ['a fee is set aside', job('10'), job('10', quarantined), ['ORDER_V2_FEES_QUARANTINED']],
  ])('gives no total when %s', (_, version1, version2, incompleteReasons) => {
    expect(consolidateExports(version1, version2)).toMatchObject({
      complete: false,
      incompleteReasons,
      totalAmountRaw: null,
    });
  });
});
