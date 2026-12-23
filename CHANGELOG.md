# Changelog

## 0.6.0 (unreleased)

Added:

- Optional asynchronous exact identity index (`asyncIdentityIndex`) for `openFlow`, with batched `getMany` and `commit`, `indexTimeoutMs`, cancellation `signal`, `createMemoryAsyncIdentityIndex`, and `ERR_CONCURRENT_WRITE` for compare-and-set / conditional-put multi-writer conflicts (FL-13).
- Compare-and-set batch context (`{batch, expectedBatch}`) passed to `FlowStore.append` and `FlowStore.checkpoint` and enforced by `createMemoryStore` (FL-13).
- `scripts/browser-check.mjs` and the `browsers` workflow drive the demo in Chromium, Firefox and WebKit. Repository only, not packed (FL-11).

Fixed:

- FL-11 demo accessibility: restored keyboard focus after editing, repairing, undoing, resolving a replay conflict, loading a sample, opening a file from the empty or failure panel, and resizing; replaced the visually-hidden file input tab stop with a native button; hid decorative header/footer SVG icons from assistive technology; added `type="button"` on tabs, landmark label on `#summary`, `aria-describedby` for reset boundaries and unavailable edit action, and keyboard-scrollable region labels for raw data and comparison tables (FL-11 review).
- FL-11 demo: a change of the window size keeps focus and opened data; long names without a space no longer widen the page; another proposed rule, the timestamp switch and "Start again" are announced; the list no longer offers a file that was closed.
- FL-11 demo: the row of tabs is no longer a Tab stop of its own in Firefox, which adds every box that scrolls.

Unchanged: `discover`, `inspect`, `inspectWindow`, `normalizeRanges`, `encodeReport`, `encodedLength`, `createSnapshot`, `resumeInspect`, `policyDigest`, `analyzeFlow`, `comparePolicies`, `rollbackTo`, synchronous `identityIndex`, `createFileStore`, and the CLI.

## 0.5.0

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
