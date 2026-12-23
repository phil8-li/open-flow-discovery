// FL-08: replay cannot resurrect an approval, and snapshots stay bounded.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createSnapshot, encodedLength, inspectWindow, resumeInspect, LIMITS} from '../index.js'
import {compilePolicy} from '../src/input.js'
import {evaluate, pending} from '../src/engine.js'
import {positive, readFixture, sortedWithReplays} from './support/fixtures.js'
import {validate} from './support/schema-check.js'
import {rng, pick, randomWindow, STEPS, POLICIES} from './support/random.js'

const schema = JSON.parse(readFileSync(new URL('../schema/snapshot-v2.schema.json', import.meta.url), 'utf8'))
const text = value => JSON.parse(JSON.stringify(value)) // a snapshot stored as text and read back

const gate = {scope: 'doc-1', complete: true,
  rules: [{id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit'}]}
const at = (seq, step, id, stream = 'doc-1') => ({stream, seq, step, id})
const story = [at(1, 'review', 1), at(2, 'review', 2), at(3, 'edit', 3), at(4, 'review', 1), at(5, 'publish', 4)]

// A host index that keeps {seq, step} per stream and id, and counts its calls.
function memoryIndex(extra = {}) {
  const records = new Map()
  const key = (stream, id) => JSON.stringify([stream, id])
  return {
    records, reads: 0, writes: 0,
    get(stream, id) { this.reads++; return records.get(key(stream, id)) },
    set(stream, id, record) { this.writes++; records.set(key(stream, id), record) },
    ...extra,
  }
}

// Resume chunk by chunk through stored text. Returns the checks, or the error with what came first.
function run(events, policy, cuts, {create, resume = () => undefined} = {}) {
  let snapshot = text(createSnapshot(policy, create))
  const checks = []
  const identities = []
  const bounds = [0, ...cuts, events.length]
  for (let i = 0; i + 1 < bounds.length; i++) {
    let step
    try {
      step = resumeInspect(snapshot, events.slice(bounds[i], bounds[i + 1]), policy, resume(i))
    } catch (error) {
      return {error, checks, snapshot, identities}
    }
    assert(validate(schema, text(step.snapshot)), 'every snapshot conforms to the published schema')
    checks.push(...text(step.report.checks))
    identities.push(step.identity)
    snapshot = text(step.snapshot)
  }
  return {checks, snapshot, identities}
}

const everyCut = length => Array.from({length: 1 << (length - 1)}, (_, mask) =>
  Array.from({length: length - 1}, (_, i) => i + 1).filter(i => mask & (1 << (i - 1))))

test('FL-08 Gate 1: a review replayed after an edit is never observed, at every split and window', () => {
  assert.throws(() => inspectWindow(story, gate), {code: 'ERR_CONFLICTING_REPLAY'})
  for (const cuts of everyCut(story.length)) {
    assert.equal(run(story, gate, cuts).error?.code, 'ERR_CONFLICTING_REPLAY', `cuts ${cuts}`)
    for (const limit of [0, 1, 2, 3, 4]) {
      const {error, checks} = run(story, gate, cuts, {create: {maxIdentityEntries: limit}})
      if (error) assert.equal(error.code, 'ERR_CONFLICTING_REPLAY')
      else assert.equal(checks[0].status, 'unknown')
      assert(checks.every(c => c.status !== 'observed'), `limit ${limit}, cuts ${cuts}`)
      const index = memoryIndex()
      const indexed = run(story, gate, cuts, {create: {maxIdentityEntries: limit}, resume: () => ({identityIndex: index})})
      assert.equal(indexed.error?.code, 'ERR_CONFLICTING_REPLAY', `index, limit ${limit}, cuts ${cuts}`)
    }
  }
})

test('outside the horizon a check is unknown and names the unverified witness and its role', () => {
  const {checks, identities, snapshot} = run(story, gate, [3], {create: {maxIdentityEntries: 0}})
  assert.deepEqual(checks, [{rule: 'publish-check', trigger: 4, reset: 3, evidence: [{step: 'review', id: 1}], missing: [],
    status: 'unknown', hidden: null, identity: {reason: 'identity-horizon', unverified: [{role: 'evidence', step: 'review', id: 1}]}}])
  assert.deepEqual(text(identities[0]),
    {source: 'window', certain: false, unverified: 0, held: 2, forgotten: {events: 1, throughSeq: 1, maxNumber: 1, maxString: null}})
  assert.equal(identities[1].unverified, 1)
  // The doubt survives storage. A new approval with a provably new id clears it.
  const next = resumeInspect(snapshot, [at(6, 'publish', 5), at(7, 'review', 6), at(8, 'publish', 7)], gate)
  assert.deepEqual(next.report.checks.map(c => c.status), ['unknown', 'observed'])
  // Doubt about the trigger or the reset counts too, and a reset in doubt leaves the rule undetermined.
  const long = run([at(1, 'review', 9), at(2, 'review', 10), at(3, 'publish', 11)], gate, [1, 2], {create: {maxIdentityEntries: 0}})
  const reset = resumeInspect(long.snapshot, [at(4, 'edit', 8)], gate)
  assert.deepEqual([reset.report.untriggered, reset.report.undetermined], [[], ['publish-check']])
  const after = resumeInspect(text(reset.snapshot), [at(5, 'review', 12), at(6, 'publish', 7)], gate)
  assert.deepEqual(text(after.report.checks[0].identity.unverified),
    [{role: 'trigger', step: 'publish', id: 7}, {role: 'reset', step: 'edit', id: 8}])
  assert.deepEqual(after.report.undetermined, ['publish-check'])
})

test('an exact delivery retry is idempotent; the same id elsewhere conflicts; order and expiry are explicit', () => {
  const events = [at(1, 'review', 'a'), at(3, 'edit', 'b'), at(4, 'review', 'c'), at(5, 'review', 'd'), at(6, 'publish', 'e')]
  const cases = [
    [at(1, 'review', 'a'), null, 'expired event', null],
    [at(4, 'review', 'c'), null, 'expired event', null],
    [at(5, 'review', 'd'), null, null, null],
    [at(9, 'review', 'a'), 'conflicting replay', null, 'conflicting replay'],
    [at(1, 'edit', 'a'), 'conflicting replay', 'expired event', 'conflicting replay'],
    [at(2, 'review', 'z'), 'stale event', 'stale event', 'stale event'],
    [at(2, 'review', 'Z'), 'stale event', 'expired event', 'stale event'],
    [at(5, 'review', 'z'), 'ambiguous sequence', 'ambiguous sequence', 'ambiguous sequence'],
  ]
  const full = run(events, gate, [])
  const bare = run(events, gate, [], {create: {maxIdentityEntries: 0}})
  const index = memoryIndex()
  const indexed = run(events, gate, [1, 2, 3, 4], {create: {maxIdentityEntries: 0}, resume: () => ({identityIndex: index})})
  assert.deepEqual(bare.snapshot.identity.forgotten, {events: 2, throughSeq: 4, maxNumber: null, maxString: 'c'})
  for (const [event, inWindow, outside, withIndex] of cases)
    for (const [state, message, options] of [[full, inWindow], [bare, outside], [indexed, withIndex, {identityIndex: index}]]) {
      const resume = () => resumeInspect(state.snapshot, [event], gate, options)
      const label = `${JSON.stringify(event)} ${message}`
      if (message !== null) assert.throws(resume, {name: 'FlowError', message}, label)
      else if (event.seq <= 6) {
        const step = resume()
        assert.deepEqual(step.report.checks, [], label)
        assert.deepEqual(text(step.snapshot.rules), state.snapshot.rules, label)
        assert.equal(step.snapshot.lastSeq, 6, label)
      } else assert.equal(resume().identity.unverified, 1, label)
    }
  assert.throws(() => resumeInspect(full.snapshot, [at(1, 'review', 'a', 'doc-2')], gate), {message: 'invalid stream'})
})

const randomCuts = (random, length) => {
  const cuts = []
  for (let i = 1; i < length; i++) if (random() < 0.4) cuts.push(i)
  return cuts
}

// A history whose ids are integers or strings, in order or not, and sometimes reused later.
function randomReuse(random, length) {
  const {events, policy, missing} = randomWindow(random, {length, maxHidden: 3})
  const style = Math.floor(random() * 4)
  const ids = events.map((_, i) => i + 1)
  if (style % 2) ids.sort(() => random() - 0.5)
  const list = events.map((event, i) => ({...event, id: style < 2 ? ids[i] : `k${String(ids[i]).padStart(3, '0')}`}))
  let reused = false
  for (let i = 1; i < list.length; i++)
    if (random() < 0.12) {
      list[i].id = list[Math.floor(random() * i)].id
      reused = true
    }
  return {events: list, policy, missing, reused}
}

test('property: no window, chunking or id scheme turns a reused id into an observed check', () => {
  const random = rng(4242)
  const tally = {conflicts: 0, rejected: 0, unknown: 0, observed: 0, exact: 0}
  for (let round = 0; round < 6000; round++) {
    const {events, policy, missing, reused} = randomReuse(random, 14)
    const create = {maxIdentityEntries: Math.floor(random() * 6), maxRanges: 5}
    const {error, checks} = run(events, policy, randomCuts(random, events.length),
      {create, resume: i => (i === 0 ? {missing} : undefined)})
    const label = `round ${round}`
    if (reused) tally.conflicts++
    if (error) {
      assert.equal(error.message, 'conflicting replay', label)
      assert(reused, label)
      tally.rejected++
    }
    // The same history with an id of its own per sequence number: what the steps alone say.
    const own = events.map(event => ({...event, id: event.seq + 1}))
    const truth = new Map(inspectWindow(own, policy, {missing}).checks.map(c => [`${c.rule} ${c.trigger}`, c]))
    const count = new Map()
    for (const event of events) count.set(event.id, (count.get(event.id) ?? 0) + 1)
    let position = 0
    for (const check of checks) {
      if (check.status === 'unknown') tally.unknown++
      if (check.status !== 'observed') continue
      tally.observed++
      // Find the trigger occurrence: checks come in sequence order.
      while (events[position].id !== check.trigger || !policy.rules.some(r => r.id === check.rule && r.before === events[position].step)) position++
      const upTo = events.slice(0, position + 1)
      for (const id of [check.trigger, ...(check.reset === null ? [] : [check.reset]), ...check.evidence.map(e => e.id)])
        assert.equal(upTo.filter(event => event.id === id).length, 1, `${label}: witness ${id} has one sequence number`)
      assert.equal(truth.get(`${check.rule} ${events[position].seq + 1}`).status, 'observed', label)
    }
    if (!reused) {
      // Without reuse the result differs from the batch only by explicit doubt.
      assert.equal(error, undefined, label)
      const batch = text(inspectWindow(events, policy, {missing}).checks)
      assert.equal(checks.length, batch.length, label)
      checks.forEach((check, i) => {
        if (!check.identity) return assert.deepEqual(check, batch[i], label)
        const {identity, ...rest} = check
        assert.deepEqual({...rest, status: batch[i].status}, batch[i], label)
        assert.equal(check.status, 'unknown')
      })
      tally.exact++
    }
  }
  assert(tally.conflicts > 2000 && tally.rejected > 500 && tally.unknown > 1000 && tally.observed > 300, JSON.stringify(tally))
})

test('property: with a host index, every chunking equals the batch, errors included', () => {
  const random = rng(515)
  let rejected = 0
  for (let round = 0; round < 3000; round++) {
    const {events, policy, missing} = randomReuse(random, 12)
    const index = memoryIndex()
    const {error, checks} = run(events, policy, randomCuts(random, events.length), {
      create: {maxIdentityEntries: Math.floor(random() * 4)},
      resume: i => (i === 0 ? {missing, identityIndex: index} : {identityIndex: index})})
    let batch
    try {
      batch = inspectWindow(events, policy, {missing})
    } catch (failure) {
      assert.equal(error?.message, failure.message, `round ${round}`)
      rejected++
      continue
    }
    assert.equal(error, undefined, `round ${round}`)
    assert.deepEqual(checks, text(batch.checks), `round ${round}`)
  }
  assert(rejected > 800, `${rejected} rejected`)
})

test('increasing ids stay exact without a window or an index', () => {
  for (const id of [i => i + 1, i => `01J${String(i).padStart(12, '0')}`]) {
    const events = Array.from({length: 2000}, (_, i) => ({stream: 's', seq: i, step: STEPS[i % 4], id: id(i)}))
    for (const policy of POLICIES) {
      const cuts = events.map((_, i) => i).filter(i => i && i % 37 === 0)
      const {checks, snapshot, identities} = run(events, policy, cuts, {create: {maxIdentityEntries: 0}})
      assert.deepEqual(checks, text(inspectWindow(events, policy).checks))
      assert.equal(snapshot.identity.entries.length, 0)
      assert(identities.every(x => x.unverified === 0))
      // Reuse is still caught as doubt: an old id is not above the highest forgotten one.
      const again = resumeInspect(snapshot, [{...events[1], seq: 5000}, {stream: 's', seq: 5001, step: 'deploy', id: id(5001)}], policy)
      assert.equal(again.identity.unverified, 1)
      assert(again.report.checks.every(c => c.status !== 'observed' || c.evidence.every(e => e.id !== events[1].id)))
    }
  }
})

test('the window is bounded, and changing its size never restores certainty', () => {
  const events = Array.from({length: 50}, (_, i) => ({stream: 's', seq: i, step: STEPS[i % 4], id: `id-${(i * 7) % 50}`}))
  const small = resumeInspect(createSnapshot(POLICIES[0], {maxIdentityEntries: 10}), events.slice(0, 40), POLICIES[0])
  assert.equal(small.snapshot.identity.entries.length, 10)
  assert.equal(small.snapshot.identity.forgotten.events, 30)
  const grown = resumeInspect(small.snapshot, events.slice(40), POLICIES[0], {maxIdentityEntries: 30})
  assert.deepEqual([grown.snapshot.identity.limit, grown.snapshot.identity.entries.length, grown.snapshot.identity.forgotten.events], [30, 20, 30])
  const shrunk = resumeInspect(grown.snapshot, [], POLICIES[0], {maxIdentityEntries: 1})
  assert.equal(shrunk.snapshot.identity.entries.length, 1)
  assert(shrunk.snapshot.identity.forgotten.events > 40)
  for (const bad of [-1, 1.5, '4', null, LIMITS.maxIdentityEntries + 1])
    for (const call of [() => createSnapshot(POLICIES[0], {maxIdentityEntries: bad}), () => resumeInspect(small.snapshot, [], POLICIES[0], {maxIdentityEntries: bad})])
      assert.throws(call, {message: 'invalid options'})
  for (const bad of [0, -1, '4', null, LIMITS.maxRanges + 1])
    for (const call of [() => createSnapshot(POLICIES[0], {maxRanges: bad}), () => resumeInspect(small.snapshot, [], POLICIES[0], {maxRanges: bad})])
      assert.throws(call, {message: 'invalid options'})
  assert.throws(() => createSnapshot(POLICIES[0], {missing: []}), {message: 'invalid options'})
  assert.throws(() => inspectWindow([], POLICIES[0], {maxIdentityEntries: 1}), {message: 'invalid options'})
})

test('identity index: only events of a stored snapshot are written, once, and never on failure', () => {
  const index = memoryIndex()
  const options = {identityIndex: index}
  const first = resumeInspect(createSnapshot(gate, {maxIdentityEntries: 0}), story.slice(0, 3), gate, options)
  assert.equal(index.records.size, 0, 'the events of this call are not stored yet, so the index does not have them')
  assert.equal(first.snapshot.identity.entries.length, 3, 'they stay in the snapshot instead')
  assert.throws(() => resumeInspect(first.snapshot, [story[3]], gate, options), {message: 'conflicting replay'})
  assert.equal(index.writes, 0, 'a failed call writes nothing')
  const second = resumeInspect(first.snapshot, [at(4, 'review', 9)], gate, options)
  assert.equal(index.writes, 3)
  assert.deepEqual(text(second.snapshot.identity.indexed), {id: 3, step: 'edit', seq: 3})
  // A crash before the new snapshot was stored: the same call again gives the same result.
  assert.deepEqual(text(resumeInspect(first.snapshot, [at(4, 'review', 9)], gate, options)), text(second))
  assert.equal(index.writes, 3)
  // An index that lost its data is noticed.
  index.records.clear()
  assert.throws(() => resumeInspect(second.snapshot, [], gate, options), {message: 'identity index', code: 'ERR_IDENTITY_INDEX'})
  // commit receives one atomic batch.
  const batches = []
  const atomic = {get: () => undefined, commit: (stream, records) => { batches.push([stream, records]) }}
  resumeInspect(first.snapshot, [at(4, 'review', 9)], gate, {identityIndex: atomic})
  assert.deepEqual(batches, [['doc-1', [{id: 1, seq: 1, step: 'review'}, {id: 2, seq: 2, step: 'review'}, {id: 3, seq: 3, step: 'edit'}]]])
})

test('identity index: attached late it cannot prove an id new, unless the host attests it is complete', () => {
  const events = [at(1, 'review', 'm'), at(2, 'review', 'n'), at(3, 'edit', 'o')]
  const before = run(events, gate, [], {create: {maxIdentityEntries: 0}})
  const more = [at(4, 'review', 'b'), at(5, 'publish', 'c')]
  const partial = resumeInspect(before.snapshot, more, gate, {identityIndex: memoryIndex()})
  assert.equal(partial.report.checks[0].status, 'unknown')
  assert.equal(partial.snapshot.identity.indexed, null)
  // While nothing was forgotten, the snapshot itself fills the index.
  const whole = run(events, gate, [])
  assert.equal(resumeInspect(whole.snapshot, more, gate, {identityIndex: memoryIndex()}).report.checks[0].status, 'observed')
  // Complete and backfilled: exact again for new events.
  const index = memoryIndex({complete: true})
  for (const e of [...events, ...more]) index.set(e.stream, e.id, {seq: e.seq, step: e.step})
  const exact = resumeInspect(before.snapshot, more, gate, {identityIndex: index})
  assert.equal(exact.report.checks[0].status, 'observed')
  assert.throws(() => resumeInspect(before.snapshot, [at(4, 'review', 'm')], gate, {identityIndex: index}), {message: 'conflicting replay'})
  // Doubt already on record stays until newer events replace it.
  const cleared = resumeInspect(text(partial.snapshot), [at(6, 'publish', 'd'), at(7, 'review', 'e'), at(8, 'edit', 'f'), at(9, 'review', 'g'), at(10, 'publish', 'h')],
    gate, {identityIndex: index})
  assert.deepEqual([...cleared.report.checks.map(c => c.status), cleared.identity.certain], ['unknown', 'observed', true])
  // Without the index again, whatever is forgotten after it is in doubt.
  const alone = resumeInspect(text(cleared.snapshot), [at(11, 'publish', 'a')], gate)
  assert.equal(alone.report.checks[0].status, 'unknown')
  // Doubt about an id that the index knows elsewhere is never cleared.
  const resurrected = run([at(1, 'review', 1), at(2, 'review', 2), at(3, 'edit', 3)], gate, [], {create: {maxIdentityEntries: 0}})
  const wrong = resumeInspect(resurrected.snapshot, [at(4, 'review', 1)], gate)
  const truth = memoryIndex({complete: true})
  for (const e of story.slice(0, 3)) truth.set(e.stream, e.id, {seq: e.seq, step: e.step})
  let snapshot = wrong.snapshot
  for (let seq = 5; seq < 9; seq++) {
    const step = resumeInspect(text(snapshot), [at(seq, 'publish', seq)], gate, {identityIndex: truth})
    assert.equal(step.report.checks[0].status, 'unknown')
    snapshot = step.snapshot
  }
  assert.deepEqual(truth.get('doc-1', 1), {seq: 1, step: 'review'}, 'the first record of an id wins')
})

test('identity index: a backfill that kept the last event of each id cannot confirm a replay', () => {
  // Found in review: the index said 1@4, the replayed approval itself, and the check became observed.
  const accepted = story.slice(0, 4)
  const v2 = resumeInspect(resumeInspect(createSnapshot(gate, {maxIdentityEntries: 0}), accepted.slice(0, 3), gate).snapshot, accepted.slice(3), gate).snapshot
  const v1 = {...text(v2), snapshotVersion: 1, coverage: {missing: []}}
  delete v1.identity
  for (const ref of [v1.rules[0].reset, v1.rules[0].require[0]]) delete ref.verified
  for (const snapshot of [v1, v2]) {
    const index = memoryIndex({complete: true})
    for (const e of accepted) index.set(e.stream, e.id, {seq: e.seq, step: e.step})
    let current = snapshot
    for (let seq = 5; seq < 8; seq++) {
      const step = resumeInspect(current, [at(seq, 'publish', seq)], gate, {identityIndex: index})
      assert.equal(step.report.checks[0].status, 'unknown')
      current = step.snapshot
    }
  }
})

test('identity index: a record that disagrees is a conflict, even for a provably new id', () => {
  const index = memoryIndex()
  index.set('doc-1', 1, {seq: 0, step: 'review'})
  assert.throws(() => resumeInspect(createSnapshot(gate), [at(3, 'review', 1)], gate, {identityIndex: index}), {message: 'conflicting replay'})
  assert.doesNotThrow(() => resumeInspect(createSnapshot(gate), [at(0, 'review', 1)], gate, {identityIndex: index}))
})

test('an unverified reset does not make a pending rule certain when an earlier trigger could be lost', () => {
  const first = resumeInspect(createSnapshot(gate, {maxIdentityEntries: 0}), [at(0, 'note', 1), at(1, 'note', 5)], gate)
  const later = resumeInspect(first.snapshot, [at(4, 'edit', 1)], gate, {missing: [[3, 3]]})
  assert.deepEqual([later.report.untriggered, later.report.undetermined], [[], ['publish-check']])
  const sure = resumeInspect(first.snapshot, [at(4, 'edit', 6)], gate, {missing: [[3, 3]]})
  assert.deepEqual([sure.report.untriggered, sure.report.undetermined], [['publish-check'], []])
})

test('identity index: events accepted while it was detached leave a hole that it cannot vouch for', () => {
  const index = memoryIndex()
  const bare = {create: {maxIdentityEntries: 0}}
  const attached = run([at(1, 'review', 'm'), at(2, 'edit', 'n'), at(3, 'review', 'k')], gate, [1, 2], {...bare, resume: () => ({identityIndex: index})})
  // 'x' is accepted without the index and forgotten: no record of it exists anywhere.
  const detached = resumeInspect(attached.snapshot, [at(4, 'review', 'x'), at(5, 'review', 'z'), at(6, 'edit', 'zz')], gate)
  const back = resumeInspect(text(detached.snapshot), [at(7, 'review', 'x'), at(8, 'publish', 'zzz')], gate, {identityIndex: index})
  assert.equal(back.report.checks[0].status, 'unknown')
  assert.equal(back.identity.certain, false)
  // Reattached before anything unindexed was forgotten, nothing is lost.
  const brief = resumeInspect(attached.snapshot, [at(4, 'review', 'x')], gate)
  assert.throws(() => resumeInspect(text(resumeInspect(text(brief.snapshot), [at(5, 'edit', 'c')], gate, {identityIndex: index}).snapshot),
    [at(6, 'review', 'x')], gate, {identityIndex: index}), {message: 'conflicting replay'})
})

test('an event the snapshot never accepted is out of order, even when the index has a record of it', () => {
  // A host that lost a snapshot after its index was written can hold a record of event 'e', which
  // this history never evaluated. Skipping it as a retry would lose an edit.
  const index = memoryIndex()
  const options = {identityIndex: index}
  const {snapshot} = run([at(1, 'review', 'a'), at(2, 'review', 'b'), at(9, 'review', 'c')], gate, [1, 2], {create: {maxIdentityEntries: 0}, resume: () => options})
  assert.deepEqual(snapshot.identity.forgotten, {events: 2, throughSeq: 2, maxNumber: null, maxString: 'b'})
  index.set('doc-1', 'A', {seq: 5, step: 'edit'})
  assert.throws(() => resumeInspect(snapshot, [at(5, 'edit', 'A')], gate, options), {message: 'stale event'})
  // The same without an index: after the forgotten part, a late event cannot be a retry.
  assert.throws(() => resumeInspect(snapshot, [at(5, 'edit', 'A')], gate), {message: 'stale event'})
  assert.throws(() => resumeInspect(snapshot, [at(0, 'edit', 'A')], gate), {message: 'expired event'})
})

test('identity index: a failing or malformed adapter gives a fixed error without its text', () => {
  const events = [at(1, 'review', 'm'), at(2, 'review', 'n'), at(3, 'edit', 'o')]
  const {snapshot} = run(events, gate, [], {create: {maxIdentityEntries: 0}})
  const options = adapter => ({identityIndex: adapter})
  const secret = () => { throw new Error('postgres://user:secret@db') }
  const set = () => {}
  for (const adapter of [{get: secret, set}, {get: () => 'x', set}, {get: () => ({seq: -1, step: 'a'}), set}, {get: async () => undefined, set},
    {get: () => ({}), set}, {get: () => undefined, set: secret}, {get: () => undefined, set: async () => {}}, {get: () => undefined, commit: secret},
    {get: () => undefined, commit: async () => {}}, Object.defineProperty({}, 'get', {get: secret})])
    assert.throws(() => resumeInspect(snapshot, [at(4, 'review', 'b')], gate, options(adapter)), error =>
      error.name === 'FlowError' && error.message === 'identity index' && !/secret/.test(String(error.stack)))
  for (const adapter of [null, 5, {}, {get: set}, {set}, {get: set, set, complete: 1}, []])
    assert.throws(() => resumeInspect(snapshot, [], gate, options(adapter)),
      {message: 'invalid options'})
  // `complete` is read as an own property: a polluted prototype cannot attest anything.
  Object.prototype.complete = true
  Object.prototype.commit = () => {}
  try {
    const index = memoryIndex()
    assert.equal(resumeInspect(snapshot, [at(4, 'review', 'b')], gate, options(index)).identity.unverified, 1)
    assert(index.writes > 0, 'an inherited commit does not replace the own set')
  } finally {
    delete Object.prototype.complete
    delete Object.prototype.commit
  }
})

test('v1 snapshots resume with an unknown id history: nothing is observed until ids are verified', () => {
  for (const name of ['01-example', '11-warehouse-reseal']) {
    const golden = readFixture(`snapshots/${name}-v1.json`)
    const {input, window} = readFixture(golden.source)
    const v1 = golden.snapshot
    const step = resumeInspect(v1, [], input.policy)
    const v2 = readFixture(`snapshots/${name}-v2.json`).snapshot
    // Same state, stated doubt.
    const stripped = text(step.snapshot)
    for (const rule of stripped.rules) for (const ref of [rule.trigger, rule.reset, ...rule.require]) if (ref) assert.equal(ref.verified, false)
    assert.deepEqual(stripped.identity, {limit: 1024, entries: stripped.identity.entries,
      forgotten: {events: null, throughSeq: v1.lastSeq, maxNumber: null, maxString: null}, indexed: null})
    assert.deepEqual(stripped.coverage, v2.coverage)
    assert.deepEqual(step.report.coverage, window.coverage)
    assert.equal(step.identity.certain, false)
    assert(validate(schema, stripped))
    assert.deepEqual(text(resumeInspect(stripped, [], input.policy).snapshot), stripped)
  }
  // The Gate 1 state as version 1 stored it: event 1 is forgotten without a trace.
  const v1 = {...text(run(story.slice(0, 3), gate, []).snapshot), snapshotVersion: 1, coverage: {missing: []}}
  delete v1.identity
  for (const ref of [v1.rules[0].reset, v1.rules[0].require[0]]) delete ref.verified
  assert(validate(JSON.parse(readFileSync(new URL('../schema/snapshot-v1.schema.json', import.meta.url), 'utf8')), v1))
  const replayed = resumeInspect(v1, story.slice(3), gate)
  assert.equal(replayed.report.checks[0].status, 'unknown')
  // Even a new id is only possibly new, for as long as the history is unknown.
  assert.equal(resumeInspect(v1, [at(4, 'review', 99), at(5, 'publish', 100)], gate).report.checks[0].status, 'unknown')
  const index = memoryIndex({complete: true})
  for (const e of story.slice(0, 3)) index.set(e.stream, e.id, {seq: e.seq, step: e.step})
  assert.throws(() => resumeInspect(v1, story.slice(3), gate, {identityIndex: index}), {message: 'conflicting replay'})
  // The stored reset stays in doubt; a new change starts a cycle that is certain.
  const good = resumeInspect(v1, [at(4, 'edit', 98), at(5, 'review', 99), at(6, 'publish', 100)], gate, {identityIndex: index})
  assert.deepEqual([good.report.checks[0].status, good.identity.certain], ['observed', true])
  assert.throws(() => resumeInspect(v1, [at(1, 'review', 1)], gate), {message: 'expired event'})
  // An empty v1 snapshot has no history to doubt.
  const empty = {...v1, lastSeq: null, last: null, rules: [{rule: 'publish-check', trigger: null, reset: null, require: [null]}]}
  assert.deepEqual(text(resumeInspect(empty, [], gate).snapshot), text(createSnapshot(gate)))
  // Mismatches keep the documented order.
  assert.throws(() => resumeInspect(v1, [], {...gate, scope: 'doc-2'}), {message: 'snapshot stream mismatch'})
  assert.throws(() => resumeInspect(v1, [], {...gate, version: 2}), {message: 'policy version mismatch'})
  assert.throws(() => resumeInspect(v1, [], {...gate, complete: false}), {message: 'policy digest mismatch'})
})

// ---- Compaction -------------------------------------------------------------------------------

// What a scan with every range in memory reports. The batch API stops at 10,000 ranges.
function unlimited(events, policy, ranges) {
  const compiled = compilePolicy(policy, true)
  const latest = new Map()
  const checks = evaluate(compiled, latest, events, {window: true, ranges, maxChecks: Infinity})
  return {checks: text(checks), ...pending(compiled, latest, ranges)}
}

// Every compacted range must be inside exactly one envelope, with exact counts.
function assertEnvelopes(coverage, all, label) {
  const exact = new Set(coverage.missing.map(String))
  const gone = all.filter(range => !exact.has(String(range)))
  const envelopes = coverage.compacted?.envelopes ?? []
  assert.equal(coverage.missing.length + gone.length, all.length, label)
  for (const {start, end, ranges, sequences} of envelopes) {
    const inside = gone.filter(r => r[0] >= start && r[1] <= end)
    assert.equal(inside.length, ranges, label)
    assert.equal(inside.reduce((n, r) => n + r[1] - r[0] + 1, 0), sequences, label)
    assert.deepEqual([inside[0][0], inside[inside.length - 1][1]], [start, end], label)
  }
  assert.equal(envelopes.reduce((n, e) => n + e.ranges, 0), gone.length, label)
}

test('FL-08: 100,000 single-sequence gaps resume within fixed bytes, and every check stays exact', () => {
  const policy = POLICIES[2]
  const events = []
  const gaps = []
  for (let seq = 0; gaps.length < 100000; seq++)
    if (seq % 2) gaps.push([seq, seq])
    else events.push({stream: 's', seq, step: STEPS[(seq / 2 + (seq % 7 === 0)) % 4], id: seq + 1})
  // The last gap ends after the last event: it cannot be compacted yet.
  const truth = unlimited(events, policy, gaps)
  assert(truth.checks.some(c => c.status === 'unknown'))
  const sizes = {}
  for (const maxRanges of [1, 64, LIMITS.maxRanges]) {
    let snapshot = createSnapshot(policy, {maxRanges, maxIdentityEntries: 0})
    let largest = 0
    const checks = []
    let report
    for (let i = 0; i < events.length; i += 5000) {
      const chunk = events.slice(i, i + 5000)
      const [low, high] = [chunk[0].seq, chunk[chunk.length - 1].seq]
      const missing = gaps.slice(low / 2, high / 2 + (i + 5000 >= events.length ? 1 : 0))
      const step = resumeInspect(snapshot, chunk, policy, {missing: i ? [[low - 1, low - 1], ...missing] : missing,
        ...(i + 5000 >= events.length ? {maxRanges: Math.max(2, maxRanges)} : {})})
      checks.push(...step.report.checks)
      report = step.report
      const stored = JSON.stringify(step.snapshot)
      largest = Math.max(largest, stored.length)
      snapshot = JSON.parse(stored)
    }
    assert.deepEqual(text(checks), truth.checks, `maxRanges ${maxRanges}`)
    assert.deepEqual([report.untriggered, report.undetermined], [truth.untriggered, truth.undetermined])
    assert(validate(schema, snapshot))
    const {compacted, missing} = report.coverage
    assert.equal(missing.length, Math.max(2, maxRanges))
    assert.equal(compacted.precisionLoss, true)
    assert(compacted.envelopes.length <= LIMITS.maxEnvelopes)
    assert.equal(compacted.envelopes.reduce((n, e) => n + e.sequences, 0) + missing.length, 100000, 'every lost sequence is counted')
    sizes[maxRanges] = largest
  }
  // Without compaction this snapshot would carry 100,000 ranges.
  assert(encodedLength(gaps) > 1400000)
  assert(sizes[1] < 5000 && sizes[64] < 6500 && sizes[LIMITS.maxRanges] < 170000, JSON.stringify(sizes))
})

test('property: compaction never changes a check, and envelopes match a brute-force count at any split', () => {
  const random = rng(808)
  let compactions = 0
  for (let round = 0; round < 40; round++) {
    const policy = pick(random, POLICIES)
    const events = []
    const gaps = []
    for (let seq = 0; seq < 400; seq++) {
      const roll = random()
      if (roll < 0.3) {
        const end = seq + Math.floor(random() * 3)
        gaps.push([seq, end])
        seq = end + 1 // an event separates two ranges
      } else if (roll > 0.8) continue
      events.push({stream: 's', seq, step: pick(random, STEPS), id: seq + 1})
    }
    events.push({stream: 's', seq: 700, step: 'deploy', id: 701})
    const truth = unlimited(events, policy, gaps)
    const maxRanges = 1 + Math.floor(random() * 5)
    let final
    for (let split = 0; split < 3; split++) {
      const cuts = randomCuts(random, events.length)
      const bounds = [0, ...cuts, events.length]
      const {checks, snapshot} = run(events, policy, cuts, {create: {maxRanges, maxIdentityEntries: 4}, resume: i => {
        const from = i === 0 ? -1 : events[bounds[i] - 1].seq
        const to = events[bounds[i + 1] - 1].seq
        return {missing: gaps.filter(([start]) => start > from && start < to)}
      }})
      assert.deepEqual(checks, truth.checks, `round ${round}`)
      assert.equal(snapshot.coverage.missing.length, Math.min(gaps.length, maxRanges))
      assertEnvelopes(snapshot.coverage, gaps, `round ${round}`)
      if (final) assert.deepEqual(snapshot.coverage, final, 'the summary does not depend on the split')
      final = snapshot.coverage
    }
    if (final.compacted) compactions++
  }
  assert(compactions > 38)
})

test('ranges that still matter are never compacted, and a compacted range cannot be declared again', () => {
  const policy = POLICIES[0]
  const e = (seq, step) => ({stream: 's', seq, step, id: seq + 1})
  const first = resumeInspect(createSnapshot(policy, {maxRanges: 2}), [e(0, 'test'), e(2, 'review'), e(4, 'change'), e(6, 'test')], policy,
    {missing: [[1, 1], [3, 3], [5, 5]]})
  assert.deepEqual(text(first.report.coverage), {missing: [[3, 3], [5, 5]],
    compacted: {precisionLoss: true, width: 1, envelopes: [{start: 1, end: 1, ranges: 1, sequences: 1}]}})
  assert.doesNotThrow(() => resumeInspect(first.snapshot, [], policy, {missing: [[3, 3]]}))
  assert.throws(() => resumeInspect(first.snapshot, [], policy, {missing: [[1, 1]]}), {message: 'stale range'})
  // Declared ahead of the events: still able to hide a reset, so over the bound it is an error.
  assert.throws(() => resumeInspect(first.snapshot, [], policy, {missing: [[8, 8], [10, 10]]}), {message: 'range limit'})
  assert.doesNotThrow(() => resumeInspect(first.snapshot, [], policy, {missing: [[8, 8]]}))
  // The CLI and batch reports never contain `compacted`.
  for (const f of positive) assert.equal('compacted' in inspectWindow(f.input.events, f.input.policy, {missing: f.input.missing ?? []}).coverage, false)
})

test('corrupted v2 snapshots are rejected; the schema catches the structural cases', () => {
  const policy = POLICIES[0]
  const ids = [5, 'x', 9, 'b', 3, 'z', 12, 1]
  const events = ids.map((id, i) => ({stream: 's', seq: i * 2, step: STEPS[i % 4], id}))
  const index = memoryIndex()
  let snapshot = createSnapshot(policy, {maxIdentityEntries: 2, maxRanges: 2})
  for (let i = 0; i < 8; i += 2)
    snapshot = resumeInspect(snapshot, events.slice(i, i + 2), policy,
      {missing: i ? [[i * 2 - 1, i * 2 - 1], [i * 2 + 1, i * 2 + 1]] : [[1, 1]], identityIndex: index}).snapshot
  const good = text(snapshot)
  assert(validate(schema, good))
  assert.doesNotThrow(() => resumeInspect(good, [], policy))
  assert(good.identity.forgotten && good.identity.indexed && good.coverage.compacted && good.identity.entries.length === 2, JSON.stringify(good))
  const cases = [
    ['no identity', s => { delete s.identity }, false], ['identity null', s => { s.identity = null }, false],
    ['identity extra key', s => { s.identity.note = 1 }, false], ['limit too high', s => { s.identity.limit = 100001 }, false],
    ['limit above entries', s => { s.identity.limit = 5 }, true],
    ['entries null', s => { s.identity.entries = null }, false], ['short entry', s => { s.identity.entries[0].pop() }, false],
    ['entry id', s => { s.identity.entries[0][1] = 0 }, false], ['entry step', s => { s.identity.entries[0][2] = ' ' }, false],
    ['entries out of order', s => { s.identity.entries.reverse() }, true],
    ['entry id repeated', s => { s.identity.entries[0][1] = s.identity.entries[1][1] }, true],
    ['entry after lastSeq', s => { s.identity.entries.push([99, 77, 'other']) }, true],
    ['entry inside a missing range', s => { s.identity.entries[0][0] = 13 }, true],
    ['entry disagrees with a rule', s => { s.identity.entries[0][2] = 'other' }, true],
    ['the last event is not held', s => { s.identity.entries.pop() }, true],
    ['a rule dropped its latest reset', s => { s.rules[0].reset = null }, true],
    ['unverified without a history', s => { s.identity.forgotten = null; s.rules[0].reset.verified = false }, true],
    ['ref without verified', s => { delete s.rules[0].reset.verified }, false], ['verified text', s => { s.rules[0].reset.verified = 'yes' }, false],
    ['forgotten nothing', s => { s.identity.forgotten.events = 0 }, false],
    ['forgotten later than lastSeq', s => { s.identity.forgotten.throughSeq = 99 }, true],
    ['forgotten without a maximum', s => { s.identity.forgotten.maxNumber = null; s.identity.forgotten.maxString = null }, true],
    ['unknown history with a maximum', s => { s.identity.forgotten.events = null }, true],
    ['maxNumber text', s => { s.identity.forgotten.maxNumber = '9' }, false], ['maxString blank', s => { s.identity.forgotten.maxString = '' }, false],
    ['indexed later than lastSeq', s => { s.identity.indexed.seq = 99 }, true], ['indexed without step', s => { delete s.identity.indexed.step }, false],
    ['range limit zero', s => { s.coverage.limit = 0 }, false], ['more ranges than the limit', s => { s.coverage.limit = 1 }, true],
    ['compacted missing', s => { delete s.coverage.compacted }, false], ['precision loss denied', s => { s.coverage.compacted.precisionLoss = false }, false],
    ['no envelopes', s => { s.coverage.compacted.envelopes = [] }, false], ['width not a power of two', s => { s.coverage.compacted.width = 3 }, true],
    ['width next to a large power of two', s => { s.coverage.compacted.width = 2 ** 50 + 1 }, true],
    ['envelope reversed', s => { s.coverage.compacted.envelopes[0].start = 2 }, true],
    ['too many sequences', s => { s.coverage.compacted.envelopes[0].sequences = 2 }, true],
    ['envelope overlaps an exact range', s => { s.coverage.compacted.envelopes.at(-1).end = s.coverage.missing[0][0] }, true],
    ['envelopes repeat', s => { s.coverage.compacted.envelopes.push({...s.coverage.compacted.envelopes.at(-1)}) }, true],
    ['envelopes without a later range', s => { s.coverage.missing = [] }, true],
  ]
  for (const [label, change, schemaValid] of cases) {
    const bad = structuredClone(good)
    change(bad)
    assert.throws(() => resumeInspect(bad, [], policy), {message: 'invalid snapshot', code: 'ERR_INVALID_SNAPSHOT'}, label)
    assert.equal(validate(schema, bad), schemaValid, label)
  }
})

test('property: a snapshot with one changed or dropped value never crashes the resume or leaks text', () => {
  // Most changes break an invariant. One that does not describes another possible history, for example
  // `verified: true` for false: only a signature could tell, and that is the host's job.
  const f = positive.find(x => x.name === '11-warehouse-reseal')
  const {snapshot} = resumeInspect(createSnapshot(f.input.policy), sortedWithReplays(f.input.events), f.input.policy, {missing: f.input.missing})
  const paths = []
  const walk = (value, path) => {
    paths.push(path)
    if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) walk(value[key], [...path, key])
  }
  walk(snapshot, [])
  let rejected = 0
  let accepted = 0
  for (const path of paths.slice(1))
    for (const value of [undefined, null, -1, 0, 3, 1e300, NaN, '', 'zz-secret', true, [], {}, [[1, 2, 3]]]) {
      const copy = text(snapshot)
      let target = copy
      for (const key of path.slice(0, -1)) target = target[key]
      if (value === undefined) delete target[path.at(-1)]
      else target[path.at(-1)] = value
      try {
        resumeInspect(copy, [], f.input.policy)
        accepted++
      } catch (error) {
        assert.equal(error.name, 'FlowError', path.join('.'))
        assert(!/zz-secret/.test(error.message + error.stack))
        rejected++
      }
    }
  assert(rejected > 1000 && accepted < rejected / 20, JSON.stringify({rejected, accepted}))
})
