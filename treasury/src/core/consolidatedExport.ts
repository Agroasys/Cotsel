/** SPDX-License-Identifier: Apache-2.0 */
import type { ExportJob, OmittedOrderV2, SetAsideAmounts } from '../database/exportSnapshotStore';

const setAsideOf = (job: ExportJob | null) =>
  job?.reconciliation_context?.setAside as SetAsideAmounts | undefined;

/** An export from before these amounts were recorded cannot prove its total. */
const entryReasons = (name: string, job: ExportJob | null) => {
  if (job?.status !== 'COMPLETE') return [`${name}_MISSING`];
  const amounts = setAsideOf(job);
  if (!amounts) return [`${name}_NOT_CLASSIFIED`];
  return amounts.blockedCount === '0' ? [] : [`${name}_ENTRIES_BLOCKED`];
};

const bookedAmount = (job: ExportJob) =>
  BigInt(job.candidate_amount_raw ?? 0) -
  BigInt(setAsideOf(job)?.orphanedAmountRaw ?? 0) -
  BigInt(setAsideOf(job)?.reversedAmountRaw ?? 0);

/**
 * The exports of both versions as one statement. It gives a total only when nothing is missing from it, so an
 * incomplete statement can be read for investigation but never taken for the whole. Money that left the chain, or
 * that an approved resolution took out of the books, is shown beside the total and is not part of it.
 */
export function consolidateExports(version1: ExportJob | null, version2: ExportJob | null) {
  const describe = (job: ExportJob | null) =>
    job && {
      id: job.id,
      status: job.status,
      failureCode: job.failure_code,
      candidateCount: job.status === 'COMPLETE' ? job.candidate_count : null,
      candidateAmountRaw: job.status === 'COMPLETE' ? job.candidate_amount_raw : null,
      setAside: setAsideOf(job) ?? null,
    };
  const omitted = version2?.reconciliation_context?.omittedOrderV2 as OmittedOrderV2 | undefined;
  const incompleteReasons = [
    ...entryReasons('VERSION_1', version1),
    // Version 1 has no record of whether a fee that left the chain came back in another block. Version 2 has one.
    ...(version1 && Number(setAsideOf(version1)?.orphanedCount ?? 0) > 0
      ? ['VERSION_1_ENTRIES_LEFT_CHAIN']
      : []),
    ...entryReasons('ORDER_V2', version2),
    ...(omitted && omitted.quarantinedFeeCount !== '0' ? ['ORDER_V2_FEES_QUARANTINED'] : []),
  ];
  return {
    cutoff: (version1 ?? version2)?.cutoff,
    complete: incompleteReasons.length === 0,
    incompleteReasons,
    totalAmountRaw:
      version1 && version2 && incompleteReasons.length === 0
        ? String(bookedAmount(version1) + bookedAmount(version2))
        : null,
    quarantinedFeeAmountRaw: omitted?.quarantinedFeeAmountRaw ?? null,
    scopes: { V1: describe(version1), V2: describe(version2) },
  };
}
