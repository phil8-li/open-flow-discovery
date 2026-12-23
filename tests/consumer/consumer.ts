// Strict NodeNext consumer of the packed package. Copied into a clean temporary project by
// scripts/consumer-check.mjs and type-checked there with tsc -p tsconfig.json (no emit).
import {
  FlowError, LIMITS, SNAPSHOT_VERSION, createSnapshot, discover, encodeReport, encodedLength, inspect,
  inspectWindow, normalizeRanges, policyDigest, resumeInspect,
} from 'open-flow-discovery'
import type {
  Check, Event, FlowErrorCode, IdentityIndex, IdentityRecord, Key, Report, Resumed, SeqRange, Snapshot, SnapshotV1,
  WindowCheck, WindowPolicy, WindowReport,
} from 'open-flow-discovery'
import schemaV1 from 'open-flow-discovery/schema/snapshot-v1.schema.json' with {type: 'json'}
import schema from 'open-flow-discovery/schema/snapshot-v2.schema.json' with {type: 'json'}

const events: Event[] = [
  {id: 1, stream: 'build-7', step: 'review', seq: 1},
  {id: 2, stream: 'build-7', step: 'test', seq: 2},
  {id: 'three', stream: 'build-7', step: 'deploy', seq: 3},
]
const policy: WindowPolicy = {scope: 'build-7', complete: true, version: 'r1',
  rules: [{id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'}]}

// exactOptionalPropertyTypes: an explicit undefined version is accepted, as at runtime.
const unversioned: WindowPolicy = {...policy, version: undefined}
const unversionedDigest: string = policyDigest(unversioned)

const legacy: Report = inspect(events, policy)
const first: Check | undefined = legacy.checks[0]
const found = discover(events, {scope: 'build-7', expected: ['review', 'test', 'deploy'], complete: true})
const kinds: string[] = found.findings.map(f => f.kind)

const missing: readonly SeqRange[] = normalizeRanges([[5, 6], [7, 7]])
const report: WindowReport = inspectWindow(events, policy, {missing, maxChecks: 10})
const check: WindowCheck | undefined = report.checks[0]
const hidden: SeqRange | null = check ? check.hidden : null
const status: 'unknown' | 'gap' | 'observed' | undefined = check?.status
const pending: readonly string[] = [...report.untriggered, ...report.undetermined]

let snapshot: Snapshot = createSnapshot(policy, {maxIdentityEntries: 100, maxRanges: undefined})
const step: Resumed = resumeInspect(snapshot, events, policy, {missing})
snapshot = JSON.parse(JSON.stringify(step.snapshot)) as Snapshot
const version: 2 = snapshot.snapshotVersion
const constant: 2 = SNAPSHOT_VERSION

// FL-08: a host identity index, a v1 snapshot as input, and stated doubt and precision loss.
const records = new Map<string, IdentityRecord>()
const key = (stream: string, id: Key): string => JSON.stringify([stream, id])
const index: IdentityIndex = {
  get: (stream, id) => records.get(key(stream, id)),
  set: (stream, id, record) => { records.set(key(stream, id), record) },
}
const indexed: Resumed = resumeInspect(snapshot, [], policy, {identityIndex: index, maxIdentityEntries: 0})
const doubted: Key[] = indexed.report.checks.flatMap(c => c.identity?.unverified.map(u => u.id) ?? [])
const lost: number = indexed.report.coverage.compacted?.envelopes.reduce((n, e) => n + e.sequences, 0) ?? 0
const migrate = (old: SnapshotV1): Snapshot => resumeInspect(old, [], policy).snapshot
const digest: string = policyDigest(policy)
const text: string = encodeReport(report, {maxOutputBytes: LIMITS.maxOutputBytes, space: 2})
const size: number = encodedLength(report, {space: 2})
const ceiling: 1048576 = LIMITS.maxInputBytes
const schemaVersion: unknown[] = [schema.properties.snapshotVersion, schemaV1.properties.snapshotVersion]

try {
  encodeReport(report, {maxOutputBytes: 1})
} catch (error) {
  if (error instanceof FlowError) {
    const code: FlowErrorCode = error.code
    void code
  }
}

// @ts-expect-error a range is a pair
inspectWindow(events, policy, {missing: [[1]]})
// @ts-expect-error unknown options are rejected at compile time too
inspectWindow(events, policy, {mising: []})
// @ts-expect-error frozen reports are readonly
report.checks.push(report.checks[0]!)
// @ts-expect-error statuses are a closed set
const wrong: WindowCheck['status'] = 'pass'
// @ts-expect-error FlowError cannot be constructed by consumers
new FlowError()
// @ts-expect-error the snapshot version is the literal 2
const v3: Snapshot = {...snapshot, snapshotVersion: 3}
// @ts-expect-error an index needs set or commit
resumeInspect(snapshot, [], policy, {identityIndex: {get: () => undefined}})
// @ts-expect-error snapshot bounds are not batch options
inspectWindow(events, policy, {maxIdentityEntries: 1})

void [first, kinds, hidden, status, pending, version, constant, digest, text, size, ceiling, schemaVersion, wrong, v3,
  doubted, lost, migrate,   unversionedDigest]
