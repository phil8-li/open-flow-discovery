# Verification

Run these commands in a disposable clean clone with Node.js 22.12+ and 24. No installation is needed to test the core.

~~~sh
npm test
node example.mjs
npm pack --dry-run
npm pack
node scripts/consumer-check.mjs --typescript 5.8.3   # or --tsc /path/to/tsc when offline
~~~

Install the tarball in an empty ESM project. Copy the package-name import example from README.md to smoke.mjs. Run node smoke.mjs from there. Confirm that it runs without the source checkout. Verify declarations with a strict NodeNext TypeScript consumer. Inspect packed files for unintended data, absolute paths and private imports.

`scripts/consumer-check.mjs` does all of this in a temporary directory outside the repository and removes it afterwards: it packs (or takes `--tarball`), installs the tarball, compares the packed file list with the expected one, scans the files for absolute paths, file URLs, private hosts and non-relative imports, follows every relative Markdown link and heading inside the installed package, runs the first README example verbatim in a second empty directory (checking stdout against its text block) and the longer README example in the ESM project, runs the installed CLI (exit 1 for the sample, 2 for a 64-byte budget and for invalid input), imports the schema exports, runs `openFlow` through the browser and file store entries, and type-checks [the consumer](https://github.com/phil8-li/open-flow-discovery/blob/main/tests/consumer/consumer.ts) with `strict`, `module` and `moduleResolution` `NodeNext`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` and no `@types/node`. The `@ts-expect-error` lines prove that wrong usage fails to compile, and a policy with an explicit `version: undefined` proves that correct usage compiles under `exactOptionalPropertyTypes`. [CI](https://github.com/phil8-li/open-flow-discovery/blob/main/.github/workflows/ci.yml) runs all of the above on Node 22.12.0, 22 and 24, checks that the demo bundle is current, and then checks that the working tree is still clean.

## Test inventory

`npm test` runs `node --test index.test.js "tests/*.test.js"`: 382 tests.

| File | Tests | Scope |
| --- | --- | --- |
| `index.test.js` | 14 | The original 0.3 tests, unchanged (FL-01 to FL-04). |
| `tests/window.test.js` | 16 | FL-05 coverage intervals, range and check limits, policy validation order. |
| `tests/output.test.js` | 15 | FL-06 bounded output and the CLI. |
| `tests/identity.test.js` | 21 | FL-08 replay identity, host index, v1 migration, range compaction, corrupted v2 snapshots. |
| `tests/snapshot.test.js` | 16 | FL-07 snapshots and resume, snapshot validation order, error precedence against the batch. |
| `tests/durable.test.js` | 28 | FL-09 crash points, delivery retries, damaged storage and sealed header/body validation, file store invalid length prefixes and real process kills, append id/step validation before digest, write context state digests (`[snapshot, contentDigest, report, identity]`) and checkpoint CAS, two-argument `createMemoryStore` restore, non-regression and below-`lastBatch` guard, missing-row and pre-0.6.1 content-fallback checkpoint guards, batch-only context CAS, outer-transaction rollback H1/H2/H3 through later `submit`/`execute`, `confirmLastInStore` full committed-state verification across checkpoints, content digests, policy digests, recorded limits, `curBatch < last.batch`, holes, pre-checkpoint records, and same-snapshot report/identity collisions, reopened checkpoint `expectedDigest`, transactional recipe store and pre-0.6.1 `NULL`-digest upgrade (plus mixed 0.6.0/0.6.1 writers), late-arriving `signoff`/`approve`/`change` before and after reset, pre-check equivalence, plain/sync two-writer CAS, long runs. |
| `tests/async-identity.test.js` | 32 | FL-13 batched `getMany`/`commit`, ordering, pre-commit anchor verification and coalesced recovery commit, strict answer validation (including non-anchor and batch-1 missing answers), detached index hole guard, deterministic conflicts, full FL-09 crash matrix across store and index writes, timeouts/signals (`<= 2^31 - 1`), two-writer CAS + conditional put (`{conflict: true}`), detached checkpoint preservation of uncommitted entries, confirmed anchors and `requiresComplete` across multiple reopens, emptied/replaced index sync/async parity, witness-free `complete: true` and prefilled witness bridges, detached append after failed async commit reattach, attach/detach sync differential (including non-rule steps), 0.5.0 error precedence, late attach without `complete` and held backfill, sealed corrupt uncommitted metadata rejection, `stateDigest` report/identity coverage with `maxIdentityEntries: 0`, batch parity, replay story. |
| `tests/process.test.js` | 18 | FL-10 hand-computed example, abstention, uncertainty, hypotheses, partial-timing rework bounds, unpaired-end handoff/skipped uncertainty, lost-interval rework guard, incomplete untimed rework, gaps hiding unfinished starts, phase-pair/interval/mixed completion oracles, safe-integer overlap precision. |
| `tests/policies.test.js` | 4 | FL-12 comparison and rollback. |
| `tests/browser.test.js` | 5 | FL-11 and FL-12/13: module graph, SHA-256, demo bundle (including async identity index), demo files, demo server. |
| `tests/hardening.test.js` | 9 | Compatibility with 0.3.0, immutability, prototype safety (fields and array holes), `-0`, error trust boundary. |
| `tests/multi-reset.test.js` | 9 | Multi-reset rules: 5^5 exhaustive reverse-scan oracle, cross-rule sharing, snapshot v2 `resets` & v1 rejection, canonical UTF-16 digests, `maxIdentityEntries: 0`, `asyncIdentityIndex` `collectQueryIds`, evaluation budget. |
| `tests/ingest-contract.test.js` | 2 | Optional enumerable 1-based `FlowError.line`, 12 new error codes, 7 new `LIMITS` keys. |
| `tests/logs.test.js` | 13 | 1,200-history brute-force tie permutation oracle, all 4 `order.tied` shapes, 3 presets & `presetRule`, ISO 8601/integer precision intervals, CSV, XES, OCEL 2.0 parsers with 1-based error lines. |
| `tests/logs-cli.test.js` | 6 | CLI log flags (`--format`, `--preset`, `--policy`, `--complete`, `--column`, `--delimiter`, `--object-type`, `--lifecycle`, `--order`), strict UTF-8, exact stderr messages, `parseFlags([])` 3-key compatibility. |
| `tests/backfill.test.js` | 8 | 10,000-history (30,000-revision) out-of-order backfill oracle, byte-identical `inspectWindow` parity, range split/resolve at `Number.MAX_SAFE_INTEGER`, atomic rollback, no-op replays, `maxRevisions`/`maxHistoryEvents` limits. |
| `tests/explain.test.js` | 9 | 1,000-window causal oracle, 1,000-identity-horizon oracle, 1,000-timestamp-tie oracle, 1,000 discover paths, partial context & compacted coverage exhaustiveness, pinned examples, safe quoting, CLI `--explain`. |
| `tests/storage-compat.test.js` | 3 | Golden write digests, journal and checkpoint bytes, and legacy explanations. Set `FLOW_PREVIOUS` and `FLOW_ROLLBACK` to local module entry points for cross-version checks. |
| `tests/log-safety.test.js` | 46 | JSON history round trips, legacy snapshots, log limits, error lines, evidence conflicts, pending states, CSV demo scripts, benchmark gates and packaging. |
| `tests/stream.test.js` | 32 | File alias protection, single-stream & bounded multi-stream JSONL streaming, monotonic/random-ID parity oracles, chunk-boundary sorting, `onlyReview`, exact 1-based line errors, real subprocess `SIGKILL` byte-for-byte resume parity, `checkpoint mismatch` vs `corrupt storage`, `flow-check-stream` CLI. |
| `tests/build-og.test.js` | 1 | `scripts/build-og.mjs --check` (missing, corrupt, wrong-size, stale hash vs matching 1200x630 PNG with SVG SHA-256 `tEXt` chunk). |
| `tests/real-world-regressions.test.js` | 37 | Real-world warning codes (`similar-step`, `similar-case`, `rounded-case`, `repeated-event-id`, `unplaced-event`, `other-object-event`, `unfinished-step`) and their documentation, CSV blank rows and lifecycle column, `±HH` offsets, JSON/JSONL strict UTF-8, duplicate keys and BOM, file-kind/size/line diagnostics, `--help`, demo separator and warning display. |
| `tests/real-world.test.js` | 37 | 30-file real-world log corpus verification (manifest SHA-256/sizes, licenses, privacy scan including UTF-16 and `.xlsx`, all 30 file runs against ground truth, demo column guesses, independent public pizza count, 0 wrong and 0 wrong-and-certain). |

Fixtures: 16 positive cases with hand-computed reports and exit codes (`fixtures/positive/`), 14 negative cases with their error message (`fixtures/negative/`), and 2 golden snapshots in versions 1 and 2, whose digests were computed independently with `shasum -a 256` (`fixtures/snapshots/`). All are synthetic. Fixtures and tests are not packed.

## Independent oracles and property tests

| Algorithm | Oracle |
| --- | --- |
| Window statuses, `hidden`, untriggered, undetermined | Brute force: every completion of the lost sequence numbers (each empty or any policy step) is run through the frozen 0.3.0 inspect ([baseline-0.3.0.js](https://github.com/phil8-li/open-flow-discovery/blob/main/tests/support/baseline-0.3.0.js)); a check is determinate when all completions agree. 4,000 seeded random windows plus all fixtures, over 100,000 completed histories. |
| Range normalization | A brute-force set of sequence numbers, 3,000 random cases; out of tree also `drange@2.1.2` on 20,000 cases. |
| Encoded size | `Buffer.byteLength(JSON.stringify(value, null, space))` on random JSON with escapes, controls, lone surrogates and emoji, for space 0, 1, 2, 4 and 10. `utf8Length` against `Buffer.byteLength`. `encodeReport` succeeds at exactly that size and fails one byte below on 4,000 random values. |
| Incremental replay | The batch result: every fixture split at every boundary and every pair of boundaries, with three range-declaration strategies and a text round trip of each snapshot; 400 random histories with exact replays; event-by-event streaming. |
| Resume errors | The batch outcome on 3,000 random continuations with extra events whose ids are retained or new: the resume fails with the batch message, or with `stale event` for an event the snapshot no longer holds, or returns the batch checks. |
| Identity across calls | Every `observed` check on 6,000 random histories with reused ids, window sizes and chunkings: each witness id has one sequence number so far, and the steps alone give the same status. With a host index, 3,000 random histories equal the batch, errors included. |
| Range compaction | The same scan with every range in memory (the batch API stops at 10,000), and a brute-force count of the ranges in each envelope. |
| Crash recovery | The uninterrupted run, itself compared with the batch: 16 writes, three crash modes, every single crash and every pair (over 1,000 plans); older batches delivered again; random ids with a host index; an index attached, filled or detached between runs; SIGKILL around writes of a real process. |
| Rework | Hide each event in turn in 500 seeded histories mixing intervals, untimed events and unfinished starts. The certain count cannot increase and every certain return must have a witness at the same sequence in the full history. |
| Handoff and rework | Enumerate 864 partial logs with one missing event. Every reported hypothesis must hold in at least one of 112 completions varying the missing step, actor and timing. |
| Active and waiting time | A count of every millisecond on 2,000 random schedules. |
| Skipped steps | A direct count on 1,500 random histories. |
| Policy comparison | Both batch reports: every check of each side appears exactly once, 1,500 random pairs. |
| SHA-256 | `node:crypto` on every length to 200, 2,000 random strings with lone surrogates, and 1 MB. |
| inspect and discover hardening | Differential test against the frozen 0.3.0 code on 20,000 random valid and invalid inputs. |
| Snapshot structure | A minimal JSON Schema 2020-12 validator in the tests; out of tree also `ajv@8.20.0`. |

## Acceptance case

An edit follows a successful deployment. No later deployment occurs. Keep the old check, but report the new cycle as pending. One late review cannot repair a past deployment.

Fixtures `positive/03` (the story), `positive/04` (late review) and `positive/07` (the same story with lost sequences after the edit: undetermined, not untriggered).

## Negative test requirements

- Reject conflicting replay, mixed streams and ambiguous sequence numbers. Ignore identical replay even if unrelated metadata differs.
- At each trigger return only earlier evidence in the current cycle. Requirements may occur in either order. Repeated triggers reuse evidence until the declared reset.
- Mark every check unknown for an incomplete window. A reset after the final trigger must keep the historical check and put that rule in untriggered.
- Preserve discover for linear consumers. CLI exit 0 requires full coverage, every current trigger and no historical gaps. Return 1 for review and 2 for invalid input.
- Reject invalid ranges (not a pair, not a safe integer, negative, start after end), unknown options, and observed events inside missing ranges.
- Exceeding the check limit or the output budget exits 2 with zero bytes on stdout; flag values are never echoed.
- A replayed id never makes a check `observed`, at any split, window size or id scheme. Damaged or foreign storage is refused.
- Reject wrong snapshot versions, wrong policy versions and digests, cross-stream snapshots, stale events and ranges, and malformed snapshots. An exact replay of a retained event is a no-op.
- No error message, stack or serialized error contains caller identifiers or source text.

## Results for 0.6.1

### 2026-12-31 (macOS arm64, Node.js v26.8.2)

- `npm test`: 382 tests, 382 pass (0 fail), including 37 real-world regression tests and 37 corpus verification tests across all 30 real-world log files (0 wrong, 0 wrong-and-certain).
- `node example.mjs`: passes.
- `node scripts/build-demo.mjs --check` & `node scripts/build-og.mjs --check`: both pass (`demo/vendor/open-flow-discovery.js` 254,483 bytes; `site/og.png` 1200x630 with matching SVG SHA-256).
- `node scripts/consumer-check.mjs --typescript 5.8.3`: passes (55 packed files, 31 relative links, first README example verified verbatim in an empty directory, installed `flow-check` and `flow-check-stream`, browser + file-store + `./stream` entries, strict NodeNext TypeScript 5.8.3).
- `node site/check.mjs` & `node site/aeo-audit.mjs`: both pass.
- `node scripts/browser-check.mjs --browsers chromium`: 39 passed, 0 failed, 110 axe states, 0 violations, in headless Chromium 153.0.8010.12 with Playwright 1.63.0-alpha and axe-core 4.12.1 (newer than the versions pinned in the workflow). The script does not open the CSV panel. Firefox and WebKit were not run on this head.

### 2026-12-29 (commit `975caab`, Linux x86_64, Node.js v24.23.0)

- `npm test`: 237 tests, 237 pass (0 fail), including 10,000-history backfill oracle, 1,200-history brute-force tie permutation oracle, 1,000-history causal explanation oracles (windows, identity horizons, timestamp ties, discover paths), 5^5 multi-reset exhaustive oracle, and real `SIGKILL` streaming crash-resume parity.
- `node example.mjs`: passes.
- `node scripts/build-demo.mjs --check` & `node scripts/build-og.mjs --check`: both pass (`site/og.png` 1200x630 with matching SVG SHA-256).
- `node scripts/consumer-check.mjs --typescript 5.8.3`: passes (52 packed files, `docs/HANDOFF.md` excluded, 29 relative links, first 3-column CSV README example verified verbatim in an empty directory, installed `flow-check` and `flow-check-stream`, browser + file-store + `./stream` entries, strict NodeNext TypeScript 5.8.3).
- `node site/check.mjs` & `node site/aeo-audit.mjs`: both pass.
- Cold-start README acceptance test (5 independent agents reading only `README.md`): 5/5 passed in 24.7–83.5 s (all under 5 minutes), reproducing exact `completeness` values and 1-based bad-file line numbers.

### 2026-12-24 (earlier 0.6.1 head, macOS arm64)

Run on 2026-12-24, macOS arm64, on clean-clone gate for Node.js 24 (`npm test`, `node example.mjs`, `node scripts/build-demo.mjs --check`, `npm pack`, `node scripts/consumer-check.mjs --typescript 5.8.3`, clean tree; Node 22.12.0 and 22 were run on the earlier 0.6.1 head, not re-run on this fix-3 head):

- `npm test`: 176 tests, 176 pass.
- `node example.mjs`: runs.
- `node scripts/build-demo.mjs --check`: demo bundle current (`demo/vendor/open-flow-discovery.js`: 107,031 bytes).
- `node scripts/consumer-check.mjs --typescript 5.8.3`: verified by the clean-clone Node 24 gate (40 packed files, relative links, README smoke, CLI, schemas, browser & file-store entries, strict NodeNext typecheck with `exactOptionalPropertyTypes`).
- `scripts/browser-check.mjs`: passed on the prior 0.6.1 head in headless Chromium 138.0.7204.15 (39 passed, 0 failed; 110 axe states, 0 violations) and headless WebKit 18.5 (39 passed, 0 failed; 110 axe states, 0 violations); Firefox does not start on this macOS computer (`firefox-1487`, launch timeout). Not re-run on fix-3 (no `demo/` UI changes; `demo/vendor/open-flow-discovery.js` rebuilt from `browser.js`).
- Independent completion oracles: 0 rework and 0 handoff violations across 60,000 phase-pair rounds (`03-analyze-completions.mjs`), 180,000 single-interval rounds across start/end/arbitrary recording orders (`05-analyze-min.mjs`), and 60,000 mixed interval + phase-pair + partial-timing + `complete: false` rounds (`03-analyze.mjs`, 59,284 non-empty streams).
- Independent host attack & digest oracles: 1,500 random rollback-collision rounds with reused ids (`08-collision-more.mjs`) gave 0 `otherReport` and 0 `falseObserved`; 100 random healthy-retry rounds (`05-healthy-retry.mjs`, 1,107 retries across memory/nullable/file stores and none/sync/async/async-detach modes) gave 0 `refused`, 0 `different`, and 0 `stateMoved`; `09-min-red-tests.mjs` (3/3) passed.
- Mutation checks: 28 of 28 killed (23/23 durable mutants in `src/durable.js` killed by `tests/durable.test.js` and `tests/async-identity.test.js`, and 5/5 rework mutants in `src/process.js` killed by `tests/process.test.js`, excluding slow crash and long-run tests).

## Results for 0.6.0

Run on 2026-12-23, macOS arm64, on clean-clone gates for Node.js 22.12.0, 22 and 24 (`npm ci`, `npm test`, `node example.mjs`, `node scripts/build-demo.mjs --check`, `npm pack`, `node scripts/consumer-check.mjs --typescript 5.8.3`, clean tree):

- `npm test`: 152 tests, 152 pass.
- `node example.mjs`: runs.
- `node scripts/build-demo.mjs --check`: demo bundle current.
- `node scripts/consumer-check.mjs --typescript 5.8.3`: passed (40 packed files, relative links, README smoke, CLI, schemas, browser & file-store entries, strict NodeNext typecheck with `exactOptionalPropertyTypes`).
- `node --expose-gc scripts/bench.mjs async-identity-index-local` (Node.js 22.23.5): 3 trials, 2 calls per batch, 0 `unknown` checks, p50 0.3 ms, p95 0.7–0.8 ms, max 3.2–3.3 ms, peak heap 12.1–12.2 MiB, peak RSS 65 MiB, snapshot 763 bytes.
- `node --expose-gc scripts/bench.mjs async-identity-index-remote` (Node.js 22.23.5): 3 trials, 2 calls per batch, 0 `unknown` checks, p50 10.5–10.9 ms, p95 18.3–20.0 ms, max 24.9–25.2 ms, peak heap 11.5 MiB, peak RSS 63–64 MiB, snapshot 763 bytes.

### Demo in browsers

`scripts/browser-check.mjs` drives the demo through `demo/serve.mjs`. It is checkout tooling, not packed, and not part of `npm test`. Playwright and axe-core stay outside the repository:

~~~sh
npm install --prefix /tmp/browsers playwright@1.53.0 axe-core@4.10.3
(cd /tmp/browsers && npx playwright install chromium webkit)
node scripts/browser-check.mjs --playwright /tmp/browsers --browsers chromium,webkit --shots /tmp/shots --out /tmp/browser-check.json
~~~

Exit code 1 means that a check failed, 2 wrong usage. [The browsers workflow](https://github.com/phil8-li/open-flow-discovery/blob/main/.github/workflows/browsers.yml) runs the same command on ubuntu-24.04, one job for each of Chromium, Firefox and WebKit.

Run on 2026-12-23, macOS arm64, Playwright 1.53.0, axe-core 4.10.3-canary.344c65b (the build that the npm mirror of this computer had; the workflow uses 4.10.3), headless Chromium 138.0.7204.15 and headless WebKit 18.5: 39 checks passed and 0 failed in each browser, with 110 axe states in each browser and 0 violations (WCAG 2.0 to 2.2 A and AA, best practice).

- Axe: every sample in every tab at 1280 px and at 320 px, and 15 more screens (after an edit, a rule in use and taken back, single timestamps, power off, recovered, an opened file, an invalid file and others), each in light and dark.
- Keyboard: every kind of control that appears on an audited screen is reached with Tab and arrow keys and operated. Each stop has a focus ring of at least 2 px and is on the screen. In WebKit on macOS the key is Option+Tab.
- Focus and announcements after each action that draws the page again, and after a valid file and six kinds of invalid file, from the header, the empty panel and the failure panel.
- Every colored result has its words; the uncertain results of the sample with missing events are compared with the expected words on each tab.
- No sideways scrolling at 390 and 320 px, also with long unbroken names from a file. No page error, no console error, and no request to another address, also none that the content policy stopped. The page works from disk.

An announcement here means that text appeared in a live region that is in the page and not hidden. No screen reader was used. Axe marks some colors as "incomplete" when it cannot measure them; the output file lists them.

Run on 2026-12-23, GitHub Actions, ubuntu-24.04, axe-core 4.10.3, run 51384813497: Chromium 138.0.7204.15, Firefox 139.0 and WebKit 18.5 each passed 39 of 39 checks, with 110 axe states and 0 violations. The first Linux run found a defect that only Firefox shows: the row of tabs was a Tab stop of its own, because it scrolls. The same check now also runs at 320 px.

Not tested: Firefox on macOS and Windows. It does not start on the macOS computer used here (`firefox-1487`, launch timeout). Native Safari, assistive technology (VoiceOver, NVDA, JAWS), a real phone, browser zoom and forced colors were not tested.

**Untested environments.** Baseline 0.5.0 passed GitHub Actions CI on `ubuntu-latest` on 2026-12-23 (`9efe062`). Version 0.6.0 was verified locally on macOS arm64. Windows was not tested. For browsers, see above.

## Results for 0.5.0

Run on 2026-12-23, Linux x64, npm 10.9.8 and 11 (GitHub Actions push workflow passed on `ubuntu-latest` at `9efe062` on 2026-12-23):

- `npm test`: 125 tests, 125 pass, on Node.js 22.12.0, 22.23.2 and 24.23.0, in 10 to 16 s.
- `node example.mjs`: runs, with the FL-08 lines at the end.
- `node scripts/consumer-check.mjs --typescript 5.8.3`: passed on Node.js 22.23.2 and 24.23.0.
- `npm pack --dry-run`: 40 files.
- Mutation check: 33 hand-made changes to the logic of FL-08, FL-09, FL-10 and FL-12, one at a time. Six survived at first and led to new tests; now all are caught.
- Three rounds of independent review with separate oracles: see the [handoff](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/HANDOFF.md#review-findings-for-fl-08).

## Results for 0.4.0

Run on 2026-12-22, macOS 27.2.1 (arm64, Apple M5 Pro), Node.js 26.8.2, npm 11.19.1, after the adversarial review fixes:

- `npm test`: 71 tests, 71 pass, 1.49 to 1.64 s over four runs.
- `node example.mjs`: runs; prints the 0.3 output first, then `window 2:observed, 4:gap, 7:unknown hidden 4,5, 10:observed`, `incremental equals batch: true`.
- `npm pack --dry-run`: 24 files, no tarball left in the repository.
- `node scripts/consumer-check.mjs` with TypeScript 5.8.3: passed.
- The reviewer's adversarial oracle: 21 of 21 checks pass (17 of 21 on the reviewed code).
- The 10 new regression tests run against the reviewed source: 8 fail, as expected; the other 2 pin documented behavior (the range limit before merging, and the exact output budget).

Original results before this branch (version 0.3.0, same machine): 14 tests pass. The baseline CLI turned the FL-06 acceptance input (1,048,548 bytes) into 85,107,821 bytes of output, exit 0, 0.27 s, peak RSS 442 MB. Baseline inspect with `complete: true` reported a deployment right after two lost sequence numbers as observed; with `complete: false` it also lost the recovered deployment after an explicit reset.

## Before a release

Replay previous examples. Compare expected JSON outputs and errors, including unknown states. Test frozen input and repeated calls. Report operating system, Node version and test count. Mark untested environments explicitly. Run at least one independent oracle or property test for each new algorithm. Include one minimized regression for every bug found.

Regressions found while building 0.4.0, each kept as a test: sparse `require` and `expected` arrays reported `undefined` steps (sparse arrays are rejected instead of leaking undefined steps); an inherited `reset` on a polluted `Object.prototype` silently changed results (a polluted Object.prototype cannot supply fields); the test schema validator itself read `__proto__` through the prototype (malformed snapshots are rejected; the schema catches the structural cases, case "prototype key").

Found by the adversarial review, each kept as a test: holes in caller arrays and snapshots were filled from a polluted prototype (a polluted prototype cannot fill holes in caller arrays); `{}` and other non-snapshots reported `snapshot version` (snapshot checks run in order: format, version, then the exact key set); `-0` reached snapshot outputs (negative zero is normalized to 0 in every output); strict policy validation checked the scope before the rules (strict policy validation reports rule errors before a blank scope, as inspect does); API `maxChecks` had no upper bound (maxChecks above LIMITS.maxChecks is rejected, as the CLI flag is); `encodeReport` scanned a string longer than the budget (encodeReport rejects a string that cannot fit without scanning it); a resume reported `ambiguous sequence` or `event inside missing range` where the batch reported `conflicting replay` (a resume reports conflicts with retained events with the batch message and precedence); `WindowPolicy.version` rejected an explicit `undefined` under `exactOptionalPropertyTypes` (`tests/consumer/consumer.ts`). The documented range limit was corrected to match the code (the range limit counts the declared ranges before merging, and the merged result too).
