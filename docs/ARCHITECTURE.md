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
| `src/identity.js` | The bounded memory of accepted ids in a snapshot, and the host identity index. |
| `src/compact.js` | The bounded summary of old missing ranges in a snapshot. |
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

- `policyDigest` is `sha256:` and the hex SHA-256 of the RFC 8785 (JCS) canonical JSON of `{complete, rules: [{before, id, require, reset}], scope, version}`, with an absent reset or version as null. Rule order is part of the policy because it orders checks and untriggered. The canonical text is independently reproducible with `canonicalize@5.1.0` (see the reuse assessment).
- `rules` holds, per rule and in policy order, the latest trigger, the latest reset (null for a rule without one) and the latest event of each required step. This is all the forward scan needs.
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

## Residual risks

Known limits, each tested or measured where noted. Only risk 2 changes a report for valid input, and only to `unknown` with a reason. It also lets a resume accept input that the batch rejects, with the same doubt stated.

1. **Untested environments.** Verified on macOS arm64 with Node.js 26.8.2 only. Node.js 22 and 24 and Ubuntu run only in CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)), which has not run for this branch yet. Windows is not run. Browsers are unsupported (`node:crypto`).
2. **The identity horizon.** With random ids, more than `maxIdentityEntries` events and no index, later checks are `unknown`. This is safe and not useful: use an index or increasing ids. A `complete: true` attestation, like a snapshot itself, is trusted; a host that attests an incomplete index, or loses records of an index, can hide a conflict.
3. **Errors for events a snapshot no longer holds.** Conflicts with held events fail with the batch message and precedence. An event at or below `lastSeq` that is not held fails with `stale event` or `expired event`, where the batch could report another error or accept a new event in a gap. Every such call still fails.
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
| stale range | ERR_STALE_RANGE | identity index | ERR_IDENTITY_INDEX |
| expired event | ERR_EXPIRED_EVENT | | |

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
