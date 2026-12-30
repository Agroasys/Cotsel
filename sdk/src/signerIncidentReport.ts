/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * The report of one service about its unresolved order transactions. It holds no signature, no signed bytes and no
 * address of a node.
 */
import {
  investigateSignerAttempt,
  type SignerAttempt,
  type SignerIncidentEvidence,
  type SignerIncidentWitness,
} from './signerIncident';

/** Longer than any normal answer of a signer. A transaction that only waits for finality can be older. */
export const SIGNER_UNRESOLVED_AFTER_SECONDS = 120;

/** What the service recorded about one attempt. */
export interface SignerIncidentRecord {
  /** The record of the service. */
  record: string;
  requestId: string;
  intentDigest: string;
  action: string;
  state: string;
  since: string;
  attempt: SignerAttempt;
}

export interface SignerIncident extends Omit<SignerIncidentRecord, 'attempt'> {
  attempt: Omit<SignerAttempt, 'callData'>;
  /** Whether every later transaction of this signer waits for this one. */
  stopsSigner: boolean;
  /** Whether the service recorded the transaction that the nodes show, for any order. `null` if they show none. */
  transactionRecordedHere: boolean | null;
  evidence: SignerIncidentEvidence;
}

/** A version 1 transaction of the same service. It can stop the signer too, and it has its own runbook. */
export interface UnresolvedVersion1Dispatch {
  record: string;
  nonce: number | null;
  state: string;
  since: string;
}

export interface SignerIncidentReport {
  incidents: SignerIncident[];
  /** Records that could not be read. Each one needs a person, because it can stop the signer. */
  unreadable: string[];
  version1: UnresolvedVersion1Dispatch[];
}

export async function reportSignerIncidents<Row>(input: {
  witnesses: readonly SignerIncidentWitness[];
  rows: readonly Row[];
  recordOf(row: Row): string;
  read(row: Row): SignerIncidentRecord;
  /** Whether the reservation stays until this service itself sees the stored transaction become final. */
  waitsForOwnTransaction(record: SignerIncidentRecord): boolean;
  isRecorded(transactionHash: string): Promise<boolean>;
  version1: UnresolvedVersion1Dispatch[];
}): Promise<SignerIncidentReport> {
  const report: SignerIncidentReport = { incidents: [], unreadable: [], version1: input.version1 };
  for (const row of input.rows) {
    let record: SignerIncidentRecord;
    try {
      record = input.read(row);
    } catch {
      report.unreadable.push(input.recordOf(row));
      continue;
    }
    const evidence = await investigateSignerAttempt(input.witnesses, record.attempt);
    const seen = evidence.observation?.execution?.transactionHash;
    const { callData: _callData, ...attempt } = record.attempt;
    report.incidents.push({
      ...record,
      attempt,
      stopsSigner: evidence.observation?.nonceUsed !== true || input.waitsForOwnTransaction(record),
      transactionRecordedHere: seen ? await input.isRecorded(seen) : null,
      evidence,
    });
  }
  return report;
}
