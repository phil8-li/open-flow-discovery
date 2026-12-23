# Benchmarks

All inputs are synthetic. Times are single runs without warm-up, on a machine that also ran other work, so read them as orders of magnitude. Bytes and counts are deterministic.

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
