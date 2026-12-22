# Delivery sequence

Reference baseline: FL-01 through FL-04. See [requirements](REQUIREMENTS.md) for acceptance details.

1. **FL-05 | Coverage intervals** (open). Add a separate inspectWindow API with closed sequence ranges for missing coverage. Do not alter inspect.

2. **FL-06 | Bounded output** (open). Introduce explicit maximum encoded bytes and checkpoint limits for the CLI before materializing large reports.

3. **FL-07 | Incremental replay** (open). Define a versioned snapshot and pure resume function carrying last sequence, per-rule state and coverage.

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.
