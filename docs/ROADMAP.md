# Delivery sequence

See [requirements](REQUIREMENTS.md) for acceptance details and tests.

| Ticket | Status |
| --- | --- |
| FL-01 to FL-04, reference behavior | merged, 0.3.0 |
| FL-05, coverage intervals | merged, 0.4.0 |
| FL-06, bounded output | merged, 0.4.0 |
| FL-07, incremental replay | merged, 0.4.0 |
| FL-08, replay identity and snapshot compaction | 0.5.0, pending review, branch `feat/fl-08-replay-identity-compaction` |
| FL-09, durable recovery | 0.5.0, pending review, branch `feat/fl-09-12-durable-metrics-ui-versioning` |
| FL-10, process diagnostics | same branch |
| FL-11, replay demo | same branch |
| FL-12, policy versions and browser entry | same branch |

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.

## Next unresolved ticket

**FL-13 | Asynchronous identity index** (proposed, open). `identityIndex` is synchronous, so a host with a remote database must read the ids of a batch first. Proposal: `openFlow` accepts an adapter with `getMany` and `commit` that may return promises, reads the ids of a batch once, and writes after the journal.

Acceptance test — Every crash test of FL-09 passes with an asynchronous index that can also fail before and after each write.

## Open questions for review

- **Status-only unknowns.** A check is unknown when any field could differ, including the reset or evidence witness (fixtures `positive/06` and `positive/11`). Some hosts may prefer `observed` whenever the status alone is certain. That would be a new option, not a change of the default.
- **CLI snapshots.** The CLI is stateless. A `--snapshot` mode would need a file contract and is not planned without a request.
- **Random ids without an index.** A Bloom filter would keep more of them verifiable up to a chosen stream length ([experiment](BENCHMARKS.md#fl-08-design-experiment)). It was left out because the index is exact.
