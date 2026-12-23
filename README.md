# Open Flow Discovery

Check event prerequisites at each occurrence, with revision resets and explicit coverage.

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

## Run locally

Node.js 22.12+ or 24. No accounts, paid APIs, model or runtime dependencies. This is a reference implementation with open work. The private npm flag prevents accidental registry publication.

~~~sh
npm test
node example.mjs
npm pack
~~~

Install the resulting tarball in a separate ESM project with npm install /absolute/path/to/open-flow-discovery-0.4.0.tgz. Import using the package name. No npm registry availability is implied. `node scripts/consumer-check.mjs --tsc <path to tsc>` does this in a temporary project, then runs the example below, the CLI and a strict TypeScript check from there.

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
| `inspect(events, policy)` | Check every trigger against earlier evidence in its cycle. Unchanged output. | FL-01 to FL-04 |
| `inspectWindow(events, policy, {missing, maxChecks})` | inspect with closed ranges `[start, end]` of lost sequence numbers. A check that a lost event could change is `unknown` and names the range in `hidden`. Pending rules split into `untriggered` and `undetermined`. `maxChecks` is 1 to 100,000, as `--max-checks`. | FL-05 |
| `normalizeRanges(ranges)` | Validate, sort and merge adjacent or overlapping ranges. | FL-05 |
| `encodeReport(value, {maxOutputBytes, space})`, `encodedLength(value, {space})` | Exact UTF-8 size of `JSON.stringify(value, null, space)`, measured without building the text. Encode only when it fits. | FL-06 |
| `createSnapshot(policy, {maxIdentityEntries, maxRanges})`, `resumeInspect(snapshot, events, policy, options)`, `policyDigest(policy)` | Versioned JSON snapshot (`snapshotVersion: 2`, reads 1) and a pure resume function. Concatenated checks equal the batch result. | FL-07 |
| `resumeInspect(..., {identityIndex, maxIdentityEntries, maxRanges})` | A replayed id cannot resurrect an approval: it conflicts, or the check is `unknown` and says why. Old missing ranges are summarized with a stated loss of precision, so a snapshot stays bounded. | FL-08 |
| `FlowError`, `LIMITS`, `SNAPSHOT_VERSION` | Errors with a fixed message and a stable `code`. Resource limits. | all |

Types are in [index.d.ts](index.d.ts). The snapshot JSON Schemas are exported as `open-flow-discovery/schema/snapshot-v2.schema.json` and `snapshot-v1.schema.json`. Outputs of the new functions are deeply frozen. The [architecture](docs/ARCHITECTURE.md) gives the exact semantics and the snapshot invariants. Upgrading: [migration](docs/MIGRATION.md).

### Ids across calls

A snapshot holds the latest 1,024 event ids and the highest id it has forgotten. Ids that increase (integers, ULID, UUIDv7) are therefore exact without a limit. For random ids on longer streams, pass a host index:

~~~ts
const index = {
  get: (stream, id) => db.find(stream, id),              // {seq, step} or undefined
  set: (stream, id, record) => db.insert(stream, id, record),
}
resumeInspect(snapshot, events, policy, {identityIndex: index})
~~~

Without it, a check whose approval has an id that could be an old one is `unknown`, never `observed`. Its `identity` field names the event.

## CLI

Run node cli.js < example.json. The sample deliberately exits 1 for review.

~~~sh
flow-check [--max-output-bytes N] [--max-checks N] < input.json
~~~

- The input is one JSON object up to 1 MiB with the keys `events`, `policy` and, optionally, `missing`. Other keys are invalid. With `missing`, the CLI runs inspectWindow. Without it, the CLI runs inspect, and the output is byte-identical to 0.3.
- Exit 0 means all configured rules triggered after their latest resets, with no historical gaps, no unknown checks, no undetermined rules and complete coverage (no missing ranges). Exit 1 means review. Exit 2 means invalid arguments or input, or an exceeded limit.
- `--max-output-bytes` (default 16 MiB, at most 256 MiB) bounds every byte written to stdout, including the final newline. `--max-checks` (default and maximum 100,000) bounds the number of checks. Both apply before any report text exists. When a limit is exceeded, stdout stays empty and stderr names the flag. Flag values are never echoed.

## Limits

Expected O(n log n + rules + evaluated requirements + r log r) time for n events and r missing ranges, with map lookups, plus output. The evaluation budget is 100,000 requirements per call. At most 10,000 missing ranges per declared list (counted before merging, so 10,001 copies of one range fail), and at most 10,000 exact ranges per batch result and per snapshot; a snapshot summarizes older ones. The CLI input ceiling is 1 MiB and its output budget defaults to 16 MiB. Hosts must validate identifiers. JSON input assumes unique keys. Measured runtimes and memory are in [testing](docs/TESTING.md#benchmarks); known limits that remain are the [residual risks](docs/ARCHITECTURE.md#residual-risks).

## Start contributing

Read [AGENTS.md](AGENTS.md), [handoff](docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md) and [roadmap](docs/ROADMAP.md). See the [API](index.d.ts). [MIT](LICENSE). No third-party code is bundled: the package uses only Node.js built-in modules.
