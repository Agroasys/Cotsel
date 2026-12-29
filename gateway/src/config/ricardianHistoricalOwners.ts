/** SPDX-License-Identifier: Apache-2.0 */

/** Listed among a service's earlier ids when it registered the terms that have no recorded owner. */
export const UNTENANTED = 'untenanted';

/** Current platform service id → the ids the same service used before. */
export type RicardianHistoricalOwners = ReadonlyMap<string, readonly string[]>;

const SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAXIMUM_EARLIER_IDS = 8;

/**
 * Names the earlier identities of a renamed service, so terms it registered under them can still be
 * found. It is never inferred. An earlier id that is still in use, or that two services claim, would
 * open one tenant's terms to another, so both are refused.
 */
export function parseRicardianHistoricalOwners(
  raw: string | undefined,
  activeServiceKeysJson: string,
): RicardianHistoricalOwners {
  if (!raw?.trim()) return new Map();
  try {
    const activeServiceIds = (JSON.parse(activeServiceKeysJson) as { id: string }[]).map(
      (key) => key.id,
    );
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const seen = new Set<string>();
    return new Map(
      Object.entries(parsed).map(([current, earlier]) => {
        if (
          !activeServiceIds.includes(current) ||
          !Array.isArray(earlier) ||
          earlier.length === 0 ||
          earlier.length > MAXIMUM_EARLIER_IDS
        ) {
          throw new Error();
        }
        for (const id of earlier) {
          if (
            typeof id !== 'string' ||
            !SERVICE_ID.test(id) ||
            activeServiceIds.includes(id) ||
            seen.has(id)
          ) {
            throw new Error();
          }
          seen.add(id);
        }
        return [current, earlier as string[]] as const;
      }),
    );
  } catch {
    throw new Error(
      'GATEWAY_RICARDIAN_HISTORICAL_OWNERS_JSON must map an active service to its own retired ids',
    );
  }
}

export function readRicardianHistoricalOwners(
  activeServiceKeysJson: string,
): RicardianHistoricalOwners {
  return parseRicardianHistoricalOwners(
    process.env.GATEWAY_RICARDIAN_HISTORICAL_OWNERS_JSON,
    activeServiceKeysJson,
  );
}
