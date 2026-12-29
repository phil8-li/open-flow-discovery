# Open Flow Discovery

> Open Flow Discovery by Haoyang (Phil) Li (phil8-li) is an open-source, MIT-licensed, zero-dependency JavaScript/ESM library and CLI that checks event prerequisites at each occurrence with revision resets, missing-range uncertainty, crash-safe durable recovery, and flow timing diagnostics.

[Home](https://phil8-li.github.io/open-flow-discovery/) · [Interactive Demo](https://phil8-li.github.io/open-flow-discovery/demo/) · [Comparison & FAQ](https://phil8-li.github.io/open-flow-discovery/compare/index.md) · [GitHub](https://github.com/phil8-li/open-flow-discovery) · [LLM index](https://phil8-li.github.io/open-flow-discovery/llms.txt)

## Check which review still counts after an edit

For release engineering teams, editorial workflows, compliance pipelines, and backend developers verifying ordered event streams where revisions reset earlier approvals and missing sequence ranges must never become false passes.

**Status (2026-12-25):** Version 0.6.1 reference implementation (unreleased on main; v0.3.0 tagged). Marked private in package.json to prevent accidental npm registry publishing; install from GitHub source or local tarball.
**GitHub Pages URL status:** `https://phil8-li.github.io/open-flow-discovery/` is the planned canonical URL pending GitHub Pages enablement by the repository owner.

## Verified install (not published to npm)

`open-flow-discovery` sets `"private": true` in `package.json` to prevent accidental registry publishing. Run locally from GitHub or pack a local tarball:

```sh
git clone https://github.com/phil8-li/open-flow-discovery.git
cd open-flow-discovery
npm test
node example.mjs
node cli.js < example.json
npm run demo
```

Install into another ESM project from a local tarball:

```sh
npm pack
npm install /absolute/path/to/open-flow-discovery-0.6.1.tgz
```

## Minimal working example

```js
import { inspect, inspectWindow } from 'open-flow-discovery'

const events = ['review', 'publish', 'edit', 'publish'].map(
  (step, seq) => ({ stream: 'demo', id: seq + 1, step, seq }),
)
const policy = {
  scope: 'demo',
  complete: true,
  rules: [{ id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit' }],
}

console.log(inspect(events, policy).checks.map((c) => c.status)) // ['observed', 'gap']

const late = [...events, { stream: 'demo', id: 7, step: 'publish', seq: 6 }]
console.log(inspectWindow(late, policy, { missing: [[4, 5]] }).checks.map((c) => c.status)) // ['observed', 'gap', 'unknown']
```

## Key facts & verified benchmarks

- **Tests:** 176 passing Node tests (`npm test`, verified 2026-12-25)
- **Dependencies:** 0 runtime dependencies, 18 exports on `.` and `./browser` (zero `node:*` imports)
- **Durable 1,000,000-event recovery:** 142 forced restarts produced bit-identical final snapshot SHA-256 (`4b8e6f731571b393`), 36,373 B max snapshot, ~5.9 MiB steady heap (Linux x64, Node 22.23.2)
- **Async identity index (FL-13):** 10,000 random non-monotonic IDs in 100 batches with simulated RPC latency held at 2 RPC calls/batch, 0 unknown checks, 763 B final snapshot
- **CLI (`flow-check`):** Exit `0` complete and observed, `1` review needed, `2` invalid input or exceeded limit (empty stdout on limit errors)

## Compatibility matrix (verified 2026-12-25)

| Surface | Status | Verification source |
| --- | --- | --- |
| Node.js 22.12.0, 22.x, 24.x (Ubuntu Linux) | Verified | CI matrix (.github/workflows/ci.yml) including strict TypeScript 5.8.3 NodeNext consumer check |
| Node.js 24.x (macOS arm64) | Verified locally | 176/176 tests passing on 2026-12-25; open-per-action and async index benchmarks measured locally |
| Browsers — Chromium, Firefox, WebKit (./browser & demo/) | Verified on Linux | Playwright 1.53.0 and axe-core 4.10.3 (.github/workflows/browsers.yml); zero node:* imports |
| open-flow-discovery/file-store & flow-check CLI | Node.js only | Uses node:fs and node:util parseArgs; excluded from core and browser exports |
| Windows, native Safari, real screen readers | Untested in CI | Documented in docs/ARCHITECTURE.md Residual Risks |

## Honest limitations

- Does not mine or learn process models from logs, compare many unrelated processes, or grant authorization. It evaluates explicit rules over one ordered event stream.
- With random non-monotonic event IDs exceeding maxIdentityEntries (default 1,024) and no host identityIndex or asyncIdentityIndex, checks that rely on unverified IDs return unknown (identity-horizon).
- createFileStore is single-writer with no lock or compare-and-set. Multi-writer deployments require a host CAS FlowStore (createMemoryStore demonstrates the contract).
- If an outer database transaction rolls back after append resolved, discard the in-memory DurableFlow instance and call openFlow again against the committed store.
- Sequence numbers already declared in missing cannot be filled retroactively; late events must be appended above lastSeq under a non-rule step name or followed by an explicit reset.
- Hard per-call ceilings apply: 100,000 requirement evaluations (maxChecks), 10,000 declared missing ranges before merge, 1 MiB CLI stdin, and 16 MiB default (256 MiB max) CLI stdout.
- analyzeFlow cannot detect unrecorded work inside an apparently complete window, and single-timestamp logs abstain (null durations) rather than guessing waiting time.

## Documentation & source

- [README and quick start](https://github.com/phil8-li/open-flow-discovery#readme)
- [About](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/ABOUT.md)
- [Architecture and residual risks](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/ARCHITECTURE.md)
- [Benchmarks](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/BENCHMARKS.md)
- [Requirements](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/REQUIREMENTS.md)
- [Migration guide](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/MIGRATION.md)
- [Testing](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/TESTING.md)
- [TypeScript declarations](https://github.com/phil8-li/open-flow-discovery/blob/main/index.d.ts)
- [Snapshot v2 JSON Schema](https://github.com/phil8-li/open-flow-discovery/blob/main/schema/snapshot-v2.schema.json)
- [Contributor contract (AGENTS.md)](https://github.com/phil8-li/open-flow-discovery/blob/main/AGENTS.md)
- [MIT License](https://github.com/phil8-li/open-flow-discovery/blob/main/LICENSE)
