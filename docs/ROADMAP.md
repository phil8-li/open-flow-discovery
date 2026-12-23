# Delivery sequence

Reference baseline: FL-01 through FL-04. See [requirements](REQUIREMENTS.md) for acceptance details.

1. **FL-05 | Coverage intervals** (merged, 0.4.0). Add a separate inspectWindow API with closed sequence ranges for missing coverage. Do not alter inspect.

2. **FL-06 | Bounded output** (merged, 0.4.0). Introduce explicit maximum encoded bytes and checkpoint limits for the CLI before materializing large reports.

3. **FL-07 | Incremental replay** (merged, 0.4.0). Define a versioned snapshot and pure resume function carrying last sequence, per-rule state and coverage.

4. **FL-08 | Replay identity and snapshot compaction** (implemented on `feat/fl-08-replay-identity-compaction`, pending review). A replayed id cannot resurrect an approval across calls, and a snapshot stays bounded with 100,000 gaps.

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.

## Open questions for review

- **Status-only unknowns.** A check is unknown when any field could differ, including the reset or evidence witness (fixtures `positive/06` and `positive/11`). Some hosts may prefer `observed` whenever the status alone is certain. That would be a new option, not a change of the default.
- **CLI snapshots.** The CLI is stateless. A `--snapshot` mode would need a file contract and is not planned without a request.
