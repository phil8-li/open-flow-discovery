# Product requirements

## Users and acceptance story

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

An edit follows a successful deployment. No later deployment occurs. Keep the old check, but report the new cycle as pending. One late review cannot repair a past deployment.

## Reference behavior

- **FL-01** Reject conflicting replay, mixed streams and ambiguous sequence numbers. Ignore identical replay even if unrelated metadata differs.

- **FL-02** At each trigger return only earlier evidence in the current cycle. Requirements may occur in either order. Repeated triggers reuse evidence until the declared reset.

- **FL-03** Mark every check unknown for an incomplete window. A reset after the final trigger must keep the historical check and put that rule in untriggered.

- **FL-04** Preserve discover for linear consumers. CLI exit 0 requires full coverage, every current trigger and no historical gaps. Return 1 for review and 2 for invalid input.

## Milestones 05 to 07

Status: implemented, tested and merged (version 0.4.0, pull request 1). Not released.

### FL-05 | Coverage intervals

Add a separate inspectWindow API with closed sequence ranges for missing coverage. Do not alter inspect.

Acceptance test — A gap that could hide a reset forces unknown. A later explicit reset with all fresh evidence restores confidence for the new cycle only. Test adjacent, overlapping and invalid ranges.

Delivered behavior:

- `inspectWindow(events, policy, {missing, maxChecks})`. `missing` lists closed ranges `[start, end]` of sequence numbers whose events are lost. Outside those ranges, coverage is complete. inspect and discover are unchanged.
- A check is `unknown` when a lost event could change any field of it: the reset witness, an evidence witness, the missing list or the status. Its `hidden` field names the latest such range, clipped to the check. For a rule with a reset, that is any lost sequence after the latest observed reset and before the trigger. So a gap that could hide a reset makes every later trigger of the cycle unknown, until an explicit reset after the gap starts a new, fully covered cycle. Earlier checks stay unknown.
- `untriggered` lists rules that are pending in every completion of the gaps. `undetermined` lists rules that a lost trigger or reset could flip.
- Ranges are merged when they overlap or touch. A range must be a pair of safe integers with `0 <= start <= end`. At most 10,000 ranges are accepted per declared list, counted before merging (`range limit`). An observed event inside a missing range is rejected (`event inside missing range`): a sequence number with an observed event is not lost.

### FL-06 | Bounded output

Introduce explicit maximum encoded bytes and checkpoint limits for the CLI before materializing large reports.

Acceptance test — A 1 MiB input that repeats a long identifier must fail deterministically without partial JSON when the output budget is exceeded.

Delivered behavior:

- CLI flags `--max-output-bytes N` (default 16 MiB, at most 256 MiB, counts the final newline) and `--max-checks N` (default and at most 100,000). API options with the same ranges: `maxChecks` (1 to 100,000) on inspectWindow and resumeInspect, `maxOutputBytes` (0 to 256 MiB) on `encodeReport`.
- The check limit stops evaluation before a larger report exists. The byte budget is checked by an exact size measurement that builds no output text and stops at the first value over the budget; a string longer than the remaining budget fails before it is scanned. Only a report that fits is serialized.
- When a limit is exceeded, the CLI exits 2, writes nothing to stdout and writes a fixed message to stderr. The 1 MiB input ceiling and the exit codes stay.

### FL-07 | Incremental replay

Define a versioned snapshot and pure resume function carrying last sequence, per-rule state and coverage.

Acceptance test — Split each example at every boundary. Combined checks must equal batch output. Reject wrong policy versions and cross-stream snapshots.

Delivered behavior:

- `createSnapshot(policy)` and `resumeInspect(snapshot, events, policy, options)`. The snapshot is plain JSON with `snapshotVersion: 1`, the stream, the policy version and SHA-256 digest, `lastSeq`, the last event, the latest relevant event per rule and the merged missing ranges.
- The concatenated checks of any split equal the batch checks of inspectWindow; the final untriggered, undetermined and coverage are equal too, and the final snapshot does not depend on the split.
- Rejected: a wrong snapshot version, a wrong policy version or digest, a snapshot of another stream, events at or below `lastSeq` that the snapshot cannot prove identical, ranges that would change already emitted checks, and malformed snapshots. An exact replay of a retained event is a no-op. A conflict with a retained event fails with the same message and precedence as the batch.

## Milestone 08

Status: implemented and tested on a review branch.

### FL-08 | Replay cannot resurrect an approval, and snapshots stay bounded

A replayed approval from before an edit must never count after it, however the stream is split into calls. A snapshot must stay small on a long stream with many gaps, and must say what it no longer knows.

Acceptance test — One complete stream, review required before publish, reset on edit, events `(review, 1), (review, 2), (edit, 3), (review, 1), (publish, 4)`. The batch rejects the repeated id. No split may report `observed`. A stream with 100,000 single-sequence gaps resumes within a fixed snapshot size, and every check equals the exact answer.

Delivered behavior:

- Reuse of an id that the snapshot or the host index holds fails with `conflicting replay`, as in the batch. An exact retry is a no-op.
- The identity window is bounded (`maxIdentityEntries`). An id that may be a forgotten one makes the checks that rely on it `unknown`, with the witness and the reason. Ids above every forgotten id stay exact.
- `identityIndex` makes identity exact without a bound.
- `maxRanges` bounds the exact missing ranges in a snapshot. Older ones become envelopes with exact counts and `precisionLoss: true`. No check or pending rule changes.
- Snapshot v1 is read, with an unknown id history. Corrupted snapshots and policy mismatches are rejected as before.

## Non-functional requirements

- Deterministic output for the same ordered JSON inputs. Reject invalid boundaries before returning results. Never change caller data.
- Core code must work offline in an unrelated Node project. No shell, server or framework should be needed to consume the API.
- Distinguish incomplete evidence from a verified success. No output authorizes a real-world action.
- Keep documented public contracts compatible. Specify migration behavior and old fixtures before introducing incompatible schema changes.
- Publish benchmark input sizes, runtime, environment, memory observations and limitations before making performance claims.

## Requirement-to-test matrix

Test names are exact. `index.test.js` holds the original 0.3 tests, unchanged. `fixtures/` holds the hand-computed positive and negative cases.

| ID | Status | Tests |
| --- | --- | --- |
| FL-01 | Regression pass | index.test.js: reject mixed streams, ambiguous order and conflicting replays; replay is idempotent and payloads are not copied. tests/hardening.test.js: differential: inspect and discover equal 0.3.0 on random valid and invalid inputs. Fixtures negative/11 to 13, positive/10. tests/snapshot.test.js: rejects regressive sequence numbers; an exact replay is idempotent |
| FL-02 | Regression pass | index.test.js: parallel prerequisites and reset per occurrence; a later review never retroactively fixes a gap; rules sharing a trigger can have independent reset boundaries; compare all short histories with an independent reverse scan. Fixture positive/04 |
| FL-03 | Regression pass | index.test.js: incomplete coverage never passes even with evidence; reset after last checkpoint leaves the current cycle pending; no checkpoint is distinct from a successful check. Fixtures positive/03, positive/12 |
| FL-04 | Regression pass | index.test.js: sort, deduplicate and distinguish incomplete coverage; identify unexpected steps and rework; CLI has separate success, review, and invalid outcomes. tests/output.test.js: CLI: without missing ranges the output is byte-identical to the 0.3 CLI; CLI: fixtures give their documented exit codes and reports; unknown input keys fail |
| FL-05 | Regression pass | tests/window.test.js: FL-05 regression: inspect cannot express lost sequences, inspectWindow can; FL-05 positive fixtures match their hand-computed reports; FL-05 negative fixtures fail with their documented message; a gap that could hide a reset forces unknown; an explicit reset restores the new cycle only; reset after the last checkpoint: untriggered with full coverage, undetermined with a later gap; adjacent, overlapping, nested and duplicate ranges merge deterministically; property: normalizeRanges equals a brute-force set of sequence numbers; invalid ranges and options are rejected before any result; an observed event inside a declared missing range is rejected at every position; without ranges, inspectWindow equals inspect on every fixture and random history; oracle: statuses, hidden ranges and pending rules match every completion of the gaps; maxChecks fails the call before a larger report exists; inspectWindow output is deeply frozen and frozen inputs are accepted unchanged; the range limit counts the declared ranges before merging, and the merged result too; strict policy validation reports rule errors before a blank scope, as inspect does; maxChecks above LIMITS.maxChecks is rejected, as the CLI flag is |
| FL-06 | Regression pass | tests/output.test.js: FL-06 acceptance: a 1 MiB input repeating a long identifier fails with exit 2 and no stdout; CLI: --max-checks fails before any report is built; CLI: the output budget is exact and counts the final newline; CLI: flags are validated and never echoed; CLI: the input ceiling stays 1 MiB; oracle: utf8Length equals Buffer.byteLength on random strings with surrogates; oracle: encodedLength equals the UTF-8 size of JSON.stringify for random JSON values; encodeReport returns JSON.stringify exactly within budget and fails one byte below; encodeReport stops measuring early: a huge report is never serialized; encodeReport and encodedLength reject values JSON cannot represent exactly; encode options are validated; encodeReport rejects a string that cannot fit without scanning it; property: encodeReport fits at exactly its encoded size and fails one byte below |
| FL-07 | Regression pass | tests/snapshot.test.js: FL-07 acceptance: every fixture split at every boundary equals the batch report; streaming one event at a time through a stored text snapshot equals the batch report; property: random histories with replays and gaps equal the batch at every split; golden v2 snapshots stay byte-stable, and an empty resume changes nothing; policyDigest is the SHA-256 of the RFC 8785 canonical policy and ignores key order; rejects a wrong snapshot version; rejects a wrong policy version and a changed policy digest; rejects cross-stream snapshots and cross-stream events; rejects regressive sequence numbers; an exact replay is idempotent; stale ranges are rejected; re-declared carried ranges and future ranges are accepted; malformed snapshots are rejected; the schema catches the structural cases; negative fixtures fail the same way through one resume; snapshot APIs: outputs are deeply frozen, frozen inputs work, maxChecks applies per call; snapshot checks run in order: format, version, then the exact key set; a resume reports conflicts with retained events with the batch message and precedence; property: a resume fails as the batch does, unless it must report a stale event |
| FL-08 | Implemented, pending review | tests/identity.test.js: FL-08 Gate 1: a review replayed after an edit is never observed, at every split and window; outside the horizon a check is unknown and names the unverified witness and its role; an exact delivery retry is idempotent; the same id elsewhere conflicts; order and expiry are explicit; property: no window, chunking or id scheme turns a reused id into an observed check; property: with a host index, every chunking equals the batch, errors included; increasing ids stay exact without a window or an index; the window is bounded, and changing its size never restores certainty; identity index: only events of a stored snapshot are written, once, and never on failure; identity index: attached late it cannot prove an id new, unless the host attests it is complete; identity index: a backfill that kept the last event of each id cannot confirm a replay; identity index: a record that disagrees is a conflict, even for a provably new id; an unverified reset does not make a pending rule certain when an earlier trigger could be lost; identity index: events accepted while it was detached leave a hole that it cannot vouch for; an event the snapshot never accepted is out of order, even when the index has a record of it; identity index: a failing or malformed adapter gives a fixed error without its text; v1 snapshots resume with an unknown id history: nothing is observed until ids are verified; FL-08: 100,000 single-sequence gaps resume within fixed bytes, and every check stays exact; property: compaction never changes a check, and envelopes match a brute-force count at any split; ranges that still matter are never compacted, and a compacted range cannot be declared again; corrupted v2 snapshots are rejected; the schema catches the structural cases; property: a snapshot with one changed or dropped value never crashes the resume or leaks text |
| Cross-cutting | Pass | tests/hardening.test.js: no API writes to deep-frozen inputs; a polluted Object.prototype cannot supply fields; errors never contain caller identifiers or source text; unexpected exceptions from hostile objects become a fixed message; sparse arrays are rejected instead of leaking undefined steps; every failure is a FlowError with a stable code; messages cannot be forged; a polluted prototype cannot fill holes in caller arrays; negative zero is normalized to 0 in every output. Installed consumer: scripts/consumer-check.mjs |
