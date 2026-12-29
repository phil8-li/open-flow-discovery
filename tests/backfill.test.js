import test from 'node:test'
import assert from 'node:assert/strict'
import * as flow from '../index.js'
import {rng, pick, POLICIES} from './support/random.js'
import {deepFrozenCopy} from './support/fixtures.js'
import {asRanges, reverseWindow} from './support/reverse.js'

const event = (seq, step, id = seq + 1) => ({id, stream: 's', step, seq})
const release = {scope: 's', complete: true, rules: [
  {id: 'release', before: 'deploy', require: ['review'], reset: ['edit', 'change']}]}
const shared = {...release, rules: [...release.rules,
  {id: 'once', before: 'deploy', require: ['test', 'review']},
  {id: 'change', before: 'change', require: ['review'], reset: 'deploy'}]}
const empty = () => ({events: [], missing: []})
const text = JSON.stringify

function frozen(value) {
  if (value && typeof value === 'object') {
    assert(Object.isFrozen(value))
    for (const child of Object.values(value)) frozen(child)
  }
}

// Brute-force reference model for small windows: positions, not intervals or checkpoints. Work
// out every check afresh using the reverse oracle. Compare the two worlds by typed occurrence,
// never by array index (new triggers shift later checks) or coercion (1 and '1' are distinct).
function positions(ranges) {
  const set = new Set()
  for (const [lo, hi] of ranges) for (let seq = lo; seq <= hi; seq++) set.add(seq)
  return set
}

function expectedRevision(old, delivery, policy, options = {}) {
  const wasLost = positions(old.missing)
  const lost = new Set([...wasLost, ...positions(options.missing ?? [])])
  for (const seq of positions(options.resolved ?? [])) lost.delete(seq)
  const events = [...old.events]
  const last = events.at(-1)?.seq ?? -1
  const arrivals = {new: 0, late: 0, replayed: 0}
  const affected = []
  for (const {id, step, stream, seq} of delivery) {
    if (events.some(e => e.id === id)) {
      arrivals.replayed++
      continue
    }
    if (seq < last) {
      arrivals.late++
      affected.push(seq)
    } else arrivals.new++
    events.push({id, stream, step, seq})
    lost.delete(seq)
  }
  for (const seq of new Set([...wasLost, ...lost]))
    if (seq <= last && wasLost.has(seq) !== lost.has(seq)) affected.push(seq)
  const history = {events: events.sort((a, b) => a.seq - b.seq), missing: asRanges(lost)}
  const prior = reverseWindow(old.events, policy, old.missing)
  const report = reverseWindow(events, policy, history.missing)
  const corrections = []
  const added = []
  const transitions = {}
  const explain = (cause, id) => {
    const {step, seq} = events.find(e => e.id === id)
    return {cause, event: {step, id, seq}, undeclared: !wasLost.has(seq)}
  }
  for (const after of report.checks) {
    const {rule, trigger} = after
    const {seq} = events.find(e => e.id === trigger)
    const before = prior.checks.find(c => c.trigger === trigger && c.rule === rule)
    if (!before) {
      added.push({rule, trigger, seq, late: seq < last, check: after})
      continue
    }
    if (text(before) === text(after)) continue
    const reason = []
    if (before.reset !== after.reset) reason.push(explain('late-reset', after.reset))
    for (const {step, id} of after.evidence)
      if (!before.evidence.some(e => e.step === step && e.id === id)) reason.push(explain('late-evidence', id))
    if (text(before.hidden) !== text(after.hidden))
      reason.push({cause: 'coverage-changed', before: before.hidden, after: after.hidden})
    assert(reason.length > 0)
    const statusChanged = before.status !== after.status
    if (statusChanged) {
      const key = `${before.status}->${after.status}`
      transitions[key] = (transitions[key] ?? 0) + 1
    }
    corrections.push({rule, trigger, seq, before, after, statusChanged, reason})
  }
  const summary = {events: arrivals, rewoundTo: affected.length ? Math.min(...affected) : null,
    changed: corrections.length, added: added.length, transitions}
  const changes = []
  for (const {id: rule, before: trigger, reset} of policy.rules) {
    const status = r => r.untriggered.includes(rule) ? 'untriggered' :
      r.undetermined.includes(rule) ? 'undetermined' : 'triggered'
    const before = status(prior)
    const after = status(report)
    if (before === after) continue
    const last = history.events.findLast(e => e.step === trigger || [reset].flat().includes(e.step))
    const reason = last && after !== 'undetermined' && !old.events.some(e => e.id === last.id)
      ? {cause: last.step === trigger ? 'trigger' : 'reset', step: last.step, id: last.id, seq: last.seq}
      : {cause: 'coverage-changed'}
    changes.push({rule, before, after, reason})
  }
  if (changes.length) summary.pendingChanges = changes
  return {history, report, corrections, added, coverage: {before: old.missing, after: history.missing}, summary}
}

function assertRevision(result, expected, revision, policy, label) {
  const {history, ...value} = expected
  const {sentence, ...summary} = result.summary
  assert.match(sentence, /^[^\r\n]+\.$/, label)
  const wanted = revision === null ? expected : {...value, revision}
  assert.deepEqual({...result, summary}, wanted, label)
  // In addition to the independent oracle, check exact property order of the full JSON report.
  const batch = flow.inspectWindow(history.events, policy, {missing: history.missing})
  assert.equal(text(result.report), text(batch), label)
  frozen(result)
}

test('late reset retracts a historical observed check; replay never overwrites an old revision', () => {
  const state = flow.createFlowHistory(release, {checkpointEvery: 1})
  const zero = state.revision(0)
  assert.equal(state.revisions, 0)
  assert.equal(zero.revision, 0)
  assert.deepEqual(zero.report, reverseWindow([], release))
  assert.deepEqual(zero.corrections, [])
  assert.deepEqual(zero.added, [])
  assert.deepEqual(zero.coverage, {before: [], after: []})
  assert.deepEqual(zero.summary.events, {new: 0, late: 0, replayed: 0})
  assert.equal(zero.summary.rewoundTo, null)
  assert.match(zero.summary.sentence, /^[^\r\n]+\.$/)
  assert.deepEqual(state.add([]), zero)
  assert.equal(state.revisions, 0)
  const first = [event(0, 'review'), event(1, 'deploy', '1'), event(4, 'deploy', 4)]
  const late = [event(2, 'edit')]
  const one = state.add(first)
  const two = state.add(late)
  assert.deepEqual(two.corrections.map(c => [c.trigger, c.before.status, c.after.status, c.reason]),
    [[4, 'observed', 'gap', [{cause: 'late-reset', event: {step: 'edit', id: 3, seq: 2}, undeclared: true}]]])
  assert.deepEqual(state.revision(1), one)
  assert.deepEqual(state.revision(1).report.checks.map(c => c.status), ['observed', 'observed'])
  assert.deepEqual(state.add([{...late[0], metadata: 'ignored'}]), two)
  assert.equal(state.revisions, 2)
  assert.deepEqual(state.revision(0).report, reverseWindow([], release))
  for (const n of [-1, 3, '1', 1.5, null]) assert.throws(() => state.revision(n), {message: 'invalid options'})
  frozen(state.revision(1))
})

test('backfill: 10,000 arbitrary delivery histories match reverse scan and batch bytes after every revision', () => {
  const random = rng(819733)
  const steps = ['review', 'test', 'deploy', 'deploy', 'edit', 'change', 'note']
  const totals = {checks: 0, observed: 0, changes: 0, sameStatus: 0, lateTriggers: 0, undeclared: 0, retracted: 0}
  const reasons = new Set()
  for (let round = 0; round < 10000; round++) {
    const policy = {...pick(random, [shared, shared, release, ...POLICIES]), complete: random() > 0.15}
    const state = flow.createFlowHistory(policy, {checkpointEvery: pick(random, [1, 2, 3, 5, 100])})
    const batches = [[event(12, 'deploy', 'end')], [], []]
    const lost = []
    for (let seq = 0; seq < 12; seq++) {
      const batch = seq < 2 ? seq + 1 : Math.floor(random() * 4)
      if (batch > 0 && random() < 0.45) lost.push(seq)
      if (batch === 3) continue
      const id = seq % 2 ? String(seq) : seq + 1
      batches[batch].splice(Math.floor(random() * (batches[batch].length + 1)), 0, event(seq, pick(random, steps), id))
    }
    if (random() < 0.5) batches[1].push(event(14, pick(random, steps), 'tail'))
    if (random() < 0.5) batches[2].unshift({...batches[0][0], metadata: 'ignored'})
    if (random() < 0.3) batches[2].push({...batches[2].at(-1)})
    let history = empty()
    const saved = []
    for (const [index, batch] of batches.entries()) {
      const label = `seed 819733, history ${round}, revision ${index + 1}`
      const options = index ? {} : {missing: lost.map(n => [n, n]).reverse()}
      const expected = expectedRevision(history, batch, policy, options)
      const result = state.add(batch, options)
      assertRevision(result, expected, index + 1, policy, label)
      assert.deepEqual(state.coverage, expected.history.missing, label)
      assert.deepEqual(state.report, expected.report, label)
      assert.equal(state.revisions, index + 1, label)
      // Exercise the stateless interface on a separate copy; neither API is the other one's oracle.
      if (round % 20 === 0) {
        const pure = flow.backfillInspect(deepFrozenCopy(history), deepFrozenCopy(batch), policy, deepFrozenCopy(options))
        assertRevision(pure, expected, null, policy, label)
      }
      for (const check of result.report.checks) {
        totals.checks++
        if (check.status === 'observed') totals.observed++
      }
      for (const c of result.corrections) {
        totals.changes++
        if (!c.statusChanged) totals.sameStatus++
        if (c.before.status === 'observed' && c.after.status !== 'observed') totals.retracted++
        for (const reason of c.reason) {
          reasons.add(reason.cause)
          if (reason.undeclared) totals.undeclared++
        }
      }
      totals.lateTriggers += result.added.filter(a => a.late).length
      saved.push(text(result))
      history = expected.history
    }
    for (const [index, bytes] of saved.entries()) assert.equal(text(state.revision(index + 1)), bytes, `history ${round}`)
  }
  assert.deepEqual(reasons, new Set(['late-reset', 'late-evidence', 'coverage-changed']))
  for (const n of Object.values(totals)) assert(n > 100, text(totals))
})

test('backfill: declaring past gaps, splitting, resolving and changing only a witness all cause corrections', () => {
  let history = empty()
  const state = flow.createFlowHistory(shared, {checkpointEvery: 1})
  const deliveries = [
    [[event(0, 'test'), event(1, 'review'), event(10, 'deploy'), event(11, 'deploy', '11')], {}],
    [[], {missing: [[5, 8], [3, 6], [4, 5]]}],
    [[event(6, 'note')], {}],
    [[], {resolved: [[7, 8]]}],
    [[event(3, 'edit'), event(4, 'review')], {resolved: [[5, 5]]}],
    [[event(9, 'review')], {}],
  ]
  for (const [n, [batch, options]] of deliveries.entries()) {
    const expected = expectedRevision(history, batch, shared, options)
    const result = state.add(batch, options)
    assertRevision(result, expected, n + 1, shared, `revision ${n + 1}`)
    assertRevision(flow.backfillInspect(history, batch, shared, options), expected, null, shared, `pure ${n + 1}`)
    history = expected.history
  }
  assert.deepEqual(state.revision(3).coverage.after, [[3, 5], [7, 8]])
  assert(state.revision(6).corrections.every(c => !c.statusChanged && c.reason[0].cause === 'late-evidence'))
})

test('backfill: atomic rejection, no snapshot-only or compacted history, no relaxation of resume', () => {
  const p = POLICIES[0]
  const first = [event(1, 'test'), event(4, 'deploy')]
  const state = flow.createFlowHistory(p, {checkpointEvery: 1})
  const start = state.add(first, {missing: [[2, 3]]})
  const before = text(start)
  for (const [batch, options, message] of [
    [[event(2, 'review'), event(3, 'change', 2)], {}, 'conflicting replay'],
    [[event(4, 'review', '5')], {}, 'ambiguous sequence'],
    [[{...event(2, 'review'), stream: 'other'}], {}, 'invalid stream'],
    [[], {resolved: [[2, 4]]}, 'invalid range'],
    [[], {missing: [[0, 2]]}, 'event inside missing range'],
    [[event(2, 'deploy')], {maxChecks: 1}, 'check limit'],
    [[event(3, 'review')], {maxChecks: 0}, 'invalid options'],
  ]) {
    assert.throws(() => state.add(batch, options), {name: 'FlowError', message})
    assert.equal(text(state.revision(1)), before)
    assert.equal(state.revisions, 1)
    assert.deepEqual(state.report, start.report)
  }
  const snapshot = flow.resumeInspect(flow.createSnapshot(p), first, p).snapshot
  assert.throws(() => flow.resumeInspect(snapshot, [event(2, 'review')], p), {message: 'stale event'})
  for (const invalid of [snapshot, {events: first, missing: [], compacted: {precisionLoss: true}},
    {events: first, missing: [[0, 1]]}])
    assert.throws(() => flow.backfillInspect(invalid, [event(2, 'review')], p), {name: 'FlowError'})
  assert.equal(state.add([event(2, 'review')]).report.checks[0].status, 'unknown')
  assert.equal(state.add([event(3, 'review')]).report.checks[0].status, 'observed')
})

test('backfill: full-history evaluation ceiling also applies across checkpoint boundaries', () => {
  const p = {scope: 's', complete: true, rules: [{id: 'r', before: 'go', require: Array.from({length: 1000}, (_, i) => `r${i}`)}]}
  const state = flow.createFlowHistory(p, {checkpointEvery: 10})
  state.add(Array.from({length: 100}, (_, i) => event(i * 2, 'go')))
  for (const seq of [197, 199]) assert.throws(() => state.add([event(seq, 'go')]), {message: 'evaluation limit'})
  assert.equal(state.revisions, 1)
})

test('backfill: huge closed ranges retain every unfilled position including both numeric boundaries', () => {
  const end = Number.MAX_SAFE_INTEGER
  const state = flow.createFlowHistory(release)
  state.add([], {missing: [[-0, end]]})
  const result = state.add([event(end, 'deploy', 'last'), event(0, 'review'), event(5, 'review')])
  assert.deepEqual(result.coverage, {before: [[0, end]], after: [[1, 4], [6, end - 1]]})
  assert.equal(Object.is(result.coverage.before[0][0], 0), true)
  assert.deepEqual(result.report.checks[0].hidden, [6, end - 1])
  assert.equal(result.report.checks[0].status, 'unknown')
})

test('backfill: option validation, no-op range repeat, prototype isolation and -0 normalization', () => {
  for (const bad of [null, [], 'x', {checkpointEvery: 0}, {checkpointEvery: -1}, {checkpointEvery: 1.5},
    {checkpointEvery: '4'}, {checkpointEvery: null}, {extra: 1}])
    assert.throws(() => flow.createFlowHistory(release, bad), {message: 'invalid options'})
  for (const bad of [null, [], 'x', {extra: 1}, {maxChecks: 0}, {maxChecks: flow.LIMITS.maxChecks + 1}])
    assert.throws(() => flow.backfillInspect(empty(), [], release, bad), {message: 'invalid options'})
  for (const bad of [{...release, scope: ''}, {...release, rules: []}, {...release, extra: 1}])
    assert.throws(() => flow.createFlowHistory(bad), {name: 'FlowError'})
  const state = flow.createFlowHistory(release)
  const r1 = state.add([event(-0, 'review')], {missing: [[4, 5]]})
  assert.equal(Object.is(r1.report.coverage.missing[0][0], 4), true)
  assert.deepEqual(state.add([], {missing: [[4, 5]]}), r1)
  assert.equal(state.revisions, 1)
  assert.throws(() => state.add([], {missing: [[8, 8]], resolved: [[8, 8]]}), {message: 'invalid range'})
  assert.equal(state.revisions, 1)
  const pure = flow.backfillInspect(empty(), [event(-0, 'review')], release, {missing: [[2, 2]]})
  assert.equal(Object.is(pure.history.events[0].seq, 0), true)
  const pureRange = flow.backfillInspect(empty(), [], release, {missing: [[-0, -0]]})
  assert.equal(Object.is(pureRange.coverage.after[0][0], 0), true)
  const keys = ['checkpointEvery', 'missing', 'resolved', 'maxChecks', 'reset']
  const polluted = {checkpointEvery: 'bad', missing: [[9, 9]], resolved: [[4, 5]], maxChecks: 1, reset: 'review'}
  for (const k of keys) Object.defineProperty(Object.prototype, k, {value: polluted[k], configurable: true, writable: true})
  try {
    const clean = flow.createFlowHistory(release, {})
    const res = clean.add([event(0, 'review'), event(1, 'deploy')], {})
    assert.equal(res.report.checks[0].status, 'observed')
    assert.deepEqual(res.coverage.after, [])
  } finally {
    for (const k of keys) delete Object.prototype[k]
  }
})

test('backfill: maxRevisions and maxHistoryEvents fail with history limit without dropping state', () => {
  const state = flow.createFlowHistory(release)
  for (let i = 0; i < flow.LIMITS.maxRevisions; i++)
    state.add([], i % 2 === 0 ? {missing: [[0, 0]]} : {resolved: [[0, 0]]})
  assert.equal(state.revisions, flow.LIMITS.maxRevisions)
  assert.throws(() => state.add([], {missing: [[0, 0]]}), {name: 'FlowError', message: 'history limit', code: 'ERR_HISTORY_LIMIT'})
  assert.equal(state.revisions, flow.LIMITS.maxRevisions)
  assert.equal(state.revision(0).revision, 0)
  assert.equal(state.revision(flow.LIMITS.maxRevisions).revision, flow.LIMITS.maxRevisions)
  // An exact no-op at the ceiling must not fail or add a revision.
  assert.equal(state.add([]).revision, flow.LIMITS.maxRevisions)
  const tooMany = Array.from({length: flow.LIMITS.maxHistoryEvents + 1}, (_, i) => ({id: i + 1, stream: 's', step: 'note', seq: i}))
  assert.throws(() => flow.createFlowHistory(release).add(tooMany), {name: 'FlowError', message: 'history limit', code: 'ERR_HISTORY_LIMIT'})
})
