// Late-arriving event backfill with immutable revision history.
// Keeps every accepted event, id and exact missing range (no compaction or identity horizon),
// so every revision's report matches a fresh inspectWindow over the full history byte-for-byte.
// resumeInspect and openFlow remain strict; backfill is opt-in through these two entry points.
import {fingerprint, withHistory} from './history.js'
import {fail, guard} from './errors.js'
import {compilePolicy, isCode, isKey, isObject, isRecord, isSeq, onlyKeys, own} from './input.js'
import {contains, covers, parseRanges, union} from './ranges.js'
import {effectiveReset, evaluateEvent, pending} from './engine.js'
import {parseOptions} from './window.js'
import {LIMITS} from './limits.js'

const DEFAULT_CHECKPOINT_EVERY = 1024
const HISTORY_OPTIONS = new Set(['checkpointEvery'])
const ADD_OPTIONS = new Set(['missing', 'resolved', 'maxChecks'])
const INPUT_HISTORY_KEYS = new Set(['events', 'missing'])
const EMPTY_ARRAY = Object.freeze([])
const EMPTY_MAP = new Map()
const EMPTY_EVENTS_COUNT = Object.freeze({new: 0, late: 0, replayed: 0})
const EMPTY_TRANSITIONS = Object.freeze({})
const EMPTY_COVERAGE = Object.freeze({before: EMPTY_ARRAY, after: EMPTY_ARRAY})

const plural = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`

function formatSentence(addedEvents, late, replayed, changed, addedChecks) {
  return `Accepted ${plural(addedEvents, 'event')} (${late} late, ${replayed} replayed); ${plural(changed, 'check')} changed, ${addedChecks} added.`
}

function freezeCheck(check) {
  for (let i = 0; i < check.evidence.length; i++) Object.freeze(check.evidence[i])
  Object.freeze(check.evidence)
  Object.freeze(check.missing)
  if (check.hidden !== null) Object.freeze(check.hidden)
  return Object.freeze(check)
}

function freezeRanges(ranges) {
  if (!ranges.length) return EMPTY_ARRAY
  for (let i = 0; i < ranges.length; i++) Object.freeze(ranges[i])
  return Object.freeze(ranges)
}

function freezeReport(complete, checks, untriggered, undetermined, missing, history = fingerprint([])) {
  Object.freeze(checks)
  Object.freeze(untriggered)
  Object.freeze(undetermined)
  return Object.freeze(withHistory({complete, checks, untriggered, undetermined, coverage: Object.freeze({missing})}, history))
}

function sameRanges(a, b) {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++)
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false
  return true
}

function sameHidden(a, b) {
  if (a === b) return true
  return a !== null && b !== null && a[0] === b[0] && a[1] === b[1]
}

function sameCheck(a, b) {
  if (a.status !== b.status || a.reset !== b.reset || !sameHidden(a.hidden, b.hidden)) return false
  if (a.evidence.length !== b.evidence.length || a.missing.length !== b.missing.length) return false
  for (let i = 0; i < a.evidence.length; i++)
    if (a.evidence[i].step !== b.evidence[i].step || a.evidence[i].id !== b.evidence[i].id) return false
  for (let i = 0; i < a.missing.length; i++)
    if (a.missing[i] !== b.missing[i]) return false
  return true
}

function hasEvidence(evidence, step, id) {
  for (let i = 0; i < evidence.length; i++)
    if (evidence[i].step === step && evidence[i].id === id) return true
  return false
}

// Index of the first event in `sorted` with seq >= target, or sorted.length.
function lowerBound(sorted, target) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (sorted[mid].seq < target) low = mid + 1
    else high = mid
  }
  return low
}

// Remove every integer covered by canonical `remove` out of canonical `ranges`.
function subtractRanges(ranges, remove) {
  if (!ranges.length || !remove.length) return ranges
  const out = []
  let j = 0
  let changed = false
  for (let i = 0; i < ranges.length; i++) {
    let start = ranges[i][0]
    const end = ranges[i][1]
    while (j < remove.length && remove[j][1] < start) j++
    let k = j
    let open = true
    let touched = false
    while (k < remove.length && remove[k][0] <= end) {
      const rs = remove[k][0]
      const re = remove[k][1]
      touched = true
      changed = true
      if (rs > start) out.push(Object.freeze([start, rs - 1]))
      if (re >= end) { open = false; break }
      start = re + 1
      k++
    }
    if (open) out.push(touched ? Object.freeze([start, end]) : ranges[i])
    j = k > 0 && remove[k - 1][1] > end ? k - 1 : k
  }
  return changed ? out : ranges
}

// Remove each sequence number of `sortedEvents` out of canonical `ranges`.
function subtractSeqs(ranges, sortedEvents) {
  if (!ranges.length || !sortedEvents.length) return ranges
  const out = []
  let j = 0
  let changed = false
  for (let i = 0; i < ranges.length; i++) {
    let start = ranges[i][0]
    const end = ranges[i][1]
    while (j < sortedEvents.length && sortedEvents[j].seq < start) j++
    let open = true
    let touched = false
    while (j < sortedEvents.length && sortedEvents[j].seq <= end) {
      const seq = sortedEvents[j].seq
      touched = true
      changed = true
      if (seq > start) out.push(Object.freeze([start, seq - 1]))
      if (seq === end) { open = false; j++; break }
      start = seq + 1
      j++
    }
    if (open) out.push(touched ? Object.freeze([start, end]) : ranges[i])
  }
  return changed ? out : ranges
}

// Smallest sequence number belonging to exactly one of the two canonical range lists, or Infinity.
function lowestRangeDiff(a, b) {
  let i = 0
  let j = 0
  let pos = 0
  while (i < a.length && j < b.length) {
    const as = a[i][0] > pos ? a[i][0] : pos
    const ae = a[i][1]
    if (as > ae) { i++; continue }
    const bs = b[j][0] > pos ? b[j][0] : pos
    const be = b[j][1]
    if (bs > be) { j++; continue }
    if (as !== bs) return as < bs ? as : bs
    const common = ae < be ? ae : be
    if (common === Number.MAX_SAFE_INTEGER) return Infinity
    pos = common + 1
    if (ae === common) i++
    if (be === common) j++
  }
  while (i < a.length) {
    const as = a[i][0] > pos ? a[i][0] : pos
    if (as <= a[i][1]) return as
    i++
  }
  while (j < b.length) {
    const bs = b[j][0] > pos ? b[j][0] : pos
    if (bs <= b[j][1]) return bs
    j++
  }
  return Infinity
}

// Reject if any existing event falls inside any canonical range of `added`.
function ensureNoEventInside(sortedEvents, added) {
  if (!sortedEvents.length || !added.length) return
  if (sortedEvents.length <= added.length) {
    for (let i = 0; i < sortedEvents.length; i++)
      if (contains(added, sortedEvents[i].seq)) fail('event inside missing range')
    return
  }
  for (let i = 0; i < added.length; i++) {
    const idx = lowerBound(sortedEvents, added[i][0])
    if (idx < sortedEvents.length && sortedEvents[idx].seq <= added[i][1])
      fail('event inside missing range')
  }
}

// Validate a delivered batch against `byId` and `sortedEvents` without mutating either.
// Returns {fresh (sorted by seq), newCount, lateCount, replayed}.
function validateDelivery(delivered, scope, sortedEvents, byId, prevLastSeq) {
  if (!Array.isArray(delivered)) fail('invalid stream')
  const batchById = new Map()
  const fresh = []
  let newCount = 0
  let lateCount = 0
  let replayed = 0
  for (let i = 0; i < delivered.length; i++) {
    const event = own(delivered, i)
    if (!isObject(event)) fail('invalid stream')
    const id = own(event, 'id')
    const step = own(event, 'step')
    const declared = own(event, 'seq')
    if (own(event, 'stream') !== scope || !isKey(id) || !isSeq(declared) || !isCode(step))
      fail('invalid stream')
    const seq = declared + 0
    const previous = byId.get(id) ?? batchById.get(id)
    if (previous !== undefined) {
      if (previous.step !== step || previous.seq !== seq) fail('conflicting replay')
      replayed++
      continue
    }
    const record = Object.freeze({id, step, seq})
    batchById.set(id, record)
    fresh.push(record)
    if (seq < prevLastSeq) lateCount++
    else newCount++
  }
  if (fresh.length > 1) {
    fresh.sort((a, b) => a.seq - b.seq)
    for (let i = 1; i < fresh.length; i++)
      if (fresh[i - 1].seq === fresh[i].seq) fail('ambiguous sequence')
  }
  if (sortedEvents.length && fresh.length) {
    for (let i = 0; i < fresh.length; i++) {
      const idx = lowerBound(sortedEvents, fresh[i].seq)
      if (idx < sortedEvents.length && sortedEvents[idx].seq === fresh[i].seq)
        fail('ambiguous sequence')
    }
  }
  if (byId.size + fresh.length > LIMITS.maxHistoryEvents) fail('history limit')
  return {fresh, newCount, lateCount, replayed}
}

function mergeSortedEvents(existing, fresh) {
  if (!fresh.length) return existing
  if (!existing.length) return fresh
  const out = new Array(existing.length + fresh.length)
  let i = 0
  let j = 0
  let k = 0
  while (i < existing.length && j < fresh.length)
    out[k++] = existing[i].seq < fresh[j].seq ? existing[i++] : fresh[j++]
  while (i < existing.length) out[k++] = existing[i++]
  while (j < fresh.length) out[k++] = fresh[j++]
  return out
}

// Reconstruct a revision's full checks array iteratively via its prefix-delta chain.
function materializeChecks(node, total) {
  if (total === 0) return []
  const slices = []
  let cur = node
  let need = total
  while (cur !== null && need > 0) {
    if (need > cur.keep) {
      slices.push(cur.suffix, need - cur.keep)
      need = cur.keep
    }
    cur = cur.parent
  }
  const out = new Array(total)
  let pos = 0
  for (let i = slices.length - 2; i >= 0; i -= 2) {
    const suffix = slices[i]
    const count = slices[i + 1]
    for (let j = 0; j < count; j++) out[pos++] = suffix[j]
  }
  return out
}

function parseAddOptions(options) {
  const {ranges: addedMissing, maxChecks} = parseOptions(options, ADD_OPTIONS)
  const resolved = options === undefined ? [] : parseRanges(own(options, 'resolved'))
  return {addedMissing, resolved, maxChecks}
}

function computeNextRanges(oldRanges, addedMissing, resolved, fresh) {
  let next = addedMissing.length ? union(oldRanges, addedMissing) : oldRanges
  if (resolved.length) next = subtractRanges(next, resolved)
  if (fresh.length) next = subtractSeqs(next, fresh)
  if (next === oldRanges || sameRanges(oldRanges, next)) return {afterRanges: oldRanges, changed: false}
  if (next.length > LIMITS.maxRanges) fail('range limit')
  return {afterRanges: freezeRanges(next), changed: true}
}

function eventRef(record) {
  return Object.freeze({step: record.step, id: record.id, seq: record.seq})
}

function diffChecks(prevChecks, keepCount, suffix, oldRanges, prevLastSeq, lookupById) {
  if (!suffix.length) return {corrections: EMPTY_ARRAY, added: EMPTY_ARRAY, transitions: EMPTY_TRANSITIONS}
  const prior = new Map()
  for (let i = keepCount; i < prevChecks.length; i++) {
    const check = prevChecks[i]
    let byRule = prior.get(check.trigger)
    if (byRule === undefined) {
      byRule = new Map()
      prior.set(check.trigger, byRule)
    }
    byRule.set(check.rule, check)
  }
  const corrections = []
  const added = []
  let transitions = null
  const explain = (cause, id) => {
    const rec = lookupById(id)
    return Object.freeze({cause, event: eventRef(rec), undeclared: !contains(oldRanges, rec.seq)})
  }
  for (let i = 0; i < suffix.length; i++) {
    const after = suffix[i]
    const triggerRec = lookupById(after.trigger)
    const seq = triggerRec.seq
    const before = prior.get(after.trigger)?.get(after.rule)
    if (before === undefined) {
      added.push(Object.freeze({rule: after.rule, trigger: after.trigger, seq, late: seq < prevLastSeq, check: after}))
      continue
    }
    if (sameCheck(before, after)) continue
    const reason = []
    if (before.reset !== after.reset) reason.push(explain('late-reset', after.reset))
    for (let j = 0; j < after.evidence.length; j++) {
      const ev = after.evidence[j]
      if (!hasEvidence(before.evidence, ev.step, ev.id)) reason.push(explain('late-evidence', ev.id))
    }
    if (!sameHidden(before.hidden, after.hidden))
      reason.push(Object.freeze({cause: 'coverage-changed', before: before.hidden, after: after.hidden}))
    const statusChanged = before.status !== after.status
    if (statusChanged) {
      if (transitions === null) transitions = {}
      const key = `${before.status}->${after.status}`
      transitions[key] = (own(transitions, key) ?? 0) + 1
    }
    corrections.push(Object.freeze({
      rule: after.rule,
      trigger: after.trigger,
      seq,
      before,
      after,
      statusChanged,
      reason: Object.freeze(reason),
    }))
  }
  return {
    corrections: corrections.length ? Object.freeze(corrections) : EMPTY_ARRAY,
    added: added.length ? Object.freeze(added) : EMPTY_ARRAY,
    transitions: transitions === null ? EMPTY_TRANSITIONS : Object.freeze(transitions),
  }
}

function makeInitialState(compiled, checkpointEvery) {
  const {untriggered, undetermined} = pending(compiled, EMPTY_MAP, EMPTY_ARRAY)
  const report = freezeReport(compiled.complete, [], untriggered, undetermined, EMPTY_ARRAY)
  const summary = Object.freeze({
    sentence: 'Initial empty history.',
    events: EMPTY_EVENTS_COUNT,
    rewoundTo: null,
    changed: 0,
    added: 0,
    transitions: EMPTY_TRANSITIONS,
  })
  const rev0 = Object.freeze({
    revision: 0,
    report,
    corrections: EMPTY_ARRAY,
    added: EMPTY_ARRAY,
    coverage: EMPTY_COVERAGE,
    summary,
  })
  const meta0 = {
    revision: 0,
    checksNode: null,
    checkCount: 0,
    untriggered: report.untriggered,
    undetermined: report.undetermined,
    missing: EMPTY_ARRAY,
    coverage: EMPTY_COVERAGE,
    corrections: EMPTY_ARRAY,
    added: EMPTY_ARRAY,
    summary,
  }
  return {
    compiled,
    checkpointEvery,
    events: [],
    byId: new Map(),
    ranges: EMPTY_ARRAY,
    latest: new Map(),
    evalUsed: 0,
    checkpoints: [],
    checksNode: null,
    checks: EMPTY_ARRAY,
    records: [meta0],
    latestRevision: rev0,
  }
}

// Pending state belongs to the whole rule, not to any one historical check.
function pendingChanges(rules, prior, report, latest, freshById) {
  const statusOf = value => {
    const pending = new Set(value.untriggered)
    const uncertain = new Set(value.undetermined)
    return id => pending.has(id) ? 'untriggered' : uncertain.has(id) ? 'undetermined' : 'triggered'
  }
  const oldStatus = statusOf(prior)
  const newStatus = statusOf(report)
  const changes = []
  for (const rule of rules) {
    const before = oldStatus(rule.id)
    const after = newStatus(rule.id)
    if (before === after) continue
    const witness = after === 'triggered' ? latest.get(rule.before) : effectiveReset(rule, latest)
    const reason = after !== 'undetermined' && witness && freshById?.has(witness.id)
      ? {cause: after === 'triggered' ? 'trigger' : 'reset', ...eventRef(witness)}
      : {cause: 'coverage-changed'}
    changes.push(Object.freeze({rule: rule.id, before, after, reason: Object.freeze(reason)}))
  }
  return Object.freeze(changes)
}

function applyBatch(state, delivered, options, enforceRevisionLimit, skipNoOp, rejectFreshInMissing = false) {
  const {compiled, checkpointEvery} = state
  const {addedMissing, resolved, maxChecks} = parseAddOptions(options)
  const oldRanges = state.ranges
  const oldEvents = state.events
  const prevLastSeq = oldEvents.length ? oldEvents[oldEvents.length - 1].seq : -1

  // Validate delivery first (invalid stream, conflicting replay, ambiguous sequence, history limit).
  const {fresh, newCount, lateCount, replayed} =
    validateDelivery(delivered, compiled.scope, oldEvents, state.byId, prevLastSeq)
  // Validate range constraints without mutating state.
  for (let i = 0; i < resolved.length; i++)
    if (!covers(oldRanges, resolved[i][0], resolved[i][1])) fail('invalid range')
  ensureNoEventInside(oldEvents, addedMissing)
  if (rejectFreshInMissing) ensureNoEventInside(fresh, addedMissing)
  const {afterRanges, changed: rangesChanged} = computeNextRanges(oldRanges, addedMissing, resolved, fresh)

  if (skipNoOp && !fresh.length && !rangesChanged) return {changed: false, revision: state.latestRevision}
  if (enforceRevisionLimit && state.records.length - 1 >= LIMITS.maxRevisions) fail('history limit')

  let minAffected = fresh.length && fresh[0].seq < prevLastSeq ? fresh[0].seq : Infinity
  if (rangesChanged) {
    const firstDiff = lowestRangeDiff(oldRanges, afterRanges)
    if (firstDiff <= prevLastSeq && firstDiff < minAffected) minAffected = firstDiff
  }
  const rewoundTo = minAffected === Infinity ? null : minAffected

  const prevChecks = state.checks
  let startIndex
  let keepCount
  let budget
  let latest
  let keptCheckpoints

  if (rewoundTo === null) {
    startIndex = oldEvents.length
    keepCount = prevChecks.length
    budget = LIMITS.maxEvaluations - state.evalUsed
    latest = fresh.length ? new Map(state.latest) : state.latest
    keptCheckpoints = state.checkpoints.length
  } else {
    let cpIdx = state.checkpoints.length - 1
    while (cpIdx >= 0 && state.checkpoints[cpIdx].lastSeq >= rewoundTo) cpIdx--
    if (cpIdx >= 0) {
      const cp = state.checkpoints[cpIdx]
      startIndex = cp.eventIndex
      keepCount = cp.checkCount
      budget = LIMITS.maxEvaluations - cp.evalUsed
      latest = new Map(cp.latest)
      keptCheckpoints = cpIdx + 1
    } else {
      startIndex = 0
      keepCount = 0
      budget = LIMITS.maxEvaluations
      latest = new Map()
      keptCheckpoints = 0
    }
  }

  if (keepCount > maxChecks) fail('check limit')

  // Strictly-appending batches avoid copying `oldEvents`; `fresh` is pushed in-place at commit.
  const isAppend = oldEvents.length > 0 && fresh.length > 0 && fresh[0].seq > oldEvents[oldEvents.length - 1].seq
  const mergedEvents = isAppend ? null : mergeSortedEvents(oldEvents, fresh)
  const totalEvents = isAppend ? oldEvents.length + fresh.length : mergedEvents.length
  const mode = {window: true, ranges: afterRanges, maxChecks}
  const suffix = []
  const addedCheckpoints = []
  for (let i = startIndex; i < totalEvents; i++) {
    const event = isAppend ? (i < oldEvents.length ? oldEvents[i] : fresh[i - oldEvents.length]) : mergedEvents[i]
    const beforeLen = suffix.length
    budget = evaluateEvent(compiled, latest, event, mode, budget, keepCount, suffix)
    for (let k = beforeLen; k < suffix.length; k++) freezeCheck(suffix[k])
    if (checkpointEvery !== Infinity && (i + 1) % checkpointEvery === 0) {
      addedCheckpoints.push({
        eventIndex: i + 1,
        lastSeq: event.seq,
        checkCount: keepCount + suffix.length,
        evalUsed: LIMITS.maxEvaluations - budget,
        latest: new Map(latest),
      })
    }
  }

  const freshById = fresh.length ? new Map(fresh.map(r => [r.id, r])) : null
  const lookupById = freshById === null ? id => state.byId.get(id) : id => state.byId.get(id) ?? freshById.get(id)
  const {corrections, added, transitions} =
    diffChecks(prevChecks, keepCount, suffix, oldRanges, prevLastSeq, lookupById)

  let nextChecksNode = state.checksNode
  let nextChecks = prevChecks
  if (keepCount !== prevChecks.length || suffix.length) {
    const frozenSuffix = Object.freeze(suffix)
    nextChecksNode = keepCount === 0
      ? (frozenSuffix.length ? {parent: null, keep: 0, suffix: frozenSuffix} : null)
      : {parent: state.checksNode, keep: keepCount, suffix: frozenSuffix}
    if (keepCount === 0) nextChecks = frozenSuffix
    else if (keepCount === prevChecks.length) nextChecks = Object.freeze([...prevChecks, ...frozenSuffix])
    else {
      const combined = new Array(keepCount + frozenSuffix.length)
      for (let i = 0; i < keepCount; i++) combined[i] = prevChecks[i]
      for (let i = 0; i < frozenSuffix.length; i++) combined[keepCount + i] = frozenSuffix[i]
      nextChecks = Object.freeze(combined)
    }
  }

  const {untriggered, undetermined} = pending(compiled, latest, afterRanges)
  const history = isAppend ? fingerprint(fresh, state.latestRevision.report.historyFingerprint) : fingerprint(mergedEvents)
  const report = freezeReport(compiled.complete, nextChecks, untriggered, undetermined, afterRanges, history)
  const coverage = rangesChanged
    ? Object.freeze({before: oldRanges, after: afterRanges})
    : Object.freeze({before: oldRanges, after: oldRanges})
  const changes = pendingChanges(compiled.rules, state.latestRevision.report, report, latest, freshById)
  const sentence = formatSentence(fresh.length, lateCount, replayed, corrections.length, added.length)
  const summary = Object.freeze({
    ...(changes.length ? {pendingChanges: changes} : {}),
    sentence: changes.length ? sentence + ' Pending state changed for ' + plural(changes.length, 'rule') + '.' : sentence,
    events: Object.freeze({new: newCount, late: lateCount, replayed}),
    rewoundTo,
    changed: corrections.length,
    added: added.length,
    transitions,
  })
  const revNumber = state.records.length
  const revision = Object.freeze({revision: revNumber, report, corrections, added, coverage, summary})

  // Commit state only after every validation and evaluation succeeded.
  if (isAppend) {
    for (let i = 0; i < fresh.length; i++) state.events.push(fresh[i])
  } else {
    state.events = mergedEvents
  }
  for (let i = 0; i < fresh.length; i++) state.byId.set(fresh[i].id, fresh[i])
  state.ranges = afterRanges
  state.latest = latest
  state.evalUsed = LIMITS.maxEvaluations - budget
  if (keptCheckpoints !== state.checkpoints.length) state.checkpoints.length = keptCheckpoints
  for (let i = 0; i < addedCheckpoints.length; i++) state.checkpoints.push(addedCheckpoints[i])
  state.checksNode = nextChecksNode
  state.checks = nextChecks
  state.latestRevision = revision
  state.records.push({
    revision: revNumber,
    history,
    checksNode: nextChecksNode,
    checkCount: nextChecks.length,
    untriggered: report.untriggered,
    undetermined: report.undetermined,
    missing: afterRanges,
    coverage,
    corrections,
    added,
    summary,
  })
  return {changed: true, revision}
}

export function createFlowHistory(policy, options) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    if (options !== undefined && (!isRecord(options) || !onlyKeys(options, HISTORY_OPTIONS)))
      fail('invalid options')
    const declared = options === undefined ? undefined : own(options, 'checkpointEvery')
    if (declared !== undefined && !(Number.isSafeInteger(declared) && declared >= 1))
      fail('invalid options')
    const state = makeInitialState(compiled, declared ?? DEFAULT_CHECKPOINT_EVERY)

    const add = (events, addOptions) =>
      guard(() => applyBatch(state, events, addOptions, true, true).revision)

    const revision = n => guard(() => {
      if (!Number.isSafeInteger(n) || n < 0 || n >= state.records.length) fail('invalid options')
      const index = n + 0
      if (index === state.records.length - 1) return state.latestRevision
      const meta = state.records[index]
      const checks = materializeChecks(meta.checksNode, meta.checkCount)
      const report = freezeReport(compiled.complete, checks, meta.untriggered, meta.undetermined, meta.missing, meta.history)
      return Object.freeze({
        revision: meta.revision,
        report,
        corrections: meta.corrections,
        added: meta.added,
        coverage: meta.coverage,
        summary: meta.summary,
      })
    }, 'invalid options')

    return Object.freeze({
      get report() { return state.latestRevision.report },
      get coverage() { return state.ranges },
      get revisions() { return state.records.length - 1 },
      add,
      revision,
    })
  })
}

export function backfillInspect(history, late, policy, options) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    parseAddOptions(options)
    if (!isRecord(history) || !onlyKeys(history, INPUT_HISTORY_KEYS)) fail('invalid input')
    const baseEvents = own(history, 'events')
    const baseMissing = own(history, 'missing')
    const state = makeInitialState(compiled, Infinity)
    applyBatch(state, baseEvents, {missing: baseMissing, maxChecks: LIMITS.maxChecks}, false, false, true)
    const {revision} = applyBatch(state, late, options, false, false)
    const stripped = Object.freeze(state.events.map(e =>
      Object.freeze({id: e.id, stream: compiled.scope, step: e.step, seq: e.seq})))
    return Object.freeze({
      report: revision.report,
      corrections: revision.corrections,
      added: revision.added,
      coverage: revision.coverage,
      summary: revision.summary,
      history: Object.freeze({events: stripped, missing: state.ranges}),
    })
  })
}
