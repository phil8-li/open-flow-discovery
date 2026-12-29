import test from 'node:test'
import {expectedHistory} from './support/history.js'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {inspect, inspectWindow, policyDigest, comparePolicies, createSnapshot, resumeInspect, LIMITS} from '../index.js'
import {openFlow, createMemoryStore, createMemoryAsyncIdentityIndex} from '../index.js'
import {collectQueryIds} from '../src/snapshot.js'
import {validate} from './support/schema-check.js'
import {deepFrozenCopy} from './support/fixtures.js'
import {reverseWindow, asRanges} from './support/reverse.js'
import {inspect as legacy} from './support/baseline-0.3.0.js'
import {pick, rng} from './support/random.js'

const release = {id: 'release', before: 'publish', require: ['test', 'review'], reset: ['reopen', 'edit']}
const shared = {scope: 's', complete: true, rules: [release,
  {id: 'once', before: 'publish', require: ['review']},
  {id: 'audit', before: 'edit', require: ['reopen'], reset: ['test', 'publish']},
  {id: 'other', before: 'publish', require: ['edit'], reset: ['reopen', 'test']}]}
const policy = reset => ({scope: 's', complete: true, rules: [{...release, reset}]})
const event = (step, seq, id = seq + 1) => ({stream: 's', step, seq, id})
const trace = steps => steps.map((step, seq) => event(step, seq))
const stored = value => JSON.parse(JSON.stringify(value))
const schema = JSON.parse(readFileSync(new URL('../schema/snapshot-v2.schema.json', import.meta.url)))

function withoutWindow({complete, checks, untriggered, historyFingerprint}) {
  return {complete, historyFingerprint, checks: checks.map(({hidden, ...check}) => check), untriggered}
}

test('multi-reset: every five-step word matches a reverse scan, including cross-rule roles', () => {
  const alphabet = ['test', 'review', 'edit', 'reopen', 'publish']
  for (let n = 0; n < 5 ** 5; n++) {
    const events = trace(alphabet.map((_, i) => alphabet[Math.floor(n / 5 ** i) % 5]))
    const actual = inspect([...events].reverse(), shared)
    assert.deepEqual(actual, withoutWindow(reverseWindow(events, shared)), `word ${n}`)
    // Independent cross-check: collapse the reset labels for the release rule alone in 0.3.
    const coalesced = events.map(e => e.step === 'reopen' ? {...e, step: 'edit'} : e)
    assert.deepEqual(inspect(events, policy(release.reset)), {...legacy(coalesced, policy('edit')), historyFingerprint: expectedHistory(events)}, `word ${n}`)
  }
})

test('multi-reset: independent missing-position interventions, replays and every snapshot cut', () => {
  const random = rng(5021)
  for (let round = 0; round < 180; round++) {
    const p = deepFrozenCopy({...shared, complete: random() > 0.2})
    const lost = []
    const events = []
    for (let seq = 0; seq < 10; seq++) {
      const step = pick(random, ['edit', 'reopen', 'test', 'review', 'publish', 'publish', 'other', null])
      if (step === null) lost.push(seq)
      else events.push(event(step, seq, seq % 2 ? String(seq) : seq + 1))
    }
    const missing = asRanges(lost)
    const expected = reverseWindow(events, p, missing)
    const collapsed = events.map(e => e.step === 'reopen' ? {...e, step: 'edit'} : e)
    assert.deepEqual(inspect(events, {...p, rules: [release]}),
      {...legacy(collapsed, {...policy('edit'), complete: p.complete}), historyFingerprint: expectedHistory(events)})
    const input = deepFrozenCopy([...events, ...events.slice(-1)].reverse())
    assert.deepEqual(inspectWindow(input, p, {missing}), expected, `round ${round}`)
    const whole = resumeInspect(createSnapshot(p), input, p, {missing})
    assert.deepEqual(whole.report, expected)
    assert(validate(schema, whole.snapshot))
    for (let cut = 0; cut <= events.length; cut++) {
      const first = resumeInspect(createSnapshot(p), events.slice(0, cut), p, {missing})
      const second = resumeInspect(stored(first.snapshot), events.slice(Math.max(0, cut - 1)), p, {missing})
      const label = `round ${round}, cut ${cut}`
      assert.deepEqual({...second.report, checks: [...first.report.checks, ...second.report.checks]}, expected, label)
      assert.deepEqual(second.snapshot, whole.snapshot, label)
    }
  }
})

test('multi-reset: canonical set digests, legacy singleton snapshots and policy differences', () => {
  const digest = text => 'sha256:' + createHash('sha256').update(text).digest('hex')
  const scalar = policy('edit')
  const singleton = policy(['edit'])
  const a = deepFrozenCopy(policy(['reopen', 'edit']))
  const b = policy(['edit', 'reopen'])
  const text = '{"complete":true,"rules":[{"before":"publish","id":"release","require":["test","review"],"reset":["edit","reopen"]}],"scope":"s","version":null}'
  assert.equal(policyDigest(a), digest(text))
  assert.equal(policyDigest(b), digest(text))
  assert.equal(policyDigest(singleton), digest(text.replace('["edit","reopen"]', '"edit"')))
  assert.equal(policyDigest(scalar), policyDigest(singleton))
  assert.equal(JSON.stringify(createSnapshot(singleton)), JSON.stringify(createSnapshot(scalar)))
  assert.equal(policyDigest(policy(['\ue000', '😀'])), digest(text.replace('["edit","reopen"]', '["😀","\ue000"]')))
  const events = trace(['test', 'review', 'reopen', 'publish'])
  const equivalent = comparePolicies(events, a, b)
  assert.equal(equivalent.samePolicy, true)
  assert.deepEqual(equivalent.rules.changed, [])
  const changed = comparePolicies(events, scalar, a)
  assert.deepEqual(changed.rules.changed, [{rule: 'release', fields: ['reset']}])
  assert.deepEqual(changed.checks.changed.map(c => [c.before.status, c.after.status]), [['observed', 'gap']])
  assert.throws(() => resumeInspect(createSnapshot(a), [], scalar), {code: 'ERR_POLICY_DIGEST'})
  assert.doesNotThrow(() => resumeInspect(createSnapshot(a), events, b))
})

test('multi-reset: keep both latest references at identity limit zero; deny inconsistent v2 snapshots', () => {
  const p = policy(release.reset)
  const events = trace(['edit', 'review', 'reopen', 'publish'])
  const {snapshot} = resumeInspect(createSnapshot(p, {maxIdentityEntries: 0}), events, p)
  const refs = [{id: 1, seq: 0, verified: true}, {id: 3, seq: 2, verified: true}]
  assert.deepEqual(snapshot.rules[0].resets, refs)
  assert.deepEqual(snapshot.rules[0].reset, refs[1])
  assert(Object.isFrozen(snapshot.rules[0].resets) && Object.isFrozen(snapshot.rules[0].resets[0]))
  assert.deepEqual(resumeInspect(stored(snapshot), [events[0]], p).report.checks, [])
  assert.throws(() => resumeInspect(stored(snapshot), [event('test', 5, 1)], p), {code: 'ERR_CONFLICTING_REPLAY'})
  assert(validate(schema, snapshot))
  const full = resumeInspect(createSnapshot(p), events, p).snapshot
  const corrupt = [s => delete s.resets, s => s.resets.pop(), s => s.resets.reverse(),
    s => { s.reset = s.resets[0] }, s => { s.resets[0] = null }, s => { s.resets[1].verified = false },
    s => { s.reset.step = 'reopen' }, s => { delete s.resets[0] }]
  for (const change of corrupt) {
    const copy = stored(full)
    change(copy.rules[0])
    assert.throws(() => resumeInspect(copy, [], p), {code: 'ERR_INVALID_SNAPSHOT'}, String(change))
  }
  const scalar = stored(createSnapshot(policy('edit')))
  scalar.rules[0].resets = [null, null]
  assert.throws(() => resumeInspect(scalar, [], policy('edit')), {code: 'ERR_INVALID_SNAPSHOT'})
  const v1 = {...stored(createSnapshot(p)), snapshotVersion: 1, coverage: {missing: []}}
  delete v1.identity
  delete v1.rules[0].resets
  assert.throws(() => resumeInspect(v1, [], p), {code: 'ERR_INVALID_SNAPSHOT'})
})

test('multi-reset: only the effective reset can taint a check and its role names the real step', () => {
  const p = policy(release.reset)
  const first = resumeInspect(createSnapshot(p, {maxIdentityEntries: 0}), [event('note', 0, 10), event('edit', 1, 11)], p)
  const run = more => resumeInspect(stored(first.snapshot), [...more, event('test', 5, 20), event('review', 6, 21),
    event('publish', 7, 22)], p).report.checks[0]
  assert.deepEqual(run([event('reopen', 3, 1)]).identity.unverified, [{role: 'reset', step: 'reopen', id: 1}])
  assert.equal(run([event('reopen', 3, 1), event('edit', 4, 15)]).status, 'observed')
})

test('multi-reset: all cuts with a zero-length identity window retain non-winning reset steps', () => {
  const events = trace(['edit', 'reopen', 'test', 'publish', 'review', 'publish', 'edit'])
  const p = policy(release.reset)
  const expected = reverseWindow(events, p)
  for (let mask = 0; mask < 2 ** (events.length - 1); mask++) {
    let snapshot = createSnapshot(p, {maxIdentityEntries: 0})
    const checks = []
    let start = 0
    for (let i = 1; i <= events.length; i++) {
      if (i < events.length && !(mask & (1 << (i - 1)))) continue
      const fullPrefix = snapshot.identity.forgotten === null
      const next = resumeInspect(stored(snapshot), events.slice(start, i), p)
      snapshot = next.snapshot
      checks.push(...next.report.checks)
      start = i
      const {historyFingerprint, ...result} = reverseWindow(events.slice(0, i), p)
      assert.deepEqual({...next.report, checks}, fullPrefix ? {...result, historyFingerprint} : result)
    }
    assert.deepEqual(checks, expected.checks)
  }
})

test('multi-reset: attaching an async identity index queries the older held reset too', async () => {
  const options = {policy: policy(release.reset), store: createMemoryStore(), maxIdentityEntries: 0, checkpointEvery: 1}
  const events = trace(['edit', 'reopen', 'test', 'review'])
  const {snapshot} = resumeInspect(createSnapshot(options.policy, {maxIdentityEntries: 0}), events, options.policy)
  assert.deepEqual(collectQueryIds(snapshot, [[4, 5, 'publish']]).sort(), [1, 2, 3, 4, 5])
  await (await openFlow(options)).append(events)
  const backing = createMemoryAsyncIdentityIndex()
  const requests = []
  const asyncIdentityIndex = {
    getMany(stream, ids) { requests.push([...ids]); return backing.getMany(stream, ids) },
    commit(stream, entries) { return backing.commit(stream, entries) },
  }
  const flow = await openFlow({...options, asyncIdentityIndex})
  const next = await flow.append([event('publish', 4)])
  assert.deepEqual(next.report.checks, reverseWindow([...events, event('publish', 4)], options.policy).checks)
  assert(requests.some(ids => ids.includes(1)), 'edit must be checked when attaching the index')
})

test('multi-reset: invalid lists, overlaps and inherited entries are rejected, not silently ignored', () => {
  for (const reset of [[], null, {}, [''], ['x', ' '], ['x', null], ['x', 3], [['x']], ['x', 'x'],
    ['x', 'publish'], ['review', 'x'], ['x', 'test'], ['edit', , 'reopen']]) {
    const p = policy(reset)
    for (const call of [() => inspect([], p), () => inspectWindow([], p), () => policyDigest(p), () => createSnapshot(p)])
      assert.throws(call, {name: 'FlowError', message: 'invalid rule'})
  }
  const holes = ['edit', , 'reopen']
  Object.setPrototypeOf(holes, Object.assign(Object.create(Array.prototype), {1: 'inherited'}))
  assert.throws(() => inspect([], policy(holes)), {message: 'invalid rule'})
})

test('multi-reset: extra reset lookups count towards the evaluation ceiling', () => {
  const p = policy(['edit', 'reopen', 'revert']) // two requirements, two additional resets
  const at = trace(Array(LIMITS.maxEvaluations / 4).fill('publish'))
  assert.equal(inspectWindow(at, p).checks.length, at.length)
  const over = [...at, event('publish', at.length)]
  assert.throws(() => inspectWindow(over, p), {message: 'evaluation limit'})
  assert.throws(() => inspect(over, p), {message: 'evaluation limit'})
})
