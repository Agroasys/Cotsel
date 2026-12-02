# Scoped dashboard access history

This contract is for dashboard engineers and operators investigating recorded access. The gateway owns retrieval authorization and persisted access evidence. Filters select existing records; they do not grant access or prove that client-supplied context is authoritative business state.

## Read contracts

`GET /access-logs`, `GET /access-logs/{entryId}` and `GET /access-logs/export` require an authenticated `operator:read` session. These paths are relative to `/api/dashboard-gateway/v1`.

List and export support these exact-match filters:

| Filter                                | Meaning                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `eventType`, `outcome`, `actorUserId` | Owner record fields                                                              |
| `contextType` and `contextId`         | A pair of metadata fields; both parameters are required together                 |
| `referenceType` and `reference`       | A pair within one `auditReferences` entry; both parameters are required together |

Filters combine with AND. A reference for `trade-1` does not match `trade-10`. Filtering occurs in PostgreSQL before pagination, rather than after a browser downloads the global history. Database values are parameterized.

Each record retains its actor, action, outcome, request identifier, correlation identifier and audit references. Existing session/IP fingerprints and masked display values remain unchanged. No raw bearer or source IP is added by these reads.

## Pagination and completeness

List requests accept `limit` from 1 to 200, defaulting to 50. Records are ordered by `created_at DESC, entry_id DESC`. `nextCursor=null` identifies the end of the selected history.

New cursors are bound to the original filter values. Changing filters requires a new first page. Page size can change during continuation. Legacy cursors without scope information remain valid only for unfiltered queries. Cursor scope binding detects accidental query reuse; it is not an authorization signature.

Newly appended records ahead of an existing cursor require refreshing the first page. Continuation is not a frozen database snapshot. The `freshness` object preserves the source record timestamp separately from query time. Empty history does not have a source watermark.

## Authorized exports

`GET /access-logs/export` uses the same filters and response envelope as list retrieval, with these additional fields:

- `truncated`: whether more selected records remain.
- `nextCursor`: the continuation position, or null.
- `exportAuditReference`: `{type: 'access_log', reference: '<entryId>'}` for the durable owner access record.

Export `limit` accepts 1 to 1000, defaulting to 1000. The owner reads at most 200 rows per batch. A truncated response is a partial export. Continue with its cursor and unchanged filters to retrieve the remaining older records. The dashboard must preserve that incompleteness in the downloaded artifact and display it to the operator.

The gateway persists `access_log.exported` before returning the response. The record contains the authenticated actor and request correlation, selected filters, returned record count and truncation status. An audit storage failure fails the export. This proves server preparation of the export, not successful browser receipt or download completion.

The response uses `Cache-Control: no-store`. Export remains available to authorized read-only operators when financial mutation controls are disabled. It does not grant financial write authority.

Invalid filters or cursors return 400, missing authentication returns 401, and missing operator authority returns 403. Storage failures remain errors rather than empty successful exports. A missing individual entry returns 404.
