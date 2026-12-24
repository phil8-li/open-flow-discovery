# Delivery sequence

See [requirements](REQUIREMENTS.md) for acceptance details and tests.

| Ticket | Status |
| --- | --- |
| FL-01 to FL-04, reference behavior | merged, 0.3.0 |
| FL-05, coverage intervals | merged, 0.4.0 |
| FL-06, bounded output | merged, 0.4.0 |
| FL-07, incremental replay | merged, 0.4.0 |
| FL-08, replay identity and snapshot compaction | merged, 0.5.0 |
| FL-09, durable recovery | merged, 0.5.0 |
| FL-10, process diagnostics | merged, 0.5.0 |
| FL-11, replay demo | merged, 0.5.0; accessibility review fixes on `feat/fl-13-async-identity-index` |
| FL-12, policy versions and browser entry | merged, 0.5.0 |
| FL-13, asynchronous identity index | implemented, 0.6.0, branch `feat/fl-13-async-identity-index`; host-review fixes in 0.6.1 on `feat/dr-flow-discovery` |

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.

## Next unresolved ticket

None assigned. Open candidates for review are listed below.

## Open questions for review

- **Status-only unknowns.** A check is unknown when any field could differ, including the reset or evidence witness (fixtures `positive/06` and `positive/11`). Some hosts may prefer `observed` whenever the status alone is certain. That would be a new option, not a change of the default.
- **CLI snapshots.** The CLI is stateless. A `--snapshot` mode would need a file contract and is not planned without a request.
- **Random ids without an index.** A Bloom filter would keep more of them verifiable up to a chosen stream length ([experiment](BENCHMARKS.md#fl-08-design-experiment)). It was left out because the index is exact.
