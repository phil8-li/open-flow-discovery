# Architecture

## Contract

[Declarations](../index.d.ts) describe input and output fields. The pure entry point is [index.js](../index.js). Start with [the runnable consumer](../example.mjs).

discover(events, options) compares a linear path. inspect(events, policy) sorts one stream, deduplicates exact replays, and indexes rules by trigger. A forward scan tracks the most recent prerequisite and reset. Checks describe history. untriggered lists each rule with no checkpoint since its own latest reset. Unknown coverage cannot yield a passing CLI status.

Expected O(n log n + rules + evaluated requirements) time with map lookups, plus output. The evaluation budget is 100,000 requirements. The CLI input ceiling is 1 MiB. Hosts must cap emitted bytes and validate identifiers. JSON input assumes unique keys.

## Reuse assessment

PM4JS supports model discovery and conformance checking (https://github.com/pm4js/pm4js-core). Prefer it for learning models across logs. This tool evaluates explicit rules in a single window and supplies event witnesses. It does not learn policy.

## Trust boundary

Accept plain JSON from a caller that has authorized the input and chosen its revision. Never resolve network locations or assume an ID is proof of access. Scope equality is an integrity check only. The host owns permissions, persistence, evidence collection, human decisions and redaction. Keep source text and identifiers out of errors. Fail the whole call on invalid input. New adapters must live behind optional entry points and pass the core tests without their dependencies.
