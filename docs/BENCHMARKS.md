# Benchmarks

All inputs are synthetic. Unless specified, times are single runs without warm-up, on a machine that also ran other work, so read them as orders of magnitude. Bytes and counts are deterministic.

## Streaming & 0.6.1+ core benchmarks

Measured on 2026-12-29 on Linux x86_64 (64 cores, 117 GiB RAM), Node.js v24.23.0, default V8 flags.

**Same-machine core comparison** — before (`d651f6a`) vs after (`975caab`), 5 interleaved trials via `node scripts/bench.mjs <scenario>`:

| Scenario | Input | Before (`d651f6a`) p50 / p95 (RSS) | After (`975caab`) p50 / p95 (RSS) |
| --- | --- | --- | --- |
| `inspect-100k-events` | 100k events, 25k checks | 78.8 / 102.4 ms (138 MiB) | 92.2 / 107.1 ms (146 MiB) |
| `window-100k-events-6k-ranges` | 100k events, 6,249 ranges, 25k checks | 158.0 / 162.6 ms (149 MiB) | 154.1 / 158.3 ms (156 MiB) |
| `resume-100k-events-in-100-chunks` | 100k events, 100 chunks, 25k checks | 507.8 / 532.1 ms (171 MiB) | 477.6 / 494.8 ms (170 MiB) |

**10M-line JSONL streaming CLI**

~~~sh
node scripts/bench.mjs stream-10m-single
node scripts/bench.mjs stream-10m-10k-streams
~~~

Each command generates its input in a temporary directory, then runs the CLI in a fresh process with the release preset, complete coverage and a checkpoint every million lines. Each stream cycles through review, publish and edit, starting at sequence zero. The single stream produces 3,333,333 observed checks. The interleaved workload has 10,000 streams of 1,000 lines each, giving 333 checks per stream or 3,330,000 total. Both end with pending work (exit 1). The command fails on incorrect counts or CLI peak RSS above 262,144 KiB. Fixture generation is excluded.

Local working tree based on `d5578ff`, macOS arm64, 18 logical CPUs, 48 GiB RAM, Node.js 26.8.2, default flags. Three trials per command, nearest-rank percentiles. RSS is the highest CLI peak across the three trials. These measurements describe the generated workloads only.

| Streams | Input bytes | Mean bytes per line | Output bytes | Time p50 / p95 | Peak RSS |
| --- | --- | --- | --- | --- | --- |
| 1 | 614,444,454 | 61.44 | 691,852,109 | 17.974 / 19.435 s | 162,576 KiB |
| 10,000 | 533,390,000 | 53.34 | 651,999,476 | 40.423 / 41.344 s | 221,280 KiB |

**Random-ID and crash-resume streaming** (`node scripts/bench.mjs <scenario>`, 3 trials each, default V8 flags, commit `975caab`):

- `stream-1m-random-ids` (1,000,000 lines, 1 flow, 72.38 B/line, 10,923 observed / 322,410 unknown / 967,230 unverified): median 3,993 ms / p95 4,444 ms, peak maxRSS 255 MiB (261,556 KiB <= 256 MiB; in-process fixture generation shares V8 heap and RSS plateaus at ~255.6 MiB through 2.4M lines).
- `stream-sigkill-resume` (1,000,000 lines, 59.44 B/line, `SIGKILL` after checkpoint at line 262,144, 333,333 checks): baseline median 2,412 ms / p95 2,420 ms, resume 1,745–1,795 ms, `byteIdentical: true` (3/3), peak maxRSS 250 MiB (255,652 KiB).

## Open per action with small batches (1 to 3 events)

A host that calls `openFlow` on every user action with 1 to 3 events per batch replays every uncheckpointed journal record on open, checking the snapshot's identity window on each record. Measured on macOS arm64, Node.js 24.22.3, 2026-12-24 (`node scripts/bench.mjs <scenario>`, Mulberry32 `seed: 14001`, in-memory store and index):

| Scenario | Events / actions | Settings | Total time | `openFlow` p50 / p95 | `append` p50 / p95 | Avg action (1st / 2nd half) | Max snapshot | Peak RSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `open-per-action-600-defaults-sync` | 600 / 298 | `checkpointEvery: 64`, `maxIdentityEntries: 1024`, sync index | 21,851 ms | 46.03 / 217.95 ms | 0.56 / 9.50 ms | 44.96 / 100.92 ms | 13,914 B | 134 MiB |
| `open-per-action-20k-tuned-sync` | 20,000 / 10,015 | `checkpointEvery: 1`, `maxIdentityEntries: 0`, sync index | 33,814 ms | 0.15 / 3.82 ms | 0.26 / 8.49 ms | 3.78 / 2.93 ms | 807 B | 230 MiB |
| `open-per-action-20k-tuned-async` | 20,000 / 10,015 | `checkpointEvery: 1`, `maxIdentityEntries: 0`, async index | 29,186 ms | 0.14 / 1.00 ms | 0.26 / 2.80 ms | 3.60 / 2.21 ms | 729 B | 228 MiB |

With default bounds (`checkpointEvery: 64`, `maxIdentityEntries: 1024`), median open cost is ~300x higher because each open re-evaluates up to 63 journal records against a 1,024-entry identity window. For an open-per-action host, pair an identity index with `maxIdentityEntries: 0` and `checkpointEvery: 1` (or a small number): latency stays flat across 20,000 events and snapshot size stays under 1 KB.

## FL-13 asynchronous remote identity index

10,000 events with random non-monotonic string IDs across 100 batches of 100 events, `maxIdentityEntries: 0`, `checkpointEvery: 16`, Mulberry32 (`seed: 13001`). Three trials per scenario on macOS arm64, Node.js 22.23.5, 2026-12-23 (bare Node baseline: 51 MiB peak RSS; raw JSONL in `evidence/fl-13/bench-r1-fixes.jsonl`).

1. **Zero-delay local overhead** (`node --expose-gc scripts/bench.mjs async-identity-index-local`, no simulated RPC delay):

| Metric | Trial 1 | Trial 2 | Trial 3 |
| --- | --- | --- | --- |
| Events / batches (batch size) | 10,000 / 100 (100) | 10,000 / 100 (100) | 10,000 / 100 (100) |
| `getMany` / `commit` calls (calls per batch) | 100 / 100 (2) | 100 / 100 (2) | 100 / 100 (2) |
| Checks (unknown) | 2,500 (0) | 2,500 (0) | 2,500 (0) |
| Total wall time | 41 ms | 42 ms | 41 ms |
| Batch latency p50 / p95 / max | 0.3 / 0.7 / 3.3 ms | 0.3 / 0.8 / 3.3 ms | 0.3 / 0.8 / 3.2 ms |
| Peak heap / peak RSS | 12.2 / 65 MiB | 12.2 / 65 MiB | 12.1 / 65 MiB |
| Final snapshot | 763 bytes | 763 bytes | 763 bytes |

2. **Simulated remote delay** (`node --expose-gc scripts/bench.mjs async-identity-index-remote`, 2–6 ms base latency + 5 % tail spike of 10–16 ms per RPC):

| Metric | Trial 1 | Trial 2 | Trial 3 |
| --- | --- | --- | --- |
| Events / batches (batch size) | 10,000 / 100 (100) | 10,000 / 100 (100) | 10,000 / 100 (100) |
| `getMany` / `commit` calls (calls per batch) | 100 / 100 (2) | 100 / 100 (2) | 100 / 100 (2) |
| Checks (unknown) | 2,500 (0) | 2,500 (0) | 2,500 (0) |
| Total wall time | 1,107 ms | 1,126 ms | 1,155 ms |
| Batch latency p50 / p95 / max | 10.5 / 18.3 / 25.1 ms | 10.9 / 18.5 / 25.2 ms | 10.9 / 20.0 / 24.9 ms |
| Peak heap / peak RSS | 11.5 / 63 MiB | 11.5 / 64 MiB | 11.5 / 64 MiB |
| Final snapshot | 763 bytes | 763 bytes | 763 bytes |

Batched RPCs hold steady at exactly 2 calls per batch (one `getMany` and one `commit`), verifying every random ID with zero `unknown` checks and a 763-byte snapshot. Tail latency under zero delay can exceed 1 ms on a loaded machine (measured p50 0.3 ms, p95 0.7–0.8 ms, max 3.2–3.3 ms here; higher under concurrent load).

## FL-08 design experiment

Two designs bound a snapshot. Both are prototyped in [experiments/fl-08-prototypes.mjs](https://github.com/phil8-li/open-flow-discovery/blob/main/experiments/fl-08-prototypes.mjs) (repository only, not packed). Run it with `node experiments/fl-08-prototypes.mjs`. Linux x64, Node.js 22.23.2, 2026-12-23.

- **A (shipped):** an exact window of 1,024 recent ids plus the highest forgotten id, and power-of-two envelopes with exact counts for old ranges, 64 ranges kept exact.
- **B (rejected):** a Bloom filter over all ids (5 hashes), and old ranges rounded out to fixed buckets.

**Identity.** 1 % of the events reuse an older id. A false clear is a reused id taken for new. A false doubt is a new id that could not be verified. A proven conflict fails the call as the batch does.

| Events, ids | Design | False clears | False doubts | Proven conflicts | State |
| --- | --- | --- | --- | --- | --- |
| 100,000 increasing | A | 0 | 0 % | 63 of 991 | 23.6 KB |
| | B, 16 KiB | 0 | 42.5 % | 0 | 21.8 KB |
| | B, 128 KiB | 0 | 0.15 % | 0 | 174.8 KB |
| 1,000,000 increasing | A | 0 | 0 % | 92 of 10,062 | 25.7 KB |
| | B, 16 KiB | 0 | 94.0 % | 0 | 21.8 KB |
| | B, 128 KiB | 0 | 52.6 % | 0 | 174.8 KB |
| 100,000 random | A | 0 | 98.7 % | 63 of 991 | 53.4 KB |
| | B, 16 KiB | 0 | 42.6 % | 0 | 21.8 KB |
| | B, 128 KiB | 0 | 0.14 % | 0 | 174.8 KB |
| 1,000,000 random | A | 0 | 99.9 % | 92 of 10,062 | 54.4 KB |
| | B, 128 KiB | 0 | 52.6 % | 0 | 174.8 KB |

Both designs cost 0.15 to 0.5 s for 1,000,000 events.

**Coverage.** Compared with a scan that keeps every range.

| Input | Design | False clears | False unknowns | Reported lost (true) | State | Time |
| --- | --- | --- | --- | --- | --- | --- |
| 100,000 gaps, 5,000 events per call | keep all (0.4 without its limit) | 0 | 0 | 100,000 (100,000) | 1,563 KB | 2.0 s |
| | A | 0 | 0 | 100,000 (100,000) | 3.3 KB | 0.2 s |
| | B, width 64 | 0 | 0 | 600,000 (100,000) | 0.04 KB | 0.15 s |
| 20,000 gaps, 51 events per call | A | 0 | 0 | 20,000 (20,000) | 4.0 KB | 0.4 s |
| | B, width 64 | 0 | 2,696 | 820,000 (20,000) | 0.04 KB | 0.2 s |
| | B, width 4096 | 0 | 3,903 | 820,000 (20,000) | 0.04 KB | 0.2 s |

**Decision: A.**

- Neither design clears a reused id. The difference is in what else they get wrong.
- A is exact without limit for increasing ids. B saturates: it doubts most new ids at a point that depends on its size, and the size is fixed when the stream starts.
- A proves the conflicts it can see and fails as the batch does. B can never tell a reuse from a hash collision, so it can never report one.
- B's buckets call observed sequence numbers lost. That contradicts the input and turns checks at call boundaries into false unknowns. A counts exactly what is missing.
- **Where B is better:** random ids on streams between 1,024 and roughly 100,000 events, for 175 KB of opaque state. A leaves those checks `unknown`. The host identity index covers that case exactly and without a size to choose, so B was not added next to it.

## One million events

`node scripts/bench.mjs durable-1m-events`: one stream through `openFlow` and the file store, 1,000 batches of 1,000 events, every record synced, a checkpoint every 16 batches, one lost sequence number after every ten events, `maxRanges` 256. The second run drops everything in memory and recovers from the files every 7 batches. Linux x64, Node.js 22.23.2, 2026-12-23.

| | Uninterrupted | 142 restarts |
| --- | --- | --- |
| Checks (unknown) | 250,000 (74,999) | 250,000 (74,999) |
| SHA-256 of the final snapshot, first 16 digits | `4b8e6f731571b393` | `4b8e6f731571b393` |
| Lost sequence numbers accounted for | 99,999 | 99,999 |
| Time | 8.7 s | 13.7 s |
| Heap after collection, at 20, 40, 60, 80 and 100 % | 5.8, 5.9, 5.9, 5.9, 5.9 MiB | 5.9, 5.9, 5.9, 6.0, 6.0 MiB |
| RSS, at the same points | 98, 98, 97, 98, 98 MiB | 108, 108, 109, 108, 107 MiB |
| Peak RSS (bare Node: 63 MiB) | 105 MiB | 116 MiB |
| Largest snapshot | 36,373 bytes | 36,373 bytes |
| Largest size on disk | 451,931 bytes | 451,931 bytes |

Nothing grows with the number of events. The snapshot holds 1,024 ids, 256 ranges and at most 64 envelopes.

## All scenarios

`npm run bench` runs each scenario in a fresh child process and reports wall time for the measured call and peak RSS for the whole process, input generation included. Same machine and day; 0.4.0 is the code of `main`, three runs each, interleaved.

| Scenario | Input | Result | 0.5.0 | 0.4.0 |
| --- | --- | --- | --- | --- |
| inspect | 100,000 events, 1 rule with 2 requirements | 25,000 checks | 100–103 ms | 114–115 ms |
| inspectWindow | 100,000 events, 6,249 missing ranges | 25,000 checks, 4,687 unknown | 167–189 ms | 164–184 ms |
| resumeInspect | the same, in 100 calls, snapshot stored as text between calls | 25,000 checks | 555–633 ms, 112,686 bytes | 388–432 ms, 87,365 bytes |
| comparePolicies | 100,000 events, two policies | 25,000 changed | 483 ms | |
| encodedLength / JSON.stringify / encodeReport | report with 25,000 checks, space 2 | 7,488,971 bytes | 42 / 28 / 88 ms | |
| CLI, FL-06 acceptance input | 1,048,548 bytes, one 16,003-character identifier | exit 2, 0 stdout bytes | 23 ms | |
| CLI, ordinary input | 1,048,521 bytes | exit 0, 1,385,455 stdout bytes | 63 ms | |

A resume costs about 1.4 times as much as in 0.4, because it validates and writes 1,024 ids per call. With increasing ids, `maxIdentityEntries: 0` avoids that.

100,000 single-sequence gaps, from `tests/identity.test.js`: largest snapshot 4,661 bytes with `maxRanges` 1, 5,670 bytes with 64, 164,649 bytes with the default 10,000. These are without a window of ids; the default window adds about 25 KB. Without compaction the ranges alone take 1.5 MB.

Limitations: one shared machine, synthetic inputs with a single rule, no warm-up. Sync speed depends on the disk.

## Results for 0.4.0

macOS 27.2.1 (arm64, Apple M5 Pro), Node.js 26.8.2, 2026-12-22. A bare Node process peaks at 44 MiB. Four runs after the review fixes, with other work running on the machine:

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
