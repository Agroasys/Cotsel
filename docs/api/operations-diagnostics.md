# Operations diagnostic reads

The audience is dashboard engineers and staging operators. These APIs require an authenticated session with the existing operator-read role.

## Source and authority

`GET /operations/summary` remains the service-probe summary. Its incident entries are derived health alerts, not durable human-managed incident records.

`GET /operations/diagnostics` adds version metadata, indexer evidence and maintained runbook references. Each independently deployed service publishes its own `/version` read. Oracle, Treasury and Ricardian retain service authentication. Oracle also applies a route-local version burst limit before authentication, using a dedicated version-read bucket. Metadata polling does not consume the financial-action rate budget. The shared global limiter remains in place. Auth uses its existing API prefix. Indexer and Reconciliation use private probe ports. The standalone gasless relayer uses `/api/relayer/version` at its existing managed-signer base URL. Its public metadata read does not expose signer identity or signing authority.

The gateway reads only configured owner destinations. It validates the service name and exposes only version, commit and build time. An owner failure does not suppress other versions. Notifications is a shared library, so its independent deployment version is marked not applicable.

Package versions come from each owner's local manifest. Release images receive `COTSEL_COMMIT_SHA` from the build workflow. An unversioned package, such as Indexer, uses that validated revision as its version identifier. Missing commit or build-time metadata remains null; request time never replaces build time. Existing images without a version endpoint remain explicitly unavailable.

The gateway reads the configured indexer coverage endpoint and its sibling `/ready` endpoint. It does not read the indexer database. The browser does not contact either private endpoint.

A ready result requires all existing startup, RPC, quarantine, checkpoint-freshness and checkpoint-canonicality checks to pass. Coverage must match the gateway's chain and escrow. Block quantities remain decimal strings.

`checkedAt` records the gateway's attempt. `observedAt` records the coverage owner's observation. Neither timestamp replaces a checkpoint, proves a finality policy independently, or makes missing evidence healthy.

Missing configuration, malformed data and owner failures return unavailable diagnostics. Failed readiness returns degraded diagnostics. Other diagnostic sections remain available.

## Durable execution history

`GET /operations/gasless-relayer/attempts` reads persisted gasless settlement execution observations. It accepts `limit` (1–200), `offset` and an optional exact `handoffId`.

The response includes `items`, `pagination.hasMore`, source and retrieval time. Ordering uses creation time and event identifier descending. Offset pagination is a live view; concurrent observations can change page boundaries.

A request can produce several execution observations. Their count is not a count of broadcasts. The existing relayer-readiness endpoint separately reports current process-local counters and controls.

Responses omit arbitrary metadata, source keys, raw failure details, private URLs and credentials. Database failures are errors, not empty history.

Runbook paths identify maintained repository documents. Clients must resolve them against their configured documentation destination. They do not grant execution or incident-approval authority.

## Release and verification

Deploy these additive owner APIs before the dependent dashboard. Existing summary and relayer-readiness contracts remain compatible. No database migration or financial action is introduced.

Tests cover authorization, bounded queries, unavailable owners, malformed coverage, mismatched chain context, failed canonicality and runtime-role database reads. Staging acceptance must use the deployed API and its actual private owner configuration.
