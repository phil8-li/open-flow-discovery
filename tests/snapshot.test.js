// FL-07 incremental replay: createSnapshot and resumeInspect. FL-08 replaced snapshot v1 with v2;
// the identity window and range compaction have their own tests in identity.test.js.
import test from 'node:test'
import {expectedHistory} from './support/history.js'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createSnapshot, inspectWindow, policyDigest, resumeInspect, LIMITS, SNAPSHOT_VERSION} from '../index.js'
import {positive, negative, readFixture, sortedWithReplays, deepFrozenCopy} from './support/fixtures.js'
import {validate} from './support/schema-check.js'
import {rng, pick, randomWindow, withReplays, STEPS} from './support/random.js'

const readSchema = version => JSON.parse(readFileSync(new URL(`../schema/snapshot-v${version}.schema.json`, import.meta.url), 'utf8'))
const schemaV1 = readSchema(1)
const schema = readSchema(2)
const plain = value => JSON.parse(JSON.stringify(value))
const text = value => JSON.parse(JSON.stringify(value)) // a snapshot stored as text and read back
const fixture = name => positive.find(f => f.name === name)

// Declare each range in chunk 0 ('eager'), in the latest chunk allowed ('lazy': the chunk holding
// the first event after the range, else the last chunk), or eagerly and again in every chunk
// ('repeat', an idempotent re-declaration).
function rangesFor(chunkIndex, bounds, events, missing, mode) {
  if (mode === 'eager') return chunkIndex === 0 ? missing : []
  if (mode === 'repeat') return missing
  const last = bounds.length - 2
  return missing.filter(([, end]) => {
    const first = events.findIndex(e => e.seq > end)
    const owner = first < 0 ? last : bounds.findIndex((b, k) => k < last + 1 && first >= b && first < bounds[k + 1])
    return owner === chunkIndex
  })
}

function replay(events, policy, missing, cuts, mode) {
  const bounds = [0, ...cuts, events.length]
  let snapshot = createSnapshot(policy)
  const checks = []
  let report
  for (let k = 0; k < bounds.length - 1; k++) {
    const chunk = events.slice(bounds[k], bounds[k + 1])
    const result = resumeInspect(snapshot, chunk, policy, {missing: rangesFor(k, bounds, events, missing, mode)})
    checks.push(...result.report.checks)
    report = result.report
    snapshot = text(result.snapshot)
    assert(validate(schema, snapshot), 'every snapshot conforms to the published schema')
  }
  return {checks: plain(checks), report: plain(report), snapshot}
}

function assertSplitEqualsBatch(events, policy, missing, label) {
  const batch = plain(inspectWindow(events, policy, {missing}))
  const whole = plain(resumeInspect(createSnapshot(policy), events, policy, {missing}))
  assert.deepEqual(whole.report, batch, `${label}: one resume equals the batch`)
  const sorted = sortedWithReplays(events)
  let runs = 0
  const compare = (cuts, mode) => {
    const {checks, report, snapshot} = replay(sorted, policy, missing, cuts, mode)
    const where = `${label} cuts=${cuts} ranges=${mode}`
    assert.deepEqual(checks, batch.checks, where)
    assert.deepEqual(report.untriggered, batch.untriggered, where)
    assert.deepEqual(report.undetermined, batch.undetermined, where)
    assert.deepEqual(report.coverage, batch.coverage, where)
    assert.equal(report.complete, batch.complete, where)
    assert.deepEqual(snapshot, whole.snapshot, `${where}: the snapshot does not depend on the split`)
    runs++
  }
  for (const mode of ['eager', 'lazy', 'repeat'])
    for (let i = 0; i <= sorted.length; i++) {
      compare([i], mode)
      for (let j = i; j <= sorted.length; j++) compare([i, j], mode)
    }
  return runs
}

test('FL-07 acceptance: every fixture split at every boundary equals the batch report', () => {
  let runs = 0
  for (const f of positive) runs += assertSplitEqualsBatch(f.input.events, f.input.policy, f.input.missing ?? [], f.name)
  assert(runs > 1500, `ran ${runs} split replays`)
})

test('streaming one event at a time through a stored text snapshot equals the batch report', () => {
  for (const f of positive) {
    const {events, policy} = f.input
    const missing = f.input.missing ?? []
    const sorted = sortedWithReplays(events)
    const cuts = sorted.map((_, i) => i).slice(1)
    for (const mode of ['eager', 'lazy']) {
      const {checks, report} = replay(sorted, policy, missing, cuts, mode)
      assert.deepEqual({...report, checks}, {...f.window, historyFingerprint: expectedHistory(events)}, f.name)
    }
  }
})

test('property: random histories with replays and gaps equal the batch at every split', () => {
  const random = rng(77)
  let cases = 0
  for (let round = 0; round < 400; round++) {
    const {events, policy, missing} = randomWindow(random, {length: 9, maxHidden: 3})
    assertSplitEqualsBatch(withReplays(random, events), policy, missing, `random case ${round}`)
    cases++
  }
  assert.equal(cases, 400)
})

test('golden v2 snapshots stay byte-stable, and an empty resume changes nothing', () => {
  for (const file of ['snapshots/01-example-v2.json', 'snapshots/11-warehouse-reseal-v2.json']) {
    const golden = readFixture(file)
    const source = readFixture(golden.source)
    const {snapshot} = resumeInspect(createSnapshot(source.input.policy), source.input.events, source.input.policy,
      source.input.missing === undefined ? undefined : {missing: source.input.missing})
    const expected = golden.snapshot
    assert.equal(JSON.stringify(snapshot), JSON.stringify(expected), file)
    assert(validate(schema, snapshot))
    assert(validate(schema, golden.snapshot))
    const next = resumeInspect(golden.snapshot, [], source.input.policy)
    assert.deepEqual(plain(next.snapshot), expected)
    assert.deepEqual(plain(next.report.untriggered), source.window.untriggered)
    assert.deepEqual(plain(next.report.coverage), source.window.coverage)
  }
  assert.equal(SNAPSHOT_VERSION, 2)
})

test('policyDigest is the SHA-256 of the RFC 8785 canonical policy and ignores key order', () => {
  const {policy} = readFixture('positive/01-example.json').input
  assert.equal(policyDigest(policy), 'sha256:fa5c12e0ed73304828b0b29698efd427d6d4c9149b820d904b674e17390d1cfe')
  const reordered = {rules: [{reset: 'change', require: ['test', 'review'], before: 'deploy', id: 'release'}],
    complete: true, scope: 'build-7'}
  assert.equal(policyDigest(reordered), policyDigest(policy))
  const changes = [{...policy, complete: false}, {...policy, version: 1}, {...policy, version: '1'},
    {...policy, rules: [{...policy.rules[0], require: ['review', 'test']}]},
    {...policy, rules: [{...policy.rules[0], reset: undefined}]}, {...policy, scope: 'build-8'}]
  const digests = new Set([policyDigest(policy), ...changes.map(policyDigest)])
  assert.equal(digests.size, changes.length + 1, 'every semantic change gives a new digest')
  assert.throws(() => policyDigest({...policy, extra: true}), {message: 'invalid policy'})
})

test('rejects a wrong snapshot version', () => {
  const {events, policy} = fixture('01-example').input
  const snapshot = plain(resumeInspect(createSnapshot(policy), events, policy).snapshot)
  for (const version of [0, 3, '1', '2', null, 1.5]) {
    assert.throws(() => resumeInspect({...snapshot, snapshotVersion: version}, [], policy),
      {message: 'snapshot version', code: 'ERR_SNAPSHOT_VERSION'})
  }
  const {snapshotVersion, ...unversioned} = snapshot
  assert.equal(snapshotVersion, 2)
  assert.throws(() => resumeInspect(unversioned, [], policy), {message: 'snapshot version'})
})

test('rejects a wrong policy version and a changed policy digest', () => {
  const {events, policy} = fixture('01-example').input
  const v1 = {...policy, version: 'r1'}
  const snapshot = resumeInspect(createSnapshot(v1), events.slice(0, 3), v1).snapshot
  assert.equal(snapshot.policyVersion, 'r1')
  for (const other of [{...policy, version: 'r2'}, policy, {...policy, version: 1}])
    assert.throws(() => resumeInspect(snapshot, events.slice(3), other), {message: 'policy version mismatch', code: 'ERR_POLICY_VERSION'})
  assert.throws(() => resumeInspect(createSnapshot(policy), [], v1), {message: 'policy version mismatch'})
  for (const changed of [{...v1, complete: false}, {...v1, rules: [{...v1.rules[0], require: ['review', 'test']}]},
    {...v1, rules: [...v1.rules, {id: 'once', before: 'deploy', require: ['review']}]},
    {...v1, rules: [{...v1.rules[0], reset: 'edit'}]}])
    assert.throws(() => resumeInspect(snapshot, events.slice(3), changed), {message: 'policy digest mismatch', code: 'ERR_POLICY_DIGEST'})
  const forged = {...plain(snapshot), policyDigest: 'sha256:' + '0'.repeat(64)}
  assert(validate(schema, forged))
  assert.throws(() => resumeInspect(forged, [], v1), {message: 'policy digest mismatch'})
})

test('rejects cross-stream snapshots and cross-stream events', () => {
  const {events, policy} = fixture('01-example').input
  const snapshot = resumeInspect(createSnapshot(policy), events.slice(0, 3), policy).snapshot
  const other = {...policy, scope: 'build-8'}
  assert.throws(() => resumeInspect(snapshot, [], other), {message: 'snapshot stream mismatch', code: 'ERR_SNAPSHOT_STREAM'})
  assert.throws(() => resumeInspect(snapshot, [{...events[3], stream: 'build-8'}], policy), {message: 'invalid stream'})
})

test('rejects regressive sequence numbers; an exact replay is idempotent', () => {
  const {events, policy} = fixture('01-example').input
  const done = resumeInspect(createSnapshot(policy), events, policy)
  // Retained events (last, latest per step) replay as no-ops, alone or together.
  for (const replayed of [[events[5]], [events[4]], [events[3]], [events[0]], [events[0], events[3], events[4], events[5]],
    [{...events[5], note: 'metadata differs'}]]) {
    const again = resumeInspect(done.snapshot, replayed, policy)
    assert.deepEqual(plain(again.report.checks), [])
    assert.deepEqual(plain(again.snapshot), plain(done.snapshot))
  }
  // Pure: the same call twice gives the same result.
  assert.deepEqual(plain(resumeInspect(done.snapshot, [events[5]], policy)), plain(resumeInspect(done.snapshot, [events[5]], policy)))
  // FL-08: the identity window also proves superseded events identical, as a batch would.
  assert.deepEqual(plain(resumeInspect(done.snapshot, [events[1], events[2]], policy).snapshot), plain(done.snapshot))
  const cases = [
    [[{id: 9, stream: 'build-7', step: 'test', seq: 0}], 'stale event'],
    [[{id: 9, stream: 'build-7', step: 'test', seq: 3}], 'ambiguous sequence'],
    [[{id: 6, stream: 'build-7', step: 'deploy', seq: 7}], 'conflicting replay'], // id reused at a new seq
    [[{id: 7, stream: 'build-7', step: 'deploy', seq: 6}], 'ambiguous sequence'],
    [[{id: 6, stream: 'build-7', step: 'test', seq: 6}], 'conflicting replay'],
    [[{id: 5, stream: 'build-7', step: 'test', seq: 1}], 'conflicting replay'],
    [[{id: 8, stream: 'build-7', step: 'deploy', seq: 8}, {id: 9, stream: 'build-7', step: 'test', seq: 0}], 'stale event'],
  ]
  for (const [chunk, message] of cases)
    assert.throws(() => resumeInspect(done.snapshot, chunk, policy), {name: 'FlowError', message}, message)
  // Without a window only the latest event per step is held: test at 2 cannot be proven identical.
  const bare = resumeInspect(createSnapshot(policy, {maxIdentityEntries: 0}), events, policy)
  assert.throws(() => resumeInspect(bare.snapshot, [events[1]], policy), {message: 'expired event', code: 'ERR_EXPIRED_EVENT'})
})

test('stale ranges are rejected; re-declared carried ranges and future ranges are accepted', () => {
  const {events, policy, missing} = fixture('05-gap-hides-reset').input
  const done = resumeInspect(createSnapshot(policy), events, policy, {missing})
  assert.deepEqual(plain(done.snapshot.coverage), {limit: 10000, missing: [[4, 5]], compacted: null})
  for (const again of [[[4, 5]], [[4, 4]], [[5, 5], [4, 4]], [[11, 12]], [[4, 5], [11, 11]]])
    assert.doesNotThrow(() => resumeInspect(done.snapshot, [], policy, {missing: again}))
  for (const stale of [[[4, 6]], [[5, 12]], [[0, 0]], [[10, 10]], [[6, 6]]])
    assert.throws(() => resumeInspect(done.snapshot, [], policy, {missing: stale}), {message: 'stale range', code: 'ERR_STALE_RANGE'})
  // A range declared ahead cannot be filled later.
  const ahead = resumeInspect(createSnapshot(policy), events.slice(0, 3), policy, {missing: [[20, 30]]})
  assert.throws(() => resumeInspect(ahead.snapshot, [{id: 25, stream: 'build-7', step: 'test', seq: 25}], policy),
    {message: 'event inside missing range'})
  assert.deepEqual(plain(ahead.report.undetermined), ['release'])
  // Merged ranges past the limit fail.
  const many = Array.from({length: LIMITS.maxRanges}, (_, i) => [100 + 2 * i, 100 + 2 * i])
  const full = resumeInspect(createSnapshot(policy), [], policy, {missing: many})
  assert.throws(() => resumeInspect(full.snapshot, [], policy, {missing: [[10, 10]]}), {message: 'range limit'})
})

test('malformed snapshots are rejected; the schema catches the structural cases', () => {
  const {events, policy, missing} = fixture('05-gap-hides-reset').input
  const good = plain(resumeInspect(createSnapshot(policy), events, policy, {missing}).snapshot)
  assert(validate(schema, good))
  const edit = change => { const copy = structuredClone(good); change(copy); return copy }
  const cases = [
    // [label, snapshot, valid against the schema?]
    ['null', null, false], ['array', [], false], ['string', 'snapshot', false],
    ['no format', edit(s => delete s.format), false], ['extra key', edit(s => { s.note = 1 }), false],
    ['wrong format', edit(s => { s.format = 'other' }), false], ['stream number', edit(s => { s.stream = 5 }), false],
    ['stream blank', edit(s => { s.stream = ' ' }), false], ['policy version object', edit(s => { s.policyVersion = {} }), false],
    ['digest format', edit(s => { s.policyDigest = 'sha256:XYZ' }), false],
    ['lastSeq negative', edit(s => { s.lastSeq = -1 }), false], ['lastSeq fraction', edit(s => { s.lastSeq = 1.5 }), false],
    ['lastSeq disagrees with last', edit(s => { s.lastSeq = 9 }), true],
    ['last missing', edit(s => { s.last = null }), true], ['last step blank', edit(s => { s.last.step = '' }), false],
    ['last extra key', edit(s => { s.last.extra = 1 }), false],
    ['last conflicts with a rule', edit(s => { s.last.step = 'test' }), true],
    ['trigger dropped while last is a trigger', edit(s => { s.rules[0].trigger = null }), true],
    ['no rules', edit(s => { s.rules = [] }), false], ['rule renamed', edit(s => { s.rules[0].rule = 'other' }), true],
    ['ref after lastSeq', edit(s => { s.rules[0].require[0] = {id: 99, seq: 11, verified: true} }), true],
    ['ref without seq', edit(s => { s.rules[0].trigger = {id: 10, verified: true} }), false],
    ['ref extra key', edit(s => { s.rules[0].reset.step = 'change' }), false],
    ['require length', edit(s => { s.rules[0].require.pop() }), true],
    ['id reused', edit(s => { s.rules[0].require[1] = {id: 9, seq: 8, verified: true} }), true],
    ['two ids at one seq', edit(s => { s.rules[0].require[1] = {id: 'x', seq: 9, verified: true} }), true],
    ['ref inside missing range', edit(s => { s.rules[0].require[0] = {id: 4, seq: 4, verified: true} }), true],
    ['adjacent ranges', edit(s => { s.coverage.missing = [[4, 5], [6, 6]] }), true],
    ['unsorted ranges', edit(s => { s.coverage.missing = [[6, 6], [4, 4]] }), true],
    ['reversed range', edit(s => { s.coverage.missing = [[5, 4]] }), true],
    ['short range', edit(s => { s.coverage.missing = [[4]] }), false],
    ['coverage empty', edit(s => { s.coverage = {} }), false],
    ['prototype key', JSON.parse(JSON.stringify(good).replace('{"format"', '{"__proto__":{"x":1},"format"')), false],
  ]
  for (const [label, snapshot, schemaValid] of cases) {
    assert.throws(() => resumeInspect(snapshot, [], policy), {message: 'invalid snapshot', code: 'ERR_INVALID_SNAPSHOT'}, label)
    assert.equal(validate(schema, snapshot), schemaValid, label)
  }
  // A rule without a reset must carry reset null; rules sharing a step must agree.
  const shared = fixture('13-leading-gap-shared-trigger').input
  const sharedSnapshot = plain(resumeInspect(createSnapshot(shared.policy), shared.events, shared.policy, {missing: shared.missing}).snapshot)
  const withReset = structuredClone(sharedSnapshot)
  withReset.rules[1].reset = {id: 4, seq: 4, verified: true}
  const disagree = structuredClone(sharedSnapshot)
  disagree.rules[1].require[0] = {id: 3, seq: 3, verified: true}
  for (const snapshot of [withReset, disagree]) {
    assert.throws(() => resumeInspect(snapshot, [], shared.policy), {message: 'invalid snapshot'})
    assert(validate(schema, snapshot))
  }
})

test('negative fixtures fail the same way through one resume', () => {
  for (const f of negative) {
    const options = Object.hasOwn(f.input, 'missing') ? {missing: f.input.missing} : undefined
    assert.throws(() => resumeInspect(createSnapshot(f.input.policy), f.input.events, f.input.policy, options),
      {message: f.error}, f.name)
  }
})

test('snapshot APIs: outputs are deeply frozen, frozen inputs work, maxChecks applies per call', () => {
  const f = fixture('11-warehouse-reseal')
  const input = deepFrozenCopy(f.input)
  const before = JSON.stringify(input)
  const first = resumeInspect(createSnapshot(input.policy), input.events.slice(0, 7), input.policy, {missing: input.missing})
  const second = resumeInspect(deepFrozenCopy(first.snapshot), input.events.slice(7), input.policy, {maxChecks: 3})
  assert.equal(JSON.stringify(input), before)
  assert.deepEqual(plain([...first.report.checks, ...second.report.checks]), f.window.checks)
  for (const root of [first, second, createSnapshot(input.policy)]) {
    const stack = [root]
    while (stack.length) {
      const item = stack.pop()
      if (item !== null && typeof item === 'object') {
        assert(Object.isFrozen(item))
        stack.push(...Object.values(item))
      }
    }
  }
  assert.throws(() => resumeInspect(first.snapshot, input.events.slice(7), input.policy, {maxChecks: 2}), {message: 'check limit'})
  assert.throws(() => createSnapshot({...input.policy, scope: ''}), {message: 'invalid stream'})
  assert.throws(() => resumeInspect(first.snapshot, input.events.slice(7), input.policy, {missing: [[1, 1]], extra: 1}),
    {message: 'invalid options'})
})

function outcome(run) {
  try {
    return {value: run()}
  } catch (error) {
    return {error}
  }
}

test('snapshot checks run in order: format, version, then the exact key set', () => {
  const {events, policy} = fixture('01-example').input
  const good = plain(resumeInspect(createSnapshot(policy), events, policy).snapshot)
  const {format, ...unformatted} = good
  // Not a snapshot of this format at all, whatever its version says.
  for (const snapshot of [{}, {snapshotVersion: 1}, {format: 'other', snapshotVersion: 2}, {...good, format: 'other'},
    {...good, format: undefined}, unformatted, Object.assign(Object.create({format}), {...unformatted})])
    assert.throws(() => resumeInspect(snapshot, [], policy), {message: 'invalid snapshot', code: 'ERR_INVALID_SNAPSHOT'})
  // The right format with another version, new keys included, reports the version first.
  for (const snapshot of [{format}, {format, snapshotVersion: 3}, {...good, snapshotVersion: 3, compacted: []}])
    assert.throws(() => resumeInspect(snapshot, [], policy), {message: 'snapshot version', code: 'ERR_SNAPSHOT_VERSION'})
  // A known version then needs its exact key set.
  for (const snapshot of [{format, snapshotVersion: 1}, {format, snapshotVersion: 2}, {...good, extra: 1}, {...good, snapshotVersion: 1}])
    assert.throws(() => resumeInspect(snapshot, [], policy), {message: 'invalid snapshot'})
  // Then stream, policy version and digest, in that order.
  const forged = {...good, policyDigest: 'sha256:' + '0'.repeat(64)}
  assert.throws(() => resumeInspect(forged, [], {...policy, scope: 'build-8', version: 'r9'}), {message: 'snapshot stream mismatch'})
  assert.throws(() => resumeInspect(forged, [], {...policy, version: 'r9'}), {message: 'policy version mismatch'})
  assert.throws(() => resumeInspect(forged, [], policy), {message: 'policy digest mismatch'})
})

test('a resume reports conflicts with retained events with the batch message and precedence', () => {
  const {events, policy} = fixture('01-example').input
  const done = resumeInspect(createSnapshot(policy), events, policy)
  const e = (id, step, seq) => ({id, stream: 'build-7', step, seq})
  const cases = [
    // [label, chunk, missing, message]
    ['ambiguous at or below lastSeq, then an id reused after it',
      [e(7, 'deploy', 6), e(6, 'deploy', 8)], undefined, 'conflicting replay'],
    ['ambiguous inside the chunk, and a retained id reused',
      [e(8, 'test', 9), e(9, 'test', 9), e(5, 'test', 10)], undefined, 'conflicting replay'],
    ['an event inside a missing range, and a retained id reused',
      [e(8, 'test', 10), e(5, 'test', 12)], [[9, 11]], 'conflicting replay'],
    ['an event inside a missing range, and another id at a retained sequence',
      [e(8, 'test', 10), e(7, 'deploy', 6)], [[9, 11]], 'ambiguous sequence'],
    ['a retained id reused at a later sequence', [e(4, 'change', 7)], undefined, 'conflicting replay'],
  ]
  for (const [label, chunk, missing, message] of cases) {
    const options = missing === undefined ? undefined : {missing}
    assert.throws(() => inspectWindow([...events, ...chunk], policy, options), {message}, `batch: ${label}`)
    assert.throws(() => resumeInspect(done.snapshot, chunk, policy, options), {message}, `resume: ${label}`)
    assert.throws(() => resumeInspect(done.snapshot, [...chunk].reverse(), policy, options), {message}, `reversed: ${label}`)
  }
})

test('property: a resume fails as the batch does, unless it must report a stale event', () => {
  const random = rng(909)
  const shuffle = list => {
    const out = [...list]
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[out[i], out[j]] = [out[j], out[i]]
    }
    return out
  }
  const tally = {compared: 0, failures: 0, stale: 0}
  for (let round = 0; round < 3000; round++) {
    const {events, policy, missing} = randomWindow(random, {length: 9, maxHidden: 3})
    const cut = Math.floor(random() * (events.length + 1))
    const first = resumeInspect(createSnapshot(policy), events.slice(0, cut), policy, {missing})
    const {snapshot} = first
    const retained = [...new Set([snapshot.last, ...snapshot.rules.flatMap(r => [r.trigger, r.reset, ...r.require])]
      .filter(ref => ref !== null).map(ref => ref.id))]
    // Up to three extra events whose ids are retained or new. identity.test.js covers old ids.
    const extra = Array.from({length: Math.floor(random() * 4)}, () => ({
      id: retained.length && random() < 0.5 ? pick(random, retained) : 100 + Math.floor(random() * 4),
      stream: 's', step: pick(random, STEPS), seq: Math.floor(random() * 12)}))
    const batch = outcome(() => inspectWindow([...events, ...extra], policy, {missing}))
    const resume = outcome(() => resumeInspect(snapshot, shuffle([...events.slice(cut), ...extra]), policy))
    const label = `random case ${round}`
    if (resume.error?.message === 'stale event') {
      tally.stale++
      continue
    }
    if (batch.error) {
      assert.equal(resume.error?.message, batch.error.message, label)
      tally.failures++
    } else {
      assert.equal(resume.error, undefined, label)
      assert.deepEqual(plain([...first.report.checks, ...resume.value.report.checks]), plain(batch.value.checks), label)
    }
    tally.compared++
  }
  assert(tally.compared > 2500 && tally.failures > 1000 && tally.stale > 25, JSON.stringify(tally))
})
