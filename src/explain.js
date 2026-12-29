// Additive human- and machine-readable explanations for checks, reports, discover results and logs.
// Every output is deeply frozen and never mutates or echoes raw caller metadata.
import {fail, guard} from './errors.js'
import {codeList, compilePolicy, deepFreeze, exactKeys, isCode, isKey, isRecord, isSeq, onlyKeys, own} from './input.js'
import {parseRanges} from './ranges.js'
import {compileLogPolicy} from './log.js'

const CONTEXT_KEYS = new Set(['events', 'snapshot', 'missing'])
const DISCOVER_OPTION_KEYS = new Set(['expected'])
const LOG_KEYS = new Set(['format', 'order', 'cases', 'skipped'])
const CASE_KEYS = new Set(['stream', 'events'])
const LOG_EVENT_KEYS = new Set(['id', 'stream', 'step', 'seq', 'line'])
const SKIPPED_KEYS = new Set(['replayed', 'lifecycle', 'unrelated'])
const STATUSES = new Set(['observed', 'gap', 'unknown'])
const FORMATS = new Set(['csv', 'xes', 'ocel'])
const ORDERS = new Set(['time', 'document'])
const UNSAFE_CHARS = /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g

// Quote strings with JSON.stringify and escape DEL, C1 controls, line separators and bidi controls.
// Numbers are printed without quotes so 1 and "1" stay distinct in every sentence.
function formatToken(value) {
  if (typeof value === 'number') return String(value + 0)
  return JSON.stringify(value).replace(UNSAFE_CHARS, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

function formatRef(ref) {
  const label = ref.step !== null ? `${formatToken(ref.step)} ${formatToken(ref.id)}` : `reset ${formatToken(ref.id)}`
  return ref.line !== undefined ? `${label} (line ${ref.line})` : label
}

function formatRange(range) {
  return range[0] === range[1] ? `${range[0]}` : `${range[0]}..${range[1]}`
}

function makeRef(step, id, seq, line) {
  return line !== undefined ? {step, id, seq, line} : {step, id, seq}
}

function hasCompactedAbove(compacted, low) {
  if (compacted === null) return false
  if (low === null) return true
  const envelopes = compacted.envelopes
  for (let i = 0; i < envelopes.length; i++)
    if (envelopes[i].end > low) return true
  return false
}

function clipRanges(ranges, low, high) {
  if (!ranges.length || low > high) return []
  const out = []
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges[i][0] > low ? ranges[i][0] : low
    const end = ranges[i][1] < high ? ranges[i][1] : high
    if (start <= end) out.push([start, end])
  }
  return out
}

function rangesAfter(ranges, low) {
  if (!ranges.length) return []
  const out = []
  const minStart = low < 0 ? 0 : low === Number.MAX_SAFE_INTEGER ? Infinity : low + 1
  if (minStart === Infinity) return out
  for (let i = 0; i < ranges.length; i++) {
    if (ranges[i][1] <= low) continue
    const start = ranges[i][0] > minStart ? ranges[i][0] : minStart
    out.push([start, ranges[i][1]])
  }
  return out
}

function collectOrderIds(tied) {
  const ids = []
  const seen = new Set()
  const add = id => {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  for (let i = 0; i < tied.length; i++) {
    const entry = tied[i]
    if (entry.conflict !== 'reset-trigger')
      for (let j = 0; j < entry.ids.length; j++) add(entry.ids[j])
    for (let j = 0; j < entry.with.length; j++) add(entry.with[j])
  }
  return ids
}

function readPair(value, err) {
  if (!Array.isArray(value) || value.length !== 2) fail(err)
  const start = own(value, 0)
  const end = own(value, 1)
  if (!isSeq(start) || !isSeq(end) || start > end) fail(err)
  return [start + 0, end + 0]
}

function readCodeArray(value, err) {
  if (!Array.isArray(value)) fail(err)
  const out = []
  for (let i = 0; i < value.length; i++) {
    const item = own(value, i)
    if (!isCode(item)) fail(err)
    out.push(item)
  }
  return out
}

function readKeyArray(value, err) {
  if (!Array.isArray(value)) fail(err)
  const out = []
  for (let i = 0; i < value.length; i++) {
    const item = own(value, i)
    if (!isKey(item)) fail(err)
    out.push(typeof item === 'number' ? item + 0 : item)
  }
  return out
}

function readCompactedSummary(value, err = 'invalid report') {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) fail(err)
  const precisionLoss = own(value, 'precisionLoss')
  const width = own(value, 'width')
  const raw = own(value, 'envelopes')
  if (precisionLoss !== true || !isSeq(width) || width < 1 || !Array.isArray(raw)) fail(err)
  const envelopes = []
  for (let i = 0; i < raw.length; i++) {
    const env = own(raw, i)
    if (!isRecord(env)) fail(err)
    const start = own(env, 'start')
    const end = own(env, 'end')
    const ranges = own(env, 'ranges')
    const sequences = own(env, 'sequences')
    if (!isSeq(start) || !isSeq(end) || start > end || !isSeq(ranges) || !isSeq(sequences)) fail(err)
    envelopes.push({start: start + 0, end: end + 0, ranges: ranges + 0, sequences: sequences + 0})
  }
  return {precisionLoss: true, width: width + 0, envelopes}
}

function readCheck(raw, ruleById) {
  if (!isRecord(raw)) fail('invalid report')
  const ruleId = own(raw, 'rule')
  const trigger = own(raw, 'trigger')
  const reset = own(raw, 'reset')
  const rawEvidence = own(raw, 'evidence')
  const rawMissing = own(raw, 'missing')
  const status = own(raw, 'status')
  if (!isCode(ruleId) || !ruleById.has(ruleId) || !isKey(trigger) ||
      (reset !== null && !isKey(reset)) || !Array.isArray(rawEvidence) || !STATUSES.has(status))
    fail('invalid report')
  const evidence = []
  for (let i = 0; i < rawEvidence.length; i++) {
    const item = own(rawEvidence, i)
    if (!isRecord(item)) fail('invalid report')
    const step = own(item, 'step')
    const id = own(item, 'id')
    if (!isCode(step) || !isKey(id)) fail('invalid report')
    evidence.push({step, id: typeof id === 'number' ? id + 0 : id})
  }
  const missing = readCodeArray(rawMissing, 'invalid report')
  const rawHidden = own(raw, 'hidden')
  const hidden = rawHidden === undefined || rawHidden === null ? null : readPair(rawHidden, 'invalid report')
  let identity = null
  const rawIdentity = own(raw, 'identity')
  if (rawIdentity !== undefined) {
    if (!isRecord(rawIdentity) || own(rawIdentity, 'reason') !== 'identity-horizon') fail('invalid report')
    const rawUnv = own(rawIdentity, 'unverified')
    if (!Array.isArray(rawUnv)) fail('invalid report')
    const unverified = []
    for (let i = 0; i < rawUnv.length; i++) {
      const u = own(rawUnv, i)
      if (!isRecord(u)) fail('invalid report')
      const role = own(u, 'role')
      const step = own(u, 'step')
      const id = own(u, 'id')
      if ((role !== 'trigger' && role !== 'reset' && role !== 'evidence') || !isCode(step) || !isKey(id))
        fail('invalid report')
      unverified.push({role, step, id: typeof id === 'number' ? id + 0 : id})
    }
    identity = {reason: 'identity-horizon', unverified}
  }
  let order = null
  const rawOrder = own(raw, 'order')
  if (rawOrder !== undefined) {
    if (!isRecord(rawOrder) || own(rawOrder, 'reason') !== 'ambiguous-order') fail('invalid report')
    const rawTied = own(rawOrder, 'tied')
    if (!Array.isArray(rawTied)) fail('invalid report')
    const tied = []
    for (let i = 0; i < rawTied.length; i++) {
      const t = own(rawTied, i)
      if (!isRecord(t)) fail('invalid report')
      const role = own(t, 'role')
      const step = own(t, 'step')
      const conflict = own(t, 'conflict')
      if ((role !== 'reset' && role !== 'evidence') || !isCode(step) ||
          (conflict !== 'trigger' && conflict !== 'peer' && conflict !== 'reset' && conflict !== 'reset-trigger'))
        fail('invalid report')
      tied.push({
        role,
        step,
        ids: readKeyArray(own(t, 'ids'), 'invalid report'),
        conflict,
        with: readKeyArray(own(t, 'with'), 'invalid report'),
      })
    }
    order = {reason: 'ambiguous-order', tied}
  }
  return {
    rule: ruleId,
    trigger: typeof trigger === 'number' ? trigger + 0 : trigger,
    reset: typeof reset === 'number' ? reset + 0 : reset,
    evidence,
    missing,
    status,
    hidden,
    identity,
    order,
  }
}

function readSnapshotRef(raw, step, version) {
  if (raw === null) return null
  if (!isRecord(raw)) fail('invalid snapshot')
  const id = own(raw, 'id')
  const seq = own(raw, 'seq')
  const verified = version > 1 ? own(raw, 'verified') : false
  if (!isKey(id) || !isSeq(seq) || typeof verified !== 'boolean') fail('invalid snapshot')
  return {step, id: typeof id === 'number' ? id + 0 : id, seq: seq + 0, verified}
}

function indexSnapshot(snapshot, compiled) {
  if (!isRecord(snapshot) || own(snapshot, 'format') !== 'open-flow-discovery/snapshot') fail('invalid snapshot')
  const version = own(snapshot, 'snapshotVersion')
  if (version !== 1 && version !== 2) fail('snapshot version')
  if (own(snapshot, 'stream') !== compiled.scope) fail('snapshot stream mismatch')
  const rawRules = own(snapshot, 'rules')
  if (!Array.isArray(rawRules) || rawRules.length !== compiled.rules.length) fail('invalid snapshot')
  const byId = new Map()
  const verifiedById = new Map()
  const byRule = new Map()
  const record = ref => {
    if (ref === null) return
    byId.set(ref.id, {step: ref.step, id: ref.id, seq: ref.seq})
    verifiedById.set(ref.id, ref.verified)
  }
  for (let i = 0; i < compiled.rules.length; i++) {
    const rule = compiled.rules[i]
    const entry = own(rawRules, i)
    if (!isRecord(entry) || own(entry, 'rule') !== rule.id) fail('invalid snapshot')
    const trigger = readSnapshotRef(own(entry, 'trigger'), rule.before, version)
    record(trigger)
    let reset = null
    const multi = rule.resets.length > 1
    if (multi) {
      if (version === 1) fail('invalid snapshot')
      const rawResets = own(entry, 'resets')
      if (!Array.isArray(rawResets) || rawResets.length !== rule.resets.length) fail('invalid snapshot')
      for (let j = 0; j < rule.resets.length; j++) {
        const r = readSnapshotRef(own(rawResets, j), rule.resets[j], version)
        record(r)
        if (r !== null && (reset === null || r.seq > reset.seq)) reset = r
      }
      const rawReset = own(entry, 'reset')
      if (reset === null) {
        if (rawReset !== null) fail('invalid snapshot')
      } else {
        const check = readSnapshotRef(rawReset, reset.step, version)
        if (check === null || check.id !== reset.id || check.seq !== reset.seq || check.verified !== reset.verified)
          fail('invalid snapshot')
      }
    } else if (rule.resets.length === 1) {
      reset = readSnapshotRef(own(entry, 'reset'), rule.resets[0], version)
      record(reset)
    } else if (own(entry, 'reset') !== null) {
      fail('invalid snapshot')
    }
    const rawNeeds = own(entry, 'require')
    if (!Array.isArray(rawNeeds) || rawNeeds.length !== rule.require.length) fail('invalid snapshot')
    for (let j = 0; j < rule.require.length; j++)
      record(readSnapshotRef(own(rawNeeds, j), rule.require[j], version))
    byRule.set(rule.id, {trigger, reset})
  }
  const rawLast = own(snapshot, 'last')
  if (rawLast !== null) {
    if (!isRecord(rawLast)) fail('invalid snapshot')
    const id = own(rawLast, 'id')
    const step = own(rawLast, 'step')
    const seq = own(rawLast, 'seq')
    if (!isKey(id) || !isCode(step) || !isSeq(seq)) fail('invalid snapshot')
    const normId = typeof id === 'number' ? id + 0 : id
    if (!byId.has(normId)) byId.set(normId, {step, id: normId, seq: seq + 0})
  }
  let compacted = null
  if (version === 2) {
    const rawCoverage = own(snapshot, 'coverage')
    if (!isRecord(rawCoverage)) fail('invalid snapshot')
    compacted = readCompactedSummary(own(rawCoverage, 'compacted'), 'invalid snapshot')
    const rawIdentity = own(snapshot, 'identity')
    if (!isRecord(rawIdentity)) fail('invalid snapshot')
    const rawEntries = own(rawIdentity, 'entries')
    if (!Array.isArray(rawEntries)) fail('invalid snapshot')
    for (let i = 0; i < rawEntries.length; i++) {
      const tuple = own(rawEntries, i)
      if (!Array.isArray(tuple) || tuple.length !== 3) fail('invalid snapshot')
      const seq = own(tuple, 0)
      const id = own(tuple, 1)
      const step = own(tuple, 2)
      if (!isSeq(seq) || !isKey(id) || !isCode(step)) fail('invalid snapshot')
      const normId = typeof id === 'number' ? id + 0 : id
      if (!byId.has(normId)) byId.set(normId, {step, id: normId, seq: seq + 0})
    }
  }
  return {byId, verifiedById, byRule, compacted}
}

function indexEvents(rawEvents, scope, allowTies, includeLine) {
  if (!Array.isArray(rawEvents)) fail('invalid stream')
  const seen = new Map()
  const list = []
  for (let i = 0; i < rawEvents.length; i++) {
    const ev = own(rawEvents, i)
    if (!isRecord(ev)) fail('invalid stream')
    const id = own(ev, 'id')
    const step = own(ev, 'step')
    const declared = own(ev, 'seq')
    if (own(ev, 'stream') !== scope || !isKey(id) || !isSeq(declared) || !isCode(step)) fail('invalid stream')
    const normId = typeof id === 'number' ? id + 0 : id
    const seq = declared + 0
    const rawLine = includeLine ? own(ev, 'line') : undefined
    if (rawLine !== undefined && !(Number.isSafeInteger(rawLine) && rawLine >= 1)) fail('invalid stream')
    const prev = seen.get(normId)
    if (prev !== undefined) {
      if (allowTies || prev.step !== step || prev.seq !== seq) fail('conflicting replay')
      continue
    }
    const rec = rawLine !== undefined ? {step, id: normId, seq, line: rawLine + 0} : {step, id: normId, seq}
    seen.set(normId, rec)
    list.push(rec)
  }
  if (!allowTies) {
    list.sort((a, b) => a.seq - b.seq)
    for (let i = 1; i < list.length; i++)
      if (list[i - 1].seq === list[i].seq) fail('ambiguous sequence')
  }
  const byStep = new Map()
  for (let i = 0; i < list.length; i++) {
    const rec = list[i]
    let arr = byStep.get(rec.step)
    if (arr === undefined) {
      arr = []
      byStep.set(rec.step, arr)
    }
    arr.push(rec)
  }
  return {byId: seen, byStep, sorted: list, allowTies, includeLine}
}

// Find the latest event(s) of `step` with seq < cutoff.
// In untied histories returns at most one ref; in tied logs returns every event of the step in its
// latest group strictly below cutoff, preserving file order.
function findStaleForStep(events, step, cutoff) {
  const list = events.byStep.get(step)
  if (list === undefined) return []
  let idx = list.length - 1
  while (idx >= 0 && list[idx].seq >= cutoff) idx--
  if (idx < 0) return []
  if (!events.allowTies) {
    const r = list[idx]
    return [makeRef(r.step, r.id, r.seq, r.line)]
  }
  const targetSeq = list[idx].seq
  let start = idx
  while (start > 0 && list[start - 1].seq === targetSeq) start--
  const out = []
  for (let i = start; i <= idx; i++) {
    const r = list[i]
    out.push(makeRef(r.step, r.id, r.seq, r.line))
  }
  return out
}

function describeCause(cause) {
  switch (cause.cause) {
    case 'missing-evidence': {
      const steps = cause.steps.map(formatToken).join(', ')
      const after = cause.reset !== null ? ` after ${formatRef(cause.reset)}` : ''
      if (cause.stale === null) return `missing ${steps}${after} (earlier records not supplied)`
      if (cause.stale.length) {
        const staleList = cause.stale.map(formatRef).join(', ')
        return `missing ${steps}${after} (earlier ${staleList} no longer counts)`
      }
      return `missing ${steps}${after}`
    }
    case 'completeness-unknown':
      return 'log completeness is unknown'
    case 'missing-range':
      return `missing sequence ${cause.ranges.length === 1 ? 'range' : 'ranges'} ${cause.ranges.map(formatRange).join(', ')}`
    case 'identity-horizon':
      return `unverified ${cause.unverified.map(u => `${u.role} ${formatToken(u.step)} ${formatToken(u.id)}`).join(', ')}`
    case 'ambiguous-order':
      return `ambiguous order for ${cause.tied.map(t => {
        const left = t.ids.map(formatToken).join(', ')
        const right = t.with.map(formatToken).join(', ')
        return right ? `${formatToken(t.step)} ${left} vs ${right}` : `${formatToken(t.step)} ${left}`
      }).join('; ')}`
    case 'no-trigger':
      return `no ${formatToken(cause.step)} yet`
    case 'reset-after-trigger':
      return `no ${formatToken(cause.trigger.step)} since ${formatRef(cause.reset)} after ${formatRef(cause.trigger)}`
    case 'pending':
      return 'pending state without history'
    default:
      return cause.cause
  }
}

function checkSentence(ruleId, trigger, reset, evidence, status, causes) {
  const head = `${formatToken(ruleId)}: ${formatRef(trigger)}`
  if (status === 'observed') {
    const evList = evidence.map(formatRef).join(', ')
    return reset !== null
      ? `${head} is observed; ${evList} followed ${formatRef(reset)}.`
      : `${head} is observed; ${evList} preceded it.`
  }
  const detail = causes.map(describeCause).join('; ')
  if (status === 'gap') return `${head} has a gap; ${detail}.`
  return `${head} is unknown; ${detail}.`
}

function ruleSentence(ruleId, trigger, reset, status, causes) {
  const head = `${formatToken(ruleId)}: ${status}`
  if (causes.length === 1 && causes[0].cause === 'no-trigger') {
    return reset !== null
      ? `${head}; ${describeCause(causes[0])} since ${formatRef(reset)}.`
      : `${head}; ${describeCause(causes[0])}.`
  }
  const detail = causes.map(describeCause).join('; ')
  if (trigger !== null && status === 'undetermined') return `${head} at ${formatRef(trigger)}; ${detail}.`
  return `${head}; ${detail}.`
}

function coverageSentence(complete, missing, compacted) {
  if (complete && !missing.length && compacted === null) return 'Coverage is complete with no missing ranges.'
  const parts = [complete ? 'Coverage is marked complete' : 'Coverage completeness is unknown']
  parts.push(missing.length ? `${missing.length} missing ${missing.length === 1 ? 'range' : 'ranges'}` : 'no missing ranges')
  if (compacted !== null) parts.push('older missing ranges are compacted')
  return `${parts.join('; ')}.`
}

function lookupRef(id, fallbackStep, events, snap) {
  if (events !== null) {
    const rec = events.byId.get(id)
    if (rec !== undefined) return makeRef(rec.step, rec.id, rec.seq, rec.line)
  }
  if (snap !== null) {
    const rec = snap.byId.get(id)
    if (rec !== undefined) return makeRef(rec.step, rec.id, rec.seq, undefined)
  }
  return makeRef(fallbackStep, id, null, undefined)
}

function buildCheckExplanation(check, rule, complete, ctx) {
  const {events, snap, missing, hasMissing, compacted} = ctx
  const trigger = lookupRef(check.trigger, rule.before, events, snap)
  let reset = null
  if (check.reset !== null) {
    let fallbackStep = rule.resets.length === 1 ? rule.resets[0] : null
    if (fallbackStep === null && check.identity !== null) {
      const hit = check.identity.unverified.find(u => u.role === 'reset' && u.id === check.reset)
      if (hit !== undefined) fallbackStep = hit.step
    }
    reset = lookupRef(check.reset, fallbackStep, events, snap)
  }
  const evidence = check.evidence.map(ev => lookupRef(ev.id, ev.step, events, snap))
  const causes = []
  const resolve = []
  let exhaustive = true

  if (check.missing.length > 0) {
    let stale
    if (check.reset === null && check.order === null) {
      stale = []
    } else if (events !== null && (reset !== null ? reset.seq !== null : trigger.seq !== null)) {
      const cutoff = reset !== null ? reset.seq : trigger.seq
      stale = []
      for (let i = 0; i < check.missing.length; i++)
        stale.push(...findStaleForStep(events, check.missing[i], cutoff))
    } else {
      stale = null
      exhaustive = false
    }
    causes.push({cause: 'missing-evidence', steps: check.missing.slice(), reset, stale})
    resolve.push({action: 'add-record', steps: check.missing.slice(), after: reset, before: trigger})
  }

  if (!complete) {
    causes.push({cause: 'completeness-unknown'})
    resolve.push({action: 'attest-complete'})
  }

  if (check.hidden !== null) {
    let low = null
    if (trigger.seq !== null) {
      if (rule.resets.length > 0) {
        if (reset !== null) low = reset.seq
        else if (check.order === null) low = -1
      } else if (check.missing.length > 0) {
        low = -1
      } else {
        let earliest = Infinity
        for (let i = 0; i < evidence.length; i++) {
          if (evidence[i].seq === null) { earliest = Infinity; break }
          if (evidence[i].seq < earliest) earliest = evidence[i].seq
        }
        if (earliest !== Infinity) low = earliest
      }
    }
    let ranges
    if (hasMissing && events !== null && low !== null && trigger.seq !== null) {
      ranges = clipRanges(missing, low + 1, trigger.seq - 1)
      if (!ranges.length) {
        ranges = [[check.hidden[0], check.hidden[1]]]
        exhaustive = false
      }
      if (hasCompactedAbove(compacted, low)) exhaustive = false
    } else {
      ranges = [[check.hidden[0], check.hidden[1]]]
      exhaustive = false
    }
    causes.push({cause: 'missing-range', ranges})
    resolve.push({action: 'add-events', ranges: ranges.map(r => [r[0], r[1]]), steps: [...rule.resets, ...rule.require]})
  }

  if (check.identity !== null && check.identity.unverified.length > 0) {
    const unverified = check.identity.unverified.map(u => ({role: u.role, step: u.step, id: u.id}))
    causes.push({cause: 'identity-horizon', unverified})
    resolve.push({action: 'verify-ids', ids: unverified.map(u => u.id)})
  }

  if (check.order !== null && check.order.tied.length > 0) {
    const tied = check.order.tied.map(t => ({
      role: t.role,
      step: t.step,
      ids: t.ids.slice(),
      conflict: t.conflict,
      with: t.with.slice(),
    }))
    causes.push({cause: 'ambiguous-order', tied})
    resolve.push({action: 'add-order', ids: collectOrderIds(tied)})
  }

  const recorded = check.order !== null ? null : check.missing.length > 0 ? 'gap' : 'observed'
  return {
    kind: 'check',
    rule: rule.id,
    trigger,
    reset,
    evidence,
    status: check.status,
    recorded,
    sentence: checkSentence(rule.id, trigger, reset, evidence, check.status, causes),
    causes,
    resolve,
    exhaustive,
  }
}

function lastStepGroup(events, step) {
  const list = events.byStep.get(step)
  if (list === undefined || !list.length) return []
  const lastSeq = list[list.length - 1].seq
  let start = list.length - 1
  while (start > 0 && list[start - 1].seq === lastSeq) start--
  return list.slice(start)
}

function buildRuleExplanation(rule, status, ctx) {
  const {events, snap, missing, compacted} = ctx
  if (events === null && snap === null) {
    const causes = [{cause: 'pending'}]
    const resolve = [{action: 'add-record', steps: [rule.before], after: null, before: null}]
    return {
      kind: 'rule',
      rule: rule.id,
      trigger: null,
      reset: null,
      status,
      sentence: ruleSentence(rule.id, null, null, status, causes),
      causes,
      resolve,
      exhaustive: false,
    }
  }

  if (events !== null && events.allowTies) {
    const trigGroup = lastStepGroup(events, rule.before)
    const kt = trigGroup.length ? trigGroup[0].seq : -1
    let kr = -1
    const resetsByStep = new Map()
    for (let i = 0; i < rule.resets.length; i++) {
      const rStep = rule.resets[i]
      const g = lastStepGroup(events, rStep)
      if (!g.length) continue
      const gSeq = g[0].seq
      if (gSeq > kr) {
        kr = gSeq
        resetsByStep.clear()
        resetsByStep.set(rStep, g)
      } else if (gSeq === kr) {
        resetsByStep.set(rStep, g)
      }
    }
    const causes = []
    const resolve = []
    if (status === 'undetermined') {
      if (!(kt >= 0 && kr === kt)) fail('invalid report')
      const trigger = trigGroup.length === 1
        ? makeRef(trigGroup[0].step, trigGroup[0].id, trigGroup[0].seq, trigGroup[0].line)
        : null
      const trigIds = trigGroup.map(e => e.id)
      const tied = []
      for (let i = 0; i < rule.resets.length; i++) {
        const rStep = rule.resets[i]
        const list = resetsByStep.get(rStep)
        if (list !== undefined)
          tied.push({role: 'reset', step: rStep, ids: list.map(e => e.id), conflict: 'trigger', with: trigIds.slice()})
      }
      causes.push({cause: 'ambiguous-order', tied})
      resolve.push({action: 'add-order', ids: collectOrderIds(tied)})
      return {
        kind: 'rule',
        rule: rule.id,
        trigger,
        reset: null,
        status,
        sentence: ruleSentence(rule.id, trigger, null, status, causes),
        causes,
        resolve,
        exhaustive: true,
      }
    }
    const trigger = trigGroup.length === 1
      ? makeRef(trigGroup[0].step, trigGroup[0].id, trigGroup[0].seq, trigGroup[0].line)
      : trigGroup.length > 1
        ? makeRef(trigGroup[trigGroup.length - 1].step, trigGroup[trigGroup.length - 1].id, trigGroup[trigGroup.length - 1].seq, trigGroup[trigGroup.length - 1].line)
        : null
    let reset = null
    for (const list of resetsByStep.values()) {
      const last = list[list.length - 1]
      reset = makeRef(last.step, last.id, last.seq, last.line)
    }
    if (trigger === null) causes.push({cause: 'no-trigger', step: rule.before})
    else if (reset === null) fail('invalid report')
    else causes.push({cause: 'reset-after-trigger', trigger, reset})
    resolve.push({action: 'add-record', steps: [rule.before], after: reset, before: null})
    return {
      kind: 'rule',
      rule: rule.id,
      trigger,
      reset,
      status,
      sentence: ruleSentence(rule.id, trigger, reset, status, causes),
      causes,
      resolve,
      exhaustive: true,
    }
  }

  let trigger = null
  let reset = null
  let triggerVerified = true
  let resetVerified = true
  const snapRule = snap !== null ? snap.byRule.get(rule.id) : null
  if (events !== null) {
    const trigList = events.byStep.get(rule.before)
    if (trigList !== undefined && trigList.length) {
      const last = trigList[trigList.length - 1]
      trigger = makeRef(last.step, last.id, last.seq, last.line)
      if (snap !== null && snap.verifiedById.has(last.id)) triggerVerified = snap.verifiedById.get(last.id)
    }
    let bestReset = null
    for (let i = 0; i < rule.resets.length; i++) {
      const rList = events.byStep.get(rule.resets[i])
      if (rList !== undefined && rList.length) {
        const last = rList[rList.length - 1]
        if (bestReset === null || last.seq > bestReset.seq) bestReset = last
      }
    }
    if (bestReset !== null) {
      reset = makeRef(bestReset.step, bestReset.id, bestReset.seq, bestReset.line)
      if (snap !== null && snap.verifiedById.has(bestReset.id)) resetVerified = snap.verifiedById.get(bestReset.id)
    }
  } else if (snapRule !== null && snapRule !== undefined) {
    if (snapRule.trigger !== null) {
      trigger = makeRef(snapRule.trigger.step, snapRule.trigger.id, snapRule.trigger.seq, undefined)
      triggerVerified = snapRule.trigger.verified
    }
    if (snapRule.reset !== null) {
      reset = makeRef(snapRule.reset.step, snapRule.reset.id, snapRule.reset.seq, undefined)
      resetVerified = snapRule.reset.verified
    }
  }

  const causes = []
  const resolve = []
  let exhaustive = true
  const isPending = trigger === null || (reset !== null && reset.seq > trigger.seq)
  if (status === 'undetermined') {
    const steps = [rule.before, ...rule.resets]
    if (isPending) {
      const low = reset !== null && resetVerified ? reset.seq : -1
      const ranges = rangesAfter(missing, low)
      if (ranges.length) {
        causes.push({cause: 'missing-range', ranges})
        resolve.push({action: 'add-events', ranges: ranges.map(r => [r[0], r[1]]), steps})
      }
      if (hasCompactedAbove(compacted, low)) exhaustive = false
      if (trigger !== null && reset !== null && !resetVerified) {
        const unverified = [{role: 'reset', step: reset.step, id: reset.id}]
        causes.push({cause: 'identity-horizon', unverified})
        resolve.push({action: 'verify-ids', ids: [reset.id]})
      }
    } else {
      if (rule.resets.length > 0) {
        const low = trigger.seq
        const ranges = rangesAfter(missing, low)
        if (ranges.length) {
          causes.push({cause: 'missing-range', ranges})
          resolve.push({action: 'add-events', ranges: ranges.map(r => [r[0], r[1]]), steps})
        }
        if (hasCompactedAbove(compacted, low)) exhaustive = false
      }
      if (!triggerVerified) {
        const unverified = [{role: 'trigger', step: trigger.step, id: trigger.id}]
        causes.push({cause: 'identity-horizon', unverified})
        resolve.push({action: 'verify-ids', ids: [trigger.id]})
      }
    }
    if (!causes.length) {
      if (snap !== null) fail('invalid report')
      causes.push({cause: 'pending'})
      resolve.push({action: 'add-record', steps: [rule.before], after: reset, before: null})
      exhaustive = false
    }
  } else {
    if (trigger === null) causes.push({cause: 'no-trigger', step: rule.before})
    else if (reset === null) fail('invalid report')
    else causes.push({cause: 'reset-after-trigger', trigger, reset})
    resolve.push({action: 'add-record', steps: [rule.before], after: reset, before: null})
  }

  return {
    kind: 'rule',
    rule: rule.id,
    trigger,
    reset,
    status,
    sentence: ruleSentence(rule.id, trigger, reset, status, causes),
    causes,
    resolve,
    exhaustive,
  }
}

function explainCaseReport(rawReport, compiled, ruleById, ctx) {
  if (!isRecord(rawReport)) fail('invalid report')
  const complete = own(rawReport, 'complete')
  const rawChecks = own(rawReport, 'checks')
  const rawUntriggered = own(rawReport, 'untriggered')
  const rawUndetermined = own(rawReport, 'undetermined')
  if (typeof complete !== 'boolean' || !Array.isArray(rawChecks)) fail('invalid report')
  const untriggered = readCodeArray(rawUntriggered, 'invalid report')
  const undetermined = rawUndetermined === undefined ? [] : readCodeArray(rawUndetermined, 'invalid report')
  const untriggeredSet = new Set(untriggered)
  const undeterminedSet = new Set(undetermined)
  for (const id of untriggeredSet) if (!ruleById.has(id)) fail('invalid report')
  for (const id of undeterminedSet) if (!ruleById.has(id) || untriggeredSet.has(id)) fail('invalid report')

  let missing = ctx.missing
  let hasMissing = ctx.hasMissing
  let compacted = ctx.compacted
  const rawCoverage = own(rawReport, 'coverage')
  if (rawCoverage !== undefined) {
    if (!isRecord(rawCoverage) || own(rawCoverage, 'missing') === undefined) fail('invalid report')
    const reportMissing = parseRanges(own(rawCoverage, 'missing'))
    if (!hasMissing) {
      missing = reportMissing
      hasMissing = true
    }
    const reportCompacted = readCompactedSummary(own(rawCoverage, 'compacted'))
    compacted = reportCompacted ?? ctx.compacted
  } else if (!hasMissing) {
    missing = []
    hasMissing = true
  }

  const effectiveCtx = {...ctx, missing, hasMissing, compacted}
  const summary = {observed: 0, gap: 0, unknown: 0, untriggered: 0, undetermined: 0}
  const checks = []
  for (let i = 0; i < rawChecks.length; i++) {
    const check = readCheck(own(rawChecks, i), ruleById)
    const item = buildCheckExplanation(check, ruleById.get(check.rule), complete, effectiveCtx)
    checks.push(item)
    summary[item.status]++
  }

  const rules = []
  for (let i = 0; i < compiled.rules.length; i++) {
    const rule = compiled.rules[i]
    const status = undeterminedSet.has(rule.id) ? 'undetermined' : untriggeredSet.has(rule.id) ? 'untriggered' : null
    if (status === null) continue
    const item = buildRuleExplanation(rule, status, effectiveCtx)
    rules.push(item)
    summary[status]++
  }

  return {
    summary,
    checks,
    rules,
    coverage: {
      complete,
      missing: missing.map(r => [r[0], r[1]]),
      compacted,
      sentence: coverageSentence(complete, missing, compacted),
    },
  }
}

function parseContext(context, compiled) {
  if (context === undefined) return {events: null, snap: null, missing: [], hasMissing: false, compacted: null}
  if (!isRecord(context) || !onlyKeys(context, CONTEXT_KEYS)) fail('invalid options')
  const rawEvents = own(context, 'events')
  const rawSnapshot = own(context, 'snapshot')
  const rawMissing = own(context, 'missing')
  if (rawEvents !== undefined && !isCode(compiled.scope)) fail('invalid stream')
  const events = rawEvents === undefined ? null : indexEvents(rawEvents, compiled.scope, false, false)
  const snap = rawSnapshot === undefined ? null : indexSnapshot(rawSnapshot, compiled)
  const hasMissing = rawMissing !== undefined
  const missing = hasMissing ? parseRanges(rawMissing) : []
  return {events, snap, missing, hasMissing, compacted: snap === null ? null : snap.compacted}
}

export function explainCheck(check, policy, context) {
  return guard(() => {
    const compiled = compilePolicy(policy)
    if (!isCode(compiled.scope)) fail('invalid stream')
    const ruleById = new Map(compiled.rules.map(r => [r.id, r]))
    const ctx = parseContext(context, compiled)
    const parsed = readCheck(check, ruleById)
    return deepFreeze(buildCheckExplanation(parsed, ruleById.get(parsed.rule), compiled.complete, ctx))
  })
}

export function explainReport(report, policy, context) {
  return guard(() => {
    const compiled = compilePolicy(policy)
    if (!isCode(compiled.scope)) fail('invalid stream')
    const ruleById = new Map(compiled.rules.map(r => [r.id, r]))
    const ctx = parseContext(context, compiled)
    return deepFreeze(explainCaseReport(report, compiled, ruleById, ctx))
  })
}

export function explainDiscover(result, options) {
  return guard(() => {
    if (!isRecord(options) || !onlyKeys(options, DISCOVER_OPTION_KEYS)) fail('invalid plan')
    const expected = codeList(own(options, 'expected'))
    if (!expected) fail('invalid plan')
    if (!isRecord(result)) fail('invalid report')
    const complete = own(result, 'complete')
    const rawPath = own(result, 'path')
    const rawFindings = own(result, 'findings')
    if (typeof complete !== 'boolean' || !Array.isArray(rawFindings)) fail('invalid report')
    const path = readCodeArray(rawPath, 'invalid report')
    const positions = new Map(expected.map((step, i) => [step, i]))
    const lastSeen = new Map()
    const findings = []
    let highest = -1
    let highestFirst = -1
    const push = (kind, step, index, related, sentence, resolve) =>
      findings.push({kind, step, index, related, sentence, resolve})

    for (let index = 0; index < path.length; index++) {
      const step = path[index]
      const rank = positions.get(step) ?? -1
      const label = formatToken(step)
      if (rank < 0)
        push('unexpected', step, index, null, `Unexpected step ${label} at index ${index}.`, [])
      if (lastSeen.has(step)) {
        const prev = lastSeen.get(step)
        push('repeat', step, index, prev, `Repeated step ${label} at index ${index} (previous at index ${prev}).`, [])
      }
      if (rank >= 0 && rank < highest)
        push('backtrack', step, index, highestFirst, `Backtracked to step ${label} at index ${index} after index ${highestFirst}.`, [])
      lastSeen.set(step, index)
      if (rank > highest) {
        highest = rank
        highestFirst = index
      }
    }
    for (let i = 0; i < expected.length; i++) {
      const step = expected[i]
      if (lastSeen.has(step)) continue
      const label = formatToken(step)
      const resolve = [{action: 'add-record', steps: [step], after: null, before: null}]
      if (complete) {
        push('unobserved', step, null, null, `Expected step ${label} was not observed.`, resolve)
      } else {
        resolve.push({action: 'attest-complete'})
        push('coverage_unknown', step, null, null, `Expected step ${label} was not observed; log completeness is unknown.`, resolve)
      }
    }

    if (rawFindings.length !== findings.length) fail('invalid report')
    for (let i = 0; i < rawFindings.length; i++) {
      const actual = own(rawFindings, i)
      if (!isRecord(actual) || own(actual, 'kind') !== findings[i].kind || own(actual, 'step') !== findings[i].step)
        fail('invalid report')
    }
    return deepFreeze({findings})
  })
}

export function explainLog(logReport, log, policy) {
  return guard(() => {
    const compiled = compileLogPolicy(policy)
    const ruleById = new Map(compiled.rules.map(r => [r.id, r]))
    if (!isRecord(log) || !exactKeys(log, LOG_KEYS)) fail('invalid stream')
    const format = own(log, 'format')
    const order = own(log, 'order')
    const rawLogCases = own(log, 'cases')
    const rawSkipped = own(log, 'skipped')
    if (!FORMATS.has(format) || !ORDERS.has(order) || !Array.isArray(rawLogCases) ||
        !isRecord(rawSkipped) || !exactKeys(rawSkipped, SKIPPED_KEYS) ||
        !isSeq(own(rawSkipped, 'replayed')) || !isSeq(own(rawSkipped, 'lifecycle')) || !isSeq(own(rawSkipped, 'unrelated')))
      fail('invalid stream')
    if (!isRecord(logReport)) fail('invalid report')
    const rawReportCases = own(logReport, 'cases')
    if (!Array.isArray(rawReportCases) || rawReportCases.length !== rawLogCases.length) fail('invalid report')

    const seenStreams = new Set()
    const cases = []
    for (let i = 0; i < rawLogCases.length; i++) {
      const logEntry = own(rawLogCases, i)
      const repEntry = own(rawReportCases, i)
      if (!isRecord(logEntry) || !exactKeys(logEntry, CASE_KEYS)) fail('invalid stream')
      if (!isRecord(repEntry)) fail('invalid report')
      const stream = own(logEntry, 'stream')
      const rawEvents = own(logEntry, 'events')
      if (!isCode(stream) || seenStreams.has(stream) || !Array.isArray(rawEvents)) fail('invalid stream')
      seenStreams.add(stream)
      if (own(repEntry, 'stream') !== stream) fail('invalid report')
      let prevSeq = -1
      for (let j = 0; j < rawEvents.length; j++) {
        const ev = own(rawEvents, j)
        if (!isRecord(ev) || !onlyKeys(ev, LOG_EVENT_KEYS)) fail('invalid stream')
        const seq = own(ev, 'seq')
        if (!isSeq(seq) || seq + 0 < prevSeq) fail('invalid stream')
        prevSeq = seq + 0
      }
      const events = indexEvents(rawEvents, stream, true, true)
      const ctx = {events, snap: null, missing: [], hasMissing: true, compacted: null}
      const explained = explainCaseReport(own(repEntry, 'report'), compiled, ruleById, ctx)
      cases.push({stream, ...explained})
    }
    return deepFreeze({cases})
  })
}
