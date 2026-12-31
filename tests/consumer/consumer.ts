// Strict NodeNext consumer of the packed package. Copied into a clean temporary project by
// scripts/consumer-check.mjs and type-checked there with tsc -p tsconfig.json (no emit).
import {
  FlowError, LIMITS, PRESETS, SNAPSHOT_VERSION, analyzeFlow, backfillInspect, comparePolicies, createFlowHistory,
  createMemoryAsyncIdentityIndex, createMemoryStore, createSnapshot, discover, encodeReport, encodedLength,
  explainCheck, explainDiscover, explainLog, explainReport, inspect,
  inspectCsv, inspectLog, inspectOcel, inspectWindow, inspectXes, normalizeRanges, openFlow, parseCsv, parseOcel,
  parseXes, policyDigest, presetRule, resumeInspect, rollbackTo,
} from 'open-flow-discovery'
import type {
  ActivityEvent, AppendOptions, AppendResult, AsyncIdentityAnswer, AsyncIdentityIndex, BackfillHistory, BackfillResult,
  BackfillRevision, CancelSignal, Check, CheckExplanation, CsvOptions, DiscoverExplanation, DurableFlow, Event,
  EventLog, ExplainContext, FlowAnalysis, FlowErrorCode, FlowErrorReason, FlowHistory, FlowStore, FlowStoreWriteContext, IdentityEntry,
  IdentityIndex, IdentityRecord, Key, LogExplanation, LogNote, LogPolicy, LogReport,
  LogWarning, LogWarningCode, OcelOptions, OrderDoubt, PolicyComparison,
  PresetName, Report, ReportExplanation, Resumed, Rollback, RuleState, SeqRange,
  Snapshot, SnapshotV1, WindowCheck, WindowPolicy, WindowReport, XesOptions,
} from 'open-flow-discovery'
import {inspectWindow as inspectInBrowser} from 'open-flow-discovery/browser'
import {createFileStore} from 'open-flow-discovery/file-store'
import {streamInspect} from 'open-flow-discovery/stream'
import type {StreamOptions, StreamPolicy, StreamResult, StreamSummary} from 'open-flow-discovery/stream'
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
const historyCount: number | undefined = report.historyFingerprint?.count
const check: WindowCheck | undefined = report.checks[0]
const hidden: SeqRange | null = check ? check.hidden : null
const status: 'unknown' | 'gap' | 'observed' | undefined = check?.status
const pending: readonly string[] = [...report.untriggered, ...report.undetermined]

let snapshot: Snapshot = createSnapshot(policy, {maxIdentityEntries: 100, maxRanges: undefined})
const step: Resumed = resumeInspect(snapshot, events, policy, {missing})
const historyHash: string | undefined = step.report.historyFingerprint?.hash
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
const newLimits: [67108864, 1000000, 1000000, 100000, 65536, 10000, 67108864] = [
  LIMITS.maxLogBytes, LIMITS.maxLogEvents, LIMITS.maxHistoryEvents, LIMITS.maxRevisions,
  LIMITS.maxLineBytes, LIMITS.maxStreams, LIMITS.maxStreamStateBytes,
]
const multiPolicy: WindowPolicy = {scope: 'build-7', complete: true,
  rules: [{id: 'release', before: 'deploy', require: ['test', 'review'], reset: ['change', 'reopen']}]}
const multiSnapshot: Snapshot = createSnapshot(multiPolicy)
const multiRuleState: RuleState | undefined = multiSnapshot.rules[0]
const multiResets: readonly (RuleState['reset'])[] | undefined = multiRuleState?.resets
const schemaVersion: unknown[] = [schema.properties.snapshotVersion, schemaV1.properties.snapshotVersion]

// FL-09: a host store with synchronous methods, the memory store and the file store all fit.
const hostStore: FlowStore = {
  load: () => ({checkpoint: null, journal: []}),
  append: () => {},
  checkpoint: async () => {},
}
const stores: FlowStore[] = [hostStore, createMemoryStore(), createFileStore('flows')]
const run = async (store: FlowStore): Promise<string> => {
  const flow: DurableFlow = await openFlow({policy, store, checkpointEvery: undefined, identityIndex: index})
  const saved: AppendResult = await flow.append(events, {missing})
  await flow.checkpoint()
  return `${saved.batch} ${saved.replayed} ${flow.last?.report.checks.length ?? 0} ${flow.recovered.replayed} ${flow.snapshot.lastSeq}`
}

// FL-13: optional asynchronous batched identity index with timeout, signal and CAS context.
const asyncIndex: AsyncIdentityIndex = createMemoryAsyncIdentityIndex()
const casStore: FlowStore = {
  load: async () => ({checkpoint: null, journal: []}),
  append: async (_s: string, _r: string, ctx?: FlowStoreWriteContext) =>
    (ctx && (ctx.expectedBatch < 0 || (ctx.expectedDigest === undefined && ctx.digest === '')) ? {conflict: true} : undefined),
  checkpoint: async (_s: string, _t: string, ctx?: FlowStoreWriteContext) =>
    (ctx && ctx.digest === '' ? {conflict: true} : undefined),
}
const manualContext: FlowStoreWriteContext = {batch: 1, expectedBatch: 0}
void manualContext
const cancelSignal: CancelSignal = {
  aborted: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}
const runAsync = async (): Promise<readonly AsyncIdentityAnswer[]> => {
  const flow: DurableFlow = await openFlow({
    policy,
    store: casStore,
    asyncIdentityIndex: asyncIndex,
    indexTimeoutMs: 500,
    signal: cancelSignal,
  })
  const appendOpts: AppendOptions = {missing, signal: cancelSignal}
  await flow.append(events, appendOpts)
  const entry: IdentityEntry = {id: 1, seq: 1, step: 'review'}
  await asyncIndex.commit('build-7', [entry])
  return asyncIndex.getMany('build-7', [1])
}
const concurrentCode: FlowErrorCode = 'ERR_CONCURRENT_WRITE'

// FL-10: three timing forms, null where the events cannot answer.
const activities: ActivityEvent[] = [
  {id: 1, stream: 'build-7', step: 'review', seq: 1, actor: 'ana', startedAt: 0, endedAt: 5},
  {id: 2, stream: 'build-7', step: 'test', seq: 2, phase: 'start', at: 6, work: 'w1'},
  {id: 3, stream: 'build-7', step: 'deploy', seq: 3, at: 9},
]
const analysis: FlowAnalysis = analyzeFlow(activities, {scope: 'build-7', complete: true, expected: ['review', 'test']})
const waiting: number | null = analysis.time.waiting
const repeated = analyzeFlow(['a', 'b', 'a'].map((step, i) => ({id: i + 1, stream: 's', seq: i + 1, step, actor: 'xyy'[i]})),
  {scope: 's', complete: true, missing: [[0, 0]]})
const possible: number = repeated.rework.possible // 1, since the gap could hide an unfinished start of a
const comparison = repeated.abstained.find(a => a.kind === 'handoff-rework')
const handoffs: number | undefined = comparison?.withHandoff.of // 1 for a -> b
const sameActor: number | undefined = comparison?.without.of // 0 because b -> a is only a possible return
const labels: 'hypothesis'[] = analysis.hypotheses.map(h => h.label)

// FL-12
const diff: PolicyComparison = comparePolicies(events, policy, {...policy, version: 'r2'}, {missing})
const flipped: Key[] = diff.checks.changed.filter(c => c.statusChanged).map(c => c.trigger)
const back: Rollback = rollbackTo(policy, [snapshot])
const replayFrom: number | null = back.replayFrom
const same: WindowReport = inspectInBrowser(events, policy)

// Backfill
const flowHistory: FlowHistory = createFlowHistory(policy, {checkpointEvery: 64})
const rev0: BackfillRevision = flowHistory.revision(0)
const rev1: BackfillRevision = flowHistory.add(events, {missing: [[4, 5]], resolved: undefined})
const revCount: number = flowHistory.revisions
const revCov: readonly SeqRange[] = flowHistory.coverage
const seedHistory: BackfillHistory = {events, missing: [[4, 5]]}
const pureBackfill: BackfillResult = backfillInspect(seedHistory, [{id: 99, stream: 'build-7', step: 'review', seq: 4}], policy, {resolved: [[5, 5]]})
const pendingRule: string | undefined = pureBackfill.summary.pendingChanges?.[0]?.rule
const rewound: number | null = pureBackfill.summary.rewoundTo

// Log parsers and presets
const presetKey: PresetName = 'release-review'
const presetTemplate = PRESETS[presetKey]
const customPreset = presetRule('payment-approval', {reset: null})
const csvOpts: CsvOptions = {order: 'time', delimiter: ',', columns: {case: 'case', activity: 'activity', timestamp: 'timestamp'}}
const xesOpts: XesOptions = {order: 'document', lifecycle: ['complete']}
const ocelOpts: OcelOptions = {objectType: 'order'}
const logPolicy: LogPolicy = {rules: [presetTemplate, customPreset], complete: false}
const parsedCsv: EventLog = parseCsv('case,activity,timestamp\nc1,review,1\nc1,publish,2\n', csvOpts)
const parsedXes: EventLog = parseXes('<log/>', xesOpts)
const parsedOcel: EventLog = parseOcel('{"objectTypes":[{"name":"order"}],"eventTypes":[],"objects":[],"events":[]}', ocelOpts)
const logRep1: LogReport = inspectLog(parsedCsv, logPolicy, {maxChecks: 10})
const logRep2: LogReport = inspectCsv('case,activity,timestamp\nc1,review,1\nc1,publish,2\n', logPolicy, {...csvOpts, maxChecks: 10})
const logRep3: LogReport = inspectXes('<log/>', logPolicy, {...xesOpts, maxChecks: 10})
const logRep4: LogReport = inspectOcel('{"objectTypes":[{"name":"order"}],"eventTypes":[],"objects":[],"events":[]}', logPolicy, {...ocelOpts, maxChecks: 10})
const orderDoubt: OrderDoubt | undefined = logRep1.cases[0]?.report.checks[0]?.order

// Explanations
const expCtx: ExplainContext = {events, snapshot, missing}
const expReport: ReportExplanation = explainReport(report, policy, expCtx)
const withHistory: ReportExplanation = explainReport(legacy, policy, {events})
const expPlain: ReportExplanation = explainReport(legacy, policy)
const expCheck: CheckExplanation | undefined = check ? explainCheck(check, policy, expCtx) : undefined
const expDiscover: DiscoverExplanation = explainDiscover(found, {expected: ['review', 'test', 'deploy']})
const expLog: LogExplanation = explainLog(logRep1, parsedCsv, logPolicy)
const doubtful: EventLog = parseCsv('case,activity,timestamp\nc1,Review,1\nc1,publish,2\n')
const logWarnings: readonly LogWarning[] = inspectLog(doubtful, logPolicy).warnings ?? []
const warningCodes: LogWarningCode[] = logWarnings.map(w => w.code)
const warningLines: (number | undefined)[] = logWarnings.flatMap(w => w.examples.map(e => e.line))
const logNotes: readonly LogNote[] = doubtful.notes ?? []
const warningSentences: string[] = (explainLog(inspectLog(doubtful, logPolicy), doubtful, logPolicy).warnings ?? []).map(w => w.sentence)
if (warningCodes[0] !== 'similar-step' || warningLines[0] !== 2 || logNotes.length !== 0 || warningSentences.length !== 1)
  throw new Error('log warnings')

// Stream subpath entry (Node.js only)
const streamPolicy: StreamPolicy = {rules: [presetTemplate], complete: true}
const runStream = async (): Promise<StreamSummary> => {
  const opts: StreamOptions = {
    input: 'events.jsonl',
    output: 'out.jsonl',
    policy: streamPolicy,
    checkpoint: 'ckpt.jsonl',
    checkpointEveryLines: 100000,
    maxStreams: 100,
    maxIdentityEntries: 16,
    onlyReview: false,
    signal: cancelSignal,
  }
  const writer = {path: 'checks.jsonl', write(_text: string) {}}
  await streamInspect({input: 'events.jsonl', output: writer, policy: streamPolicy})
  const res: StreamResult = await streamInspect(opts)
  return res.summary
}

try {
  encodeReport(report, {maxOutputBytes: 1})
} catch (error) {
  if (error instanceof FlowError) {
    const code: FlowErrorCode = error.code
    const reason: FlowErrorReason | undefined = error.reason
    if (reason !== undefined) throw new Error('unexpected reason')
    const line: number | undefined = error.line
    const newCodes: FlowErrorCode[] = [
      'ERR_MALFORMED_LOG', 'ERR_INVALID_RECORD', 'ERR_INVALID_TIMESTAMP', 'ERR_UNKNOWN_COLUMN',
      'ERR_OBJECT_TYPE', 'ERR_LIFECYCLE', 'ERR_CONFLICTING_ORDER', 'ERR_UNKNOWN_PRESET',
      'ERR_LOG_LIMIT', 'ERR_HISTORY_LIMIT', 'ERR_LINE_LIMIT', 'ERR_CHECKPOINT_MISMATCH',
    ]
    void [code, line, newCodes]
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
// @ts-expect-error a paired timing needs the work it belongs to
const unpaired: ActivityEvent = {id: 1, stream: 's', step: 'a', seq: 1, phase: 'start', at: 1}
// @ts-expect-error a store needs all three methods
const half: FlowStore = {load: () => ({checkpoint: null, journal: []}), append: () => {}}
// @ts-expect-error snapshot bounds are not batch options
inspectWindow(events, policy, {maxIdentityEntries: 1})
// @ts-expect-error cannot pass both identityIndex and asyncIdentityIndex
openFlow({policy, store: hostStore, identityIndex: index, asyncIdentityIndex: asyncIndex})
// @ts-expect-error AsyncIdentityIndex requires both getMany and commit
openFlow({policy, store: hostStore, asyncIdentityIndex: {getMany: async () => []}})
// @ts-expect-error reset cannot be null
const badResetNull: WindowPolicy = {scope: 's', complete: true, rules: [{id: 'r', before: 'b', require: ['a'], reset: null}]}
// @ts-expect-error reset list must contain strings
const badResetNum: WindowPolicy = {scope: 's', complete: true, rules: [{id: 'r', before: 'b', require: ['a'], reset: [1]}]}
// @ts-expect-error backfill history cannot be a snapshot
backfillInspect(snapshot, [], policy)
// @ts-expect-error log policy must not include scope
const badLogPolicy: LogPolicy = {scope: 's', rules: [presetRule('release-review')]}
// @ts-expect-error OCEL options do not accept document order
const badOcelOpts: OcelOptions = {objectType: 'order', order: 'document'}
// @ts-expect-error unknown preset name is rejected at compile time
presetRule('unknown-preset')
// @ts-expect-error explain context rejects unknown keys
explainReport(report, policy, {extra: true})
// @ts-expect-error explainLog requires a LogPolicy without scope
explainLog(logRep1, parsedCsv, {scope: 's', rules: [presetRule('release-review')]})

void [first, kinds, hidden, status, pending, version, constant, digest, text, size, ceiling, newLimits, multiResets,
  schemaVersion, wrong, v3, doubted, lost, migrate, stores, run, runAsync, concurrentCode, waiting, labels, flipped,
  replayFrom, same, rev0, rev1, revCount, revCov, rewound, unpaired, half, unversionedDigest, badResetNull, badResetNum,
  badLogPolicy, badOcelOpts, parsedXes, parsedOcel, logRep2, logRep3, logRep4, orderDoubt,
  expReport, expPlain, expCheck, expDiscover, expLog, runStream]
