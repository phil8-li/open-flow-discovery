# Changelog

## 0.6.1 (unreleased)

Added:

- `streamInspect` and `flow-check-stream` check JSON Lines with resumable checkpoints. The local demo accepts dropped or chosen CSV files with column and preset selection.

- **Multi-reset rules**: `Rule.reset` now accepts `string | readonly string[]` (one-element arrays canonicalize to the string; arrays of 2+ sort by UTF-16 code unit; extra evaluation budget `max(0, resets.length - 1)`). Snapshot version stays `2`, storing `rules[].resets` between `reset` and `require` for multi-reset rules (v1 snapshots with multi-reset rules are rejected; `collectQueryIds` reads all held reset steps).
- **Error line metadata & new limits**: `FlowError` gains an optional enumerable 1-based `line` property (safe integer >= 1 only, never embedded in `message`), 12 new error codes (`ERR_MALFORMED_LOG`, `ERR_INVALID_RECORD`, `ERR_INVALID_TIMESTAMP`, `ERR_UNKNOWN_COLUMN`, `ERR_OBJECT_TYPE`, `ERR_LIFECYCLE`, `ERR_CONFLICTING_ORDER`, `ERR_UNKNOWN_PRESET`, `ERR_LOG_LIMIT`, `ERR_HISTORY_LIMIT`, `ERR_LINE_LIMIT`, `ERR_CHECKPOINT_MISMATCH`), and 7 new `LIMITS` keys (`maxLogBytes`, `maxLogEvents`, `maxHistoryEvents`, `maxRevisions`, `maxLineBytes`, `maxStreams`, `maxStreamStateBytes`).
- **Common log parsers & presets**: browser-safe, zero-dependency `parseCsv`, `parseXes`, `parseOcel`, `inspectLog`, `inspectCsv`, `inspectXes`, `inspectOcel`, `PRESETS` (`release-review`, `shipment-scan`, `payment-approval`), and `presetRule`. Imported logs default to `complete: false`, track 1-based line numbers, and report overlapping timestamps as `unknown` with `order: {reason: 'ambiguous-order', tied}` (never guessed). Added `examples/release-log.csv` and CLI flags `--format`, `--preset`, `--policy`, `--complete`, `--column`, `--delimiter`, `--object-type`, `--lifecycle`, `--order`.
- **Late-event backfill**: `createFlowHistory` and `backfillInspect` with checkpoint rewind, exact range splitting/resolution, atomic failure rollback, no-op replay stability, and immutable prefix-delta revision snapshots matching `inspectWindow` byte-for-byte (`resumeInspect` and `openFlow` stay strict).
- **Causal explanations**: `explainCheck`, `explainReport`, `explainDiscover`, `explainLog`, and CLI `--explain` (wrapping output as `{report, explanation}`) producing safe single-line sentences, ordered structured causes, matching resolutions, and `exhaustive` flags across all check, pending-rule, and discover outcomes.
- **Input warnings**: `LogReport.warnings` and `LogExplanation.warnings` name lines in a CSV, XES or OCEL log that can make its results wrong. Seven codes: `similar-step`, `similar-case`, `rounded-case`, `repeated-event-id`, `unplaced-event`, `other-object-event` and `unfinished-step`. Each has an exact `count` and at most 10 examples. The key is absent when there is nothing to report, and a warning never changes a check. Parsers pass what they saw to `inspectLog` in the optional `EventLog.notes`. The demo shows the warnings above its results. JSON and JSON Lines input has no warnings.
- **Error reasons**: `FlowError` gains an optional enumerable `reason`, a fixed name for the cause when one code covers several (`stray-quote`, `open-quote`, `delimiter-comma`, `delimiter-semicolon`, `delimiter-tab`, `delimiter-pipe`, `doctype`, `trace-name`, `duplicate-key`, `ocel-1`, `cut-off`). Codes and messages are unchanged.
- **More accepted input**: timestamps with a two-digit offset when the time has minutes (`2026-03-02 09:00:00+00`), CSV rows whose cells are all blank (skipped; later line numbers do not move), and one UTF-8 byte order mark at the start of JSON, JSON Lines and policy files. The demo also opens `.tsv` and `.txt` files, and its CSV panel has a separator choice.
- **Verdict proposal**: added `assessReport(report)` proposal (keeping `report.complete` unchanged) to `docs/ROADMAP.md` for owner review.

Changed:

- **A log with warnings exits 1, not 0**: `flow-check` on a CSV, XES or OCEL log now asks for a review when `report.warnings` is present, even if every check is `observed`. A second fixed line (`MESSAGES.warnings`) follows the review hint on stderr. The old exit 0 could be a false all-clear, but a script can depend on it. JSON input and `flow-check-stream` have no warnings, so their exit codes do not change for this reason.
- **A repeated JSON key exits 2**: `flow-check` refuses JSON input in which one object has the same key twice, also inside event metadata that it ignores. `v0.3.0` and later kept the last value without a word and could exit 0. The message is the existing `Invalid input.` line. Policy files are refused in the same way (`Invalid policy.`). `streamInspect` and `flow-check-stream` refuse a repeated key among the top-level keys of a line (`ERR_MALFORMED_LOG` with the line and `reason: 'duplicate-key'`); they do not look inside nested metadata.
- **JSON that is not UTF-8 exits 2**: `flow-check` refuses JSON input with bytes that are not valid UTF-8. `v0.3.0` and later replaced them with U+FFFD, so two different ids could become equal.
- **Longer error text**: `flow-check` adds the cause after the line number of a log error (for example `Set it with --delimiter ";".`), `flow-check-stream` adds it on a second line, and `--help` explains the flags and exit codes. With `--explain`, the coverage sentence of a complete log also names events that were left out and warnings.
- **CLI exit-1 stderr hint**: `flow-check` now writes one fixed hint line (`MESSAGES.review`) to stderr on exit 1 while keeping stdout pure, byte-identical JSON (stderr remains empty on exit 0).
- **Onboarding & packaging**: updated `README.md` first sentence and cold-start 3-column CSV example (verified verbatim in an empty directory by `scripts/consumer-check.mjs`), and excluded `docs/HANDOFF.md` from the packed tarball (`!docs/HANDOFF.md`) with absolute GitHub links in `README.md` and `docs/TESTING.md`.

Fixed:

- Recover unfinished writes from a verified prefix copy. Reject changed completed output sizes, redirected stdout aliases and case-only destination collisions. Clean up orphaned partials after short runs.
- Keep report fingerprints out of stored snapshots, checkpoints and write digests so replay and rollback remain compatible. Preserve legacy explanations when histories cannot be compared.
- Prefer a CSV identifier column over `Order`. A checkpoint that fails to save before the output is in place leaves no temporary file behind. Keep all pending CSV findings and their reset lines visible when the demo shortens the check list.

- Protect file stream inputs and partial output during recovery, and bound snapshot size before serialization.
- Reject mismatched explanation histories, accept XML processing instructions, and check XML names and whitespace.
- Show source lines for pending CSV findings, rank canonical headers case-insensitively, verify benchmark outcomes and run CLI examples from the installed consumer.

- Preserve stream inputs and existing output on invalid data, validate report witnesses, count expanded references once, and reject misplaced or malformed XML declarations. The CSV demo prefers exact headers and omits ambiguous guesses and stray text.

- Protect stream files from aliasing, reject mixed records, bound staged output and tie expansion, and enforce the CLI input and log evaluation limits.
- Keep missing coverage and ambiguous witnesses visible, reject contradictory evidence, and report pending rule changes after backfill.
- Flag empty logs for review, locate CSV and XES errors, reject invalid XML characters, and include the CSV example in the package.

- `analyzeFlow` uses all known time bounds to exclude proven parallel work. It counts returns with only an end, returns in incomplete windows and returns after any missing range as `rework.possible` when overlap cannot be ruled out. Even an untimed repeat after a visible intervening step may have an unfinished start hidden in an earlier gap. Hiding that start no longer increases `rework.total` or adds a witness (FL-10).
- `handoff-rework` compares certain returns per eligible transition when the actor changes and when the actor stays the same. Both groups exclude uncertain transitions, unknown actors and possible returns. With missing events, the comparison must also hold if the gaps contain unrelated work by unnamed actors (FL-10).
- `analyzeFlow` (`moves`, `measureHandoffs`, `measureSkipped`, `correlate`): mark transitions, handoffs, and skipped steps touching an unpaired `phase: 'end'` activity as uncertain when an earlier missing range or incomplete window could hold its start, and leave those transitions out of correlations (FL-10).
- `analyzeFlow` (`measureTime`): compute `overlap` incrementally while scanning intervals so safe-integer precision is preserved when total work exceeds `Number.MAX_SAFE_INTEGER` (FL-10).
- `openFlow` & `createMemoryStore` rollback and state-digest CAS: add SHA-256 state digests (`digest` and `expectedDigest`, hashing `[snapshot, contentDigest, report, identity]`) to `FlowStoreWriteContext` on `append` and `checkpoint`; rebuild and verify the committed state digest from `store.load` (checkpoint + journal up to `last.batch`) before answering `replayed: true` (refusing rolled-back or diverged retries and stale checkpoints across checkpoints, multi-batch rollbacks, and histories ending in the same snapshot with different reports, including `maxIdentityEntries: 0` with no index, sync index, or async index, with `ERR_CONCURRENT_WRITE`); enforce `(expectedBatch, expectedDigest)` CAS on `createMemoryStore.append`, non-regression below `checkpointBatch` on both two-argument and context `createMemoryStore.checkpoint` (matching 0.6.0 while preserving two-argument restore into an empty store), and missing-row + stored-digest verification with a sealed-content fallback for pre-0.6.1 rows without digests (FL-09/FL-13).
- `openFlow.checkpoint`: a flow that was opened without its `asyncIdentityIndex` carries index entries that were never confirmed. It now writes them only while the records they came from are still stored, and else refuses with `ERR_CONCURRENT_WRITE`. Before, a flow that was used again after a rollback could put the IDs of the lost history into the index, and an old sign-off that was delivered again counted as new (FL-13).
- `openFlow.append`: validate event `id` and `step` before calling `JSON.stringify` or matching `last.digest`, so invalid events carrying `toJSON`, boxed primitives, BigInt, or cycles always fail with `ERR_INVALID_STREAM` (while keeping 0.5.0 error precedence on sync/no-index paths) rather than returning `replayed: true` or `ERR_INVALID_INPUT` (FL-09/FL-13).
- `openFlow` recovery: verify the checkpoint header policy digest against the compiled policy, enforce exact allowed keys and a valid `last` record matching the checkpoint batch, and validate sealed journal record bodies (`content`, `limits`, `index`) before dereferencing so damaged records always fail with `ERR_CORRUPT_STORAGE` (FL-09/FL-13).
- `openFlow` recovery with `asyncIdentityIndex`: coalesce pending journal and carried commits into one deduplicated, sequence-ordered `commit` call during recovery instead of one RPC per uncheckpointed batch (FL-13).
- `createFileStore.load`: validate the length prefix before the end-of-file newline repair branch so malformed prefixes such as `"0 "` or `"05 abcde"` fail with `ERR_CORRUPT_STORAGE` without modifying the journal file (FL-09).
- FL-11 demo: generate unique step names across repeated clicks of "Use the proposed rule"; support paired `phase: 'start'|'end'` activities in time lanes without `NaN%` styles; map `ERR_RANGE_LIMIT` to the missing-ranges error message in file open (FL-11).

Documented and tested:

- Specified the full `FlowStoreWriteContext` `(batch, expectedBatch, digest, expectedDigest)` CAS contract for both `append` and `checkpoint` across README, MIGRATION, ARCHITECTURE, `index.d.ts`, and the transactional recipe store test (covering rolled-back retry H1, stale append H2, stale checkpoint H3 through the later `submit`/`execute` step, the pre-0.6.1 `NULL`-digest upgrade path, mixed 0.6.0/0.6.1 writers, rollback to 0.6.0, lasting `NULL`-tip consequences of a stale write, and how to repair a locked stream).
- Added deterministic tests covering policy digest, recorded `limits`, `curBatch < last.batch`, journal holes, pre-checkpoint journal records, `stateDigest` coverage of `[snapshot, contentDigest, report, identity]`, `checkpointStateDigest`, two-argument `createMemoryStore.checkpoint` below `lastBatch`, and reopened checkpoint `expectedDigest` (verified 23/23 durable mutants in `src/durable.js` and 5/5 rework mutants in `src/process.js` killed by `tests/durable.test.js`, `tests/async-identity.test.js`, and `tests/process.test.js` excluding slow crash/long-run tests).
- Warned in README that late-arriving `require` or `before` events must not be appended under that step name after an explicit reset (record under a step outside the rules, or follow with another explicit reset), and tested late `signoff`, `approve`, and `change` events both before and after a reset.
- Extended the `analyzeFlow` completion oracle to interval events (recorded at start, end, and arbitrary order) and mixed interval/phase/partial-timing forms, added deterministic tests for incomplete untimed rework and earlier gaps, checked each single deletion in mixed logs with unfinished starts, added two-argument `createMemoryStore` restore tests, added a 0.6 -> 0.5.0 rollback guide, and added open-per-action small-batch benchmarks.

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
