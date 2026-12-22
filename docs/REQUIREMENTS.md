# Product requirements

## Users and acceptance story

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

An edit follows a successful deployment. No later deployment occurs. Keep the old check, but report the new cycle as pending. One late review cannot repair a past deployment.

## Reference behavior

- **FL-01** Reject conflicting replay, mixed streams and ambiguous sequence numbers. Ignore identical replay even if unrelated metadata differs.

- **FL-02** At each trigger return only earlier evidence in the current cycle. Requirements may occur in either order. Repeated triggers reuse evidence until the declared reset.

- **FL-03** Mark every check unknown for an incomplete window. A reset after the final trigger must keep the historical check and put that rule in untriggered.

- **FL-04** Preserve discover for linear consumers. CLI exit 0 requires full coverage, every current trigger and no historical gaps. Return 1 for review and 2 for invalid input.

## Open deliverables

### FL-05 | Coverage intervals

Add a separate inspectWindow API with closed sequence ranges for missing coverage. Do not alter inspect.

Acceptance test — A gap that could hide a reset forces unknown. A later explicit reset with all fresh evidence restores confidence for the new cycle only. Test adjacent, overlapping and invalid ranges.

### FL-06 | Bounded output

Introduce explicit maximum encoded bytes and checkpoint limits for the CLI before materializing large reports.

Acceptance test — A 1 MiB input that repeats a long identifier must fail deterministically without partial JSON when the output budget is exceeded.

### FL-07 | Incremental replay

Define a versioned snapshot and pure resume function carrying last sequence, per-rule state and coverage.

Acceptance test — Split each example at every boundary. Combined checks must equal batch output. Reject wrong policy versions and cross-stream snapshots.

## Non-functional requirements

- Deterministic output for the same ordered JSON inputs. Reject invalid boundaries before returning results. Never change caller data.
- Core code must work offline in an unrelated Node project. No shell, server or framework should be needed to consume the API.
- Distinguish incomplete evidence from a verified success. No output authorizes a real-world action.
- Keep documented public contracts compatible. Specify migration behavior and old fixtures before introducing incompatible schema changes.
- Publish benchmark input sizes, runtime, environment, memory observations and limitations before making performance claims.
