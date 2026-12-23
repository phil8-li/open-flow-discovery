# Open Flow Discovery — engineering handoff

**State:** version 0.6.0 on review branch `feat/fl-13-async-identity-index` (branched from `main` at `9efe062`, where 0.5.0 passed GitHub Actions CI on `ubuntu-latest` on 2026-12-23). FL-13 and the FL-11 demo accessibility fixes are not merged, tagged or released. Human review is required. No production readiness claim. Read [requirements](REQUIREMENTS.md), [architecture](ARCHITECTURE.md), [testing](TESTING.md) and [roadmap](ROADMAP.md).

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

## Residual risks

The full list is in the [architecture](ARCHITECTURE.md#residual-risks). In short:

1. Baseline 0.5.0 passed GitHub Actions CI on `ubuntu-latest` (Node.js 22.12.0, 22, 24) on 2026-12-23. Version 0.6.0 was verified locally on macOS arm64 with Node.js 22.12.0, 22, 24 and headless Chromium and WebKit. Windows, headless Firefox (blocked by macOS sandbox launch failure in the local browser rig), native Safari, and real assistive technology were not tested.
2. With random ids, more than 1,024 events and no index, later checks are `unknown`.
3. An index that loses records makes their ids look new. Only the loss of the latest known event is noticed.
4. The crash tests do not cover storage that loses confirmed data.
5. Timing input is checked for consistency, not for truth.

## Failure modes

Every failure is a `FlowError` with a fixed message and a stable code; the table is in the [architecture](ARCHITECTURE.md#errors). The CLI maps every failure to exit 2 and empty stdout.

## Next ticket

None assigned ([roadmap](ROADMAP.md#next-unresolved-ticket)).

Before coding, write down one ambiguous case and the expected behavior. Add a failing regression, implement the smallest compatible interface and test from a real packed consumer. Deliver a branch with the original and updated results, documented API, failure modes, [migration notes](MIGRATION.md) and the next unresolved ticket. Do not require any outside context or claim that planned work is implemented.
