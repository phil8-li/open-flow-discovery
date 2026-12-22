// FL-07: incremental replay. A snapshot is plain JSON that carries everything the forward scan
// needs: the last sequence, the latest relevant event per rule, and the missing ranges.
import {createHash} from 'node:crypto'
import {fail, guard} from './errors.js'
import {
  compilePolicy, deepFreeze, exactKeys, isCode, isKey, isRecord, isSeq, normalize, own,
} from './input.js'
import {contains, covers, union} from './ranges.js'
import {evaluate} from './engine.js'
import {buildReport, parseOptions} from './window.js'
import {LIMITS, SNAPSHOT_VERSION} from './limits.js'

const FORMAT = 'open-flow-discovery/snapshot'
const SNAPSHOT_KEYS = new Set(['format', 'snapshotVersion', 'stream', 'policyVersion',
  'policyDigest', 'lastSeq', 'last', 'rules', 'coverage'])
const RULE_STATE_KEYS = new Set(['rule', 'trigger', 'reset', 'require'])
const REF_KEYS = new Set(['id', 'seq'])
const LAST_KEYS = new Set(['id', 'step', 'seq'])
const COVERAGE_KEYS = new Set(['missing'])
const DIGEST = /^sha256:[0-9a-f]{64}$/

// RFC 8785 (JCS) canonical JSON of the compiled policy: keys in code-unit order, rules in policy
// order, an absent reset or version as null. Rule order matters: it orders checks and untriggered.
export function canonicalPolicy(compiled) {
  return JSON.stringify({
    complete: compiled.complete,
    rules: compiled.rules.map(r => ({before: r.before, id: r.id, require: r.require, reset: r.reset ?? null})),
    scope: compiled.scope,
    version: compiled.version,
  })
}

const digestOf = compiled =>
  'sha256:' + createHash('sha256').update(canonicalPolicy(compiled), 'utf8').digest('hex')

export function policyDigest(policy) {
  return guard(() => digestOf(compilePolicy(policy, true)))
}

const sameRef = (a, b) => (a === null ? b === null : b !== null && a.id === b.id && a.seq === b.seq)

function emptyState() {
  return {lastSeq: null, last: null, latest: new Map(), ranges: [], bySeq: new Map(), byId: new Map()}
}

// Snapshot arrays are read as own elements only, and every accepted number is normalized with
// `+ 0`, as for caller events: a hole is never filled from a prototype and -0 never reaches output.
function readRanges(missing) {
  if (!Array.isArray(missing) || missing.length > LIMITS.maxRanges) fail('invalid snapshot')
  const ranges = []
  for (let i = 0; i < missing.length; i++) {
    const range = own(missing, i)
    if (!Array.isArray(range) || range.length !== 2) fail('invalid snapshot')
    const start = own(range, 0)
    const end = own(range, 1)
    if (!isSeq(start) || !isSeq(end) || start > end) fail('invalid snapshot')
    if (ranges.length && start <= ranges[ranges.length - 1][1] + 1) fail('invalid snapshot')
    ranges.push([start + 0, end + 0])
  }
  return ranges
}

// Validate a snapshot against the compiled policy and rebuild the scan state. Checks run in a fixed
// order: a plain object with this format, then the version, the exact key set, stream, policy
// version, policy digest, then every field and invariant. The version precedes the key set so that
// a snapshot of a later version with new keys reports 'snapshot version', and the format precedes
// the version so that an object that is not a snapshot at all reports 'invalid snapshot'.
function loadSnapshot(snapshot, compiled, digest) {
  if (!isRecord(snapshot) || own(snapshot, 'format') !== FORMAT) fail('invalid snapshot')
  if (own(snapshot, 'snapshotVersion') !== SNAPSHOT_VERSION) fail('snapshot version')
  if (!exactKeys(snapshot, SNAPSHOT_KEYS)) fail('invalid snapshot')
  const stream = own(snapshot, 'stream')
  if (!isCode(stream)) fail('invalid snapshot')
  if (stream !== compiled.scope) fail('snapshot stream mismatch')
  const policyVersion = own(snapshot, 'policyVersion')
  if (policyVersion !== null && !isCode(policyVersion) && !isSeq(policyVersion)) fail('invalid snapshot')
  if (policyVersion !== compiled.version) fail('policy version mismatch')
  const recorded = own(snapshot, 'policyDigest')
  if (typeof recorded !== 'string' || !DIGEST.test(recorded)) fail('invalid snapshot')
  if (recorded !== digest) fail('policy digest mismatch')
  const recordedSeq = own(snapshot, 'lastSeq')
  if (recordedSeq !== null && !isSeq(recordedSeq)) fail('invalid snapshot')
  const lastSeq = recordedSeq === null ? null : recordedSeq + 0

  const state = emptyState()
  state.lastSeq = lastSeq
  const coverage = own(snapshot, 'coverage')
  if (!isRecord(coverage) || !exactKeys(coverage, COVERAGE_KEYS)) fail('invalid snapshot')
  state.ranges = readRanges(own(coverage, 'missing'))

  // One event per sequence number and per id, never after lastSeq, never inside a missing range.
  const remember = (step, id, seq) => {
    if (lastSeq === null || seq > lastSeq || contains(state.ranges, seq)) fail('invalid snapshot')
    const atSeq = state.bySeq.get(seq)
    const withId = state.byId.get(id)
    if ((atSeq && (atSeq.id !== id || atSeq.step !== step)) ||
        (withId && (withId.seq !== seq || withId.step !== step)))
      fail('invalid snapshot')
    state.bySeq.set(seq, {id, step})
    state.byId.set(id, {seq, step})
  }
  // Rules that share a step must agree on its latest event.
  const byStep = new Map()
  const readRef = (value, step) => {
    let ref = null
    if (value !== null) {
      if (!isRecord(value) || !exactKeys(value, REF_KEYS)) fail('invalid snapshot')
      const id = own(value, 'id')
      const seq = own(value, 'seq')
      if (!isKey(id) || !isSeq(seq)) fail('invalid snapshot')
      remember(step, id, seq + 0)
      ref = {id, seq: seq + 0}
    }
    if (byStep.has(step) && !sameRef(byStep.get(step), ref)) fail('invalid snapshot')
    byStep.set(step, ref)
  }

  const rules = own(snapshot, 'rules')
  if (!Array.isArray(rules) || rules.length !== compiled.rules.length) fail('invalid snapshot')
  compiled.rules.forEach((rule, i) => {
    const entry = own(rules, i)
    if (!isRecord(entry) || !exactKeys(entry, RULE_STATE_KEYS) || own(entry, 'rule') !== rule.id)
      fail('invalid snapshot')
    readRef(own(entry, 'trigger'), rule.before)
    if (rule.reset === undefined) {
      if (own(entry, 'reset') !== null) fail('invalid snapshot')
    } else readRef(own(entry, 'reset'), rule.reset)
    const require = own(entry, 'require')
    if (!Array.isArray(require) || require.length !== rule.require.length) fail('invalid snapshot')
    rule.require.forEach((step, j) => readRef(own(require, j), step))
  })

  const last = own(snapshot, 'last')
  if (last === null) {
    if (lastSeq !== null) fail('invalid snapshot')
  } else {
    if (!isRecord(last) || !exactKeys(last, LAST_KEYS)) fail('invalid snapshot')
    const id = own(last, 'id')
    const step = own(last, 'step')
    const seq = own(last, 'seq')
    if (!isKey(id) || !isCode(step) || seq !== lastSeq) fail('invalid snapshot')
    remember(step, id, lastSeq)
    // The last event is the latest event of its own step.
    if (compiled.steps.has(step) && !sameRef(byStep.get(step), {id, seq: lastSeq})) fail('invalid snapshot')
    state.last = {id, step, seq: lastSeq}
  }
  for (const [step, ref] of byStep) if (ref !== null) state.latest.set(step, ref)
  return state
}

function dumpSnapshot(compiled, digest, state) {
  const ref = r => (r === undefined ? null : {id: r.id, seq: r.seq})
  return {
    format: FORMAT,
    snapshotVersion: SNAPSHOT_VERSION,
    stream: compiled.scope,
    policyVersion: compiled.version,
    policyDigest: digest,
    lastSeq: state.lastSeq,
    last: state.last === null ? null : {id: state.last.id, step: state.last.step, seq: state.last.seq},
    rules: compiled.rules.map(rule => ({
      rule: rule.id,
      trigger: ref(state.latest.get(rule.before)),
      reset: rule.reset === undefined ? null : ref(state.latest.get(rule.reset)),
      require: rule.require.map(step => ref(state.latest.get(step))),
    })),
    coverage: {missing: state.ranges},
  }
}

export function createSnapshot(policy) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    return deepFreeze(dumpSnapshot(compiled, digestOf(compiled), emptyState()))
  })
}

// Pure: the same snapshot, events, policy and options always give the same result, and nothing
// passed in is modified. Checks in the result cover only the events new to this call.
export function resumeInspect(snapshot, events, policy, options) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    const {ranges: declared, maxChecks} = parseOptions(options)
    const digest = digestOf(compiled)
    const state = loadSnapshot(snapshot, compiled, digest)
    // The retained events take part in normalization as the earlier events of one batch would, so
    // a replay or sequence conflict with them fails with the same message and precedence as in
    // inspectWindow: invalid stream and conflicting replay, then ambiguous sequence, then coverage.
    const retained = [...state.byId].map(([id, {seq, step}]) => ({id, step, seq}))
    const trace = normalize(events, compiled.scope, retained)

    // A range may only add coverage holes after lastSeq: emitted checks are never revised.
    // Re-declaring a carried range is an idempotent replay and is accepted.
    if (state.lastSeq !== null)
      for (const [start, end] of declared)
        if (start <= state.lastSeq && !covers(state.ranges, start, Math.min(end, state.lastSeq)))
          fail('stale range')
    const ranges = union(state.ranges, declared)
    if (ranges.length > LIMITS.maxRanges) fail('range limit')

    // normalize has already rejected any event that conflicts with a retained one, and merged exact
    // replays of retained events into them. Retained events are skipped; any other event at or
    // below lastSeq cannot be proven identical to the one the snapshot no longer holds.
    const fresh = []
    for (const event of trace) {
      if (state.lastSeq !== null && event.seq <= state.lastSeq) {
        if (state.byId.has(event.id)) continue
        fail('stale event')
      }
      if (contains(ranges, event.seq)) fail('event inside missing range')
      fresh.push(event)
    }

    const checks = evaluate(compiled, state.latest, fresh, {window: true, ranges, maxChecks})
    if (fresh.length) {
      const {id, step, seq} = fresh[fresh.length - 1]
      state.lastSeq = seq
      state.last = {id, step, seq}
    }
    state.ranges = ranges
    return deepFreeze({
      report: buildReport(compiled, state.latest, ranges, checks),
      snapshot: dumpSnapshot(compiled, digest, state),
    })
  })
}
