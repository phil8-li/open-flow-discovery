// FL-10: process diagnostics for one stream: handoffs, skipped steps, rework, and waiting against
// active time. It reports what the events show, with the number of cases looked at, and says what it
// cannot know. It never fills a hole: a figure that the events do not support is null, with a reason.
//
// Optional event fields. `actor`: who did the step, a non-blank string. Timing, in integer
// milliseconds of one clock, in exactly one of three forms:
//   {startedAt, endedAt}                     the work took this interval
//   {phase: 'start' | 'end', at, work}       two events with the same step and work are one interval
//   {at}                                     a point in time: it shows neither work nor waiting
import {fail, guard} from './errors.js'
import {codeList, deepFreeze, isCode, isKey, isObject, isSeq, normalize, onlyKeys, own} from './input.js'
import {latestWithin, parseRanges} from './ranges.js'

const OPTION_KEYS = new Set(['scope', 'complete', 'expected', 'missing', 'maxWitnesses'])
const TIMING = ['startedAt', 'endedAt', 'phase', 'at', 'work']
const MAX_WITNESSES = 100
const MIN_SAMPLE = 3 // transitions on each side before a correlation is worth stating

export const REASONS = Object.freeze({
  noActors: 'No two consecutive events both name an actor.',
  noExpected: 'No expected path was given.',
  noTiming: 'No event has timing.',
  pointsOnly: 'Single timestamps cannot tell waiting from active work. Record when work started and ended.',
  incomplete: 'The window is incomplete: unseen work could fill any idle time.',
  missing: 'Events are missing: unseen work could fill any idle time.',
  untimed: 'Some events have no start and end: their work could fill any idle time.',
  smallSample: 'Fewer than three cases on one side.',
  missingRework: 'The rework comparison depends on missing events.',
})

function annotations(event) {
  const actor = own(event, 'actor')
  if (actor !== undefined && !isCode(actor)) fail('invalid timing')
  const [startedAt, endedAt, phase, at, work] = TIMING.map(key => own(event, key))
  for (const time of [startedAt, endedAt, at]) if (time !== undefined && !isSeq(time)) fail('invalid timing')
  const interval = startedAt !== undefined || endedAt !== undefined
  if (interval && (phase !== undefined || at !== undefined || work !== undefined)) fail('invalid timing')
  if (phase !== undefined ? !['start', 'end'].includes(phase) || at === undefined || !isKey(work) : work !== undefined)
    fail('invalid timing')
  if (startedAt !== undefined && endedAt !== undefined && startedAt > endedAt) fail('invalid timing')
  return {actor, startedAt, endedAt, phase, at, work}
}

// Join start and end events of one piece of work into one unit at the position of the start.
function unitsOf(trace, notes) {
  const units = []
  const open = new Map()
  const tally = {timed: 0, pointOnly: 0, unpaired: 0, untimed: 0}
  for (const event of trace) {
    const note = notes.get(event.id)
    const unit = {ref: {id: event.id, seq: event.seq}, step: event.step, seq: event.seq, last: event.seq,
      actor: note.actor, start: note.startedAt, end: note.endedAt, point: note.phase === undefined && note.at !== undefined,
      pointAt: note.phase === undefined ? note.at : undefined, unpairedEnd: false}
    if (note.phase !== undefined) {
      const key = JSON.stringify([event.step, note.work])
      if (note.phase === 'end') {
        const started = open.get(key)
        if (started !== undefined) {
          if (note.at < started.start) fail('invalid timing')
          open.delete(key)
          started.end = note.at
          started.last = event.seq
          started.endRef = unit.ref
          // One piece of work has one actor. Work that changes hands is two pieces.
          if (unit.actor !== undefined && started.actor !== undefined && unit.actor !== started.actor) fail('invalid timing')
          started.actor ??= unit.actor
          continue
        }
        unit.end = note.at
        unit.unpairedEnd = true
      } else {
        if (open.has(key)) fail('invalid timing') // the same work started twice
        unit.start = note.at
        open.set(key, unit)
      }
    }
    units.push(unit)
  }
  for (const unit of units) {
    unit.timed = unit.start !== undefined && unit.end !== undefined
    unit.open = unit.start !== undefined && unit.end === undefined
    tally[unit.timed ? 'timed' : unit.point ? 'pointOnly' : unit.start !== undefined || unit.end !== undefined ? 'unpaired' : 'untimed']++
  }
  return {units, tally}
}

export function analyzeFlow(events, options) {
  return guard(() => {
    if (!isObject(options) || !onlyKeys(options, OPTION_KEYS)) fail('invalid options')
    const scope = own(options, 'scope')
    const complete = own(options, 'complete')
    const maxWitnesses = own(options, 'maxWitnesses') ?? 5
    if (typeof complete !== 'boolean' || !isSeq(maxWitnesses) || maxWitnesses < 1 || maxWitnesses > MAX_WITNESSES) fail('invalid options')
    const declaredPath = own(options, 'expected')
    const expected = declaredPath === undefined ? null : codeList(declaredPath)
    if (declaredPath !== undefined && expected === null) fail('invalid plan')
    const ranges = parseRanges(own(options, 'missing'))
    const trace = normalize(events, scope)
    const notes = new Map()
    for (let i = 0; i < events.length; i++) {
      const id = own(own(events, i), 'id')
      const note = annotations(own(events, i))
      const known = notes.get(id)
      // An exact replay may differ in unrelated fields, but not in what is measured here.
      if (known !== undefined && Object.keys(note).some(key => note[key] !== known[key])) fail('invalid timing')
      notes.set(id, note)
    }
    for (const event of trace) if (latestWithin(ranges, event.seq, event.seq)) fail('event inside missing range')
    const {units, tally} = unitsOf(trace, notes)
    const hides = (low, high) => !complete || latestWithin(ranges, low + 1, high - 1) !== null
    for (const unit of units) unit.uncertainStart = unit.unpairedEnd && hides(-1, unit.seq)
    const moves = units.slice(1).map((to, i) => ({
      from: units[i],
      to,
      uncertain: hides(units[i].seq, to.seq) || units[i].uncertainStart || to.uncertainStart,
    }))
    const some = list => list.slice(0, maxWitnesses)
    const pair = ({from, to}) => ({from: from.ref, to: to.ref})

    const handoffs = measureHandoffs(moves, some, pair)
    const rework = measureRework(units, moves, hides, some)
    const time = measureTime(units, tally, complete, ranges, some)
    const {hypotheses, abstained} = correlate(moves, rework, time.waits, some, pair, ranges)
    return deepFreeze({
      scope, complete,
      coverage: {missing: ranges},
      events: trace.length,
      activities: units.length,
      transitions: {total: moves.length, uncertain: moves.filter(move => move.uncertain).length},
      handoffs,
      skipped: measureSkipped(units, expected, hides, maxWitnesses),
      rework: rework.result,
      time: time.result,
      hypotheses,
      abstained,
    })
  })
}

function measureHandoffs(moves, some, pair) {
  const known = moves.filter(({from, to}) => from.actor !== undefined && to.actor !== undefined)
  const unknownActor = moves.length - known.length
  if (!known.length) return {status: 'abstained', reason: REASONS.noActors, total: null, uncertain: 0, of: 0, unknownActor, repeated: []}
  const pairs = new Map()
  let total = 0
  let uncertain = 0
  for (const move of known) {
    if (move.from.actor === move.to.actor) continue
    total++
    if (move.uncertain) uncertain++
    const key = JSON.stringify([move.from.actor, move.to.actor])
    if (!pairs.has(key)) pairs.set(key, {from: move.from.actor, to: move.to.actor, moves: []})
    pairs.get(key).moves.push(move)
  }
  const repeated = [...pairs.values()].filter(p => p.moves.length > 1).map(p => ({from: p.from, to: p.to,
    count: p.moves.length, uncertain: p.moves.filter(move => move.uncertain).length, witnesses: some(p.moves).map(pair)}))
  // A missing event in between could be a third person: the direct handoff is then uncertain.
  return {status: 'measured', reason: null, total, uncertain, of: known.length, unknownActor, repeated}
}

// A step is skipped when the flow moves forward over it. `doneEarlier` separates "not repeated after
// rework" from "never done". One move can pass thousands of steps, so moves are counted as ranges in
// a Fenwick tree, and a step is visited only while it still needs witnesses.
function measureSkipped(units, expected, hides, limit) {
  if (expected === null) return {status: 'abstained', reason: REASONS.noExpected, of: 0, steps: []}
  const size = expected.length
  const position = new Map(expected.map((step, i) => [step, i]))
  const rangeCounter = () => {
    const tree = new Float64Array(size + 2)
    const add = (i, n) => { for (let at = i + 1; at < tree.length; at += at & -at) tree[at] += n }
    return {
      add(from, to) { add(from, 1); add(to, -1) }, // the steps from <= i < to
      at(i) { let sum = 0; for (let at = i + 1; at > 0; at -= at & -at) sum += tree[at]; return sum },
    }
  }
  const passed = rangeCounter()
  const doubtful = rangeCounter()
  const passedWhenDone = new Map()
  const witnesses = expected.map(() => [])
  // next[i]: the first step from i on that still needs witnesses, with path compression.
  const next = Int32Array.from({length: size + 1}, (_, i) => i)
  const open = i => {
    let root = i
    while (next[root] !== root) root = next[root]
    while (next[i] !== root) [next[i], i] = [root, next[i]]
    return root
  }
  let previous = null
  let index = -1
  let of = 0
  for (const unit of units) {
    const to = position.get(unit.step)
    if (to === undefined) continue
    if (to > index) of++
    if (to > index + 1) {
      const uncertain = hides(previous === null ? -1 : previous.seq, unit.seq) ||
        (previous !== null && previous.uncertainStart) || unit.uncertainStart
      passed.add(index + 1, to)
      if (uncertain) doubtful.add(index + 1, to)
      for (let i = open(index + 1); i < to; i = open(i + 1)) {
        witnesses[i].push({after: previous === null ? null : previous.ref, before: unit.ref, uncertain, doneEarlier: passedWhenDone.has(i)})
        if (witnesses[i].length === limit) next[i] = i + 1
      }
    }
    if (!passedWhenDone.has(to)) passedWhenDone.set(to, passed.at(to))
    index = to
    previous = unit
  }
  const steps = []
  for (let i = 0; i < size; i++) {
    if (!witnesses[i].length) continue
    const count = passed.at(i)
    steps.push({step: expected[i], count, uncertain: doubtful.at(i),
      doneEarlier: passedWhenDone.has(i) ? count - passedWhenDone.get(i) : 0, witnesses: witnesses[i]})
  }
  return {status: 'measured', reason: null, of, steps}
}

// Rework: a step is done again after another step came in between. A step that starts again while any
// earlier piece of it is still open, by sequence or by time, is parallel work. When an earlier piece
// has no end, the later piece has no start, or across a gap, it is only possible.
const BETWEEN = 8
function measureRework(units, moves, hides, some) {
  const known = new Map() // per step: the latest activity, and how far the earlier ones reach
  const steps = new Map()
  const returns = new Set()
  const uncertain = new Map() // A gap may be the only reason a return is uncertain.
  units.forEach((unit, i) => {
    const before = known.get(unit.step)
    known.set(unit.step, {at: i, last: Math.max(before?.last ?? -1, unit.last), end: Math.max(before?.end ?? -1, unit.end ?? -1),
      open: unit.open || before?.open === true})
    const earliest = unit.start ?? unit.pointAt ?? unit.end
    if (before === undefined || before.last > unit.seq || (earliest !== undefined && before.end > earliest)) return
    const {at} = before
    const earlier = units[at]
    const unstarted = unit.uncertainStart || (unit.start === undefined && (unit.end !== undefined || before.end >= 0))
    if (at < i - 1) {
      // Any earlier gap can hide an unfinished start of this step, even for an untimed repeat.
      if (before.open || unstarted) uncertain.set(unit, 'timing')
      else if (hides(-1, unit.seq)) uncertain.set(unit, 'gap')
      else {
        returns.add(unit)
        if (!steps.has(unit.step)) steps.set(unit.step, [])
        steps.get(unit.step).push({first: earlier.ref, again: unit.ref, activitiesBetween: i - at - 1,
          between: [...new Set(units.slice(at + 1, Math.min(i, at + 1 + BETWEEN)).map(u => u.step))]})
      }
    } else if (before.open || hides(earlier.seq, unit.seq)) uncertain.set(unit, before.open ? 'timing' : 'gap')
  })
  return {returns, uncertain, result: {status: 'measured', reason: null, total: returns.size, of: moves.length, possible: uncertain.size,
    steps: [...steps].map(([step, cycles]) => ({step, count: cycles.length, witnesses: some(cycles)}))}}
}

// Idle time is waiting only when all work is in view: a complete window, nothing missing, and an
// interval for every activity. A lost or open piece of work could lie anywhere, so one is enough to
// leave all idle time unattributed. The order of events does not narrow it down: work can start long
// before it is recorded.
function measureTime(units, tally, complete, ranges, some) {
  const denominators = {activities: units.length, ...tally}
  const timed = units.filter(unit => unit.timed).sort((a, b) => a.start - b.start || a.end - b.end || a.seq - b.seq)
  if (!timed.length) {
    const reason = tally.pointOnly || tally.unpaired ? REASONS.pointsOnly : REASONS.noTiming
    return {waits: [], result: {status: 'abstained', reason, active: null, waiting: null, waitingReason: reason, unattributed: null,
      elapsed: null, overlap: null, of: denominators, idle: []}}
  }
  const idle = []
  let active = 0
  let overlap = 0
  let from = timed[0].start
  let latest = timed[0] // the interval that ends last so far
  for (let i = 1; i < timed.length; i++) {
    const unit = timed[i]
    if (unit.start > latest.end) {
      active += latest.end - from
      idle.push({after: latest, before: unit, ms: unit.start - latest.end})
      from = unit.start
      latest = unit
    } else {
      overlap += Math.min(unit.end, latest.end) - unit.start
      if (unit.end > latest.end) latest = unit
    }
  }
  active += latest.end - from
  const total = idle.reduce((n, period) => n + period.ms, 0)
  const unseen = !complete ? REASONS.incomplete : ranges.length ? REASONS.missing : tally.timed < units.length ? REASONS.untimed : null
  return {waits: unseen === null ? idle : [], result: {
    status: unseen === null ? 'measured' : 'partial',
    reason: null, active, waiting: unseen === null ? total : null, waitingReason: unseen, unattributed: unseen === null ? 0 : total,
    elapsed: latest.end - timed[0].start, overlap, of: denominators,
    idle: some([...idle].sort((a, b) => b.ms - a.ms)).map(({after, before, ms}) => ({after: after.endRef ?? after.ref, before: before.ref, ms}))}}
}

// Two correlations worth a look, each with its numbers. They describe one stream and prove no cause.
function correlate(moves, {returns, uncertain}, idle, some, pair, ranges) {
  const hypotheses = []
  const abstained = []
  // A possible return is not evidence of a move without rework.
  const named = moves.filter(({from, to}) => from.actor !== undefined && to.actor !== undefined)
  const known = named.filter(move => !move.uncertain && !uncertain.has(move.to))
  const changed = known.filter(({from, to}) => from.actor !== to.actor)
  const kept = known.filter(({from, to}) => from.actor === to.actor)
  // Excluding possible returns can itself reverse the comparison. Check one completion in which
  // every gap holds unrelated work by unnamed actors. Moves across gaps still drop out, unpaired
  // ends stay in place, and returns uncertain only because of a gap become certain.
  const supported = () => {
    const across = {value: 0, of: 0}
    const within = {value: 0, of: 0}
    for (const {from, to} of named) {
      if (uncertain.get(to) === 'timing' || latestWithin(ranges, from.seq + 1, to.seq - 1)) continue
      const group = from.actor !== to.actor ? across : within
      group.of++
      if (returns.has(to) || uncertain.has(to)) group.value++
    }
    return across.value * within.of > within.value * across.of
  }
  const compare = (kind, withHandoff, without, statement, witnesses) => {
    if (withHandoff.of < MIN_SAMPLE || without.of < MIN_SAMPLE) abstained.push({kind, reason: REASONS.smallSample, withHandoff, without})
    else if (withHandoff.value * without.of > without.value * withHandoff.of) {
      if (kind === 'handoff-rework' && ranges.length && !supported())
        abstained.push({kind, reason: REASONS.missingRework, withHandoff, without})
      else hypotheses.push({label: 'hypothesis', kind, statement, withHandoff, without, witnesses})
    }
  }
  const back = list => list.filter(move => returns.has(move.to))
  compare('handoff-rework', {value: back(changed).length, of: changed.length}, {value: back(kept).length, of: kept.length},
    'Rework starts more often after a handoff than without one. This is a correlation in one stream, not a cause.', some(back(changed)).map(pair))

  const waits = idle.filter(({after, before}) => after.actor !== undefined && before.actor !== undefined)
  const across = waits.filter(({after, before}) => after.actor !== before.actor)
  const within = waits.filter(({after, before}) => after.actor === before.actor)
  const total = list => ({value: list.reduce((n, period) => n + period.ms, 0), of: list.length})
  compare('handoff-waiting', total(across), total(within),
    'The average wait is longer at a handoff than without one. This is a correlation in one stream, not a cause.',
    some([...across].sort((a, b) => b.ms - a.ms)).map(({after, before}) => ({from: after.endRef ?? after.ref, to: before.ref})))
  return {hypotheses, abstained}
}
