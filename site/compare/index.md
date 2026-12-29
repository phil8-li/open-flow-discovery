# Open Flow Discovery vs. pm4js, XState, and json-rules-engine

> Open Flow Discovery by Haoyang (Phil) Li (phil8-li) is an open-source, MIT-licensed, zero-dependency JavaScript/ESM library and CLI that checks event prerequisites at each occurrence with revision resets, missing-range uncertainty, crash-safe durable recovery, and flow timing diagnostics.

[Canonical comparison](https://phil8-li.github.io/open-flow-discovery/compare/) · [Home](https://phil8-li.github.io/open-flow-discovery/) · [Overview in Markdown](https://phil8-li.github.io/open-flow-discovery/index.md) · [Interactive Demo](https://phil8-li.github.io/open-flow-discovery/demo/) · [GitHub](https://github.com/phil8-li/open-flow-discovery)

## Which event verification approach fits your system?

Event logs record what happened, including edits and lost sequence ranges. Choose between explicit prerequisite verification, process mining, live state machines, and stateless rules.

| Decision | Open Flow Discovery | Process mining (pm4js) | State machines (XState) | Rules engines (json-rules-engine) |
| --- | --- | --- | --- | --- |
| Primary job | Verify explicit per-occurrence rules with concrete event witnesses | Discover process models and check conformance across event logs | Orchestrate live interactive workflows and actor state transitions | Evaluate stateless business rules over flat fact objects |
| Revision resets | Built-in reset step clears prior approvals automatically (review -> edit -> publish returns gap) | Requires modeling reset loops in a discovered or authored Petri net | Requires designing explicit state transitions and guards per workflow | No ordered sequence or reset state between events |
| Missing sequence ranges | First-class missing ranges produce unknown with exact clipped hidden ranges | Assumes observed log traces without explicit sequence-gap ranges | No built-in sequence gap or partial-coverage state | No sequence or coverage model |
| Crash-safe durable replay | Version 2 bounded snapshots, RFC 8785 policy digest, CAS journal, and async identity index | Batch log analysis; no durable stream journal | Persists actor snapshots without policy digest or journal replay verification | Stateless per evaluation |
| Runtime footprint | 0 runtime dependencies; plain ESM for Node.js 22.12+ and browsers | 4 runtime dependencies (~15.5 MB unpacked, registry checked 2026-12-22) | 0 runtime dependencies (~2.3 MB unpacked, registry checked 2026-12-22) | 4 runtime dependencies (registry checked 2026-12-22) |

Checked against docs/ARCHITECTURE.md Reuse Assessment on 2026-12-25 (npm package footprints checked 2026-12-22). Each tool targets a different job; use the fit guidance below.

## When Open Flow Discovery fits

Use Open Flow Discovery when you audit an ordered event stream against explicit prerequisite and reset rules, need concrete witness IDs, must keep missing intervals explicitly unknown, or require bounded crash-safe recovery.

## When another tool fits

Choose pm4js to mine unknown process structures across many logs. Choose XState to drive live UI or service state machines. Choose json-rules-engine to evaluate async business conditions on flat fact payloads.

## Frequently asked questions

### How do I check that a review happened before every publish and re-check after each edit in JavaScript?

Define a rule with before: 'publish', require: ['review'], and reset: 'edit', then call inspect(events, policy). Each edit clears prior approvals in that cycle, so review -> publish returns observed while edit -> publish without a new review returns gap.

### How does Open Flow Discovery handle missing sequence ranges in an event log?

Call inspectWindow(events, policy, { missing: [[start, end]] }). If a lost sequence range sits where a hidden edit or prerequisite could change the outcome, the check returns status 'unknown' and lists the exact clipped ranges in hidden instead of guessing.

### How do I prevent replayed approval event IDs from falsely passing after a revision reset?

Use createSnapshot and resumeInspect. A proven exact retry (same stream, ID, sequence and step) is a no-op. Changing the sequence or step of a retained or indexed ID raises ERR_CONFLICTING_REPLAY. A new ID at a sequence number the snapshot still holds raises ERR_AMBIGUOUS_SEQUENCE before the stale check. At or below lastSeq, a known new event at any other sequence number raises ERR_STALE_EVENT. An unverifiable retry in forgotten history raises ERR_EXPIRED_EVENT. Above lastSeq, if the ID might have been used before, checks that rely on it are unknown (identity-horizon). Keep a durable identityIndex to verify older retries beyond the default 1,024 recent IDs.

### How does crash-safe incremental verification keep snapshot memory bounded?

openFlow journals batches with SHA-256 state digests, compares-and-sets (expectedBatch, expectedDigest), and compacts old missing ranges into power-of-two envelopes. In the 1,000,000-event benchmark with 142 forced restarts, the final snapshot matched bit-for-bit at 36,373 bytes max and ~5.9 MiB steady heap.

### How does analyzeFlow measure active time, waiting time, handoffs, and rework without guessing?

analyzeFlow reports counts and witnesses. An earlier gap can hide unfinished work, so even an untimed return to a step is only possible rework. Without any complete intervals, time.status is 'abstained' and durations are null. With some intervals but incomplete coverage, active time is measured and waiting is null.

### Can I compare two workflow compliance policies on the same historical event stream?

Yes. Call comparePolicies(events, beforePolicy, afterPolicy, options) to see every check whose verdict changes under the new rules, and use rollbackTo(policy, snapshots) to locate the verified snapshot matching a prior policyDigest.

### How does byte-bounded JSON report encoding work before calling JSON.stringify?

encodedLength(value, { space }) computes the exact UTF-8 byte length without allocating the JSON string, and encodeReport(value, { maxOutputBytes, space }) throws before serializing when the budget is exceeded. The flow-check CLI uses this so stdout stays empty on limit errors.

### What is the difference between open-flow-discovery, pm4js, and XState for audit trail verification?

pm4js discovers unknown process models across collections of logs, and XState orchestrates live state machines. Open Flow Discovery evaluates explicit per-occurrence prerequisite and reset rules over an ordered stream with missing-range uncertainty, witness IDs, and deterministic crash replay.

### Is open-flow-discovery published on the npm registry?

No. package.json sets private: true to prevent accidental npm publishing. Clone https://github.com/phil8-li/open-flow-discovery, run npm pack, and install the local open-flow-discovery-0.6.1.tgz tarball into your ESM project.

[LLM index](https://phil8-li.github.io/open-flow-discovery/llms.txt) · [Complete single-file docs](https://phil8-li.github.io/open-flow-discovery/llms-full.txt) · [Architecture](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/ARCHITECTURE.md)
