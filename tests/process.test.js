// FL-10: process diagnostics. Expected numbers are worked out by hand in the comments.
import test from 'node:test'
import assert from 'node:assert/strict'
import {analyzeFlow} from '../index.js'
import {rng, pick} from './support/random.js'

const plain = value => JSON.parse(JSON.stringify(value))
const PATH = ['draft', 'review', 'approve', 'publish']
const options = {scope: 'doc', complete: true, expected: PATH}
const e = (seq, step, extra = {}) => ({id: seq, stream: 'doc', seq, step, ...extra})
const span = (seq, step, actor, startedAt, endedAt) => e(seq, step, {actor, startedAt, endedAt})

// ana drafts 0-60, ben reviews 100-120, ana drafts again 200-230, ben reviews 300-310, ben publishes 310-320.
const story = [span(1, 'draft', 'ana', 0, 60), span(2, 'review', 'ben', 100, 120), span(3, 'draft', 'ana', 200, 230),
  span(4, 'review', 'ben', 300, 310), span(5, 'publish', 'ben', 310, 320)]

test('FL-10: handoffs, skipped steps, rework, active and waiting time with denominators and witnesses', () => {
  const report = plain(analyzeFlow(story, options))
  assert.deepEqual([report.events, report.activities, report.transitions], [5, 5, {total: 4, uncertain: 0}])
  // ana>ben, ben>ana, ana>ben, ben>ben: 3 handoffs in 4 transitions, ana>ben twice.
  assert.deepEqual(report.handoffs, {status: 'measured', reason: null, total: 3, uncertain: 0, of: 4, unknownActor: 0, repeated: [
    {from: 'ana', to: 'ben', count: 2, uncertain: 0, witnesses: [{from: {id: 1, seq: 1}, to: {id: 2, seq: 2}}, {from: {id: 3, seq: 3}, to: {id: 4, seq: 4}}]}]})
  // approve was passed over once, between review 4 and publish 5. Forward moves: start>draft, draft>review twice, review>publish.
  assert.deepEqual(report.skipped, {status: 'measured', reason: null, of: 4, steps: [
    {step: 'approve', count: 1, uncertain: 0, doneEarlier: 0, witnesses: [{after: {id: 4, seq: 4}, before: {id: 5, seq: 5}, uncertain: false, doneEarlier: false}]}]})
  assert.deepEqual(report.rework, {status: 'measured', reason: null, total: 2, of: 4, possible: 0, steps: [
    {step: 'draft', count: 1, witnesses: [{first: {id: 1, seq: 1}, again: {id: 3, seq: 3}, activitiesBetween: 1, between: ['review']}]},
    {step: 'review', count: 1, witnesses: [{first: {id: 2, seq: 2}, again: {id: 4, seq: 4}, activitiesBetween: 1, between: ['draft']}]}]})
  // Active 60+20+30+10+10 = 130. Idle 40+80+70 = 190. Elapsed 320.
  assert.deepEqual(report.time, {status: 'measured', reason: null, active: 130, waiting: 190, unattributed: 0, elapsed: 320, overlap: 0,
    of: {activities: 5, timed: 5, pointOnly: 0, unpaired: 0, untimed: 0}, idle: [
      {after: {id: 2, seq: 2}, before: {id: 3, seq: 3}, ms: 80}, {after: {id: 3, seq: 3}, before: {id: 4, seq: 4}, ms: 70},
      {after: {id: 1, seq: 1}, before: {id: 2, seq: 2}, ms: 40}], waitingReason: null})
  // One transition without a handoff is no comparison group.
  assert.deepEqual(report.hypotheses, [])
  assert.deepEqual(report.abstained.map(a => [a.kind, a.withHandoff.of, a.without.of]), [['handoff-rework', 3, 1], ['handoff-waiting', 3, 0]])
})

test('FL-10 abstains when timestamps cannot tell waiting from active work', () => {
  const points = story.map(({startedAt, endedAt, ...event}) => ({...event, at: endedAt}))
  const time = analyzeFlow(points, options).time
  assert.equal(time.status, 'abstained')
  assert.match(time.reason, /cannot tell waiting from active work/)
  assert.deepEqual([time.active, time.waiting, time.unattributed, time.elapsed], [null, null, null, null])
  assert.equal(time.of.pointOnly, 5)
  // A start without an end is no interval either.
  assert.equal(analyzeFlow(story.map(({endedAt, ...event}) => event), options).time.status, 'abstained')
  const none = analyzeFlow(story.map(({id, stream, step, seq}) => ({id, stream, step, seq})), {scope: 'doc', complete: true})
  assert.deepEqual([none.time.status, none.time.reason, none.handoffs.status, none.handoffs.total, none.skipped.status],
    ['abstained', 'No event has timing.', 'abstained', null, 'abstained'])
  assert.equal(none.rework.total, 2, 'rework needs only the order')
  assert.equal(analyzeFlow([], options).time.status, 'abstained')
})

test('one piece of unseen work anywhere leaves all idle time unattributed', () => {
  // Work 0-10, 50-60 and 100-110: 80 idle.
  const events = [span(5, 'draft', 'ana', 0, 10), span(7, 'review', 'ben', 50, 60), span(8, 'approve', 'cat', 100, 110)]
  const seen = analyzeFlow(events, options).time
  assert.deepEqual([seen.status, seen.waiting, seen.unattributed, seen.waitingReason], ['measured', 80, 0, null])
  const cases = [
    ['lost between', events, {missing: [[6, 6]]}, /missing/],
    // Found in review: the lost event may be the start of long work, or an interval recorded late.
    ['lost before all of them', events, {missing: [[0, 0]]}, /missing/],
    ['lost after all of them', events, {missing: [[9, 9]]}, /missing/],
    ['incomplete window', events, {complete: false}, /incomplete/],
    ['untimed event', [...events, e(6, 'note')], {}, /no start and end/],
    // Found in review: work that was started and never ended could fill every idle period.
    ['started, never ended', [...events, e(4, 'check', {phase: 'start', at: 0, work: 'w'})], {}, /no start and end/],
    ['startedAt alone', [...events, e(4, 'check', {startedAt: 0})], {}, /no start and end/],
    ['ended, never started', [...events, e(9, 'check', {phase: 'end', at: 120, work: 'w'})], {}, /no start and end/],
  ]
  for (const [label, list, extra, reason] of cases) {
    const {time, transitions} = analyzeFlow(list, {...options, ...extra})
    assert.deepEqual([time.status, time.waiting, time.unattributed, time.active], ['partial', null, 80, 30], label)
    assert.match(time.waitingReason, reason, label)
    assert.equal(time.idle.length, 2, label)
    if (extra.complete === false) assert.equal(transitions.uncertain, 2)
  }
})

test('start and end events of one piece of work are one activity; parallel work is not counted twice', () => {
  const p = (seq, step, phase, at, work, actor) => e(seq, step, {phase, at, work, actor})
  const events = [p(1, 'review', 'start', 0, 'a', 'ana'), p(2, 'review', 'start', 10, 'b', 'ben'), p(3, 'review', 'end', 30, 'a', 'ana'),
    p(4, 'review', 'end', 50, 'b', 'ben'), p(5, 'publish', 'start', 80, 1), p(6, 'publish', 'end', 90, 1, 'ben')]
  const {activities, time, rework, handoffs} = analyzeFlow(events, options)
  assert.equal(activities, 3)
  // Intervals 0-30, 10-50, 80-90: active 60, counted twice 20, idle 30.
  assert.deepEqual([time.active, time.overlap, time.waiting, time.elapsed, time.status], [60, 20, 30, 90, 'measured'])
  assert.equal(handoffs.unknownActor, 0, 'an actor named only at the end counts')
  assert.deepEqual(plain(time.idle), [{after: {id: 4, seq: 4}, before: {id: 5, seq: 5}, ms: 30}])
  assert.equal(rework.total, 0)
})

test('a skipped step says whether it was done earlier and whether missing events could contain it', () => {
  const report = analyzeFlow([e(2, 'review'), e(3, 'approve'), e(4, 'draft'), e(5, 'publish'), e(8, 'draft'), e(12, 'approve')],
    {...options, missing: [[0, 1], [10, 10]]})
  assert.deepEqual(plain(report.skipped.steps).map(({witnesses, ...rest}) => rest), [
    {step: 'draft', count: 1, uncertain: 1, doneEarlier: 0}, // before review 2: sequences 0 and 1 are lost
    {step: 'review', count: 2, uncertain: 1, doneEarlier: 2}, // draft 4 > publish 5, and draft 8 > approve 12 over a gap
    {step: 'approve', count: 1, uncertain: 0, doneEarlier: 1}])
  assert.equal(report.skipped.steps[0].witnesses[0].after, null)
  // The same step on both sides of a gap may be rework or not.
  assert.deepEqual(analyzeFlow([e(1, 'draft'), e(4, 'draft')], {...options, missing: [[2, 3]]}).rework.possible, 1)
})

test('parallel work on one step is not rework; work that never ended leaves it open', () => {
  const p = (seq, step, phase, at, work) => e(seq, step, {phase, at, work})
  const parallel = [p(1, 'review', 'start', 0, 'a'), p(2, 'test', 'start', 1, 't'), p(3, 'review', 'start', 2, 'b'), p(4, 'review', 'end', 5, 'a'),
    p(5, 'test', 'end', 6, 't'), p(6, 'review', 'end', 7, 'b')]
  assert.deepEqual([analyzeFlow(parallel, options).rework.total, analyzeFlow(parallel, options).rework.possible], [0, 0])
  const open = parallel.filter(event => event.seq !== 4)
  assert.deepEqual([analyzeFlow(open, options).rework.total, analyzeFlow(open, options).rework.possible], [0, 1])
  // Found in review: the same overlap given as intervals, and an early piece that spans later ones.
  const spans = [span(1, 'review', 'ana', 0, 100), span(2, 'test', 'ben', 5, 6), span(3, 'review', 'ben', 50, 60)]
  assert.equal(analyzeFlow(spans, options).rework.total, 0)
  assert.equal(analyzeFlow([...spans, span(4, 'test', 'ben', 61, 62), span(5, 'review', 'ben', 70, 80)], options).rework.total, 1, 'only test is done again')
  assert.equal(analyzeFlow([...spans, span(4, 'test', 'ben', 101, 102), span(5, 'review', 'ben', 103, 104)], options).rework.total, 2)
  const spanning = [p(1, 'review', 'start', 0, 'long'), span(2, 'review', 'ben', 5, 6), span(3, 'test', 'ben', 7, 8), span(4, 'review', 'ben', 9, 10), p(5, 'review', 'end', 100, 'long')]
  assert.equal(analyzeFlow(spanning, options).rework.total, 0)
  const far = analyzeFlow(Array.from({length: 12}, (_, i) => e(i + 1, i % 11 ? `s${i}` : 'draft')), options).rework.steps[0].witnesses[0]
  assert.deepEqual([far.activitiesBetween, far.between.length], [10, 8])
})

test('handoffs across missing events are counted as uncertain and never support a hypothesis', () => {
  const events = Array.from({length: 40}, (_, i) => e(i * 2 + 1, i % 2 ? 'review' : 'draft', {actor: i % 4 < 2 ? 'ana' : 'ben'}))
  const {handoffs, hypotheses, abstained} = analyzeFlow(events, {...options, complete: false})
  assert.deepEqual([handoffs.total, handoffs.uncertain, handoffs.of], [19, 19, 39])
  assert.deepEqual([hypotheses.length, abstained[0].withHandoff.of], [0, 0])
})

test('possible returns count in neither handoff-rework group', () => {
  // With x throughout the suffix, counting possible returns as negatives gave 1/3 vs 0/3.
  for (const actors of ['xyxy_xxxx', 'xyxy_xyxy']) {
    const events = [...'ABCA_BCAB'].flatMap((step, i) => step === '_' ? [] : [e(i + 1, step, {actor: actors[i]})])
    const report = analyzeFlow(events, {scope: 'doc', complete: true, missing: [[5, 5]]})
    assert.deepEqual([report.rework.total, report.rework.possible, report.rework.of], [1, 4, 7])
    assert.deepEqual(report.hypotheses, [])
    const comparison = report.abstained.find(a => a.kind === 'handoff-rework')
    assert.deepEqual(comparison.withHandoff, {value: 1, of: 3})
    assert.deepEqual(comparison.without, {value: 0, of: 0})
  }
})

test('property: every partial handoff-rework hypothesis has a supporting completion', () => {
  const config = {scope: 'doc', complete: true}
  const claimsRework = report => report.hypotheses.some(h => h.kind === 'handoff-rework')
  // One lost event among untimed activities. D and z stand for any new step and actor.
  const fillings = []
  for (const step of 'ABCD') for (const actor of ['x', 'y', 'z', undefined]) {
    for (const timing of [{}, {at: 1}, {startedAt: 1}, {endedAt: 2}, {startedAt: 1, endedAt: 2},
      {phase: 'start', at: 1, work: 'w'}, {phase: 'end', at: 2, work: 'w'}])
      fillings.push({step, actor, ...timing})
  }
  let claims = 0
  for (const prefix of ['ABCA', 'ABCAAAA']) for (const suffix of ['BCAB', 'BCABCABCA']) {
    const gap = prefix.length + 1
    for (let mask = 0; mask < 2 ** prefix.length; mask++) for (const tail of ['x', 'xy', 'xxy']) {
      const events = [...(prefix + suffix)].map((step, i) => i < prefix.length
        ? e(i + 1, step, {actor: 'xy'[(mask >> i) & 1]})
        : e(i + 2, step, {actor: tail[(i - prefix.length) % tail.length]}))
      if (!claimsRework(analyzeFlow(events, {...config, missing: [[gap, gap]]}))) continue
      claims++
      assert(fillings.some(({step, ...extra}) => claimsRework(analyzeFlow([...events, e(gap, step, extra)], config))),
        `${prefix}_${suffix} with actors ${events.map(event => event.actor).join('')}`)
    }
  }
  assert(claims > 0, 'some partial logs still support the comparison')
})

test('property: skipped steps match a direct count, and long paths stay fast', () => {
  const random = rng(77)
  for (let round = 0; round < 1500; round++) {
    const path = Array.from({length: 1 + Math.floor(random() * 8)}, (_, i) => `s${i}`)
    const events = []
    const missing = []
    for (let seq = 1; seq < 15; seq++)
      if (random() < 0.1) missing.push([seq, seq])
      else events.push(e(seq, random() < 0.1 ? 'other' : pick(random, path)))
    const {steps, of} = analyzeFlow(events, {scope: 'doc', complete: random() > 0.1, expected: path, missing, maxWitnesses: 2}).skipped
    const complete = analyzeFlow(events, {scope: 'doc', complete: true, expected: path, missing, maxWitnesses: 100}).skipped
    const truth = new Map()
    const done = new Set()
    let [at, last, moves] = [-1, -1, 0]
    for (const event of events) {
      const to = path.indexOf(event.step)
      if (to < 0) continue
      if (to > at) moves++
      for (let i = at + 1; i < to; i++) {
        if (!truth.has(path[i])) truth.set(path[i], {count: 0, uncertain: 0, doneEarlier: 0})
        const entry = truth.get(path[i])
        entry.count++
        if (missing.some(([seq]) => seq > last && seq < event.seq)) entry.uncertain++
        if (done.has(i)) entry.doneEarlier++
      }
      done.add(to)
      ;[at, last] = [to, event.seq]
    }
    assert.equal(of, moves)
    assert.deepEqual(new Map(complete.steps.map(({step, count, uncertain, doneEarlier}) => [step, {count, uncertain, doneEarlier}])),
      new Map([...truth].sort((a, b) => path.indexOf(a[0]) - path.indexOf(b[0]))))
    for (const step of complete.steps) {
      assert.equal(step.witnesses.length, step.count)
      assert.equal(step.witnesses.filter(w => w.doneEarlier).length, step.doneEarlier)
      assert.equal(step.witnesses.filter(w => w.uncertain).length, step.uncertain)
    }
    for (const step of steps) assert.equal(step.witnesses.length, Math.min(2, step.count))
  }
  // Found in review: 100,000 moves over 1,000 steps took 45 s and one object per step passed.
  const path = Array.from({length: 1000}, (_, i) => `s${i}`)
  const started = process.hrtime.bigint()
  const {steps} = analyzeFlow(Array.from({length: 100000}, (_, i) => e(i + 1, i % 2 ? 's999' : 's0')), {scope: 'doc', complete: true, expected: path}).skipped
  assert.deepEqual([steps.length, steps[0].count, steps[0].witnesses.length], [998, 50000, 5])
  assert(Number(process.hrtime.bigint() - started) / 1e6 < 5000)
})

test('correlations are labeled hypotheses, carry both groups, and need three cases on each side', () => {
  // Every handoff goes back to an earlier step after a long wait; no other transition does.
  const events = []
  let clock = 0
  const add = (step, actor, wait) => {
    clock += wait
    events.push(span(events.length + 1, step, actor, clock, clock + 10))
    clock += 10
  }
  for (let round = 0; round < 4; round++) {
    add('draft', 'ana', round ? 1000 : 0)
    add(`check-${round}`, 'ana', 5)
    add(`sign-${round}`, 'ana', 5)
  }
  for (const event of events) if (event.seq % 6 > 3 || event.seq % 6 === 0) event.actor = 'ben'
  const {hypotheses, abstained} = analyzeFlow(events, {scope: 'doc', complete: true, maxWitnesses: 2})
  assert.deepEqual(abstained, [])
  assert.deepEqual(plain(hypotheses).map(h => [h.label, h.kind, h.withHandoff, h.without, h.witnesses.length]), [
    ['hypothesis', 'handoff-rework', {value: 3, of: 3}, {value: 0, of: 8}, 2],
    ['hypothesis', 'handoff-waiting', {value: 3000, of: 3}, {value: 40, of: 8}, 2]])
  for (const {statement} of hypotheses) assert.match(statement, /not a cause/)
})

test('property: active, waiting and unattributed time match a millisecond-by-millisecond count', () => {
  const random = rng(31)
  let partial = 0
  for (let round = 0; round < 2000; round++) {
    const events = []
    const missing = []
    for (let seq = 1; seq <= 7; seq++) {
      const roll = random()
      if (roll < 0.1) missing.push([seq, seq])
      else if (roll < 0.2) events.push(e(seq, 'note'))
      else {
        const start = seq * 8 + Math.floor(random() * 10)
        events.push(span(seq, pick(random, PATH), pick(random, ['ana', 'ben']), start, start + Math.floor(random() * 12)))
      }
    }
    const {time} = analyzeFlow(events, {...options, missing})
    const timed = events.filter(event => event.startedAt !== undefined)
    if (!timed.length) {
      assert.equal(time.status, 'abstained')
      continue
    }
    const from = Math.min(...timed.map(t => t.startedAt))
    const to = Math.max(...timed.map(t => t.endedAt))
    const busy = Array.from({length: to - from}, (_, i) => timed.some(t => t.startedAt <= from + i && t.endedAt > from + i))
    assert.equal(time.active, busy.filter(Boolean).length)
    assert.equal(time.elapsed, to - from)
    const idle = busy.filter(x => !x).length
    const inView = !missing.length && timed.length === events.length
    assert.deepEqual([time.waiting, time.unattributed], inView ? [idle, 0] : [null, idle])
    assert.equal(time.overlap, timed.reduce((n, t) => n + t.endedAt - t.startedAt, 0) - time.active)
    assert.equal(time.status, inView ? 'measured' : 'partial')
    if (!inView) partial++
  }
  assert(partial > 500)
})

test('invalid timing, actors and options fail with fixed messages; output is frozen and input untouched', () => {
  const bad = extra => () => analyzeFlow([e(1, 'draft', extra)], options)
  for (const extra of [{startedAt: 5, endedAt: 4}, {startedAt: '0', endedAt: 4}, {startedAt: -1}, {startedAt: 1.5}, {at: NaN}, {startedAt: 1, at: 1},
    {phase: 'start', at: 1}, {phase: 'middle', at: 1, work: 'a'}, {phase: 'start', work: 'a'}, {work: 'a'}, {actor: ' '}, {actor: 7}])
    assert.throws(bad(extra), {name: 'FlowError', message: 'invalid timing', code: 'ERR_INVALID_TIMING'}, JSON.stringify(extra))
  const p = (seq, phase, at) => e(seq, 'draft', {phase, at, work: 'a'})
  assert.throws(() => analyzeFlow([p(1, 'start', 5), p(2, 'end', 4)], options), {message: 'invalid timing'})
  assert.throws(() => analyzeFlow([p(1, 'start', 5), p(2, 'start', 6)], options), {message: 'invalid timing'})
  assert.throws(() => analyzeFlow([{...p(1, 'start', 5), actor: 'ana'}, {...p(2, 'end', 6), actor: 'ben'}], options), {message: 'invalid timing'}, 'one piece of work, two actors')
  assert.throws(() => analyzeFlow([story[0], {...story[0], endedAt: 61}], options), {message: 'invalid timing'}, 'a replay with another time')
  assert.deepEqual(plain(analyzeFlow([...story, {...story[0], note: 'again'}], options)), plain(analyzeFlow(story, options)))
  for (const bad of [undefined, null, {...options, extra: 1}, {scope: 'doc'}, {...options, maxWitnesses: 0}, {...options, maxWitnesses: 101}])
    assert.throws(() => analyzeFlow(story, bad), {message: 'invalid options'})
  assert.throws(() => analyzeFlow(story, {...options, expected: []}), {message: 'invalid plan'})
  assert.throws(() => analyzeFlow(story, {...options, scope: 'other'}), {message: 'invalid stream'})
  assert.throws(() => analyzeFlow(story, {...options, missing: [[3, 3]]}), {message: 'event inside missing range'})
  const frozen = Object.freeze(story.map(event => Object.freeze({...event})))
  const stack = [analyzeFlow(frozen, Object.freeze({...options}))]
  while (stack.length) {
    const item = stack.pop()
    if (item === null || typeof item !== 'object') continue
    assert(Object.isFrozen(item))
    stack.push(...Object.values(item))
  }
})

test('rework uses every known bound: partial overlap is parallel, unstarted pieces are possible', () => {
  const p = (seq, step, phase, at, work) => e(seq, step, {phase, at, work})
  // Later piece has only startedAt (or phase: 'start') inside earlier interval: overlap proven -> parallel work.
  const openStart = analyzeFlow([
    e(1, 'review', {startedAt: 0, endedAt: 100}), e(2, 'change'), e(3, 'review', {startedAt: 50}),
  ], {scope: 'doc', complete: true})
  assert.deepEqual([openStart.rework.total, openStart.rework.possible], [0, 0])
  const openPhase = analyzeFlow([
    e(1, 'review', {startedAt: 0, endedAt: 100}), e(2, 'note', {startedAt: 20, endedAt: 30}), p(3, 'review', 'start', 50, 'w2'),
  ], {scope: 'doc', complete: true})
  assert.deepEqual([openPhase.rework.total, openPhase.rework.possible], [0, 0])
  // Point timestamp inside earlier interval: overlap proven -> parallel work.
  const pointInside = analyzeFlow([
    e(1, 'review', {startedAt: 0, endedAt: 100}), e(2, 'note', {at: 25}), e(3, 'review', {at: 50}),
  ], {scope: 'doc', complete: true})
  assert.deepEqual([pointInside.rework.total, pointInside.rework.possible], [0, 0])
  // Earlier piece has only endedAt (or unpaired phase: 'end') after later piece starts: overlap proven -> parallel work.
  const endedOnly = analyzeFlow([
    e(1, 'review', {endedAt: 100}), e(2, 'change'), e(3, 'review', {startedAt: 50, endedAt: 120}),
  ], {scope: 'doc', complete: true})
  assert.deepEqual([endedOnly.rework.total, endedOnly.rework.possible], [0, 0])
  const unpairedEndEarlier = analyzeFlow([
    p(1, 'review', 'end', 100, 'w1'), e(2, 'note', {startedAt: 5, endedAt: 8}), e(3, 'review', {startedAt: 10, endedAt: 20}),
  ], {scope: 'doc', complete: true})
  assert.deepEqual([unpairedEndEarlier.rework.total, unpairedEndEarlier.rework.possible], [0, 0])
  // Later piece has no start (unpaired phase: 'end' with lost start, or endedAt alone): cannot rule out overlap -> possible.
  const lostStart = analyzeFlow([
    p(1, 'review', 'start', 0, 'w1'), p(2, 'review', 'end', 10, 'w1'), e(4, 'change'), p(5, 'review', 'end', 40, 'w2'),
  ], {scope: 'doc', complete: true, missing: [[3, 3]]})
  assert.deepEqual([lostStart.rework.total, lostStart.rework.possible], [0, 1])
  const endedLater = analyzeFlow([
    e(1, 'review', {startedAt: 0, endedAt: 10}), e(2, 'change'), e(3, 'review', {endedAt: 40}),
  ], {scope: 'doc', complete: true})
  assert.deepEqual([endedLater.rework.total, endedLater.rework.possible], [0, 1])
  // Only intervening activity is an unpaired end whose start could predate the first piece -> possible, not certain.
  const betweenLost = analyzeFlow([
    p(1, 'review', 'start', 5, 'w1'), p(2, 'review', 'end', 20, 'w1'), p(3, 'change', 'end', 25, 'w0'),
    p(4, 'review', 'start', 30, 'w2'), p(5, 'review', 'end', 40, 'w2'),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.deepEqual([betweenLost.rework.total, betweenLost.rework.possible], [0, 1])
})

test('transitions, handoffs and skipped steps touching an unpaired end with missing earlier events are uncertain; completion oracle', () => {
  const p = (seq, step, phase, at, work, actor) => e(seq, step, {phase, at, work, actor})
  // B1: start of ben's work is lost at seq 0; ana->ben must be uncertain.
  const b1 = analyzeFlow([
    e(1, 'change', {actor: 'ana', startedAt: 10, endedAt: 20}),
    p(2, 'review', 'end', 30, 'w', 'ben'),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.deepEqual([b1.handoffs.total, b1.handoffs.uncertain, b1.transitions.uncertain], [1, 1, 1])
  // Both transitions into and out of an unpaired end are uncertain.
  const small = analyzeFlow([
    p(1, 'A', 'start', 10, 'w1', 'cat'), p(2, 'B', 'end', 20, 'w0', 'ana'), p(3, 'A', 'end', 30, 'w1', 'cat'),
    p(4, 'B', 'start', 40, 'w2', 'cat'), p(5, 'B', 'end', 50, 'w2', 'cat'),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.equal(small.handoffs.total - small.handoffs.uncertain, 0)
  // Skipped step after an unpaired end whose start could precede B: skip of B must be uncertain.
  const skip = analyzeFlow([
    e(1, 'B'), p(2, 'A', 'end', 20, 'w0'), e(3, 'C'),
  ], {scope: 'doc', complete: true, expected: ['A', 'B', 'C'], missing: [[0, 0]]})
  const skippedB = skip.skipped.steps.find(s => s.step === 'B')
  assert.deepEqual([skippedB.count, skippedB.uncertain], [1, 1])
  // Completion oracle: hiding 1-2 events never makes certain rework, handoffs or skipped steps exceed the full history.
  const random = rng(505)
  const actors = ['ana', 'ben', 'cat']
  const stepNames = ['A', 'B', 'C']
  for (let round = 0; round < 3000; round++) {
    const count = 2 + Math.floor(random() * 3)
    const works = Array.from({length: count}, (_, i) => {
      const a = Math.floor(random() * 40)
      const b = a + 1 + Math.floor(random() * 20)
      return {w: `w${i}`, step: pick(random, stepNames), actor: pick(random, actors), a, b}
    })
    const rec = works.flatMap(w => [{t: w.a, o: 1, w, phase: 'start'}, {t: w.b, o: 0, w, phase: 'end'}])
      .sort((x, y) => x.t - y.t || x.o - y.o)
    const full = rec.map((r, i) => ({id: i + 1, stream: 'doc', seq: i, step: r.w.step, actor: r.w.actor, phase: r.phase, at: r.t, work: r.w.w}))
    const hide = new Set()
    for (let k = 1 + Math.floor(random() * 2); k > 0; k--) hide.add(Math.floor(random() * full.length))
    const partial = full.filter(ev => !hide.has(ev.seq))
    if (!partial.length) continue
    const missing = [...hide].map(q => [q, q])
    const P = analyzeFlow(partial, {scope: 'doc', complete: true, expected: stepNames, missing})
    const F = analyzeFlow(full, {scope: 'doc', complete: true, expected: stepNames})
    assert(P.rework.total <= F.rework.total, `round ${round}: rework ${P.rework.total} > ${F.rework.total}`)
    assert((P.handoffs.total ?? 0) - P.handoffs.uncertain <= (F.handoffs.total ?? 0),
      `round ${round}: handoffs ${P.handoffs.total}-${P.handoffs.uncertain} > ${F.handoffs.total}`)
    const fullSkipped = new Map(F.skipped.steps.map(s => [s.step, s.count]))
    for (const s of P.skipped.steps) {
      assert(s.count - s.uncertain <= (fullSkipped.get(s.step) ?? 0),
        `round ${round}: skipped ${s.step} ${s.count}-${s.uncertain} > ${fullSkipped.get(s.step) ?? 0}`)
    }
  }
})

test('measureTime computes overlap without losing safe-integer precision when total work exceeds MAX_SAFE_INTEGER', () => {
  const big1 = 6000000000000001
  const big2 = 6000000000000000
  const a = analyzeFlow([
    e(1, 'draft', {startedAt: 0, endedAt: big1}),
    e(2, 'review', {startedAt: 0, endedAt: big2}),
  ], {scope: 'doc', complete: true})
  assert.equal(a.time.active, big1)
  assert.equal(a.time.overlap, big2)
  const b = analyzeFlow([
    e(1, 'draft', {startedAt: 0, endedAt: big2}),
    e(2, 'review', {startedAt: 1, endedAt: big2 + 1}),
  ], {scope: 'doc', complete: true})
  assert.equal(b.time.active, big2 + 1)
  assert.equal(b.time.overlap, big2 - 1)
})

test('lost interval event before a timed repeat makes rework possible; interval and mixed completion oracle', () => {
  // Deterministic cases: a lost interval event of the same step can overlap the later piece in time.
  const midGap = analyzeFlow([
    e(1, 'A', {seq: 0, startedAt: 0, endedAt: 6}),
    e(3, 'C', {seq: 2, startedAt: 20, endedAt: 20}),
    e(4, 'A', {seq: 3, startedAt: 26, endedAt: 34}),
  ], {scope: 'doc', complete: true, missing: [[1, 1]]})
  assert.deepEqual([midGap.rework.total, midGap.rework.possible], [0, 1])

  const earlyGap = analyzeFlow([
    e(2, 'A', {seq: 1, startedAt: 1, endedAt: 5}),
    e(3, 'C', {seq: 2, startedAt: 6, endedAt: 8}),
    e(4, 'A', {seq: 3, startedAt: 10, endedAt: 20}),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.deepEqual([earlyGap.rework.total, earlyGap.rework.possible], [0, 1])

  // A missing range strictly after the repeat cannot hide an earlier overlapping interval.
  const afterGap = analyzeFlow([
    e(1, 'A', {seq: 0, startedAt: 0, endedAt: 5}),
    e(2, 'C', {seq: 1, startedAt: 6, endedAt: 8}),
    e(3, 'A', {seq: 2, startedAt: 10, endedAt: 20}),
  ], {scope: 'doc', complete: true, missing: [[3, 3]]})
  assert.deepEqual([afterGap.rework.total, afterGap.rework.possible], [1, 0])

  // Interval completion oracle across start, end, and arbitrary recording orders.
  const random = rng(606)
  const stepNames = ['A', 'B', 'C']
  const actors = ['ana', 'ben', 'cat']
  for (const pos of ['start', 'end', 'any']) {
    for (let round = 0; round < 1000; round++) {
      const count = 3 + Math.floor(random() * 4)
      const list = Array.from({length: count}, () => {
        const a = Math.floor(random() * 40)
        return {a, b: a + Math.floor(random() * 15), step: pick(random, stepNames), actor: pick(random, actors), k: random()}
      })
      list.sort((x, y) => (pos === 'start' ? x.a - y.a : pos === 'end' ? x.b - y.b : x.k - y.k))
      const full = list.map((w, i) => ({id: i + 1, stream: 'doc', seq: i, step: w.step, actor: w.actor, startedAt: w.a, endedAt: w.b}))
      const lost = Math.floor(random() * full.length)
      const partial = full.filter(ev => ev.seq !== lost)
      const F = analyzeFlow(full, {scope: 'doc', complete: true, expected: stepNames})
      const P = analyzeFlow(partial, {scope: 'doc', complete: true, expected: stepNames, missing: [[lost, lost]]})
      assert(P.rework.total <= F.rework.total, `${pos} round ${round}: rework ${P.rework.total} > ${F.rework.total}`)
      assert((P.handoffs.total ?? 0) - P.handoffs.uncertain <= (F.handoffs.total ?? 0),
        `${pos} round ${round}: handoffs ${P.handoffs.total}-${P.handoffs.uncertain} > ${F.handoffs.total}`)
    }
  }

  // Mixed interval + phase-pair + partial-timing completion oracle (declared missing ranges and complete: false).
  for (let round = 0; round < 2000; round++) {
    const count = 2 + Math.floor(random() * 4)
    const works = Array.from({length: count}, (_, i) => {
      const a = Math.floor(random() * 35)
      return {i, step: pick(random, stepNames), actor: pick(random, actors), a, b: a + Math.floor(random() * 12), single: random() < 0.5}
    })
    const recs = works.flatMap(w => (w.single
      ? [{t: w.a, o: 1, w}]
      : [{t: w.a, o: 1, w, phase: 'start'}, {t: w.b, o: 2, w, phase: 'end'}]))
      .sort((x, y) => x.t - y.t || x.o - y.o || x.w.i - y.w.i)
    const full = recs.map((r, i) => (r.phase
      ? {id: i + 1, stream: 'doc', seq: i, step: r.w.step, actor: r.w.actor, phase: r.phase, at: r.t, work: `w${r.w.i}`}
      : {id: i + 1, stream: 'doc', seq: i, step: r.w.step, actor: r.w.actor, startedAt: r.w.a, endedAt: r.w.b}))
    const hide = new Set()
    const mode = Math.floor(random() * 4)
    if (mode > 0) for (let k = 1 + Math.floor(random() * 2); k > 0; k--) hide.add(Math.floor(random() * full.length))
    const complete = mode !== 3
    const drop = random() < 0.4
    const partial = full.filter(ev => !hide.has(ev.seq)).map(ev => {
      if (ev.phase !== undefined || !drop) return ev
      const k = Math.floor(random() * 3)
      const copy = {...ev}
      if (k === 1) delete copy.startedAt
      if (k === 2) delete copy.endedAt
      return copy
    })
    if (!partial.length) continue
    const missing = complete ? [...hide].map(q => [q, q]) : []
    const F = analyzeFlow(full, {scope: 'doc', complete: true, expected: stepNames})
    const P = analyzeFlow(partial, {scope: 'doc', complete, expected: stepNames, missing, maxWitnesses: 100})
    const fullReworkSeqs = new Set(F.rework.steps.flatMap(s => s.witnesses.map(w => w.again.seq)))
    assert(P.rework.total <= F.rework.total, `mixed round ${round}: rework ${P.rework.total} > ${F.rework.total}`)
    for (const st of P.rework.steps) {
      for (const wit of st.witnesses) {
        assert(fullReworkSeqs.has(wit.again.seq), `mixed round ${round}: false certain rework witness at seq ${wit.again.seq}`)
      }
    }
    assert((P.handoffs.total ?? 0) - P.handoffs.uncertain <= (F.handoffs.total ?? 0),
      `mixed round ${round}: handoffs ${P.handoffs.total}-${P.handoffs.uncertain} > ${F.handoffs.total}`)
  }

  // Hide each record in turn, including starts that never finish in the full history.
  for (let round = 0; round < 500; round++) {
    const full = Array.from({length: 7}, (_, i) => e(i + 1, pick(random, stepNames), pick(random, [
      {}, {startedAt: i, endedAt: i + 1}, {startedAt: i}, {phase: 'start', at: i, work: i + 1},
    ])))
    const F = analyzeFlow(full, options)
    const certain = new Set(F.rework.steps.flatMap(s => s.witnesses.map(w => w.again.seq)))
    for (const {seq} of full) {
      const P = analyzeFlow(full.filter(ev => ev.seq !== seq), {...options, missing: [[seq, seq]]})
      assert(P.rework.total <= F.rework.total, `mixed starts round ${round}, lost ${seq}: rework ${P.rework.total} > ${F.rework.total}`)
      for (const step of P.rework.steps) for (const w of step.witnesses) assert(certain.has(w.again.seq))
    }
  }
})

test('rework safety guards: incomplete untimed window, straddling gaps, gap before repeat, and later unpaired end', () => {
  // FL-A1-06: with complete: false, untimed repeats are possible rework (unseen events may exist anywhere).
  const bare = ['change', 'review', 'change', 'review'].map((step, i) => ({id: i + 1, stream: 'doc', seq: i, step}))
  const bareComplete = analyzeFlow(bare, {scope: 'doc', complete: true})
  assert.deepEqual([bareComplete.rework.total, bareComplete.rework.possible], [2, 0])
  const bareIncomplete = analyzeFlow(bare, {scope: 'doc', complete: false})
  assert.deepEqual([bareIncomplete.rework.total, bareIncomplete.rework.possible], [0, 2])

  // An earlier gap can hide unfinished work even when the repeat is untimed and the rest is in view.
  const seen = [e(2, 'A'), span(3, 'B', 'ana', 1, 2), e(4, 'A')]
  for (const start of [{startedAt: 0}, {phase: 'start', at: 0, work: 'w'}]) {
    const full = analyzeFlow([e(1, 'A', start), ...seen], options)
    assert.equal(full.rework.total, 0)
  }
  const partial = analyzeFlow(seen, {...options, missing: [[1, 1]]})
  assert.deepEqual([partial.rework.total, partial.rework.possible, partial.rework.steps], [0, 1, []])
  assert.equal(analyzeFlow(seen, {...options, missing: [[5, 5]]}).rework.total, 1)

  // Missing ranges before and after an untimed repeat can hold a straddling start/end pair.
  const straddled = analyzeFlow([
    e(2, 'A', {seq: 1}),
    e(3, 'B', {seq: 2}),
    e(4, 'A', {seq: 3}),
  ], {scope: 'doc', complete: true, missing: [[0, 0], [4, 4]]})
  assert.deepEqual([straddled.rework.total, straddled.rework.possible], [0, 1])

  // A missing event right before the repeat could be the same step.
  const gapBeforeRepeat = analyzeFlow([
    e(1, 'A', {seq: 0}),
    e(2, 'B', {seq: 1}),
    e(4, 'A', {seq: 3}),
  ], {scope: 'doc', complete: true, missing: [[2, 2]]})
  assert.deepEqual([gapBeforeRepeat.rework.total, gapBeforeRepeat.rework.possible], [0, 1])

  // Missing range before an untimed repeat and an observed unpaired end after it.
  const laterUnpairedEnd = analyzeFlow([
    e(2, 'A', {seq: 1}),
    e(3, 'B', {seq: 2}),
    e(4, 'A', {seq: 3}),
    e(5, 'A', {seq: 4, phase: 'end', at: 50, work: 'w0'}),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.deepEqual([laterUnpairedEnd.rework.total, laterUnpairedEnd.rework.possible], [0, 1])

  // Even a proven step in between cannot rule out a hidden start before the first A.
  const onlyUnpairedBetween = analyzeFlow([
    e(2, 'A', {seq: 1}),
    e(3, 'B', {seq: 2, phase: 'end', at: 20, work: 'w0'}),
    e(4, 'A', {seq: 3}),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.deepEqual([onlyUnpairedBetween.rework.total, onlyUnpairedBetween.rework.possible], [0, 1])
  const provenBetween = analyzeFlow([
    e(2, 'A', {seq: 1}),
    e(3, 'C', {seq: 2}),
    e(4, 'B', {seq: 3, phase: 'end', at: 20, work: 'w0'}),
    e(5, 'A', {seq: 4}),
  ], {scope: 'doc', complete: true, missing: [[0, 0]]})
  assert.deepEqual([provenBetween.rework.total, provenBetween.rework.possible], [0, 1])
})
