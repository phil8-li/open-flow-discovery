# Migration

## From 0.6.0 to 0.6.1

- **`analyzeFlow` certainty fixes with partial timing and unpaired end events**:
  - Proven time overlaps with partial bounds (open `startedAt` or `phase: 'start'`, end-only `endedAt` or unpaired `phase: 'end'`, or point `at` inside an earlier piece's known end) are now treated as parallel work (`rework.total` decreases where 0.6.0 invented rework).
  - Unstarted later pieces (`endedAt` alone, unpaired `phase: 'end'`, or missing ranges straddling an activity or hiding an intervening start) now count under `rework.possible` instead of `rework.total`, `rework.steps`, and `handoff-rework`.
  - Transitions, handoffs, and skipped steps touching an unpaired `phase: 'end'` activity when an earlier missing range or incomplete window could hold its start are now marked `uncertain` and left out of correlations.
  - `time.overlap` is computed incrementally so large safe-integer timestamps no longer lose precision when total work exceeds `Number.MAX_SAFE_INTEGER`.
  - **Rollback note**: `analyzeFlow` is stateless. If a downstream report compared totals against 0.5.0/0.6.0 output on logs with partial timing or unpaired end events, expect lower certain counts and higher `possible`/`uncertain` counts; reverting to 0.6.0 restores the old numbers, though those numbers over-claimed certainty where the data could not support it.
- **`FlowStore` write context and rollback rules**:
  - `FlowStoreWriteContext.expectedBatch` means the last recorded batch in `store.append` (`batch - 1`) and the flow object's previous checkpoint batch in `store.checkpoint` (not `lastBatch`). Stores must compare `expectedBatch` in `append`, and in `checkpoint` refuse only when `context.batch < storedCheckpointBatch || context.batch > storedLastBatch` (while keeping journal records with `batch > context.batch`). `createMemoryStore().checkpoint` now enforces `checkpointBatch <= batch <= lastBatch` and rejects a checkpoint whose `last.digest` disagrees with the stored journal record at `batch` (`ERR_CONCURRENT_WRITE`).
  - If an outer host transaction rolls back after `flow.append` resolved inside it, discard the `DurableFlow` instance, call `openFlow` again, and repeat the batch.
- **`openFlow` input, storage, and recovery hardening**:
  - `openFlow.append` validates event `id` and `step` before digesting or matching `last.digest`: invalid events carrying `toJSON`, boxed primitives, BigInt, or cycles now fail with `ERR_INVALID_STREAM` instead of matching `replayed: true` or failing with `ERR_INVALID_INPUT` (sync/no-index paths keep 0.5.0 error precedence).
  - `openFlow` recovery verifies the checkpoint header policy digest, exact checkpoint keys, a valid `last` record matching the checkpoint batch, and journal body structure (`ERR_CORRUPT_STORAGE` on mismatch). `createFileStore.load` rejects invalid length prefixes such as `"0 "` or `"05 abcde"` with `ERR_CORRUPT_STORAGE` without modifying the journal file.
  - `openFlow` recovery with `asyncIdentityIndex` coalesces pending journal and carried entries into one deduplicated, sequence-ordered `commit` call instead of one `commit` per uncheckpointed batch.
  - **Updated test assertion**: in `tests/async-identity.test.js`, test `FL-13: strict order is getMany once -> decide -> journal -> commit -> checkpoint; recovery skips getMany` (line 188) changed from `assert.deepEqual(trace2, ['getMany:1', 'commit:1', 'commit:1'])` (2 uncheckpointed batches) to `assert.deepEqual(trace2, ['getMany:1', 'commit:4'])` (3 uncheckpointed batches coalesced into one `commit` call).

## From 0.5 to 0.6

All synchronous APIs (`discover`, `inspect`, `inspectWindow`, `normalizeRanges`, `encodeReport`, `encodedLength`, `createSnapshot`, `resumeInspect`, `policyDigest`, `analyzeFlow`, `comparePolicies`, `rollbackTo`), synchronous `identityIndex`, snapshot version 2, `createFileStore` and the CLI are byte-identical to 0.5.0.

- **New option on `openFlow`**: `asyncIdentityIndex` (`{getMany(stream, ids, options?), commit(stream, entries, options?), complete?}`), plus optional `indexTimeoutMs` (`1` to `2147483647` ms) and `signal` (on `openFlow` and `flow.append`), and reference adapter `createMemoryAsyncIdentityIndex()`. Passing both `identityIndex` and `asyncIdentityIndex` fails with `invalid options` (`ERR_INVALID_OPTIONS`). On `asyncIdentityIndex`, batch event `id`/`step` validation (`ERR_INVALID_STREAM`) runs before `getMany` so invalid keys never reach the adapter; synchronous `identityIndex` and no-index `openFlow` keep 0.5.0 error precedence.
- **Store compare-and-set context**: `openFlow` now passes an optional third argument `{batch, expectedBatch}` to `store.append` and `store.checkpoint`. Existing two-argument stores ignore it without change. `createMemoryStore()` now enforces batch monotonicity and rejects stale concurrent writers with `concurrent write` (`ERR_CONCURRENT_WRITE`). `createFileStore` remains single-writer without locking or compare-and-set.
- **New error code**: `ERR_CONCURRENT_WRITE` (`concurrent write`) when a store CAS or conditional-put index rejects a losing concurrent writer. The losing `DurableFlow` instance stops and must be reopened with `openFlow`.
- **Journal compatibility**: existing 0.5 journal and checkpoint records replay unchanged. Batches written with `asyncIdentityIndex` record `index.mode: "async"` so recovery replays journaled batches using their recorded answers without re-querying batch ids. Before recovery writes pending journal or carried entries to `asyncIdentityIndex`, it verifies earlier confirmed anchors in one `getMany` call and fails with `ERR_IDENTITY_INDEX` if the index was emptied or replaced. When a `complete: true` attestation bridges a forgotten history with no pre-existing journal witness, recovery requires `complete: true` on reopens until a checkpoint has been written with `asyncIdentityIndex` attached. If a host reopens detached and writes a checkpoint while async batches have unconfirmed commits, the checkpoint carries those uncommitted entries together with `confirmedIndexed` (the last confirmed anchor, or `null`) and `requiresComplete` (when applicable) across subsequent detached checkpoints and replays them on the next `openFlow` with `asyncIdentityIndex`.
- **Updated test assertion (FL13-R2-01)**: in `tests/async-identity.test.js`, test `FL-13: strict order is getMany once -> decide -> journal -> commit -> checkpoint; recovery skips getMany`, line 161 changed from `assert.deepEqual(trace, ['load', 'commit:1'])` to `assert.deepEqual(trace, ['load', 'getMany:1', 'commit:1'])` because recovery now verifies the checkpoint's confirmed anchor in one `getMany` before committing pending journal entries (while still never re-querying recorded batch answers).

### Rollback to 0.5.0

A store with uncheckpointed `asyncIdentityIndex` journal records fails to open in 0.5.0 with `ERR_IDENTITY_INDEX`. A checkpoint carrying `uncommitted` entries (from a detached reopen after a failed async commit) is accepted by 0.5.0 and loses its `uncommitted` list at 0.5.0's next checkpoint, which later causes 0.6 with a healthy async index to fail with `ERR_IDENTITY_INDEX`. Neither case produces a false `observed` result.

To roll back cleanly from 0.6.x to 0.5.0:

1. While still on 0.6.x, open the flow with the healthy `asyncIdentityIndex` attached and call `await flow.checkpoint()` so the journal is empty and no `uncommitted` metadata remains in the checkpoint.
2. Verify `store.load(stream)` has `journal.length === 0`.
3. Open the store on 0.5.0 (or restore a backup taken before upgrading to 0.6.x).

## From 0.4 to 0.5

`discover`, `inspect`, `inspectWindow`, `normalizeRanges`, `encodeReport`, `encodedLength`, `policyDigest` and the CLI are unchanged. Snapshots change:

- **`createSnapshot` and `resumeInspect` return version 2** (`SNAPSHOT_VERSION` is 2). Code that stores the snapshot as JSON and passes it back needs no change. Code that validates against `snapshot-v1.schema.json` must use `snapshot-v2.schema.json`; both are exported. 0.4 rejects a version 2 snapshot with `snapshot version`, so keep the last v1 snapshot until a rollback is no longer needed.
- **Stored v1 snapshots are read, with doubt.** Every later check is `unknown` with an `identity` reason, because 0.4 did not record which ids it had forgotten. To get certain results again, either replay the stream from your log into `createSnapshot(policy)` (preferred), or pass an `identityIndex` with `complete: true`. Fill it in sequence order and keep the first event of each id (insert or ignore). Checks are then certain from the next change and approval on.
- **A reused id now fails across calls** with `conflicting replay`, as in a batch. 0.4 accepted it when it had forgotten the first event.
- **More retries are recognized.** An exact retry of any event in the identity window is a no-op. 0.4 failed with `stale event` when a later event of the same step had replaced it. An event at a held sequence number with another id is `ambiguous sequence`, not `stale event`.
- **New error for old retries**: `expired event` (`ERR_EXPIRED_EVENT`) when the snapshot has forgotten that part of the stream. 0.4 reported `stale event`.
- **`unknown` has a second cause.** Read `check.identity` as well as `check.hidden`. With increasing ids, up to 1,024 events, or an identity index, it never appears.
- **`coverage.compacted` may appear** in a resumed report after more than 10,000 ranges, where 0.4 failed with `range limit`. `coverage.missing` alone is then not the whole list.
- **A snapshot is larger** by the identity window: about 20 to 55 bytes per entry, at most 1,024 entries by default. Set `maxIdentityEntries: 0` when ids increase.
- **New**: `openFlow`, `createMemoryStore`, `analyzeFlow`, `comparePolicies`, `rollbackTo`, and the entries `open-flow-discovery/browser` and `open-flow-discovery/file-store`. `policyDigest` gives the same digests as before, now without `node:crypto`.
- `resumeInspect` returns a third field, `identity`, next to `report` and `snapshot`.

## From 0.3 to 0.4

- **No change** for valid input to `inspect`, `discover` and the CLI without `missing`: same outputs, same messages, same exit codes. The differential test compares 40,000 random calls with the 0.3.0 code.
- **Invalid input that used to escape as a TypeError** (null event, missing policy, null rule) now fails with a `FlowError` and a fixed message. Inherited fields are ignored, so an object whose fields live only on its prototype is now invalid. Sparse `require` and `expected` arrays, which 0.3 accepted and reported as `undefined` steps, are rejected, also when a polluted prototype defines the missing index; so are holes in events and rules. A `-0` sequence number is accepted as `0`.
- **Errors** are `FlowError` instances: `instanceof Error` still holds, `name` is `FlowError`, and `code` is new.
- **CLI input** with keys other than `events`, `policy` and `missing` exits 2, so a misspelled `missing` cannot pass silently. A report larger than 16 MiB now exits 2 with empty stdout; raise `--max-output-bytes` (up to 256 MiB) to keep it.
- **New APIs validate their options strictly**: `maxChecks` is an integer from 1 to 100,000 (as `--max-checks`), and a declared range list holds at most 10,000 ranges before merging.
- **New**: `inspectWindow`, `normalizeRanges`, `encodeReport`, `encodedLength`, `createSnapshot`, `resumeInspect`, `policyDigest`, `FlowError`, `LIMITS`, `SNAPSHOT_VERSION`, the optional policy `version`, the CLI `missing` key and flags, and the `./schema/snapshot-v1.schema.json` export. Snapshot v1 is the first snapshot format.
