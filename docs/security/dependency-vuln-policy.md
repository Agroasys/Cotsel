# Dependency Vulnerability Policy (Baseline)

## Purpose

Define short-term dependency vulnerability posture and remediation workflow without forcing unstable upgrades.

## Current Baseline

- Release-blocking target: no vulnerability findings at any severity in the
  production dependency tree.
- Development-toolchain findings are tracked and remediated in targeted,
  low-risk changes or accepted only through an owned, expiring allowlist entry.
- `pnpm list --depth Infinity` must remain healthy (no dependency graph breakage).

## Remediation Rules

1. Prefer patch/minor upgrades with small lockfile churn.
2. Use overrides only when necessary, with explicit rationale in PR description.
3. Do not use forced audit remediation in routine changes.
4. Avoid major toolchain/framework migrations as part of vulnerability triage.
5. When a fix requires major upgrades, open a tracked issue and schedule it to a milestone.

## Visibility Command

Run:

```bash
pnpm run security:deps
```

This command is **non-enforcing** and reports:

- `pnpm audit --prod --json` summary
- `pnpm audit --json` summary
- `pnpm list --depth Infinity` exit status

## Release-Blocking Gate

Run:

```bash
pnpm run security:deps:gate
```

This command is enforcing. It fails when production dependency audit output
contains any advisory without a valid production exception (see below), when an
unapproved development advisory exists, or when
`pnpm list --depth Infinity` reports an invalid dependency graph. The release gate runs this command in
`.github/workflows/release-gate.yml` under `ci/dependency-security`.

Do not bypass this gate by masking advisories, forcing incompatible overrides,
or pinning around a vulnerable package without a documented compatibility and
reachability assessment. If a production advisory cannot be fixed immediately,
the exception must be time-bound, owned, linked to the affected package path,
and approved as release risk.

## Production exceptions

A production exception is a last resort. Use it only when **no upstream
release fixes the advisory** and the repository ships a tested local fix.
Otherwise, upgrade. An advisory that is withdrawn or fixed upstream needs no
exception, and an existing one must be removed.

An exception has two parts, which must agree:

1. An entry in `scripts/production-dependency-dispositions.mjs`. The dependency
   gate accepts the advisory only when every check passes:
   - exact advisory id, package, severity, vulnerable range and patched range;
   - SHA-256 of the advisory overview text, so any change to the advisory
     re-opens it;
   - exact installed versions, and only the listed production dependency paths;
   - a patch file, a disposition document and an accountable owner;
   - an expiry date no more than 90 days ahead.
2. If the advisory also fails the release-image scan, an entry in
   `config/trivy/release-image-ignore.yaml` with the same identifier, exact
   package URLs for the same versions, the same expiry, and a statement citing
   the disposition document. `scripts/tests/release-image-trivy-exceptions.test.mjs`
   rejects any mismatch, a root `.trivyignore`, `ignore-unfixed`, and skipped
   paths or files.

The disposition document records the advisory, exposure, the local fix and its
tests, and the decision. Every exception needs code-owner review and an
independent Security review, and is recorded as accepted release risk. When an
exception expires, the gate fails again. Remove it after upgrading, or record a
fresh review with a new expiry.

## Override Lifecycle

- Every override should include:
  - why it exists
  - first PR introducing it
  - removal condition (upstream fix version or migration milestone)
- Review overrides during dependency maintenance and remove when no longer required.

## October 2026 Advisory Disposition

[PR #865](https://github.com/Agroasys/Cotsel/pull/865) addresses the advisories that
blocked the `main` release gate on 6 October 2026. The production audit must
remain clear at every release candidate head.

- The `@graphql-tools/utils@<=12.0.0` override selects patched version 12.0.1.
  Retire it when Subsquid's GraphQL packages select a patched version directly.
  The compatibility check merges and queries two executable schemas through
  Subsquid's installed GraphQL server package.
- The `proxy-addr@<2.0.8` override selects patched version 2.0.8. Retire it when
  Express selects that version directly.
- The `stream-json@1.9.1` package patch preserves the legacy API used by Jayson
  and creates an own data property for `__proto__`. Retire it after the Web3Auth
  chain moves to a compatible patched version. The compatibility check verifies
  normal JSON-RPC parsing, the depth limit, and both assembler paths.

The temporary development exceptions expired on 31 October 2026. The
[November remediation record](expired-development-advisories.md) replaces them
with tested package repairs and an exact-source applicability assessment.
The gate does not extend those exceptions. New or changed findings fail closed.
A green repository gate does not replace candidate scans or independent review.

The `glob@13.0.6` patch routes public CommonJS and ESM entries to the patched
published modules. The original bundled entries embed an unpatched walker.
Retire this route when all consumers select a compatible fixed release.
The compatibility check resolves the active installed graph and tests aborts
through both public entries. It ignores unused virtual-store copies.
Malformed audit reports, failed audit commands, unrecognized findings, and any
production finding block the gate.

## December compatibility repairs

The dependency gate recognizes the following exact-source repairs. New findings still fail closed.

- `ws` resolves to patched 7.5.16 or 8.23.4 within its existing major version.
- `cross-spawn` resolves to 7.1.1 for GHSA-w3gc-668g-rf8f.
- The affected `minimatch` 11.x toolchain resolves to 11.0.25 for GHSA-3924-r96c-gp9w and GHSA-p9q2-3w37-w9wr.
- `minimatch` 9.0.9, 10.2.5 and 10.2.6 retain their public APIs. Their patches backport literal escaping from published 11.0.8 for GHSA-c859-jr93-m5j4.
- Pattern preprocessing rejects amplification beyond its configured bound. It does not silently truncate matching alternatives.
- `js-yaml` resolves to 3.15.3 or 4.3.3 on the affected major lines for GHSA-2xrw-5p2q-h55j.
- The development tools use patched `glob` 10.5.0 and 13.0.6. Both module formats
  [escape matched directory names](https://github.com/isaacs/node-glob/commit/dd6000d3dcf3abdaf8eee039974d06520398b709)
  and [check ignored directories along literal paths](https://github.com/isaacs/node-glob/commit/cfe7176472407aee0ea8f46c72a7f9617bbd62a8).
  The compatibility tests cover GHSA-ph72-6qx5-m2gq and GHSA-w4g8-mp59-hhc3.
- `glob` 13.0.6 bounds ignore expansion at 10,000 alternatives for GHSA-qxr8-q827-836c.
- GHSA-c6wh-w8c3-cv3g includes six installed `glob` versions in its scanner range.
  Their hash-verified ignore implementations predate the root-prefix construction
  introduced in 14.0.0. Production auditing retains its independent block. [Upstream change](https://github.com/isaacs/node-glob/commit/d8b40c210067cbdc29cfb6615e5a750f2106ba86)

Both CommonJS and ESM regressions cover literal filenames, nested brace syntax, long Unicode patterns and bounded expansion. The compatibility check also verifies ordinary process execution through ESLint's resolved `cross-spawn`.

These are source repairs, not severity exceptions. The gate validates patch hashes and installed dependency paths before accepting the corresponding development findings. Production findings remain blocking. Maintainers must retire each backport when its consumers support the fixed upstream major version.

## Hardhat Major Deferral Policy (Issue #192)

### Deferral Rationale

- Scope is limited to the Hardhat major-upgrade chain where the current plugin ecosystem is incompatible with Hardhat 3.
- Deferral avoids unstable migrations that can break CI/runtime behavior and obscure vulnerability triage outcomes.
- Current evidence basis:
  - PR #191 merged low-risk updates separately.
  - PR #193 merged major-version deferral in Dependabot for the blocked chain.
  - PR #190 was closed after reproducing migration failures under the current dependency constraints.

### What Is Deferred

- Dependabot `semver-major` updates for the Hardhat chain only:
  - `hardhat`
  - `@nomicfoundation/hardhat-*` packages used in this repo
  - `@typechain/hardhat`
  - `hardhat-gas-reporter`
  - `solidity-coverage`

### Revisit Triggers

- Time-based trigger: reassess monthly during dependency maintenance cadence.
- Technical trigger: revisit immediately when plugin compatibility for Hardhat 3 is confirmed in upstream releases/changelogs.
- Event trigger: revisit when CI or Dependabot reports indicate the deferral chain no longer blocks migration.

### Cadence and Ownership

- Owner: roadmap-maintainers.
- Cadence: monthly dependency governance review and on-demand review when technical triggers fire.
- Review record: each review must update the linked issue/PR notes with keep/deprecate decision and evidence.

### Evidence Required to Lift Deferral

- Compatibility evidence for all required plugins/tooling against Hardhat 3.
- A dedicated migration PR with:
  - full workspace checks passing (`lint`, `typecheck`, `test`, `build` where present),
  - lockfile impact summary and rollback plan,
  - no use of `npm audit fix --force`.
- CI parity evidence showing no regression in contract/tooling workflows after migration.
