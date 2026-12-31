// Additive human- and machine-readable explanations for checks, reports, discover results and logs.
// Every output is deeply frozen and never mutates or echoes raw caller metadata.
import {fingerprint, requireHistory} from './history.js'
import {fail, guard} from './errors.js'
import {codeList, compilePolicy, deepFreeze, isCode, isKey, isRecord, isSeq, onlyKeys, own} from './input.js'
import {parseRanges} from './ranges.js'
import {compileLogPolicy, validateLog, runInspectLog, referenceBudget} from './log.js'
import {checkPositions} from './engine.js'
import {warningSentence} from './warnings.js'

const CONTEXT_KEYS = new Set(['events', 'snapshot', 'missing'])
const DISCOVER_OPTION_KEYS = new Set(['expected'])
const STATUSES = new Set(['observed', 'gap', 'unknown'])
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

function readCheck(raw, ruleById, reserve) {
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
      const ids = own(t, 'ids')
      const peers = own(t, 'with')
      if (!Array.isArray(ids) || !Array.isArray(peers)) fail('invalid report')
      reserve(ids.length + peers.length)
      tied.push({
        role,
        step,
        ids: readKeyArray(ids, 'invalid report'),
        conflict,
        with: readKeyArray(peers, 'invalid report'),
      })
    }
    order = {reason: 'ambiguous-order', tied}
  }
  return {
    positions: checkPositions.get(raw),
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
    const previous = byId.get(ref.id)
    if (previous && (previous.seq !== ref.seq || previous.step !== ref.step))
      fail('history mismatch; make a new report')
    byId.set(ref.id, {step: ref.step, id: ref.id, seq: ref.seq})
    if (ref.verified !== undefined) verifiedById.set(ref.id, ref.verified)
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
    record({step, id: normId, seq: seq + 0})
  }
  const rawCoverage = own(snapshot, 'coverage')
  if (!isRecord(rawCoverage)) fail('invalid snapshot')
  const missing = parseRanges(own(rawCoverage, 'missing'))
  let compacted = null
  if (version === 2) {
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
      record({step, id: normId, seq: seq + 0})
    }
  }
  // Only a complete retained event set can be compared with a report.
  const history = version === 2 && snapshot.identity.forgotten === null
    ? fingerprint([...byId.values()].sort((a, b) => a.seq - b.seq)) : null
  return {byId, verifiedById, byRule, missing, compacted, history}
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

function priorIndex(list, cutoff) {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (list[mid].seq < cutoff) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

// Find the latest event(s) of `step` with seq < cutoff.
// In untied histories returns at most one ref; in tied logs returns every event of the step in its
// latest group strictly below cutoff, preserving file order.
function findStaleForStep(events, step, cutoff, reserve) {
  const list = events.byStep.get(step)
  if (list === undefined) return []
  const idx = priorIndex(list, cutoff)
  if (idx < 0) return []
  if (!events.allowTies) {
    const r = list[idx]
    return [makeRef(r.step, r.id, r.seq, r.line)]
  }
  const targetSeq = list[idx].seq
  let start = idx
  while (start > 0 && list[start - 1].seq === targetSeq) start--
  reserve(idx - start + 1)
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

// `doubts` (logs only): the events that a reader left out and the warnings of the whole log.
function coverageSentence(complete, missing, compacted, doubts = {left: 0, warnings: 0}) {
  const {left, warnings} = complete ? doubts : {left: 0, warnings: 0}
  if (complete && !missing.length && compacted === null && !left && !warnings) return 'Coverage is complete with no missing ranges.'
  const parts = [complete ? 'Coverage is marked complete' : 'Coverage completeness is unknown']
  parts.push(missing.length ? `${missing.length} missing ${missing.length === 1 ? 'range' : 'ranges'}` : 'no missing ranges')
  if (compacted !== null) parts.push('older missing ranges are compacted')
  if (left) parts.push(`${left} ${left === 1 ? 'event' : 'events'} left out (see skipped)`)
  if (warnings) parts.push(`${warnings} ${warnings === 1 ? 'warning' : 'warnings'} (see warnings)`)
  return `${parts.join('; ')}.`
}

function lookupRef(id, fallbackStep, {events, snap, legacy}) {
  const event = events?.byId.get(id)
  const held = snap?.byId.get(id)
  if (!legacy && events && !event) fail('invalid report')
  if (!legacy && event && held && (event.step !== held.step || event.seq !== held.seq)) fail('invalid report')
  const rec = event ?? held
  if (rec) {
    if (!legacy && fallbackStep !== null && rec.step !== fallbackStep) fail('invalid report')
    return makeRef(rec.step, rec.id, rec.seq, rec.line)
  }
  return makeRef(fallbackStep, id, null, undefined)
}

function validateWitnesses(check, rule, trigger, reset, evidence, ctx) {
  const {events} = ctx
  if (events && check.identity) {
    for (const ref of check.identity.unverified) lookupRef(ref.id, ref.step, ctx)
  }
  const pos = check.positions
  if (pos && ((trigger.seq !== null && trigger.seq !== pos.trigger) ||
      (reset?.seq != null && (reset.seq !== pos.reset || reset.step !== pos.resetStep)) ||
      evidence.some((ref, i) => ref.seq !== null && ref.seq !== pos.evidence[i])))
    fail('history mismatch; make a new report')
  if (events && check.order && !events.allowTies) fail('invalid report')
  if (reset && reset.step !== null && !rule.resets.includes(reset.step)) fail('invalid report')
  const reversed = (a, b) => a?.seq != null && b?.seq != null && a.seq >= b.seq
  if (reversed(reset, trigger) || evidence.some(e => reversed(e, trigger) || reversed(reset, e)))
    fail('invalid report')
  if (events && trigger.seq !== null && !check.order) {
    const prior = step => {
      const list = events.byStep.get(step)
      return list?.[priorIndex(list, trigger.seq)]
    }
    for (const step of rule.resets) {
      const seen = prior(step)
      if (seen && (!reset || (reset.seq !== null && seen.seq > reset.seq))) fail('invalid report')
    }
    for (const ref of evidence) {
      if (ref.seq !== null && prior(ref.step)?.seq > ref.seq) fail('invalid report')
    }
    for (const step of check.missing) {
      const seen = prior(step)
      if (seen && (!reset || (reset.seq !== null && seen.seq > reset.seq))) fail('invalid report')
    }
  }
}

function buildCheckExplanation(check, rule, complete, ctx) {
  const {events, snap, missing, hasMissing, compacted} = ctx
  const trigger = lookupRef(check.trigger, rule.before, ctx)
  let reset = null
  if (check.reset !== null) {
    let fallbackStep = rule.resets.length === 1 ? rule.resets[0] : null
    if (fallbackStep === null && check.identity !== null) {
      const hit = check.identity.unverified.find(u => u.role === 'reset' && u.id === check.reset)
      if (hit !== undefined) fallbackStep = hit.step
    }
    reset = lookupRef(check.reset, fallbackStep, ctx)
  }
  const evidence = check.evidence.map(ev => lookupRef(ev.id, ev.step, ctx))
  if (!ctx.legacy) validateWitnesses(check, rule, trigger, reset, evidence, ctx)
  const causes = []
  const resolve = []
  let exhaustive = !snap?.missing.length && !snap?.compacted

  if (check.missing.length > 0) {
    let stale
    if (check.reset === null && check.order === null) {
      stale = []
    } else if (events !== null && (reset !== null ? reset.seq !== null : trigger.seq !== null)) {
      const cutoff = reset !== null ? reset.seq : trigger.seq
      stale = []
      for (let i = 0; i < check.missing.length; i++)
        for (const ref of findStaleForStep(events, check.missing[i], cutoff, ctx.reserve)) stale.push(ref)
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
    const tied = check.order.tied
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
      const tied = []
      for (let i = 0; i < rule.resets.length; i++) {
        const rStep = rule.resets[i]
        const list = resetsByStep.get(rStep)
        if (list !== undefined) {
          ctx.reserve(list.length + trigGroup.length)
          tied.push({role: 'reset', step: rStep, ids: list.map(e => e.id), conflict: 'trigger', with: trigGroup.map(e => e.id)})
        }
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
    const ref = group => group.length === 1
      ? makeRef(group[0].step, group[0].id, group[0].seq, group[0].line) : null
    let resetCount = 0
    for (const list of resetsByStep.values()) resetCount += list.length
    ctx.reserve((resetCount > 1 ? resetCount : 0) + (trigGroup.length > 1 ? trigGroup.length : 0))
    const resetGroup = [...resetsByStep.values()].flat()
    const trigger = ref(trigGroup)
    const reset = ref(resetGroup)
    if (trigGroup.length > 1 || resetGroup.length > 1) {
      // A peer group has no last row. Keep every candidate without constructing
      // pairwise lists or assigning a trigger the role of evidence.
      const tied = []
      if (resetGroup.length > 1) for (const [step, list] of resetsByStep)
        tied.push({role: 'reset', step, ids: list.map(e => e.id), conflict: 'peer', with: []})
      const triggers = trigGroup.length > 1 ? trigGroup.map(e => e.id) : []
      causes.push({cause: 'ambiguous-order', tied, ...(triggers.length ? {triggers} : {})})
      resolve.push({action: 'add-order', ids: [...triggers, ...collectOrderIds(tied)]})
      const after = reset ? formatRef(reset) : resetGroup.map(e => formatToken(e.id)).join(', ')
      const earlier = trigger ? [trigger.id] : triggers
      const detail = earlier.length ? ' following ' + earlier.map(formatToken).join(', ') : ''
      const sentence = `${formatToken(rule.id)} is pending because no ${formatToken(rule.before)} is recorded after ${after}${detail} (ambiguous order).`
      return {kind: 'rule', rule: rule.id, trigger, reset, status, sentence, causes, resolve, exhaustive: false}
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
  let exhaustive = !snap?.missing.length && !snap?.compacted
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
  const history = ctx.events?.allowTies ? ctx.history : own(rawReport, 'historyFingerprint')
  if (!ctx.events?.allowTies) {
    if (history && ctx.events) requireHistory(history, fingerprint(ctx.events.sorted))
    if (history && ctx.snap?.history) requireHistory(history, ctx.snap.history)
  }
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
    missing = parseRanges(own(rawCoverage, 'missing'))
    hasMissing = true
    const reportCompacted = readCompactedSummary(own(rawCoverage, 'compacted'))
    compacted = reportCompacted
  } else if (!hasMissing) {
    missing = []
    hasMissing = true
  }

  const verified = history && (!ctx.snap || ctx.snap.history)
  if (verified && ctx.snap && (JSON.stringify(missing) !== JSON.stringify(ctx.snap.missing) ||
      JSON.stringify(compacted) !== JSON.stringify(ctx.snap.compacted))) fail('history mismatch; make a new report')
  if (!verified && ctx.snap && (ctx.snap.missing.length || ctx.snap.compacted)) {
    missing = ctx.snap.missing
    compacted = ctx.snap.compacted
  }
  const effectiveCtx = {...ctx, missing, hasMissing, compacted, legacy: !history || (!ctx.events && !verified)}
  const summary = {observed: 0, gap: 0, unknown: 0, untriggered: 0, undetermined: 0}
  const checks = []
  for (let i = 0; i < rawChecks.length; i++) {
    // A log replay already validated and charged these frozen tie arrays.
    const raw = own(rawChecks, i)
    const check = ctx.events?.allowTies
      ? {...raw, identity: null, order: own(raw, 'order') ?? null}
      : readCheck(raw, ruleById, ctx.reserve)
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
      sentence: coverageSentence(complete, missing, compacted, ctx.doubts),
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
    const ctx = {...parseContext(context, compiled), reserve: referenceBudget()}
    const parsed = readCheck(check, ruleById, ctx.reserve)
    return deepFreeze(buildCheckExplanation(parsed, ruleById.get(parsed.rule), compiled.complete, ctx))
  })
}

export function explainReport(report, policy, context) {
  return guard(() => {
    const compiled = compilePolicy(policy)
    if (!isCode(compiled.scope)) fail('invalid stream')
    const ruleById = new Map(compiled.rules.map(r => [r.id, r]))
    const ctx = {...parseContext(context, compiled), reserve: referenceBudget()}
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

// Compare against the bounded replay, independent of JSON object key order.
function matchesReport(actual, expected) {
  if (actual === expected) return true
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((value, i) => matchesReport(own(actual, i), value))
  if (!isRecord(expected) || !isRecord(actual)) return false
  const keys = Object.keys(expected)
  return keys.length === Object.keys(actual).length && keys.every(key => matchesReport(own(actual, key), expected[key]))
}

export function explainLog(logReport, log, policy) {
  return guard(() => {
    const compiled = compileLogPolicy(policy)
    const ruleById = new Map(compiled.rules.map(r => [r.id, r]))
    const validated = validateLog(log)
    if (!isRecord(logReport)) fail('invalid report')
    const reports = own(logReport, 'cases')
    if (!Array.isArray(reports) || reports.length !== validated.cases.length) fail('invalid report')

    const reserve = referenceBudget()
    const replay = runInspectLog(validated, compiled, undefined, reserve)
    const {warnings, skipped} = replay
    const doubts = {left: skipped.lifecycle + skipped.unrelated, warnings: warnings?.length ?? 0}
    const cases = []
    for (let i = 0; i < validated.cases.length; i++) {
      const {stream, events: rows} = validated.cases[i]
      const entry = own(reports, i)
      if (!isRecord(entry) || own(entry, 'stream') !== stream) fail('invalid report')
      const report = own(entry, 'report')
      const expected = replay.cases[i].report
      const history = isRecord(report) && own(report, 'historyFingerprint')
      const {historyFingerprint, ...legacy} = expected
      if (history) requireHistory(history, historyFingerprint)
      if (!matchesReport(report, history ? expected : legacy)) fail('invalid report')
      const events = indexEvents(rows, stream, true, true)
      const ctx = {reserve, events, history, snap: null, missing: [], hasMissing: true, compacted: null, doubts}
      cases.push({stream, ...explainCaseReport(expected, compiled, ruleById, ctx)})
    }
    if (!warnings) return deepFreeze({cases})
    return deepFreeze({cases, warnings: warnings.map(entry =>
      ({code: entry.code, count: entry.count, sentence: warningSentence(entry, formatToken)}))})
  })
}
