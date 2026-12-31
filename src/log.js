// High-level event-log inspection with sound tied-timestamp semantics.
// Events sharing a seq belong to one overlapping time group: no check depending on an unknown
// within-group order ever becomes observed or a false gap. Without ties, each case report is
// identical to inspectWindow on those events.
import {fingerprint, withHistory} from './history.js'
import {fail, guard} from './errors.js'
import {compilePolicy, deepFreeze, exactKeys, isCode, isKey, isRecord, isSeq, onlyKeys, own} from './input.js'
import {LIMITS} from './limits.js'
import {parseCsvInternal, parseCsvOptions} from './csv.js'
import {parseXesInternal, parseXesOptions} from './xes.js'
import {parseOcelInternal, parseOcelOptions} from './ocel.js'
import {findWarnings, readNotes} from './warnings.js'

const LOG_POLICY_KEYS = new Set(['rules', 'complete', 'version'])
const LOG_OPTION_KEYS = new Set(['maxChecks'])
const LOG_KEYS = new Set(['format', 'order', 'cases', 'skipped'])
const NOTED_LOG_KEYS = new Set([...LOG_KEYS, 'notes'])
const CASE_KEYS = new Set(['stream', 'events'])
const EVENT_KEYS = new Set(['id', 'stream', 'step', 'seq', 'line'])
const SKIPPED_KEYS = new Set(['replayed', 'lifecycle', 'unrelated'])
const FORMATS = new Set(['csv', 'xes', 'ocel'])
const ORDERS = new Set(['time', 'document'])

export function compileLogPolicy(policy) {
  if (!isRecord(policy) || !onlyKeys(policy, LOG_POLICY_KEYS)) fail('invalid policy')
  const rawComplete = own(policy, 'complete')
  const complete = rawComplete === undefined ? false : rawComplete
  if (typeof complete !== 'boolean') fail('invalid policy')
  const rawVersion = own(policy, 'version')
  const synthetic = rawVersion === undefined
    ? {scope: 'log', complete, rules: own(policy, 'rules')}
    : {scope: 'log', complete, version: rawVersion, rules: own(policy, 'rules')}
  return compilePolicy(synthetic, true)
}

function parseMaxChecks(options) {
  if (options === undefined) return LIMITS.maxChecks
  if (!isRecord(options) || !onlyKeys(options, LOG_OPTION_KEYS)) fail('invalid options')
  const maxChecks = own(options, 'maxChecks')
  if (maxChecks === undefined) return LIMITS.maxChecks
  if (!Number.isSafeInteger(maxChecks) || maxChecks <= 0 || maxChecks > LIMITS.maxChecks) fail('invalid options')
  return maxChecks + 0
}

function splitInspectOptions(options, allowedParserKeys) {
  if (options === undefined) return {parserOptions: undefined, maxChecks: LIMITS.maxChecks}
  if (!isRecord(options)) fail('invalid options')
  const allowed = new Set([...allowedParserKeys, 'maxChecks'])
  if (!onlyKeys(options, allowed)) fail('invalid options')
  const maxChecks = parseMaxChecks(
    Object.hasOwn(options, 'maxChecks') ? {maxChecks: own(options, 'maxChecks')} : undefined,
  )
  const parserOptions = Object.create(null)
  let hasParserOption = false
  for (const key of allowedParserKeys) {
    if (Object.hasOwn(options, key)) {
      parserOptions[key] = own(options, key)
      hasParserOption = true
    }
  }
  return {parserOptions: hasParserOption ? parserOptions : undefined, maxChecks}
}

export function validateLog(log) {
  if (!isRecord(log) || !exactKeys(log, Object.hasOwn(log, 'notes') ? NOTED_LOG_KEYS : LOG_KEYS)) fail('invalid stream')
  const format = own(log, 'format')
  const order = own(log, 'order')
  const rawCases = own(log, 'cases')
  const rawSkipped = own(log, 'skipped')
  if (!FORMATS.has(format) || !ORDERS.has(order) || !Array.isArray(rawCases)) fail('invalid stream')
  if (!isRecord(rawSkipped) || !exactKeys(rawSkipped, SKIPPED_KEYS)) fail('invalid stream')
  const replayed = own(rawSkipped, 'replayed')
  const lifecycle = own(rawSkipped, 'lifecycle')
  const unrelated = own(rawSkipped, 'unrelated')
  if (!isSeq(replayed) || !isSeq(lifecycle) || !isSeq(unrelated)) fail('invalid stream')

  const seenStreams = new Set()
  const cases = []
  let totalEvents = 0
  for (let i = 0; i < rawCases.length; i++) {
    const entry = own(rawCases, i)
    if (!isRecord(entry) || !exactKeys(entry, CASE_KEYS)) fail('invalid stream')
    const stream = own(entry, 'stream')
    const rawEvents = own(entry, 'events')
    if (!isCode(stream) || seenStreams.has(stream) || !Array.isArray(rawEvents)) fail('invalid stream')
    seenStreams.add(stream)

    let prevSeq = -1
    const seenIds = new Set()
    const events = []
    for (let j = 0; j < rawEvents.length; j++) {
      const ev = own(rawEvents, j)
      if (!isRecord(ev) || !onlyKeys(ev, EVENT_KEYS)) fail('invalid stream')
      const id = own(ev, 'id')
      const evStream = own(ev, 'stream')
      const step = own(ev, 'step')
      const seq = own(ev, 'seq')
      const line = own(ev, 'line')
      if (evStream !== stream || !isKey(id) || !isCode(step) || !isSeq(seq)) fail('invalid stream')
      if (line !== undefined && !(Number.isSafeInteger(line) && line >= 1)) fail('invalid stream')
      const normSeq = seq + 0
      if (normSeq < prevSeq) fail('invalid stream')
      if (seenIds.has(id)) fail('conflicting replay')
      seenIds.add(id)
      prevSeq = normSeq
      totalEvents++
      if (totalEvents > LIMITS.maxLogEvents) fail('log limit')
      events.push({id: typeof id === 'number' ? id + 0 : id, stream, step, seq: normSeq, line})
    }
    cases.push({stream, events})
  }
  const notes = Object.hasOwn(log, 'notes') ? readNotes(own(log, 'notes'), seenStreams) : undefined
  return {
    format,
    order,
    cases,
    skipped: {replayed: replayed + 0, lifecycle: lifecycle + 0, unrelated: unrelated + 0},
    ...(notes && {notes}),
  }
}

// Evaluate one case's events grouped by seq (preserving within-group file order).
function evaluateCase(compiled, events, seenSteps, counters, maxChecks) {
  // Partition contiguous events with equal seq into groups.
  const groups = []
  const positions = new Map()
  for (const event of events) {
    positions.set(event, positions.size)
    seenSteps.add(event.step)
    const last = groups[groups.length - 1]
    if (last !== undefined && last[0].seq === event.seq) last.push(event)
    else groups.push([event])
  }

  // prevGroup maps policy step -> {groupIndex, events: Event[] in file order}.
  const prevGroup = new Map()
  const checks = []
  const chargeTies = counters.reserve

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]
    if (group.length > 1) counters.tied += group.length

    // Index events in current group K by step (preserving file order).
    const inK = new Map()
    for (const ev of group) {
      if (!compiled.steps.has(ev.step)) continue
      let list = inK.get(ev.step)
      if (list === undefined) {
        list = []
        inK.set(ev.step, list)
      }
      list.push(ev)
    }

    for (const ev of group) {
      const triggeredRules = compiled.triggers.get(ev.step)
      if (triggeredRules === undefined) continue
      for (const rule of triggeredRules) {
        counters.budget -= rule.require.length + Math.max(0, rule.resets.length - 1)
        if (counters.budget < 0) fail('evaluation limit')
        if (counters.totalChecks >= maxChecks) fail('check limit')

        const tied = []
        // Read only indexed reset steps. Merge different reset lists in file order.
        const resetsIn = get => {
          const lists = rule.resets.map(get).filter(Boolean)
          const size = lists.reduce((n, list) => n + list.length, 0)
          // Materialize only after the caller has reserved the output references.
          let merged
          const events = () => merged ??= lists.length === 1 ? lists[0]
            : lists.flat().sort((a, b) => positions.get(a) - positions.get(b))
          return {size, events}
        }
        const current = resetsIn(step => inK.get(step))
        let kr = -1
        for (const rStep of rule.resets) {
          const rec = prevGroup.get(rStep)
          if (rec !== undefined && rec.groupIndex > kr) kr = rec.groupIndex
        }
        const previous = kr < 0 ? {size: 0} : resetsIn(step => {
          const rec = prevGroup.get(step)
          return rec?.groupIndex === kr ? rec.events : undefined
        })
        let krResetIds, kResetIds

        // Reset resolution: ambiguous if K has a reset or Kr has two or more.
        let resetId = null
        if (current.size > 0) {
          for (const rStep of rule.resets) {
            const list = inK.get(rStep)
            if (list !== undefined) {
              chargeTies(list.length + 1)
              tied.push({role: 'reset', step: rStep, ids: list.map(e => e.id), conflict: 'trigger', with: [ev.id]})
            }
          }
        } else if (previous.size >= 2) {
          for (const rStep of rule.resets) {
            const rec = prevGroup.get(rStep)
            if (rec !== undefined && rec.groupIndex === kr) {
              chargeTies(previous.size)
              const otherIds = previous.events().filter(e => e.step !== rStep).map(e => e.id)
              tied.push({role: 'reset', step: rStep, ids: rec.events.map(e => e.id), conflict: 'peer', with: otherIds})
            }
          }
        } else if (previous.size === 1) {
          resetId = previous.events()[0].id
        }

        // Required steps resolution (in rule order).
        const evidence = []
        const missing = []
        for (const step of rule.require) {
          const kStep = inK.get(step)
          if (kStep !== undefined) {
            chargeTies(kStep.length + 1)
            tied.push({role: 'evidence', step, ids: kStep.map(e => e.id), conflict: 'trigger', with: [ev.id]})
            continue
          }

          // State before K.
          const prev = prevGroup.get(step)
          const ks = prev !== undefined ? prev.groupIndex : -1
          let earlierKind
          let earlierEvent = null
          let earlierEntry = null
          if (ks === -1 || ks < kr) {
            earlierKind = 'missing'
          } else if (ks === kr) {
            chargeTies(prev.events.length + previous.size)
            krResetIds ??= previous.events().map(e => e.id)
            earlierKind = 'ambiguous'
            earlierEntry = {role: 'evidence', step, ids: prev.events.map(e => e.id), conflict: 'reset', with: krResetIds}
          } else if (prev.events.length >= 2) {
            chargeTies(prev.events.length)
            earlierKind = 'ambiguous'
            earlierEntry = {role: 'evidence', step, ids: prev.events.map(e => e.id), conflict: 'peer', with: []}
          } else {
            earlierKind = 'evidence'
            earlierEvent = prev.events[0]
          }

          if (current.size > 0) {
            if (earlierKind === 'missing') {
              missing.push(step)
            } else if (earlierKind === 'evidence') {
              chargeTies(1 + current.size)
              kResetIds ??= current.events().map(e => e.id)
              tied.push({role: 'evidence', step, ids: [earlierEvent.id], conflict: 'reset-trigger', with: kResetIds})
            } else {
              tied.push(earlierEntry)
            }
          } else if (earlierKind === 'missing') {
            missing.push(step)
          } else if (earlierKind === 'evidence') {
            evidence.push({step, id: earlierEvent.id})
          } else {
            tied.push(earlierEntry)
          }
        }

        const ambiguous = tied.length > 0
        const status = !compiled.complete || ambiguous ? 'unknown' : missing.length > 0 ? 'gap' : 'observed'
        const check = {rule: rule.id, trigger: ev.id, reset: resetId, evidence, missing, status, hidden: null}
        if (ambiguous) check.order = {reason: 'ambiguous-order', tied}
        checks.push(check)
        counters.totalChecks++
        if (status === 'observed') counters.observed++
        else if (status === 'gap') counters.gap++
        else counters.unknown++
      }
    }

    // Commit group K into prevGroup only after every trigger in K has been evaluated.
    for (const [step, list] of inK) prevGroup.set(step, {groupIndex: g, events: list})
  }

  const untriggered = []
  const undetermined = []
  for (const rule of compiled.rules) {
    const trigRec = prevGroup.get(rule.before)
    const kt = trigRec !== undefined ? trigRec.groupIndex : -1
    let kr = -1
    for (const rStep of rule.resets) {
      const rec = prevGroup.get(rStep)
      if (rec !== undefined && rec.groupIndex > kr) kr = rec.groupIndex
    }
    if (kt === -1 || kr > kt) untriggered.push(rule.id)
    else if (kr === kt) undetermined.push(rule.id)
  }

  return {
    complete: compiled.complete,
    checks,
    untriggered,
    undetermined,
    coverage: {missing: []},
  }
}

export function referenceBudget() {
  let remaining = LIMITS.maxEvaluations
  return count => {
    remaining -= count
    if (remaining < 0) fail('evaluation limit')
  }
}

export function runInspectLog(validatedLog, compiled, maxChecks = LIMITS.maxChecks, reserve = referenceBudget()) {
  const seenSteps = new Set()
  const counters = {budget: LIMITS.maxEvaluations, reserve, totalChecks: 0, tied: 0, observed: 0, gap: 0, unknown: 0}
  let totalEvents = 0
  const cases = []
  for (const entry of validatedLog.cases) {
    totalEvents += entry.events.length
    const report = evaluateCase(compiled, entry.events, seenSteps, counters, maxChecks)
    withHistory(report, fingerprint(entry.events))
    cases.push({stream: entry.stream, report})
  }

  const unseenSteps = []
  const addedUnseen = new Set()
  const recordIfUnseen = step => {
    if (!seenSteps.has(step) && !addedUnseen.has(step)) {
      addedUnseen.add(step)
      unseenSteps.push(step)
    }
  }
  for (const rule of compiled.rules) {
    recordIfUnseen(rule.before)
    for (const step of rule.require) recordIfUnseen(step)
    for (const step of rule.resets) recordIfUnseen(step)
  }

  const warnings = findWarnings(validatedLog, compiled, cases)
  return deepFreeze({
    format: validatedLog.format,
    order: validatedLog.order,
    complete: compiled.complete,
    completeness: compiled.complete ? 'attested' : 'unknown',
    cases,
    totals: {
      cases: cases.length,
      events: totalEvents,
      tied: counters.tied,
      observed: counters.observed,
      gap: counters.gap,
      unknown: counters.unknown,
    },
    skipped: validatedLog.skipped,
    unseenSteps,
    ...(warnings && {warnings}),
  })
}

export function inspectLog(log, policy, options) {
  return guard(() => {
    const compiled = compileLogPolicy(policy)
    const maxChecks = parseMaxChecks(options)
    const validated = validateLog(log)
    return runInspectLog(validated, compiled, maxChecks)
  })
}

const CSV_PARSER_KEYS = ['order', 'delimiter', 'columns']
const XES_PARSER_KEYS = ['order', 'lifecycle']
const OCEL_PARSER_KEYS = ['objectType']

export function inspectCsv(text, policy, options) {
  return guard(() => {
    const compiled = compileLogPolicy(policy)
    const {parserOptions, maxChecks} = splitInspectOptions(options, CSV_PARSER_KEYS)
    const log = parseCsvInternal(text, parseCsvOptions(parserOptions))
    return runInspectLog(log, compiled, maxChecks)
  })
}

export function inspectXes(text, policy, options) {
  return guard(() => {
    const compiled = compileLogPolicy(policy)
    const {parserOptions, maxChecks} = splitInspectOptions(options, XES_PARSER_KEYS)
    const log = parseXesInternal(text, parseXesOptions(parserOptions))
    return runInspectLog(log, compiled, maxChecks)
  })
}

export function inspectOcel(text, policy, options) {
  return guard(() => {
    const compiled = compileLogPolicy(policy)
    const {parserOptions, maxChecks} = splitInspectOptions(options, OCEL_PARSER_KEYS)
    const log = parseOcelInternal(text, parseOcelOptions(parserOptions))
    return runInspectLog(log, compiled, maxChecks)
  })
}
