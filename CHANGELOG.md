# Changelog

## 0.5.0 (unreleased)

Fixed:

- An approval replayed after an edit in a later `resumeInspect` call could be reported as `observed`. It now fails with `conflicting replay`, as in a batch, or the check is `unknown` and names the event (FL-08).

Changed:

- Snapshots have version 2. Version 1 is read, with an unknown id history: see [migration](docs/MIGRATION.md).
- After more than 10,000 missing ranges, a snapshot summarizes the oldest in `coverage.compacted` instead of failing with `range limit`.
- An exact retry of any event in the identity window is a no-op. An older retry fails with `expired event`.
- `policyDigest` no longer uses `node:crypto`. The digests are the same.

Added:

- `identityIndex`, `maxIdentityEntries` and `maxRanges` (FL-08).
- `openFlow`, `createMemoryStore` and `open-flow-discovery/file-store` for durable recovery (FL-09).
- `analyzeFlow` for handoffs, skipped steps, rework, active and waiting time (FL-10).
- An interactive demo in the repository (FL-11).
- `comparePolicies`, `rollbackTo` and `open-flow-discovery/browser` (FL-12).

Unchanged: `discover`, `inspect`, `inspectWindow`, `normalizeRanges`, `encodeReport`, `encodedLength` and the CLI.

## 0.4.0

- `inspectWindow` and `normalizeRanges` for missing coverage (FL-05).
- `encodeReport`, `encodedLength`, `--max-output-bytes` and `--max-checks` (FL-06).
- `createSnapshot`, `resumeInspect` and `policyDigest` (FL-07).
- `FlowError` with stable codes. Inherited fields and sparse arrays are rejected.

## 0.3.0

- `discover`, `inspect` and the `flow-check` CLI (FL-01 to FL-04).
