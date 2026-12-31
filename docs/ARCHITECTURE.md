# Architecture

## Contract

[Declarations](../index.d.ts) describe input and output fields. The entry point is [index.js](../index.js); everything it reaches is plain JavaScript without a Node.js module. Start with [the runnable consumer](../example.mjs).

discover(events, options) compares a linear path. inspect(events, policy) sorts one stream, deduplicates exact replays, and indexes rules by trigger. A forward scan tracks the most recent prerequisite and reset. Checks describe history. untriggered lists each rule with no checkpoint since its own latest reset. Unknown coverage cannot yield a passing CLI status.

Expected O(n log n + rules + evaluated requirements + r log r) time for n events and r missing ranges, with map lookups, plus output. The evaluation budget is 100,000 requirements per call (every reset step of a rule after the first counts as one additional evaluation). At most 10,000 missing ranges are accepted per declared list (counted before merging), per merged call result and per snapshot. The CLI input ceiling is 1 MiB and its output budget defaults to 16 MiB. Hosts must validate identifiers. JSON input assumes unique keys.

## Modules

| File | Role |
| --- | --- |
| `index.js` | Public exports only. |
| `src/input.js` | Predicates, own-property reads, `normalize` (validate, deduplicate, sort, optionally together with the events a snapshot retains), `compilePolicy`, `deepFreeze`. |
| `src/engine.js` | The forward scan (`evaluate`, `evaluateEvent`, `effectiveReset`) shared by every entry point, and pending-rule computation. |
| `src/inspect.js` | `discover` and `inspect` (0.3 contracts). |
| `src/ranges.js` | Range validation, merging and binary-search queries. |
| `src/window.js` | `inspectWindow`, `normalizeRanges`, option parsing. |
| `src/encode.js` | Exact encoded-size measurement and `encodeReport`. |
| `src/explain.js` | `explainCheck`, `explainReport`, `explainDiscover`, `explainLog`: additive human- and machine-readable causal explanations. |
| `src/backfill.js` | `createFlowHistory`, `backfillInspect`: checkpoint-rewind late-event backfill with immutable revisions. |
| `src/presets.js` | Built-in `PRESETS` (`release-review`, `shipment-scan`, `payment-approval`) and `presetRule`. |
| `src/time.js` | Strict ISO 8601 (up to 9 fractional digits, BigInt nanosecond precision intervals) and integer timestamp grouping. |
| `src/json-lines.js` | Strict RFC 8259 JSON parser with 1-based lines, duplicate-key rejection and depth limit 64. `parseStrictJson` and `repeatsOwnKey` find repeated keys for the CLIs and the demo. |
| `src/csv.js`, `src/xes.js`, `src/ocel.js` | Zero-dependency, browser-safe CSV (RFC 4180), XES (IEEE 1849 XML) and OCEL 2.0 (JSON) parsers. |
| `src/log.js` | `inspectLog`, `inspectCsv`, `inspectXes`, `inspectOcel`: multi-case log inspection with sound tied-timestamp semantics. |
| `src/warnings.js` | Compares the notes of a parser and the names in a log with the rules: `LogReport.warnings` and its sentences. It never changes a check. |
| `src/snapshot.js` | Snapshot format, validation, `createSnapshot`, `resumeInspect`, `policyDigest`. |
| `src/identity.js` | The bounded memory of accepted ids in a snapshot, and the host identity index. |
| `src/compact.js` | The bounded summary of old missing ranges in a snapshot. |
| `src/durable.js` | `openFlow`: journal, checkpoint and recovery over a host store; `createMemoryStore`. |
| `src/process.js` | `analyzeFlow`: handoffs, skipped steps, rework, active and waiting time. |
| `src/policies.js` | `comparePolicies`, `rollbackTo`. |
| `src/sha256.js` | SHA-256 in plain JavaScript, for policy digests and storage checksums. |
| `browser.js` | The same exports as `index.js`, under a name that promises a browser-safe module graph. |
| `file-store.js`, `src/file-store.js` | The file store for `openFlow`. Node.js only, never imported by the core. |
| `src/cli-core.js` | The CLI as a pure function: flags and input bytes in, exit code and output text out. |
| `src/errors.js`, `src/limits.js` | `FlowError` with fixed messages, and the resource limits. |
| `cli.js` | Reads stdin up to the ceiling (1 MiB for JSON, `LIMITS.maxLogBytes` for logs) and optional `--policy` file (1 MiB), calls `runCli`, writes once. |

## FL-05 coverage intervals

**Model.** `missing` declares closed integer ranges `[start, end]` of sequence numbers whose events are lost. Each lost sequence number holds at most one unknown event with any step, or nothing. Every sequence number outside the ranges is covered: either its event is in the input or no event exists. `policy.complete: false` still marks every check unknown, as in inspect.

**Checks.** A check is determinate when every completion of the lost sequence numbers gives the same check value: reset witness, evidence witnesses, missing list and status. For a trigger at sequence t, lost events matter only in the open interval (low, t):

| Rule | low |
| --- | --- |
| Has a reset | the latest observed reset before t, or -1 |
| No reset, a requirement is missing | -1 (a lost event could supply it) |
| No reset, all requirements present | the earliest evidence sequence (a lost event could be a later witness) |

One lost sequence number in that interval can always change the value (a hidden reset, a later witness or a filled requirement), and none outside it can. So the rule is exact, not only safe. `hidden` is the latest missing range that meets the interval, clipped to it; status is `unknown` exactly when `hidden` is not null (or when `complete` is false). The oracle test compares this with a brute-force enumeration of every completion, run through the frozen 0.3.0 inspect.

**Ambiguous case, decided before coding.** All evidence follows a gap but no explicit reset does (fixture `positive/06`). The status alone would be certain, because a hidden reset could only precede the evidence. But the cycle start, and with it the `reset` witness, is uncertain. The check is `unknown`. This follows the requirement literally: a gap that could hide a reset forces unknown until a later explicit reset, followed by all fresh evidence, restores the new cycle only (fixtures `positive/05` and `positive/15`). A status-only mode is listed in the roadmap as an open question.

**Pending rules.** A rule is pending in a completion when it has no trigger after its latest reset. `untriggered` lists rules pending in every completion; `undetermined` lists rules pending in some. A pending rule is undetermined when a missing range ends after its latest reset (a hidden trigger). A triggered rule with a reset is undetermined when a missing range ends after its latest trigger (a hidden reset). With no ranges, `untriggered` equals inspect's.

**Observed event inside a missing range.** Rejected with `event inside missing range`. Sequence numbers are unique per stream, so an observed sequence number is not lost. A host that knows only an outage window must remove the observed sequence numbers from it.

**Validation order.** Policy (`invalid policy` for the policy object, its keys, `complete`, `rules` and `version`; then each rule in order: `invalid rule` for a non-object, `unknown rule field`, `invalid rule`; then `invalid stream` for a blank scope, the same order as inspect), options (`invalid options`, including a `maxChecks` outside 1 to 100,000; `invalid range`; `range limit`, counted on the declared list before merging), events (`invalid stream`, `conflicting replay`, `ambiguous sequence`), coverage (`event inside missing range`), then evaluation limits (`evaluation limit`, `check limit`). The window and snapshot APIs reject unknown policy keys; only `scope`, `complete`, `rules` and `version` are accepted.

**Numbers and arrays.** Array elements are read as own elements: a hole in events, rules, `require`, `expected`, a range list or a range is invalid even when `Object.prototype` or `Array.prototype` defines that index. `encodeReport` and `encodedLength` are the one exception: they mirror `JSON.stringify`, which reads an inherited element of a hole. A sequence number, range bound or numeric policy version of `-0` is accepted as `0` and returned as `0`, so `-0` never reaches a report or snapshot.

## FL-06 bounded output

`encodedLength` walks a plain JSON value and adds the exact UTF-8 length of `JSON.stringify(value, null, space)`: quotes, escapes (short escapes, `\u00XX` for other controls, `\uXXXX` for lone surrogates), indentation and separators. Lengths of strings of 32 or more characters are cached per call, so a long identifier repeated in many checks is scanned once. `encodeReport` runs the same walk with the budget and stops at the first value that crosses it (`output limit`). Before it scans a string or key, it compares the code-unit count plus two quotes with the remaining budget: every UTF-16 code unit encodes to at least one byte, so a string that cannot fit fails without being scanned. Only a value that fits reaches `JSON.stringify`, and the result length is compared with the measurement, so even an unstable getter cannot return text over the budget (see [residual risks](#residual-risks)).

Values that `JSON.stringify` would change or reject are refused with `invalid report`: `toJSON`, class instances, Map, Date, BigInt, cycles and a top-level `undefined`.

The check limit (`maxChecks`) is enforced inside the scan, before the next check object exists. The API option accepts an integer from 1 to `LIMITS.maxChecks` (100,000), the same range as `--max-checks`; anything else is `invalid options`. Each check costs at least one requirement evaluation, so 100,000 checks is also the highest reachable count.

The CLI reads at most 1 MiB, evaluates with `--max-checks`, encodes with `--max-output-bytes` minus one byte for the final newline, and writes stdout once. Every failure path writes nothing to stdout.

## FL-07 incremental replay

**Snapshot v2.** Plain JSON, schema in [schema/snapshot-v2.schema.json](../schema/snapshot-v2.schema.json). Version 1 ([schema](../schema/snapshot-v1.schema.json)) has no `identity`, no `verified`, and only `missing` in `coverage`; it is still read (see [FL-08](#fl-08-identity-and-compaction)).

~~~json
{
  "format": "open-flow-discovery/snapshot",
  "snapshotVersion": 2,
  "stream": "build-7",
  "policyVersion": null,
  "policyDigest": "sha256:fa5c12e0ed73304828b0b29698efd427d6d4c9149b820d904b674e17390d1cfe",
  "lastSeq": 6,
  "last": {"id": 6, "step": "deploy", "seq": 6},
  "rules": [{"rule": "release", "trigger": {"id": 6, "seq": 6, "verified": true},
             "reset": {"id": 4, "seq": 4, "verified": true},
             "require": [{"id": 5, "seq": 5, "verified": true}, {"id": 1, "seq": 1, "verified": true}]}],
  "coverage": {"limit": 10000, "missing": [], "compacted": null},
  "identity": {"limit": 1024, "entries": [[1, 1, "review"], [2, 2, "test"], [3, 3, "deploy"],
               [4, 4, "change"], [5, 5, "test"], [6, 6, "deploy"]], "forgotten": null, "indexed": null}
}
~~~

- `policyDigest` is `sha256:` and the hex SHA-256 of the RFC 8785 (JCS) canonical JSON of `{complete, rules: [{before, id, require, reset}], scope, version}`, with an absent reset or version as null, a single-element reset list normalized to that string, and two or more reset steps sorted by UTF-16 code unit. Rule order is part of the policy because it orders checks and untriggered. The canonical text is independently reproducible with `canonicalize@5.1.0` (see the reuse assessment).
- `rules` holds, per rule and in policy order, the latest trigger, the latest effective reset (null for a rule without one) and the latest event of each required step. In version 2, a rule with two or more canonical reset steps also carries `resets` (between `reset` and `require`): the latest event of each reset step in canonical order, and `reset` repeats the latest of them. Version 1 snapshots cannot represent multi-reset rules and fail with `invalid snapshot`. This is all the forward scan needs.
- `coverage.missing` carries the merged missing ranges, at most `limit` of them. While `compacted` is null it carries all of them, so the final report's coverage equals the batch.

**Invariants checked on resume** (beyond the schema), in this order: the snapshot is a plain object whose own `format` is `open-flow-discovery/snapshot`, else `invalid snapshot` (an object that is not a snapshot at all); `snapshotVersion` is 1 or 2, else `snapshot version` (checked before the key set, so a later version with new keys reports its version); the key set of that version is exact; then stream, policy version and digest match, in that order. Then every field: nested key sets are exact; `lastSeq` and `last` agree; no reference is after `lastSeq` or inside a missing range; one event per sequence number and per id; rules that share a step agree on its latest event; the last event is the latest event of its own step; ranges are canonical (sorted, merged, not adjacent); identity entries are ordered, agree with the rules, and never hold a policy step later than the rules do; an unverified reference needs a forgotten history; envelopes are ordered, disjoint, in different buckets, with possible counts, and before the exact ranges; array elements are own elements. Any failure is `invalid snapshot`, except `snapshot version` and the three named mismatches. A `-0` in a stored snapshot is read as `0`.

**Resume rules.** Events are normalized together with what the snapshot holds (the identity entries, the last event and the latest event of each policy step), exactly as if those were the earlier events of one batch. So `invalid stream`, `conflicting replay` and `ambiguous sequence` against held events are reported with the same message and precedence as inspectWindow on the whole stream, before the errors below and `event inside missing range`. Then:

| Event | Result |
| --- | --- |
| seq > lastSeq, id provably new and not in the index with another seq or step | processed |
| seq > lastSeq, id may be a forgotten one | processed as unverified: checks that rely on it are `unknown` |
| seq > lastSeq, id of a held or indexed event | `conflicting replay` |
| seq ≤ lastSeq, identical to a held or indexed event | skipped (exact delivery retry) |
| seq ≤ lastSeq, id of a held or indexed event with another seq or step | `conflicting replay` |
| seq ≤ lastSeq, another id at a held seq | `ambiguous sequence` |
| seq ≤ lastSeq, provably not a retry | `stale event` (out of order) |
| seq ≤ `forgotten.throughSeq`, id may be a forgotten one | `expired event` (a retry or a conflict: the snapshot can no longer tell) |

A declared range may only add lost sequence numbers after `lastSeq`. The part at or below `lastSeq` must already be carried, else `stale range`: emitted checks are never revised. Re-declaring a carried range is accepted while the snapshot holds it exactly. A range may be declared before its events would arrive; an event that later falls inside it is rejected.

**Equivalence.** For a valid batch split anywhere into chunks, with each range declared no later than the chunk that holds the first event after it, the concatenated checks, the final untriggered, undetermined, coverage and complete equal inspectWindow on the whole batch, and the final snapshot is identical, as long as nothing was forgotten or compacted and no identity index is used (it adds `indexed`, which moves with each call). After that, the differences are the stated ones: `unknown` with an `identity` reason, and `coverage.compacted`. The evaluation budget and `maxChecks` apply per call.

## FL-08 identity and compaction

**The defect.** Rule: review before publish, reset on edit. Stream: `(review, id 1)`, `(review, id 2)`, `(edit, id 3)`, `(review, id 1)`, `(publish, id 4)`. The batch rejects the repeated id. In 0.4 a resume after the edit had forgotten id 1, because id 2 had replaced it as the latest review, so the replayed approval passed as fresh and the publish was `observed`.

**What cannot be done.** Bounded memory cannot decide in general whether an arbitrary id was seen before. So a snapshot has a horizon, and the horizon is explicit. Inside it a resume behaves as the batch. Outside it, it never claims more than it can prove.

**Inside the snapshot.** `identity.entries` holds the latest `limit` accepted events as `[seq, id, step]` (default 1,024, `maxIdentityEntries` from 0 to 100,000). When an event leaves both the entries and the rules, it is added to `forgotten`: how many, the highest sequence number, and the highest id of each type. An id above the highest forgotten id of its type cannot be a forgotten one. This is exact and needs no memory, so streams with increasing ids (integer keys, ULID, UUIDv7) never leave the horizon. Strings compare by UTF-16 code units, and `1` and `'1'` are different ids.

**In doubt.** A new id that is not above the maximum, after something was forgotten, is accepted as unverified. Every check that has it as trigger, reset or evidence is `unknown` and carries `identity: {reason: 'identity-horizon', unverified: [{role, step, id}]}`. A rule whose pending state rests on it is `undetermined`. The doubt is stored with the reference (`verified: false`) and ends when a verified event replaces it. The call reports `identity.unverified` and `identity.certain`. Only the latest event per step can decide a check, so an unverified event that was replaced does not matter any more.

**Host index.** With `identityIndex` (`get` and `set`, or an atomic `commit`), identity is exact without a bound: a property test compares every chunking with the batch, errors included. Rules:

- Only events of the input snapshot are written, and only after the call has succeeded otherwise. The events of the current call stay in the returned snapshot until the next call, even above `limit`. So an event is in the index only if a snapshot that holds it was handed back. Store the snapshot before passing it back.
- The first record of an id is never overwritten. Repeating a call after a crash is harmless.
- `indexed` is the last event up to which the index has everything. The next call reads it back; an index that lost it fails with `identity index`. The loss of any other record is not noticed and makes that id look new, so the index must be durable, without eviction or expiry.
- Every id outside the snapshot is looked up, also one above all forgotten ids. A record that disagrees is a `conflicting replay`.
- An index attached after something was forgotten can prove a conflict, but not that an id is new. The host may attest with `complete: true` that it has backfilled the index: for each accepted id, the first event with it. An index never clears a doubt that is already on record, because an index filled with the last event of each id would confirm the replay itself. That doubt ends when newer events replace it.
- The adapter is synchronous. For an asynchronous database, read the ids of the chunk into a Map first and write the Map back after the call. Do not share one index between two independent replays of a stream.
- An adapter that throws, returns a promise or a malformed record fails the call with `identity index`. Its text is not passed on.

**Compaction.** A missing range that ends before `lastSeq` can affect a later check only if it is the latest such range: `hidden` names the latest range before a trigger, and pending rules read only the end of the last range. All others can be summarized without changing any later check, `hidden`, `untriggered` or `undetermined`. When more than `maxRanges` ranges remain at the end of a call (1 to 10,000, default 10,000, the 0.4 limit), the oldest go into `coverage.compacted`:

~~~json
{"precisionLoss": true, "width": 4096, "envelopes": [{"start": 1, "end": 4095, "ranges": 2048, "sequences": 2048}]}
~~~

An envelope says that inside `[start, end]`, `sequences` sequence numbers in `ranges` separate ranges are missing. Which ones is lost, and the report says so: none of them may be read as observed. Envelopes are aligned to power-of-two buckets, and the width doubles when there would be more than 64. So the summary depends only on the set of ranges, not on how the stream was split. A range that ends after `lastSeq` still matters and is never compacted, and neither is the latest one before it. When those alone are more than `maxRanges`, the call fails with `range limit`. A range that was compacted cannot be declared again (`stale range`): the snapshot can no longer prove that the declaration is the same.

**Version 1.** A v1 snapshot is validated as before and becomes version 2 in the result. Its history of ids is unknown (`forgotten.events: null`), so nothing can be proven new, and its references are unverified: 0.4 may already have accepted a replayed id. All later checks are `unknown` until the host replays the stream from its log into a new snapshot, or supplies a complete identity index. With the index, a check is certain again as soon as all its witnesses are new events. An empty v1 snapshot has no history to doubt.

**Decided before coding.** Ambiguous case: a new random id arrives after the window has overflowed. Failing the call would stop every stream with random ids after 1,024 events. Accepting it silently is the defect. It is accepted, marked, and cannot make a check `observed`.

**Rejected design.** A Bloom filter of accepted ids with old ranges rounded out to fixed buckets. Measured in [benchmarks](BENCHMARKS.md#fl-08-design-experiment).

## FL-09 durable recovery

`openFlow({store, policy})` keeps the snapshot of one stream and makes each batch durable before it returns the report.

1. `append` evaluates the batch with `resumeInspect`. An invalid batch fails here and leaves no trace.
2. The batch goes to the journal as one record: number, policy digest, SHA-256 checksum, and as JSON the events, the missing ranges, the limits in force and what the identity index answered. Event fields other than id, step and seq are not stored.
3. Only then does the new state count, and the report is returned.
4. After `checkpointEvery` records (default 64) the snapshot and the last report are written as a checkpoint, and the journal is dropped.

**Recovery.** `openFlow` loads the checkpoint, checks its checksum and policy, and evaluates the journal records after it again. The evaluation is deterministic, and everything it took from outside is part of the record, so the state and the reports are the ones of the run that crashed. The host may attach, fill or detach an identity index in between: it counts from the next batch on. An index that replaces a filled one must hold its events: without the last indexed event every `append` fails with `identity index`, until the index is filled or detached.

| Crash | On disk | After recovery |
| --- | --- | --- |
| before the journal write | nothing of the batch | the host repeats the batch, it is evaluated |
| after the journal write, before the report arrived | the record | `last` holds the report; the same batch again returns it with `replayed: true` |
| after the checkpoint, before the journal was dropped | both | old records are recognized by their number and skipped |

**Delivery.** A host that reads `last` after opening, awaits each `append`, repeats a batch until it returns, and keeps reports by `batch` number, gets every report exactly once. A batch is the same batch when its events (in any order, exact duplicates ignored), missing ranges and check limit are the same. Two things lose a report that was not delivered: cutting the retry differently, because its known events are exact retries that give no checks, and starting a second `append` before the first has returned, because then two batches can be in doubt and `last` holds one. Older batches may be repeated: they give no new checks, as long as their events are in the identity window or an index and their missing ranges are not compacted. Otherwise the call fails with `expired event` or `stale range` and changes nothing.

**Outer transactions and rollbacks.** When a host keeps `FlowStore` rows inside its own database transaction and that transaction rolls back after `append` resolved, the `DurableFlow` instance in memory is stale: reusing it against a store that checks only batch numbers can lose a reset or append onto another writer's history and report a false `observed`. Always discard the `DurableFlow` instance on rollback, call `openFlow` again against the committed store, and repeat the batch. As defense in depth, `openFlow` rebuilds and verifies the committed state digest from `store.load` (checkpoint + journal up to `last.batch`, using the same recovery replay) before returning `replayed: true` (stopping and failing with `ERR_CONCURRENT_WRITE` if the committed batch number or state digest differs), and passes a state digest (`{batch, expectedBatch, digest, expectedDigest}`) in `FlowStoreWriteContext` so stores can reject stale `append` and `checkpoint` calls by content as well as batch number.

**After a failed write** nobody can tell whether the record is on disk. The flow refuses further calls with `storage failure`; open it again and repeat the batch.

**Damage is not repaired.** A record that does not match its checksum, a mismatched checkpoint header policy digest, malformed checkpoint keys/`last` or journal body, a hole in the numbers, or two writers fail with `corrupt storage`. A store must hand over only whole records. The file store writes the length of each record before it: a last line that is too short was never confirmed and is removed; any other mismatch (including invalid length prefixes such as `"0 "` or `"05 ..."`) is refused without modifying the file. A store that loses the checkpoint together with an empty journal looks like a new stream, and nothing can tell the difference.

**Bounds.** Memory holds the snapshot and the last report. The disk holds them and the journal: at most `checkpointEvery` batches, or up to twice as many for a while when a crash left old records behind a checkpoint. [Benchmarks](BENCHMARKS.md#one-million-events) has the measurement for 1,000,000 events.

**The file store** writes one line per record and calls `fdatasync` before `append` resolves. A checkpoint is written to a temporary file, synced and renamed, and the directory is synced. File names are SHA-256 of the stream name. There is no lock: one process per stream. Two writers damage the journal, and the stream can then not be opened.

## FL-10 process diagnostics

`analyzeFlow` describes one stream. Every figure comes with the number of cases it was looked for in (`of`), and with witnesses.

- **Activity.** One event, or a start and an end event with the same step and `work`. An unpaired `phase: 'end'` event stands at its end sequence, with its start position marked uncertain whenever an earlier missing range or incomplete window could hold the lost start.
- **Handoff.** Two consecutive activities by different actors. Repeated: the same pair more than once. `uncertain` counts those with missing events in between, or touching an activity with an uncertain start, where a third person or reordering may have occurred. One piece of work has one actor.
- **Skipped step.** The flow moves forward over a step of `expected`. `doneEarlier` tells "not repeated after going back" from "never done". Skips across missing events or touching an activity with an uncertain start are marked `uncertain`.
- **Rework.** A step recurs after another activity. A proven overlap by sequence or time is parallel work and contributes to neither count. The time check compares the earliest known bound (`start`, `at` or `end`) with all earlier ends of that step. A return is only `possible` if an earlier piece is unfinished, the later piece lacks a start needed to rule out overlap, the window is incomplete, or any sequence before the return is missing. Even a gap before the first visible occurrence can hide an unfinished start of the same step. A gap strictly after the return has no effect. Adjacent occurrences can also be `possible` when earlier work is open or a gap separates them. Only certain returns contribute to `total`, witnesses and the rework counts in correlations.
- **Active time.** The union of all work intervals. Overlaps are counted once and accumulated incrementally as `overlap` so large safe-integer timestamps preserve exact precision.
- **Waiting.** Idle time between intervals, but only when all work is in view: the window is complete, no sequence number is missing, and every activity has a start and an end. Otherwise `waiting` is null, `waitingReason` says why, and all idle time is `unattributed`. It is all or nothing on purpose: work can start long before it is recorded, so a single lost or open piece could fill any idle period, wherever it is in the sequence.

**Abstention.** A single timestamp per event says when something was recorded, not when work began. Then `time.status` is `abstained`, all durations are null, and `reason` says what to record. The same holds for handoffs without actors and skipped steps without an expected path. A null is not a zero.

**Hypotheses.** Both comparisons group cases by whether the actor changes or stays the same. Both actors must be known and each group needs at least three cases. Waiting compares mean idle times. Rework compares certain returns per certain transition, excluding possible returns from both groups. Excluding possible returns can itself reverse the comparison. With gaps, a positive result must also hold in one simple completion where all missing events are unrelated work by unnamed actors. This conservative check can abstain even when another completion supports the result. It never adds hypothetical events to the reported counts. A finding carries both numbers, the label `hypothesis` and the sentence that it is not a cause. Causal claims need a comparison this package cannot make.

## FL-11 demo

The demo in the repository (`demo/index.html`) shows one history: the timeline with missing ranges and resets, the evidence behind each result, a simulated edit, a rule comparison, waiting and rework, and a crash. It uses the public API only. Opened from disk, a page cannot load modules, so `scripts/build-demo.mjs` writes the browser entry as one classic script; a test fails when that file is stale. It has no network access: the server sends a content policy that forbids it, and the script contains none. Text from a loaded file is only ever set as text.

Colors, type and spacing come from open-design-system (MIT), copied unchanged into `demo/vendor`. The symbols are from open-icon-library, only drawings marked as authored there (MIT). The licenses are next to the files. Nothing of the demo is packed.

## FL-12 policy versions

- **Compare.** `comparePolicies` evaluates two policies of the same scope on the same events and ranges. It lists every check that differs, matched by rule and trigger, and the checks and rules that exist on one side only. Every check of both sides appears exactly once. A change of `complete` or of the order of rules is named too.
- **Refuse.** A snapshot, a journal and a checkpoint belong to one policy digest. Another policy, version or stream is refused with a named error. There is no conversion: a snapshot does not hold the events that another rule would need.
- **Roll back.** `rollbackTo(policy, snapshots)` picks the snapshot of that policy with the highest `lastSeq`, returns the first sequence number to replay (null when the state is at the highest possible one), and lists the refused ones with their codes. Keep the snapshots of the old version until the new one is accepted, or replay the stream from the start. With `openFlow`, use one store per policy version, for example one directory each.

## FL-13 asynchronous identity index

`openFlow` accepts an optional `asyncIdentityIndex` (`{getMany(stream, ids, options?), commit(stream, entries, options?), complete?}`) for remote hosts, while keeping synchronous `identityIndex` and all synchronous APIs byte-identical. Giving both `identityIndex` and `asyncIdentityIndex` fails with `invalid options`.

**Order per batch:**

1. Validate batch event keys and steps before digesting or matching `last` (`ERR_INVALID_STREAM` precedes remote conflict checks on the async path so invalid keys never reach `getMany`; synchronous and no-index `openFlow` also skip `JSON.stringify` / `last.digest` on invalid keys while preserving 0.5.0 error precedence). Then read the distinct ids of the batch (plus the anchor `snapshot.identity.indexed.id` and any unindexed held events) in **one** `getMany(stream, ids, options)` call. `getMany` must return an array of `{id, record: {seq, step} | null}` covering every requested id exactly once, in any order. Missing, extra, duplicated, sparse, or malformed answers fail with `identity index` (`ERR_IDENTITY_INDEX`) and record nothing.
2. Decide purely in memory (`planAsyncBatch`): verify the anchor, check every non-null index answer against both the snapshot and the batch in deterministic sequence order (`conflicting replay` regardless of `getMany` return order, while preserving unverified held events accepted while detached), evaluate checks, and compute the minimal `toCommit` entries.
3. Append one sealed journal record containing the batch content, limits, and the canonical sorted `getMany` answers (`index.mode: "async"`), passing `{batch, expectedBatch, digest, expectedDigest}` to `store.append`.
4. Commit `toCommit` to the index in **one** `commit(stream, entries, options)` call. If `commit` rejects, times out, or conflicts, the flow stops immediately without advancing in-memory state or calling `store.checkpoint`.
5. Adopt the new snapshot and report; write a checkpoint only after `commit` succeeds.

**Recovery.** `openFlow` replays journaled batches purely in memory using their recorded `getMany` answers (never re-querying batch answers). When recovery has pending journal or carried entries to commit into `asyncIdentityIndex`, it first verifies every earlier confirmed anchor in **one** `getMany` call before the first `commit` and fails with `identity index` (`ERR_IDENTITY_INDEX`) without writing if any anchor is missing or differs—preventing recovery from masking an emptied or replaced index. When a `complete: true` bridge was recorded after events were forgotten and no pre-existing confirmed witness was observed in the journal (`requiresComplete`), recovery cannot distinguish a healthy index reopened without `complete: true` from an emptied index, so it also fails closed with `ERR_IDENTITY_INDEX` unless `asyncIdentityIndex.complete` is `true`; the host must keep passing `complete: true` until a checkpoint has been written with the index attached. Recovery then coalesces all pending journal and carried entries into **one** deduplicated, sequence-ordered `commit` call before returning. A timeout after a successful `commit` stops the flow; reopening recovers exact state and an idempotent retry of the same batch returns `replayed: true`. If the host reopens without `asyncIdentityIndex` while async batches remain uncheckpointed, recovery retains their uncommitted entries alongside the earlier confirmed anchor (`confirmedIndexed`, plus `requiresComplete` if a `complete: true` bridge had no pre-existing witness) and carries them across any number of detached checkpoints so a checkpoint neither drops unconfirmed index entries nor masks a wiped index on reattach; the next `openFlow` with `asyncIdentityIndex` verifies the confirmed anchor (and `complete: true` when `requiresComplete` is set) and replays the carried entries into `commit` idempotently.

**Concurrency (two writers at one sequence and rollback safety).** To accept at most one history when two writers race at the same batch/sequence or a stale writer survives a rolled-back transaction:
- The store must store `context.digest` (the SHA-256 state digest of `[snapshot, contentDigest, report, identity]`) in a nullable column alongside each journal row and checkpoint, and enforce compare-and-set on **both** `context.expectedBatch` and `context.expectedDigest` in `append` (where `expectedBatch` is `batch - 1` and `expectedDigest` is its state digest, or `null` at batch 0), rejecting stale writers with `ERR_CONCURRENT_WRITE` or `{conflict: true}` before they reach `commit`. For existing streams written before 0.6.1 whose stored tip digest is `NULL` (`lastBatch > 0`), compare by `expectedBatch` alone for that one transition write and store `context.digest` on the new row (see [migration](MIGRATION.md#from-060-to-061) for rolling upgrades with 0.6.0 writers and rollback to 0.6.0). In `checkpoint`, `context.expectedBatch` and `context.expectedDigest` are the flow object's previous checkpoint batch and digest, not the last batch: the store must NOT compare `expectedBatch` with `lastBatch`, and must instead never regress below the stored checkpoint and refuse when `context.batch` is below the stored checkpoint or above the last stored batch, when `context.batch > storedCheckpointBatch` has no journal row, **or** when the stored digest at `context.batch` (from the journal row at `context.batch`, or the stored checkpoint when `context.batch` equals the stored checkpoint batch) is non-`NULL` and differs from `context.digest`, while storing `context.digest` as the checkpoint digest and keeping journal records with `batch > context.batch`. `createMemoryStore()` implements this contract when `context` is passed (accepting `undefined` stored digests from pre-0.6.1/two-argument rows with a sealed-content fallback on `checkpoint`), while two-argument `checkpoint(stream, text)` still refuses regressing below the stored checkpoint (`ERR_CONCURRENT_WRITE`, matching 0.6.0) and restores a saved stream into an empty store. `createFileStore` is single-writer with no lock and ignores `context`, so multi-writer safety requires a store that enforces compare-and-set.
- The index must enforce atomic conditional put per `(stream, id)` and `(stream, seq)` in `commit`: exact matches are idempotent no-ops; any mismatch rejects the whole batch atomically with `ERR_CONCURRENT_WRITE` (or `{conflict: true}`) without mutating. `createMemoryAsyncIdentityIndex()` implements this contract.
- The losing writer receives `ERR_CONCURRENT_WRITE`, its flow stops, and reopening via `openFlow` observes the winner's durable state.
- Outside the store CAS contract (when a store lags behind the index or does not compare-and-set, so the index already holds a different event at the same sequence number), `getMany` queries by `id` and cannot see the sequence collision ahead of time; the batch is journaled, `commit` rejects with `ERR_CONCURRENT_WRITE`, and reopening with that index keeps failing closed with `ERR_CONCURRENT_WRITE` during recovery until the host reconciles the store with the authoritative index history.

**Timeouts and cancellation.** Optional `indexTimeoutMs` (integer `1` to `2147483647`, i.e. 2^31 - 1, on `openFlow`, avoiding 32-bit `setTimeout` overflow) and `signal` (minimal `AbortSignal` shape on `openFlow` and `flow.append`) bound never-settling promises, forward an abort signal to the adapter when `AbortController` is available, clean up timers and listeners, and absorb late rejections.

## Log ingestion, backfill and explanations

- **Log ingestion (`src/csv.js`, `src/xes.js`, `src/ocel.js`, `src/time.js`, `src/json-lines.js`, `src/log.js`, `src/presets.js`):** browser-safe, zero-dependency parsers reporting exact 1-based line numbers via `FlowError.line`. In `order: 'time'`, each timestamp is converted to a BigInt nanosecond precision interval; overlapping intervals merge into one tied `seq` group so checks affected by unknown within-group order are marked `unknown` with `order: {reason: 'ambiguous-order', tied}` instead of guessing. Imported logs default to `complete: false`, and `scope` is forbidden on `LogPolicy` because each case is its own stream.
- **Backfill (`src/backfill.js`):** `createFlowHistory` retains all accepted events, ids and exact missing ranges (no compaction or identity horizon) so every revision matches a fresh `inspectWindow` byte-for-byte. Strictly-appending batches push in-place on commit; out-of-order or range-changing batches rewind to the latest internal checkpoint with `lastSeq < rewoundTo` (the lowest late event `seq` or changed coverage position at or below the previous last `seq`). Prior revisions are stored as prefix-delta check chains reconstructed iteratively on `revision(n)`. `backfillInspect` offers the same semantics statelessly and rejects snapshot-only or compacted inputs.
- **Explanations (`src/explain.js`):** purely additive (`explainCheck`, `explainReport`, `explainDiscover`, `explainLog`, and CLI `--explain`), leaving verdicts and `openFlow` `stateDigest` hashes unchanged. Each item includes a single-line safe `sentence` (strings quoted via `JSON.stringify` with DEL, C1 controls, line separators and bidi controls escaped; numbers unquoted), ordered `causes`, parallel `resolve` entries, `recorded` (for checks, `null` when order is ambiguous), and `exhaustive` (`false` when stale evidence, compacted/missing ranges, or pending history cannot be determined completely).

## Residual risks

Known limits, each tested or measured where noted. Risk 2 changes a report for valid input to `unknown` with a reason. Wrong results can still arise from lost index records or false attestations (risk 2), lost storage (risk 6), unrecorded work (risk 7), or input-quality defects and limits that software cannot verify from file bytes alone (risk 8).

1. **Untested environments.** Baseline 0.5.0 passed GitHub Actions CI on `ubuntu-latest` (Node.js 22.12.0, 22, 24) on 2026-12-23. Version 0.6.0 was verified locally on macOS arm64 with Node.js 22.12.0, 22, 24, and in headless Chromium and WebKit. Its CI and its browser checks (Chromium, Firefox, WebKit) passed on Ubuntu on 2026-12-23. Windows, Firefox on macOS (it does not start on the test computer), native Safari, and real assistive technology (VoiceOver, NVDA, JAWS) were not run for 0.6.0. The [CI workflow](https://github.com/phil8-li/open-flow-discovery/blob/main/.github/workflows/ci.yml) covers Ubuntu.
2. **The identity horizon.** Without an index, checks that rely on an id that could have been forgotten are `unknown`. Use an index or strictly increasing ids. A `complete: true` attestation, like a snapshot itself, is trusted; a host that attests an incomplete index, or loses records of an index, can hide a conflict.
3. **Errors for events a snapshot no longer holds.** Conflicts with held events fail with the batch message and precedence. An event at or below `lastSeq` that is not held fails with `stale event` or `expired event`, where the batch could report another error or accept a new event in a gap. Every such call still fails.
4. **Unstable getters in `encodeReport`.** A getter or Proxy that returns a larger value on the second read is caught by the length check after `JSON.stringify` (`invalid report`), so no text over the budget is returned. `JSON.stringify` has then built that text once; its size is proportional to what the getter itself returns (at most six bytes per UTF-16 code unit, for `\u00XX` escapes). Pass plain data (for example the frozen reports of this package, or `JSON.parse` output) when the source is not trusted.
5. **The range limit counts declared ranges.** More than 10,000 declared ranges fail with `range limit` even when they would merge to fewer, so a merge never sorts an unbounded list. `normalizeRanges` has the same limit; a host with more raw ranges must merge them first (for example with `drange`, see the reuse assessment).

6. **The storage contract is the host's.** `openFlow` trusts that a resolved `append` survives a crash. The crash tests cover the package's order of writes and real process kills, not a disk or file system that loses confirmed data. Checksums detect damage; they are not signatures.
7. **Timing is taken as given.** `analyzeFlow` checks intervals for consistency, not for truth. Work that nobody recorded is invisible in a window declared complete.
8. **Input-quality defects and limits software cannot detect from file bytes alone.** Imported logs can contain syntactically valid anomalies that hide resets or merge cases unless flagged or fixed upstream: near-miss activity spellings (`"Edit "` vs `"edit"`), case ids differing by spaces, spreadsheet-rounded scientific-notation case ids (`1.23457E+14`), repeated values in an unmapped `event_id` column, rule steps on unlinked OCEL events or out-of-trace XES events, and non-`complete` lifecycle transitions (such as `start`, `schedule`, or `withdraw`). In addition, several limits cannot be detected reliably from file bytes alone: date-only fields padded to `00:00:00` midnight, local timestamps without UTC offsets crossing an autumn daylight-saving repeat, mixed integer timestamp units (seconds and milliseconds in one column), `--order document` on a newest-first file whose timestamps do not conflict, sequence holes in JSON/JSONL (`seq` defines order only; lost ranges must be declared in `missing`), and clean truncation right on a line boundary. Intentional scope boundaries: `similar-step` warnings do not cover JSON or JSONL streaming (whose checkpoint format is fixed), and case ids differing only by letter case (`r1` vs `R1`) stay distinct because many id schemes are case-sensitive.

## Errors

Every failure is a `FlowError` (`instanceof Error`) with a fixed `message`, a stable `code`, and an optional enumerable `line` (1-based safe integer, present only when known; never interpolated into `message`). The 0.3 messages are unchanged. A public entry point turns any other exception (a throwing getter, a revoked proxy, a stack overflow on hostile nesting) into `invalid input` or `invalid report`.

| Message | Code | Message | Code |
| --- | --- | --- | --- |
| invalid input | ERR_INVALID_INPUT | output limit | ERR_OUTPUT_LIMIT |
| invalid stream | ERR_INVALID_STREAM | invalid report | ERR_INVALID_REPORT |
| conflicting replay | ERR_CONFLICTING_REPLAY | invalid options | ERR_INVALID_OPTIONS |
| ambiguous sequence | ERR_AMBIGUOUS_SEQUENCE | invalid range | ERR_INVALID_RANGE |
| invalid plan | ERR_INVALID_PLAN | range limit | ERR_RANGE_LIMIT |
| invalid policy | ERR_INVALID_POLICY | event inside missing range | ERR_EVENT_IN_MISSING_RANGE |
| unknown rule field | ERR_UNKNOWN_RULE_FIELD | invalid snapshot | ERR_INVALID_SNAPSHOT |
| invalid rule | ERR_INVALID_RULE | snapshot version | ERR_SNAPSHOT_VERSION |
| evaluation limit | ERR_EVALUATION_LIMIT | snapshot stream mismatch | ERR_SNAPSHOT_STREAM |
| check limit | ERR_CHECK_LIMIT | policy version mismatch | ERR_POLICY_VERSION |
| stale event | ERR_STALE_EVENT | policy digest mismatch | ERR_POLICY_DIGEST |
| stale range | ERR_STALE_RANGE | identity index | ERR_IDENTITY_INDEX |
| expired event | ERR_EXPIRED_EVENT | storage failure | ERR_STORAGE |
| corrupt storage | ERR_CORRUPT_STORAGE | invalid timing | ERR_INVALID_TIMING |
| policy scope mismatch | ERR_POLICY_SCOPE | no compatible snapshot | ERR_NO_COMPATIBLE_SNAPSHOT |
| concurrent write | ERR_CONCURRENT_WRITE | malformed log | ERR_MALFORMED_LOG |
| invalid record | ERR_INVALID_RECORD | invalid timestamp | ERR_INVALID_TIMESTAMP |
| unknown column | ERR_UNKNOWN_COLUMN | object type required | ERR_OBJECT_TYPE |
| lifecycle required | ERR_LIFECYCLE | conflicting order | ERR_CONFLICTING_ORDER |
| unknown preset | ERR_UNKNOWN_PRESET | log limit | ERR_LOG_LIMIT |
| history limit | ERR_HISTORY_LIMIT | line limit | ERR_LINE_LIMIT |
| checkpoint mismatch | ERR_CHECKPOINT_MISMATCH | | |

## Reuse assessment

Checked on 2026-12-22 with `npm view <package> version license homepage time.modified --json` against the public npm registry; pm4js, xstate and ajv again on 2026-12-23 for FL-08 to FL-12. "Published" is the publish time of the listed version. Out-of-tree experiments ran in a temporary project outside this repository; nothing from them ships.

| Project | Version, license | Published, runtime deps | Fit with the acceptance case | Decision |
| --- | --- | --- | --- | --- |
| [pm4js](https://github.com/pm4js/pm4js-core#readme) | 0.0.38, BSD-3-Clause | 2023-10-20, 4 (retus, xmldom, xmlserializer, sql.js); 15.5 MB unpacked | Discovers process models and checks conformance (token replay, alignments) across logs. It would need a hand-built model per rule and returns fitness, not "deployment 6 lacks a fresh review", and it has no lost-range or resume notion. For FL-10 we need one stream, a witness for every figure and an explicit abstention when intervals are missing; that would be our code on top of 15.5 MB. Not run. | Not adopted. Prefer it to learn models across logs. This tool evaluates explicit rules in one window and supplies event witnesses. It does not learn policy. |
| [xstate](https://github.com/statelyai/xstate/tree/main/packages/core#readme) | 5.33.5, MIT | 2026-12-06, 0; 2.3 MB | Actor state machines with persisted snapshots. One machine per rule could track a cycle, but snapshots are not bound to a policy digest, and lost ranges, idempotent replay, ids across restarts and per-occurrence witnesses would be ours anyway. For FL-09 and FL-12 it persists a snapshot on request; the journal, delivery retries and the binding to a rule version would be ours. Not run. | Not adopted. Same idea of a versioned, validated restore point. |
| [json-rules-engine](https://github.com/cachecontrol/json-rules-engine) | 7.3.1, ISC | 2025-02-20, 4 | Evaluates conditions on facts per call, asynchronously. No sequence, reset or coverage semantics. | Not adopted. |
| [drange](https://github.com/fent/node-drange#readme) | 2.1.2, MIT | 2026-12-18, 0; 26 KB | Discontinuous integer ranges; merges adjacent integers. Out of tree it produced the same canonical list as `normalizeRanges` on 20,000 random range lists. It lacks the clipped "latest range in an interval" query, which is a 10-line binary search here. | Not adopted, to keep zero runtime dependencies. A host may use it to build `missing`. |
| [@flatten-js/interval-tree](https://github.com/alexbol99/flatten-interval-tree#readme) | 2.1.1, MIT | 2026-12-21, 0; 222 KB | Interval tree for overlap queries. Does not merge adjacent integer ranges; canonical sorted ranges need only binary search. | Not adopted. |
| [node-interval-tree](https://github.com/ShieldBattery/node-interval-tree) | 2.1.2, MIT | 2022-12-12, 1 | As above, with no release for four years. | Not adopted. |
| [safe-stable-stringify](https://github.com/BridgeAR/safe-stable-stringify#readme) | 3.0.1, MIT | 2026-11-10, 0 | Deterministic stringify with depth and breadth limits. Limits structure, not encoded bytes, so it cannot refuse before building the text. | Not adopted. |
| [fast-safe-stringify](https://github.com/davidmarkclements/fast-safe-stringify#readme) | 2.1.1, MIT | 2021-09-08, 0 | Cycle-safe stringify. No byte budget. | Not adopted. |
| [json-stream-stringify](https://github.com/Faleij/json-stream-stringify#readme) | 3.1.7, MIT | 2026-06-21, 0 | Streams JSON as a Readable. A byte counter could stop the stream, but bytes already on stdout would be partial JSON, which FL-06 forbids. | Not adopted. |
| [bfj](https://gitlab.com/philbooth/bfj) | 9.1.5, MIT | 2026-11-23, 3 | Asynchronous streaming JSON. Same partial-output problem. | Not adopted. |
| [canonicalize](https://github.com/erdtman/canonicalize#readme) | 5.1.0, Apache-2.0 | 2026-09-18, 0 | RFC 8785 (JCS). Out of tree it reproduced `policyDigest` for all 16 fixture policies, so other implementations can verify digests. | Not a dependency: the canonical form uses sorted keys, strings and integers only, which `JSON.stringify` already serializes per JCS. |
| [fast-json-stable-stringify](https://github.com/epoberezkin/fast-json-stable-stringify) | 2.1.0, MIT | 2019-12-14, 0 | Sorted-key stringify without a written canonical spec; no release since 2019. | Not adopted. |
| [ajv](https://ajv.js.org) | 8.20.0, MIT | 2026-04-24, 4 | Full JSON Schema validator. Out of tree, `ajv/dist/2020` in strict mode compiled the published snapshot schema, accepted all 16 snapshots produced from the fixtures and rejected an extra key. | Optional for hosts that validate stored snapshots. Not needed by the core: resumeInspect checks invariants a schema cannot express. |
| [@noble/hashes](https://paulmillr.com/noble/) | 2.5.1, MIT | 2026-12-18, 0 | Portable pure-JS SHA-256. | Not adopted. The core needs one hash of short texts; 70 lines cover it in Node.js and the browser and are tested against `node:crypto` on every block boundary and 2,000 random strings. Web Crypto is asynchronous and missing on pages opened from disk. |
| [commander](https://github.com/tj/commander.js#readme) | 15.1.0, MIT | 2026-11-07, 0 | CLI parsing. | Not adopted; `node:util` `parseArgs` covers two flags. |
| [deep-freeze-strict](https://github.com/jsdf/deep-freeze) | 1.1.1, public domain | 2015-02-23, 0 | Recursive freeze. | Not adopted; a 10-line iterative, cycle-safe version is used. |

Reused proven components are Node.js built-ins: `node:fs` (file store), `node:util` `parseArgs` (CLI), `node:test`, `node:assert` and `node:crypto` (tests). The package has no runtime or development dependencies and packs no third-party code, so no third-party license notice is required. The demo, which is not packed, contains files of two MIT projects of the same author, with their licenses. CI installs TypeScript 5.8.3 (Apache-2.0) in a temporary consumer project only, and uses the GitHub actions `actions/checkout` v7.0.1 and `actions/setup-node` v7.2.0 (MIT); none of them ship.

## Trust boundary

Accept plain JSON from a caller that has authorized the input and chosen its revision. Never resolve network locations or assume an ID is proof of access. Scope equality is an integrity check only. The host owns permissions, persistence, evidence collection, human decisions and redaction. Keep source text and identifiers out of errors. Fail the whole call on invalid input. New adapters must live behind optional entry points and pass the core tests without their dependencies.

Fields and array elements are read as own properties, so a polluted `Object.prototype` or `Array.prototype` cannot supply a reset, step, stream, scope, version, option or a hole in a caller array or snapshot. A snapshot is caller data too: it is validated completely on every resume, and its policy digest is an integrity check, not a signature. The CLI takes limits from flags only; the input JSON cannot raise them. Outputs of the new functions are deeply frozen and never alias caller objects.
