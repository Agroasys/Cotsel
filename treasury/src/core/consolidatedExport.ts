/** SPDX-License-Identifier: Apache-2.0 */
import type { ExportJob, OmittedOrderV2 } from '../database/exportSnapshotStore';

/**
 * The exports of both versions as one statement. It gives a total only when nothing is missing from it, so an
 * incomplete statement can be read for investigation but never taken for the whole.
 */
export function consolidateExports(version1: ExportJob | null, version2: ExportJob | null) {
  const describe = (job: ExportJob | null) =>
    job && {
      id: job.id,
      status: job.status,
      failureCode: job.failure_code,
      candidateCount: job.status === 'COMPLETE' ? job.candidate_count : null,
      candidateAmountRaw: job.status === 'COMPLETE' ? job.candidate_amount_raw : null,
    };
  const setAside = version2?.reconciliation_context?.omittedOrderV2 as OmittedOrderV2 | undefined;
  const incompleteReasons = [
    ...(version1?.status === 'COMPLETE' ? [] : ['VERSION_1_MISSING']),
    ...(version2?.status === 'COMPLETE' ? [] : ['ORDER_V2_MISSING']),
    ...(setAside && setAside.quarantinedFeeCount !== '0' ? ['ORDER_V2_FEES_QUARANTINED'] : []),
  ];
  const complete = incompleteReasons.length === 0;
  return {
    cutoff: (version1 ?? version2)?.cutoff,
    complete,
    incompleteReasons,
    totalAmountRaw: complete
      ? String(
          BigInt(version1?.candidate_amount_raw ?? 0) + BigInt(version2?.candidate_amount_raw ?? 0),
        )
      : null,
    quarantinedFeeAmountRaw: setAside?.quarantinedFeeAmountRaw ?? null,
    scopes: { V1: describe(version1), V2: describe(version2) },
  };
}
