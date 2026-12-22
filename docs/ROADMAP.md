# Delivery sequence

Reference baseline: FL-01 through FL-04. See [requirements](REQUIREMENTS.md) for acceptance details.

1. **FL-05 | Coverage intervals** (implemented on `feat/fl-05-07`, pending review). Add a separate inspectWindow API with closed sequence ranges for missing coverage. Do not alter inspect.

2. **FL-06 | Bounded output** (implemented on `feat/fl-05-07`, pending review). Introduce explicit maximum encoded bytes and checkpoint limits for the CLI before materializing large reports.

3. **FL-07 | Incremental replay** (implemented on `feat/fl-05-07`, pending review). Define a versioned snapshot and pure resume function carrying last sequence, per-rule state and coverage.

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.

## Next unresolved ticket

4. **FL-08 | Cross-call identity and snapshot compaction** (proposed, open). A resume detects id reuse only against retained events, and carried missing ranges count toward the 10,000-range limit for the life of a snapshot. Proposal: an optional, bounded window of recent ids in the snapshot (a v2 format that still reads v1), and compaction of ranges that can no longer affect any rule, reported explicitly as a coverage summary.

   Acceptance test — Reusing an id within the window fails across calls exactly as in a batch. A stream with 100,000 single-sequence gaps resumes without `range limit` while every check still equals the batch. v1 snapshots resume unchanged.

   This addresses residual risks 2 and 3 in the [architecture](ARCHITECTURE.md#residual-risks). Conflicts with retained events already fail exactly as in a batch since the adversarial review fixes.

## Open questions for review

- **Status-only unknowns.** A check is unknown when any field could differ, including the reset or evidence witness (fixtures `positive/06` and `positive/11`). Some hosts may prefer `observed` whenever the status alone is certain. That would be a new option, not a change of the default.
- **CLI snapshots.** The CLI is stateless. A `--snapshot` mode would need a file contract and is not planned without a request.
