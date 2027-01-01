/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import { UNTENANTED, type RicardianHistoricalOwners } from '../config/ricardianHistoricalOwners';
import type { RicardianClient } from './ricardianClient';
import type { SettlementHandoffRecord } from './settlementStoreTypes';

/** Checks the terms behind a create-trade request before it can reach the version 1 escrow. */
export type VersionOneTermsCheck = (
  trade: { ricardianHash: string; sourceApiKeyId?: string | null },
  handoff: Pick<SettlementHandoffRecord, 'ricardianHash' | 'sourceApiKeyId' | 'metadata'> | null,
) => Promise<void>;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The Ricardian service returns the exact hashed text, not an object. */
function readTerms(canonicalJson: unknown): Record<string, unknown> | undefined {
  if (typeof canonicalJson !== 'string') return undefined;
  try {
    return asRecord(asRecord(JSON.parse(canonicalJson))?.terms);
  } catch {
    return undefined;
  }
}

const bareHash = (hash: string) => hash.toLowerCase().replace(/^0x/, '');

const orderEscrowRequired = () =>
  new GatewayError(409, 'CONFLICT', 'These terms need the order escrow', {
    reason: 'order_escrow_required',
  });

function unattributed(): GatewayError {
  return new GatewayError(409, 'CONFLICT', 'These older terms have no recorded owner', {
    reason: 'legacy_terms_unattributed',
  });
}

/**
 * Older terms may have no recorded owner, or an owner id the service no longer uses. They count as this
 * order's terms only when the caller's own handoff holds the same hash and names the order in the
 * document reference. Anything else stays blocked for a person to reconcile. No owner is written.
 */
function requireAttributed(
  document: { hash: string; documentRef: string },
  hash: string,
  owner: string,
  handoff: Parameters<VersionOneTermsCheck>[1],
): void {
  const order = handoff?.metadata?.orderId;
  const orderId = typeof order === 'number' || typeof order === 'string' ? String(order) : '';
  const [prefix, id, section, version, ...rest] = document.documentRef.split(':');
  const attributed =
    handoff?.sourceApiKeyId === owner &&
    typeof handoff.ricardianHash === 'string' &&
    bareHash(handoff.ricardianHash) === hash &&
    bareHash(document.hash) === hash &&
    /^[1-9]\d*$/.test(orderId) &&
    prefix === 'agroasys-order' &&
    id === orderId &&
    section === 'terms' &&
    /^\d+$/.test(version ?? '') &&
    rest.length === 0;
  if (!attributed) throw unattributed();
}

/** Only "not found" means absent. Any other failure leaves the question open. */
async function absentWhenNotFound<T>(read: Promise<T>): Promise<T | null> {
  return read.catch((error: unknown) => {
    if (error instanceof GatewayError && error.statusCode === 404) return null;
    throw error;
  });
}

/**
 * Orders with verified fulfillment settle only through the order escrow. The version 1 escrow cannot
 * apply their evidence rules, so it must not hold their funds. Unknown or unreadable terms are refused.
 */
export function createVersionOneTermsCheck(
  ricardian: Pick<RicardianClient, 'getDocument' | 'getUntenantedReference'>,
  historicalOwners: RicardianHistoricalOwners = new Map(),
): VersionOneTermsCheck {
  return async ({ ricardianHash, sourceApiKeyId }, handoff) => {
    if (!sourceApiKeyId) {
      throw new GatewayError(403, 'FORBIDDEN', 'The trade terms have no owning service identity');
    }
    // Registration stores the hash without a prefix. Execution requests carry it as bytes32.
    const hash = bareHash(ricardianHash);
    const refuseVerifiedFulfillment = (document: { hash: string; canonicalJson: unknown }) => {
      const terms = readTerms(document.canonicalJson);
      if (bareHash(document.hash) !== hash || !terms) {
        throw new GatewayError(409, 'CONFLICT', 'The trade terms could not be verified');
      }
      if (Object.prototype.hasOwnProperty.call(terms, 'fulfillment_verification')) {
        throw orderEscrowRequired();
      }
    };

    const owned = await absentWhenNotFound(ricardian.getDocument(hash, sourceApiKeyId));
    if (owned) return refuseVerifiedFulfillment(owned);

    const earlierIds = historicalOwners.get(sourceApiKeyId) ?? [];
    for (const earlierId of earlierIds) {
      if (earlierId === UNTENANTED) continue;
      const earlier = await absentWhenNotFound(ricardian.getDocument(hash, earlierId));
      if (earlier) {
        requireAttributed(earlier, hash, sourceApiKeyId, handoff);
        return refuseVerifiedFulfillment(earlier);
      }
    }

    const reference = await ricardian.getUntenantedReference(hash);
    // The document cannot say who registered it, so only the service the operator names may use it.
    if (!earlierIds.includes(UNTENANTED)) throw unattributed();
    requireAttributed(reference, hash, sourceApiKeyId, handoff);
    if (reference.termKeys.includes('fulfillment_verification')) throw orderEscrowRequired();
  };
}
