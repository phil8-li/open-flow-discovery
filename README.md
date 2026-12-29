# Open Flow Discovery

Open Flow Discovery checks an event log against rules you write; it does not discover a process or work out the rules for you.

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

**The problem in short.** A review, then an edit, then a publish. The review approved an older version, so it does not count for that publish. This package finds such cases, names the events that count, and says "unknown" when missing data could change the answer.

To see it, clone the [repository](https://github.com/phil8-li/open-flow-discovery) and open `demo/index.html` in a browser, or run `node demo/serve.mjs`. Choose **Simulate an edit** and watch the earlier review stop counting.

**Status (2026-12-25):** Version `0.6.1` reference implementation (unreleased on `main`; `v0.3.0` tagged). The package sets `"private": true` and is not published to npm. A static product site lives under `site/` and the interactive demo lives under `demo/` (staged together by `site/stage.mjs` for planned GitHub Pages canonical `https://phil8-li.github.io/open-flow-discovery/`, pending Pages enablement).

## Quick start: 3-column CSV to explained report

Node.js 22.12+ or 24, or a browser. No accounts, paid APIs, model or runtime dependencies. This is a reference implementation with open work. The private npm flag prevents accidental registry publication.

~~~sh
npm test
node example.mjs
npm pack
~~~

Install the resulting tarball in a separate empty directory with `npm install /absolute/path/to/open-flow-discovery-0.6.1.tgz`, save the snippet below as `first.mjs`, and run `node first.mjs`. No npm registry availability is implied. In the repository, `node scripts/consumer-check.mjs --tsc <path to tsc>` does this in a temporary empty directory, checks stdout against the text block below verbatim, then runs the longer example, the CLI and a strict TypeScript check.

~~~js
import {explainLog, inspectLog, parseCsv, presetRule} from 'open-flow-discovery'

const csv = [
  'case,activity,timestamp',
  'rel-101,review,2026-01-05T09:00:00Z',
  'rel-101,edit,2026-01-05T09:30:00Z',
  'rel-101,publish,2026-01-05T10:00:00Z',
].join('\n')

const log = parseCsv(csv)
const policy = {rules: [presetRule('release-review')]} // complete defaults to false
const report = inspectLog(log, policy)
const explained = explainLog(report, log, policy)
const check = explained.cases[0].checks[0]
console.log(JSON.stringify({
  completeness: report.completeness,
  status: check.status,
  recorded: check.recorded,
  line: check.trigger.line,
  sentence: check.sentence,
}, null, 2))
~~~

~~~text
{
  "completeness": "unknown",
  "status": "unknown",
  "recorded": "gap",
  "line": 4,
  "sentence": "\"release-review\": \"publish\" \"L4\" (line 4) is unknown; missing \"review\" after \"edit\" \"L3\" (line 3) (earlier \"review\" \"L2\" (line 2) no longer counts); log completeness is unknown."
}
~~~

`completeness` starts as `'unknown'` because `complete` defaults to `false` on imported logs: `status` stays `'unknown'` until you pass `complete: true` to attest the log is complete, while `recorded` and `sentence` still show what the present rows say (here a missing `review` after `edit` on line 3). Each entry in `report.cases` and `explained.cases` identifies its case under `.stream`. Use `inspectCsv(csv, policy)` (or `inspectXes` / `inspectOcel`) when you only need the report. Try the CLI on the synthetic [examples/release-log.csv](https://github.com/phil8-li/open-flow-discovery/blob/main/examples/release-log.csv):

~~~sh
node node_modules/open-flow-discovery/cli.js --format csv --preset release-review --explain < node_modules/open-flow-discovery/examples/release-log.csv
~~~

### Common log formats, presets and timestamp ties

All three parsers are zero-dependency, browser-safe, and fail closed with a 1-based `FlowError.line` (never echoing raw input text into `message`):

- **CSV** (`parseCsv(text, options?)` / `inspectCsv(text, policy, options?)`): RFC 4180 (BOM stripped; CRLF, LF or CR; empty lines skipped; cell values preserved untrimmed except timestamps). Default delimiter is `,`; pass `delimiter: ';'` / `'\t'` / `'|'` (never guessed). Default headers match case-insensitive aliases (`case`/`case_id`/`case id`/`caseid`/`case:concept:name`, `activity`/`step`/`event`/`concept:name`, `timestamp`/`time`/`time:timestamp`), or pass explicit `columns: {case, activity, timestamp, id?}` (matched exactly against trimmed headers). Missing/ambiguous headers fail with `ERR_UNKNOWN_COLUMN` at the header line; ragged rows, stray quotes, and unclosed quotes fail with `ERR_MALFORMED_LOG`. Without an `id` column, ids are `L<line>`.
- **XES** (`parseXes(xml, options?)` / `inspectXes(xml, policy, options?)`): Small IEEE 1849 reader with limited XML support. It is not a full XML validator (5 standard entities, numeric refs, CDATA, comments, processing instructions; `DOCTYPE` rejected with `ERR_MALFORMED_LOG`). Reads direct children of `<trace>` and `<event>`, ignores `<global>`, keeps empty traces, and assigns `E<n>` ids. If any `lifecycle:transition` is not `complete`, you must pass `lifecycle: 'all'` or an explicit list of values to keep (`ERR_LIFECYCLE`); dropped events are counted in `skipped.lifecycle`.
- **OCEL 2.0** (`parseOcel(json, options?)` / `inspectOcel(json, policy, options?)`): strict RFC 8259 JSON parser with 1-based line numbers, duplicate-key rejection (`ERR_MALFORMED_LOG`), and depth limit 64 (`order: 'document'` is rejected). Pass `objectType` when the file declares more than one type (`ERR_OBJECT_TYPE`). Each object of that type becomes a case; events linked to several objects appear in each; unlinked events are counted in `skipped.unrelated`.

**Built-in presets** (`PRESETS` and `presetRule(name, overrides?)`, pass `reset: null` to drop the reset):

| Preset / rule id | `before` | `require` | `reset` | Notes |
| --- | --- | --- | --- | --- |
| `release-review` | `publish` | `['review']` | `'edit'` | Review before publish, again after edit. |
| `shipment-scan` | `ship` | `['scan']` | `'repack'` | Scan before ship, again after repack. |
| `payment-approval` | `pay` | `['approve']` | `'amend'` | One approval covers subsequent payments until an `amend` resets it. |

**Order and equal timestamps:** `order: 'time'` (default) accepts strict ISO 8601 (up to 9 fractional digits, date-only counts as without offset; leap second `:60` rejected) or plain integers; mixing offset, no-offset and integer timestamps fails with `ERR_INVALID_TIMESTAMP`. Each timestamp covers its stated precision (for example `11:00` covers `11:00:00` up to `11:01:00`). Overlapping events share a `seq` group and are **never silently ordered**: checks affected by a tie become `unknown` with `order: {reason: 'ambiguous-order', tied}` (and passing them directly to `inspectWindow` fails with `ERR_AMBIGUOUS_SEQUENCE`). Pass `order: 'document'` (CSV and XES only) to attest file order is true order; a timestamp ending at or before the previous event starts fails with `ERR_CONFLICTING_ORDER`.

### Windows, snapshots and output budgets

~~~js
import {inspect, inspectWindow, createSnapshot, resumeInspect, encodeReport} from 'open-flow-discovery'
const events=['review','publish','edit','publish'].map((step,seq)=>
  ({stream:'demo',id:seq+1,step,seq}))
const policy={scope:'demo',complete:true,
  rules:[{id:'publish-check',before:'publish',require:['review'],reset:'edit'}]}
console.log(inspect(events,policy))

// Sequences 4 and 5 were lost: a hidden edit could have reset the cycle.
const late=[...events,{stream:'demo',id:7,step:'publish',seq:6}]
const window=inspectWindow(late,policy,{missing:[[4,5]]})
console.log(window.checks.map(c=>c.status)) // [ 'observed', 'gap', 'unknown' ]

// Resume from a stored snapshot instead of replaying the whole stream.
const first=resumeInspect(createSnapshot(policy),late.slice(0,2),policy)
const next=resumeInspect(JSON.parse(JSON.stringify(first.snapshot)),late.slice(2),policy,{missing:[[4,5]]})
console.log([...first.report.checks,...next.report.checks].length) // 3

// Fail before building output text larger than the budget.
console.log(encodeReport(window,{maxOutputBytes:4096}).length)
~~~

Backfilling a late event without modifying earlier revisions (`createFlowHistory`):

~~~js
import {createFlowHistory} from 'open-flow-discovery'
const history = createFlowHistory({scope: 'doc', complete: true,
  rules: [{id: 'r', before: 'publish', require: ['review'], reset: 'edit'}]})
history.add([{stream: 'doc', id: 1, step: 'review', seq: 0}, {stream: 'doc', id: 3, step: 'publish', seq: 2}])
const rev2 = history.add([{stream: 'doc', id: 2, step: 'edit', seq: 1}])
console.log(history.revision(1).report.checks[0].status, '->', rev2.report.checks[0].status) // observed -> gap
~~~

When a rule changes between triggered, untriggered and undetermined, `rev2.summary.pendingChanges` gives the previous state, new state and reason. `summary.changed` counts historical check corrections only.

discover(events, options) compares a linear path. inspect(events, policy) sorts one stream, deduplicates exact replays, and indexes rules by trigger. A forward scan tracks the most recent prerequisite and reset. Checks describe history. untriggered lists each rule with no checkpoint since its own latest reset. Unknown coverage cannot yield a passing CLI status.

## API

| Function | Purpose | Ticket |
| --- | --- | --- |
| `discover(events, options)` | Compare a linear path with an expected order. Unchanged. | FL-04 |
| `inspect(events, policy)` | Check every trigger against earlier evidence in its cycle. A rule's `reset` may be one step or a non-empty list of unique steps (order-independent; a single-element list equals that string). Unchanged output. | FL-01 to FL-04 |
| `inspectWindow(events, policy, {missing, maxChecks})` | inspect with closed ranges `[start, end]` of lost sequence numbers. A check that a lost event could change is `unknown` and names the range in `hidden`. Pending rules split into `untriggered` and `undetermined`. `maxChecks` is 1 to 100,000, as `--max-checks`. | FL-05 |
| `normalizeRanges(ranges)` | Validate, sort and merge adjacent or overlapping ranges. | FL-05 |
| `encodeReport(value, {maxOutputBytes, space})`, `encodedLength(value, {space})` | Exact UTF-8 size of `JSON.stringify(value, null, space)`, measured without building the text. Encode only when it fits. | FL-06 |
| `createSnapshot(policy, {maxIdentityEntries, maxRanges})`, `resumeInspect(snapshot, events, policy, options)`, `policyDigest(policy)` | Versioned JSON snapshot (`snapshotVersion: 2`, reads 1) and a pure resume function. Concatenated checks equal the batch result. | FL-07 |
| `resumeInspect(..., {identityIndex, maxIdentityEntries, maxRanges})` | A replayed id cannot resurrect an approval: it conflicts, or the check is `unknown` and says why. Old missing ranges are summarized with a stated loss of precision, so a snapshot stays bounded. | FL-08 |
| `openFlow({store, policy})`, `createMemoryStore()` | Durable use: a journal and checkpoints in a store you provide. After a crash, state and reports equal an uninterrupted run. `open-flow-discovery/file-store` has a single-writer store for local files (no lock or compare-and-set). | FL-09 |
| `openFlow({store, policy, asyncIdentityIndex, indexTimeoutMs, signal})`, `createMemoryAsyncIdentityIndex()` | Batched asynchronous exact identity index (`getMany` once, journal, `commit`, checkpoint) with deterministic conflict checks, timeout/abort handling and multi-writer CAS concurrency safety when paired with a compare-and-set store (`createMemoryStore` or a host CAS store; `createFileStore` is single-writer). | FL-13 |
| `analyzeFlow(events, options)` | Repeated handoffs, skipped steps, rework, active and waiting time, with counts and witnesses. Says when timestamps cannot answer. | FL-10 |
| `comparePolicies(events, before, after, options)`, `rollbackTo(policy, snapshots)` | What another version of the rules would have said about the same history, and the saved state to continue from after a return. | FL-12 |
| `PRESETS`, `presetRule(name, overrides?)` | Frozen rule templates (`release-review`, `shipment-scan`, `payment-approval`); pass `reset: null` to remove the reset. | logs |
| `parseCsv`, `parseXes`, `parseOcel`, `inspectLog`, `inspectCsv`, `inspectXes`, `inspectOcel` | Zero-dependency log parsers and multi-case inspection (`complete` defaults to `false`; `scope` forbidden; overlapping timestamps reported honestly in `order`). | logs |
| `explainCheck`, `explainReport`, `explainDiscover`, `explainLog` | Additive human- and machine-readable explanations (`sentence`, ordered `causes`, matching `resolve`, `recorded`, `exhaustive`). Reports may carry a JSON `historyFingerprint` with the count and hash of ordered event ids, steps and sequence numbers. Stored snapshots and checkpoints are unchanged. When the report and supplied events or fully retained snapshot can be compared, a mismatch raises `ERR_INVALID_REPORT`. Make a new report after any change. Otherwise explanations use the available evidence. Snapshot gaps always yield non-exhaustive explanations. | explain |
| `createFlowHistory(policy, {checkpointEvery?})`, `backfillInspect({events, missing}, late, policy, options?)` | Late-event backfill with checkpoint rewind, exact range splitting/resolution, atomic failure rollback and immutable queryable revisions matching `inspectWindow`. | backfill |
| `FlowError`, `LIMITS`, `SNAPSHOT_VERSION` | Errors with a fixed message, stable `code` and optional 1-based `line`. Resource limits. | all |

**Before you treat a history as complete**, look at more than the checks. `complete` in a report only repeats what the policy says. All checks can be `observed` while events are missing elsewhere. The history is covered when `complete` is true, `coverage.missing` is empty and `coverage.compacted` is absent, and nothing is pending in `untriggered` or `undetermined`. A resumed report lists the checks of its own call only: keep the reports of earlier batches and look at their checks too.

An event id is a non-blank string or an integer from 1. A sequence number is an integer from 0. An id of 0 fails with `invalid stream`.

Types are in [index.d.ts](index.d.ts). The snapshot JSON Schemas are exported as `open-flow-discovery/schema/snapshot-v2.schema.json` and `snapshot-v1.schema.json`. Outputs of the new functions are deeply frozen. The [architecture](docs/ARCHITECTURE.md) gives the exact semantics and the snapshot invariants. Upgrading: [migration](docs/MIGRATION.md).

### Ids across calls

By default, a snapshot holds the latest 1,024 event ids and the highest forgotten id of each type. This proves that strictly increasing ids are new. A proven exact retry is a no-op. A new id at a sequence number the snapshot still holds raises `ERR_AMBIGUOUS_SEQUENCE` before the stale check. At or below `lastSeq`, a known new event at any other sequence number raises `ERR_STALE_EVENT`. An unverifiable retry in forgotten history raises `ERR_EXPIRED_EVENT`. To verify older retries or random ids on longer streams, pass a host index:

~~~ts
const index = {
  get: (stream, id) => db.find(stream, id),              // {seq, step} or undefined
  set: (stream, id, record) => db.insert(stream, id, record),
}
resumeInspect(snapshot, events, policy, {identityIndex: index})
~~~

Without it, a check whose approval has an id that could be an old one is `unknown`, never `observed`. Its `identity` field names the event.

### Survive a crash

~~~ts
import {openFlow} from 'open-flow-discovery'
import {createFileStore} from 'open-flow-discovery/file-store'

const flow = await openFlow({policy, store: createFileStore('./flows')})
if (flow.last) save(flow.last)                       // the last report, in case it was lost
const {batch, report} = await flow.append(events)    // returns once the batch is on disk
~~~

Await each `append`, repeat a batch until it returns, and store reports under their `batch` number. The same batch again gives the same report. The same batch means the same events, the same `missing` ranges and the same `maxChecks`: with another limit it is a new batch, and its events, already known, give no checks. After `ERR_STORAGE` or `ERR_CONCURRENT_WRITE`, call `openFlow` again first.

**Transactional stores and rollbacks.** If your `FlowStore` writes inside an outer database transaction and that transaction rolls back after `append` resolved, discard the `DurableFlow` instance: its in-memory state holds the rolled-back batch, and reusing it against a store that ignores state digests can lose a reset and report a false `observed`. Call `openFlow` again against the committed store and repeat the batch. `openFlow` also rebuilds and verifies the committed state digest (`[snapshot, contentDigest, report, identity]`) from `store.load` up to `last.batch` before answering `replayed: true` (refusing any history whose state or answer differs with `ERR_CONCURRENT_WRITE`), and passes `{batch, expectedBatch, digest, expectedDigest}` to every `append` and `checkpoint` call:
- In `store.append`: store `context.digest` alongside the journal row (in a nullable `digest` column), and compare-and-set on both `context.expectedBatch` and `context.expectedDigest` (the previous batch's digest, or `null` at batch 0), returning `{conflict: true}` or throwing `ERR_CONCURRENT_WRITE` on mismatch. For pre-0.6.1 rows or checkpoints whose stored digest is `NULL` (`lastBatch > 0`), compare by `context.expectedBatch` only for that write and store `context.digest` on the new row (never keep a `DurableFlow` across transactions while 0.6.0 writers or `NULL` tips remain; a stale write on a `NULL` tip can lock the stream or overwrite the checkpoint).
- In `store.checkpoint`: `context.expectedBatch` and `context.expectedDigest` are the flow's previous checkpoint batch and digest, not the last batch. Never regress below the stored checkpoint; refuse when `context.batch` is below the stored checkpoint or above the last stored batch, when `context.batch > storedCheckpointBatch` has no journal row, OR when the stored digest at `context.batch` (from the journal row for `context.batch`, or the stored checkpoint when `context.batch` equals the stored checkpoint batch) is non-`NULL` and differs from `context.digest`. When the stored digest at `context.batch` is `NULL` (written before 0.6.1), accept by batch number and store `context.digest` on the new checkpoint, keeping journal records above `context.batch`. See [migration](docs/MIGRATION.md#from-060-to-061) for rolling upgrades with 0.6.0 writers, rollbacks to 0.6.0, `NULL`-tip consequences, and repairing a locked stream.

**Opening per user action (small batches).** A host that calls `openFlow` for each action with batches of 1 to 3 events replays every uncheckpointed journal record on open. Pass an identity index with `maxIdentityEntries: 0` and a low `checkpointEvery` (such as `1`) to keep open time flat ([benchmarks](docs/BENCHMARKS.md#open-per-action-with-small-batches-1-to-3-events)).

**Late-arriving events after a gap.** In strict `resumeInspect` and `openFlow`, sequence numbers already declared in `missing` cannot be filled retroactively (`ERR_EVENT_IN_MISSING_RANGE` / `ERR_STALE_EVENT`). When you need true retroactive backfill of late events (and hold the original events without compaction), use `createFlowHistory` (stateful, immutable `revision(0..N)`) or `backfillInspect` (stateless) instead — every revision matches `inspectWindow` over the full merged history byte-for-byte, splits/resolves ranges explicitly, marks events outside prior declared ranges `undeclared: true`, and rolls back atomically on conflicts or limits. In `openFlow`, append late-arriving feed events at new sequence numbers above `lastSeq`, with one rule: **never append a late event of a rule's `require` or `before` step under that step name after an explicit reset**, or it will count as a fresh confirmation of the new cycle and can produce a false `observed`. Record late events from an earlier cycle under a step name outside the rules (for example `'late-signoff'` or `'late-approve'`), or follow them immediately with another explicit reset and fresh confirmations. After a gap between a reset and a trigger, only an explicit reset and fresh confirmations restore `observed` for the new cycle. To pre-check a proposed action before writing, call `inspectWindow` on your stored event list plus the proposed event and declared missing ranges.

### Where the time goes

~~~ts
import {analyzeFlow} from 'open-flow-discovery'

const {time, rework, handoffs} = analyzeFlow([
  {id: 1, stream: 'doc', seq: 1, step: 'edit', actor: 'ana', startedAt: 0, endedAt: 60000},
  {id: 2, stream: 'doc', seq: 2, step: 'review', actor: 'ben', startedAt: 90000, endedAt: 120000},
], {scope: 'doc', complete: true})
// time.active 90000, time.waiting 30000
~~~

With one timestamp per event, `time.status` is `abstained` and the durations are null. When an event is missing or has no end, `time.waiting` is null. Waiting is never guessed.

`rework.total` counts certain returns to a step after another activity. Any earlier missing range can hide an unfinished start of that step, even before the first visible occurrence. Such a return counts toward `rework.possible` even without timestamps. A gap only after the return does not change its classification.

### In a browser

`import {inspectWindow} from 'open-flow-discovery/browser'` has the same functions. No module behind it uses Node.js.

## CLI

Run `node node_modules/open-flow-discovery/cli.js < node_modules/open-flow-discovery/example.json`. The sample deliberately exits 1 for review.

~~~sh
flow-check [--format json|csv|xes|ocel] [--preset NAME] [--policy FILE] [--complete] \
  [--column key=name] [--delimiter ,|;|tab||] [--object-type NAME] [--lifecycle VALUE|all] \
  [--order time|document] [--explain] [--max-output-bytes N] [--max-checks N] < input
~~~

- **JSON (default, or `--format json`):** one JSON object up to 1 MiB with `events`, `policy` and optionally `missing`. Other keys are invalid. Only `--explain`, `--max-output-bytes` and `--max-checks` are allowed with JSON. With `missing`, the CLI runs `inspectWindow`; without it, `inspect` (the 0.3 fields plus `historyFingerprint`).
- **Log formats (`--format csv|xes|ocel`):** strict UTF-8 up to 1 MiB on stdin. The parser API accepts up to 64 MiB. Require at least one `--preset` (repeatable) or `--policy FILE` (JSON up to 1 MiB with `{rules, complete?, version?}`). Preset rules come before file rules; `--complete` overrides the file. Use `--column key=name` (repeatable; overrides specific columns while keeping default aliases for others; keys: `case`, `activity`, `timestamp`, `id`) and `--delimiter` for CSV, `--lifecycle` (repeatable or `all`) for XES, `--object-type` for OCEL, and `--order time|document` for CSV/XES.
- **`--explain`:** wraps the JSON report on stdout as `{report, explanation}` (using `explainReport` for JSON and `explainLog` for logs).
- **Exit codes:** Exit 0 requires at least one case and means all configured rules triggered after their latest resets, with no historical gaps, no unknown checks, no undetermined rules and complete coverage (no missing ranges); stderr stays empty. Exit 1 means review: stdout is unchanged JSON and stderr prints one fixed hint line pointing to the report. Exit 2 means invalid arguments or input, or an exceeded limit; stdout stays empty and stderr names the fixed reason (including line number when known, never echoing input values, flag values or paths).
- **Budgets:** `--max-output-bytes` (default 16 MiB, at most 256 MiB) bounds every byte written to stdout, including the final newline. `--max-checks` (default and maximum 100,000) bounds checks across the whole input. Both apply before any report text exists.

### Large JSONL streaming (`open-flow-discovery/stream`)

For streams larger than the 1 MiB JSON CLI limit, the separate Node-only subpath `open-flow-discovery/stream` (`streamInspect`) and `flow-check-stream` CLI process JSON Lines chunk-by-chunk with atomic checkpoint/resume (never imported by `index.js` or `browser.js`):

~~~sh
flow-check-stream --policy FILE | --preset NAME [--scope NAME] [--complete] \
  [--input FILE] [--output FILE] [--checkpoint FILE] [--checkpoint-every N] \
  [--max-streams N] [--max-identity-entries N] [--only-review]
~~~

Output and checkpoint paths must be distinct from each other and every input, including policy files, redirected input and file streams with a path or descriptor. File output is staged beside the target and renamed on completion. Keep the `.partial` file alongside unfinished checkpointed output for resume. Put missing ranges on their own lines. Each chunk stages at most 16 MiB of check output before writing. Exceeding that limit fails with `ERR_OUTPUT_LIMIT`.

With `policy.scope` (or `--scope`), only that stream is accepted; without it, up to `maxStreams` (1 to `LIMITS.maxStreams`, default 10,000) streams are tracked with an incremental size check before snapshot serialization (`LIMITS.maxStreamStateBytes`, 64 MiB). Checkpoints fsync output and record `inputBytes`/`outputBytes` with 64 KiB tail hashes. Completed output must match the recorded size and tail hash. For a longer unfinished partial, resume verifies the tail at the checkpoint boundary and continues from a copy of that prefix. The original partial and checkpoint remain in place until publication, so another interruption repeats that recovery. A successful fresh run removes any orphaned partial file (exits 0 on clean complete coverage, 1 with `MESSAGES.review` on stderr, 2 on error).

## Limits

Expected O(n log n + rules + evaluated requirements + r log r) time for n events and r missing ranges, with map lookups, plus output. Log inspection and explanation each allow 100,000 expanded references across all cases, counting each entry in tied `ids` and `with` arrays and, for explanations, stale witnesses and pending ties. The evaluation budget is 100,000 requirements per call (each reset step of a rule after the first counts as one additional evaluation). At most 10,000 missing ranges per declared list (counted before merging, so 10,001 copies of one range fail), and at most 10,000 exact ranges per batch result and per snapshot; a snapshot summarizes older ones. The CLI input ceiling is 1 MiB and its output budget defaults to 16 MiB. Hosts must validate identifiers. JSON input assumes unique keys. Measured runtimes and memory are in [benchmarks](docs/BENCHMARKS.md); known limits that remain are the [residual risks](docs/ARCHITECTURE.md#residual-risks).

## Start contributing

Read [AGENTS.md](https://github.com/phil8-li/open-flow-discovery/blob/main/AGENTS.md), [about](docs/ABOUT.md), [handoff](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md), [roadmap](docs/ROADMAP.md) and the [changelog](CHANGELOG.md). See the [API](index.d.ts). [MIT](LICENSE). No third-party code is packed: the core uses plain JavaScript, and the CLI and file store use Node.js built-in modules.
