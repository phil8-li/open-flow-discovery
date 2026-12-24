# Contributor contract

Read docs/HANDOFF.md, docs/REQUIREMENTS.md and docs/ARCHITECTURE.md first. Inspect git status, index.js, index.d.ts, index.test.js and tests/. Reproduce the example before changing a public interface. Start at the first open ticket in docs/ROADMAP.md unless another one is assigned.

Work from this repository alone. Use only synthetic, redistributable inputs. Never require sibling source, private credentials, external services or production logs. No automatic publishing, user permissions, data collection, analytics or model calls. Keep runtime dependencies optional unless an explicit design review documents the tradeoff.

For each change reproduce a failing case first. Preserve old tests. Update code, declarations, installed consumer example, failure tests and docs together. The core and everything browser.js reaches must not import a Node.js module. After a change there, run node scripts/build-demo.mjs. After a change in demo/, run node scripts/browser-check.mjs. Follow docs/TESTING.md. Report exact commands, results, remaining limitations and next ticket. Do not mark untested requirements complete. Preserve MIT and attribution. Use a review branch. Do not merge or publish a release on your own.
