# Open Flow Discovery — engineering handoff

**State:** reference core and synthetic tests included. No production readiness claim. Read [requirements](REQUIREMENTS.md), [architecture](ARCHITECTURE.md), [testing](TESTING.md) and [roadmap](ROADMAP.md).

**Reproduce first:** run npm test and node example.mjs. Inspect [index.js](../index.js), [types](../index.d.ts) and [tests](../index.test.js). Compare with this scenario:

An edit follows a successful deployment. No later deployment occurs. Keep the old check, but report the new cycle as pending. One late review cannot repair a past deployment.

**First assignment: FL-05 — Coverage intervals**

Add a separate inspectWindow API with closed sequence ranges for missing coverage. Do not alter inspect.

A gap that could hide a reset forces unknown. A later explicit reset with all fresh evidence restores confidence for the new cycle only. Test adjacent, overlapping and invalid ranges.

Before coding, write down one ambiguous case and the expected behavior. Add a failing regression, implement the smallest compatible interface and test from a real packed consumer. Deliver a branch with the original and updated results, documented API, failure modes, migration notes and the next unresolved ticket. Do not require any outside context or claim that planned work is implemented.
