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

Status: implemented, tested and merged (version 0.5.0; GitHub Actions CI passed on `ubuntu-latest` at `9efe062` on 2026-12-23).

### FL-08 | Replay cannot resurrect an approval, and snapshots stay bounded

A replayed approval from before an edit must never count after it, however the stream is split into calls. A snapshot must stay small on a long stream with many gaps, and must say what it no longer knows.

Acceptance test — One complete stream, review required before publish, reset on edit, events `(review, 1), (review, 2), (edit, 3), (review, 1), (publish, 4)`. The batch rejects the repeated id. No split may report `observed`. A stream with 100,000 single-sequence gaps resumes within a fixed snapshot size, and every check equals the exact answer.

Delivered behavior:

- Reuse of an id that the snapshot or the host index holds fails with `conflicting replay`, as in the batch. An exact retry is a no-op.
- The identity window is bounded (`maxIdentityEntries`). An id that may be a forgotten one makes the checks that rely on it `unknown`, with the witness and the reason. Ids above every forgotten id stay exact.
- `identityIndex` makes identity exact without a bound.
- `maxRanges` bounds the exact missing ranges in a snapshot. Older ones become envelopes with exact counts and `precisionLoss: true`. No check or pending rule changes.
- Snapshot v1 is read, with an unknown id history. Corrupted snapshots and policy mismatches are rejected as before.

## Milestones 09 to 12

Status: implemented, tested and merged (version 0.5.0; GitHub Actions CI passed on `ubuntu-latest` at `9efe062` on 2026-12-23). FL-11 demo accessibility reviewed and fixed in 0.6.0.

### FL-09 | Durable recovery

A process that stops at any moment must continue as if it had not stopped.

Acceptance test — Inject a crash before, after and inside every write, and every pair of such crashes. With batches delivered again, state and reports equal the uninterrupted run. 1,000,000 events run in bounded memory, disk and snapshot size.

Delivered behavior: `openFlow` with a host store (`load`, `append`, `checkpoint`), a memory store and a file store. One report per batch number, also after a crash. Damaged, foreign or incomplete storage is refused.

### FL-10 | Process diagnostics

Show repeated handoffs, skipped steps, rework, and waiting against active time, without guessing.

Acceptance test — Hand-computed example. A history with single timestamps gives no durations and says why. Idle time is never called waiting while a lost or unfinished event could explain it. Correlations are labeled as hypotheses.

Delivered behavior: `analyzeFlow` with denominators, witnesses, uncertainty counts and explicit abstention.

### FL-11 | Replay demo

A person without knowledge of the API must see why an earlier review stopped counting.

Acceptance test — "Simulate an edit" changes the result live, names the review and the edit, and offers the next action. Empty, loading, failure, partial, success and recovery states exist. Usable with a keyboard and on a 390 px screen, no meaning by color alone, works from disk without a network.

Delivered behavior: `demo/index.html` in the repository, also through `node demo/serve.mjs`.

### FL-12 | Versions of rules and state

Compare two versions of a policy on the same history, return to an earlier one, and refuse state that belongs to another.

Acceptance test — Every check of both versions appears exactly once in a comparison. A rollback with replay equals a run that never changed the policy. The API runs in a browser without Node.js modules.

Delivered behavior: `comparePolicies`, `rollbackTo`, and the browser entry. The Node.js API and the CLI are unchanged.

## Milestone 13

Status: implemented in 0.6.0 and merged with host-review fixes in 0.6.1 (pull request #5).

### FL-13 | Asynchronous exact identity index

Add an optional asynchronous exact identity index for remote hosts in `openFlow` while preserving byte-identical synchronous behavior.

Acceptance test — Follow `getMany` once -> decide -> journal -> `commit` -> checkpoint; journal `getMany` answers so recovery verifies earlier confirmed anchors in at most one `getMany` before committing and replays pending batches into the index idempotently without re-querying recorded batch answers; detect conflicts deterministically regardless of `getMany` order; reject missing, extra, duplicated or malformed answers without recording anything; enforce CAS/conditional-put so at most one of two concurrent writers at one sequence wins and the loser gets a stable error code and can reopen; pass the full FL-09 crash matrix across store and index writes, timeout after commit, rejected/never-settling promises, batch parity at all small splits, and the `review,review,edit,review,publish` (ids `1,2,3,1,4`) stream split after edit.

Delivered behavior: `openFlow` options `asyncIdentityIndex`, `indexTimeoutMs`, `signal` (and `signal` on `flow.append`), `createMemoryAsyncIdentityIndex()`, CAS batch context on `FlowStore.append`/`checkpoint` (enforced by `createMemoryStore()`), and `ERR_CONCURRENT_WRITE`.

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
| FL-08 | Regression pass | tests/identity.test.js: FL-08 Gate 1: a review replayed after an edit is never observed, at every split and window; outside the horizon a check is unknown and names the unverified witness and its role; an exact delivery retry is idempotent; the same id elsewhere conflicts; order and expiry are explicit; property: no window, chunking or id scheme turns a reused id into an observed check; property: with a host index, every chunking equals the batch, errors included; increasing ids stay exact without a window or an index; the window is bounded, and changing its size never restores certainty; identity index: only events of a stored snapshot are written, once, and never on failure; identity index: attached late it cannot prove an id new, unless the host attests it is complete; identity index: a backfill that kept the last event of each id cannot confirm a replay; identity index: a record that disagrees is a conflict, even for a provably new id; an unverified reset does not make a pending rule certain when an earlier trigger could be lost; identity index: events accepted while it was detached leave a hole that it cannot vouch for; an event the snapshot never accepted is out of order, even when the index has a record of it; identity index: a failing or malformed adapter gives a fixed error without its text; v1 snapshots resume with an unknown id history: nothing is observed until ids are verified; FL-08: 100,000 single-sequence gaps resume within fixed bytes, and every check stays exact; property: compaction never changes a check, and envelopes match a brute-force count at any split; ranges that still matter are never compacted, and a compacted range cannot be declared again; corrupted v2 snapshots are rejected; the schema catches the structural cases; property: a snapshot with one changed or dropped value never crashes the resume or leaks text |
| FL-09 | Regression pass | tests/durable.test.js: FL-09: a crash before, after or inside any write, and any two crashes, equal the uninterrupted run; a crash loop makes no wrong progress: ten crashes in a row, then recovery; redelivery of older batches after a crash changes no check and no state; with random ids, a small window and a host index, recovery is exact and still rejects a replayed approval; an index that is attached, filled or detached later does not change a recorded report; append reads the events at once; a retry in another order or with duplicates is the same batch; the same batch again returns its report; a rejected batch is not recorded; calls are serialized; damaged or foreign storage is refused, never repaired by guessing; a failed write stops the flow until it is opened again; a write that fails on a living store does not lead to a second record for the same batch; openFlow validates its options before it touches the store; the memory store and the file store give the same flow; no stream name reaches the file system; file store: a process killed with SIGKILL around any write recovers to the uninterrupted result; long run: 100,000 events keep the journal and the checkpoint within a fixed size; append validates event id and step before digesting or matching last batch; openFlow rejects sealed checkpoints and journal records with malformed headers, keys, last, or bodies; file store rejects invalid length prefixes without mutating the journal file; store write context is pinned for append and checkpoint; createMemoryStore refuses unstored or conflicting checkpoints; host recipe: transactional SQL-like store rollback, late-arriving events after a gap, and pre-check equivalence; two concurrent writers without async index: one wins, loser gets ERR_CONCURRENT_WRITE and can reopen; createMemoryStore restores a saved stream using two-argument checkpoint and append calls; outer transaction rollback: stale flow object never causes false observed on retry (H1) or next append (H2); confirmLastInStore verifies full committed state on retry across checkpoints, earlier batches and content digests; createMemoryStore.checkpoint refuses two-argument regression, missing journal rows, and conflicting pre-0.6.1 content; host recipe: pre-0.6.1 streams without digests upgrade cleanly on first append or checkpoint; host recipe: late signoff, approve and change events before and after an explicit reset; stateDigest covers report and identity: rolled-back history ending in same snapshot refuses retry and stale checkpoint; confirmLastInStore, openFlow and createMemoryStore remaining guards: policy, limits, later batch, holes, pre-checkpoint records, 2-arg checkpoint and reopen digest. scripts/bench.mjs: durable-1m-events, durable-1m-events-restart-every-7-batches, open-per-action-20k-tuned-sync, open-per-action-600-defaults-sync |
| FL-10 | Regression pass | tests/process.test.js: FL-10: handoffs, skipped steps, rework, active and waiting time with denominators and witnesses; FL-10 abstains when timestamps cannot tell waiting from active work; one piece of unseen work anywhere leaves all idle time unattributed; start and end events of one piece of work are one activity; parallel work is not counted twice; a skipped step says whether it was done earlier and whether missing events could contain it; parallel work on one step is not rework; work that never ended leaves it open; handoffs across missing events are counted as uncertain and never support a hypothesis; possible returns count in neither handoff-rework group; property: every partial handoff-rework hypothesis has a supporting completion; property: skipped steps match a direct count, and long paths stay fast; correlations are labeled hypotheses, carry both groups, and need three cases on each side; property: active, waiting and unattributed time match a millisecond-by-millisecond count; invalid timing, actors and options fail with fixed messages; output is frozen and input untouched; rework uses every known bound: partial overlap is parallel, unstarted pieces are possible; transitions, handoffs and skipped steps touching an unpaired end with missing earlier events are uncertain; completion oracle; measureTime computes overlap without losing safe-integer precision when total work exceeds MAX_SAFE_INTEGER; lost interval event before a timed repeat makes rework possible; interval and mixed completion oracle; rework safety guards: incomplete untimed window, straddling gaps, gap before repeat, and later unpaired end |
| FL-11 | Regression pass (demo a11y reviewed in 0.6.0) | tests/browser.test.js: the demo bundle is current and gives the same results as the package without any Node.js global; the demo refers only to its own files and to symbols that exist; the demo server serves its folder on this computer only, with a strict content policy. scripts/browser-check.mjs: axe, keyboard, focus, announcements, words for uncertainty, invalid files, 390 and 320 px, errors and requests; passed in headless Chromium 138 and WebKit 18.5 on macOS and Linux, and in Firefox 139 on Linux. Native Safari and assistive technology not tested, see [testing](TESTING.md#demo-in-browsers) |
| FL-12 | Regression pass | tests/policies.test.js: FL-12: two versions on one history list every changed outcome, by rule and trigger; policies of different scopes are not comparable, and invalid input fails as inspectWindow does; property: a comparison accounts for every check of both sides exactly once; rollback continues from the latest state of that policy and refuses every other state. tests/browser.test.js: the browser entry has the whole API and reaches no Node.js module or global; sha256 equals node:crypto for every block boundary, Unicode and lone surrogates |
| FL-13 | Merged in 0.6.1 | tests/async-identity.test.js: FL-13: option validation rejects giving both indexes, invalid adapters, timeouts and signals; FL-13: strict order is getMany once -> decide -> journal -> commit -> checkpoint; recovery skips getMany; FL-13: getMany missing, extra, duplicated or malformed answers fail with ERR_IDENTITY_INDEX and record nothing; FL-13: conflicting index answers against batch or snapshot are deterministic in any getMany order; FL-13: review,review,edit,review,publish (ids 1,2,3,1,4) never restores review at any split, slow index, or after crash; FL-13: batch parity at every split of small streams with gaps, random ids and conflicts; FL-13: full FL-09 crash matrix with asyncIdentityIndex (every single crash and every pair, store + index writes); FL-13: crash loop and redelivery of older batches with asyncIdentityIndex; FL-13: timeout after successful commit, rejected promises, never-settling promises and AbortSignal; FL-13: delayed and out-of-order resolving replies keep deterministic order; FL-13: two writers at one sequence — CAS store + conditional-put index accept at most one history; loser gets ERR_CONCURRENT_WRITE and can reopen; FL-13: store checkpoint CAS never drops newer journal records or regresses checkpoint; FL-13: attaching or detaching asyncIdentityIndex between runs preserves recorded reports; FL-13: commit failure -> detached reopen -> checkpoint -> reattach preserves uncommitted entries (before & after write); FL-13: index attached -> detached replay of old id -> reattached stays unstuck and matches sync differential; FL-13: error precedence matches 0.5.0 for sync/no-index and validates keys before getMany for async; FL-13: indexTimeoutMs accepts up to 2^31 - 1 and rejects larger values that overflow setTimeout; FL-13: late attach without complete keeps replayed review unknown at every split and backfills held events; FL-13: {conflict: true} return outcomes from store.append, store.checkpoint and index.commit map to ERR_CONCURRENT_WRITE; FL-13: append signal aborts an in-flight commit and recovery replays idempotently; FL-13: emptied or replaced async index fails with ERR_IDENTITY_INDEX in parity with sync (0, 1, many journal records, default bounds, carried entries, and complete/prefilled bridges); FL-13: carried uncommitted entries survive two separate detached reopens and checkpoints before reattach; FL-13: unverified held event outside rules (non-rule step) does not wedge reattach on ERR_CONFLICTING_REPLAY; FL-13: openFlow signal aborts carried-entry commit and anchor verification; malformed sealed uncommitted metadata gives ERR_CORRUPT_STORAGE; FL-13: complete:true bridge without prior witness requires complete:true until checkpoint and rejects empty index without committing; FL-13: prefilled index witness survives detached checkpoint and rejects empty index without committing; FL-13: detached append without checkpoint after failed async commit still allows healthy index to reattach; FL-13: events forgotten while async index was detached leave an unverified hole on reattach; FL-13: stateDigest covers report and identity with asyncIdentityIndex and maxIdentityEntries 0. tests/browser.test.js: the demo bundle is current and gives the same results as the package without any Node.js global. scripts/bench.mjs: async-identity-index-remote, async-identity-index-local, open-per-action-20k-tuned-async |
| Cross-cutting | Pass | tests/hardening.test.js: no API writes to deep-frozen inputs; a polluted Object.prototype cannot supply fields; errors never contain caller identifiers or source text; unexpected exceptions from hostile objects become a fixed message; sparse arrays are rejected instead of leaking undefined steps; every failure is a FlowError with a stable code; messages cannot be forged; a polluted prototype cannot fill holes in caller arrays; negative zero is normalized to 0 in every output. tests/ingest-contract.test.js: optional enumerable 1-based FlowError.line (never in message), 12 new error codes, 7 new LIMITS keys. Installed consumer: scripts/consumer-check.mjs |
| Multi-reset & onboarding | Pass | tests/multi-reset.test.js: 5^5 exhaustive reverse-scan oracle, cross-rule shared steps, 180 random window/snapshot-cut histories, canonical UTF-16 policyDigest & comparePolicies, identity limit 0 retention, invalid v2/v1 snapshot rejection, asyncIdentityIndex collectQueryIds, evaluation budget. tests/output.test.js: CLI exit-1 MESSAGES.review stderr hint with byte-identical stdout |
| Log parsers & presets | Pass | tests/logs.test.js: 1,200-history brute-force tie permutation oracle, all 4 order.tied conflict shapes, 3 presets & presetRule, ISO 8601/integer precision intervals, RFC 4180 CSV, IEEE 1849 XES, OCEL 2.0 strict JSON with 1-based line numbers. tests/logs-cli.test.js: CLI log flags, strict UTF-8, exact stderr messages, parseFlags([]) compatibility |
| Backfill history | Pass | tests/backfill.test.js: 10,000-history (30,000-revision) out-of-order oracle with byte-identical inspectWindow parity, 0 false observed, range split/resolve at MAX_SAFE_INTEGER, atomic rollback, no-op replays, full-history evaluation/check ceilings, maxRevisions & maxHistoryEvents limits |
| Explanations | Pass | tests/explain.test.js: 1,000-window causal oracle, 1,000-identity-horizon oracle, 1,000-timestamp-tie oracle, 1,000 discover paths, partial context & compacted coverage exhaustiveness, pinned examples, safe control/bidi quoting, CLI --explain across JSON/CSV/XES/OCEL |
