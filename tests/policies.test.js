// FL-12: policy versions on the same history, rollback, and refusal of incompatible state.
import test from 'node:test'
import assert from 'node:assert/strict'
import {comparePolicies, createSnapshot, inspectWindow, policyDigest, resumeInspect, rollbackTo} from '../index.js'
import {rng, pick, randomWindow, POLICIES} from './support/random.js'

const plain = value => JSON.parse(JSON.stringify(value))
const v1 = {scope: 'doc', version: 1, complete: true, rules: [
  {id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit'},
  {id: 'legal', before: 'publish', require: ['legal']}]}
const v2 = {scope: 'doc', version: 2, complete: true, rules: [
  {id: 'publish-check', before: 'publish', require: ['review', 'test'], reset: 'edit'},
  {id: 'archive', before: 'archive', require: ['publish']}]}
const events = ['review', 'publish', 'test', 'publish', 'edit', 'review', 'test', 'publish', 'archive']
  .map((step, i) => ({id: `e${i + 1}`, stream: 'doc', step, seq: i + 1}))

test('FL-12: two versions on one history list every changed outcome, by rule and trigger', () => {
  const diff = plain(comparePolicies(events, v1, v2))
  assert.equal(diff.samePolicy, false)
  assert.deepEqual([diff.before.version, diff.after.version, diff.before.digest], [1, 2, policyDigest(v1)])
  assert.deepEqual(diff.rules, {added: ['archive'], removed: ['legal'], changed: [{rule: 'publish-check', fields: ['require']}], reordered: false})
  // publish-check: e2 lost its pass (no test yet), e4 and e8 pass with one more witness.
  assert.deepEqual(diff.checks.changed.map(c => [c.rule, c.trigger, c.statusChanged, c.before.status, c.after.status]), [
    ['publish-check', 'e2', true, 'observed', 'gap'], ['publish-check', 'e4', false, 'observed', 'observed'],
    ['publish-check', 'e8', false, 'observed', 'observed']])
  assert.deepEqual(diff.checks.added.map(c => [c.rule, c.trigger, c.status]), [['archive', 'e9', 'observed']])
  assert.deepEqual(diff.checks.removed.map(c => [c.rule, c.trigger, c.status]), [['legal', 'e2', 'gap'], ['legal', 'e4', 'gap'], ['legal', 'e8', 'gap']])
  assert.deepEqual([diff.before.counts, diff.after.counts], [{observed: 3, gap: 3, unknown: 0}, {observed: 3, gap: 1, unknown: 0}])
  // The same version on both sides has no difference. A new label alone changes no outcome.
  const none = comparePolicies(events, v1, v1)
  assert.deepEqual([none.samePolicy, none.checks.unchanged, none.checks.changed.length], [true, 6, 0])
  const relabeled = comparePolicies(events, v1, {...v1, version: 3})
  assert.deepEqual([relabeled.samePolicy, relabeled.checks.unchanged], [false, 6])
  // A change that no rule shows is named: completeness, and the order of the rules.
  const partial = comparePolicies(events, v1, {...v1, complete: false})
  assert.deepEqual([partial.samePolicy, partial.before.complete, partial.after.complete, partial.rules.changed.length], [false, true, false, 0])
  const reordered = comparePolicies(events, v1, {...v1, rules: [...v1.rules].reverse()})
  assert.deepEqual([reordered.samePolicy, reordered.rules.reordered, reordered.checks.unchanged], [false, true, 6])
  // Missing coverage applies to both sides.
  const gap = comparePolicies(events.filter(x => x.seq !== 5), v1, v2, {missing: [[5, 5]]})
  assert.deepEqual(plain(gap.coverage), {missing: [[5, 5]]})
  assert(gap.checks.changed.every(c => c.before.hidden === null || c.after.status === 'unknown'))
  assert(Object.isFrozen(gap.checks.changed) && Object.isFrozen(gap.after.counts))
})

test('policies of different scopes are not comparable, and invalid input fails as inspectWindow does', () => {
  assert.throws(() => comparePolicies(events, v1, {...v2, scope: 'other'}), {message: 'policy scope mismatch', code: 'ERR_POLICY_SCOPE'})
  assert.throws(() => comparePolicies(events, v1, {...v2, rules: []}), {message: 'invalid policy'})
  assert.throws(() => comparePolicies([...events, {...events[0], seq: 99}], v1, v2), {message: 'conflicting replay'})
  assert.throws(() => comparePolicies(events, v1, v2, {maxChecks: 1}), {message: 'check limit'})
  assert.throws(() => comparePolicies(events, v1, v2, {extra: 1}), {message: 'invalid options'})
})

test('property: a comparison accounts for every check of both sides exactly once', () => {
  const random = rng(12)
  for (let round = 0; round < 1500; round++) {
    const {events: list, missing} = randomWindow(random, {length: 10})
    const [before, after] = [pick(random, POLICIES), pick(random, POLICIES)]
    const {checks, before: a, after: b} = comparePolicies(list, before, after, {missing})
    const old = plain(inspectWindow(list, before, {missing}).checks)
    const next = plain(inspectWindow(list, after, {missing}).checks)
    const sort = items => plain(items).map(item => JSON.stringify(item)).sort()
    const same = next.filter(c => old.some(o => JSON.stringify(o) === JSON.stringify(c)))
    assert.equal(checks.unchanged, same.length)
    assert.deepEqual(sort([...same, ...checks.changed.map(c => c.before), ...checks.removed]), sort(old))
    assert.deepEqual(sort([...same, ...checks.changed.map(c => c.after), ...checks.added]), sort(next))
    assert.equal(a.counts.observed + a.counts.gap + a.counts.unknown, old.length)
    assert.equal(b.counts.observed, next.filter(c => c.status === 'observed').length)
  }
})

test('rollback continues from the latest state of that policy and refuses every other state', () => {
  const at = (policy, count) => plain(resumeInspect(createSnapshot(policy), events.slice(0, count), policy).snapshot)
  const damaged = {...at(v1, 5), lastSeq: 3}
  const history = [at(v1, 2), at(v1, 4), at(v2, 8), damaged, null, at({...v1, scope: 'other'}, 0), at({...v1, version: 9}, 6), at({...v1, complete: false}, 7)]
  const back = rollbackTo(v1, history)
  assert.deepEqual([back.index, back.replayFrom, back.certain], [1, 5, true])
  assert.deepEqual(plain(back.refused), [
    {index: 2, code: 'ERR_POLICY_VERSION'}, {index: 3, code: 'ERR_INVALID_SNAPSHOT'}, {index: 4, code: 'ERR_INVALID_SNAPSHOT'},
    {index: 5, code: 'ERR_SNAPSHOT_STREAM'}, {index: 6, code: 'ERR_POLICY_VERSION'}, {index: 7, code: 'ERR_POLICY_DIGEST'}])
  // Replaying from there gives the state and the checks of a run that never left the policy.
  const resumed = resumeInspect(back.snapshot, events.filter(x => x.seq >= back.replayFrom), v1)
  assert.deepEqual(plain(resumed.snapshot), at(v1, 9))
  assert.deepEqual(plain(rollbackTo(v1, [at(v1, 0)])).replayFrom, 0)
  // Of two states at the same event, the one with certain ids.
  const v1of = policy => ({...at(policy, 4), snapshotVersion: 1})
  const doubtful = v1of(v1)
  doubtful.coverage = {missing: []}
  delete doubtful.identity
  for (const ref of doubtful.rules.flatMap(r => [r.trigger, r.reset, ...r.require])) if (ref) delete ref.verified
  assert.deepEqual([rollbackTo(v1, [doubtful, at(v1, 4)]).index, rollbackTo(v1, [at(v1, 4), doubtful]).index, rollbackTo(v1, [doubtful]).certain], [1, 0, false])
  // Found in the audit: after the highest sequence number there is nothing to replay, not an unsafe one.
  const end = resumeInspect(createSnapshot(v1), [{id: 'last', stream: 'doc', step: 'edit', seq: Number.MAX_SAFE_INTEGER}], v1).snapshot
  assert.equal(rollbackTo(v1, [end]).replayFrom, null)
  for (const none of [[], [at(v2, 8)], [undefined]])
    assert.throws(() => rollbackTo(v1, none), {message: 'no compatible snapshot', code: 'ERR_NO_COMPATIBLE_SNAPSHOT'})
  assert.throws(() => rollbackTo(v1, 'x'), {message: 'invalid snapshot'})
  assert.throws(() => rollbackTo({...v1, rules: null}, history), {message: 'invalid policy'})
})
