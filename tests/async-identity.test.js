// FL-13: optional asynchronous exact identity index for remote hosts in openFlow.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {
  FlowError,
  createMemoryAsyncIdentityIndex,
  createMemoryStore,
  inspectWindow,
  openFlow,
  policyDigest,
} from '../index.js'
import {crashStore} from './support/crash-store.js'
import {batches, legacyCheckpoint, makeBatches, policy} from './support/durable-input.js'
import {rng} from './support/random.js'

const plain = value => JSON.parse(JSON.stringify(value))
const checksOf = delivered => [...delivered.keys()].sort((a, b) => a - b).flatMap(n => delivered.get(n).checks)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

const gate = {
  scope: 'doc-1',
  complete: true,
  rules: [{id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit'}],
}
const ev = (id, step, seq, stream = 'doc-1') => ({id, stream, step, seq})
const story = [
  ev(1, 'review', 1),
  ev(2, 'review', 2),
  ev(3, 'edit', 3),
  ev(1, 'review', 4),
  ev(4, 'publish', 5),
]
const everyCut = length => Array.from({length: 1 << (length - 1)}, (_, mask) =>
  Array.from({length: length - 1}, (_, i) => i + 1).filter(i => mask & (1 << (i - 1))))

// An async index that shares the same power-loss clock as crashStore, so crashes can hit before
// or after any store write OR any index commit.
function crashAsyncIndex(backing, clock, crashes, {complete, delayMs = 0, reverse = false} = {}) {
  let dead = false
  const adapter = {
    async getMany(stream, ids) {
      if (delayMs) await delay(delayMs)
      if (dead) throw new Error('dead index process: secret-token')
      const out = await backing.getMany(stream, ids)
      return reverse ? [...out].reverse() : out
    },
    async commit(stream, entries) {
      if (delayMs) await delay(delayMs)
      if (dead) throw new Error('dead index process: secret-token')
      const mode = crashes.get(clock.writes++)
      if (mode === undefined) return backing.commit(stream, entries)
      dead = true
      if (mode === 'after') await backing.commit(stream, entries)
      throw new Error(`index power loss ${mode}: secret-token`)
    },
  }
  if (complete !== undefined) adapter.complete = complete
  return adapter
}

async function driveAsync(input, open, {rewind = 0} = {}) {
  const delivered = new Map()
  let restarts = 0
  let next = 0
  const deliver = ({batch, report}) => {
    if (delivered.has(batch)) assert.deepEqual(plain(report), delivered.get(batch), `batch ${batch} has one report`)
    delivered.set(batch, plain(report))
  }
  for (;;) {
    try {
      const flow = await open()
      if (flow.last) deliver(flow.last)
      while (next < input.length) {
        deliver(await flow.append(...input[next]))
        next++
      }
      await flow.checkpoint()
      return {delivered, snapshot: plain(flow.snapshot), restarts, batch: flow.batch, recovered: flow.recovered}
    } catch (error) {
      assert(error.code === 'ERR_STORAGE' || error.code === 'ERR_IDENTITY_INDEX', error.stack)
      assert(!/secret/.test(error.stack), 'adapter error text must not leak')
      restarts++
      next = Math.max(0, next - rewind)
    }
  }
}

test('FL-13: option validation rejects giving both indexes, invalid adapters, timeouts and signals', async () => {
  const store = {load() { throw new Error('touched') }, append() {}, checkpoint() {}}
  const syncIndex = {get: () => undefined, set() {}}
  const asyncIndex = createMemoryAsyncIdentityIndex()
  const bad = [
    {policy, store, identityIndex: syncIndex, asyncIdentityIndex: asyncIndex},
    {policy, store, asyncIdentityIndex: null},
    {policy, store, asyncIdentityIndex: 5},
    {policy, store, asyncIdentityIndex: {}},
    {policy, store, asyncIdentityIndex: {getMany: async () => []}},
    {policy, store, asyncIdentityIndex: {commit: async () => {}}},
    {policy, store, asyncIdentityIndex: {getMany: async () => [], commit: async () => {}, complete: 'yes'}},
    {policy, store, asyncIdentityIndex: []},
    {policy, store, asyncIdentityIndex: asyncIndex, indexTimeoutMs: 0},
    {policy, store, asyncIdentityIndex: asyncIndex, indexTimeoutMs: -5},
    {policy, store, asyncIdentityIndex: asyncIndex, indexTimeoutMs: 1.5},
    {policy, store, asyncIdentityIndex: asyncIndex, indexTimeoutMs: '10'},
    {policy, store, asyncIdentityIndex: asyncIndex, indexTimeoutMs: Number.POSITIVE_INFINITY},
    {policy, store, asyncIdentityIndex: asyncIndex, signal: {}},
    {policy, store, asyncIdentityIndex: asyncIndex, signal: null},
  ]
  for (const options of bad) await assert.rejects(openFlow(options), {code: 'ERR_INVALID_OPTIONS'})
  // A throwing getter on asyncIdentityIndex becomes ERR_IDENTITY_INDEX without leaking text.
  const hostile = Object.defineProperty({}, 'getMany', {get() { throw new Error('secret-db-dsn') }})
  await assert.rejects(openFlow({policy, store, asyncIdentityIndex: hostile}), error =>
    error instanceof FlowError && error.code === 'ERR_IDENTITY_INDEX' && !/secret/.test(String(error.stack)))
  // Polluted Object.prototype cannot supply commit or complete.
  Object.prototype.commit = async () => {}
  Object.prototype.complete = true
  try {
    await assert.rejects(openFlow({policy, store, asyncIdentityIndex: {getMany: async () => []}}), {code: 'ERR_INVALID_OPTIONS'})
  } finally {
    delete Object.prototype.commit
    delete Object.prototype.complete
  }
  // Invalid signal on append fails with ERR_INVALID_OPTIONS without touching index or store.
  const flow = await openFlow({policy, store: createMemoryStore(), asyncIdentityIndex: asyncIndex})
  await assert.rejects(flow.append([], {signal: {}}), {code: 'ERR_INVALID_OPTIONS'})
})

test('FL-13: strict order is getMany once -> decide -> journal -> commit -> checkpoint; recovery skips getMany', async () => {
  const trace = []
  const baseStore = createMemoryStore()
  const baseIndex = createMemoryAsyncIdentityIndex()
  const store = {
    load: stream => { trace.push('load'); return baseStore.load(stream) },
    append: (stream, record, ctx) => { trace.push(`journal:${ctx.batch}`); return baseStore.append(stream, record, ctx) },
    checkpoint: (stream, text, ctx) => { trace.push(`checkpoint:${ctx.batch}`); return baseStore.checkpoint(stream, text, ctx) },
  }
  const asyncIdentityIndex = {
    getMany: (stream, ids) => { trace.push(`getMany:${ids.length}`); return baseIndex.getMany(stream, ids) },
    commit: (stream, entries) => { trace.push(`commit:${entries.length}`); return baseIndex.commit(stream, entries) },
  }
  const flow = await openFlow({policy: gate, store, asyncIdentityIndex, checkpointEvery: 2, maxIdentityEntries: 0})
  await flow.append([ev(1, 'review', 1), ev(2, 'review', 2), ev(3, 'edit', 3)])
  assert.deepEqual(trace, ['load', 'getMany:3', 'journal:1', 'commit:3'])

  // A conflicting batch reads getMany once, decides conflict, and writes nothing.
  trace.length = 0
  await assert.rejects(flow.append([ev(1, 'review', 4), ev(4, 'publish', 5)]), {code: 'ERR_CONFLICTING_REPLAY'})
  assert.deepEqual(trace, ['getMany:3']) // ids [1, 4, 3 (anchor)]

  // Second valid batch triggers checkpoint AFTER commit.
  trace.length = 0
  await flow.append([ev(9, 'review', 4), ev(4, 'publish', 5)])
  assert.deepEqual(trace, ['getMany:3', 'journal:2', 'commit:2', 'checkpoint:2'])

  // Third batch stays in journal; reopening verifies the checkpoint's confirmed anchor once before
  // replaying journal commits idempotently without re-querying recorded batch answers.
  trace.length = 0
  await flow.append([ev(10, 'edit', 6)])
  assert.deepEqual(trace, ['getMany:2', 'journal:3', 'commit:1'])

  trace.length = 0
  const reopened = await openFlow({policy: gate, store, asyncIdentityIndex, checkpointEvery: 2, maxIdentityEntries: 0})
  assert.deepEqual(trace, ['load', 'getMany:1', 'commit:1'])
  assert.equal(reopened.recovered.replayed, 1)
  assert.equal(reopened.batch, 3)
  assert.deepEqual(plain(reopened.snapshot), plain(flow.snapshot))

  // With multiple uncheckpointed journal records, recovery still performs only ONE getMany for the
  // confirmed checkpoint anchor and coalesces all pending entries into ONE deduplicated, ordered commit.
  const store2 = createMemoryStore()
  const idx2 = createMemoryAsyncIdentityIndex()
  const trace2 = []
  const committedEntries = []
  const watched2 = {
    getMany: (s, ids) => { trace2.push(`getMany:${ids.length}`); return idx2.getMany(s, ids) },
    commit: (s, entries) => { trace2.push(`commit:${entries.length}`); committedEntries.push(entries); return idx2.commit(s, entries) },
  }
  const f2 = await openFlow({policy: gate, store: store2, asyncIdentityIndex: watched2, checkpointEvery: 10, maxIdentityEntries: 0})
  await f2.append([ev(1, 'review', 1), ev(2, 'edit', 2)])
  await f2.checkpoint()
  await f2.append([ev(3, 'review', 3)])
  await f2.append([ev(4, 'edit', 4)])
  await f2.append([ev(5, 'review', 5), ev(6, 'publish', 6)])
  trace2.length = 0
  committedEntries.length = 0
  const r2 = await openFlow({policy: gate, store: store2, asyncIdentityIndex: watched2, checkpointEvery: 10, maxIdentityEntries: 0})
  assert.deepEqual(trace2, ['getMany:1', 'commit:4'])
  assert.deepEqual(committedEntries[0].map(e => [e.seq, e.id]), [[3, 3], [4, 4], [5, 5], [6, 6]])
  assert.equal(r2.recovered.replayed, 3)
})

test('FL-13: getMany missing, extra, duplicated or malformed answers fail with ERR_IDENTITY_INDEX and record nothing', async () => {
  const baseStore = createMemoryStore()
  const baseIndex = createMemoryAsyncIdentityIndex()
  const flow0 = await openFlow({policy: gate, store: baseStore, asyncIdentityIndex: baseIndex, maxIdentityEntries: 0})
  await flow0.append([ev(1, 'review', 1), ev(2, 'review', 2), ev(3, 'edit', 3)])

  const makeFlow = getMany => openFlow({
    policy: gate,
    store: baseStore,
    asyncIdentityIndex: {
      getMany,
      commit: (s, entries) => baseIndex.commit(s, entries),
    },
    maxIdentityEntries: 0,
  })
  // Note: query ids for batch [ev(10, 'review', 4), ev(11, 'publish', 5)] are [10, 11, 3 (anchor)].
  const batch = [ev(10, 'review', 4), ev(11, 'publish', 5)]
  const good = [
    {id: 10, record: null},
    {id: 11, record: null},
    {id: 3, record: {seq: 3, step: 'edit'}},
  ]
  const sparse = [...good]
  delete sparse[1]
  const badReplies = [
    null,
    undefined,
    'not-an-array',
    {},
    new Map([[10, null], [11, null], [3, {seq: 3, step: 'edit'}]]),
    good.slice(0, 2), // missing anchor answer
    good.slice(1), // missing non-anchor batch event answer (keeps anchor)
    [...good, {id: 99, record: null}], // extra answer
    [good[0], good[0], good[1], good[2]], // duplicated answer
    [{id: '10', record: null}, good[1], good[2]], // type mismatch: string '10' != number 10
    [{id: 10}, good[1], good[2]], // missing record key
    [{id: 10, record: undefined}, good[1], good[2]], // undefined instead of null
    [{id: 10, record: null, extra: 1}, good[1], good[2]], // extra key on item
    [{id: 10, record: {seq: -1, step: 'review'}}, good[1], good[2]], // negative seq
    [{id: 10, record: {seq: 1, step: ''}}, good[1], good[2]], // blank step
    [{id: 10, record: {seq: 1, step: 'review', extra: 1}}, good[1], good[2]], // extra key on record
    [good[0], good[1], {id: 3, record: null}], // lost anchor
    [good[0], good[1], {id: 3, record: {seq: 3, step: 'review'}}], // wrong anchor step
    sparse, // sparse array
  ]
  const beforeDisk = await baseStore.load('doc-1')
  for (const reply of badReplies) {
    const flow = await makeFlow(async () => reply)
    await assert.rejects(flow.append(batch), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(flow.batch, 1)
    assert.deepEqual(await baseStore.load('doc-1'), beforeDisk, 'nothing recorded on malformed reply')
  }
  // Polluted Array.prototype cannot fill holes in sparse getMany replies.
  Array.prototype[1] = good[1]
  try {
    const flow = await makeFlow(async () => sparse)
    await assert.rejects(flow.append(batch), {code: 'ERR_IDENTITY_INDEX'})
  } finally {
    delete Array.prototype[1]
  }
  // Batch-1 (anchor-less) missing answer must also fail with ERR_IDENTITY_INDEX and record nothing.
  const freshStore = createMemoryStore()
  const freshFlow = await openFlow({
    policy: gate,
    store: freshStore,
    asyncIdentityIndex: {
      getMany: async () => [{id: 1, record: null}], // omits requested id 2
      commit: async () => {},
    },
    maxIdentityEntries: 0,
  })
  await assert.rejects(freshFlow.append([ev(1, 'review', 1), ev(2, 'publish', 2)]), {code: 'ERR_IDENTITY_INDEX'})
  assert.deepEqual(await freshStore.load('doc-1'), {checkpoint: null, journal: []})

  // Reordered valid replies succeed deterministically.
  const reversed = await makeFlow(async () => [...good].reverse())
  const res = await reversed.append(batch)
  assert.equal(res.batch, 2)
  assert.equal(res.report.checks[0].status, 'observed')
})

test('FL-13: conflicting index answers against batch or snapshot are deterministic in any getMany order', async () => {
  const baseStore = createMemoryStore()
  const baseIndex = createMemoryAsyncIdentityIndex()
  const flow = await openFlow({policy: gate, store: baseStore, asyncIdentityIndex: baseIndex, maxIdentityEntries: 10})
  await flow.append([ev(1, 'review', 1), ev(2, 'edit', 2)])

  // Batch conflicts with index record (id 10 already known at seq 0) in every answer permutation.
  const perms = [
    [{id: 10, record: {seq: 0, step: 'review'}}, {id: 11, record: null}, {id: 2, record: {seq: 2, step: 'edit'}}],
    [{id: 2, record: {seq: 2, step: 'edit'}}, {id: 11, record: null}, {id: 10, record: {seq: 0, step: 'review'}}],
    [{id: 11, record: null}, {id: 10, record: {seq: 0, step: 'review'}}, {id: 2, record: {seq: 2, step: 'edit'}}],
  ]
  for (const answers of perms) {
    const f = await openFlow({
      policy: gate,
      store: baseStore,
      asyncIdentityIndex: {getMany: async () => answers, commit: async () => {}},
      maxIdentityEntries: 10,
    })
    await assert.rejects(f.append([ev(10, 'review', 3), ev(11, 'publish', 4)]), {code: 'ERR_CONFLICTING_REPLAY'})
    assert.equal(f.batch, 1)
  }

  // Index answer conflicts with snapshot-held event (id 1 is held at seq 1 review, index claims seq 99 edit).
  const snapPerms = [
    [{id: 1, record: {seq: 99, step: 'edit'}}, {id: 2, record: {seq: 2, step: 'edit'}}],
    [{id: 2, record: {seq: 2, step: 'edit'}}, {id: 1, record: {seq: 99, step: 'edit'}}],
  ]
  for (const answers of snapPerms) {
    const f = await openFlow({
      policy: gate,
      store: baseStore,
      asyncIdentityIndex: {getMany: async () => answers, commit: async () => {}},
      maxIdentityEntries: 10,
    })
    await assert.rejects(f.append([ev(1, 'review', 1)]), {code: 'ERR_CONFLICTING_REPLAY'})
    assert.equal(f.batch, 1)
  }
})

test('FL-13: review,review,edit,review,publish (ids 1,2,3,1,4) never restores review at any split, slow index, or after crash', async () => {
  // Explicitly verify split after edit (cut [3]) AND every other split (16 cuts total).
  for (const cuts of everyCut(story.length)) {
    const bounds = [0, ...cuts, story.length]
    const chunks = []
    for (let i = 0; i + 1 < bounds.length; i++) chunks.push(story.slice(bounds[i], bounds[i + 1]))

    // 1. Without index (maxIdentityEntries: 0): duplicate never produces 'observed'.
    const noIdxStore = createMemoryStore()
    const noIdxFlow = await openFlow({policy: gate, store: noIdxStore, maxIdentityEntries: 0})
    let noIdxErr = null
    const noIdxChecks = []
    for (const chunk of chunks) {
      try {
        noIdxChecks.push(...(await noIdxFlow.append(chunk)).report.checks)
      } catch (e) {
        noIdxErr = e
        break
      }
    }
    if (noIdxErr) assert.equal(noIdxErr.code, 'ERR_CONFLICTING_REPLAY')
    assert(noIdxChecks.every(c => c.status !== 'observed'), `no index cuts ${cuts}`)

    // 2. With sync identityIndex: always ERR_CONFLICTING_REPLAY.
    const syncRecords = new Map()
    const syncIdx = {get: (_, id) => syncRecords.get(id), set: (_, id, rec) => { syncRecords.set(id, rec) }}
    const syncFlow = await openFlow({policy: gate, store: createMemoryStore(), identityIndex: syncIdx, maxIdentityEntries: 0})
    let syncErr = null
    for (const chunk of chunks) {
      try {
        await syncFlow.append(chunk)
      } catch (e) {
        syncErr = e
        break
      }
    }
    assert.equal(syncErr?.code, 'ERR_CONFLICTING_REPLAY', `sync index cuts ${cuts}`)

    // 3. With asyncIdentityIndex (fast and slow): always ERR_CONFLICTING_REPLAY, never observed.
    for (const delayMs of [0, 2]) {
      const store = createMemoryStore()
      const base = createMemoryAsyncIdentityIndex()
      const slow = {
        async getMany(s, ids) { if (delayMs) await delay(delayMs); return (await base.getMany(s, ids)).reverse() },
        async commit(s, entries) { if (delayMs) await delay(delayMs); return base.commit(s, entries) },
      }
      const flow = await openFlow({policy: gate, store, asyncIdentityIndex: slow, maxIdentityEntries: 0})
      let asyncErr = null
      const asyncChecks = []
      for (const chunk of chunks) {
        try {
          asyncChecks.push(...(await flow.append(chunk)).report.checks)
        } catch (e) {
          asyncErr = e
          break
        }
      }
      assert.equal(asyncErr?.code, 'ERR_CONFLICTING_REPLAY', `async index delay=${delayMs} cuts ${cuts}`)
      assert(asyncChecks.every(c => c.status !== 'observed'))
    }
  }

  // 4. Split right after edit ([1,2,3] then [1,4]), crashing before/after journal and before/after index commit!
  for (const [at, mode] of [[0, 'before'], [0, 'after'], [1, 'before'], [1, 'after']]) {
    const disk = new Map()
    const backing = createMemoryAsyncIdentityIndex()
    const clock = {writes: 0}
    const crashes = new Map([[at, mode]])
    const open = () => openFlow({
      policy: gate,
      store: crashStore(disk, clock, crashes),
      asyncIdentityIndex: crashAsyncIndex(backing, clock, crashes),
      maxIdentityEntries: 0,
    })
    let flow = await open()
    try {
      await flow.append(story.slice(0, 3))
    } catch (e) {
      assert(e.code === 'ERR_STORAGE' || e.code === 'ERR_IDENTITY_INDEX')
      flow = await open()
      await flow.append(story.slice(0, 3))
    }
    await assert.rejects(flow.append(story.slice(3)), {code: 'ERR_CONFLICTING_REPLAY'}, `crash ${at} ${mode}`)
  }
})

test('FL-13: batch parity at every split of small streams with gaps, random ids and conflicts', async () => {
  const random = rng(1313)
  const smallPolicy = {
    scope: 'p',
    complete: true,
    rules: [{id: 'r', before: 'publish', require: ['review'], reset: 'edit'}],
  }
  const steps = ['review', 'edit', 'publish', 'note']
  for (let round = 0; round < 30; round++) {
    const len = 5
    const ids = Array.from({length: len}, (_, i) => `k-${Math.floor(random() * 1000)}-${i}`)
    const events = []
    const missing = []
    let seq = 0
    for (let i = 0; i < len; i++) {
      if (random() < 0.25) { missing.push([seq, seq]); seq++ }
      const id = i > 0 && random() < 0.2 ? events[Math.floor(random() * i)].id : ids[i]
      events.push({id, stream: 'p', step: steps[Math.floor(random() * steps.length)], seq})
      seq++
    }
    let batchReport = null
    let batchError = null
    try {
      batchReport = plain(inspectWindow(events, smallPolicy, {missing}))
    } catch (e) {
      batchError = e.code
    }
    for (const cuts of everyCut(events.length)) {
      const bounds = [0, ...cuts, events.length]
      const store = createMemoryStore()
      const index = createMemoryAsyncIdentityIndex()
      const flow = await openFlow({policy: smallPolicy, store, asyncIdentityIndex: index, maxIdentityEntries: 0, checkpointEvery: 2})
      const checks = []
      let lastReport = null
      let err = null
      for (let i = 0; i + 1 < bounds.length; i++) {
        const chunk = events.slice(bounds[i], bounds[i + 1])
        const from = i === 0 ? -1 : events[bounds[i] - 1].seq
        const to = chunk[chunk.length - 1].seq
        const chunkMissing = missing.filter(([s]) => s > from && s < to)
        try {
          const res = await flow.append(chunk, {missing: chunkMissing})
          checks.push(...plain(res.report.checks))
          lastReport = plain(res.report)
        } catch (e) {
          err = e.code
          break
        }
      }
      if (batchError) {
        assert.equal(err, batchError, `round ${round} cuts ${cuts}`)
      } else {
        assert.equal(err, null, `round ${round} cuts ${cuts}`)
        assert.deepEqual(checks, batchReport.checks, `round ${round} cuts ${cuts}`)
        assert.deepEqual(lastReport.untriggered, batchReport.untriggered, `round ${round} cuts ${cuts}`)
        assert.deepEqual(lastReport.undetermined, batchReport.undetermined, `round ${round} cuts ${cuts}`)
        assert.deepEqual(lastReport.coverage, batchReport.coverage, `round ${round} cuts ${cuts}`)
      }
    }
  }
})

test('FL-13: full FL-09 crash matrix with asyncIdentityIndex (every single crash and every pair, store + index writes)', async () => {
  const input = makeBatches(5, 12, {id: seq => `id-${(seq * 7919) % 1009}`})
  const make = crashes => {
    const disk = new Map()
    const backing = createMemoryAsyncIdentityIndex()
    const clock = {writes: 0}
    return {
      disk,
      backing,
      clock,
      open: () => openFlow({
        policy,
        store: crashStore(disk, clock, crashes),
        asyncIdentityIndex: crashAsyncIndex(backing, clock, crashes),
        checkpointEvery: 3,
        maxIdentityEntries: 0,
        maxRanges: 2,
      }),
    }
  }
  const quiet = make(new Map())
  const truth = await driveAsync(input, quiet.open)
  const writes = quiet.clock.writes
  // 12 journal writes + 12 index commits + 4 checkpoints = 28 writes!
  assert.equal(writes, 28, '12 journal records, 12 index commits, 4 checkpoints')
  const events = input.flatMap(([list]) => list)
  const missing = input.flatMap(([, options]) => options?.missing ?? [])
  assert.deepEqual(checksOf(truth.delivered), plain(inspectWindow(events, policy, {missing}).checks))

  // Identify checkpoint write indices (every 7th write: j, c, j, c, j, c, cp -> 6, 13, 20, 27).
  const modesOf = w => (w % 7 === 6 ? ['before', 'after', 'between'] : ['before', 'after'])

  // Every single crash and every pair of crashes across store AND index writes!
  const plans = []
  for (let a = 0; a < writes; a++) {
    for (const first of modesOf(a)) {
      plans.push([[a, first]])
      for (let b = a + 1; b < writes; b++) {
        for (const second of modesOf(b)) plans.push([[a, first], [b, second]])
      }
    }
  }
  let restarts = 0
  for (const plan of plans) {
    const world = make(new Map(plan))
    const run = await driveAsync(input, world.open)
    const label = JSON.stringify(plan)
    assert.deepEqual([...run.delivered].sort((a, b) => a[0] - b[0]), [...truth.delivered], label)
    assert.deepEqual(run.snapshot, truth.snapshot, label)
    assert(run.restarts >= 1, label)
    restarts += run.restarts
  }
  assert(plans.length > 1500 && restarts > 2500, `${plans.length} plans, ${restarts} restarts`)

  // Replayed approval after recovery is still rejected at every single crash point.
  for (let at = 0; at < writes; at++) {
    for (const mode of modesOf(at)) {
      const world = make(new Map([[at, mode]]))
      const run = await driveAsync(input, world.open)
      assert.deepEqual(checksOf(run.delivered), checksOf(truth.delivered), `single ${at} ${mode}`)
      assert.deepEqual(run.snapshot, truth.snapshot, `single ${at} ${mode}`)
      const flow = await world.open()
      await assert.rejects(flow.append([{...events[0], seq: 10000}]), {code: 'ERR_CONFLICTING_REPLAY'})
    }
  }
})

test('FL-13: crash loop and redelivery of older batches with asyncIdentityIndex', async () => {
  const input = makeBatches(5, 12, {id: seq => `id-${(seq * 7919) % 1009}`})
  const make = crashes => {
    const disk = new Map()
    const backing = createMemoryAsyncIdentityIndex()
    const clock = {writes: 0}
    return {
      clock,
      open: () => openFlow({
        policy,
        store: crashStore(disk, clock, crashes),
        asyncIdentityIndex: crashAsyncIndex(backing, clock, crashes),
        checkpointEvery: 3,
        maxIdentityEntries: 0,
      }),
    }
  }
  const quiet = make(new Map())
  const truth = await driveAsync(input, quiet.open)
  // Ten crashes in a row across store + index writes, then recovery.
  for (const mode of ['before', 'after']) {
    const crashes = new Map(Array.from({length: 10}, (_, i) => [i, mode]))
    const run = await driveAsync(input, make(crashes).open)
    assert.deepEqual(run.snapshot, truth.snapshot)
    assert.deepEqual(checksOf(run.delivered), checksOf(truth.delivered))
  }
  // Redelivery of older batches (rewind 3) after any crash changes no check and no state.
  for (let at = 0; at < quiet.clock.writes; at++) {
    const modes = at % 7 === 6 ? ['before', 'after', 'between'] : ['before', 'after']
    for (const mode of modes) {
      const run = await driveAsync(input, make(new Map([[at, mode]])).open, {rewind: 3})
      assert.deepEqual(checksOf(run.delivered), checksOf(truth.delivered), `rewind ${at} ${mode}`)
      assert.deepEqual(run.snapshot, truth.snapshot, `rewind ${at} ${mode}`)
    }
  }
})

test('FL-13: timeout after successful commit, rejected promises, never-settling promises and AbortSignal', async () => {
  // 1. Timeout AFTER a successful commit: flow stops, checkpoint does not advance, reopen is exact, retry is idempotent.
  const store = createMemoryStore()
  const backing = createMemoryAsyncIdentityIndex()
  let hangAfterCommit = false
  let checkpoints = 0
  const watchedStore = {
    load: s => store.load(s),
    append: (s, r, ctx) => store.append(s, r, ctx),
    checkpoint: (s, t, ctx) => { checkpoints++; return store.checkpoint(s, t, ctx) },
  }
  const flakyIndex = {
    getMany: (s, ids) => backing.getMany(s, ids),
    async commit(s, entries) {
      await backing.commit(s, entries)
      if (hangAfterCommit) return new Promise(() => {}) // never settles AFTER commit succeeded!
    },
  }
  const flow = await openFlow({
    policy: gate,
    store: watchedStore,
    asyncIdentityIndex: flakyIndex,
    checkpointEvery: 2,
    indexTimeoutMs: 25,
    maxIdentityEntries: 0,
  })
  await flow.append([ev(1, 'review', 1), ev(2, 'review', 2), ev(3, 'edit', 3)])
  assert.equal(checkpoints, 0)

  hangAfterCommit = true
  // Batch 2 would trigger checkpoint (checkpointEvery: 2), but commit times out after writing!
  const batch2 = [ev(9, 'review', 4), ev(4, 'publish', 5)]
  await assert.rejects(flow.append(batch2), {code: 'ERR_IDENTITY_INDEX'})
  assert.equal(flow.batch, 1, 'flow state did not advance on uncertain commit')
  assert.equal(checkpoints, 0, 'checkpoint MUST NOT advance after commit failure')
  // Stopped flow rejects further calls until reopened.
  hangAfterCommit = false
  await assert.rejects(flow.append(batch2), {code: 'ERR_IDENTITY_INDEX'})
  await assert.rejects(flow.checkpoint(), {code: 'ERR_IDENTITY_INDEX'})

  // Reopen: recovery replays batch 2 into index idempotently (no error even though already written!).
  const reopened = await openFlow({
    policy: gate,
    store: watchedStore,
    asyncIdentityIndex: flakyIndex,
    checkpointEvery: 2,
    indexTimeoutMs: 25,
    maxIdentityEntries: 0,
  })
  assert.equal(reopened.batch, 2)
  assert.equal(reopened.recovered.replayed, 2)
  assert.equal(reopened.last.report.checks[0].status, 'observed')
  // Retry of batch 2 is idempotent and does not write a 3rd journal record.
  const retry = await reopened.append(batch2)
  assert.deepEqual([retry.batch, retry.replayed], [2, true])
  assert.equal((await store.load('doc-1')).journal.length, 2)
  // Duplicate of id 1 is still caught!
  await assert.rejects(reopened.append([ev(1, 'review', 6)]), {code: 'ERR_CONFLICTING_REPLAY'})

  // 2. Rejected promise on getMany leaves flow healthy and records nothing.
  let rejectGet = true
  const flow2 = await openFlow({
    policy: gate,
    store: createMemoryStore(),
    asyncIdentityIndex: {
      async getMany(s, ids) {
        if (rejectGet) throw new Error('secret-network-reset')
        return createMemoryAsyncIdentityIndex().getMany(s, ids)
      },
      async commit() {},
    },
  })
  await assert.rejects(flow2.append([ev(1, 'review', 1)]), error =>
    error.code === 'ERR_IDENTITY_INDEX' && !/secret/.test(String(error.stack)))
  assert.equal(flow2.batch, 0)
  rejectGet = false
  const ok = await flow2.append([ev(1, 'review', 1)])
  assert.equal(ok.batch, 1)

  // 3. Never-settling getMany cancelled by host AbortSignal, forwarding abort to adapter.
  let adapterAborted = false
  const controller = new AbortController()
  const flow3 = await openFlow({
    policy: gate,
    store: createMemoryStore(),
    asyncIdentityIndex: {
      getMany(s, ids, opts) {
        return new Promise(() => {
          opts?.signal?.addEventListener('abort', () => { adapterAborted = true })
        })
      },
      async commit() {},
    },
  })
  setTimeout(() => controller.abort(), 15)
  await assert.rejects(flow3.append([ev(1, 'review', 1)], {signal: controller.signal}), {code: 'ERR_IDENTITY_INDEX'})
  assert.equal(adapterAborted, true)
  assert.equal(flow3.batch, 0)

  // 4. Already-aborted signal on openFlow recovery stops without calling commit.
  let commitCalled = false
  const store4 = createMemoryStore()
  const init4 = await openFlow({policy: gate, store: store4, asyncIdentityIndex: createMemoryAsyncIdentityIndex()})
  await init4.append([ev(1, 'review', 1)])
  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  await assert.rejects(openFlow({
    policy: gate,
    store: store4,
    asyncIdentityIndex: {
      getMany: async () => [],
      commit: async () => { commitCalled = true },
    },
    signal: alreadyAborted.signal,
  }), {code: 'ERR_IDENTITY_INDEX'})
  assert.equal(commitCalled, false)
})

test('FL-13: delayed and out-of-order resolving replies keep deterministic order', async () => {
  const store = createMemoryStore()
  const backing = createMemoryAsyncIdentityIndex()
  // Queue two appends without awaiting; make the first batch's getMany slower than the second.
  let call = 0
  const delayed = {
    async getMany(s, ids) {
      call++
      await delay(call === 1 ? 25 : 2)
      return (await backing.getMany(s, ids)).reverse()
    },
    async commit(s, entries) {
      await delay(5)
      return backing.commit(s, entries)
    },
  }
  const flow = await openFlow({policy: gate, store, asyncIdentityIndex: delayed, maxIdentityEntries: 0})
  const [r1, r2, r3] = await Promise.all([
    flow.append([ev(1, 'review', 1)]),
    flow.append([ev(2, 'edit', 2)]),
    flow.append([ev(3, 'review', 3), ev(4, 'publish', 4)]),
  ])
  assert.deepEqual([r1.batch, r2.batch, r3.batch], [1, 2, 3])
  assert.equal(r3.report.checks[0].status, 'observed')
  // Conflicting replay queued right behind still fails deterministically.
  await assert.rejects(flow.append([ev(1, 'review', 5)]), {code: 'ERR_CONFLICTING_REPLAY'})
})

test('FL-13: two writers at one sequence — CAS store + conditional-put index accept at most one history; loser gets ERR_CONCURRENT_WRITE and can reopen', async () => {
  // Barrier ensures BOTH writers finish getMany before EITHER hits store.append!
  const makeBarrier = () => {
    let arrived = 0
    let release
    const ready = new Promise(r => { release = r })
    return async () => {
      arrived++
      if (arrived === 2) release()
      await ready
    }
  }

  for (const [label, batchA, batchB] of [
    ['different ids at same seq', [ev('a1', 'review', 1)], [ev('b1', 'edit', 1)]],
    ['same id with different step at same seq', [ev('same', 'review', 1)], [ev('same', 'edit', 1)]],
  ]) {
    const store = createMemoryStore()
    const baseIndex = createMemoryAsyncIdentityIndex()
    const barrier = makeBarrier()
    let commits = 0
    const racingIndex = {
      async getMany(s, ids) {
        const res = await baseIndex.getMany(s, ids)
        await barrier()
        return res
      },
      async commit(s, entries) {
        commits++
        return baseIndex.commit(s, entries)
      },
    }
    const writerA = await openFlow({policy: gate, store, asyncIdentityIndex: racingIndex, maxIdentityEntries: 0})
    const writerB = await openFlow({policy: gate, store, asyncIdentityIndex: racingIndex, maxIdentityEntries: 0})

    const settled = await Promise.allSettled([writerA.append(batchA), writerB.append(batchB)])
    const winners = settled.filter(r => r.status === 'fulfilled')
    const losers = settled.filter(r => r.status === 'rejected')
    assert.equal(winners.length, 1, `${label}: exactly one writer wins`)
    assert.equal(losers.length, 1, `${label}: exactly one writer loses`)
    assert.equal(losers[0].reason.code, 'ERR_CONCURRENT_WRITE', `${label}: loser gets stable code`)
    assert.equal(commits, 1, `${label}: loser never commits to index`)

    // Loser's flow instance is stopped until reopened.
    const loserFlow = settled[0].status === 'rejected' ? writerA : writerB
    await assert.rejects(loserFlow.append([ev('c1', 'publish', 2)]), {code: 'ERR_CONCURRENT_WRITE'})

    // Reopening sees ONLY the winner's history in store and index!
    const reopened = await openFlow({policy: gate, store, asyncIdentityIndex: baseIndex, maxIdentityEntries: 0})
    assert.equal(reopened.batch, 1)
    const winnerBatch = settled[0].status === 'fulfilled' ? batchA : batchB
    const loserBatch = settled[0].status === 'fulfilled' ? batchB : batchA
    assert.equal(reopened.snapshot.last.id, winnerBatch[0].id)
    assert.equal(reopened.snapshot.last.step, winnerBatch[0].step)
    // Loser's conflicting event at seq 1 is rejected after reopen.
    await assert.rejects(reopened.append(loserBatch), error =>
      error.code === 'ERR_AMBIGUOUS_SEQUENCE' || error.code === 'ERR_CONFLICTING_REPLAY')
    // Continuing from the winner's state works cleanly.
    const next = await reopened.append([ev('next', 'publish', 2)])
    assert.equal(next.batch, 2)
  }

  // Defense in depth: conditional put on index alone rejects conflicting write atomically with ERR_CONCURRENT_WRITE.
  const index = createMemoryAsyncIdentityIndex()
  await index.commit('doc-1', [{id: 'a1', seq: 1, step: 'review'}])
  // Exact replay is idempotent.
  await index.commit('doc-1', [{id: 'a1', seq: 1, step: 'review'}])
  // Conflicting id or conflicting seq rejects the WHOLE batch atomically (even the non-conflicting first entry).
  await assert.rejects(
    index.commit('doc-1', [{id: 'clean', seq: 2, step: 'edit'}, {id: 'b1', seq: 1, step: 'edit'}]),
    {code: 'ERR_CONCURRENT_WRITE'},
  )
  const check = await index.getMany('doc-1', ['clean', 'a1', 'b1'])
  assert.deepEqual(check, [
    {id: 'clean', record: null},
    {id: 'a1', record: {seq: 1, step: 'review'}},
    {id: 'b1', record: null},
  ])

  // If a non-CAS store let a stale writer slip past append, conditional-put index still rejects it and stops the flow.
  const dumbStore = (() => {
    const journal = []
    return {
      load: async () => ({checkpoint: null, journal: [...journal]}),
      append: async (_, record) => { journal.push(record) },
      checkpoint: async () => {},
    }
  })()
  const prefilled = createMemoryAsyncIdentityIndex()
  await prefilled.commit('doc-1', [{id: 'other', seq: 1, step: 'edit'}])
  const staleFlow = await openFlow({
    policy: gate,
    store: dumbStore,
    asyncIdentityIndex: {
      // Simulate a stale read that missed 'other' before racing on commit.
      getMany: async (_, ids) => ids.map(id => ({id, record: null})),
      commit: (s, entries) => prefilled.commit(s, entries),
    },
  })
  await assert.rejects(staleFlow.append([ev('mine', 'review', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
  assert.equal(staleFlow.batch, 0)
  await assert.rejects(staleFlow.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
})

test('FL-13: store checkpoint CAS never drops newer journal records or regresses checkpoint', async () => {
  const store = createMemoryStore()
  const idx = createMemoryAsyncIdentityIndex()
  const flow = await openFlow({policy: gate, store, asyncIdentityIndex: idx, checkpointEvery: 10})
  await flow.append([ev(1, 'review', 1)])
  await flow.append([ev(2, 'edit', 2)])
  const loaded1 = await store.load('doc-1')
  assert.equal(loaded1.journal.length, 2)

  // Stale writer attempts to checkpoint at batch 1 while batch 2 is already in journal: batch 2 survives!
  const staleFlow = await openFlow({
    policy: gate,
    store: {
      load: async () => ({checkpoint: null, journal: [loaded1.journal[0]]}),
      append: (s, r, ctx) => store.append(s, r, ctx),
      checkpoint: (s, t, ctx) => store.checkpoint(s, t, ctx),
    },
    asyncIdentityIndex: idx,
    checkpointEvery: 10,
  })
  await staleFlow.checkpoint()
  const after = await openFlow({policy: gate, store, asyncIdentityIndex: idx})
  assert.equal(after.batch, 2)
  assert.equal(after.snapshot.last.id, 2)

  // Checkpoint batch 2, then stale writer cannot regress checkpoint back to batch 1.
  await after.checkpoint()
  await assert.rejects(
    store.checkpoint('doc-1', 'stale', {batch: 1, expectedBatch: 0}),
    {code: 'ERR_CONCURRENT_WRITE'},
  )
})

test('FL-13: attaching or detaching asyncIdentityIndex between runs preserves recorded reports', async () => {
  const store = createMemoryStore()
  const flow1 = await openFlow({policy: gate, store, maxIdentityEntries: 0})
  const r1 = await flow1.append([ev(1, 'review', 1), ev(2, 'review', 2), ev(3, 'edit', 3)])
  const r2 = await flow1.append([ev(1, 'review', 4), ev(4, 'publish', 5)]) // accepted with doubt (no index)
  assert.equal(r2.report.checks[0].status, 'unknown')

  // Reopen with a complete async index: recorded report r2 does NOT flip to observed!
  const completeIdx = createMemoryAsyncIdentityIndex()
  await completeIdx.commit('doc-1', [
    {id: 1, seq: 1, step: 'review'},
    {id: 2, seq: 2, step: 'review'},
    {id: 3, seq: 3, step: 'edit'},
  ])
  const completeAdapter = {
    complete: true,
    getMany: (s, ids) => completeIdx.getMany(s, ids),
    commit: (s, entries) => completeIdx.commit(s, entries),
  }
  const flow2 = await openFlow({policy: gate, store, asyncIdentityIndex: completeAdapter, maxIdentityEntries: 0})
  assert.deepEqual(plain(flow2.last), {...plain(r2), replayed: true})
  assert.deepEqual(plain(flow2.snapshot), plain(flow1.snapshot))
  // New batch with id 1 is now caught as conflict by the attached index!
  await assert.rejects(flow2.append([ev(1, 'review', 6)]), {code: 'ERR_CONFLICTING_REPLAY'})
  // Existing doubt on record stays unknown until replaced by fresh events.
  const r3 = await flow2.append([ev(5, 'publish', 6)])
  assert.equal(r3.report.checks[0].status, 'unknown')
  const r4 = await flow2.append([ev(6, 'review', 7), ev(7, 'publish', 8)])
  assert.equal(r4.report.checks[0].status, 'observed')
  assert.equal(r1.batch, 1)
})

test('FL-13: commit failure -> detached reopen -> checkpoint -> reattach preserves uncommitted entries (before & after write)', async () => {
  for (const mode of ['before', 'after']) {
    for (const maxIdentityEntries of [undefined, 0]) {
      // Case 1: commit fails, detached reopen appends & triggers checkpointEvery: 1, then reattach.
      const store = createMemoryStore()
      const backing = createMemoryAsyncIdentityIndex()
      let down = true
      const remote = {
        getMany: (s, ids) => backing.getMany(s, ids),
        commit: async (s, entries) => {
          if (down) {
            if (mode === 'after') await backing.commit(s, entries)
            throw new Error('remote down')
          }
          return backing.commit(s, entries)
        },
      }
      const opts = {policy: gate, store, checkpointEvery: 1, ...(maxIdentityEntries === undefined ? {} : {maxIdentityEntries})}
      const f1 = await openFlow({...opts, asyncIdentityIndex: remote})
      await assert.rejects(f1.append([ev(1, 'review', 1)]), {code: 'ERR_IDENTITY_INDEX'})

      // Detached reopen adopts the journaled batch and checkpoints after a detached append.
      const f2 = await openFlow(opts)
      assert.equal(f2.batch, 1)
      const r2 = await f2.append([ev(2, 'edit', 2)])
      assert.equal(r2.batch, 2)
      assert.equal((await store.load('doc-1')).journal.length, 0)

      // Remote returns: reattached openFlow replays uncommitted entries before adopting new batches.
      down = false
      const f3 = await openFlow({...opts, asyncIdentityIndex: remote})
      const r3 = await f3.append([ev(3, 'review', 3)])
      assert.equal(r3.batch, 3)
      const stored = await backing.getMany('doc-1', [1, 2, 3])
      assert.deepEqual(stored, [
        {id: 1, record: {seq: 1, step: 'review'}},
        {id: 2, record: {seq: 2, step: 'edit'}},
        {id: 3, record: {seq: 3, step: 'review'}},
      ])
    }

    // Case 2: batch 1 ok, batch 2 commit fails, detached reopen checkpoints directly, then reattach.
    const store = createMemoryStore()
    const backing = createMemoryAsyncIdentityIndex()
    let down = false
    const remote = {
      getMany: (s, ids) => backing.getMany(s, ids),
      commit: async (s, entries) => {
        if (down) {
          if (mode === 'after') await backing.commit(s, entries)
          throw new Error('remote down')
        }
        return backing.commit(s, entries)
      },
    }
    const base = {policy: gate, store, maxIdentityEntries: 0}
    const a1 = await openFlow({...base, asyncIdentityIndex: remote})
    await a1.append([ev('m', 'review', 1), ev('c', 'edit', 2)])
    down = true
    await assert.rejects(a1.append([ev('z', 'review', 3), ev('b', 'edit', 4)]), {code: 'ERR_IDENTITY_INDEX'})

    const detached = await openFlow(base)
    await detached.checkpoint()
    assert.equal((await store.load('doc-1')).journal.length, 0)

    down = false
    const reattached = await openFlow({...base, asyncIdentityIndex: remote})
    for (let i = 0; i < 3; i++) {
      const res = await reattached.append([ev(`n${i}`, 'review', 10 + i)])
      assert.equal(res.batch, 3 + i)
    }
    const got = await backing.getMany('doc-1', ['z', 'b'])
    assert.deepEqual(got, [
      {id: 'z', record: {seq: 3, step: 'review'}},
      {id: 'b', record: {seq: 4, step: 'edit'}},
    ])
  }
})

test('FL-13: index attached -> detached replay of old id -> reattached stays unstuck and matches sync differential', async () => {
  // Minimized regression case (maxIdentityEntries: 0).
  {
    const store = createMemoryStore()
    const idx = createMemoryAsyncIdentityIndex()
    const opts = {policy: gate, store, maxIdentityEntries: 0}
    const f1 = await openFlow({...opts, asyncIdentityIndex: idx})
    await f1.append([ev('X', 'edit', 1), ev('Y', 'edit', 2)])
    const f2 = await openFlow(opts)
    await f2.append([ev('X', 'review', 3)]) // accepted unverified while detached
    const f3 = await openFlow({...opts, asyncIdentityIndex: idx})
    // Fresh publish must stay unknown (doubt on X@3 is kept) and must not wedge on ERR_CONFLICTING_REPLAY.
    const pub = await f3.append([ev('P', 'publish', 4)])
    assert.equal(pub.report.checks[0].status, 'unknown')
    assert.equal(pub.report.checks[0].identity.reason, 'identity-horizon')
    // First index record for X stays at seq 1 edit (never overwritten by unverified X@3).
    assert.deepEqual(await idx.getMany('doc-1', ['X', 'P']), [
      {id: 'X', record: {seq: 1, step: 'edit'}},
      {id: 'P', record: {seq: 4, step: 'publish'}},
    ])
    // Further fresh-only appends continue to work.
    const fresh = await f3.append([ev('Z', 'review', 1000)])
    assert.equal(fresh.batch, 4)
  }

  // Differential test: sync identityIndex vs asyncIdentityIndex across 400 random attach/detach histories,
  // including a non-rule step ('note') so held events outside the rules are also exercised.
  const rand = rng(13002)
  const steps = ['review', 'edit', 'publish', 'note']
  for (let run = 0; run < 400; run++) {
    const ops = []
    let seq = 1
    const used = []
    const batchesCount = 2 + Math.floor(rand() * 4)
    for (let b = 0; b < batchesCount; b++) {
      const list = []
      const count = 1 + Math.floor(rand() * 3)
      for (let i = 0; i < count; i++) {
        const id = used.length > 0 && rand() < 0.25
          ? used[Math.floor(rand() * used.length)]
          : `i${Math.floor(rand() * 1e5)}`
        used.push(id)
        list.push(ev(id, steps[Math.floor(rand() * steps.length)], seq++))
      }
      ops.push([list, rand() < 0.5])
    }
    for (const kind of ['async', 'sync']) {
      const store = createMemoryStore()
      const syncMap = new Map()
      const syncIdx = {get: (_, id) => syncMap.get(id), set: (_, id, rec) => { syncMap.set(id, rec) }}
      const asyncIdx = createMemoryAsyncIdentityIndex()
      const withIdx = kind === 'async' ? {asyncIdentityIndex: asyncIdx} : {identityIndex: syncIdx}
      const accepted = []
      const open = on => openFlow({
        policy: gate,
        store,
        maxIdentityEntries: 0,
        checkpointEvery: 1 + (run % 2),
        ...(on ? withIdx : {}),
      })
      for (const [list, on] of ops) {
        try {
          const flow = await open(on)
          const res = await flow.append(list)
          accepted.push(...list)
          // Oracle: if any id was duplicated in accepted, no check may falsely become observed.
          const firstById = new Map()
          let hasDup = false
          for (const e of accepted) {
            if (firstById.has(e.id)) hasDup = true
            else firstById.set(e.id, e)
          }
          if (hasDup) {
            const truth = inspectWindow([...firstById.values()], gate).checks
            for (const c of res.report.checks) {
              if (c.status === 'observed') {
                const orig = truth.find(t => t.rule === c.rule && t.trigger === c.trigger)
                assert.ok(!orig || orig.status === 'observed', `false observed in ${kind} run ${run}`)
              }
            }
          }
        } catch (error) {
          assert.equal(error.code, 'ERR_CONFLICTING_REPLAY')
        }
      }
      // Fresh-only events with the index attached must never wedge either path.
      const tailFlow = await open(true)
      const tail = await tailFlow.append([ev(`fresh-${run}`, 'review', 1000)])
      assert.equal(tail.replayed, false)
    }
  }
})

test('FL-13: error precedence matches 0.5.0 for sync/no-index and validates keys before getMany for async', async () => {
  const mixed = [ev(1, 'review', 1), ev(1, 'edit', 2), ev(null, 'edit', 3)]
  // No index: conflicting replay precedes later malformed event (byte-identical to 0.5.0).
  const noIdx = await openFlow({policy: gate, store: createMemoryStore()})
  await assert.rejects(noIdx.append(mixed), {code: 'ERR_CONFLICTING_REPLAY'})
  assert.equal(noIdx.batch, 0)

  // Sync identityIndex: conflicting replay precedes later malformed event (byte-identical to 0.5.0).
  const map = new Map()
  const syncIdx = {get: (_, id) => map.get(id), set: (_, id, rec) => { map.set(id, rec) }}
  const withSync = await openFlow({policy: gate, store: createMemoryStore(), identityIndex: syncIdx})
  await assert.rejects(withSync.append(mixed), {code: 'ERR_CONFLICTING_REPLAY'})
  assert.equal(withSync.batch, 0)

  // Async identityIndex: invalid id/step fails with ERR_INVALID_STREAM before calling getMany.
  let called = 0
  const spy = {
    getMany: async () => { called++; return [] },
    commit: async () => {},
  }
  const withAsync = await openFlow({policy: gate, store: createMemoryStore(), asyncIdentityIndex: spy})
  await assert.rejects(withAsync.append(mixed), {code: 'ERR_INVALID_STREAM'})
  assert.equal(called, 0)
  assert.equal(withAsync.batch, 0)
})

test('FL-13: indexTimeoutMs accepts up to 2^31 - 1 and rejects larger values that overflow setTimeout', async () => {
  const backing = createMemoryAsyncIdentityIndex()
  const slow = {
    getMany: async (s, ids) => { await delay(20); return backing.getMany(s, ids) },
    commit: (s, entries) => backing.commit(s, entries),
  }
  // 2^31 - 1 (2147483647) is accepted and does not overflow to 1 ms.
  const ok = await openFlow({policy: gate, store: createMemoryStore(), asyncIdentityIndex: slow, indexTimeoutMs: 2147483647})
  const res = await ok.append([ev(1, 'review', 1)])
  assert.equal(res.batch, 1)

  // Values above 2147483647 are rejected with ERR_INVALID_OPTIONS.
  for (const ms of [2147483648, 3e9, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      openFlow({policy: gate, store: createMemoryStore(), asyncIdentityIndex: slow, indexTimeoutMs: ms}),
      {code: 'ERR_INVALID_OPTIONS'},
    )
  }
})

test('FL-13: late attach without complete keeps replayed review unknown at every split and backfills held events', async () => {
  // 1. Late attach without complete: true at every split of story (ids 1,2,3,1,4) with maxIdentityEntries: 0.
  for (const cuts of everyCut(story.length)) {
    const bounds = [0, ...cuts, story.length]
    const chunks = []
    for (let i = 0; i + 1 < bounds.length; i++) chunks.push(story.slice(bounds[i], bounds[i + 1]))
    for (let attachAt = 1; attachAt < chunks.length; attachAt++) {
      const store = createMemoryStore()
      const detached = await openFlow({policy: gate, store, maxIdentityEntries: 0})
      let rejected = false
      for (let i = 0; i < attachAt; i++) {
        try {
          await detached.append(chunks[i])
        } catch (error) {
          assert.equal(error.code, 'ERR_CONFLICTING_REPLAY')
          rejected = true
          break
        }
      }
      if (rejected) continue
      const emptyRemote = createMemoryAsyncIdentityIndex()
      const attached = await openFlow({policy: gate, store, asyncIdentityIndex: emptyRemote, maxIdentityEntries: 0})
      const publishChecks = []
      for (let i = attachAt; i < chunks.length; i++) {
        try {
          const res = await attached.append(chunks[i])
          for (const c of res.report.checks) if (c.trigger === 4) publishChecks.push(c)
        } catch (error) {
          assert.equal(error.code, 'ERR_CONFLICTING_REPLAY')
          rejected = true
          break
        }
      }
      if (!rejected) {
        assert.equal(publishChecks.length, 1, `cuts=${cuts} attachAt=${attachAt} must emit publish check`)
        assert.equal(publishChecks[0].status, 'unknown', `cuts=${cuts} attachAt=${attachAt} must never falsely clear as observed`)
        assert.equal(publishChecks[0].identity?.reason, 'identity-horizon')
      }
    }
  }
  // Explicit assertion on split after edit: [1,2,3] detached -> attach empty index -> [1,4] gives unknown, never observed.
  {
    const store = createMemoryStore()
    await (await openFlow({policy: gate, store, maxIdentityEntries: 0})).append(story.slice(0, 3))
    const attached = await openFlow({
      policy: gate,
      store,
      asyncIdentityIndex: createMemoryAsyncIdentityIndex(),
      maxIdentityEntries: 0,
    })
    const res = await attached.append(story.slice(3))
    assert.equal(res.report.checks[0].status, 'unknown')
    assert.equal(res.report.checks[0].identity?.reason, 'identity-horizon')
  }

  // 2. Held events from a prior unindexed batch are backfilled into the index at first attach.
  const store = createMemoryStore()
  const f1 = await openFlow({policy: gate, store, maxIdentityEntries: 0})
  await f1.append([ev(1, 'review', 1), ev(2, 'edit', 2)]) // both held by rules; nothing forgotten yet
  const remote = createMemoryAsyncIdentityIndex()
  const f2 = await openFlow({policy: gate, store, asyncIdentityIndex: remote, maxIdentityEntries: 0})
  await f2.append([ev(3, 'review', 3), ev(4, 'edit', 4)]) // retires 1 and 2, after backfilling them
  const backfilled = await remote.getMany('doc-1', [1, 2, 3, 4])
  assert.deepEqual(backfilled, [
    {id: 1, record: {seq: 1, step: 'review'}},
    {id: 2, record: {seq: 2, step: 'edit'}},
    {id: 3, record: {seq: 3, step: 'review'}},
    {id: 4, record: {seq: 4, step: 'edit'}},
  ])
  // A subsequent replay of retired id 1 is caught as a conflict thanks to backfill.
  await assert.rejects(f2.append([ev(1, 'review', 5)]), {code: 'ERR_CONFLICTING_REPLAY'})
})

test('FL-13: {conflict: true} return outcomes from store.append, store.checkpoint and index.commit map to ERR_CONCURRENT_WRITE', async () => {
  // 1. store.append returning {conflict: true}
  {
    const store = {
      load: async () => ({checkpoint: null, journal: []}),
      append: async () => ({conflict: true}),
      checkpoint: async () => {},
    }
    const flow = await openFlow({policy: gate, store})
    await assert.rejects(flow.append([ev(1, 'review', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
    // Flow is stopped with ERR_CONCURRENT_WRITE.
    await assert.rejects(flow.append([ev(2, 'edit', 2)]), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // 2. store.checkpoint returning {conflict: true}
  {
    const base = createMemoryStore()
    const store = {
      load: s => base.load(s),
      append: (s, r, c) => base.append(s, r, c),
      checkpoint: async () => ({conflict: true}),
    }
    const flow = await openFlow({policy: gate, store, checkpointEvery: 1})
    await assert.rejects(flow.append([ev(1, 'review', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
    await assert.rejects(flow.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // 3. index.commit returning {conflict: true} during append and during recovery
  {
    const store = createMemoryStore()
    const conflictIndex = {
      getMany: async (_s, ids) => ids.map(id => ({id, record: null})),
      commit: async () => ({conflict: true}),
    }
    const flow = await openFlow({policy: gate, store, asyncIdentityIndex: conflictIndex})
    await assert.rejects(flow.append([ev(1, 'review', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
    await assert.rejects(flow.append([ev(2, 'edit', 2)]), {code: 'ERR_CONCURRENT_WRITE'})
    // Reopening against the same conflicting index also surfaces ERR_CONCURRENT_WRITE during recovery.
    await assert.rejects(openFlow({policy: gate, store, asyncIdentityIndex: conflictIndex}), {code: 'ERR_CONCURRENT_WRITE'})
  }
})

test('FL-13: append signal aborts an in-flight commit and recovery replays idempotently', async () => {
  const store = createMemoryStore()
  const backing = createMemoryAsyncIdentityIndex()
  let commitSignal = null
  const ac = new AbortController()
  const slowCommitIndex = {
    getMany: (s, ids) => backing.getMany(s, ids),
    commit(_s, _entries, opts) {
      commitSignal = opts?.signal ?? null
      ac.abort()
      return new Promise(() => {})
    },
  }
  const flow = await openFlow({policy: gate, store, asyncIdentityIndex: slowCommitIndex})
  await assert.rejects(flow.append([ev(1, 'review', 1)], {signal: ac.signal}), {code: 'ERR_IDENTITY_INDEX'})
  assert.equal(commitSignal?.aborted, true)
  // Flow stopped after commit abort.
  await assert.rejects(flow.append([ev(2, 'edit', 2)]), {code: 'ERR_IDENTITY_INDEX'})
  // Reopen with healthy index replays the journaled batch into commit and succeeds.
  const recovered = await openFlow({policy: gate, store, asyncIdentityIndex: backing})
  assert.equal(recovered.batch, 1)
  assert.deepEqual(await backing.getMany('doc-1', [1]), [{id: 1, record: {seq: 1, step: 'review'}}])
})

test('FL-13: emptied or replaced async index fails with ERR_IDENTITY_INDEX in parity with sync (0, 1, many journal records, default bounds, carried entries, and complete/prefilled bridges)', async () => {
  const mkSync = () => {
    const map = new Map()
    return {identityIndex: {get: (_, id) => map.get(id), set: (_, id, rec) => { map.set(id, rec) }}}
  }
  const mkAsync = () => ({asyncIdentityIndex: createMemoryAsyncIdentityIndex()})
  const batches3 = [
    [ev('m', 'review', 1), ev('n', 'review', 2), ev('a', 'edit', 3)],
    [ev('q', 'x', 4)],
    [ev('b', 'x', 5)],
  ]

  // 1. Sync vs async parity across 0, 1, and 2 pending journal records and maxIdentityEntries 0 and 1.
  for (const kind of ['sync', 'async']) {
    for (const ckAt of [1, 2, 3]) {
      for (const limit of [0, 1]) {
        const store = createMemoryStore()
        const opts = {policy: gate, store, maxIdentityEntries: limit}
        const flow = await openFlow({...opts, ...(kind === 'sync' ? mkSync() : mkAsync())})
        for (let i = 0; i < 3; i++) {
          await flow.append(batches3[i])
          if (i + 1 === ckAt) await flow.checkpoint()
        }
        // Reopen with a brand-new empty index: must fail with ERR_IDENTITY_INDEX (never 'observed')
        // and, when recovery rejects, must never pollute the empty index with partial commits.
        let emptyCommits = 0
        const emptyBacking = createMemoryAsyncIdentityIndex()
        const emptyAsync = {
          getMany: (s, ids) => emptyBacking.getMany(s, ids),
          commit: (s, entries) => { emptyCommits++; return emptyBacking.commit(s, entries) },
        }
        await assert.rejects(async () => {
          const reopened = await openFlow({...opts, ...(kind === 'sync' ? mkSync() : {asyncIdentityIndex: emptyAsync})})
          await reopened.append([ev('m', 'review', 6), ev('P', 'publish', 7)])
        }, {code: 'ERR_IDENTITY_INDEX'}, `${kind} ckAt=${ckAt} limit=${limit} empty index`)
        assert.equal(emptyCommits, 0, `${kind} ckAt=${ckAt} limit=${limit} must not commit to empty index`)

        // Reopen with a replaced index holding a different record for the anchor: also ERR_IDENTITY_INDEX.
        const wrongSyncMap = new Map([['a', {seq: 99, step: 'edit'}], ['q', {seq: 99, step: 'x'}], ['b', {seq: 99, step: 'x'}]])
        const wrongAsync = createMemoryAsyncIdentityIndex()
        await wrongAsync.commit('doc-1', [
          {id: 'a', seq: 99, step: 'edit'},
          {id: 'q', seq: 100, step: 'x'},
          {id: 'b', seq: 101, step: 'x'},
        ])
        await assert.rejects(async () => {
          const reopened = await openFlow({
            ...opts,
            ...(kind === 'sync'
              ? {identityIndex: {get: (_, id) => wrongSyncMap.get(id), set: (_, id, rec) => { wrongSyncMap.set(id, rec) }}}
              : {asyncIdentityIndex: wrongAsync}),
          })
          await reopened.append([ev('m', 'review', 6), ev('P', 'publish', 7)])
        }, {code: 'ERR_IDENTITY_INDEX'}, `${kind} ckAt=${ckAt} limit=${limit} replaced index`)
      }
    }
  }

  // 2. Default options (window 1024, checkpointEvery 64): 71 batches -> checkpoint 64, 7 replayed.
  {
    const store = createMemoryStore()
    let flow = await openFlow({policy: gate, store, asyncIdentityIndex: createMemoryAsyncIdentityIndex()})
    let seq = 1
    const nextId = () => `k${(seq * 7919) % 100003}`
    await flow.append([ev('m', 'review', seq++), ev('n', 'review', seq++), ev('a', 'edit', seq++)])
    for (let b = 0; b < 70; b++) {
      await flow.append(Array.from({length: 20}, () => ev(nextId(), 'x', seq++)))
    }
    await assert.rejects(async () => {
      flow = await openFlow({policy: gate, store, asyncIdentityIndex: createMemoryAsyncIdentityIndex()})
      await flow.append([ev('m', 'review', seq++), ev('P', 'publish', seq++)])
    }, {code: 'ERR_IDENTITY_INDEX'})
  }

  // 3. Carried path (commit fails -> detached reopen -> checkpoint -> empty index attached).
  {
    const store = createMemoryStore()
    const opts = {policy: gate, store, maxIdentityEntries: 0}
    const backing = createMemoryAsyncIdentityIndex()
    let down = false
    const remote = {
      getMany: (s, ids) => backing.getMany(s, ids),
      commit: async (s, entries) => { if (down) throw new Error('down'); return backing.commit(s, entries) },
    }
    const f1 = await openFlow({...opts, asyncIdentityIndex: remote})
    await f1.append(batches3[0])
    await f1.append(batches3[1])
    await f1.checkpoint()
    down = true
    await assert.rejects(f1.append(batches3[2]), {code: 'ERR_IDENTITY_INDEX'})
    // Detached reopen writes a checkpoint carrying uncommitted [b@5] and confirmed anchor q@4.
    const f2 = await openFlow(opts)
    await f2.checkpoint()
    // Second detached reopen + checkpoint preserves both uncommitted [b@5] and confirmed anchor q@4.
    const f3 = await openFlow(opts)
    await f3.append([ev('c', 'x', 6)])
    await f3.checkpoint()
    // Reattaching an EMPTY index fails on open with ERR_IDENTITY_INDEX without committing anything.
    let emptyCommits = 0
    const empty = createMemoryAsyncIdentityIndex()
    await assert.rejects(openFlow({
      ...opts,
      asyncIdentityIndex: {
        getMany: (s, ids) => empty.getMany(s, ids),
        commit: (s, entries) => { emptyCommits++; return empty.commit(s, entries) },
      },
    }), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(emptyCommits, 0)
    // Reattaching the REAL index succeeds and commits carried [b@5].
    down = false
    const f4 = await openFlow({...opts, asyncIdentityIndex: remote})
    assert.deepEqual(await backing.getMany('doc-1', ['q', 'b']), [
      {id: 'q', record: {seq: 4, step: 'x'}},
      {id: 'b', record: {seq: 5, step: 'x'}},
    ])
    await assert.rejects(f4.append([ev('m', 'review', 7), ev('P', 'publish', 8)]), {code: 'ERR_CONFLICTING_REPLAY'})
  }

  // 4. Detached batch + complete:true journal batch with pre-existing held witnesses (no checkpoint) -> empty index fails.
  {
    const store = createMemoryStore()
    const opts = {policy: gate, store, maxIdentityEntries: 0}
    const f1 = await openFlow(opts)
    await f1.append(batches3[0]) // m@1 forgotten
    const idxA = createMemoryAsyncIdentityIndex()
    await idxA.commit('doc-1', [
      {id: 'm', seq: 1, step: 'review'},
      {id: 'n', seq: 2, step: 'review'},
      {id: 'a', seq: 3, step: 'edit'},
    ])
    const f2 = await openFlow({...opts, asyncIdentityIndex: {complete: true, getMany: idxA.getMany, commit: idxA.commit}})
    await f2.append(batches3[1])
    // Empty non-complete index must fail with ERR_IDENTITY_INDEX without committing anything.
    let emptyCommits = 0
    const empty = createMemoryAsyncIdentityIndex()
    await assert.rejects(openFlow({
      ...opts,
      asyncIdentityIndex: {
        getMany: (s, ids) => empty.getMany(s, ids),
        commit: (s, entries) => { emptyCommits++; return empty.commit(s, entries) },
      },
    }), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(emptyCommits, 0)
    // Original backfilled index succeeds even when reopened without complete: true (witness verified).
    const f3 = await openFlow({...opts, asyncIdentityIndex: idxA})
    await assert.rejects(f3.append([ev('m', 'review', 5), ev('P', 'publish', 6)]), {code: 'ERR_CONFLICTING_REPLAY'})
  }

  // 5. Detached batch (nothing forgotten) + pre-filled non-complete index (no checkpoint) -> empty index fails.
  {
    const store = createMemoryStore()
    const f1 = await openFlow({policy: gate, store, maxIdentityEntries: 10})
    await f1.append(batches3[0]) // nothing forgotten yet
    const idxA = createMemoryAsyncIdentityIndex()
    await idxA.commit('doc-1', [
      {id: 'm', seq: 1, step: 'review'},
      {id: 'n', seq: 2, step: 'review'},
      {id: 'a', seq: 3, step: 'edit'},
    ])
    const f2 = await openFlow({policy: gate, store, asyncIdentityIndex: idxA, maxIdentityEntries: 0})
    await f2.append(batches3[1]) // m@1 is now forgotten; toCommit was only [q@4]
    let emptyCommits = 0
    const empty = createMemoryAsyncIdentityIndex()
    await assert.rejects(openFlow({
      policy: gate,
      store,
      asyncIdentityIndex: {
        getMany: (s, ids) => empty.getMany(s, ids),
        commit: (s, entries) => { emptyCommits++; return empty.commit(s, entries) },
      },
      maxIdentityEntries: 0,
    }), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(emptyCommits, 0)
    const f3 = await openFlow({policy: gate, store, asyncIdentityIndex: idxA, maxIdentityEntries: 0})
    await assert.rejects(f3.append([ev('m', 'review', 5), ev('P', 'publish', 6)]), {code: 'ERR_CONFLICTING_REPLAY'})
  }
})

test('FL-13: carried uncommitted entries survive two separate detached reopens and checkpoints before reattach', async () => {
  const store = createMemoryStore()
  const idx = createMemoryAsyncIdentityIndex()
  const opts = {policy: gate, store, checkpointEvery: 1}
  // Batch 1 commit fails.
  const failing = await openFlow({...opts, asyncIdentityIndex: {getMany: idx.getMany, commit: async () => { throw new Error('down') }}})
  await assert.rejects(failing.append([ev(1, 'review', 1)]), {code: 'ERR_IDENTITY_INDEX'})
  // First detached reopen appends and checkpoints.
  const d1 = await openFlow(opts)
  await d1.append([ev(2, 'edit', 2)])
  assert.equal((await store.load('doc-1')).journal.length, 0)
  // Second detached reopen appends and checkpoints again (must keep carried entry 1).
  const d2 = await openFlow(opts)
  await d2.append([ev(3, 'edit', 3)])
  assert.equal((await store.load('doc-1')).journal.length, 0)
  // Reattach replays carried entry 1 into idx and continues cleanly.
  const reattached = await openFlow({...opts, asyncIdentityIndex: idx})
  const r4 = await reattached.append([ev(4, 'review', 4)])
  assert.equal(r4.batch, 4)
  assert.deepEqual(await idx.getMany('doc-1', [1, 2, 3, 4]), [
    {id: 1, record: {seq: 1, step: 'review'}},
    {id: 2, record: {seq: 2, step: 'edit'}},
    {id: 3, record: {seq: 3, step: 'edit'}},
    {id: 4, record: {seq: 4, step: 'review'}},
  ])
})

test('FL-13: unverified held event outside rules (non-rule step) does not wedge reattach on ERR_CONFLICTING_REPLAY', async () => {
  const store = createMemoryStore()
  const idx = createMemoryAsyncIdentityIndex()
  const opts = {policy: gate, store, maxIdentityEntries: 0}
  // Attached: X uses non-rule step 'x', forgotten immediately when Y@2 is last.
  const f1 = await openFlow({...opts, asyncIdentityIndex: idx})
  await f1.append([ev('X', 'x', 1), ev('Y', 'edit', 2)])
  // Detached: publish and review, then X@5 as non-rule step 'x' (held only in snapshot.last, outside rules).
  const f2 = await openFlow(opts)
  await f2.append([ev('P', 'publish', 3), ev('R', 'review', 4)])
  const f3 = await openFlow(opts)
  await f3.append([ev('X', 'x', 5)])
  // Reattach and append only new events: must succeed and preserve original X@1 in idx.
  const f4 = await openFlow({...opts, asyncIdentityIndex: idx})
  const res = await f4.append([ev('Z', 'publish', 6)])
  assert.equal(res.batch, 4)
  assert.equal(res.report.checks[0].status, 'unknown')
  assert.deepEqual(await idx.getMany('doc-1', ['X', 'Z']), [
    {id: 'X', record: {seq: 1, step: 'x'}},
    {id: 'Z', record: {seq: 6, step: 'publish'}},
  ])
})

test('FL-13: openFlow signal aborts carried-entry commit and anchor verification; malformed sealed uncommitted metadata gives ERR_CORRUPT_STORAGE', async () => {
  // 1. Signal aborts in-flight commit of carried entries on reattach.
  {
    const store = createMemoryStore()
    const backing = createMemoryAsyncIdentityIndex()
    const opts = {policy: gate, store, checkpointEvery: 1}
    const f1 = await openFlow({...opts, asyncIdentityIndex: {getMany: backing.getMany, commit: async () => { throw new Error('down') }}})
    await assert.rejects(f1.append([ev(1, 'review', 1)]), {code: 'ERR_IDENTITY_INDEX'})
    const detached = await openFlow(opts)
    await detached.append([ev(2, 'edit', 2)]) // writes checkpoint carrying uncommitted [1]

    const ac = new AbortController()
    let seenSignal = null
    await assert.rejects(openFlow({
      ...opts,
      signal: ac.signal,
      asyncIdentityIndex: {
        getMany: (s, ids) => backing.getMany(s, ids),
        commit(_s, _entries, callOpts) {
          seenSignal = callOpts?.signal ?? null
          ac.abort()
          return new Promise(resolve => { setTimeout(resolve, 80).unref() })
        },
      },
    }), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(seenSignal?.aborted, true)
  }

  // 2. Signal aborts pre-commit anchor verification getMany on recovery.
  {
    const store = createMemoryStore()
    const backing = createMemoryAsyncIdentityIndex()
    const opts = {policy: gate, store, maxIdentityEntries: 0}
    const f1 = await openFlow({...opts, asyncIdentityIndex: backing})
    await f1.append([ev(1, 'review', 1), ev(2, 'edit', 2)])
    await f1.checkpoint()
    await f1.append([ev(3, 'review', 3)])

    const ac = new AbortController()
    let seenSignal = null
    let commitCalled = false
    await assert.rejects(openFlow({
      ...opts,
      signal: ac.signal,
      asyncIdentityIndex: {
        getMany(_s, ids, callOpts) {
          seenSignal = callOpts?.signal ?? null
          ac.abort()
          return new Promise(resolve => {
            setTimeout(() => resolve(ids.map(id => ({id, record: {seq: 2, step: 'edit'}}))), 80).unref()
          })
        },
        commit: async () => { commitCalled = true },
      },
    }), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(seenSignal?.aborted, true)
    assert.equal(commitCalled, false)
  }

  // 3. Correctly sealed checkpoints with malformed uncommitted / confirmedIndexed / requiresComplete fail with ERR_CORRUPT_STORAGE.
  {
    const baseStore = createMemoryStore()
    const backing = createMemoryAsyncIdentityIndex()
    const f = await openFlow({policy: gate, store: baseStore, asyncIdentityIndex: backing, checkpointEvery: 1})
    await f.append([ev(1, 'review', 1)])
    const validText = (await baseStore.load('doc-1')).checkpoint
    const parts = validText.split(' ')
    const validBody = JSON.parse(parts.slice(4).join(' '))
    const digest = policyDigest(gate)
    const sealCheckpoint = bodyObj => {
      const json = JSON.stringify(bodyObj)
      const sum = createHash('sha256').update(`ofd-checkpoint-1 1 ${digest} ${json}`).digest('hex')
      return `ofd-checkpoint-1 1 ${digest} ${sum} ${json}`
    }
    const badBodies = [
      {...validBody, uncommitted: 'not-an-array', confirmedIndexed: null},
      {...validBody, uncommitted: [], confirmedIndexed: null},
      {...validBody, uncommitted: [[1, 1]], confirmedIndexed: null},
      {...validBody, uncommitted: [[-1, 1, 'review']], confirmedIndexed: null},
      {...validBody, uncommitted: [[1, 0, 'review']], confirmedIndexed: null},
      {...validBody, uncommitted: [[1, 1, '']], confirmedIndexed: null},
      {...validBody, uncommitted: [[1, 1, 'review']]}, // missing confirmedIndexed
      {...validBody, confirmedIndexed: null}, // confirmedIndexed without uncommitted
      {...validBody, uncommitted: [[1, 1, 'review']], confirmedIndexed: {id: 1, step: 'review', seq: 99}}, // seq > lastSeq
      {...validBody, uncommitted: [[1, 1, 'review']], confirmedIndexed: {id: 1, step: 'review'}}, // missing seq
      {...validBody, uncommitted: [[1, 1, 'review']], confirmedIndexed: {id: 1, step: 'review', seq: 1, extra: 1}}, // extra key
      {...validBody, uncommitted: [[1, 1, 'review']], confirmedIndexed: null, requiresComplete: false},
      {...validBody, requiresComplete: true}, // requiresComplete without uncommitted
    ]
    for (const badBody of badBodies) {
      const corruptStore = {
        load: async () => ({checkpoint: sealCheckpoint(badBody), journal: []}),
        append: async () => {},
        checkpoint: async () => {},
      }
      await assert.rejects(openFlow({policy: gate, store: corruptStore, asyncIdentityIndex: backing}), {code: 'ERR_CORRUPT_STORAGE'})
    }
  }
})

test('FL-13: complete:true bridge without prior witness requires complete:true until checkpoint and rejects empty index without committing', async () => {
  const b1 = [ev('m', 'review', 1), ev('n', 'review', 2), ev('a', 'edit', 3)]
  const b2 = [ev('q', 'x', 4)]
  const b3 = [ev('c', 'review', 5), ev('b', 'edit', 6)]
  const replay = [ev('m', 'review', 50), ev('P', 'publish', 51)]
  const attach = (idx, complete) => ({
    asyncIdentityIndex: {
      getMany: (s, ids) => idx.getMany(s, ids),
      commit: (s, entries) => idx.commit(s, entries),
      ...(complete ? {complete: true} : {}),
    },
  })
  const makeSpyEmpty = () => {
    const empty = createMemoryAsyncIdentityIndex()
    let commits = 0
    return {
      get commits() { return commits },
      asyncIdentityIndex: {
        getMany: (s, ids) => empty.getMany(s, ids),
        commit: (s, entries) => { commits++; return empty.commit(s, entries) },
      },
    }
  }
  async function buildBridge(writeCheckpoint) {
    const store = createMemoryStore()
    const opts = {policy: gate, store, maxIdentityEntries: 0}
    const idxA = createMemoryAsyncIdentityIndex()
    await (await openFlow(opts)).append(b1) // m@1 forgotten
    await (await openFlow({...opts, ...attach(idxA, false)})).append(b2) // n,a,q queued; indexed stays null
    await idxA.commit('doc-1', b1.map(({id, step, seq}) => ({id, seq, step}))) // host backfills idxA
    const f = await openFlow({...opts, ...attach(idxA, true)})
    await f.append(b3) // all getMany hits are in pendingCommitIds -> witness is null -> requiresComplete
    if (writeCheckpoint) await f.checkpoint()
    return {store, opts, idxA}
  }

  // (a) No checkpoint after complete:true bridge: empty index fails without writing; filled index needs complete:true until checkpoint.
  {
    const {opts, idxA} = await buildBridge(false)
    const spy = makeSpyEmpty()
    await assert.rejects(async () => {
      const f = await openFlow({...opts, asyncIdentityIndex: spy.asyncIdentityIndex})
      await f.append(replay)
    }, {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(spy.commits, 0)

    // FL13-R3-02: even the healthy backfilled index fails closed without complete:true before a checkpoint.
    let filledCommits = 0
    await assert.rejects(openFlow({
      ...opts,
      asyncIdentityIndex: {
        getMany: (s, ids) => idxA.getMany(s, ids),
        commit: (s, entries) => { filledCommits++; return idxA.commit(s, entries) },
      },
    }), {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(filledCommits, 0)

    // Passing complete:true opens and catches the replayed m@50.
    const fOk = await openFlow({...opts, ...attach(idxA, true)})
    await assert.rejects(fOk.append(replay), {code: 'ERR_CONFLICTING_REPLAY'})
  }

  // Once a checkpoint is written with the index attached, reopening without complete:true succeeds.
  {
    const {opts, idxA} = await buildBridge(true)
    const fOk = await openFlow({...opts, ...attach(idxA, false)})
    await assert.rejects(fOk.append(replay), {code: 'ERR_CONFLICTING_REPLAY'})
  }

  // (b) Detached reopen + checkpoint (and a second detached checkpoint) carries requiresComplete; empty index fails without writing.
  {
    const {opts, idxA} = await buildBridge(false)
    await (await openFlow(opts)).checkpoint()
    const spy1 = makeSpyEmpty()
    await assert.rejects(async () => {
      const f = await openFlow({...opts, asyncIdentityIndex: spy1.asyncIdentityIndex})
      await f.append(replay)
    }, {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(spy1.commits, 0)

    // Second detached reopen + append + checkpoint must preserve requiresComplete.
    const d2 = await openFlow(opts)
    await d2.append([ev('d', 'x', 7)])
    await d2.checkpoint()
    const spy2 = makeSpyEmpty()
    await assert.rejects(async () => {
      const f = await openFlow({...opts, asyncIdentityIndex: spy2.asyncIdentityIndex})
      await f.append(replay)
    }, {code: 'ERR_IDENTITY_INDEX'})
    assert.equal(spy2.commits, 0)

    // Reopening with the real backfilled index and complete:true succeeds and rejects the replay.
    const fOk = await openFlow({...opts, ...attach(idxA, true)})
    await assert.rejects(fOk.append(replay), {code: 'ERR_CONFLICTING_REPLAY'})
  }
})

test('FL-13: prefilled index witness survives detached checkpoint and rejects empty index without committing', async () => {
  const b1 = [ev('m', 'review', 1), ev('n', 'review', 2), ev('a', 'edit', 3)]
  const b2 = [ev('q', 'x', 4)]
  const replay = [ev('m', 'review', 50), ev('P', 'publish', 51)]
  const store = createMemoryStore()
  const idxA = createMemoryAsyncIdentityIndex()

  await (await openFlow({policy: gate, store, maxIdentityEntries: 10})).append(b1) // nothing forgotten
  await idxA.commit('doc-1', b1.map(({id, step, seq}) => ({id, seq, step}))) // prefill idxA
  const zero = {policy: gate, store, maxIdentityEntries: 0}
  await (await openFlow({...zero, asyncIdentityIndex: idxA})).append(b2) // witness captured from prefilled idxA
  await (await openFlow(zero)).checkpoint() // carries uncommitted [q@4] and confirmedIndexed witness

  let emptyCommits = 0
  const empty = createMemoryAsyncIdentityIndex()
  await assert.rejects(async () => {
    const f = await openFlow({
      ...zero,
      asyncIdentityIndex: {
        getMany: (s, ids) => empty.getMany(s, ids),
        commit: (s, entries) => { emptyCommits++; return empty.commit(s, entries) },
      },
    })
    await f.append(replay)
  }, {code: 'ERR_IDENTITY_INDEX'})
  assert.equal(emptyCommits, 0)

  // Real prefilled index opens, commits carried q@4, and catches the replayed m@50.
  const fOk = await openFlow({...zero, asyncIdentityIndex: idxA})
  assert.deepEqual(await idxA.getMany('doc-1', ['q']), [{id: 'q', record: {seq: 4, step: 'x'}}])
  await assert.rejects(fOk.append(replay), {code: 'ERR_CONFLICTING_REPLAY'})
})

test('FL-13: detached append without checkpoint after failed async commit still allows healthy index to reattach', async () => {
  const store = createMemoryStore()
  const idxA = createMemoryAsyncIdentityIndex()
  const opts = {policy: gate, store}

  // Batch 1 journaled, but index commit fails so id 1 is not in idxA yet.
  const failing = await openFlow({
    ...opts,
    asyncIdentityIndex: {
      getMany: (s, ids) => idxA.getMany(s, ids),
      commit: async () => { throw new Error('down') },
    },
  })
  await assert.rejects(failing.append([ev(1, 'review', 1)]), {code: 'ERR_IDENTITY_INDEX'})

  // Detached append without a checkpoint leaves both records in the journal.
  await (await openFlow(opts)).append([ev(2, 'edit', 2)])

  // Reattaching the same healthy index must open (id 1 is pending commit, not a required prior anchor) and commit id 1.
  const recovered = await openFlow({...opts, asyncIdentityIndex: idxA})
  assert.equal(recovered.batch, 2)
  assert.deepEqual(await idxA.getMany('doc-1', [1]), [{id: 1, record: {seq: 1, step: 'review'}}])
  const r3 = await recovered.append([ev(3, 'review', 3), ev(4, 'publish', 4)])
  assert.equal(r3.report.checks[0].status, 'observed')
  await assert.rejects(recovered.append([ev(1, 'review', 5)]), {code: 'ERR_CONFLICTING_REPLAY'})
})

test('FL-13: events forgotten while async index was detached leave an unverified hole on reattach', async () => {
  const ws = {scope: 'doc-1', complete: true, rules: [{id: 'a', before: 'approve', require: ['signoff'], reset: 'change'}]}
  const store = createMemoryStore()
  const idx = createMemoryAsyncIdentityIndex()
  // Attach async index and append a note so identity.indexed is set.
  const f1 = await openFlow({policy: ws, store, asyncIdentityIndex: idx, maxIdentityEntries: 0, checkpointEvery: 1})
  await f1.append([ev('a', 'note', 0)])
  // Detach and append signoff c, signoff z, change y so c is forgotten past indexed.seq.
  const f2 = await openFlow({policy: ws, store, maxIdentityEntries: 0, checkpointEvery: 1})
  await f2.append([ev('c', 'signoff', 1)])
  await f2.append([ev('z', 'signoff', 2)])
  await f2.append([ev('y', 'change', 3)])
  // Reattach async index without complete:true; replayed signoff c must NOT become observed.
  const f3 = await openFlow({policy: ws, store, asyncIdentityIndex: idx, maxIdentityEntries: 0, checkpointEvery: 1})
  const res = await f3.append([ev('c', 'signoff', 4), ev('p', 'approve', 5)])
  assert.equal(res.report.checks[0].status, 'unknown')
  assert.deepEqual(res.report.checks[0].identity.unverified.map(u => [u.role, u.step, u.id]), [['evidence', 'signoff', 'c']])
})

test('FL-13: stateDigest covers report and identity with asyncIdentityIndex and maxIdentityEntries 0', async () => {
  const ws = {
    scope: 'doc-1',
    complete: true,
    rules: [{id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'}],
  }
  const makeMemTx = () => {
    const base = createMemoryStore()
    let buf = null
    return {
      begin() { buf = {j: [], cp: null} },
      rollback() { buf = null },
      load: async s => {
        const l = await base.load(s)
        return buf ? {checkpoint: buf.cp ?? l.checkpoint, journal: [...l.journal, ...buf.j]} : l
      },
      append: (s, t, c) => (buf ? void buf.j.push(t) : base.append(s, t, c)),
      checkpoint: (s, t, c) => (buf ? void (buf.cp = t) : base.checkpoint(s, t, c)),
    }
  }
  const last = [ev(3, 'submit', 2), ev(4, 'signoff', 3)]

  for (const [mode, checkpointEvery] of [['retry', 1], ['checkpoint', 64]]) {
    const store = makeMemTx()
    let map = new Map()
    let savedMap = null
    const idx = {
      getMany: async (_, ids) => ids.map(id => ({id, record: map.get(id) ?? null})),
      commit: async (_, entries) => { for (const {id, seq, step} of entries) map.set(id, {seq, step}) },
    }
    const open = () => openFlow({policy: ws, store, asyncIdentityIndex: idx, maxIdentityEntries: 0, checkpointEvery})

    const f = await open()
    await f.append([ev(1, 'change', 0)])
    store.begin()
    savedMap = new Map(map)
    await f.append([ev(2, 'signoff', 1)])
    const rolled = await f.append(last)
    assert.deepEqual(rolled.report.checks.map(c => c.status), ['observed'])
    store.rollback()
    map = savedMap

    const w = await open()
    await w.append([ev(2, 'note', 1)])
    const committed = await w.append(last)
    assert.deepEqual(committed.report.checks.map(c => c.status), ['gap'])

    if (mode === 'retry') {
      await assert.rejects(f.append(last), {code: 'ERR_CONCURRENT_WRITE'})
    } else {
      await assert.rejects(f.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
      const fresh = await open()
      assert.deepEqual(fresh.last.report.checks.map(c => c.status), ['gap'])
    }
  }
})

// A host store with one row for each batch, inside a transaction that can roll back. It follows the digest contract of the README.
function transactionalStore(initial) {
  let db = initial ?? {checkpoint: null, batch: 0, digest: null, rows: []}
  let before = null
  const tip = () => db.rows.at(-1) ?? {batch: db.batch, digest: db.digest}
  return {
    begin() { before = {...db, rows: [...db.rows]} },
    rollback() { db = before },
    load: () => ({checkpoint: db.checkpoint, journal: db.rows.map(row => row.text)}),
    append(_stream, text, {batch, expectedBatch, digest, expectedDigest}) {
      if (expectedBatch !== tip().batch || expectedDigest !== tip().digest) return {conflict: true}
      db.rows = [...db.rows, {batch, digest, text}]
    },
    checkpoint(_stream, text, {batch, digest}) {
      const stored = db.rows.find(row => row.batch === batch)?.digest ?? (batch === db.batch ? db.digest : undefined)
      if (stored !== digest) return {conflict: true}
      db = {checkpoint: text, batch, digest, rows: db.rows.filter(row => row.batch > batch)}
    },
  }
}

test('FL-13: a stale flow without its index never stores index entries of a rolled-back history', async () => {
  const store = transactionalStore()
  const known = new Map()
  let down = false
  const index = {
    getMany: async (_stream, ids) => ids.map(id => ({id, record: known.get(id) ?? null})),
    commit: async (_stream, entries) => {
      if (down) throw new Error('the index is down')
      for (const {id, seq, step} of entries) known.set(id, {seq, step})
    },
  }
  const open = withIndex => openFlow({policy: gate, store, maxIdentityEntries: 0, ...(withIndex ? {asyncIdentityIndex: index} : {})})
  // The batch is stored, and its commit to the index fails.
  const storedWithoutIndex = async id => {
    down = false
    const flow = await open(true)
    down = true
    await assert.rejects(flow.append([ev(id, 'review', 1), ev(5, 'note', 2)]), {code: 'ERR_IDENTITY_INDEX'})
  }
  // Both histories end in the same state: a new review, and then an edit that ends it.
  const last = [ev(8, 'review', 3), ev(9, 'edit', 4), ev(10, 'note', 5)]

  await (await open(true)).append([ev(1, 'edit', 0)])
  store.begin()
  await storedWithoutIndex(2)
  const stale = await open(false)
  await stale.append(last)
  store.rollback()
  await storedWithoutIndex(3)
  await (await open(false)).append(last)

  await assert.rejects(stale.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
  down = false
  // ID 3 was used at place 1. With the entries of the lost history it would count as a new review.
  await assert.rejects((await open(true)).append([ev(3, 'review', 6)]), {code: 'ERR_CONFLICTING_REPLAY'})
})

test('FL-13: a flow without its index still writes its own entries with a checkpoint, more than once', async () => {
  const store = transactionalStore()
  const index = createMemoryAsyncIdentityIndex()
  const open = withIndex => openFlow({policy: gate, store, maxIdentityEntries: 0, ...(withIndex ? {asyncIdentityIndex: index} : {})})
  const flow = await open(true)
  await flow.append([ev(1, 'edit', 0), ev(2, 'review', 1)])
  const detached = await open(false)
  for (const id of [3, 4, 5]) {
    await detached.append([ev(id, 'note', id)])
    await detached.checkpoint()
  }
  await assert.rejects((await open(true)).append([ev(2, 'review', 6)]), {code: 'ERR_CONFLICTING_REPLAY'})
})

test('FL-09: the state digest covers what is known about identity', async () => {
  const store = transactionalStore(await legacyCheckpoint(gate, ev(1, 'edit', 0)))
  const open = () => openFlow({policy: gate, store, maxIdentityEntries: 0})
  const last = [ev(40, 'note', 4), ev(60, 'note', 5), ev(70, 'note', 6)]
  const stale = await open()
  store.begin()
  await stale.append([ev(50, 'note', 2), ev(5, 'note', 3)])
  const lost = await stale.append(last)
  store.rollback()
  const other = await open()
  await other.append([ev(3, 'note', 2), ev(5, 'note', 3)])
  const stored = await other.append(last)
  assert.deepEqual([stale.snapshot, lost.report], [other.snapshot, stored.report], 'only the identity differs')
  assert.notDeepEqual(lost.identity, stored.identity)
  await assert.rejects(stale.append(last), {code: 'ERR_CONCURRENT_WRITE'})
})
