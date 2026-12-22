# Architecture

## Contract

[Declarations](../index.d.ts) describe input and output fields. The pure entry point is [index.js](../index.js). Start with [the runnable consumer](../example.mjs).

discover(events, options) compares a linear path. inspect(events, policy) sorts one stream, deduplicates exact replays, and indexes rules by trigger. A forward scan tracks the most recent prerequisite and reset. Checks describe history. untriggered lists each rule with no checkpoint since its own latest reset. Unknown coverage cannot yield a passing CLI status.

Expected O(n log n + rules + evaluated requirements + r log r) time for n events and r missing ranges, with map lookups, plus output. The evaluation budget is 100,000 requirements per call. At most 10,000 missing ranges are accepted per declared list (counted before merging), per merged call result and per snapshot. The CLI input ceiling is 1 MiB and its output budget defaults to 16 MiB. Hosts must validate identifiers. JSON input assumes unique keys.

## Modules

| File | Role |
| --- | --- |
| `index.js` | Public exports only. |
| `src/input.js` | Predicates, own-property reads, `normalize` (validate, deduplicate, sort, optionally together with the events a snapshot retains), `compilePolicy`, `deepFreeze`. |
| `src/engine.js` | The forward scan shared by every entry point, and the pending-rule computation. |
| `src/inspect.js` | `discover` and `inspect` (0.3 contracts). |
| `src/ranges.js` | Range validation, merging and binary-search queries. |
| `src/window.js` | `inspectWindow`, `normalizeRanges`, option parsing. |
| `src/encode.js` | Exact encoded-size measurement and `encodeReport`. |
| `src/snapshot.js` | Snapshot format, validation, `createSnapshot`, `resumeInspect`, `policyDigest`. |
| `src/cli-core.js` | The CLI as a pure function: flags and input bytes in, exit code and output text out. |
| `src/errors.js`, `src/limits.js` | `FlowError` with fixed messages, and the resource limits. |
| `cli.js` | Reads stdin up to the ceiling, calls `runCli`, writes once. |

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

**Snapshot v1.** Plain JSON, schema in [schema/snapshot-v1.schema.json](../schema/snapshot-v1.schema.json):

~~~json
{
  "format": "open-flow-discovery/snapshot",
  "snapshotVersion": 1,
  "stream": "build-7",
  "policyVersion": null,
  "policyDigest": "sha256:fa5c12e0ed73304828b0b29698efd427d6d4c9149b820d904b674e17390d1cfe",
  "lastSeq": 6,
  "last": {"id": 6, "step": "deploy", "seq": 6},
  "rules": [{"rule": "release", "trigger": {"id": 6, "seq": 6}, "reset": {"id": 4, "seq": 4},
             "require": [{"id": 5, "seq": 5}, {"id": 1, "seq": 1}]}],
  "coverage": {"missing": []}
}
~~~

- `policyDigest` is `sha256:` and the hex SHA-256 of the RFC 8785 (JCS) canonical JSON of `{complete, rules: [{before, id, require, reset}], scope, version}`, with an absent reset or version as null. Rule order is part of the policy because it orders checks and untriggered. The canonical text is independently reproducible with `canonicalize@5.1.0` (see the reuse assessment).
- `rules` holds, per rule and in policy order, the latest trigger, the latest reset (null for a rule without one) and the latest event of each required step. This is all the forward scan needs.
- `coverage.missing` carries all merged missing ranges, so the final report's coverage equals the batch.

**Invariants checked on resume** (beyond the schema), in this order: the snapshot is a plain object whose own `format` is `open-flow-discovery/snapshot`, else `invalid snapshot` (an object that is not a snapshot at all); `snapshotVersion` is 1, else `snapshot version` (checked before the key set, so a later version with new keys reports its version); the key set is exact; then stream, policy version and digest match, in that order. Then every field: nested key sets are exact; `lastSeq` and `last` agree; no reference is after `lastSeq` or inside a missing range; one event per sequence number and per id; rules that share a step agree on its latest event; the last event is the latest event of its own step; ranges are canonical (sorted, merged, not adjacent); array elements are own elements. Any failure is `invalid snapshot`, except `snapshot version` and the three named mismatches. A `-0` in a stored snapshot is read as `0`.

**Resume rules.** Events are normalized together with what the snapshot retains (the last event and the latest event of each policy step), exactly as if the retained events were the earlier events of one batch. So `invalid stream`, `conflicting replay` and `ambiguous sequence` against retained events are reported with the same message and precedence as inspectWindow on the whole stream, before `stale event` and `event inside missing range`. Then:

| Event | Result |
| --- | --- |
| seq > lastSeq, new id | processed |
| seq > lastSeq, id of a retained event | `conflicting replay` |
| seq ≤ lastSeq, identical to a retained event | skipped (idempotent replay) |
| seq ≤ lastSeq, id of a retained event with another seq or step | `conflicting replay` |
| seq ≤ lastSeq, another id at a retained seq | `ambiguous sequence` |
| seq ≤ lastSeq, not retained | `stale event` (it cannot be proven identical) |

A declared range may only add lost sequence numbers after `lastSeq`. The part at or below `lastSeq` must already be carried, else `stale range`: emitted checks are never revised. Re-declaring a carried range is accepted. A range may be declared before its events would arrive; an event that later falls inside it is rejected.

**Equivalence.** For a valid batch split anywhere into chunks, with each range declared no later than the chunk that holds the first event after it, the concatenated checks, the final untriggered, undetermined, coverage and complete equal inspectWindow on the whole batch, and the final snapshot is identical. The evaluation budget and `maxChecks` apply per call.

**Limitation.** Id uniqueness across calls is checked only against retained events. A batch rejects an old id reused at a new sequence number; a resume accepts it when the old event is no longer retained. Hosts that need global id uniqueness must enforce it. Carried ranges count toward the 10,000-range limit for the life of the snapshot. Both are listed under [residual risks](#residual-risks).

## Residual risks

Known limits that remain after the adversarial review of 0.4.0, each tested or measured where noted. No risk changes a report for valid input. Only risk 2 lets a resume accept input that the batch rejects.

1. **Untested environments.** Verified on macOS arm64 with Node.js 26.8.2 only. Node.js 22 and 24 and Ubuntu run only in CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)), which has not run for this branch yet. Windows is not run. Browsers are unsupported (`node:crypto`).
2. **Cross-call identity (FL-08).** A resume detects id reuse only against retained events (`documented limitation: id reuse across calls is detected only against retained events`), and carried missing ranges count toward the 10,000-range limit for the life of a snapshot.
3. **Errors for events a snapshot no longer holds.** Conflicts with retained events now fail with the batch message and precedence (`a resume reports conflicts with retained events with the batch message and precedence`; property-tested over 3,000 random continuations). An event at or below `lastSeq` that the snapshot does not retain fails with `stale event`, where the batch could report `conflicting replay` or `ambiguous sequence`, or accept a new event in a gap. Every such call still fails.
4. **Unstable getters in `encodeReport`.** A getter or Proxy that returns a larger value on the second read is caught by the length check after `JSON.stringify` (`invalid report`), so no text over the budget is returned. `JSON.stringify` has then built that text once; its size is proportional to what the getter itself returns (at most six bytes per UTF-16 code unit, for `\u00XX` escapes). Pass plain data (for example the frozen reports of this package, or `JSON.parse` output) when the source is not trusted.
5. **The range limit counts declared ranges.** More than 10,000 declared ranges fail with `range limit` even when they would merge to fewer, so a merge never sorts an unbounded list. `normalizeRanges` has the same limit; a host with more raw ranges must merge them first (for example with `drange`, see the reuse assessment).

## Errors

Every failure is a `FlowError` (`instanceof Error`) with a fixed `message` and a stable `code`. The 0.3 messages are unchanged. A public entry point turns any other exception (a throwing getter, a revoked proxy, a stack overflow on hostile nesting) into `invalid input` or `invalid report`.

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
| stale range | ERR_STALE_RANGE | | |

## Reuse assessment

Checked on 2026-12-22 with `npm view <package> version license homepage time.modified --json` against the public npm registry. "Published" is the publish time of the listed version. Out-of-tree experiments ran in a temporary project outside this repository; nothing from them ships.

| Project | Version, license | Published, runtime deps | Fit with the acceptance case | Decision |
| --- | --- | --- | --- | --- |
| [pm4js](https://github.com/pm4js/pm4js-core#readme) | 0.0.38, BSD-3-Clause | 2023-10-20, 4 (retus, xmldom, xmlserializer, sql.js); 15.5 MB unpacked | Discovers process models and checks conformance (token replay, alignments) across logs. It would need a hand-built model per rule and returns fitness, not "deployment 6 lacks a fresh review", and it has no lost-range or resume notion. Not run. | Not adopted. Prefer it to learn models across logs. This tool evaluates explicit rules in one window and supplies event witnesses. It does not learn policy. |
| [xstate](https://github.com/statelyai/xstate/tree/main/packages/core#readme) | 5.33.5, MIT | 2026-12-06, 0; 2.3 MB | Actor state machines with persisted snapshots. One machine per rule could track a cycle, but snapshots are not bound to a policy digest, and lost ranges, idempotent replay and per-occurrence witnesses would be ours anyway. Not run. | Not adopted. Same idea of a versioned, validated restore point. |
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
| [@noble/hashes](https://paulmillr.com/noble/) | 2.5.1, MIT | 2026-12-18, 0 | Portable pure-JS SHA-256. | Not adopted; the core uses `node:crypto`. The choice for a future browser build. |
| [commander](https://github.com/tj/commander.js#readme) | 15.1.0, MIT | 2026-11-07, 0 | CLI parsing. | Not adopted; `node:util` `parseArgs` covers two flags. |
| [deep-freeze-strict](https://github.com/jsdf/deep-freeze) | 1.1.1, public domain | 2015-02-23, 0 | Recursive freeze. | Not adopted; a 10-line iterative, cycle-safe version is used. |

Reused proven components are Node.js built-ins: `node:crypto` (SHA-256), `node:util` `parseArgs`, `node:test` and `node:assert`. The package has no runtime or development dependencies and bundles no third-party code, so no third-party license notice is required. CI installs TypeScript 5.8.3 (Apache-2.0) in a temporary consumer project only, and uses the GitHub actions `actions/checkout` v7.0.1 and `actions/setup-node` v7.2.0 (MIT); none of them ship.

## Trust boundary

Accept plain JSON from a caller that has authorized the input and chosen its revision. Never resolve network locations or assume an ID is proof of access. Scope equality is an integrity check only. The host owns permissions, persistence, evidence collection, human decisions and redaction. Keep source text and identifiers out of errors. Fail the whole call on invalid input. New adapters must live behind optional entry points and pass the core tests without their dependencies.

Fields and array elements are read as own properties, so a polluted `Object.prototype` or `Array.prototype` cannot supply a reset, step, stream, scope, version, option or a hole in a caller array or snapshot. A snapshot is caller data too: it is validated completely on every resume, and its policy digest is an integrity check, not a signature. The CLI takes limits from flags only; the input JSON cannot raise them. Outputs of the new functions are deeply frozen and never alias caller objects.

## Migration from 0.3 to 0.4

- **No change** for valid input to `inspect`, `discover` and the CLI without `missing`: same outputs, same messages, same exit codes. The differential test compares 40,000 random calls with the 0.3.0 code.
- **Invalid input that used to escape as a TypeError** (null event, missing policy, null rule) now fails with a `FlowError` and a fixed message. Inherited fields are ignored, so an object whose fields live only on its prototype is now invalid. Sparse `require` and `expected` arrays, which 0.3 accepted and reported as `undefined` steps, are rejected, also when a polluted prototype defines the missing index; so are holes in events and rules. A `-0` sequence number is accepted as `0`.
- **Errors** are `FlowError` instances: `instanceof Error` still holds, `name` is `FlowError`, and `code` is new.
- **CLI input** with keys other than `events`, `policy` and `missing` exits 2, so a misspelled `missing` cannot pass silently. A report larger than 16 MiB now exits 2 with empty stdout; raise `--max-output-bytes` (up to 256 MiB) to keep it.
- **New APIs validate their options strictly**: `maxChecks` is an integer from 1 to 100,000 (as `--max-checks`), and a declared range list holds at most 10,000 ranges before merging.
- **New**: `inspectWindow`, `normalizeRanges`, `encodeReport`, `encodedLength`, `createSnapshot`, `resumeInspect`, `policyDigest`, `FlowError`, `LIMITS`, `SNAPSHOT_VERSION`, the optional policy `version`, the CLI `missing` key and flags, and the `./schema/snapshot-v1.schema.json` export. Snapshot v1 is the first snapshot format; a future v2 must keep rejecting or reading v1 deterministically, and the golden v1 fixtures in `fixtures/snapshots/` guard that.
