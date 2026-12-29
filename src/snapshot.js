// FL-07: incremental replay. A snapshot is plain JSON that carries everything the forward scan
// needs: the last sequence, the latest relevant event per rule, and the missing ranges.
// FL-08: version 2 adds a bounded memory of accepted ids (src/identity.js) and a bounded summary of
// old missing ranges (src/compact.js). Version 1 is still read, with an unknown id history.
import {fingerprint, withHistory} from './history.js'
import {fail, guard} from './errors.js'
import {
  compilePolicy, deepFreeze, exactKeys, isCode, isKey, isRecord, isSeq, normalize, onlyKeys, own,
} from './input.js'
import {contains, covers, union} from './ranges.js'
import {compact, readCompacted} from './compact.js'
import {
  dumpIdentity, emptyIdentity, openIndex, provablyNew, readIdentity, retire, unknownHistory, validLimit,
} from './identity.js'
import {effectiveReset, evaluate} from './engine.js'
import {buildReport, parseOptions} from './window.js'
import {LIMITS, SNAPSHOT_VERSION} from './limits.js'
import {sha256} from './sha256.js'

const FORMAT = 'open-flow-discovery/snapshot'
const V1_KEYS = ['format', 'snapshotVersion', 'stream', 'policyVersion', 'policyDigest', 'lastSeq',
  'last', 'rules', 'coverage']
// Key sets by snapshot version: the snapshot, a reference in `rules`, and `coverage`.
const KEYS = new Map([
  [1, {snapshot: new Set(V1_KEYS), ref: new Set(['id', 'seq']), coverage: new Set(['missing'])}],
  [2, {snapshot: new Set([...V1_KEYS, 'identity']), ref: new Set(['id', 'seq', 'verified']),
    coverage: new Set(['limit', 'missing', 'compacted'])}],
])
const RULE_STATE_KEYS = new Set(['rule', 'trigger', 'reset', 'require'])
// A rule with several reset steps also stores the latest event of each one, in canonical order.
const MULTI_RESET_KEYS = new Set([...RULE_STATE_KEYS, 'resets'])
const LAST_KEYS = new Set(['id', 'step', 'seq'])
const DIGEST = /^sha256:[0-9a-f]{64}$/

// RFC 8785 (JCS) canonical JSON of the compiled policy: keys in code-unit order, rules in policy
// order, an absent reset or version as null, several reset steps as a sorted list. Rule order matters: it orders checks and untriggered.
export function canonicalPolicy(compiled) {
  return JSON.stringify({
    complete: compiled.complete,
    rules: compiled.rules.map(r => ({before: r.before, id: r.id, require: r.require, reset: r.reset ?? null})),
    scope: compiled.scope,
    version: compiled.version,
  })
}

export const digestOf = compiled => 'sha256:' + sha256(canonicalPolicy(compiled))

export function policyDigest(policy) {
  return guard(() => digestOf(compilePolicy(policy, true)))
}

const sameEvent = (a, b) => (a === null ? b === null : b !== null && a.id === b.id && a.seq === b.seq)
const sameRef = (a, b) => sameEvent(a, b) && (a === null || a.verified === b.verified)

// Scan state. `byId` maps every accepted event the snapshot still holds to {seq, step}.
function emptyState(maxRanges, maxIdentityEntries) {
  return {lastSeq: null, last: null, latest: new Map(), byId: new Map(), ranges: [], compacted: null,
    maxRanges, identity: emptyIdentity(maxIdentityEntries)}
}

const CREATE_KEYS = new Set(['maxIdentityEntries', 'maxRanges'])
const RESUME_KEYS = new Set(['missing', 'maxChecks', 'maxIdentityEntries', 'maxRanges', 'identityIndex'])

// The two snapshot bounds, or undefined for each one that is absent.
export function parseBounds(options) {
  const maxIdentityEntries = own(options, 'maxIdentityEntries')
  const maxRanges = own(options, 'maxRanges')
  if (maxIdentityEntries !== undefined && !validLimit(maxIdentityEntries)) fail('invalid options')
  if (maxRanges !== undefined && !validRangeLimit(maxRanges)) fail('invalid options')
  return {
    maxIdentityEntries: maxIdentityEntries === undefined ? undefined : maxIdentityEntries + 0,
    maxRanges,
  }
}

const validRangeLimit = x => isSeq(x) && x >= 1 && x <= LIMITS.maxRanges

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
// version, policy digest, then every field and invariant. Versions 1 and 2 are read. The version precedes the key set so that
// a snapshot of a later version with new keys reports 'snapshot version', and the format precedes
// the version so that an object that is not a snapshot at all reports 'invalid snapshot'.
function loadSnapshot(snapshot, compiled, digest) {
  if (!isRecord(snapshot) || own(snapshot, 'format') !== FORMAT) fail('invalid snapshot')
  const version = own(snapshot, 'snapshotVersion')
  const keys = KEYS.get(version)
  if (keys === undefined) fail('snapshot version')
  if (!exactKeys(snapshot, keys.snapshot)) fail('invalid snapshot')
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

  const state = emptyState(LIMITS.maxRanges, LIMITS.defaultIdentityEntries)
  state.lastSeq = lastSeq
  const coverage = own(snapshot, 'coverage')
  if (!isRecord(coverage) || !exactKeys(coverage, keys.coverage)) fail('invalid snapshot')
  state.ranges = readRanges(own(coverage, 'missing'))
  if (version > 1) {
    state.maxRanges = own(coverage, 'limit')
    if (!validRangeLimit(state.maxRanges) || state.ranges.length > state.maxRanges) fail('invalid snapshot')
    state.compacted = readCompacted(own(coverage, 'compacted'), state.ranges, lastSeq)
  }

  // One event per sequence number and per id, never after lastSeq, never inside a missing range.
  const bySeq = new Map()
  const remember = (step, id, seq) => {
    if (lastSeq === null || seq > lastSeq || contains(state.ranges, seq)) fail('invalid snapshot')
    const atSeq = bySeq.get(seq)
    const withId = state.byId.get(id)
    if ((atSeq && (atSeq.id !== id || atSeq.step !== step)) ||
        (withId && (withId.seq !== seq || withId.step !== step)))
      fail('invalid snapshot')
    bySeq.set(seq, {id, step})
    state.byId.set(id, {seq, step})
  }
  // Rules that share a step must agree on its latest event.
  const byStep = new Map()
  const readRef = (value, step) => {
    let ref = null
    if (value !== null) {
      if (!isRecord(value) || !exactKeys(value, keys.ref)) fail('invalid snapshot')
      const id = own(value, 'id')
      const seq = own(value, 'seq')
      // Version 1 accepted ids without a check against its forgotten history: nothing it holds is
      // known to be new.
      const verified = version > 1 ? own(value, 'verified') : false
      if (!isKey(id) || !isSeq(seq) || typeof verified !== 'boolean') fail('invalid snapshot')
      remember(step, id, seq + 0)
      ref = {step, id, seq: seq + 0, verified}
    }
    if (byStep.has(step) && !sameRef(byStep.get(step), ref)) fail('invalid snapshot')
    byStep.set(step, ref)
  }

  const rules = own(snapshot, 'rules')
  if (!Array.isArray(rules) || rules.length !== compiled.rules.length) fail('invalid snapshot')
  compiled.rules.forEach((rule, i) => {
    const entry = own(rules, i)
    const multi = rule.resets.length > 1
    // Version 1 predates rules with several reset steps, so it cannot hold the state of one.
    if ((multi && version === 1) || !isRecord(entry) || !exactKeys(entry, multi ? MULTI_RESET_KEYS : RULE_STATE_KEYS) ||
        own(entry, 'rule') !== rule.id)
      fail('invalid snapshot')
    readRef(own(entry, 'trigger'), rule.before)
    if (multi) {
      const resets = own(entry, 'resets')
      if (!Array.isArray(resets) || resets.length !== rule.resets.length) fail('invalid snapshot')
      rule.resets.forEach((step, j) => readRef(own(resets, j), step))
      // `reset` repeats the one that counts.
      const effective = effectiveReset(rule, byStep)
      if (effective === undefined) {
        if (own(entry, 'reset') !== null) fail('invalid snapshot')
      } else readRef(own(entry, 'reset'), effective.step)
    } else if (rule.reset === undefined) {
      if (own(entry, 'reset') !== null) fail('invalid snapshot')
    } else readRef(own(entry, 'reset'), rule.reset)
    const needs = own(entry, 'require')
    if (!Array.isArray(needs) || needs.length !== rule.require.length) fail('invalid snapshot')
    rule.require.forEach((step, j) => readRef(own(needs, j), step))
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
    if (compiled.steps.has(step) && !sameEvent(byStep.get(step), {id, seq: lastSeq})) fail('invalid snapshot')
    state.last = {id, step, seq: lastSeq}
  }
  for (const [step, ref] of byStep) if (ref !== null) state.latest.set(step, ref)

  if (version === 1) {
    if (lastSeq !== null) state.identity = unknownHistory(LIMITS.defaultIdentityEntries, lastSeq)
    return state
  }
  state.identity = readIdentity(own(snapshot, 'identity'), lastSeq, byStep, state.byId,
    seq => contains(state.ranges, seq))
  for (const {id, step, seq} of state.identity.entries) state.byId.set(id, {seq, step})
  // Doubt needs a forgotten history.
  if (state.identity.forgotten === null)
    for (const ref of state.latest.values()) if (!ref.verified) fail('invalid snapshot')
  return state
}

function dumpSnapshot(compiled, digest, state) {
  const ref = r => (r === undefined ? null : {id: r.id, seq: r.seq, verified: r.verified})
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
      reset: ref(effectiveReset(rule, state.latest)),
      ...(rule.resets.length > 1 ? {resets: rule.resets.map(step => ref(state.latest.get(step)))} : {}),
      require: rule.require.map(step => ref(state.latest.get(step))),
    })),
    coverage: {limit: state.maxRanges, missing: state.ranges, compacted: state.compacted},
    identity: dumpIdentity(state.identity),
  }
}

export function createSnapshotCompiled(compiled, digest, maxRanges = LIMITS.maxRanges, maxIdentityEntries = LIMITS.defaultIdentityEntries) {
  return dumpSnapshot(compiled, digest, emptyState(maxRanges, maxIdentityEntries))
}

export function validateSnapshotCompiled(snapshot, compiled, digest) {
  return loadSnapshot(snapshot, compiled, digest)
}

export function snapshotPendingCompiled(snapshot, compiled, digest) {
  const state = loadSnapshot(snapshot, compiled, digest)
  return buildReport(compiled, state.latest, state.ranges, [], state.compacted)
}

export function createSnapshot(policy, options) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    if (options !== undefined && (!isRecord(options) || !onlyKeys(options, CREATE_KEYS))) fail('invalid options')
    const {maxIdentityEntries = LIMITS.defaultIdentityEntries, maxRanges = LIMITS.maxRanges} = parseBounds(options ?? {})
    return deepFreeze(createSnapshotCompiled(compiled, digestOf(compiled), maxRanges, maxIdentityEntries))
  })
}

export function resumeInspectCompiled(snapshot, events, compiled, digest, options, includeHistory = false) {
  const {ranges: declared, maxChecks} = parseOptions(options, RESUME_KEYS)
  const bounds = parseBounds(options ?? {})
  const adapter = own(options ?? {}, 'identityIndex')
  const index = adapter === undefined ? null : openIndex(adapter, compiled.scope)
  const state = loadSnapshot(snapshot, compiled, digest)
  const identity = state.identity
  const {forgotten} = identity
  const authoritative = index !== null && consult(index, state)

  // The events the snapshot holds take part in normalization as the earlier events of one batch
  // would, so a replay or sequence conflict with them fails with the same message and precedence
  // as in inspectWindow: invalid stream and conflicting replay, then ambiguous sequence, then
  // coverage. Every other id is looked up, even a provably new one: an index may know more than
  // this snapshot.
  const held = [...state.byId].map(([id, {seq, step}]) => ({id, step, seq})).sort((a, b) => a.seq - b.seq)
  const onRecord = new Set()
  const lookup = index === null ? undefined : id => {
    const record = index.read(id)
    if (record !== undefined) onRecord.add(id)
    return record
  }
  const trace = normalize(events, compiled.scope, held, lookup)

  // A range may only add coverage holes after lastSeq: emitted checks are never revised.
  // Re-declaring a carried range is an idempotent replay and is accepted while it is held exactly.
  const {lastSeq} = state
  if (lastSeq !== null)
    for (const [start, end] of declared)
      if (start <= lastSeq && !covers(state.ranges, start, Math.min(end, lastSeq)))
        fail('stale range')
  const ranges = union(state.ranges, declared)
  const nextSeq = trace.length === 0 ? null : trace[trace.length - 1].seq
  const maxRanges = bounds.maxRanges ?? state.maxRanges
  const kept = compact(ranges, state.compacted, nextSeq, maxRanges)

  // normalize has already rejected any event that conflicts with a held one, and merged exact
  // replays of held events into them. Held events are skipped. Any other event at or below lastSeq
  // is out of order: a check that depends on it may already be out.
  const fresh = []
  let unverified = 0
  for (const event of trace) {
    if (lastSeq !== null && event.seq <= lastSeq) {
      if (state.byId.has(event.id)) continue
      const expired = forgotten !== null && event.seq <= forgotten.throughSeq
      if (expired && onRecord.has(event.id)) continue // an exact retry, proven by the index
      // A forgotten event may have been this one. It cannot be told apart from a conflict.
      fail(expired && !authoritative && !provablyNew(forgotten, event.id) ? 'expired event' : 'stale event')
    }
    if (contains(ranges, event.seq)) fail('event inside missing range')
    const verified = authoritative || provablyNew(forgotten, event.id)
    if (!verified) unverified++
    fresh.push({...event, verified})
  }

  // Checks read the full list, so the result does not depend on maxRanges.
  const checks = evaluate(compiled, state.latest, fresh, {window: true, ranges, maxChecks})
  if (fresh.length) {
    const {id, step, seq} = fresh[fresh.length - 1]
    state.lastSeq = seq
    state.last = {id, step, seq}
  }
  state.ranges = kept.ranges
  state.compacted = kept.compacted
  state.maxRanges = maxRanges

  // Everything the input snapshot holds goes to the index first. The events of this call stay in
  // the snapshot until the next one, so only indexed events are ever forgotten.
  if (index !== null) {
    const from = identity.indexed === null ? -1 : identity.indexed.seq
    index.write(held.filter(event => event.seq > from))
    // An event the index knows under another sequence number stays unverified, and cannot anchor.
    if (authoritative && lastSeq !== null) {
      const last = held.find(event => event.seq === lastSeq)
      if (index.read(last.id)?.seq === lastSeq) identity.indexed = last
    }
  }
  identity.limit = bounds.maxIdentityEntries ?? identity.limit
  const all = [...held, ...fresh] // held events end at lastSeq, fresh ones start after it
  const keep = index === null ? identity.limit : Math.max(identity.limit, fresh.length)
  const holds = new Set([...state.latest.values()].map(ref => ref.id))
  if (state.last !== null) holds.add(state.last.id)
  Object.assign(identity, retire(forgotten, all, keep, id => holds.has(id)))
  for (const {id} of identity.entries) holds.add(id)

  // A report can describe the whole history only while its input prefix is intact.
  // Durable replay must use the original report bytes for checkpoints and state digests.
  const report = buildReport(compiled, state.latest, kept.ranges, checks, kept.compacted)
  if (includeHistory && forgotten === null) withHistory(report, fingerprint(all))
  return {
    report,
    snapshot: dumpSnapshot(compiled, digest, state),
    identity: {
      source: index === null ? 'window' : 'index',
      certain: identity.forgotten === null || authoritative,
      unverified,
      held: holds.size,
      forgotten: identity.forgotten === null ? null : {...identity.forgotten},
    },
  }
}

// Pure: the same snapshot, events, policy and options always give the same result, and nothing
// passed in is modified. The one exception is an identityIndex, which receives the events of the
// input snapshot. Checks in the result cover only the events new to this call.
export function resumeInspect(snapshot, events, policy, options) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    const digest = digestOf(compiled)
    return deepFreeze(resumeInspectCompiled(snapshot, events, compiled, digest, options, true))
  })
}

// True when the index proves an id new by not holding it: it must hold every event the snapshot has
// forgotten, because this package wrote them all or because the host attests it. An index without the
// event it was last known to hold fails the call. An index never clears a doubt already on record: a
// host that filled it with the last event of each id would confirm the replay itself.
function consult(index, state) {
  const {forgotten, indexed} = state.identity
  if (indexed !== null) {
    const record = index.read(indexed.id)
    if (record === undefined || record.seq !== indexed.seq || record.step !== indexed.step) fail('identity index')
  }
  return index.complete || forgotten === null ||
    (indexed !== null && forgotten.events !== null && forgotten.throughSeq <= indexed.seq)
}

// Deterministic, deduplicated list of ids to fetch in one getMany call for an async-indexed batch:
// all batch ids, the anchor `indexed.id` (if any), and any unindexed held events (when attaching
// an index to a snapshot that already accepted events without one).
export function collectQueryIds(snapshot, events) {
  const ids = []
  const seen = new Set()
  const add = id => {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  for (const [, id] of events) add(id)
  const {indexed, entries} = snapshot.identity
  if (indexed !== null) add(indexed.id)
  const from = indexed === null ? -1 : indexed.seq
  if (snapshot.lastSeq !== null && snapshot.lastSeq > from) {
    for (const [seq, id] of entries) if (seq > from) add(id)
    for (const rule of snapshot.rules) {
      if (rule.trigger !== null && rule.trigger.seq > from) add(rule.trigger.id)
      if (rule.reset !== null && rule.reset.seq > from) add(rule.reset.id)
      for (const reset of own(rule, 'resets') ?? []) if (reset !== null && reset.seq > from) add(reset.id)
      for (const req of rule.require) if (req !== null && req.seq > from) add(req.id)
    }
    if (snapshot.last !== null && snapshot.last.seq > from) add(snapshot.last.id)
  }
  return ids
}

// Pure evaluation for openFlow with asyncIdentityIndex (FL-13): consumes pre-fetched getMany
// answers (or journaled answers on recovery), performs the exact same validation and forward scan,
// and returns {report, snapshot, identity, toCommit} without performing any I/O.
export function planAsyncBatch(snapshot, events, policy, options, asyncAnswers) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    const {ranges: declared, maxChecks} = parseOptions(options, RESUME_KEYS)
    const bounds = parseBounds(options ?? {})
    const digest = digestOf(compiled)
    const state = loadSnapshot(snapshot, compiled, digest)
    const {identity} = state
    const {forgotten, indexed} = identity
    const {complete, answers} = asyncAnswers

    if (indexed !== null) {
      const anchor = answers.get(indexed.id)
      if (anchor === undefined || anchor === null || anchor.seq !== indexed.seq || anchor.step !== indexed.step)
        fail('identity index')
    }
    const authoritative = complete === true || forgotten === null ||
      (indexed !== null && forgotten.events !== null && forgotten.throughSeq <= indexed.seq)

    const held = [...state.byId].map(([id, {seq, step}]) => ({id, step, seq})).sort((a, b) => a.seq - b.seq)
    const unverifiedHeld = new Set()
    if (forgotten !== null) {
      const verifiedRuleIds = new Set()
      for (const ref of state.latest.values()) {
        if (!ref.verified) unverifiedHeld.add(ref.id)
        else verifiedRuleIds.add(ref.id)
      }
      for (const event of held) {
        if (!verifiedRuleIds.has(event.id) && !provablyNew(forgotten, event.id))
          unverifiedHeld.add(event.id)
      }
    }
    // Check index answers against snapshot-held events in deterministic sequence order.
    for (const event of held) {
      const rec = answers.get(event.id)
      if (rec === undefined || rec === null) continue
      if (rec.seq !== event.seq || rec.step !== event.step) {
        if (unverifiedHeld.has(event.id) && rec.seq < event.seq) continue
        fail('conflicting replay')
      }
    }

    const onRecord = new Set()
    const lookup = id => {
      const rec = answers.get(id)
      if (rec !== undefined && rec !== null) {
        onRecord.add(id)
        return rec
      }
      return undefined
    }
    const trace = normalize(events, compiled.scope, held, lookup)

    const {lastSeq} = state
    if (lastSeq !== null)
      for (const [start, end] of declared)
        if (start <= lastSeq && !covers(state.ranges, start, Math.min(end, lastSeq)))
          fail('stale range')
    const ranges = union(state.ranges, declared)
    const nextSeq = trace.length === 0 ? null : trace[trace.length - 1].seq
    const maxRanges = bounds.maxRanges ?? state.maxRanges
    const kept = compact(ranges, state.compacted, nextSeq, maxRanges)

    const fresh = []
    let unverified = 0
    for (const event of trace) {
      if (lastSeq !== null && event.seq <= lastSeq) {
        if (state.byId.has(event.id)) continue
        const expired = forgotten !== null && event.seq <= forgotten.throughSeq
        if (expired && onRecord.has(event.id)) continue
        fail(expired && !authoritative && !provablyNew(forgotten, event.id) ? 'expired event' : 'stale event')
      }
      if (contains(ranges, event.seq)) fail('event inside missing range')
      const verified = authoritative || provablyNew(forgotten, event.id)
      if (!verified) unverified++
      fresh.push({...event, verified})
    }

    const checks = evaluate(compiled, state.latest, fresh, {window: true, ranges, maxChecks})
    if (fresh.length) {
      const {id, step, seq} = fresh[fresh.length - 1]
      state.lastSeq = seq
      state.last = {id, step, seq}
    }
    state.ranges = kept.ranges
    state.compacted = kept.compacted
    state.maxRanges = maxRanges

    // Entries to commit after the journal append: every unindexed held event plus fresh events,
    // excluding ids the index already holds (first record wins; exact matches need no rewrite).
    const from = indexed === null ? -1 : indexed.seq
    const candidates = [...held.filter(event => event.seq > from), ...fresh]
    const toCommit = []
    for (const {id, seq, step} of candidates) {
      const rec = answers.get(id)
      if (rec !== undefined && rec !== null) continue
      toCommit.push({id, seq, step})
    }
    if (authoritative && state.last !== null) {
      const rec = answers.get(state.last.id)
      if (rec === undefined || rec === null || (rec.seq === state.last.seq && rec.step === state.last.step))
        identity.indexed = state.last
    }

    identity.limit = bounds.maxIdentityEntries ?? identity.limit
    const all = [...held, ...fresh]
    const holds = new Set([...state.latest.values()].map(ref => ref.id))
    if (state.last !== null) holds.add(state.last.id)
    Object.assign(identity, retire(forgotten, all, identity.limit, id => holds.has(id)))
    for (const {id} of identity.entries) holds.add(id)

    return deepFreeze({
      report: buildReport(compiled, state.latest, kept.ranges, checks, kept.compacted),
      snapshot: dumpSnapshot(compiled, digest, state),
      identity: {
        source: 'index',
        certain: identity.forgotten === null || authoritative,
        unverified,
        held: holds.size,
        forgotten: identity.forgotten === null ? null : {...identity.forgotten},
      },
      toCommit,
    })
  })
}
