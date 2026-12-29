// FL-05 coverage intervals: inspectWindow and normalizeRanges.
import test from 'node:test'
import {expectedHistory} from './support/history.js'
import assert from 'node:assert/strict'
import {createSnapshot, inspect, inspectWindow, normalizeRanges, policyDigest, resumeInspect, LIMITS} from '../index.js'
import {positive, negative, windowOptions, deepFrozenCopy} from './support/fixtures.js'
import {windowOracle} from './support/oracle.js'
import {rng, randomWindow} from './support/random.js'

const plain = value => JSON.parse(JSON.stringify(value))
const B = 'build-7'
const release = {scope: B, complete: true,
  rules: [{id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'}]}
const ev = steps => steps.flatMap((step, i) => (step ? [{id: i + 1, stream: B, step, seq: i + 1}] : []))
const statuses = report => report.checks.map(c => [c.trigger, c.status])

test('FL-05 regression: inspect cannot express lost sequences, inspectWindow can', () => {
  // Sequences 4 and 5 are lost. With only a boolean, the caller must either claim full coverage
  // (deployment 6 wrongly observed) or none (deployment 10 wrongly unknown).
  const events = ev(['review', 'test', 'deploy', null, null, 'deploy', 'change', 'review', 'test', 'deploy'])
  assert.deepEqual(statuses(inspect(events, release)), [[3, 'observed'], [6, 'observed'], [10, 'observed']])
  assert.deepEqual(statuses(inspect(events, {...release, complete: false})),
    [[3, 'unknown'], [6, 'unknown'], [10, 'unknown']])
  const report = inspectWindow(events, release, {missing: [[4, 5]]})
  assert.deepEqual(statuses(report), [[3, 'observed'], [6, 'unknown'], [10, 'observed']])
  assert.deepEqual(plain(report.checks[1].hidden), [4, 5])
  assert.deepEqual(plain(report.coverage), {missing: [[4, 5]]})
})

test('FL-05 positive fixtures match their hand-computed reports', () => {
  assert(positive.length >= 16)
  for (const fixture of positive) {
    const report = inspectWindow(fixture.input.events, fixture.input.policy, windowOptions(fixture.input))
    assert.deepEqual(plain(report), {...fixture.window, historyFingerprint: expectedHistory(fixture.input.events)}, fixture.name)
  }
})

test('FL-05 negative fixtures fail with their documented message', () => {
  assert(negative.length >= 14)
  for (const fixture of negative)
    assert.throws(() => inspectWindow(fixture.input.events, fixture.input.policy, windowOptions(fixture.input)),
      {name: 'FlowError', message: fixture.error}, fixture.name)
})

test('a gap that could hide a reset forces unknown; an explicit reset restores the new cycle only', () => {
  // gap [4,5]; deployment 6 unknown; change 7 starts a new, fully covered cycle.
  const events = ev(['review', 'test', 'deploy', null, null, 'deploy', 'change', 'test', 'deploy', 'review', 'deploy'])
  const report = inspectWindow(events, release, {missing: [[4, 5]]})
  assert.deepEqual(statuses(report), [[3, 'observed'], [6, 'unknown'], [9, 'gap'], [11, 'observed']])
  // The confirmed gap at 9: the cycle (7, 9) is fully covered and holds no review.
  assert.deepEqual(plain(report.checks[2]), {rule: 'release', trigger: 9, reset: 7,
    evidence: [{step: 'test', id: 8}], missing: ['review'], status: 'gap', hidden: null})
  // One fresh piece of evidence is not enough when the other predates the gap.
  const partial = inspectWindow(ev(['review', 'test', 'deploy', null, 'test', 'deploy']), release, {missing: [[4, 4]]})
  assert.deepEqual(statuses(partial), [[3, 'observed'], [6, 'unknown']])
})

test('reset after the last checkpoint: untriggered with full coverage, undetermined with a later gap', () => {
  const events = ev(['review', 'test', 'deploy', 'change'])
  const full = inspectWindow(events, release, {missing: []})
  assert.deepEqual([full.untriggered, full.undetermined].map(plain), [['release'], []])
  assert.equal(full.checks[0].status, 'observed')
  const gapBefore = inspectWindow(events, release, {missing: [[0, 0]]})
  assert.deepEqual([gapBefore.untriggered, gapBefore.undetermined].map(plain), [['release'], []])
  const gapAfter = inspectWindow(events, release, {missing: [[5, 5]]})
  assert.deepEqual([gapAfter.untriggered, gapAfter.undetermined].map(plain), [[], ['release']])
  assert.equal(gapAfter.checks[0].status, 'observed', 'the historical check is kept')
  // A rule without a reset can never return to pending once triggered.
  const noReset = {...release, rules: [{id: 'once', before: 'deploy', require: ['review']}]}
  const kept = inspectWindow(events, noReset, {missing: [[5, 9]]})
  assert.deepEqual([kept.untriggered, kept.undetermined].map(plain), [[], []])
})

test('adjacent, overlapping, nested and duplicate ranges merge deterministically', () => {
  const cases = [
    [[[4, 5], [6, 7]], [[4, 7]]],
    [[[4, 6], [5, 9]], [[4, 9]]],
    [[[1, 10], [3, 4]], [[1, 10]]],
    [[[2, 2], [2, 2]], [[2, 2]]],
    [[[8, 9], [1, 2], [4, 4]], [[1, 2], [4, 4], [8, 9]]],
    [[[0, 0], [1, 1], [3, 3]], [[0, 1], [3, 3]]],
    [[[Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER], [5, Number.MAX_SAFE_INTEGER - 2]],
      [[5, Number.MAX_SAFE_INTEGER]]],
    [[[-0, 0]], [[0, 0]]],
    [[], []],
  ]
  for (const [input, expected] of cases) {
    assert.deepEqual(plain(normalizeRanges(input)), expected)
    assert.deepEqual(plain(normalizeRanges([...input].reverse())), expected, 'order does not matter')
    assert(Object.is(normalizeRanges(input)[0]?.[0] ?? 0, expected[0]?.[0] ?? 0))
  }
  assert(Object.isFrozen(normalizeRanges([[1, 2]])) && Object.isFrozen(normalizeRanges([[1, 2]])[0]))
})

test('property: normalizeRanges equals a brute-force set of sequence numbers', () => {
  const random = rng(5)
  for (let round = 0; round < 3000; round++) {
    const input = Array.from({length: Math.floor(random() * 6)}, () => {
      const start = Math.floor(random() * 30)
      return [start, start + Math.floor(random() * 5)]
    })
    const set = new Set(input.flatMap(([s, e]) => Array.from({length: e - s + 1}, (_, i) => s + i)))
    const output = normalizeRanges(input)
    const expanded = output.flatMap(([s, e]) => Array.from({length: e - s + 1}, (_, i) => s + i))
    assert.deepEqual(expanded, [...set].sort((a, b) => a - b))
    for (let i = 1; i < output.length; i++) assert(output[i][0] > output[i - 1][1] + 1, 'canonical')
  }
})

test('invalid ranges and options are rejected before any result', () => {
  const events = ev(['review', 'test', 'deploy'])
  const badRanges = [null, 'x', {}, 5, [1, 2], [[NaN, 1]], [[1, Infinity]], [[2 ** 53, 2 ** 53]], [['1', 2]],
    [[null, 1]], [[1, null]], [[, 1]], [[1, 1], [2]], [[1, 2, 3]], [[5, 4]], [[-1, 0]], [[0.5, 1]],
    [{0: 1, 1: 2, length: 2}]]
  for (const missing of badRanges) {
    assert.throws(() => inspectWindow(events, release, {missing}), {message: 'invalid range'})
    assert.throws(() => normalizeRanges(missing), {message: 'invalid range'})
  }
  assert.throws(() => normalizeRanges(undefined), {message: 'invalid range'})
  const tooMany = Array.from({length: LIMITS.maxRanges + 1}, (_, i) => [10 + 2 * i, 10 + 2 * i])
  assert.throws(() => inspectWindow(events, release, {missing: tooMany}), {message: 'range limit'})
  for (const options of [null, [], 'x', {mising: []}, {maxChecks: 0}, {maxChecks: 1.5}, {maxChecks: '5'}])
    assert.throws(() => inspectWindow(events, release, options), {message: 'invalid options'})
  for (const policy of [{...release, extra: 1}, {...release, version: ''}, {...release, version: -1},
    {...release, version: {}}, {...release, complete: 'yes'}])
    assert.throws(() => inspectWindow(events, policy), {message: 'invalid policy'})
  assert.throws(() => inspectWindow(events, {...release, scope: ' '}), {message: 'invalid stream'})
  assert.doesNotThrow(() => inspectWindow(events, {...release, version: 'r2'}))
  assert.doesNotThrow(() => inspectWindow(events, {...release, version: 3}, {missing: undefined, maxChecks: undefined}))
})

test('an observed event inside a declared missing range is rejected at every position', () => {
  const events = ev(['review', 'test', 'deploy', 'change', 'test', 'deploy'])
  for (const missing of [[[1, 1]], [[0, 1]], [[6, 9]], [[3, 4]], [[2, 5]], [[0, 100]], [[7, 8], [4, 4]]])
    assert.throws(() => inspectWindow(events, release, {missing}), {message: 'event inside missing range'})
  assert.doesNotThrow(() => inspectWindow(events, release, {missing: [[0, 0], [7, 8]]}))
})

test('without ranges, inspectWindow equals inspect on every fixture and random history', () => {
  const strip = report => ({historyFingerprint: report.historyFingerprint, complete: report.complete, untriggered: plain(report.untriggered),
    checks: report.checks.map(({hidden, ...check}) => (assert.equal(hidden, null), plain(check)))})
  for (const {input} of positive) {
    const {events, policy} = input
    assert.deepEqual(strip(inspectWindow(events, policy)), inspect(events, policy))
    assert.deepEqual(plain(inspectWindow(events, policy).undetermined), [])
  }
  const random = rng(11)
  for (let round = 0; round < 1500; round++) {
    const {events, policy} = randomWindow(random)
    assert.deepEqual(strip(inspectWindow(events, policy, {missing: []})), inspect(events, policy))
  }
})

test('oracle: statuses, hidden ranges and pending rules match every completion of the gaps', () => {
  const check = (events, policy, missing, label) => {
    const expected = windowOracle(events, policy, missing)
    const report = inspectWindow(events, policy, {missing})
    assert.equal(report.checks.length, expected.checks.length, label)
    report.checks.forEach((actual, i) => {
      const truth = expected.checks[i]
      assert.equal(actual.status, truth.status, label)
      assert.equal(actual.hidden === null, truth.determinate, label)
      assert.deepEqual(plain({...actual, hidden: undefined, status: undefined}),
        plain({...truth, determinate: undefined, status: undefined}), label)
    })
    assert.deepEqual(plain(report.untriggered), expected.untriggered, label)
    assert.deepEqual(plain(report.undetermined), expected.undetermined, label)
    return expected.worlds
  }
  let worlds = 0
  for (const {name, input} of positive) worlds += check(input.events, input.policy, input.missing ?? [], name)
  const random = rng(2026)
  for (let round = 0; round < 4000; round++) {
    const {events, policy, missing} = randomWindow(random, {length: 10, maxHidden: 4})
    worlds += check(events, policy, missing, `random case ${round}`)
  }
  assert(worlds > 100000, 'the oracle explored many completed histories')
})

test('maxChecks fails the call before a larger report exists', () => {
  const events = ev(['review', 'test', 'deploy', 'deploy', 'deploy'])
  assert.equal(inspectWindow(events, release, {maxChecks: 3}).checks.length, 3)
  assert.throws(() => inspectWindow(events, release, {maxChecks: 2}), {name: 'FlowError', message: 'check limit', code: 'ERR_CHECK_LIMIT'})
})

test('inspectWindow output is deeply frozen and frozen inputs are accepted unchanged', () => {
  for (const {input} of positive) {
    const frozen = deepFrozenCopy(input)
    const before = JSON.stringify(frozen)
    const report = inspectWindow(frozen.events, frozen.policy, windowOptions(frozen))
    assert.equal(JSON.stringify(frozen), before)
    const stack = [report]
    while (stack.length) {
      const item = stack.pop()
      if (item !== null && typeof item === 'object') {
        assert(Object.isFrozen(item))
        stack.push(...Object.values(item))
      }
    }
  }
  assert.throws(() => inspectWindow(ev(['deploy']), release).checks.push({}), TypeError)
})

test('the range limit counts the declared ranges before merging, and the merged result too', () => {
  // Documented contract: at most LIMITS.maxRanges declared ranges per list, even when they merge.
  const duplicates = n => Array.from({length: n}, () => [1, 1])
  assert.deepEqual(plain(normalizeRanges(duplicates(LIMITS.maxRanges))), [[1, 1]])
  assert.throws(() => normalizeRanges(duplicates(LIMITS.maxRanges + 1)), {message: 'range limit', code: 'ERR_RANGE_LIMIT'})
  assert.throws(() => inspectWindow([], release, {missing: duplicates(LIMITS.maxRanges + 1)}), {message: 'range limit'})
  assert.throws(() => resumeInspect(createSnapshot(release), [], release, {missing: duplicates(LIMITS.maxRanges + 1)}),
    {message: 'range limit'})
  // A resume also bounds the union of carried and declared ranges.
  const spaced = Array.from({length: LIMITS.maxRanges}, (_, i) => [2 * i, 2 * i])
  const full = resumeInspect(createSnapshot(release), [], release, {missing: spaced})
  assert.equal(full.snapshot.coverage.missing.length, LIMITS.maxRanges)
  assert.throws(() => resumeInspect(full.snapshot, [], release, {missing: [[2 * LIMITS.maxRanges + 5, 2 * LIMITS.maxRanges + 5]]}),
    {message: 'range limit'})
})

test('strict policy validation reports rule errors before a blank scope, as inspect does', () => {
  const blank = {...release, scope: ' '}
  const cases = [
    [{...blank, rules: [{...release.rules[0], badField: 1}]}, 'unknown rule field'],
    [{...blank, rules: [{...release.rules[0], require: []}]}, 'invalid rule'],
    [{...blank, rules: [null]}, 'invalid rule'],
    [{...blank, version: ''}, 'invalid policy'],
    [{...blank, extra: 1}, 'invalid policy'],
    [blank, 'invalid stream'],
  ]
  for (const [policy, message] of cases) {
    if (!Object.hasOwn(policy, 'version') && !Object.hasOwn(policy, 'extra'))
      assert.throws(() => inspect([], policy), {message}, `inspect: ${message}`)
    for (const call of [() => inspectWindow([], policy), () => createSnapshot(policy), () => policyDigest(policy),
      () => resumeInspect(createSnapshot(release), [], policy)])
      assert.throws(call, {message}, message)
  }
})

test('maxChecks above LIMITS.maxChecks is rejected, as the CLI flag is', () => {
  const events = ev(['review', 'test', 'deploy'])
  for (const maxChecks of [LIMITS.maxChecks + 1, Number.MAX_SAFE_INTEGER, Infinity]) {
    assert.throws(() => inspectWindow(events, release, {maxChecks}), {message: 'invalid options', code: 'ERR_INVALID_OPTIONS'})
    assert.throws(() => resumeInspect(createSnapshot(release), events, release, {maxChecks}), {message: 'invalid options'})
  }
  assert.equal(inspectWindow(events, release, {maxChecks: LIMITS.maxChecks}).checks.length, 1)
  assert.equal(resumeInspect(createSnapshot(release), events, release, {maxChecks: 1}).report.checks.length, 1)
})
