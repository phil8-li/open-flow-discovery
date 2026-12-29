# Open Flow Discovery

Open Flow Discovery checks an event log against rules you write; it does not discover a process or work out the rules for you.

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

**The problem in short.** A review, then an edit, then a publish. The review approved an older version, so it does not count for that publish. This package finds such cases, names the events that count, and says "unknown" when missing data could change the answer.

To see it, clone the [repository](https://github.com/phil8-li/open-flow-discovery) and open `demo/index.html` in a browser, or run `node demo/serve.mjs`. Choose **Simulate an edit** and watch the earlier review stop counting.

**Status (2026-12-25):** Version `0.6.1` reference implementation (unreleased on `main`; `v0.3.0` tagged). The package sets `"private": true` and is not published to npm. A static product site lives under `site/` and the interactive demo lives under `demo/` (staged together by `site/stage.mjs` for planned GitHub Pages canonical `https://phil8-li.github.io/open-flow-discovery/`, pending Pages enablement).

## Run locally

Node.js 22.12+ or 24, or a browser. No accounts, paid APIs, model or runtime dependencies. This is a reference implementation with open work. The private npm flag prevents accidental registry publication.

~~~sh
npm test
node example.mjs
npm pack
~~~

Install the resulting tarball in a separate empty directory with `npm install /absolute/path/to/open-flow-discovery-0.6.1.tgz`, save the snippet below as `first.mjs`, and run `node first.mjs`. No npm registry availability is implied. In the repository, `node scripts/consumer-check.mjs --tsc <path to tsc>` does this in a temporary project, checks the output below, then runs the longer example, the CLI and a strict TypeScript check from there.

~~~js
import {inspect} from 'open-flow-discovery'
const events = [
  {stream: 'doc', id: 1, step: 'review', seq: 0},
  {stream: 'doc', id: 2, step: 'edit', seq: 1},
  {stream: 'doc', id: 3, step: 'publish', seq: 2},
]
const policy = {
  scope: 'doc',
  complete: true,
  rules: [{id: 'publish-check', before: 'publish', require: ['review'], reset: ['edit', 'reopen']}],
}
const {checks} = inspect(events, policy)
console.log(JSON.stringify(checks.map(c => ({rule: c.rule, status: c.status, missing: c.missing, reset: c.reset}))))
~~~

~~~text
[{"rule":"publish-check","status":"gap","missing":["review"],"reset":2}]
~~~

Windows with missing sequences, incremental snapshots and output budgets:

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
| `FlowError`, `LIMITS`, `SNAPSHOT_VERSION` | Errors with a fixed message and a stable `code`. Resource limits. | all |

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

**Late-arriving events after a gap.** Sequence numbers already declared in `missing` cannot be filled retroactively (`ERR_EVENT_IN_MISSING_RANGE` / `ERR_STALE_EVENT`). Append late-arriving feed events at new sequence numbers above `lastSeq`, with one rule: **never append a late event of a rule's `require` or `before` step under that step name after an explicit reset**, or it will count as a fresh confirmation of the new cycle and can produce a false `observed`. Record late events from an earlier cycle under a step name outside the rules (for example `'late-signoff'` or `'late-approve'`), or follow them immediately with another explicit reset and fresh confirmations. After a gap between a reset and a trigger, only an explicit reset and fresh confirmations restore `observed` for the new cycle. To pre-check a proposed action before writing, call `inspectWindow` on your stored event list plus the proposed event and declared missing ranges.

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

Run node cli.js < example.json. The sample deliberately exits 1 for review.

~~~sh
flow-check [--max-output-bytes N] [--max-checks N] < input.json
~~~

- The input is one JSON object up to 1 MiB with the keys `events`, `policy` and, optionally, `missing`. Other keys are invalid. With `missing`, the CLI runs inspectWindow. Without it, the CLI runs inspect, and the output is byte-identical to 0.3.
- Exit 0 means all configured rules triggered after their latest resets, with no historical gaps, no unknown checks, no undetermined rules and complete coverage (no missing ranges); stderr stays empty. Exit 1 means review: stdout is unchanged JSON and stderr prints one fixed hint line pointing to the report. Exit 2 means invalid arguments or input, or an exceeded limit.
- `--max-output-bytes` (default 16 MiB, at most 256 MiB) bounds every byte written to stdout, including the final newline. `--max-checks` (default and maximum 100,000) bounds the number of checks. Both apply before any report text exists. When a limit is exceeded, stdout stays empty and stderr names the flag. Flag values are never echoed.

## Limits

Expected O(n log n + rules + evaluated requirements + r log r) time for n events and r missing ranges, with map lookups, plus output. The evaluation budget is 100,000 requirements per call (each reset step of a rule after the first counts as one additional evaluation). At most 10,000 missing ranges per declared list (counted before merging, so 10,001 copies of one range fail), and at most 10,000 exact ranges per batch result and per snapshot; a snapshot summarizes older ones. The CLI input ceiling is 1 MiB and its output budget defaults to 16 MiB. Hosts must validate identifiers. JSON input assumes unique keys. Measured runtimes and memory are in [benchmarks](docs/BENCHMARKS.md); known limits that remain are the [residual risks](docs/ARCHITECTURE.md#residual-risks).

## Start contributing

Read [AGENTS.md](https://github.com/phil8-li/open-flow-discovery/blob/main/AGENTS.md), [about](docs/ABOUT.md), [handoff](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md), [roadmap](docs/ROADMAP.md) and the [changelog](CHANGELOG.md). See the [API](index.d.ts). [MIT](LICENSE). No third-party code is packed: the core uses plain JavaScript, and the CLI and file store use Node.js built-in modules.
