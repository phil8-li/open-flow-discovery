# About

Open Flow Discovery answers one question about a sequence of events: when this happened, had the required steps come first, and did nothing change in between?

**Who it is for.** Release engineers who need to know which review covered which deployment. Editors who publish after a review. Warehouses that reseal after a new weighing. Anyone with an ordered event log and a rule of the form "B only after A, and again after each C".

**What it does.** It checks each occurrence, names the events that count as evidence, and says "unknown" when declared missing events, overlapping timestamps, or forgotten ids could change the answer. Like any log checker, it relies on accurate inputs and honest completeness attestations rather than guessing missing data.

**What it does not do.** It does not learn rules from logs, compare many processes, grant permission, or decide anything. A result describes the events it was given. It is not proof that a person did the work.

**How it is built.** Plain JavaScript without dependencies. The core runs in Node.js and in a browser. Files, databases and access control stay with the host. MIT License.

**Status.** A reference implementation under review. It is not published to a registry, and the `private` flag in `package.json` prevents that by accident.
