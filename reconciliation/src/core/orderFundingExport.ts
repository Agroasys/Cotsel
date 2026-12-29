/** SPDX-License-Identifier: Apache-2.0 */
import { createHash, verify, type KeyObject } from 'node:crypto';
import type { OrderFundingExportEvidence } from '@agroasys/shared-db/orderRunEvidence';
import { requireOriginalFunding } from '../order-v2-review-cli';
import { WORD } from '../order-v2-inputs';

const FUNDING_EXPORT_SCHEMA = 'agroasys.order-v2-funding-export.v1';
/** An export is published every five minutes, so an older one means that two in a row are missing. */
const MAX_AGE_MS = 600_000;
/** The cutoff comes from the database of the application, the other times from its worker and from this service. */
const CLOCK_SKEW_MS = 60_000;

/** Why an export was refused. The code goes to the log and to the failed run, and names no company or amount. */
export class FundingExportError extends Error {
  constructor(
    readonly code:
      | 'EXPORT_UNREADABLE'
      | 'EXPORT_NOT_AUTHENTIC'
      | 'EXPORT_OTHER_DEPLOYMENT'
      | 'EXPORT_ALTERED'
      | 'EXPORT_INCOMPLETE'
      | 'EXPORT_DUPLICATE_ORDER'
      | 'EXPORT_STALE'
      | 'EXPORT_REPLAYED'
      | 'EXPORT_CONTRADICTORY'
      | 'EXPORT_ORDER_REMOVED'
      | 'EXPORT_ORDER_CHANGED',
    message: string,
  ) {
    super(message);
    this.name = 'FundingExportError';
  }
}

export interface FundingExport {
  evidence: Omit<OrderFundingExportEvidence, 'version'>;
  /** The original funding of each order, by order key. */
  bindings: Record<string, unknown>;
  /** One digest for each order over the values that are reviewed, by order key. */
  digests: Map<string, string>;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FundingExportError('EXPORT_UNREADABLE', 'The funding export is not valid JSON');
  }
}
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new FundingExportError('EXPORT_UNREADABLE', 'The funding export has an unknown format');
  return value as Record<string, unknown>;
}

/**
 * Accepts only what the application signed for this deployment, complete and recent. The signature is checked over
 * the received text before that text is read. Which exports came before is checked when it is stored.
 */
export function verifyFundingExport(
  body: string,
  publicKeys: ReadonlyMap<string, KeyObject>,
  deployment: { chainId: number; escrowAddress: string },
  now: Date,
): FundingExport {
  const { manifest: signedText, records: recordsText, signature } = asRecord(parse(body));
  if (
    typeof signedText !== 'string' ||
    typeof recordsText !== 'string' ||
    typeof signature !== 'string'
  )
    throw new FundingExportError('EXPORT_UNREADABLE', 'The funding export has an unknown format');
  const signer = [...publicKeys].find(([, key]) =>
    verify('sha256', Buffer.from(signedText, 'utf8'), key, Buffer.from(signature, 'base64')),
  );
  if (!signer)
    throw new FundingExportError(
      'EXPORT_NOT_AUTHENTIC',
      'No accepted key signed the funding export',
    );

  const manifest = asRecord(parse(signedText));
  const { exportId, service, keyId, createdAt, cutoff, recordCount, recordsDigest } = manifest;
  const [created, covered] = [createdAt, cutoff].map((at) => Date.parse(String(at)));
  if (
    manifest.schemaVersion !== FUNDING_EXPORT_SCHEMA ||
    typeof exportId !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(exportId) ||
    service !== 'agroasys-backend' ||
    keyId !== signer[0] ||
    !Number.isSafeInteger(recordCount) ||
    !Number.isFinite(created) ||
    !Number.isFinite(covered)
  )
    throw new FundingExportError('EXPORT_UNREADABLE', 'The funding export has an unknown format');
  if (
    manifest.chainId !== String(deployment.chainId) ||
    manifest.escrowAddress !== deployment.escrowAddress ||
    manifest.protocolVersion !== 'order_v2'
  )
    throw new FundingExportError(
      'EXPORT_OTHER_DEPLOYMENT',
      'The funding export is for another escrow',
    );
  if (recordsDigest !== sha256(recordsText))
    throw new FundingExportError(
      'EXPORT_ALTERED',
      'The records of the funding export do not match their digest',
    );
  const age = now.getTime() - covered;
  if (age > MAX_AGE_MS || age < -CLOCK_SKEW_MS || created < covered - CLOCK_SKEW_MS)
    throw new FundingExportError('EXPORT_STALE', 'The funding export is not recent');

  const records = parse(recordsText);
  if (!Array.isArray(records) || records.length !== recordCount)
    throw new FundingExportError(
      'EXPORT_INCOMPLETE',
      'The funding export does not hold the number of orders that it states',
    );
  const bindings: Record<string, unknown> = {};
  const digests = new Map<string, string>();
  for (const one of records) {
    const { orderKey, ...binding } = asRecord(one);
    if (typeof orderKey !== 'string' || !WORD.test(orderKey))
      throw new FundingExportError('EXPORT_UNREADABLE', 'The funding export has an unknown format');
    if (digests.has(orderKey))
      throw new FundingExportError(
        'EXPORT_DUPLICATE_ORDER',
        `The funding export holds order ${orderKey} more than once`,
      );
    bindings[orderKey] = binding;
    digests.set(orderKey, digestOf(binding));
  }
  return {
    evidence: {
      exportId,
      service,
      keyId: signer[0],
      createdAt: new Date(created).toISOString(),
      cutoff: new Date(covered).toISOString(),
      recordCount: records.length,
      recordsDigest: sha256(recordsText),
    },
    bindings,
    digests,
  };
}

/** Over the values as the review reads them, so that other spelling of the same funding is no change. */
function digestOf(binding: unknown): string {
  try {
    const funding = Object.entries(requireOriginalFunding(binding)).sort(([a], [b]) =>
      a < b ? -1 : 1,
    );
    return sha256(JSON.stringify(funding.map(([name, value]) => [name, String(value)])));
  } catch {
    throw new FundingExportError('EXPORT_UNREADABLE', 'The funding export has an invalid order');
  }
}
