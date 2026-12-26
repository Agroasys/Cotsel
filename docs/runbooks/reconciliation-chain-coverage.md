# Reconciliation Chain Coverage

How reconciliation proves it has compared the complete chain trade range, and what
to do when it reports a gap or a backlog.

- **Owner:** Reconciliation and Data owners
- **Traceability:** WP-3, findings B-07, FAIL-05 and FAIL-07 ([Agroasys/Cotsel#652](https://github.com/Agroasys/Cotsel/issues/652))
- **Alerts:** `RECONCILIATION_COVERAGE_GAP`, `RECONCILIATION_COVERAGE_BACKLOG` (both critical, pager route)

## What the control does

The chain is the independent enumeration authority. Trade ids are allocated
sequentially from zero through `tradeCounter - 1`, so the contract alone defines the
complete id space a sweep must cover — reconciliation never asks the indexer
what exists.

Each run:

1. Reads the block the **indexer** has processed (`OverviewSnapshot.lastProcessedBlock`)
   and anchors **every chain read in the run to that block**, reading `tradeCounter`
   and each trade there. The chain can be read at any historical height, but the
   indexer only ever reports its _current_ projection, so the one block both sides
   can describe is the block the indexer has reached. A chain boundary tag
   (`finalized` by default, `safe` if configured) is still resolved for reference;
   if the indexer has processed **past** it (e.g. `FINALITY_CONFIRMATION_BLOCKS=1`,
   indexing close to head), the run still anchors to the indexer block and logs the
   re-org exposure rather than reading the chain at a height the indexer has not.
   Reading the chain anywhere else makes the indexer's lead read as field drift or a
   surplus that does not exist. If that checkpoint cannot be read at all, the run
   is recorded `SKIPPED` **before any chain read** — it is never replaced with the
   finality block, because a substituted anchor is an ordinary block number that
   the end-of-run snapshot check below cannot tell apart from a real one.
2. Plans a window from the persisted cursor up to the counter, bounded by
   `RECONCILIATION_MAX_TRADES_PER_RUN`. That value is a **work budget, not a
   coverage cap** — whatever the run does not reach is published as
   `uncovered_tail` and resumed next run.
3. Reads each chain trade in the window pinned to the boundary block, and asks
   the indexer for exactly those ids.
4. Compares both directions:
   - chain has it, indexer does not → `INDEXER_TRADE_MISSING` (critical)
   - the chain read failed (inconclusive) → `ONCHAIN_READ_ERROR` (holds the cursor)
   - both hold it → the existing field-level drift classification
   - indexer holds more trades than the chain allocated → `INDEXER_SURPLUS_RECORDS` (critical)
5. Runs an **independent indexer-side enumeration**: it walks the indexer's own id
   set (keyset pagination over physical `id`) and reports any id the chain never allocated
   (`>= tradeCounter`, negative, or non-numeric) as `ONCHAIN_TRADE_MISSING`. This
   proves the indexer-only direction directly — `fetchTradesByIds` can only echo ids
   from its own `tradeId_in` filter, and a raw count can hide a surplus id when a
   separately-missing id cancels it out. Repeated trade IDs produce a critical
   `INDEXER_DUPLICATE_TRADE` finding, even if the total count matches the chain.
6. Publishes complete-range accounting on the run row **and** moves the cursor in a
   single transaction. The cursor advances only if the window had no coverage gap
   and no inconclusive read; when a run reaches the counter it **resets to 0** to
   begin a fresh sweep epoch, so existing trades are reconciled again rather than
   the cursor parking at the counter forever.

### Why the id set is driven from chain

`Trade.tradeId` is a GraphQL `String` in the indexer schema, so range and
ordering operators on it are lexicographic (`"10"` sorts before `"9"`) and
cannot express a numeric keyset. Asking the indexer for an explicit id set
sidesteps that, and any id absent from the response is a projection gap.

A complete comparison can precede finality. For financial evidence, the Gateway verifies both block hashes against the canonical chain.
The reconciliation anchor must cover the receipt and be at or below the current finalized block.
A newer drift or unresolved containment blocks the affected trade.

## Reading a completed run

```sql
SELECT run_key,
       coverage_from_trade_id, coverage_to_trade_id,
       coverage_from_block, coverage_to_block,
       chain_trade_counter, next_cursor,
       uncovered_tail, coverage_complete,
       indexer_enumeration_truncated, indexer_enumeration_walked,
       critical_count
FROM reconcile_runs
ORDER BY started_at DESC
LIMIT 5;
```

- `coverage_complete = true` and `uncovered_tail = 0` — the run compared the
  entire chain range up to its boundary block.
- `indexer_enumeration_truncated = true` — the indexer-side walk stopped at
  `RECONCILIATION_INDEXER_ENUMERATION_LIMIT` before exhausting the projection,
  so some identities still need verification. The financial cursor stays held.
  Run the next page from the saved physical identity.
- `coverage_complete = false` — inspect the cursor, findings, source stability and remaining work. This is normal
  throughput while `uncovered_tail` shrinks run over run; it is **not** a clean
  sweep and must not be treated as one for close purposes. A held cursor also
  reports incomplete coverage, even when the window reached the chain counter.
- `next_cursor` is where the following run resumes.

## Runs skipped as inconclusive

A run compares chain state read at a pinned block against the indexer's
_current_ GraphQL projection — there is no "as of block" query. It therefore
anchors to the block the indexer has processed, and re-reads that height after
its last indexer query. If the indexer moved in between, the comparisons were
taken across two different projections and any difference between them is an
artefact. A height that cannot be read at all stops the run earlier still, at the
anchoring gate, before a boundary is resolved or a single trade is read.

Such a run is recorded `SKIPPED` with the reason in `error_message`, publishes
**no** drift, and holds the cursor. Occasional skips on a busy indexer are
expected. Persistent skips mean the indexer never sits still long enough — widen
`RECONCILIATION_DAEMON_INTERVAL_MS`, narrow `RECONCILIATION_MAX_TRADES_PER_RUN`
so a run finishes inside one indexer batch, or run `reconcile:once` while
ingestion is paused.

```sql
SELECT run_key, started_at, error_message
FROM reconcile_runs
WHERE status = 'SKIPPED'
ORDER BY started_at DESC
LIMIT 10;
```

## `RECONCILIATION_COVERAGE_GAP`

A chain trade the indexer never projected (FAIL-05), or an indexer surplus.

The cursor is **held** at its previous value while any gap is unresolved, so
successive runs keep re-detecting it rather than advancing past it and reporting
clean. Reconciliation does not progress until the projection is repaired.

The hold also covers an **inconclusive** window: an `ONCHAIN_READ_ERROR` (a
transient RPC failure while checking an id) and an `ONCHAIN_TRADE_MISSING`
(indexer holds an id the chain never allocated) both freeze the cursor. A
transient read must never retire the ids a window could not actually verify.

### Recovery

1. Identify the affected ids:

   ```sql
   SELECT trade_id, mismatch_code, details
   FROM reconcile_drifts
   WHERE mismatch_code IN ('INDEXER_TRADE_MISSING', 'INDEXER_SURPLUS_RECORDS')
   ORDER BY updated_at DESC;
   ```

2. Treat the affected trades as frozen for downstream progression until the
   projection is repaired and a fresh run accepts the range. Record the incident
   reference alongside the drift rows.
3. Repair the indexer. A missing projection is almost always an indexer-side
   fault — check for a held checkpoint or quarantined log first
   (`indexer-poison-log-recovery.md`), then backfill or replay the **complete**
   affected block range rather than the single trade.
4. Re-run reconciliation over the same window:

   ```bash
   pnpm --filter reconciliation run reconcile:once
   ```

5. Confirm the gap is gone, the cursor advanced past the range, and
   `critical_count = 0` for the new run before closing the incident.

## `RECONCILIATION_COVERAGE_BACKLOG`

The uncovered tail has not shrunk within `RECONCILIATION_COVERAGE_MAX_AGE_MS`.
The sweep can no longer keep up with the rate trades are being created.

The age clock starts when a non-empty tail is first observed and resets when the
tail returns to zero, so ordinary bursts do not page anyone.

### Recovery

1. Confirm the tail is genuinely growing rather than a one-off burst:

   ```sql
   SELECT started_at, uncovered_tail::text, coverage_complete
   FROM reconcile_runs
   ORDER BY started_at DESC
   LIMIT 20;
   ```

2. Pause pilot expansion while the backlog persists — new trades widen the gap.
3. Increase capacity: raise `RECONCILIATION_MAX_TRADES_PER_RUN` (bigger budget
   per run), raise `RECONCILIATION_CHAIN_READ_CONCURRENCY` (more parallel chain
   reads, bounded by the RPC provider's limits), or shorten
   `RECONCILIATION_DAEMON_INTERVAL_MS`.
4. Let the backlog drain until a run reports `coverage_complete = true`, then
   restore the previous settings.

## Configuration

| Variable                                       | Default     | Meaning                                                                                                                                                                  |
| ---------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RECONCILIATION_MAX_TRADES_PER_RUN`            | `1000`      | Per-run work budget. Not a coverage cap.                                                                                                                                 |
| `RECONCILIATION_BATCH_SIZE`                    | `100`       | Ids per chain/indexer request batch.                                                                                                                                     |
| `RECONCILIATION_COVERAGE_BOUNDARY`             | `finalized` | Chain finality tag resolved for reference. The run anchors reads to the indexer's processed block; if the indexer is ahead of this tag the run logs the re-org exposure. |
| `RECONCILIATION_COVERAGE_MAX_AGE_MS`           | `3600000`   | Age SLA over the uncovered tail.                                                                                                                                         |
| `RECONCILIATION_CHAIN_READ_CONCURRENCY`        | `8`         | Parallel chain reads per batch.                                                                                                                                          |
| `RECONCILIATION_INDEXER_ENUMERATION_LIMIT`     | `100000`    | Per-run identity budget. An unfinished walk resumes on the next run and holds financial coverage.                                                                        |
| `RECONCILIATION_INDEXER_ENUMERATION_PAGE_SIZE` | `1000`      | Page size for the physical identity keyset (max 5000).                                                                                                                   |

## Do not

- Do not raise `RECONCILIATION_MAX_TRADES_PER_RUN` to hide a backlog alert. The
  alert is about the tail outliving its SLA, and a bigger budget without more
  capacity just moves the bound.
- Do not edit `reconcile_cursors` by hand to skip a gap. The hold is the control:
  advancing past an unreconciled range retires the evidence that a chain trade
  was never projected.
- Do not treat `coverage_complete = false` as a clean run.
- Do not raise `RECONCILIATION_INDEXER_ENUMERATION_LIMIT` past what the indexer
  can actually serve in one run to silence a truncation hold; a truncated walk
  that keeps recurring means the projection has outgrown the bound.

## Related

- `notifications.md` — alert routing
- `indexer-poison-log-recovery.md` — the usual upstream cause of a coverage gap
- `monitoring-alerting-baseline.md`

## Independent identity continuation

Migration `007_enumeration_cycles.sql` stores the independent indexer walk separately from the financial coverage cursor.
Each cycle records the source URL digest, chain block and hash, counter, expected count, and fixed upper physical identity.
Pages use physical `id` keysets. Logical `tradeId` values remain separate, so duplicate identities survive across pages.
`RECONCILIATION_INDEXER_ENUMERATION_LIMIT` bounds each invocation. It does not truncate the cycle permanently.

Page membership, cycle generation, run evidence, alerts, and financial cursor publication share one lease-fenced transaction.
A crash before commit leaves the page uncommitted. Retry reads the same persisted continuation.
A competing worker must match the current generation. A failed comparison rolls back all its page writes.

Incomplete enumeration holds financial coverage while independent discovery continues toward its fixed upper identity.
The terminal run includes all prior trade scope and findings from the cycle. It does not clear earlier drift findings.
This conservative aggregation requires a new clean cycle after a repaired discrepancy.
Existing cursors have no cumulative evidence. Their first discovery cycle remains unproven before a fresh validation cycle starts at zero.

A complete cycle requires matching source anchors, exact count accounting, full chain coverage, and no unresolved coverage-holding findings.
The service verifies the chain block hash again before publishing a page. Missing or changed sources cannot produce complete coverage.

The GraphQL source exposes its current projection. It does not provide historical snapshot queries.
A checkpoint change between invocations makes the cycle incoherent. Discovery continues, but financial coverage remains incomplete.
After discovery finishes, the next cycle captures a fresh boundary and starts validation again.
Continuous source movement can prevent clean completion. Use a reviewed source snapshot or a controlled stable checkpoint for acceptance testing.
Do not ignore anchor changes to obtain a green result.

## Cycle retention and rollback

Cycle members are append-only. Finished cycles and their identities are retained.
Do not remove an active cycle or accepted cycle evidence during cleanup.
Use the approved archive and destruction process for any separate storage maintenance.

Pause reconciliation before an application rollback. Keep migrations `006` and `007` installed.
An older writer cannot maintain cycle progress. Keep financial progression blocked until a fresh compatible full cycle is verified.
Do not use a completed tail window from an older image as proof of a full cycle.

Run the source checks before engineer review:

```bash
pnpm --filter reconciliation typecheck
pnpm --filter reconciliation lint
RECONCILIATION_LOCAL_POSTGRES_TESTS=true pnpm --filter reconciliation test
pnpm --filter ./reconciliation run test:indexer-replay
```

The local PostgreSQL option requires a disposable-database administrator at `127.0.0.1:5432`.
The default suite uses isolated Docker PostgreSQL databases when Docker is available.
Controlled chain and indexer readers establish source behavior. Deployed providers, load, recovery, alert receipt, and independent acceptance remain candidate gates.
