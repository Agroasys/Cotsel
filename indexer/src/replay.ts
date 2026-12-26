import { isDeepStrictEqual } from 'node:util';
import type { PoisonLogInput } from './poisonLog';
import { logDigest } from './logDigest';
import { In } from 'typeorm';
import type { Store } from '@subsquid/typeorm-store';
import {
  IndexerEventIdentity,
  TradeEvent,
  DisputeEvent,
  OracleEvent,
  AdminEvent,
  SystemEvent,
} from './model';

type Event = TradeEvent | DisputeEvent | OracleEvent | AdminEvent | SystemEvent;

// Compare the persisted columns, including the foreign key, without comparing
// mutable parent state. TypeORM returns null for omitted nullable fields.
function columns(event: Event) {
  return Object.fromEntries(
    Object.entries(event)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([key, value]) => [key, typeof value === 'object' && 'id' in value ? value.id : value]),
  );
}

/** Check every event table before issuing any upsert in the checkpoint transaction. */
export async function checkReplay(
  store: Store,
  events: Event[],
  logs: ReadonlyMap<string, Omit<PoisonLogInput, 'reason' | 'error'>>,
): Promise<{ conflict?: string; additions: IndexerEventIdentity[] }> {
  const additions: IndexerEventIdentity[] = [];
  const conflict = (id: string) => ({ conflict: id, additions: [] });
  const byId = new Map(events.map((event) => [event.id, event]));
  const ids = [...logs.keys()];
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const page = ids.slice(offset, offset + 1000);
    const where = { id: In(page) };
    const identities = await store.find(IndexerEventIdentity, { where });
    const known = new Map(identities.map((row) => [row.id, row.digest]));
    for (const id of page) {
      const input = logs.get(id)!;
      const digest = logDigest({ ...input, ...input.log, contractAddress: input.log.address });
      if (known.has(id)) {
        if (known.get(id) !== digest) return conflict(id);
      } else additions.push(Object.assign(new IndexerEventIdentity(), { id, digest }));
    }
    const existing: Event[] = [
      ...(await store.find(TradeEvent, { where, relations: { trade: true } })),
      ...(await store.find(DisputeEvent, { where, relations: { dispute: true } })),
      ...(await store.find(OracleEvent, { where, relations: { oracleUpdate: true } })),
      ...(await store.find(AdminEvent, { where, relations: { adminChangeProposal: true } })),
      ...(await store.find(SystemEvent, { where })),
    ];
    for (const prior of existing) {
      const incoming = byId.get(prior.id);
      if (
        !incoming ||
        prior.constructor !== incoming.constructor ||
        !isDeepStrictEqual(columns(prior), columns(incoming))
      )
        return conflict(prior.id);
    }
  }
  return { additions };
}
