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

`scripts/consumer-check.mjs` does all of this in a temporary directory outside the repository and removes it afterwards: it packs (or takes `--tarball`), installs the tarball, compares the packed file list with the expected list, scans them for absolute paths, file URLs, private hosts and non-relative imports, runs the README example, runs the installed CLI (exit 1 for the sample, 2 for a 64-byte budget and for invalid input), imports the schema exports, and type-checks [tests/consumer/consumer.ts](../tests/consumer/consumer.ts) with `strict`, `module` and `moduleResolution` `NodeNext`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` and no `@types/node`. The `@ts-expect-error` lines prove that wrong usage fails to compile, and a policy with an explicit `version: undefined` proves that correct usage compiles under `exactOptionalPropertyTypes`. CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) runs all of the above on Node 22 and 24 and then checks that the working tree is still clean.

## Test inventory

`npm test` runs `node --test index.test.js "tests/*.test.js"`: 91 tests.

| File | Tests | Scope |
| --- | --- | --- |
| `index.test.js` | 14 | The original 0.3 tests, unchanged (FL-01 to FL-04). |
| `tests/window.test.js` | 16 | FL-05 coverage intervals, range and check limits, policy validation order. |
| `tests/output.test.js` | 15 | FL-06 bounded output and the CLI. |
| `tests/identity.test.js` | 21 | FL-08 replay identity, host index, v1 migration, range compaction, corrupted v2 snapshots. |
| `tests/snapshot.test.js` | 16 | FL-07 snapshots and resume, snapshot validation order, error precedence against the batch. |
| `tests/hardening.test.js` | 9 | Compatibility with 0.3.0, immutability, prototype safety (fields and array holes), `-0`, error trust boundary. |

Fixtures: 16 positive cases with hand-computed reports and exit codes (`fixtures/positive/`), 14 negative cases with their error message (`fixtures/negative/`), and 2 golden snapshots in versions 1 and 2, whose digests were computed independently with `shasum -a 256` (`fixtures/snapshots/`). All are synthetic. Fixtures and tests are not packed.

## Independent oracles and property tests

| Algorithm | Oracle |
| --- | --- |
| Window statuses, `hidden`, untriggered, undetermined | Brute force: every completion of the lost sequence numbers (each empty or any policy step) is run through the frozen 0.3.0 inspect ([tests/support/baseline-0.3.0.js](../tests/support/baseline-0.3.0.js)); a check is determinate when all completions agree. 4,000 seeded random windows plus all fixtures, over 100,000 completed histories. |
| Range normalization | A brute-force set of sequence numbers, 3,000 random cases; out of tree also `drange@2.1.2` on 20,000 cases. |
| Encoded size | `Buffer.byteLength(JSON.stringify(value, null, space))` on random JSON with escapes, controls, lone surrogates and emoji, for space 0, 1, 2, 4 and 10. `utf8Length` against `Buffer.byteLength`. `encodeReport` succeeds at exactly that size and fails one byte below on 4,000 random values. |
| Incremental replay | The batch result: every fixture split at every boundary and every pair of boundaries, with three range-declaration strategies and a text round trip of each snapshot; 400 random histories with exact replays; event-by-event streaming. |
| Resume errors | The batch outcome on 3,000 random continuations with extra events whose ids are retained or new: the resume fails with the batch message, or with `stale event` for an event the snapshot no longer holds, or returns the batch checks. |
| Identity across calls | Every `observed` check on 6,000 random histories with reused ids, window sizes and chunkings: each witness id has one sequence number so far, and the steps alone give the same status. With a host index, 3,000 random histories equal the batch, errors included. |
| Range compaction | The same scan with every range in memory (the batch API stops at 10,000), and a brute-force count of the ranges in each envelope. |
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
- Reject wrong snapshot versions, wrong policy versions and digests, cross-stream snapshots, stale events and ranges, and malformed snapshots. An exact replay of a retained event is a no-op.
- No error message, stack or serialized error contains caller identifiers or source text.

## Results for 0.4.0

Run on 2026-12-22, macOS 27.2.1 (arm64, Apple M5 Pro), Node.js 26.8.2, npm 11.19.1, after the adversarial review fixes:

- `npm test`: 71 tests, 71 pass, 1.49 to 1.64 s over four runs.
- `node example.mjs`: runs; prints the 0.3 output first, then `window 2:observed, 4:gap, 7:unknown hidden 4,5, 10:observed`, `incremental equals batch: true`.
- `npm pack --dry-run`: 24 files, no tarball left in the repository.
- `node scripts/consumer-check.mjs --tsc <TypeScript 5.8.3>`: passed.
- The reviewer's adversarial oracle: 21 of 21 checks pass (17 of 21 on the reviewed code).
- The 10 new regression tests run against the reviewed source: 8 fail, as expected; the other 2 pin documented behavior (the range limit before merging, and the exact output budget).

**Untested environments.** Node.js 22 and 24 were not available on the development machine; CI covers them, and the code uses no API newer than Node 22.12. Windows and Linux were not run locally (CI runs Ubuntu). Browsers are unsupported: the core imports `node:crypto`.

Original results before this branch (version 0.3.0, same machine): 14 tests pass. The baseline CLI turned the FL-06 acceptance input (1,048,548 bytes) into 85,107,821 bytes of output, exit 0, 0.27 s, peak RSS 442 MB. Baseline inspect with `complete: true` reported a deployment right after two lost sequence numbers as observed; with `complete: false` it also lost the recovered deployment after an explicit reset.

## Benchmarks

`npm run bench` (`node scripts/bench.mjs`) runs each scenario in a fresh child process and reports wall time for the measured call and peak RSS (`process.resourceUsage().maxRSS`) for the whole process, input generation included. A bare Node process peaks at 44 MiB. Four runs on the machine above after the review fixes, Node.js 26.8.2, with other work running on the machine:

| Scenario | Input | Result | Time | Peak RSS |
| --- | --- | --- | --- | --- |
| inspect | 100,000 events, 1 rule with 2 requirements | 25,000 checks | 24–44 ms | 98–103 MiB |
| inspectWindow | 100,000 events, 6,249 missing ranges | 25,000 checks, 4,687 unknown | 46–73 ms | 120–123 MiB |
| resumeInspect | the same, in 100 calls of 1,000 events, snapshot stored as text between calls | 25,000 checks; final snapshot 87,365 bytes | 102–124 ms total | 93 MiB |
| encodedLength / JSON.stringify / encodeReport | report with 25,000 checks, space 2 | 7,488,971 bytes | 14–26 / 9–13 / 32–42 ms | 133–144 MiB |
| CLI, FL-06 acceptance input | 1,048,548 bytes, one 16,003-character identifier | exit 2, 0 stdout bytes | 4.5 ms | 57 MiB |
| CLI, ordinary input | 1,048,521 bytes, 20,000+ events | exit 0, 1,385,455 stdout bytes | 16 ms | 74 MiB |

The real `cli.js` process on the FL-06 acceptance input, measured with `/usr/bin/time -l`: 0.05 to 0.09 s, peak RSS 56,918,016 to 57,131,008 bytes, 0 stdout bytes (0.3.0: 0.27 s, 442,056,704 bytes, 85,107,821 stdout bytes). The 0.4.0 inspect runs within about 10 to 30 % of 0.3.0 on 100,000 events (own-property reads and the error guard). An interleaved A/B run of the reviewed code and the fixed code (4 rounds each of inspect, inspectWindow and resumeInspect) showed no difference beyond run-to-run noise: inspect 24–36 ms both, inspectWindow 47–53 ms against 48–56 ms, resumeInspect 103–108 ms against 103–118 ms.

Limitations: one machine, one Node version, synthetic inputs with a single rule; times are for warm-up-free single runs and vary by several milliseconds, more when the machine is busy. `encodeReport` costs about four times `JSON.stringify` alone, because it measures first and checks the length after. Resume time is dominated by snapshot validation and the JSON round trip of carried ranges, which grows with the number of ranges (at most 10,000).

## Before a release

Replay previous examples. Compare expected JSON outputs and errors, including unknown states. Test frozen input and repeated calls. Report operating system, Node version and test count. Mark untested environments explicitly. Run at least one independent oracle or property test for each new algorithm. Include one minimized regression for every bug found.

Regressions found while building 0.4.0, each kept as a test: sparse `require` and `expected` arrays reported `undefined` steps (sparse arrays are rejected instead of leaking undefined steps); an inherited `reset` on a polluted `Object.prototype` silently changed results (a polluted Object.prototype cannot supply fields); the test schema validator itself read `__proto__` through the prototype (malformed snapshots are rejected; the schema catches the structural cases, case "prototype key").

Found by the adversarial review, each kept as a test: holes in caller arrays and snapshots were filled from a polluted prototype (a polluted prototype cannot fill holes in caller arrays); `{}` and other non-snapshots reported `snapshot version` (snapshot checks run in order: format, version, then the exact key set); `-0` reached snapshot outputs (negative zero is normalized to 0 in every output); strict policy validation checked the scope before the rules (strict policy validation reports rule errors before a blank scope, as inspect does); API `maxChecks` had no upper bound (maxChecks above LIMITS.maxChecks is rejected, as the CLI flag is); `encodeReport` scanned a string longer than the budget (encodeReport rejects a string that cannot fit without scanning it); a resume reported `ambiguous sequence` or `event inside missing range` where the batch reported `conflicting replay` (a resume reports conflicts with retained events with the batch message and precedence); `WindowPolicy.version` rejected an explicit `undefined` under `exactOptionalPropertyTypes` (`tests/consumer/consumer.ts`). The documented range limit was corrected to match the code (the range limit counts the declared ranges before merging, and the merged result too).
