// Compatibility with 0.3.0, immutability, prototype safety and the error trust boundary.
import test from 'node:test'
import {expectedHistory} from './support/history.js'
import assert from 'node:assert/strict'
import {
  FlowError, createSnapshot, discover, encodeReport, encodedLength, inspect, inspectWindow, normalizeRanges,
  policyDigest, resumeInspect,
} from '../index.js'
import * as baseline from './support/baseline-0.3.0.js'
import {positive, deepFrozenCopy} from './support/fixtures.js'
import {rng, pick} from './support/random.js'

const MESSAGES = new Set(['invalid input', 'invalid stream', 'conflicting replay', 'ambiguous sequence',
  'invalid plan', 'invalid policy', 'unknown rule field', 'invalid rule', 'evaluation limit', 'invalid options',
  'invalid range', 'range limit', 'event inside missing range', 'check limit', 'output limit', 'invalid report',
  'invalid snapshot', 'snapshot version', 'snapshot stream mismatch', 'policy version mismatch',
  'policy digest mismatch', 'stale event', 'stale range'])

function outcome(run) {
  try {
    return {value: run()}
  } catch (error) {
    return {error}
  }
}

function randomInputs(random) {
  const event = () => {
    const roll = random()
    if (roll < 0.02) return pick(random, [null, undefined, 5, 'event', []])
    const valid = roll < 0.93
    return {
      id: valid ? pick(random, [1, 2, 3, 4, 5, 6, 'a', 'b']) : pick(random, [0, -1, '', ' ', 1.5]),
      stream: random() < 0.97 ? 's' : 'other',
      step: valid ? pick(random, ['test', 'review', 'change', 'deploy']) : pick(random, ['', 5, 'test']),
      seq: valid ? Math.floor(random() * 8) : pick(random, [-1, 1.5, '2', 3]),
      ...(random() < 0.2 ? {payload: 'metadata'} : {}),
    }
  }
  const goodRules = [
    {id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'},
    {id: 'release', before: 'deploy', require: ['test', 'review']},
    {id: 'once', before: 'deploy', require: ['review']},
    {id: 'approve', before: 'change', require: ['review'], reset: 'deploy'},
    {id: 'undef', before: 'deploy', require: ['test'], reset: undefined},
  ]
  const badRules = [
    {id: 'release', before: 'deploy', require: ['test', 'test']},
    {id: 'bad', before: 'deploy', require: ['deploy']},
    {id: 'bad', before: 'deploy', require: ['test'], reset: 'test'},
    {id: 'bad', before: 'deploy', require: ['test'], reset: 'deploy'},
    {id: 'bad', before: 'deploy', require: []},
    {id: '', before: 'deploy', require: ['test']},
    {id: 'typo', before: 'deploy', require: ['test'], resett: 'change'},
    null,
  ]
  const rule = () => (random() < 0.85 ? pick(random, goodRules) : pick(random, badRules))
  const length = Math.floor(random() * 7)
  const events = Array.from({length}, event)
  const policy = pick(random, [
    {scope: 's', complete: true, rules: Array.from({length: 1 + Math.floor(random() * 2)}, rule)},
    {scope: 's', complete: true, rules: Array.from({length: 1 + Math.floor(random() * 3)}, rule)},
    {scope: 's', complete: true, rules: [rule()]},
    {scope: 's', complete: false, rules: [rule()]},
    {scope: 's', complete: true, rules: [rule()], note: 'ignored by inspect'},
    {scope: '', complete: true, rules: [rule()]},
    {scope: 's', complete: 'yes', rules: [rule()]},
    {scope: 's', complete: true, rules: []},
    null,
  ])
  const options = pick(random, [
    {scope: 's', expected: ['test', 'review', 'deploy'], complete: true},
    {scope: 's', expected: ['review', 'test', 'change', 'deploy'], complete: true},
    {scope: 's', expected: ['test', 'deploy'], complete: false},
    {scope: 's', expected: ['deploy', 'test'], complete: false},
    {scope: 's', expected: ['test', 'test'], complete: true},
    {scope: 's', expected: [], complete: true},
    {scope: '', expected: ['test'], complete: true},
    {scope: 5, expected: ['test'], complete: true},
    {scope: 's', expected: ['test'], complete: 1},
    undefined,
  ])
  return {events, policy, options}
}

function assertSameAsBaseline(actual, expected) {
  if (expected.error) {
    assert(actual.error instanceof FlowError, 'the new code fails where 0.3.0 failed')
    if (!(expected.error instanceof TypeError)) assert.equal(actual.error.message, expected.error.message)
    else assert(MESSAGES.has(actual.error.message), 'a 0.3.0 TypeError becomes a fixed message')
  } else {
    assert.equal(actual.error, undefined)
    assert.deepEqual(actual.value, expected.value)
  }
}

const baselineReport = (events, policy) => ({...baseline.inspect(events, policy), historyFingerprint: expectedHistory(events)})

test('differential: inspect and discover equal 0.3.0 on random valid and invalid inputs', () => {
  const random = rng(42)
  let compared = 0
  for (let round = 0; round < 20000; round++) {
    const {events, policy, options} = randomInputs(random)
    assertSameAsBaseline(outcome(() => inspect(events, policy)), outcome(() => baselineReport(events, policy)))
    assertSameAsBaseline(outcome(() => discover(events, options)), outcome(() => baseline.discover(events, options)))
    compared += 2
  }
  for (const {input} of positive) assert.deepEqual(inspect(input.events, input.policy), baselineReport(input.events, input.policy))
  assert.equal(compared, 40000)
})

test('no API writes to deep-frozen inputs', () => {
  for (const {input} of positive) {
    const frozen = deepFrozenCopy(input)
    const before = JSON.stringify(frozen)
    const options = deepFrozenCopy({missing: input.missing ?? []})
    inspect(frozen.events, frozen.policy)
    discover(frozen.events, deepFrozenCopy({scope: frozen.policy.scope, expected: ['test', 'review'], complete: true}))
    inspectWindow(frozen.events, frozen.policy, options)
    normalizeRanges(options.missing)
    policyDigest(frozen.policy)
    const snapshot = deepFrozenCopy(JSON.parse(JSON.stringify(createSnapshot(frozen.policy))))
    const {report} = resumeInspect(snapshot, frozen.events, frozen.policy, options)
    encodeReport(deepFrozenCopy(JSON.parse(JSON.stringify(report))), {space: 2})
    encodedLength(frozen)
    assert.equal(JSON.stringify(frozen), before)
    assert.deepEqual(options, {missing: input.missing ?? []})
  }
  // Mutable inputs are not changed either, and results never alias them.
  const input = structuredClone(positive[0].input)
  const copy = structuredClone(input)
  const report = inspect(input.events, input.policy)
  assert.deepEqual(input, copy)
  report.checks[0].evidence.push({step: 'x', id: 'y'})
  report.untriggered.push('x')
  assert.deepEqual(input, copy)
  assert.deepEqual(inspect(input.events, input.policy).checks[0].evidence.length, 2)
})

test('a polluted Object.prototype cannot supply fields', () => {
  const events = [{id: 1, stream: 's', step: 'test', seq: 1}, {id: 2, stream: 's', step: 'change', seq: 2},
    {id: 3, stream: 's', step: 'deploy', seq: 3}]
  const policy = {scope: 's', complete: true, rules: [{id: 'r', before: 'deploy', require: ['test']}]}
  const clean = inspect(events, policy)
  const keys = ['reset', 'stream', 'step', 'complete', 'version', 'missing', 'maxChecks']
  const polluted = {reset: 'change', stream: 's', step: 'deploy', complete: true, version: 'evil',
    missing: [[0, 100]], maxChecks: 1}
  try {
    for (const key of keys) Object.defineProperty(Object.prototype, key, {value: polluted[key], configurable: true, writable: true})
    assert.equal(baseline.inspect(events, policy).checks[0].status, 'gap', '0.3.0 read the inherited reset')
    assert.deepEqual(inspect(events, policy), clean)
    assert.equal(inspectWindow(events, policy, {}).checks[0].status, 'observed')
    assert.equal(resumeInspect(createSnapshot(policy), events, policy).snapshot.policyVersion, null)
    assert.throws(() => inspect([{id: 9, seq: 9}], policy), {message: 'invalid stream'})
    assert.throws(() => inspect(events, {scope: 's', rules: policy.rules}), {message: 'invalid policy'})
  } finally {
    for (const key of keys) delete Object.prototype[key]
  }
  assert.equal(Object.prototype.reset, undefined)
})

test('errors never contain caller identifiers or source text', () => {
  const S = 'SECRET-7f3a'
  const ev = [{id: S, stream: S, step: S, seq: 1}]
  const rule = {id: S, before: `${S}-b`, require: [`${S}-r`], reset: `${S}-x`}
  const policy = {scope: S, complete: true, rules: [rule]}
  const snapshot = createSnapshot(policy)
  const calls = [
    () => inspect([{...ev[0], stream: `${S}-other`}], policy),
    () => inspect([...ev, {...ev[0], seq: 2}], policy),
    () => inspect([...ev, {...ev[0], id: `${S}-2`}], policy),
    () => inspect(ev, {...policy, rules: [{...rule, [S]: 1}]}),
    () => inspect(ev, {...policy, rules: [{...rule, require: [S, S]}]}),
    () => inspect(ev, {...policy, complete: S}),
    () => discover(ev, {scope: S, expected: [S, S], complete: true}),
    () => inspectWindow(ev, {...policy, [S]: 1}),
    () => inspectWindow(ev, policy, {missing: [[S, 2]]}),
    () => inspectWindow(ev, policy, {[S]: 1}),
    () => inspectWindow(ev, policy, {missing: [[1, 1]]}),
    () => normalizeRanges([[S]]),
    () => resumeInspect({...snapshot, stream: `${S}-other`}, [], policy),
    () => resumeInspect({...snapshot, policyDigest: S}, [], policy),
    () => resumeInspect({...snapshot, [S]: 1}, [], policy),
    () => resumeInspect(snapshot, [], {...policy, version: `${S}-v2`}),
    () => resumeInspect(resumeInspect(snapshot, [{...ev[0], seq: 5}], policy).snapshot, [{...ev[0], id: `${S}-3`, seq: 2}], policy),
    () => encodeReport({[S]: S}, {maxOutputBytes: 3}),
    () => encodeReport({[S]: 10n}),
    () => encodeReport({}, {[S]: 1}),
  ]
  for (const call of calls) {
    const {error} = outcome(call)
    assert(error instanceof FlowError, String(error))
    assert(MESSAGES.has(error.message))
    for (const text of [error.message, String(error.stack), JSON.stringify(error), String(error)])
      assert(!text.includes(S), text)
    assert.equal(error.cause, undefined)
  }
})

test('unexpected exceptions from hostile objects become a fixed message', () => {
  const S = 'SECRET-getter'
  const hostile = {get id() { throw new Error(S) }, stream: 's', step: 'deploy', seq: 1}
  const policy = {scope: 's', complete: true, rules: [{id: 'r', before: 'deploy', require: ['test']}]}
  const trap = new Proxy({}, {ownKeys() { throw new Error(S) }})
  const calls = [() => inspect([hostile], policy), () => discover([hostile], {scope: 's', expected: ['a'], complete: true}),
    () => inspect([], {...policy, rules: [trap]}), () => inspectWindow([hostile], policy),
    () => resumeInspect(createSnapshot(policy), [hostile], policy), () => encodeReport({get a() { throw new Error(S) }})]
  for (const call of calls) {
    const {error} = outcome(call)
    assert(error instanceof FlowError && MESSAGES.has(error.message) && !error.message.includes(S))
  }
})

test('sparse arrays are rejected instead of leaking undefined steps', () => {
  const sparse = ['test', , 'review'] // eslint-disable-line no-sparse-arrays
  const events = [{id: 1, stream: 's', step: 'deploy', seq: 1}]
  assert.throws(() => inspect(events, {scope: 's', complete: true, rules: [{id: 'r', before: 'deploy', require: sparse}]}),
    {message: 'invalid rule'})
  assert.throws(() => discover(events, {scope: 's', expected: sparse, complete: true}), {message: 'invalid plan'})
  // 0.3.0 accepted both and emitted undefined steps:
  assert(baseline.inspect(events, {scope: 's', complete: true, rules: [{id: 'r', before: 'deploy', require: sparse}]})
    .checks[0].missing.includes(undefined))
})

test('every failure is a FlowError with a stable code; messages cannot be forged', () => {
  const {error} = outcome(() => inspect(null, null))
  assert(error instanceof FlowError && error instanceof Error)
  assert.equal(error.name, 'FlowError')
  assert.equal(error.code, 'ERR_INVALID_POLICY')
  assert.throws(() => new FlowError('arbitrary text'), TypeError)
  assert.equal(new FlowError('stale event').code, 'ERR_STALE_EVENT')
})

// Define an inherited index on a prototype for the duration of one call. The outcome is checked
// after the prototype is restored, so assert itself never runs on a polluted prototype.
function withInherited(proto, index, value, run) {
  Object.defineProperty(proto, index, {value, configurable: true, writable: true})
  try {
    return outcome(run)
  } finally {
    delete proto[index]
  }
}

// An array of `length` that copies `items` and leaves `index` as a hole.
function holed(items, index, length = items.length) {
  const list = Array.from({length}, (_, i) => items[i])
  delete list[index]
  return list
}

test('a polluted prototype cannot fill holes in caller arrays', () => {
  const rule = {id: 'r', before: 'deploy', require: ['test']}
  const policy = {scope: 's', complete: true, rules: [rule]}
  const events = [{id: 1, stream: 's', step: 'test', seq: 1}, {id: 2, stream: 's', step: 'deploy', seq: 2}]
  const snapshot = JSON.parse(JSON.stringify(
    resumeInspect(createSnapshot(policy), events, policy, {missing: [[5, 6]]}).snapshot))
  const withSnapshot = change => {
    const copy = structuredClone(snapshot)
    change(copy)
    return () => resumeInspect(copy, [], policy)
  }
  // [inherited index, inherited value, call, message]: every call succeeds if the hole is filled.
  const cases = [
    [1, 'review', () => inspect(events, {...policy, rules: [{...rule, require: holed(['test'], 1, 2)}]}), 'invalid rule'],
    [1, 'review', () => inspectWindow(events, {...policy, rules: [{...rule, require: holed(['test'], 1, 2)}]}), 'invalid rule'],
    [1, 'review', () => createSnapshot({...policy, rules: [{...rule, require: holed(['test'], 1, 2)}]}), 'invalid rule'],
    [1, 'deploy', () => discover(events, {scope: 's', expected: holed(['test'], 1, 2), complete: true}), 'invalid plan'],
    [2, {id: 3, stream: 's', step: 'deploy', seq: 3}, () => inspect(holed(events, 2, 3), policy), 'invalid stream'],
    [2, {id: 3, stream: 's', step: 'deploy', seq: 3}, () => inspectWindow(holed(events, 2, 3), policy), 'invalid stream'],
    [0, {id: 1, stream: 's', step: 'test', seq: 1}, () => resumeInspect(createSnapshot(policy), holed(events, 0), policy), 'invalid stream'],
    [1, {id: 'x', before: 'deploy', require: ['review']}, () => inspect(events, {...policy, rules: holed([rule], 1, 2)}), 'invalid rule'],
    [1, [3, 3], () => normalizeRanges(holed([[1, 1]], 1, 2)), 'invalid range'],
    [1, [3, 3], () => inspectWindow(events, policy, {missing: holed([[5, 5]], 1, 2)}), 'invalid range'],
    [1, 4, () => normalizeRanges([holed([1], 1, 2)]), 'invalid range'],
    [0, snapshot.rules[0], withSnapshot(s => { s.rules = holed([], 0, 1) }), 'invalid snapshot'],
    [0, snapshot.rules[0].require[0], withSnapshot(s => { s.rules[0].require = holed([], 0, 1) }), 'invalid snapshot'],
    [0, [5, 6], withSnapshot(s => { s.coverage.missing = holed([], 0, 1) }), 'invalid snapshot'],
    [1, 6, withSnapshot(s => { s.coverage.missing = [holed([5], 1, 2)] }), 'invalid snapshot'],
  ]
  for (const proto of [Object.prototype, Array.prototype]) {
    for (const [index, value, call, message] of cases) {
      const {error} = withInherited(proto, index, value, call)
      assert(error instanceof FlowError, `${message}: the hole was filled from the prototype`)
      assert.equal(error.message, message)
    }
  }
  assert.equal(Object.hasOwn(Object.prototype, 0) || Object.hasOwn(Array.prototype, 0), false)
  // Without the pollution, the same holes are rejected the same way.
  for (const [, , call, message] of cases) assert.throws(call, {message})
  // The deliberate exception: encodeReport mirrors JSON.stringify, which reads an inherited element.
  const list = holed([1, 2, 3], 1)
  const mirrored = withInherited(Array.prototype, 1, 'inherited', () => [JSON.stringify(list), encodeReport(list)])
  assert.deepEqual(mirrored.value, ['[1,"inherited",3]', '[1,"inherited",3]'])
})

test('negative zero is normalized to 0 in every output', () => {
  const hasNegativeZero = value => {
    const stack = [value]
    while (stack.length) {
      const item = stack.pop()
      if (Object.is(item, -0)) return true
      if (item !== null && typeof item === 'object') stack.push(...Object.values(item))
    }
    return false
  }
  const rule = {id: 'r', before: 'deploy', require: ['test'], reset: 'change'}
  const policy = {scope: 's', complete: true, version: -0, rules: [rule]}
  const zero = {...policy, version: 0}
  const events = [{id: 1, stream: 's', step: 'test', seq: -0}, {id: 2, stream: 's', step: 'deploy', seq: 2}]
  const first = createSnapshot(policy)
  assert.equal(Object.is(first.policyVersion, 0), true)
  const resumed = resumeInspect(first, [events[0]], policy) // lastSeq, last.seq and a reference
  const outputs = [
    first, resumed, resumeInspect(resumed.snapshot, [events[1]], policy),
    inspectWindow([{...events[0], seq: 1}, events[1]], policy, {missing: [[-0, -0]]}),
    normalizeRanges([[-0, -0], [-0, 1]]),
  ]
  // Hand-edited snapshots: -0 in lastSeq, last.seq, a reference and a carried range.
  const stored = JSON.parse(JSON.stringify(resumeInspect(createSnapshot(zero), [events[0]], zero).snapshot))
  assert.equal(stored.lastSeq, 0)
  const edited = structuredClone(stored)
  edited.lastSeq = -0
  edited.last.seq = -0
  edited.rules[0].require[0].seq = -0
  edited.identity.entries[0][0] = -0
  outputs.push(resumeInspect(edited, [], zero), resumeInspect(edited, [events[1]], zero))
  const empty = JSON.parse(JSON.stringify(createSnapshot(zero)))
  outputs.push(resumeInspect({...empty, coverage: {...empty.coverage, missing: [[-0, -0]]},
    identity: {...empty.identity, limit: -0}}, [], zero))
  outputs.push(createSnapshot(zero, {maxIdentityEntries: -0}))
  for (const output of outputs) assert.equal(hasNegativeZero(output), false, JSON.stringify(output))
  assert.equal(policyDigest(policy), policyDigest(zero), 'the digest already treated -0 as 0')
  // The normalized snapshot still resumes, and a policy declared with -0 matches one declared with 0.
  assert.doesNotThrow(() => resumeInspect(resumed.snapshot, [], zero))
})
