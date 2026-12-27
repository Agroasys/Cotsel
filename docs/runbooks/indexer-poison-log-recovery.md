# Indexer Poison-Log Recovery

Recovery procedure for an escrow log the indexer could not project.

- **Owner:** Indexer and Data owners
- **Traceability:** WP-3, findings B-06 and FAIL-04 ([Agroasys/Cotsel#651](https://github.com/Agroasys/Cotsel/issues/651))
- **Alert:** `INDEXER_POISON_LOG` (critical, pager route) — see `notifications.md`

## What the control does

The indexer projects escrow logs into Postgres. Subsquid commits the entity
writes and the `squid_processor.status` checkpoint in a **single transaction**,
so an event that is skipped is skipped permanently: the checkpoint moves past
its block and nothing ever reprocesses it.

Three cases are treated as poison and are never skipped:

| Reason            | Cause                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `UNDECODABLE`     | `parseLog` threw or returned nothing for a log from the escrow address. Usually ABI drift or a contract redeploy at the same address.   |
| `UNKNOWN_EVENT`   | The log decoded but no projection handler exists for the event. An event was added to the ABI without a handler.                        |
| `HANDLER_FAILURE` | The projection handler or atomic projection persistence threw. A `Batch persistence failed:` prefix identifies persistence containment. |

On any of them the indexer:

1. Writes the **complete raw log** to `indexer_quarantined_log` on a separate
   database connection, so the row commits independently.
2. Raises a critical `INDEXER_POISON_LOG` alert.
3. Throws, which rolls back the batch transaction — including the checkpoint
   update — and exits non-zero.

The pipeline then refuses to start while any row is `UNRESOLVED`, so the
checkpoint stays held across restarts. Under `restart: unless-stopped` the
container will crash-loop; that is the intended fail-closed signal, not a
separate fault.

## Symptoms

- `indexer-pipeline` restarting with `quarantine.startup_blocked` or
  `indexer.bootstrap_failed` in its last log lines.
- Reconciliation reporting indexer-side coverage gaps.
- Trade timelines stale from a fixed block onward.

## Recovery

All commands run from `Cotsel/indexer` with the pipeline's database
environment (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`,
`DB_SSL_MODE`).

### 1. Triage

```bash
pnpm --filter indexer run quarantine list
```

Record `blockNumber`, `txHash`, `logIndex`, `reason`, `eventName`, and
`occurrences` in the incident. Do not clear rows before the cause is understood
— they are the only durable evidence of the unprojected event.

### 2. Correct the cause

| Reason            | Correction                                                                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNDECODABLE`     | Confirm `CONTRACT_ADDRESS` and the deployed codehash against the reviewed deployment report, regenerate `indexer/src/abi/AgroasysEscrow.json` from the deployed contract, and release a new indexer image. |
| `UNKNOWN_EVENT`   | Add the projection handler for the event and release a new indexer image.                                                                                                                                  |
| `HANDLER_FAILURE` | Correct the handler or persistence cause. For `Batch persistence failed:`, review every quarantined log in the failed batch before resolving and replaying it.                                             |

A correction is not complete until the new image is the one that will restart.

For a missing trade or proposal, verify the parent event's canonical block and projection before releasing the hold.
This requirement includes dispute, oracle update, and administrator change proposals.
Check the deployment start block and the affected replay range.
Restore the parent through a reviewed replay or data recovery procedure.
Do not create placeholder parent records or resolve quarantine to bypass missing coverage.
Replay the child event after its parent is available, then reconcile the resulting projection.

An older image can silently skip missing parents.
Keep the quarantine hold during rollback until a compatible image and replay procedure are approved.

### 3. Re-pin the contract identity (required outside local)

Update `INDEXER_EXPECTED_CONTRACT_CODEHASH` and `INDEXER_EXPECTED_ABI_FINGERPRINT`
so the next drift fails at startup rather than at the first affected log. The
values are printed by the passing preflight as `codehash` and `abiFingerprint`
in the `contract.preflight_passed` log line.

These are **not optional** when `COTSEL_ENVIRONMENT` is `staging` or
`production`: the indexer refuses to start without both, and without
`INDEXER_NOTIFICATIONS_ENABLED=true` plus a webhook. Unpinned, the preflight
degrades to "is there any code at this address", so a redeploy at the same
address would start cleanly; unrouted, a poison log holds the checkpoint
without paging anyone. In staging both come from Terraform —
`base_sepolia_escrow_codehash`, `escrow_abi_fingerprint`, and the
`notifications-webhook` secret.

### 4. Release the hold

```bash
pnpm --filter indexer run quarantine resolve \
  --block <blockNumber> --tx <txHash> --log-index <logIndex> \
  --note "ABI regenerated from deployed contract; image <digest>"
```

The note is mandatory and becomes part of the evidence record.

### 5. Replay

The pipeline subscribes to all logs at the escrow address. Compare each distinct raw observation in
`indexer_quarantine_observation` against the canonical receipt before resolving the hold.
The pipeline can reopen a hold. Run resolution with the controlled database owner session outside the runtime.
Never install owner credentials in the pipeline.
The identity ledger records raw log digests with new checkpoints.
For older rows, compare persisted event fields and verify the canonical receipt before the first replay.

The checkpoint was held at the block before the poison log, so a restart
normally replays it with no rewind. Rewind only if the checkpoint is already
past the affected range (for example, evidence recovered from an older build):

Set `START_BLOCK` and `RPC_ENDPOINT` to the deployment's approved values in the operator session.
Stop the pipeline before a rewind. The tool locks and verifies the old checkpoint against the RPC.
Select a block from the deployment block through the stored height, inclusive.
The tool refuses forward jumps, existing rewind markers, rebuild holds and unconfirmed blocks.
If `squid_processor.hot_block` contains rows, start the current pipeline.
Wait for the next confirmed checkpoint and an empty hot-block table.
Stop the pipeline before retrying.

```bash
pnpm --filter indexer run quarantine rewind --block <blockNumber>
```

A successful rewind sets the checkpoint to `blockNumber - 1` with the `0x` sentinel.
The runner's migration warning is expected.

Restart `indexer-pipeline`. Wait for a verified checkpoint before using the projection.
Compare the replayed trades, events and overview counters with a clean run over the same range.
Check cancelled and completed totals separately. A repeated lock must count only once.
If the stored terms conflict with a replayed lock, keep the checkpoint held and investigate both records.

### 6. Verify before closing

1. `quarantine list` returns no unresolved rows.
2. The pipeline logs `contract.preflight_passed` and stays up.
3. `OverviewSnapshot.lastProcessedBlock` has advanced past the affected block.
4. Reconciliation runs clean over the affected trade range
   (`pnpm --filter reconciliation run reconcile:once`).
5. The incident records the quarantined row, the correction, the released
   image digest, and the reconciliation result.

## Recover from a deep reorganization

Rehearse this procedure on staging before use. Use the approved incident administrator and an independent RPC witness.
A confirmed checkpoint mismatch stops the pipeline and raises a critical `INDEXER_POISON_LOG` alert.
The log contains `left the chain` or `hash does not match the chain`.
The current release records a permanent hold in `indexer_rebuild_hold`. Both releases reject a held database.
A rewind cannot remove orphaned events. Never clear the hold or delete evidence.

1. Stop `indexer-pipeline`.
2. Pause all settlement progression that reads the projection.
3. Compare the stored checkpoint hash with two independent RPC providers.
4. If the providers disagree, keep the pipeline stopped.
5. Escalate any disagreement before proceeding.
6. Stop GraphQL and all other indexer database clients.
7. Connect to the maintenance database as the incident administrator.
8. Verify that the administrator has no existing membership in the migration role.
9. Confirm that no sessions remain on the indexer database.
10. Replace `<yyyymmdd>` with the incident date in the SQL below.
11. Run the transaction with error stopping enabled. Roll back on any error.

```sql
BEGIN;
GRANT cotsel_indexer_migrator TO CURRENT_USER;
REVOKE CONNECT ON DATABASE cotsel_indexer FROM PUBLIC, cotsel_indexer_app, cotsel_indexer_reader;
ALTER DATABASE cotsel_indexer ALLOW_CONNECTIONS false;
ALTER DATABASE cotsel_indexer RENAME TO cotsel_indexer_incident_<yyyymmdd>;
REVOKE cotsel_indexer_migrator FROM CURRENT_USER;
COMMIT;
```

12. Verify that fresh runtime and reader connections to the retained database fail.
13. Keep the retained database offline under incident custody. Use an isolated copy for authorized investigation.
14. Create an empty `cotsel_indexer` database owned by `cotsel_indexer_migrator`.
15. Run the standard database bootstrap for the deployed release.
16. Run the deployed release's migration job.
17. Run the entitlement verifier. Stop if it finds an accessible incident database.
18. Start the current pipeline from the unchanged `START_BLOCK`.
19. Wait until `/ready` returns HTTP 200.
20. Restart GraphQL.
21. Run reconciliation over the complete trade range.
22. Record both checkpoints, the replaced blocks and the reconciliation result.
23. Resume progression only after clean reconciliation and the required approval.

If this occurs again, review `FINALITY_CONFIRMATION_BLOCKS` with the Indexer and Data owners.

## Do not

- Do not `DELETE` from `indexer_quarantined_log` to get the pipeline started.
  The migration's `down` refuses to drop the table while rows are unresolved
  for the same reason.
- Do not resolve a row before the corrected image is the one that will restart;
  the log will simply re-quarantine and reopen the hold.
- Do not edit `squid_processor.status` by hand. Use `quarantine rewind`.

## Related

- `notifications.md` — alert routing for `INDEXER_POISON_LOG`
- `monitoring-alerting-baseline.md`
- `chain-event-parity-retirement.md`

### Atomic projection persistence failures

Only PostgreSQL data (`22xxx`) and constraint (`23xxx`) failures create persistence quarantine records.
Connection loss, serialization failures, deadlocks, shutdowns, and unclassified failures preserve automatic Subsquid retries without quarantine or per-log pages.

If a projection upsert fails, the indexer quarantines every matching escrow log in that batch.
The reason remains `HANDLER_FAILURE`; the error starts with `Batch persistence failed:`.
Each log uses the existing critical alert route. Independent writes retain evidence after the batch rolls back.
A failed quarantine or alert write does not permit checkpoint advancement or cancel attempts for later logs.

A batch without matching logs has no raw event to quarantine. Its persistence error still holds the checkpoint.
This control covers projection upserts. It does not capture transaction commit failures after the handler returns.
