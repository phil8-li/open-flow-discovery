# Open Flow Discovery — engineering handoff

**State:** version 0.6.1 on review branch `feat/dr-flow-discovery` (stacked on 0.6.0 `cecc1d4` and `main` `9efe062`, where 0.5.0 passed GitHub Actions CI on `ubuntu-latest` on 2026-12-23). Not merged, tagged or released. Human review is required. No production readiness claim. Read [requirements](REQUIREMENTS.md), [architecture](ARCHITECTURE.md), [testing](TESTING.md) and [roadmap](ROADMAP.md).

**Reproduce first:** clone the [repository](https://github.com/phil8-li/open-flow-discovery), run `npm test` and `node example.mjs`, then open `demo/index.html` and choose "Simulate an edit". Inspect [index.js](../index.js), [the types](../index.d.ts), [the core scan](../src/engine.js) and the [tests](https://github.com/phil8-li/open-flow-discovery/blob/main/tests). Compare with this scenario:

An edit follows a successful deployment. No later deployment occurs. Keep the old check, but report the new cycle as pending. One late review cannot repair a past deployment. A copy of an old review cannot do it either.

## What changed

| Ticket | Before (0.4.0) | After (0.5.0) |
| --- | --- | --- |
| FL-08 | A resume forgot replaced events. An approval replayed after an edit was `observed`, where the batch rejects the stream. Snapshots failed after 10,000 gaps. | It is a conflict, or `unknown` with the witness named. An optional host index makes identity exact. 100,000 gaps fit in 5 KB with 64 exact ranges and 165 KB with 10,000, plus about 25 KB for the default window of ids. No check changes. |
| FL-09 | The host had to store snapshots and handle crashes. | `openFlow` with a journal and checkpoints. Every crash point and every pair of them equals the uninterrupted run. |
| FL-10 | No process view. | `analyzeFlow`. It abstains when timestamps cannot separate waiting from work. |
| FL-11 | No demo. | `demo/index.html`, from disk or with `node demo/serve.mjs` (a11y reviewed and fixed in 0.6.0). |
| FL-12 | A changed policy only failed with a digest mismatch. Browsers were unsupported. | `comparePolicies`, `rollbackTo`, `open-flow-discovery/browser`. |
| FL-13 | `identityIndex` was synchronous only; remote hosts had to prefetch outside `openFlow`. | `asyncIdentityIndex` (`getMany` once, decide, journal, `commit`, checkpoint), `indexTimeoutMs`, `signal`, `createMemoryAsyncIdentityIndex`, CAS batch context and `ERR_CONCURRENT_WRITE`. |

## Decisions written down before coding

1. **Fresh evidence after a gap, without an explicit reset** (`fixtures/positive/06`): unknown. The cycle start is not certain.
2. **An observed event inside a missing range** is rejected: an observed sequence number is not lost.
3. **A new id that might be a forgotten one** is accepted and marked, not rejected and not trusted ([architecture](ARCHITECTURE.md#fl-08-identity-and-compaction)).
4. **A v1 snapshot has an unknown id history.** Its later checks are unknown. 0.4 may already have accepted a replayed id, so trusting it would carry the defect into 0.5.
5. **After a failed write** a flow stops. Nobody can tell whether the record is on disk without reading it back.
6. **Idle time is waiting only when all work is in view.** One lost or unfinished event leaves all of it unattributed, wherever it is in the sequence.
7. **State is never converted between policies.** It is refused, and the stream is replayed.
8. **Limits come from the host.** The CLI takes them from flags; the input JSON cannot raise them.

## Review findings for FL-08

An independent reviewer attacked the FL-08 commit with its own oracle: 200,000 streams with 885,364 resumes, and 340,055 single-value corruptions of snapshots. Without an index it found no false clear. Fixed, each with a regression test in `tests/identity.test.js`:

| Finding | Fix |
| --- | --- |
| A host that backfills an index with the last event of each id confirmed the replay itself: `observed` | An index never clears a doubt already on record; the migration guide says "keep the first event" |
| A pending rule was certain although an unverified reset and an earlier missing range left it open | It is `undetermined` |
| An index record that disagrees was ignored for ids above the forgotten maximum | Every id outside the snapshot is looked up |
| `identity.held` left out events held by the rules; wrong error code for a non-object adapter; a bucket width next to a large power of two was accepted; an inherited `commit` replaced the own `set` | Fixed |
| Documentation claimed more than holds: loss of index records, the range limit, identical snapshots with an index | Corrected |

## Review findings for FL-09 to FL-12

The same reviewer attacked the first version of the second branch: 31,200 durable streams with 29,949 injected crashes, 16,116 damaged stores (repeated on the fixes with a changing index: 29,200 streams, 28,034 crashes), 60,000 process analyses and 60,000 policy comparisons, each against its own oracle, and 75,000 more streams for FL-08 without a new finding. Fixed, each with a regression test:

| Finding | Fix |
| --- | --- |
| An identity index attached or detached between two runs changed recorded reports, or made the flow impossible to open | The journal records what the index answered; recovery does not ask the new one |
| Idle time was called waiting while a piece of work had no end, or an event was lost outside the idle period | Waiting needs all work in view |
| `append` read the caller's array only when its turn came | It is read at once |
| A retry in another order was a new batch, without its report | The order within a batch has no meaning |
| The file store dropped a confirmed record when only its newline was damaged | Records carry their length |
| Skipped steps took 45 s for 100,000 events and 1,000 steps | Ranges are counted, not steps: below 1 s |
| A third round, on the fixes: overlapping intervals of one step counted as rework; an exact duplicate made a retry a new batch; an invalid index failed at the first batch instead of on open; five statements in the documents were wrong | Fixed |
| Uncertain handoffs supported a hypothesis; an actor named only on the end event was ignored; parallel work counted as rework | Fixed |
| `comparePolicies` did not name a change of `complete` or of the rule order; `rollbackTo` preferred the first of two equal states even when its ids were in doubt | Fixed |

A black-box audit of the packed 0.5.0 tarball found no false `observed` check. It led to `replayFrom: null` at the highest sequence number, and to clearer words about `complete`, ids and the meaning of "the same batch" in the README and the types.

## Review findings for FL-13 (round 1)

An independent reviewer attacked the first 0.6.0 commit with differential fuzzing against 0.5.0, attach/detach fuzzing, mutation testing, and headless Chromium/WebKit demo audits. All six blocking findings and three low findings were fixed, each with a regression test or measured update:

| ID | Finding | Fix |
| --- | --- | --- |
| FL13-R1-01 | Commit failure -> detached reopen -> checkpoint dropped uncommitted entries while advancing `identity.indexed`, breaking subsequent appends on reattach with `ERR_IDENTITY_INDEX` | Detached recovery retains unconfirmed async entries and carries them in checkpoints; reattached `openFlow` replays them into `commit` idempotently |
| FL13-R1-02 | Attached -> detached replay of old id -> reattached wedged all future appends on `ERR_CONFLICTING_REPLAY` because `unverifiedHeld` only ran when `indexed === null` | Populate `unverifiedHeld` whenever `forgotten !== null` (for unverified rule refs and non-provably-new non-rule held events), keeping first index record and doubt; added sync/async differential test |
| FL13-R1-03 | Extra `isKey`/`isCode` check in `append` changed error precedence for sync and no-index `openFlow` vs 0.5.0 | Restored 0.5.0 check order on sync/no-index paths; applied `isKey`/`isCode` check before `getMany` on the async path only |
| FL13-R1-04 | `indexTimeoutMs > 2147483647` overflowed Node's 32-bit `setTimeout` to 1 ms | Rejected values above `2147483647` (2^31 - 1) with `ERR_INVALID_OPTIONS` and documented the bound |
| FL13-R1-05 | Five mutations survived `tests/async-identity.test.js` (late attach without `complete`, held backfill, store/index `{conflict: true}`, append signal during `commit`) | Added targeted regression tests covering all five; verified all mutations are killed |
| FL13-R1-06 | Demo lost keyboard focus (`document.activeElement === BODY`) after opening a file from the empty or failure panel | Restored focus to the selected timeline event on success or the failure/empty panel's first action on failure/empty; verified in Chromium 138 and WebKit 18.5 |
| FL13-R1-07..09 | `createFileStore` single-writer limit, sequence-collision recovery outside CAS contract, unmeasured "under 1 ms" overhead claim | Documented `createFileStore` single-writer limit and out-of-contract sequence-collision reconciliation; added `async-identity-index-local` benchmark and reported measured p50/p95/max |

## Review findings for FL-13 (round 2)

A second independent review round tested emptied/replaced async indexes across pending journals and carried entries, and ran mutation checks against the round-1 fixes. The round-2 fixes were shipped with regression tests for the R2-01, R2-02 and R2-03 findings (round 3 subsequently found four untested safety branches of the R2-01 fix and covered them below):

| ID | Finding | Fix |
| --- | --- | --- |
| FL13-R2-01 | Recovery committed pending journal or carried entries before verifying the async index, masking an emptied or replaced index so the next append falsely returned `observed` | Verify every earlier confirmed anchor (checkpoint `identity.indexed`, carried `confirmedIndexed`, sync-indexed anchors, or pre-existing journal witnesses) in one `getMany` before recovery's first `commit`, failing with `ERR_IDENTITY_INDEX` without writing; carry `confirmedIndexed` (and `requiresComplete` when needed) beside `uncommitted` across detached checkpoints; updated line 161 of `tests/async-identity.test.js` (`['load', 'commit:1']` -> `['load', 'getMany:1', 'commit:1']`) and added sync/async parity tests across 0, 1, many journal records, default bounds, carried entries, and witness bridges (the witness-free `complete: true` and detached-checkpoint witness/pending branches were covered in round 3) |
| FL13-R2-02 | Missing regression tests for (a) carried entries surviving a second detached reopen + checkpoint and (b) unverified held events outside rules (differential test used only rule steps) | Added targeted regression tests for two detached reopens + checkpoints and for the minimized non-rule held event case, added non-rule step `'note'` to the random sync/async differential test, and verified both mutants are killed |
| FL13-R2-03 | Carried-entry commit ignoring `openFlow` `signal` and skipping field validation in `readUncommitted` were not caught by tests | Added tests aborting `openFlow` via `signal` during carried-entry commit and anchor verification `getMany`, plus sealed checkpoints with malformed `uncommitted`/`confirmedIndexed`/`requiresComplete` expecting `ERR_CORRUPT_STORAGE`; verified all mutants are killed |

## Review findings for FL-13 (round 3)

A third independent review round ran mutation testing on the round-2 anchor-verification branches and checked `complete: true` restart behavior. No source bug was found; one blocking test-coverage finding and one low documentation finding were fixed:

| ID | Finding | Fix |
| --- | --- | --- |
| FL13-R3-01 | Four R2-01 recovery safety branches in `src/durable.js` had no behavior test (`recoveryNeedsComplete` on a witness-free `complete: true` bridge, `requiresComplete` carried across detached checkpoints and read on open, `confirmedAnchor = witness` carried across a detached checkpoint, and `!pendingCommitIds.has(nextIndexed.id)` on sync/no-index journal records); case 4 of the emptied-index test went through the witness path instead of the `complete: true` branch | Added three targeted regression tests in `tests/async-identity.test.js` covering all four histories (asserting zero commits to the empty index on (a)-(c) and preserved `requiresComplete` across two detached checkpoints), clarified case 4's comment, verified all 7 mutations are killed (`evidence/fl-13/r3-mutation-kills.out`), and corrected HANDOFF, REQUIREMENTS and TESTING |
| FL13-R3-02 | A healthy backfilled index bridged via `complete: true` with no pre-existing witness is refused at open if the host stops passing `complete: true` before writing a checkpoint with the index attached, which was undocumented | Documented in `docs/ARCHITECTURE.md`, `index.d.ts` (`AsyncIdentityIndex.complete`), and `docs/MIGRATION.md` that the host must keep passing `complete: true` until a checkpoint has been written with the index attached, and asserted both pre-checkpoint and post-checkpoint reopen behavior in `tests/async-identity.test.js` |

## Findings of the browser check for FL-11

The demo review was only a set of outputs. `scripts/browser-check.mjs` now repeats it. Its first run on `c39b545` failed in Chromium 138 and WebKit 18.5 on six defects of the demo, all fixed:

| ID | Finding | Fix |
| --- | --- | --- |
| FL11-B1 | A change of the window size, which zoom also makes, drew the timeline again: focus on an evidence button, the data or its switch was lost, and opened data closed | Only the curves are placed again; the timeline stays |
| FL11-B2 | A long name without a space from an opened file made the page 1,163 px too wide at 320 px | Long words break; the comparison table still scrolls inside its own area |
| FL11-B3 | Another proposed rule changed the results without an announcement | The number of changed results is announced |
| FL11-B4 | The switch between single timestamps and start and end times was silent | The new heading is announced |
| FL11-B5 | "Start again" on the recovery tab was silent | It is announced |
| FL11-B6 | After going back to a sample, the list still offered "Your file", which did nothing | The entry is removed with the file |

## Host-review fixes (0.6.1)

Three independent reviews attacked 0.6.0 (`cecc1d4`) from the view of a host keeping the flow store in its own SQL transaction, with completion oracles, hostile inputs, mutation checks, and browser audits. All confirmed findings were fixed with regression tests, oracle checks, benchmarks, and docs:

| Area | Fix |
| --- | --- |
| `analyzeFlow` rework, handoffs, skipped steps, overlap (FL-10) | Used every known time bound (`start`, `at`, `end`) to detect parallel work; marked unstarted pieces (`endedAt` alone, unpaired `phase: 'end'`), timed repeats with any earlier missing range (where a lost single interval event of the same step can overlap), straddling/preceding gaps, and repeats in incomplete windows (`complete: false`, including untimed logs) as `possible` instead of certain rework; computed `betweenProven` in O(1) via a prefix sum; marked transitions, handoffs and skipped steps touching unpaired end events with earlier missing events as `uncertain` and excluded them from correlations; accumulated `overlap` incrementally for safe-integer precision. Verified 0 rework and 0 handoff violations across 60,000 phase-pair rounds (`03-analyze-completions.mjs`), 180,000 interval-event rounds across start/end/arbitrary recording orders (`05-analyze-min.mjs`), and 60,000 mixed interval + phase-pair + partial-timing + `complete: false` rounds (`03-analyze.mjs`), plus mutation kills for every `hiddenOverlap` guard. |
| `openFlow` input, sealed storage & recovery (FL-09/FL-13) | Validated event `id` and `step` before digesting or matching `last.digest` (preserving 0.5.0 sync/no-index error precedence); rebuilt and verified the committed state digest (`[snapshot, contentDigest, report, identity]`) from `store.load` (checkpoint + journal up to `last.batch`) before answering `replayed: true` (refusing single- and multi-batch rolled-back retries and stale checkpoints across checkpoints, content-digest mismatches, and histories ending in the same snapshot with different reports, including `maxIdentityEntries: 0` with sync or async indexes, with `ERR_CONCURRENT_WRITE` and stopping the flow); validated checkpoint header policy digest, exact keys, `last` record, and journal body structure (`ERR_CORRUPT_STORAGE`); coalesced pending recovery `asyncIdentityIndex.commit` calls into one deduplicated, sequence-ordered call; validated `createFileStore.load` length prefixes before end-of-file newline repair without mutating corrupt files. |
| `FlowStore` contract, rollback, upgrade & regression coverage (FL-09/FL-13) | Added SHA-256 state digests (`digest` and `expectedDigest` over `[snapshot, contentDigest, report, identity]`) to `FlowStoreWriteContext` for both `append` and `checkpoint`; documented the full `(expectedBatch, expectedDigest)` CAS contract for `append`, non-regression + stored-digest verification for `checkpoint`, the pre-0.6.1 `NULL`-digest upgrade path (plus mixed 0.6.0/0.6.1 writers, rollback to 0.6.0, lasting `NULL`-tip consequences of a stale write, and how to repair a locked stream), outer-transaction rollback invalidation (and the false-`observed` consequence of reusing a stale flow), and the late-arrival rule against appending `require`/`before` steps under their rule names after an explicit reset; enforced full state-digest CAS in `createMemoryStore` and in the transactional host recipe store while keeping 0.6.0 non-regression and empty-store restoration for two-argument `checkpoint`/`append`; added deterministic guard tests covering `confirmLastInStore` (policy digest, recorded `limits`, `curBatch < last.batch`, holes, pre-checkpoint records), `stateDigest` (snapshot, content, report), `checkpointStateDigest`, `createMemoryStore` (including two-argument `checkpoint` below `lastBatch`), and reopened checkpoint `expectedDigest` (verified 23/23 durable mutants in `src/durable.js` and 5/5 rework mutants in `src/process.js` killed by `tests/durable.test.js`, `tests/async-identity.test.js`, and `tests/process.test.js` excluding slow crash/long-run tests), pre-0.6.1 upgrade tests, two-argument non-regression tests, late `signoff`/`approve`/`change` before and after reset, pre-check equivalence, plain/sync two-writer CAS, detached async index hole, and non-anchor missing `getMany` answers; added 0.6 -> 0.5.0 rollback guide and open-per-action small-batch benchmarks. |
| Replay demo (FL-11) | Generated unique step names across repeated "Use the proposed rule" clicks; rendered paired `phase: 'start'|'end'` activities in time lanes without `NaN%`; mapped `ERR_RANGE_LIMIT` to the missing-ranges error message. Verified 39/39 checks and 110 axe states (0 violations) in headless Chromium 138 and WebKit 18.5. |

## Residual risks

The full list is in the [architecture](ARCHITECTURE.md#residual-risks). In short:

1. Baseline 0.5.0 passed GitHub Actions CI on `ubuntu-latest` (Node.js 22.12.0, 22, 24) on 2026-12-23. Version 0.6.1 was verified locally on macOS arm64 with Node.js 22.12.0, 22 and 24 clean-clone gates and headless Chromium 138 and WebKit 18.5 (`scripts/browser-check.mjs`). Firefox does not start on this Mac; Chromium, Firefox 139 and WebKit passed on Linux for 0.6.0 in `browsers.yml`. Windows, native Safari and assistive technology were not tested.
2. With random ids, more than 1,024 events and no index, later checks are `unknown`.
3. An index that loses records makes their ids look new. Only the loss of the latest known event is noticed.
4. The crash tests do not cover storage that loses confirmed data.
5. Timing input is checked for consistency, not for truth.

## Failure modes

Every failure is a `FlowError` with a fixed message and a stable code; the table is in the [architecture](ARCHITECTURE.md#errors). The CLI maps every failure to exit 2 and empty stdout.

## Next ticket

None assigned ([roadmap](ROADMAP.md#next-unresolved-ticket)).

Before coding, write down one ambiguous case and the expected behavior. Add a failing regression, implement the smallest compatible interface and test from a real packed consumer. Deliver a branch with the original and updated results, documented API, failure modes, [migration notes](MIGRATION.md) and the next unresolved ticket. Do not require any outside context or claim that planned work is implemented.
