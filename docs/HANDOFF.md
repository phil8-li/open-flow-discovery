# Open Flow Discovery — engineering handoff

**State:** version 0.4.0 on the review branch `feat/fl-05-07`. FL-05, FL-06 and FL-07 are implemented and tested, and hardened after a cross-family adversarial review (5 minor findings and 2 nits, all fixed with regression tests; see below). They are not merged or released, and need human review. No production readiness claim. Read [requirements](REQUIREMENTS.md), [architecture](ARCHITECTURE.md), [testing](TESTING.md) and [roadmap](ROADMAP.md).

**Reproduce first:** run npm test and node example.mjs. Inspect [index.js](../index.js), [the modules in src](../src), [types](../index.d.ts) and [tests](../index.test.js) with [the new test files](../tests). Compare with this scenario:

An edit follows a successful deployment. No later deployment occurs. Keep the old check, but report the new cycle as pending. One late review cannot repair a past deployment.

## What changed

| Ticket | Before (0.3.0) | After (0.4.0) |
| --- | --- | --- |
| FL-05 | Coverage was one boolean. With sequences 4 and 5 lost, `complete: true` reported deployment 6 as observed; `complete: false` also hid the recovered deployment 10. | `inspectWindow(events, policy, {missing: [[4, 5]]})` reports 3 observed, 6 unknown (`hidden: [4, 5]`), 10 observed. Pending rules split into `untriggered` and `undetermined`. |
| FL-06 | The CLI printed whatever the report was: a 1,048,548-byte input produced 85,107,821 bytes, peak RSS 442 MB. | `--max-output-bytes` and `--max-checks`, enforced before any report text exists. The same input exits 2 with 0 bytes on stdout in 0.05 s, peak RSS 54 MiB. |
| FL-07 | No incremental API. | `createSnapshot` and `resumeInspect` with snapshot v1. Every split of every fixture equals the batch, and the final snapshot does not depend on the split. |
| Hardening | Fields could come from `Object.prototype`; sparse arrays leaked `undefined` steps; some invalid input escaped as a TypeError. | Own-property reads, dense-array checks and one `FlowError` type with fixed messages and stable codes. Outputs of 0.3 functions are unchanged for valid input. |

## Adversarial review fixes

The review found no critical or major bugs. Each finding below was reproduced first, then fixed with a minimized regression test that fails on the reviewed code (except the two marked "pins"), in `npm test`:

| Finding | Fix | Regression test |
| --- | --- | --- |
| Holes in caller arrays read inherited elements when a prototype defines that index | Own-element reads in events, rules, `require`, `expected`, ranges and snapshots | a polluted prototype cannot fill holes in caller arrays |
| A non-snapshot object reported `snapshot version` | Format first, then version, then the key set | snapshot checks run in order: format, version, then the exact key set |
| `-0` reached snapshots through the policy version, an event sequence or a carried range | Accepted numbers normalized with `+ 0` | negative zero is normalized to 0 in every output |
| Docs said the range limit applies after merging | Docs and `LIMITS` comment now say before merging; behavior kept for DoS safety | the range limit counts the declared ranges before merging, and the merged result too (pins) |
| Strict policy validation checked the scope before the rules | Scope checked after the rules, as inspect does and as documented | strict policy validation reports rule errors before a blank scope, as inspect does |
| API `maxChecks` had no upper bound (nit) | 1 to 100,000, as `--max-checks` | maxChecks above LIMITS.maxChecks is rejected, as the CLI flag is |
| `encodeReport` scanned a huge string before failing (nit) | Length lower bound checked before the scan | encodeReport rejects a string that cannot fit without scanning it; property: encodeReport fits at exactly its encoded size and fails one byte below (pins) |
| `WindowPolicy.version` rejected an explicit `undefined` under `exactOptionalPropertyTypes` (nit) | `version?: string \| number \| undefined` | `tests/consumer/consumer.ts` (strict typecheck in the consumer check) |
| Residual risk: a resume reported `ambiguous sequence` where the batch reported `conflicting replay` | Retained events take part in normalization, so conflicts with them follow the batch precedence | a resume reports conflicts with retained events with the batch message and precedence; property: a resume fails as the batch does, unless it must report a stale event |

The reviewer's own oracle (21 checks) passes 21/21 on this tree; it passed 17/21 on the reviewed code.

## Residual risks

The full list, with status, is in the [architecture](ARCHITECTURE.md#residual-risks). In short:

1. Verified on macOS arm64 with Node.js 26.8.2 only. Node 22, Node 24 and Ubuntu run in CI, which has not run for this branch yet.
2. A resume detects id reuse only against retained events, and carried ranges count toward the 10,000-range limit for the life of a snapshot (FL-08).
3. An event at or below `lastSeq` that the snapshot no longer holds fails with `stale event`, where the batch could report another error or accept it.
4. An unstable getter passed to `encodeReport` cannot return over-budget text, but `JSON.stringify` builds that text once before the length check rejects it.
5. More than 10,000 declared ranges fail even when they would merge to fewer.

## Decisions written down before coding

1. **Fresh evidence after a gap, without an explicit reset** (`fixtures/positive/06`): unknown. The status alone would be certain, but the cycle start and its reset witness are not. This follows the requirement wording: only "a later explicit reset with all fresh evidence restores confidence for the new cycle only".
2. **An observed event inside a missing range** is rejected (`event inside missing range`): sequence numbers are unique, so an observed one is not lost.
3. **Replays across calls** are accepted only when the snapshot can prove them identical (the last event, or the latest event of a policy step). Anything else at or below `lastSeq` is `stale event`.
4. **Limits come from the host.** The CLI takes them from flags; the input JSON cannot raise them.

## Failure modes

Every failure is a `FlowError` with a fixed message and a stable code; the table is in the [architecture](ARCHITECTURE.md#errors). The CLI maps every failure to exit 2 and empty stdout, with one of three stderr messages (invalid input, output limit, check limit) or the usage text for invalid flags.

## Migration notes

Valid 0.3 calls behave the same. Invalid input now always fails with a `FlowError`; inherited fields and sparse arrays are rejected, also when a prototype defines the missing index; the CLI rejects unknown input keys and, by default, reports larger than 16 MiB. The new APIs accept `maxChecks` from 1 to 100,000 and at most 10,000 declared ranges. Details: [migration](ARCHITECTURE.md#migration-from-03-to-04).

## Next ticket

FL-08 | Cross-call identity and snapshot compaction (proposed in the [roadmap](ROADMAP.md#next-unresolved-ticket)). Known limitations it addresses: a resume detects id reuse only against retained events, and carried ranges count toward the 10,000-range limit for the life of a snapshot.

Before coding, write down one ambiguous case and the expected behavior. Add a failing regression, implement the smallest compatible interface and test from a real packed consumer. Deliver a branch with the original and updated results, documented API, failure modes, migration notes and the next unresolved ticket. Do not require any outside context or claim that planned work is implemented.
