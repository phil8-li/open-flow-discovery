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
| FL-11, replay demo | merged, 0.5.0; accessibility fixes merged in 0.6.1 |
| FL-12, policy versions and browser entry | merged, 0.5.0 |
| FL-13, asynchronous identity index | merged with host-review fixes in 0.6.1 (pull request #5) |
| Multi-reset rules (`reset: string \| string[]`), `FlowError.line` & onboarding fixes | merged, 0.6.1 |
| Common log parsers (CSV, XES, OCEL 2.0), tied-order semantics & 3 presets | merged, 0.6.1 |
| Checkpoint-rewind backfill & immutable revisions (`createFlowHistory`, `backfillInspect`) | merged, 0.6.1 |
| Human + machine explanations (`explainCheck`, `explainReport`, `explainDiscover`, `explainLog`, `--explain`) | merged on `feat/explain-and-docs` |
| Bounded JSONL streaming (`open-flow-discovery/stream`, `flow-check-stream`) | in progress on `feat/jsonl-stream-and-og` |

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.

## Next unresolved ticket

None assigned. Open candidates for review are listed below.

## Open questions for review

- **Overall verdict helper (`assessReport`) alongside `report.complete` (proposal, awaiting owner decision).** Keep `report.complete` unchanged (it repeats what the policy declared; adding a new field to existing reports would break pinned 0.3–0.6 outputs and `openFlow` `stateDigest` verification on existing durable stores). Instead, add a separate pure function `assessReport(report)` returning `{verdict, reasons}`, with zero migration impact. First matching row wins for `verdict`; `reasons` lists every condition that holds:

| Condition | `verdict` |
| --- | --- |
| Any check has status `gap` | `gap` |
| Any check is `unknown`, or `complete` is `false`, or `coverage.missing` is non-empty, or `coverage.compacted` is present, or `undetermined` is non-empty | `unknown` |
| `untriggered` is non-empty | `pending` |
| Otherwise | `clear` |

  `clear` matches today's CLI exit 0. For a resumed report, the verdict covers that batch's checks only (plus cumulative `untriggered`, `undetermined`, and `coverage`). **Decision needed:** approve `assessReport` as a separate function with these four verdict values (`gap`, `unknown`, `pending`, `clear`)?
- **Status-only unknowns.** A check is unknown when any field could differ, including the reset or evidence witness (fixtures `positive/06` and `positive/11`). Some hosts may prefer `observed` whenever the status alone is certain. That would be a new option, not a change of the default.
- **CLI snapshots.** The CLI is stateless. A `--snapshot` mode would need a file contract and is not planned without a request.
- **Random ids without an index.** A Bloom filter would keep more of them verifiable up to a chosen stream length ([experiment](BENCHMARKS.md#fl-08-design-experiment)). It was left out because the index is exact.
