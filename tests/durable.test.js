// FL-09: recovery from a crash at every write gives the result of an uninterrupted run.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createMemoryAsyncIdentityIndex, createMemoryStore, createSnapshot, inspectWindow, openFlow, policyDigest, resumeInspect} from '../index.js'
import {createFileStore} from '../file-store.js'
import {sha256} from '../src/sha256.js'
import {crashStore} from './support/crash-store.js'
import {batches, legacyCheckpoint, makeBatches, policy} from './support/durable-input.js'

const plain = value => JSON.parse(JSON.stringify(value))
const checksOf = delivered => [...delivered.keys()].sort((a, b) => a - b).flatMap(n => delivered.get(n).checks)

// A host with at-least-once delivery: it repeats a batch until append has returned, and it keeps
// each report under its batch number, so a repeated report must be the same one.
async function drive(input, open, {rewind = 0} = {}) {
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
      assert.equal(error.code, 'ERR_STORAGE', error.stack)
      assert(!/secret/.test(error.stack), 'the text of a storage error is not passed on')
      restarts++
      next = Math.max(0, next - rewind)
    }
  }
}

const crashing = (crashes, extra = {}) => {
  const disk = new Map()
  const clock = {writes: 0}
  return {disk, clock, open: () => openFlow({policy, store: crashStore(disk, clock, crashes), checkpointEvery: 3, ...extra})}
}

const MODES = ['before', 'after', 'between']

test('FL-09: a crash before, after or inside any write, and any two crashes, equal the uninterrupted run', async () => {
  const quiet = crashing(new Map())
  const truth = await drive(batches, quiet.open)
  const writes = quiet.clock.writes
  assert.equal(writes, 16, '12 journal records and 4 checkpoints')
  // The uninterrupted run is the batch result.
  const events = batches.flatMap(([list]) => list)
  const missing = batches.flatMap(([, options]) => options?.missing ?? [])
  assert.deepEqual(checksOf(truth.delivered), plain(inspectWindow(events, policy, {missing}).checks))
  assert(checksOf(truth.delivered).length > 10)

  const plans = []
  for (let a = 0; a < writes; a++)
    for (const first of MODES) {
      plans.push([[a, first]])
      for (let b = a + 1; b < writes + 2; b++) for (const second of MODES) plans.push([[a, first], [b, second]])
    }
  let restarts = 0
  for (const plan of plans) {
    const run = await drive(batches, crashing(new Map(plan)).open)
    const label = JSON.stringify(plan)
    assert.deepEqual([...run.delivered].sort((a, b) => a[0] - b[0]), [...truth.delivered], label)
    assert.deepEqual(run.snapshot, truth.snapshot, label)
    assert(run.restarts >= 1, label)
    restarts += run.restarts
  }
  assert(plans.length > 1000 && restarts > 1800, `${plans.length} plans, ${restarts} restarts`)
})

test('a crash loop makes no wrong progress: ten crashes in a row, then recovery', async () => {
  const truth = await drive(batches, crashing(new Map()).open)
  for (const mode of MODES) {
    const run = await drive(batches, crashing(new Map(Array.from({length: 10}, (_, i) => [i, mode]))).open)
    assert.deepEqual(run.snapshot, truth.snapshot)
    assert.deepEqual(checksOf(run.delivered), checksOf(truth.delivered))
  }
})

test('redelivery of older batches after a crash changes no check and no state', async () => {
  const truth = await drive(batches, crashing(new Map()).open)
  for (let at = 0; at < 16; at++)
    for (const mode of MODES) {
      const run = await drive(batches, crashing(new Map([[at, mode]])).open, {rewind: 3})
      assert.deepEqual(checksOf(run.delivered), checksOf(truth.delivered), `${at} ${mode}`)
      assert.deepEqual(run.snapshot, truth.snapshot, `${at} ${mode}`)
    }
})

test('with random ids, a small window and a host index, recovery is exact and still rejects a replayed approval', async () => {
  const input = makeBatches(5, 12, {id: seq => `id-${(seq * 7919) % 1009}`})
  const make = crashes => {
    const records = new Map()
    const identityIndex = {
      get: (stream, id) => records.get(`${stream} ${typeof id} ${id}`),
      set: (stream, id, record) => { records.set(`${stream} ${typeof id} ${id}`, record) },
    }
    return crashing(crashes, {identityIndex, maxIdentityEntries: 0, maxRanges: 2})
  }
  const truth = await drive(input, make(new Map()).open)
  const events = input.flatMap(([list]) => list)
  const missing = input.flatMap(([, options]) => options?.missing ?? [])
  assert.deepEqual(checksOf(truth.delivered), plain(inspectWindow(events, policy, {missing}).checks))
  for (let at = 0; at < 16; at++)
    for (const mode of MODES) {
      const world = make(new Map([[at, mode]]))
      const run = await drive(input, world.open)
      assert.deepEqual([...run.delivered].sort((a, b) => a[0] - b[0]), [...truth.delivered], `${at} ${mode}`)
      assert.deepEqual(run.snapshot, truth.snapshot, `${at} ${mode}`)
      const flow = await world.open()
      const reused = {...events[0], seq: 10000}
      await assert.rejects(flow.append([reused]), {code: 'ERR_CONFLICTING_REPLAY'})
      // A rejected batch leaves nothing behind.
      assert.equal(flow.batch, 12)
      assert.deepEqual(plain((await world.open()).snapshot), truth.snapshot)
    }
})

test('an index that is attached, filled or detached later does not change a recorded report', async () => {
  // Found in review: recovery used the index of the new process for the batches of the old one.
  const doc = {scope: 's', complete: true, rules: [{id: 'p', before: 'publish', require: ['review'], reset: 'edit'}]}
  const ev = (id, step, seq) => ({id, stream: 's', step, seq})
  const makeIndex = (records, extra) => ({get: (_, id) => records.get(id), set: (_, id, record) => { records.set(id, record) }, ...extra})
  const input = [[ev(1, 'review', 0), ev(2, 'review', 1)], [ev(3, 'edit', 2)], [ev(1, 'review', 3)], [ev(9, 'review', 4), ev(4, 'publish', 5)]]
  const complete = new Map(input.flat().reverse().map(({id, seq, step}) => [id, {seq, step}])) // the first event of each id
  const without = undefined
  for (const [before, after] of [[without, makeIndex(new Map(complete), {complete: true})], [makeIndex(new Map()), without], [makeIndex(new Map()), makeIndex(new Map(complete), {complete: true})]]) {
    const store = createMemoryStore()
    const flow = await openFlow({policy: doc, store, maxIdentityEntries: 0, identityIndex: before})
    const given = []
    for (const batch of input) given.push(await flow.append(batch).catch(error => error.code))
    const again = await openFlow({policy: doc, store, maxIdentityEntries: 0, identityIndex: after})
    assert.deepEqual(plain(again.last), {...plain(given.findLast(x => typeof x !== 'string')), replayed: true})
    assert.deepEqual(plain(again.snapshot), plain(flow.snapshot))
    assert.equal(again.batch, flow.batch)
    // The new index counts from here on.
    if (after) await assert.rejects(again.append([ev(1, 'review', 50)]), {code: 'ERR_CONFLICTING_REPLAY'})
  }
})

test('append reads the events at once; a retry in another order or with duplicates is the same batch', async () => {
  const store = createMemoryStore()
  const flow = await openFlow({policy, store})
  const buffer = [...batches[0][0]]
  const missing = [...batches[0][1]?.missing ?? []]
  const first = flow.append(buffer, {missing})
  buffer.length = 0
  assert.equal((await first).report.checks.length, resumeInspect(createSnapshot(policy), ...batches[0].toSpliced(1, 0, policy)).report.checks.length)
  assert.equal(flow.snapshot.identity.entries.length, new Set(batches[0][0].map(e => e.id)).size)
  const reversed = await flow.append([...batches[0][0]].reverse(), {missing})
  assert.deepEqual([reversed.replayed, reversed.batch], [true, 1])
  const doubled = await flow.append([...batches[0][0], ...batches[0][0]], {missing})
  assert.deepEqual([doubled.replayed, doubled.batch], [true, 1])
  assert.equal((await openFlow({policy, store})).batch, 1)
})

test('the same batch again returns its report; a rejected batch is not recorded; calls are serialized', async () => {
  const disk = new Map()
  const store = crashStore(disk, {writes: 0}, new Map())
  const flow = await openFlow({policy, store})
  assert.deepEqual([flow.batch, flow.last, flow.stream], [0, null, 's'])
  const first = await flow.append(...batches[0])
  const again = await flow.append(...batches[0])
  assert.deepEqual([first.replayed, again.replayed, again.batch], [false, true, 1])
  assert.deepEqual(plain(again.report), plain(first.report))
  assert.equal(disk.get('s').journal.length, 1)
  await assert.rejects(flow.append([{id: 1, stream: 's', step: 'test', seq: 900}]), {message: 'conflicting replay'})
  await assert.rejects(flow.append([{id: 9999, stream: 'other', step: 'test', seq: 900}]), {message: 'invalid stream'})
  await assert.rejects(flow.append('events'), {message: 'invalid stream'})
  await assert.rejects(flow.append([], {maxChecks: 0}), {message: 'invalid options'})
  assert.equal(disk.get('s').journal.length, 1)
  // Without await: the queue keeps the order.
  const results = await Promise.all(batches.slice(1).map(batch => flow.append(...batch)))
  assert.deepEqual(results.map(r => r.batch), batches.slice(1).map((_, i) => i + 2))
  assert(Object.isFrozen(results[0]) && Object.isFrozen(results[0].report.checks) && Object.isFrozen(flow.snapshot))
  // The bounds of the original run are part of the journal: other bounds later do not change old reports.
  const other = await openFlow({policy, store, maxIdentityEntries: 0})
  assert.deepEqual(plain(other.last.report), plain(results.at(-1).report))
  assert.deepEqual(plain(other.snapshot), plain(flow.snapshot))
  // It equals the pure functions.
  let snapshot = createSnapshot(policy)
  for (const [events, options] of batches) snapshot = resumeInspect(snapshot, events, policy, options).snapshot
  assert.deepEqual(plain(flow.snapshot), plain(snapshot))
})

test('damaged or foreign storage is refused, never repaired by guessing', async () => {
  const world = crashing(new Map(), {checkpointEvery: 5})
  const flow = await world.open()
  let ninth
  for (const batch of batches) {
    await flow.append(...batch)
    if (flow.batch === 9) ninth = world.disk.get('s').journal.at(-1)
  }
  const good = world.disk.get('s')
  assert(good.checkpoint && good.journal.length === 2)
  const reopen = (state, extra = {}) => openFlow({policy, store: {load: () => state, append() {}, checkpoint() {}}, ...extra})
  assert.deepEqual(plain((await reopen(good)).snapshot), plain(flow.snapshot))
  assert.deepEqual((await reopen(good)).recovered, {checkpoint: 10, replayed: 2, skipped: 0})
  const flip = (text, at) => text.slice(0, at) + (text[at] === '0' ? '1' : '0') + text.slice(at + 1)
  const [one, two] = good.journal
  let damaged = 0
  for (let at = 0; at < one.length; at++) {
    await assert.rejects(reopen({...good, journal: [flip(one, at), two]}), error => ['ERR_CORRUPT_STORAGE', 'ERR_POLICY_DIGEST'].includes(error.code), `byte ${at}`)
    damaged++
  }
  for (let at = 0; at < good.checkpoint.length; at += 7)
    await assert.rejects(reopen({...good, checkpoint: flip(good.checkpoint, at)}), {code: 'ERR_CORRUPT_STORAGE'}, `byte ${at}`)
  assert(damaged > 300)
  for (const journal of [[two], [two, one], [one, one], [one, two, one], [one.slice(0, -3), two], [''], [null], [good.checkpoint]])
    await assert.rejects(reopen({...good, journal}), {code: 'ERR_CORRUPT_STORAGE'})
  // An old record is skipped before the new ones, where a crash can leave it, and nowhere else.
  assert.deepEqual((await reopen({...good, journal: [ninth, one, two]})).recovered, {checkpoint: 10, replayed: 2, skipped: 1})
  await assert.rejects(reopen({...good, journal: [one, ninth, two]}), {code: 'ERR_CORRUPT_STORAGE'})
  await assert.rejects(reopen({...good, checkpoint: one}), {code: 'ERR_CORRUPT_STORAGE'})
  await assert.rejects(reopen({checkpoint: null, journal: good.journal}), {code: 'ERR_CORRUPT_STORAGE'}, 'a lost checkpoint is not an empty one')
  for (const state of [null, undefined, {}, {checkpoint: undefined, journal: []}, {checkpoint: null}, {checkpoint: 5, journal: []}])
    await assert.rejects(reopen(state), {code: 'ERR_STORAGE'})
  // Another policy, version or stream: refused, whether the state is a checkpoint or a journal.
  const edited = {...policy, rules: [policy.rules[0]]}
  await assert.rejects(reopen(good, {policy: edited}), {code: 'ERR_POLICY_DIGEST'})
  await assert.rejects(reopen(good, {policy: {...policy, version: 'r2'}}), {code: 'ERR_POLICY_VERSION'})
  await assert.rejects(reopen(good, {policy: {...policy, scope: 'other'}}), {code: 'ERR_SNAPSHOT_STREAM'})
  const early = crashing(new Map())
  await (await early.open()).append(...batches[0])
  await assert.rejects(reopen(early.disk.get('s'), {policy: edited}), {code: 'ERR_POLICY_DIGEST'})
})

test('a failed write stops the flow until it is opened again', async () => {
  const world = crashing(new Map([[1, 'after']]))
  const flow = await world.open()
  await flow.append(...batches[0])
  await assert.rejects(flow.append(...batches[1]), {code: 'ERR_STORAGE'})
  await assert.rejects(flow.append(...batches[1]), {code: 'ERR_STORAGE'})
  await assert.rejects(flow.checkpoint(), {code: 'ERR_STORAGE'})
  assert.equal(flow.batch, 1, 'nothing in doubt is shown as done')
  const next = await world.open()
  assert.deepEqual([next.batch, next.last.batch, next.recovered.replayed], [2, 2, 2])
  assert.equal((await next.append(...batches[1])).replayed, true)
})

test('a write that fails on a living store does not lead to a second record for the same batch', async () => {
  const store = createMemoryStore()
  let failing = false
  const flaky = {...store, async append(stream, record) {
    await store.append(stream, record)
    if (failing) throw new Error('timeout after the write')
  }}
  const flow = await openFlow({policy, store: flaky})
  await flow.append(...batches[0])
  failing = true
  await assert.rejects(flow.append(...batches[1]), {code: 'ERR_STORAGE'})
  failing = false
  await assert.rejects(flow.append(...batches[2]), {code: 'ERR_STORAGE'}, 'the state of batch 2 is unknown')
  const next = await openFlow({policy, store: flaky})
  assert.equal(next.batch, 2)
  assert.equal((await next.append(...batches[2])).batch, 3)
})

test('openFlow validates its options before it touches the store', async () => {
  const store = {load() { throw new Error('touched') }, append() {}, checkpoint() {}}
  for (const options of [undefined, null, {}, {policy}, {policy, store: {}}, {policy, store, extra: 1}, {policy, store, checkpointEvery: 0},
    {policy, store, checkpointEvery: 1.5}, {policy, store, maxRanges: 0}, {policy, store, maxIdentityEntries: -1}, {policy, store, identityIndex: {}}, {policy, store, identityIndex: null}])
    await assert.rejects(openFlow(options), {message: 'invalid options'})
  await assert.rejects(openFlow({policy: {...policy, rules: []}, store}), {message: 'invalid policy'})
  await assert.rejects(openFlow({policy, store}), {message: 'storage failure'})
})

test('the memory store and the file store give the same flow; no stream name reaches the file system', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ofd-store-'))
  try {
    const scope = '../../etc/passwd\n s'
    const own = {...policy, scope}
    const input = batches.map(([events, options]) => [events.map(e => ({...e, stream: scope})), options])
    const files = createFileStore(join(directory, 'flows'))
    const results = []
    for (const store of [createMemoryStore(), files]) results.push(await drive(input, () => openFlow({policy: own, store, checkpointEvery: 5})))
    assert.deepEqual(results[0], results[1])
    const names = readdirSync(join(directory, 'flows'))
    assert(names.every(name => /^[0-9a-f]{64}\.(journal|checkpoint)$/.test(name)), String(names))
    assert.deepEqual(readdirSync(directory), ['flows'])
    // A torn last line was never acknowledged: it is dropped. A damaged whole line is not.
    const flow = await openFlow({policy: own, store: files})
    await flow.append([{id: 5000, stream: scope, step: 'test', seq: 5000}])
    await files.close()
    const journal = join(directory, 'flows', names.find(name => name.endsWith('.journal')))
    const whole = readFileSync(journal, 'utf8')
    appendFileSync(journal, whole.slice(0, 40))
    const torn = createFileStore(join(directory, 'flows'))
    const recovered = await openFlow({policy: own, store: torn})
    assert.equal(recovered.recovered.replayed, 1)
    assert.equal(readFileSync(journal, 'utf8'), whole)
    await recovered.append([{id: 5001, stream: scope, step: 'test', seq: 5001}])
    assert.equal((await openFlow({policy: own, store: torn})).batch, flow.batch + 1)
    await torn.close()
    // Found in review: an acknowledged record was dropped when only its newline was damaged.
    for (let at = whole.lastIndexOf('\n', whole.length - 2) + 1; at < whole.length; at++) {
      const bytes = Buffer.from(whole)
      bytes[at] ^= 0x15
      writeFileSync(journal, bytes)
      const changed = createFileStore(join(directory, 'flows'))
      await assert.rejects(openFlow({policy: own, store: changed}), {code: 'ERR_CORRUPT_STORAGE'}, `byte ${at}`)
      await changed.close()
    }
    // A length that grew would look like a torn line, if the newline at the end did not show a whole one.
    writeFileSync(journal, whole.replace(/^\d/, '9'))
    const longer = createFileStore(join(directory, 'flows'))
    await assert.rejects(openFlow({policy: own, store: longer}), {code: 'ERR_CORRUPT_STORAGE'})
    await longer.close()
    assert.equal(readFileSync(journal, 'utf8')[0], '9', 'nothing was removed')
    // Every torn length: the record is gone, or whole without its newline.
    for (let length = 0; length < whole.length; length++) {
      writeFileSync(journal, whole.slice(0, length))
      const cut = createFileStore(join(directory, 'flows'))
      const {recovered: found} = await openFlow({policy: own, store: cut})
      assert.equal(found.replayed, length === whole.length - 1 ? 1 : 0, `cut at ${length}`)
      assert.equal(readFileSync(journal, 'utf8'), length === whole.length - 1 ? whole : '')
      await cut.close()
    }
    writeFileSync(journal, whole.replace('5000', '5009'))
    const damaged = createFileStore(join(directory, 'flows'))
    await assert.rejects(openFlow({policy: own, store: damaged}), {code: 'ERR_CORRUPT_STORAGE'})
    await damaged.close()
    assert.throws(() => createFileStore(''), {message: 'invalid options'})
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
})

test('file store: a process killed with SIGKILL around any write recovers to the uninterrupted result', {skip: process.platform === 'win32'}, async () => {
  const child = fileURLToPath(new URL('./support/crash-child.mjs', import.meta.url))
  const truth = await drive(batches, crashing(new Map()).open)
  const directory = mkdtempSync(join(tmpdir(), 'ofd-kill-'))
  const run = (dir, at, mode) => spawnSync(process.execPath, [child, dir, String(at), mode], {encoding: 'utf8'})
  try {
    let kills = 0
    for (const at of [0, 1, 2, 3, 4, 7, 15])
      for (const mode of ['before', 'after']) {
        const dir = join(directory, `${at}-${mode}`)
        const reports = new Map()
        const collect = result => {
          for (const line of result.stdout.split('\n').filter(Boolean)) {
            const {batch, checks} = JSON.parse(line)
            if (reports.has(batch)) assert.deepEqual(checks, reports.get(batch))
            reports.set(batch, checks)
          }
        }
        const first = run(dir, at, mode)
        assert.equal(first.signal, 'SIGKILL', first.stderr)
        kills++
        collect(first)
        const second = run(dir, 1000, 'before')
        assert.equal(second.status, 0, second.stderr)
        collect(second)
        assert.deepEqual([...reports.keys()].sort((a, b) => a - b).flatMap(n => reports.get(n)), checksOf(truth.delivered), `${at} ${mode}`)
      }
    assert.equal(kills, 14)
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
})

test('long run: 100,000 events keep the journal and the checkpoint within a fixed size', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ofd-long-'))
  try {
    const files = createFileStore(directory)
    const flow = await openFlow({policy, store: files, checkpointEvery: 8, maxIdentityEntries: 64, maxRanges: 16})
    const sizes = []
    let checks = 0
    for (let start = 0; start < 110000; start += 1100) {
      const events = []
      const missing = []
      for (let seq = start; seq < start + 1100; seq++)
        if (seq % 11 === 10) missing.push([seq, seq])
        else events.push({id: seq + 1, stream: 's', step: ['test', 'review', 'deploy', 'change'][seq % 4], seq})
      checks += (await flow.append(events, {missing})).report.checks.length
      sizes.push(readdirSync(directory).reduce((n, name) => n + statSync(join(directory, name)).size, 0))
    }
    assert.equal(checks, 50000)
    assert(Math.max(...sizes.slice(20)) <= Math.max(...sizes.slice(0, 20)) * 1.1, 'no growth')
    assert(JSON.stringify(flow.snapshot).length < 6500, String(JSON.stringify(flow.snapshot).length))
    await files.close()
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
})

test('append validates event id and step before digesting or matching last batch', async () => {
  const circ = {}
  circ.self = circ
  const badBatches = [
    [{id: {toJSON: () => 1}, stream: 's', step: 'test', seq: 1}],
    [{id: 1, stream: 's', step: {toJSON: () => 'test'}, seq: 1}],
    [{id: new Number(1), stream: 's', step: 'test', seq: 1}],
    [{id: 1, stream: 's', step: new String('test'), seq: 1}],
    [{id: 1n, stream: 's', step: 'test', seq: 1}],
    [{id: 1, stream: 's', step: 1n, seq: 1}],
    [{id: circ, stream: 's', step: 'test', seq: 1}],
    [{id: 1, stream: 's', step: circ, seq: 1}],
  ]
  const modes = [
    () => ({}),
    () => {
      const m = new Map()
      return {identityIndex: {get: (_, id) => m.get(id), set: (_, id, r) => { m.set(id, r) }}}
    },
    () => ({asyncIdentityIndex: createMemoryAsyncIdentityIndex()}),
  ]
  for (const makeExtra of modes) {
    const store = createMemoryStore()
    const flow = await openFlow({policy, store, ...makeExtra()})
    await flow.append([{id: 1, stream: 's', step: 'test', seq: 1}])
    for (const batch of badBatches) {
      await assert.rejects(flow.append(batch), {code: 'ERR_INVALID_STREAM'})
    }
    assert.equal(flow.batch, 1)
  }
  // Sync/no-index preserves 0.5.0 error precedence: an earlier conflicting replay precedes a later invalid id.
  const store = createMemoryStore()
  const flow = await openFlow({policy, store})
  await flow.append([{id: 1, stream: 's', step: 'test', seq: 1}])
  await assert.rejects(
    flow.append([{id: 1, stream: 's', step: 'review', seq: 2}, {id: 1n, stream: 's', step: 'test', seq: 3}]),
    {code: 'ERR_CONFLICTING_REPLAY'},
  )
})

test('openFlow rejects sealed checkpoints and journal records with malformed headers, keys, last, or bodies', async () => {
  const digest = policyDigest(policy)
  const otherDigest = 'sha256:' + '0'.repeat(64)
  const sealRecord = (tag, batch, pol, body) => {
    const text = JSON.stringify(body)
    return `${tag} ${batch} ${pol} ${sha256(`${tag} ${batch} ${pol} ${text}`)} ${text}`
  }
  const resumed = resumeInspect(createSnapshot(policy), [{id: 1, stream: 's', step: 'test', seq: 1}], policy)
  const goodLast = {batch: 1, digest: 'a'.repeat(64), result: {report: resumed.report, identity: resumed.identity}}
  const openState = state => openFlow({policy, store: {load: () => state, append() {}, checkpoint() {}}})

  // Checkpoint header policy mismatch, malformed last, null last at batch >= 1, and extra keys.
  const badCheckpoints = [
    sealRecord('ofd-checkpoint-1', 1, otherDigest, {snapshot: resumed.snapshot, last: goodLast}),
    sealRecord('ofd-checkpoint-1', 1, digest, {snapshot: resumed.snapshot, last: {}}),
    sealRecord('ofd-checkpoint-1', 1, digest, {snapshot: resumed.snapshot, last: null}),
    sealRecord('ofd-checkpoint-1', 1, digest, {snapshot: resumed.snapshot, last: {...goodLast, batch: 2}}),
    sealRecord('ofd-checkpoint-1', 1, digest, {snapshot: resumed.snapshot, last: {...goodLast, digest: 'not-hex'}}),
    sealRecord('ofd-checkpoint-1', 1, digest, {snapshot: resumed.snapshot, last: {...goodLast, result: {}}}),
    sealRecord('ofd-checkpoint-1', 1, digest, {snapshot: resumed.snapshot, last: goodLast, extra: 1}),
  ]
  for (const checkpoint of badCheckpoints) {
    await assert.rejects(openState({checkpoint, journal: []}), {code: 'ERR_CORRUPT_STORAGE'})
  }

  // Sealed journal records with malformed bodies must fail with ERR_CORRUPT_STORAGE (never ERR_INVALID_INPUT).
  const goodContent = {events: [[1, 1, 'test']], missing: [], maxChecks: 100}
  const goodLimits = {maxIdentityEntries: 1024, maxRanges: 10000}
  const badJournals = [
    null,
    {},
    {content: null, limits: goodLimits, index: null},
    {content: goodContent, limits: null, index: null},
    {content: goodContent, limits: {}, index: null},
    {content: goodContent, limits: goodLimits, index: 'bad'},
    {content: goodContent, limits: goodLimits, index: {complete: true, found: 'bad'}},
    {content: goodContent, limits: goodLimits, index: {complete: true, found: [[1, 'bad', 'test']]}},
    {content: {...goodContent, extra: 1}, limits: goodLimits, index: null},
    {content: goodContent, limits: goodLimits, index: null, extra: 1},
  ]
  for (const body of badJournals) {
    const line = sealRecord('ofd-journal-1', 1, digest, body)
    await assert.rejects(openState({checkpoint: null, journal: [line]}), {code: 'ERR_CORRUPT_STORAGE'})
  }
})

test('file store rejects invalid length prefixes without mutating the journal file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ofd-prefix-'))
  try {
    const stream = 's'
    const journalPath = join(directory, `${sha256(stream)}.journal`)
    for (const content of ['0 ', '05 abcde', 'abc']) {
      writeFileSync(journalPath, content, 'utf8')
      const store = createFileStore(directory)
      await assert.rejects(store.load(stream), {code: 'ERR_CORRUPT_STORAGE'}, JSON.stringify(content))
      await store.close()
      assert.equal(readFileSync(journalPath, 'utf8'), content, `must not mutate ${JSON.stringify(content)}`)
    }
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
})

test('store write context is pinned for append and checkpoint; createMemoryStore refuses unstored or conflicting checkpoints', async () => {
  const seen = []
  const base = createMemoryStore()
  const watched = {
    load: stream => base.load(stream),
    append: (stream, record, ctx) => { seen.push(['append', ctx]); return base.append(stream, record, ctx) },
    checkpoint: (stream, text, ctx) => { seen.push(['checkpoint', ctx]); return base.checkpoint(stream, text, ctx) },
  }
  const f1 = await openFlow({policy, store: watched, checkpointEvery: 2})
  await f1.append([{id: 1, stream: 's', step: 'test', seq: 1}])
  await f1.append([{id: 2, stream: 's', step: 'review', seq: 2}])
  await f1.append([{id: 3, stream: 's', step: 'deploy', seq: 3}])
  await f1.checkpoint()
  assert.deepEqual(
    seen.map(([op, ctx]) => [op, ctx.batch, ctx.expectedBatch]),
    [
      ['append', 1, 0],
      ['append', 2, 1],
      ['checkpoint', 2, 0],
      ['append', 3, 2],
      ['checkpoint', 3, 2],
    ],
  )
  const hex64 = /^[0-9a-f]{64}$/
  for (const [, ctx] of seen) assert.match(ctx.digest, hex64)
  assert.equal(seen[0][1].expectedDigest, null)
  assert.equal(seen[1][1].expectedDigest, seen[0][1].digest)
  assert.equal(seen[2][1].digest, seen[1][1].digest)
  assert.equal(seen[2][1].expectedDigest, null)
  assert.equal(seen[3][1].expectedDigest, seen[1][1].digest)
  assert.equal(seen[4][1].digest, seen[3][1].digest)
  assert.equal(seen[4][1].expectedDigest, seen[2][1].digest)

  // Checkpoint above lastBatch is refused by createMemoryStore.
  const storeA = createMemoryStore()
  const fa = await openFlow({policy, store: storeA, checkpointEvery: 10})
  await fa.append([{id: 1, stream: 's', step: 'test', seq: 1}])
  let rolled = false
  let savedRecord = null
  const txStore = {
    load: stream => storeA.load(stream),
    async append(stream, record, ctx) {
      if (rolled) return storeA.append(stream, record, ctx)
      savedRecord = record
      // Simulate outer tx rollback: append resolves inside the tx, then rolls back before commit.
      void stream; void ctx
    },
    checkpoint: (stream, text, ctx) => storeA.checkpoint(stream, text, ctx),
  }
  const stale = await openFlow({policy, store: txStore, checkpointEvery: 10})
  await stale.append([{id: 2, stream: 's', step: 'review', seq: 2}])
  assert(savedRecord !== null)
  // Before any other writer takes batch 2, stale.checkpoint() has batch 2 > lastBatch 1 -> refused.
  await assert.rejects(stale.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
  assert.equal((await openFlow({policy, store: storeA})).batch, 1)

  // Even if another writer takes batch 2 with different content, stale checkpoint at batch 2 is refused.
  const stale2 = await openFlow({policy, store: txStore, checkpointEvery: 10})
  await stale2.append([{id: 2, stream: 's', step: 'review', seq: 2}])
  rolled = true
  const winner = await openFlow({policy, store: storeA, checkpointEvery: 10})
  await winner.append([{id: 5, stream: 's', step: 'change', seq: 2}])
  await assert.rejects(stale2.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
  const reopened = await openFlow({policy, store: storeA})
  assert.equal(reopened.batch, 2)
  assert.equal(reopened.snapshot.last.id, 5)
  assert.equal(reopened.snapshot.last.step, 'change')
})

const recipeLastState = state => (state.journal.length
  ? {batch: state.journal.at(-1).batch, digest: state.journal.at(-1).digest}
  : {batch: state.checkpointBatch, digest: state.checkpointDigest})

const makeRecipeStore = tx => ({
  load: () => ({checkpoint: tx.checkpoint, journal: tx.journal.map(r => r.record)}),
  append(_, record, ctx) {
    const tip = recipeLastState(tx)
    if (ctx) {
      if (ctx.expectedBatch !== tip.batch) return {conflict: true}
      // Pre-0.6.1 rows/checkpoints carry NULL digest; compare by batch number only for that one
      // transition step, and when a 0.6.0 writer omits expectedDigest during a rolling upgrade.
      const pre061Tip = tip.batch > 0 && tip.digest === null
      if (!pre061Tip && ctx.expectedDigest !== undefined && ctx.expectedDigest !== tip.digest)
        return {conflict: true}
    }
    const batch = ctx ? ctx.batch : Number(record.split(' ')[1])
    tx.journal.push({batch, digest: ctx?.digest ?? null, record})
  },
  checkpoint(_, text, ctx) {
    const tip = recipeLastState(tx)
    const batch = ctx ? ctx.batch : Number(text.split(' ')[1])
    if (batch < tx.checkpointBatch) return {conflict: true}
    if (ctx) {
      if (ctx.batch > tip.batch) return {conflict: true}
      const row = tx.journal.find(r => r.batch === ctx.batch)
      if (ctx.batch > tx.checkpointBatch && !row) return {conflict: true}
      const storedDigest = row ? row.digest : tx.checkpointDigest
      if (storedDigest !== null && ctx.digest !== undefined && storedDigest !== ctx.digest)
        return {conflict: true}
    }
    tx.checkpoint = text
    tx.checkpointBatch = batch
    tx.checkpointDigest = ctx?.digest ?? null
    tx.journal = tx.journal.filter(r => r.batch > batch)
  },
})

test('host recipe: transactional SQL-like store rollback, late-arriving events after a gap, and pre-check equivalence', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [
      {id: 'submit-check', before: 'submit', require: ['signoff'], reset: 'change'},
      {id: 'approve-check', before: 'approve', require: ['submit'], reset: 'change'},
      {id: 'execute-check', before: 'execute', require: ['approve'], reset: 'change'},
    ],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  // Transactional store keeping checkpoint and journal (with state digests) inside the host transaction.
  let db = {checkpoint: null, checkpointBatch: 0, checkpointDigest: null, journal: []}
  const lastState = recipeLastState
  const makeTxStore = makeRecipeStore
  const runInTx = async (events, opts, {rollback = false} = {}) => {
    const tx = {
      checkpoint: db.checkpoint,
      checkpointBatch: db.checkpointBatch,
      checkpointDigest: db.checkpointDigest,
      journal: [...db.journal],
    }
    const flow = await openFlow({policy: wsPolicy, store: makeTxStore(tx), checkpointEvery: 2})
    const res = await flow.append(events, opts)
    if (!rollback) db = tx // discard flow on rollback; reopen on retry
    return res
  }

  // Commit signoff, roll back change, reopen and retry change -> identical report, no lost change.
  await runInTx([ev(1, 'signoff', 0)])
  const rolledBack = await runInTx([ev(2, 'change', 1)], undefined, {rollback: true})
  assert.equal(lastState(db).batch, 1)
  const retried = await runInTx([ev(2, 'change', 1)])
  assert.deepEqual(plain(retried.report), plain(rolledBack.report))
  assert.equal(retried.batch, 2)

  // Missing range [2, 3] between change and approve yields unknown; late-arriving events take new seqs,
  // and only an explicit later change with fresh confirmations restores observed.
  const u = await runInTx([ev(3, 'signoff', 4), ev(4, 'submit', 5), ev(5, 'approve', 6)], {missing: [[2, 3]]})
  assert.deepEqual(u.report.checks.map(c => c.status), ['unknown', 'unknown'])
  // Pre-check with inspectWindow over host ledger + proposed event equals real append report.
  const ledger = [ev(1, 'signoff', 0), ev(2, 'change', 1), ev(3, 'signoff', 4), ev(4, 'submit', 5), ev(5, 'approve', 6)]
  const lateAndReset = [
    ev(6, 'note', 7), // late-arriving feed event appended at a new seq
    ev(7, 'change', 8),
    ev(8, 'signoff', 9),
    ev(9, 'submit', 10),
    ev(10, 'approve', 11),
    ev(11, 'execute', 12),
  ]
  const preCheck = inspectWindow([...ledger, ...lateAndReset], wsPolicy, {missing: [[2, 3]]})
  const real = await runInTx(lateAndReset)
  assert.deepEqual(plain(real.report.checks), plain(preCheck.checks.slice(-3)))
  assert.deepEqual(real.report.checks.map(c => c.status), ['observed', 'observed', 'observed'])

  // H2 & H3 on the recipe store: rolled-back approve must NOT allow stale append or stale checkpoint
  // to overwrite committed change; later execute after a clean reopen must be gap (never observed).
  const h3Db = {checkpoint: null, checkpointBatch: 0, checkpointDigest: null, journal: []}
  let active = h3Db
  const liveStore = {
    load: () => makeTxStore(active).load(),
    append: (s, r, c) => makeTxStore(active).append(s, r, c),
    checkpoint: (s, t, c) => makeTxStore(active).checkpoint(s, t, c),
  }
  const f3 = await openFlow({policy: wsPolicy, store: liveStore, checkpointEvery: 10})
  await f3.append([ev(1, 'change', 0), ev(2, 'signoff', 1), ev(3, 'submit', 2)])
  const tx3 = {
    checkpoint: h3Db.checkpoint,
    checkpointBatch: h3Db.checkpointBatch,
    checkpointDigest: h3Db.checkpointDigest,
    journal: [...h3Db.journal],
  }
  active = tx3
  await f3.append([ev(4, 'approve', 3)])
  active = h3Db // rollback
  const w3 = await openFlow({policy: wsPolicy, store: liveStore, checkpointEvery: 10})
  await w3.append([ev(5, 'change', 3)])
  // Stale checkpoint (H3) must be refused.
  await assert.rejects(f3.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
  // Stale append (H2) on a fresh rolled-back object must also be refused.
  const f2 = await openFlow({policy: wsPolicy, store: liveStore, checkpointEvery: 10})
  const tx2 = {
    checkpoint: h3Db.checkpoint,
    checkpointBatch: h3Db.checkpointBatch,
    checkpointDigest: h3Db.checkpointDigest,
    journal: [...h3Db.journal],
  }
  active = tx2
  await f2.append([ev(8, 'signoff', 4), ev(9, 'submit', 5), ev(10, 'approve', 6)])
  active = h3Db // rollback
  const w2 = await openFlow({policy: wsPolicy, store: liveStore, checkpointEvery: 10})
  await w2.append([ev(11, 'change', 4)])
  await assert.rejects(f2.append([ev(12, 'execute', 7)]), {code: 'ERR_CONCURRENT_WRITE'})
  // Clean reopen sees committed change@4 and later execute is gap.
  const g3 = await openFlow({policy: wsPolicy, store: liveStore, checkpointEvery: 10})
  assert.deepEqual(plain(g3.snapshot.last), {id: 11, step: 'change', seq: 4})
  const exec3 = await g3.append([ev(12, 'execute', 7)])
  assert.deepEqual(exec3.report.checks.map(c => c.status), ['gap'])
})

test('host recipe: pre-0.6.1 streams without digests upgrade cleanly on first append or checkpoint', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [{id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'}],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  const makePre061State = async withCheckpoint => {
    const db = {checkpoint: null, checkpointBatch: 0, checkpointDigest: null, journal: []}
    // Pre-0.6.1 store writes NULL digests (0.5.0 / 0.6.0 rows before adding the nullable digest column).
    const pre061Store = {
      load: () => ({checkpoint: db.checkpoint, journal: db.journal.map(r => r.record)}),
      append(_, record, ctx) {
        const batch = ctx ? ctx.batch : Number(record.split(' ')[1])
        db.journal.push({batch, digest: null, record})
      },
      checkpoint(_, text, ctx) {
        const batch = ctx ? ctx.batch : Number(text.split(' ')[1])
        db.checkpoint = text
        db.checkpointBatch = batch
        db.checkpointDigest = null
        db.journal = db.journal.filter(r => r.batch > batch)
      },
    }
    const oldFlow = await openFlow({policy: wsPolicy, store: pre061Store})
    await oldFlow.append([ev(1, 'change', 0)])
    await oldFlow.append([ev(2, 'signoff', 1)])
    if (withCheckpoint) await oldFlow.checkpoint()
    return db
  }

  // 1. Pre-0.6.1 journal-only stream: first 0.6.1 append succeeds and writes a non-null state digest.
  {
    const db = await makePre061State(false)
    const store = makeRecipeStore(db)
    const f = await openFlow({policy: wsPolicy, store})
    assert.equal(f.batch, 2)
    const res = await f.append([ev(3, 'submit', 2)])
    assert.equal(res.batch, 3)
    assert.deepEqual(res.report.checks.map(c => c.status), ['observed'])
    assert.match(recipeLastState(db).digest, /^[0-9a-f]{64}$/)
    // From this point on, a stale writer with a wrong digest at batch 3 is refused.
    const conflict = await store.append('ws', 'dummy', {batch: 4, expectedBatch: 3, digest: 'a'.repeat(64), expectedDigest: '0'.repeat(64)})
    assert.deepEqual(conflict, {conflict: true})
  }

  // 2. Pre-0.6.1 journal-only stream: checkpoint() succeeds and backfills checkpointDigest.
  {
    const db = await makePre061State(false)
    const store = makeRecipeStore(db)
    const f = await openFlow({policy: wsPolicy, store})
    await f.checkpoint()
    assert.equal(db.checkpointBatch, 2)
    assert.match(db.checkpointDigest, /^[0-9a-f]{64}$/)
    const res = await f.append([ev(3, 'submit', 2)])
    assert.deepEqual(res.report.checks.map(c => c.status), ['observed'])
  }

  // 3. Pre-0.6.1 checkpoint-only stream (empty journal): first 0.6.1 append succeeds and writes a digest.
  {
    const db = await makePre061State(true)
    assert.equal(db.checkpointBatch, 2)
    assert.equal(db.checkpointDigest, null)
    const store = makeRecipeStore(db)
    const f = await openFlow({policy: wsPolicy, store})
    assert.equal(f.batch, 2)
    const res = await f.append([ev(3, 'submit', 2)])
    assert.equal(res.batch, 3)
    assert.deepEqual(res.report.checks.map(c => c.status), ['observed'])
    assert.match(recipeLastState(db).digest, /^[0-9a-f]{64}$/)
  }

  // 4. Rolling upgrade / rollback to 0.6.0: a 0.6.0-style writer passing {batch, expectedBatch}
  // without digest writes a NULL digest row, and a 0.6.1 writer continues cleanly and restores digest CAS.
  {
    const db = await makePre061State(true)
    const store = makeRecipeStore(db)
    const f61 = await openFlow({policy: wsPolicy, store})
    await f61.append([ev(3, 'submit', 2)])
    assert.match(recipeLastState(db).digest, /^[0-9a-f]{64}$/)
    const store60 = {
      load: () => store.load(),
      append: (s, r, c) => store.append(s, r, {batch: c.batch, expectedBatch: c.expectedBatch}),
      checkpoint: (s, t, c) => store.checkpoint(s, t, {batch: c.batch, expectedBatch: c.expectedBatch}),
    }
    const f60 = await openFlow({policy: wsPolicy, store: store60})
    await f60.append([ev(4, 'change', 3)])
    assert.equal(recipeLastState(db).digest, null)
    const f61Again = await openFlow({policy: wsPolicy, store})
    const gap = await f61Again.append([ev(5, 'submit', 4)])
    assert.deepEqual(gap.report.checks.map(c => c.status), ['gap'])
    assert.match(recipeLastState(db).digest, /^[0-9a-f]{64}$/)
  }
})

test('two concurrent writers without async index: one wins, loser gets ERR_CONCURRENT_WRITE and can reopen', async () => {
  const modes = [
    () => ({}),
    () => {
      const records = new Map()
      return {identityIndex: {get: (_, id) => records.get(id), set: (_, id, r) => { records.set(id, r) }}}
    },
  ]
  for (const makeExtra of modes) {
    const store = createMemoryStore()
    const extra = makeExtra()
    const a = await openFlow({policy, store, ...extra})
    const b = await openFlow({policy, store, ...extra})
    const [ra, rb] = await Promise.allSettled([
      a.append([{id: 1, stream: 's', step: 'test', seq: 1}]),
      b.append([{id: 2, stream: 's', step: 'review', seq: 1}]),
    ])
    const won = [ra, rb].filter(r => r.status === 'fulfilled')
    const lost = [ra, rb].filter(r => r.status === 'rejected')
    assert.equal(won.length, 1)
    assert.equal(lost.length, 1)
    assert.equal(won[0].value.batch, 1)
    assert.equal(lost[0].reason.code, 'ERR_CONCURRENT_WRITE')
    const loaded = await store.load('s')
    assert.equal(loaded.journal.length, 1)
    const loser = await openFlow({policy, store, ...extra})
    assert.equal(loser.batch, 1)
    const next = await loser.append([{id: 3, stream: 's', step: 'deploy', seq: 2}])
    assert.equal(next.batch, 2)
  }
})

test('createMemoryStore restores a saved stream using two-argument checkpoint and append calls', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [{id: 'r', before: 'submit', require: ['signoff'], reset: 'change'}],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  const source = createMemoryStore()
  const f = await openFlow({policy: wsPolicy, store: source})
  await f.append([ev(1, 'change', 0)])
  await f.append([ev(2, 'signoff', 1)])
  await f.checkpoint()
  await f.append([ev(3, 'submit', 2)])
  const saved = await source.load('ws')

  // Restore checkpoint + journal with two-argument calls, open, and continue appending.
  const copy = createMemoryStore()
  await copy.checkpoint('ws', saved.checkpoint)
  for (const record of saved.journal) await copy.append('ws', record)
  const reopened = await openFlow({policy: wsPolicy, store: copy})
  assert.equal(reopened.batch, 3)
  assert.deepEqual(reopened.last.report.checks.map(c => c.status), ['observed'])
  const after = await reopened.append([ev(4, 'change', 3), ev(5, 'submit', 4)])
  assert.equal(after.batch, 4)
  assert.deepEqual(after.report.checks.map(c => c.status), ['gap'])
  await reopened.checkpoint()

  // Also restore a checkpoint-only stream (empty journal) and continue appending.
  const cpOnly = createMemoryStore()
  await cpOnly.checkpoint('ws', saved.checkpoint)
  const reopenedCp = await openFlow({policy: wsPolicy, store: cpOnly})
  assert.equal(reopenedCp.batch, 2)
  const next = await reopenedCp.append([ev(3, 'submit', 2)])
  assert.equal(next.batch, 3)
  assert.deepEqual(next.report.checks.map(c => c.status), ['observed'])
})

test('createMemoryStore.checkpoint refuses two-argument regression, missing journal rows, and conflicting pre-0.6.1 content', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [{id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'}],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})

  // 1. Direct two-argument checkpoint regression is refused with ERR_CONCURRENT_WRITE.
  {
    const base = createMemoryStore()
    const cps = []
    const f = await openFlow({
      policy: wsPolicy,
      store: {
        load: s => base.load(s),
        append: (s, r, c) => base.append(s, r, c),
        checkpoint: (s, t, c) => { cps.push(t); return base.checkpoint(s, t, c) },
      },
    })
    await f.append([ev(1, 'change', 0)])
    await f.checkpoint()
    await f.append([ev(2, 'change', 1)])
    await f.checkpoint()
    await assert.rejects(base.checkpoint('ws', cps[0]), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // 2. Host wrapper forwarding only (stream, record) and (stream, text) cannot lose a committed change.
  {
    const base = createMemoryStore()
    const twoArg = {
      load: s => base.load(s),
      append: (s, r) => base.append(s, r),
      checkpoint: (s, t) => base.checkpoint(s, t),
    }
    const a = await openFlow({policy: wsPolicy, store: twoArg})
    await a.append([ev(1, 'change', 0), ev(2, 'signoff', 1)])
    const b = await openFlow({policy: wsPolicy, store: twoArg})
    await b.append([ev(3, 'change', 2)])
    await b.checkpoint()
    await assert.rejects(a.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
    const c = await openFlow({policy: wsPolicy, store: twoArg})
    assert.equal(c.batch, 2)
    assert.deepEqual(plain(c.snapshot.last), {id: 3, step: 'change', seq: 2})
    const sub = await c.append([ev(4, 'submit', 3)])
    assert.deepEqual(sub.report.checks.map(x => x.status), ['gap'])
  }

  // Capture sealed journal records and checkpoints for two distinct histories (A and B).
  const capture = async batches => {
    const base = createMemoryStore()
    const recs = []
    const cps = []
    const ctxs = []
    const f = await openFlow({
      policy: wsPolicy,
      store: {
        load: s => base.load(s),
        append: (s, r, c) => { recs.push(r); return base.append(s, r, c) },
        checkpoint: (s, t, c) => { cps.push(t); ctxs.push(c); return base.checkpoint(s, t, c) },
      },
    })
    for (const events of batches) {
      await f.append(events)
      await f.checkpoint()
    }
    return {recs, cps, ctxs}
  }
  const histA = await capture([[ev(1, 'signoff', 0)], [ev(2, 'note', 1)]])
  const histB = await capture([[ev(9, 'change', 0)]])

  // 3. Context checkpoint with missing journal row between checkpointBatch (0) and lastBatch (2).
  {
    const s = createMemoryStore()
    await s.append('ws', histA.recs[1]) // batch 2 only, no batch 1 row
    await assert.rejects(s.checkpoint('ws', histA.cps[0], {batch: 1, expectedBatch: 0}), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // 4. Pre-0.6.1 journal row (written without digest): conflicting checkpoint is refused by content fallback,
  // while matching checkpoint is accepted and populates the stored checkpoint digest.
  {
    const s = createMemoryStore()
    await s.append('ws', histA.recs[0]) // two-argument append -> stored digest is undefined
    await assert.rejects(s.checkpoint('ws', histB.cps[0], histB.ctxs[0]), {code: 'ERR_CONCURRENT_WRITE'})
    await s.checkpoint('ws', histA.cps[0], histA.ctxs[0])
    const reopened = await openFlow({policy: wsPolicy, store: s})
    assert.equal(reopened.batch, 1)
    assert.equal(reopened.snapshot.last.step, 'signoff')
  }

  // 5. Batch-only context (0.6.0 style, without digest/expectedDigest) still enforces expectedBatch CAS on append.
  {
    const s = createMemoryStore()
    await s.append('ws', histA.recs[0], {batch: 1, expectedBatch: 0})
    await assert.rejects(s.append('ws', histB.recs[0], {batch: 1, expectedBatch: 0}), {code: 'ERR_CONCURRENT_WRITE'})
  }
})

test('outer transaction rollback: stale flow object never causes false observed on retry (H1) or next append (H2)', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [
      {id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'},
      {id: 'approve', before: 'approve', require: ['submit'], reset: 'change'},
      {id: 'execute', before: 'execute', require: ['approve'], reset: 'change'},
    ],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  const makeMemoryTx = () => {
    const base = createMemoryStore()
    let inTx = false
    return {
      begin() { inTx = true },
      rollback() { inTx = false },
      load: s => base.load(s),
      append: (s, r, c) => (inTx ? undefined : base.append(s, r, c)),
      checkpoint: (s, t, c) => (inTx ? undefined : base.checkpoint(s, t, c)),
    }
  }
  const makePlainBatchStore = () => {
    let db = {cp: null, cpN: 0, rows: []}
    let saved = null
    const last = () => (db.rows.length ? db.rows.at(-1).n : db.cpN)
    return {
      begin() { saved = {...db, rows: [...db.rows]} },
      rollback() { db = saved },
      load: () => ({checkpoint: db.cp, journal: db.rows.map(r => r.t)}),
      append(_, t, c) {
        if (c.expectedBatch !== last()) return {conflict: true}
        db.rows.push({n: c.batch, t})
      },
      checkpoint(_, t, c) {
        if (c.batch < db.cpN || c.batch > last()) return {conflict: true}
        db.cp = t
        db.cpN = c.batch
        db.rows = db.rows.filter(r => r.n > c.batch)
      },
    }
  }

  // H1: rolled-back change retried on the same flow object must NOT return replayed:true.
  // Works on both createMemoryStore and a minimal store without digest checking.
  for (const make of [makeMemoryTx, makePlainBatchStore]) {
    const s = make()
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([ev(1, 'signoff', 0)])
    s.begin()
    await f.append([ev(2, 'change', 1)])
    s.rollback()
    await assert.rejects(f.append([ev(2, 'change', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
    // Stale flow stays stopped after detecting rollback.
    await assert.rejects(f.append([ev(3, 'submit', 2)]), {code: 'ERR_CONCURRENT_WRITE'})
    // Host reopens, repeats the rolled-back change, and later submit is gap (never observed).
    const g = await openFlow({policy: wsPolicy, store: s})
    assert.equal(g.batch, 1)
    await g.append([ev(2, 'change', 1)])
    const sub = await g.append([ev(3, 'submit', 2)])
    assert.deepEqual(sub.report.checks.map(c => c.status), ['gap'])
  }

  // H2: another writer takes the rolled-back batch number with change; stale object's execute is refused.
  {
    const s = makeMemoryTx()
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([ev(1, 'change', 0), ev(2, 'signoff', 1), ev(3, 'submit', 2)])
    s.begin()
    const rolled = await f.append([ev(4, 'approve', 3)])
    assert.deepEqual(rolled.report.checks.map(c => c.status), ['observed'])
    s.rollback()
    const w = await openFlow({policy: wsPolicy, store: s})
    await w.append([ev(5, 'change', 3)])
    await assert.rejects(f.append([ev(6, 'execute', 4)]), {code: 'ERR_CONCURRENT_WRITE'})
    const g = await openFlow({policy: wsPolicy, store: s})
    const exec = await g.append([ev(6, 'execute', 4)])
    const full = inspectWindow(
      [ev(1, 'change', 0), ev(2, 'signoff', 1), ev(3, 'submit', 2), ev(5, 'change', 3), ev(6, 'execute', 4)],
      wsPolicy,
    )
    assert.equal(exec.report.checks.at(-1).status, 'gap')
    assert.equal(exec.report.checks.at(-1).status, full.checks.at(-1).status)
  }

  // H2b (multi-batch rollback): rolled-back approve + note vs committed change + same note.
  {
    const s = makeMemoryTx()
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([ev(1, 'change', 0), ev(2, 'signoff', 1), ev(3, 'submit', 2)])
    s.begin()
    await f.append([ev(4, 'approve', 3)])
    await f.append([ev(7, 'note', 4)])
    s.rollback()
    const w = await openFlow({policy: wsPolicy, store: s})
    await w.append([ev(5, 'change', 3)])
    await w.append([ev(7, 'note', 4)])
    await assert.rejects(f.append([ev(6, 'execute', 5)]), {code: 'ERR_CONCURRENT_WRITE'})
    const g = await openFlow({policy: wsPolicy, store: s})
    const exec = await g.append([ev(6, 'execute', 5)])
    assert.equal(exec.report.checks.at(-1).status, 'gap')
  }
})

test('confirmLastInStore verifies full committed state on retry across checkpoints, earlier batches and content digests', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [
      {id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'},
      {id: 'approve', before: 'approve', require: ['submit'], reset: 'change'},
      {id: 'execute', before: 'execute', require: ['approve'], reset: 'change'},
    ],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  const makeDigestTx = () => {
    let db = {cp: null, cpN: 0, cpD: null, rows: []}
    let saved = null
    const tip = () => (db.rows.length ? db.rows.at(-1) : {n: db.cpN, d: db.cpD})
    return {
      begin() { saved = {...db, rows: [...db.rows]} },
      rollback() { db = saved; saved = null },
      load: () => ({checkpoint: db.cp, journal: db.rows.map(r => r.t)}),
      append(_, t, c) {
        const l = tip()
        if (c.expectedBatch !== l.n || c.expectedDigest !== l.d) return {conflict: true}
        db.rows = [...db.rows, {n: c.batch, d: c.digest, t}]
      },
      checkpoint(_, t, c) {
        if (c.batch < db.cpN || c.batch > tip().n) return {conflict: true}
        const row = db.rows.find(r => r.n === c.batch)
        const d = row ? row.d : (c.batch === db.cpN ? db.cpD : undefined)
        if (d === undefined || d !== c.digest) return {conflict: true}
        db = {cp: t, cpN: c.batch, cpD: c.digest, rows: db.rows.filter(r => r.n > c.batch)}
      },
    }
  }
  const makeMemoryTx = () => {
    const base = createMemoryStore()
    let buf = null
    let bufCp = null
    return {
      begin() { buf = []; bufCp = null },
      rollback() { buf = null; bufCp = null },
      load: async s => {
        const l = await base.load(s)
        return buf ? {checkpoint: bufCp ?? l.checkpoint, journal: [...l.journal, ...buf]} : l
      },
      append: (s, t, c) => (buf ? void buf.push(t) : base.append(s, t, c)),
      checkpoint: (s, t, c) => (buf ? void (bufCp = t) : base.checkpoint(s, t, c)),
    }
  }

  // Two-batch rollback cases: (A) stale flow checkpointed inside tx, (B) rival checkpointed between
  // the two batches, (C) nobody checkpointed, (D) rival checkpointed at last.batch.
  for (const make of [makeDigestTx, makeMemoryTx]) {
    for (const mode of ['stale-cp', 'rival-between-cp', 'no-cp', 'rival-at-last-cp']) {
      const s = make()
      const f = await openFlow({policy: wsPolicy, store: s, checkpointEvery: mode === 'stale-cp' ? 2 : 64})
      await f.append([ev(1, 'change', 0)])
      s.begin()
      await f.append([ev(2, 'signoff', 1)])
      const rolled = await f.append([ev(3, 'submit', 2)])
      assert.deepEqual(rolled.report.checks.map(c => c.status), ['observed'])
      if (mode === 'stale-cp') await f.checkpoint()
      s.rollback()

      const w = await openFlow({policy: wsPolicy, store: s, checkpointEvery: 64})
      await w.append([ev(9, 'note', 1)])
      if (mode === 'rival-between-cp') await w.checkpoint()
      const committed = await w.append([ev(3, 'submit', 2)])
      assert.deepEqual(committed.report.checks.map(c => c.status), ['gap'])
      if (mode === 'rival-at-last-cp') await w.checkpoint()

      await assert.rejects(f.append([ev(3, 'submit', 2)]), {code: 'ERR_CONCURRENT_WRITE'})
    }
  }

  // Single-batch rollback where another writer stored different content under the same batch number.
  {
    const s = makeDigestTx()
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([ev(1, 'change', 0)])
    s.begin()
    await f.append([ev(2, 'signoff', 1)])
    s.rollback()
    const w = await openFlow({policy: wsPolicy, store: s})
    await w.append([ev(9, 'note', 1)])
    await assert.rejects(f.append([ev(2, 'signoff', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // Rival writer checkpointed ABOVE stale flow's last.batch (even when batch 2 itself matched).
  {
    const s = makeDigestTx()
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([ev(1, 'change', 0)])
    await f.append([ev(2, 'signoff', 1)])
    const w = await openFlow({policy: wsPolicy, store: s})
    await w.append([ev(3, 'change', 2)])
    await w.checkpoint()
    await assert.rejects(f.append([ev(2, 'signoff', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // Identical snapshot with different content digest (maxChecks differs on empty batch):
  // both retry (confirmLastInStore) and stale next append (expectedDigest) must be refused.
  {
    const s = makeDigestTx()
    const fRetry = await openFlow({policy: wsPolicy, store: s})
    await fRetry.append([ev(1, 'change', 0)])
    s.begin()
    await fRetry.append([], {maxChecks: 10})
    s.rollback()
    const fAppend = await openFlow({policy: wsPolicy, store: s})
    s.begin()
    await fAppend.append([], {maxChecks: 10})
    s.rollback()
    const w = await openFlow({policy: wsPolicy, store: s})
    await w.append([], {maxChecks: 20})
    await assert.rejects(fRetry.append([], {maxChecks: 10}), {code: 'ERR_CONCURRENT_WRITE'})
    await assert.rejects(fAppend.append([ev(2, 'note', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // Rolled-back batch 3 has the exact same (snapshot, contentDigest) as committed batch 1:
  // curBatch === last.batch must still refuse returning {batch: 3, replayed: true}.
  {
    const s = makeDigestTx()
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([], {maxChecks: 10}) // batch 1 committed
    s.begin()
    await f.append([], {maxChecks: 20}) // batch 2 rolled back
    await f.append([], {maxChecks: 10}) // batch 3 rolled back, same snapshot & contentDigest as batch 1
    s.rollback()
    await assert.rejects(f.append([], {maxChecks: 10}), {code: 'ERR_CONCURRENT_WRITE'})
  }

  // After confirmLastInStore refuses a retry, the flow is stopped and touches the store no more.
  {
    let calls = {load: 0, append: 0, checkpoint: 0}
    let committed = []
    let inTx = false
    const nonCasStore = {
      load() { calls.load++; return {checkpoint: null, journal: [...committed]} },
      append(_, r) { calls.append++; if (!inTx) committed.push(r) },
      checkpoint() { calls.checkpoint++ },
    }
    const f = await openFlow({policy: wsPolicy, store: nonCasStore})
    await f.append([ev(1, 'change', 0)])
    inTx = true
    await f.append([ev(2, 'signoff', 1)])
    inTx = false
    await assert.rejects(f.append([ev(2, 'signoff', 1)]), {code: 'ERR_CONCURRENT_WRITE'})
    const afterRefusal = {...calls}
    await assert.rejects(f.append([ev(3, 'submit', 2)]), {code: 'ERR_CONCURRENT_WRITE'})
    await assert.rejects(f.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
    assert.deepEqual(calls, afterRefusal)
  }
})

test('host recipe: late signoff, approve and change events before and after an explicit reset', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [
      {id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'},
      {id: 'approve', before: 'approve', require: ['submit'], reset: 'change'},
      {id: 'execute', before: 'execute', require: ['approve'], reset: 'change'},
    ],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  const startWithGap = async () => {
    const flow = await openFlow({policy: wsPolicy, store: createMemoryStore()})
    await flow.append([ev(1, 'change', 0)])
    await flow.append([ev(4, 'note', 3)], {missing: [[1, 2]]})
    return flow
  }

  // 1. Late signoff BEFORE explicit reset: gap keeps cycle unknown; reset clears it.
  {
    const f = await startWithGap()
    const u = await f.append([ev(2, 'signoff', 4), ev(5, 'submit', 5)])
    assert.deepEqual(u.report.checks.map(c => c.status), ['unknown'])
    const gap = await f.append([ev(6, 'change', 6), ev(7, 'submit', 7)])
    assert.deepEqual(gap.report.checks.map(c => c.status), ['gap'])
    const ok = await f.append([ev(8, 'signoff', 8), ev(9, 'submit', 9)])
    assert.deepEqual(ok.report.checks.map(c => c.status), ['observed'])
  }

  // 2. Late approve BEFORE explicit reset: gap keeps approve and execute unknown; reset clears it.
  {
    const f = await startWithGap()
    const u = await f.append([ev(2, 'approve', 4), ev(5, 'execute', 5)])
    assert.deepEqual(u.report.checks.map(c => [c.rule, c.status]), [['approve', 'unknown'], ['execute', 'unknown']])
    const gap = await f.append([ev(6, 'change', 6), ev(7, 'execute', 7)])
    assert.deepEqual(gap.report.checks.map(c => [c.rule, c.status]), [['execute', 'gap']])
    const ok = await f.append([ev(8, 'signoff', 8), ev(9, 'submit', 9), ev(10, 'approve', 10), ev(11, 'execute', 11)])
    assert.deepEqual(ok.report.checks.map(c => c.status), ['observed', 'observed', 'observed'])
  }

  // 3. Late change BEFORE explicit reset: acts as a reset requiring fresh confirmations.
  {
    const f = await startWithGap()
    const gap = await f.append([ev(2, 'change', 4), ev(5, 'submit', 5)])
    assert.deepEqual(gap.report.checks.map(c => c.status), ['gap'])
    const ok = await f.append([ev(6, 'signoff', 6), ev(7, 'submit', 7)])
    assert.deepEqual(ok.report.checks.map(c => c.status), ['observed'])
  }

  // 4. Late signoff AFTER explicit reset: record outside rules (A) or follow with another reset (B).
  {
    const fA = await startWithGap()
    await fA.append([ev(7, 'change', 4)])
    const gapA = await fA.append([ev(2, 'late-signoff', 5), ev(8, 'submit', 6)])
    assert.deepEqual(gapA.report.checks.map(c => c.status), ['gap'])
    const okA = await fA.append([ev(9, 'signoff', 7), ev(10, 'submit', 8)])
    assert.deepEqual(okA.report.checks.map(c => c.status), ['observed'])

    const fB = await startWithGap()
    await fB.append([ev(7, 'change', 4)])
    const gapB = await fB.append([ev(2, 'signoff', 5), ev(8, 'change', 6), ev(9, 'submit', 7)])
    assert.deepEqual(gapB.report.checks.map(c => c.status), ['gap'])
    const okB = await fB.append([ev(10, 'signoff', 8), ev(11, 'submit', 9)])
    assert.deepEqual(okB.report.checks.map(c => c.status), ['observed'])
  }

  // 5. Late approve AFTER explicit reset: record outside rules (A) or follow with another reset (B).
  {
    const fA = await startWithGap()
    await fA.append([ev(7, 'change', 4), ev(8, 'signoff', 5), ev(9, 'submit', 6)])
    const gapA = await fA.append([ev(2, 'late-approve', 7), ev(10, 'execute', 8)])
    assert.deepEqual(gapA.report.checks.map(c => c.status), ['gap'])
    const okA = await fA.append([ev(11, 'approve', 9), ev(12, 'execute', 10)])
    assert.deepEqual(okA.report.checks.map(c => c.status), ['observed', 'observed'])

    const fB = await startWithGap()
    await fB.append([ev(7, 'change', 4), ev(8, 'signoff', 5), ev(9, 'submit', 6)])
    const gapB = await fB.append([ev(2, 'approve', 7), ev(10, 'change', 8), ev(11, 'execute', 9)])
    assert.equal(gapB.report.checks.at(-1).rule, 'execute')
    assert.equal(gapB.report.checks.at(-1).status, 'gap')
    const okB = await fB.append([ev(12, 'signoff', 10), ev(13, 'submit', 11), ev(14, 'approve', 12), ev(15, 'execute', 13)])
    assert.deepEqual(okB.report.checks.map(c => c.status), ['observed', 'observed', 'observed'])
  }

  // 6. Late change AFTER explicit reset: outside rules preserves the newer cycle; under 'change' resets it.
  {
    const fA = await startWithGap()
    await fA.append([ev(7, 'change', 4), ev(8, 'signoff', 5), ev(9, 'submit', 6), ev(10, 'approve', 7)])
    const okA = await fA.append([ev(2, 'late-change', 8), ev(11, 'execute', 9)])
    assert.deepEqual(okA.report.checks.map(c => c.status), ['observed'])

    const fB = await startWithGap()
    await fB.append([ev(7, 'change', 4), ev(8, 'signoff', 5), ev(9, 'submit', 6), ev(10, 'approve', 7)])
    const gapB = await fB.append([ev(2, 'change', 8), ev(11, 'execute', 9)])
    assert.deepEqual(gapB.report.checks.map(c => c.status), ['gap'])
  }
})

test('stateDigest covers report and identity: rolled-back history ending in same snapshot refuses retry and stale checkpoint', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [{id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'}],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})
  const makeDigestTx = () => {
    let db = {cp: null, cpN: 0, cpD: null, rows: []}
    let saved = null
    const tip = () => (db.rows.length ? db.rows.at(-1) : {n: db.cpN, d: db.cpD})
    return {
      begin() { saved = {...db, rows: [...db.rows]} },
      rollback() { db = saved; saved = null },
      load: () => ({checkpoint: db.cp, journal: db.rows.map(r => r.t)}),
      append(_, t, c) {
        const l = tip()
        if (c.expectedBatch !== l.n || c.expectedDigest !== l.d) return {conflict: true}
        db.rows = [...db.rows, {n: c.batch, d: c.digest, t}]
      },
      checkpoint(_, t, c) {
        if (c.batch < db.cpN || c.batch > tip().n) return {conflict: true}
        const row = db.rows.find(r => r.n === c.batch)
        const d = row ? row.d : (c.batch === db.cpN ? db.cpD : undefined)
        if (d === undefined || d !== c.digest) return {conflict: true}
        db = {cp: t, cpN: c.batch, cpD: c.digest, rows: db.rows.filter(r => r.n > c.batch)}
      },
    }
  }

  // Case 1: maxIdentityEntries: 0, no index — two histories end in the same snapshot and contentDigest
  // but different reports (observed vs gap). Both stale retry and stale checkpoint must be refused.
  const lastNoIdx = [ev(3, 'submit', 2), ev(4, 'signoff', 3)]
  for (const mode of ['retry', 'checkpoint']) {
    const s = makeDigestTx()
    const open = () => openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 0})
    const f = await open()
    await f.append([ev(1, 'change', 0)])
    s.begin()
    await f.append([ev(2, 'signoff', 1)])
    const rolled = await f.append(lastNoIdx)
    assert.deepEqual(rolled.report.checks.map(c => c.status), ['observed'])
    s.rollback()
    const w = await open()
    await w.append([ev(2, 'note', 1)])
    const committed = await w.append(lastNoIdx)
    assert.deepEqual(committed.report.checks.map(c => c.status), ['gap'])
    if (mode === 'retry') {
      await assert.rejects(f.append(lastNoIdx), {code: 'ERR_CONCURRENT_WRITE'})
    } else {
      await assert.rejects(f.checkpoint(), {code: 'ERR_CONCURRENT_WRITE'})
      const fresh = await open()
      assert.deepEqual(fresh.last.report.checks.map(c => c.status), ['gap'])
    }
  }

  // Case 2: sync identityIndex with README setting (maxIdentityEntries: 0, checkpointEvery: 1).
  {
    const s = makeDigestTx()
    let map = new Map()
    let savedMap = null
    const syncIdx = {get: (_, id) => map.get(id), set: (_, id, r) => { map.set(id, r) }}
    const open = () => openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 0, checkpointEvery: 1, identityIndex: syncIdx})
    const lastSync = [ev(4, 'submit', 3), ev(5, 'signoff', 4)]
    const f = await open()
    await f.append([ev(1, 'change', 0)])
    s.begin()
    savedMap = new Map(map)
    await f.append([ev(2, 'signoff', 1), ev(3, 'note', 2)])
    const rolled = await f.append(lastSync)
    assert.deepEqual(rolled.report.checks.map(c => c.status), ['observed'])
    s.rollback()
    map = savedMap
    const w = await open()
    await w.append([ev(2, 'recheck', 1), ev(3, 'note', 2)])
    const committed = await w.append(lastSync)
    assert.deepEqual(committed.report.checks.map(c => c.status), ['gap'])
    await assert.rejects(f.append(lastSync), {code: 'ERR_CONCURRENT_WRITE'})
  }
})

test('confirmLastInStore, openFlow and createMemoryStore remaining guards: policy, limits, later batch, holes, pre-checkpoint records, 2-arg checkpoint and reopen digest', async () => {
  const wsPolicy = {
    scope: 'ws',
    complete: true,
    rules: [{id: 'submit', before: 'submit', require: ['signoff'], reset: 'change'}],
  }
  const strictPolicy = {
    scope: 'ws',
    complete: true,
    rules: [{id: 'submit', before: 'submit', require: ['signoff', 'recheck'], reset: 'change'}],
  }
  const ev = (id, step, seq) => ({id, stream: 'ws', step, seq})

  // 1. Policy guard: retry refuses a batch committed under another policy (ERR_POLICY_DIGEST).
  {
    let db = {cp: null, rows: []}
    let saved = null
    const s = {
      begin() { saved = {cp: db.cp, rows: [...db.rows]} },
      rollback() { db = saved; saved = null },
      load: () => ({checkpoint: db.cp, journal: [...db.rows]}),
      append(_, r) { db.rows.push(r) },
      checkpoint(_, t) { db.cp = t; db.rows = [] },
    }
    const batch = [ev(1, 'signoff', 0), ev(2, 'submit', 1)]
    const f = await openFlow({policy: wsPolicy, store: s})
    s.begin()
    const rolled = await f.append(batch)
    assert.deepEqual(rolled.report.checks.map(c => c.status), ['observed'])
    s.rollback()
    const w = await openFlow({policy: strictPolicy, store: s})
    const committed = await w.append(batch)
    assert.deepEqual(committed.report.checks.map(c => c.status), ['gap'])
    await assert.rejects(f.append(batch), {code: 'ERR_POLICY_DIGEST'})
  }

  // 2. Recorded limits guard: retry after reopen with different maxIdentityEntries succeeds.
  {
    const s = createMemoryStore()
    const batch = [ev(1, 'signoff', 0), ev(2, 'submit', 1)]
    const f1 = await openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 2})
    const r1 = await f1.append(batch)
    const f2 = await openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 0})
    const again = await f2.append(batch)
    assert.equal(again.batch, 1)
    assert.equal(again.replayed, true)
    assert.deepEqual(plain(again.report), plain(r1.report))
  }

  // 3. Stop at last.batch: retry of batch 1 succeeds even after another writer appended batch 2.
  {
    const s = createMemoryStore()
    const f = await openFlow({policy: wsPolicy, store: s})
    const r1 = await f.append([ev(1, 'signoff', 0)])
    const w = await openFlow({policy: wsPolicy, store: s})
    await w.append([ev(2, 'note', 1)])
    const again = await f.append([ev(1, 'signoff', 0)])
    assert.equal(again.batch, 1)
    assert.equal(again.replayed, true)
    assert.deepEqual(plain(again.report), plain(r1.report))
  }

  // 4. Hole guard: missing journal record during retry fails with ERR_CORRUPT_STORAGE.
  {
    const rows = []
    const s = {
      load: () => ({checkpoint: null, journal: [...rows]}),
      append(_, r) { rows.push(r) },
      checkpoint() {},
    }
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([])
    await f.append([ev(1, 'note', 0)])
    rows.shift() // remove batch 1, leaving a hole before batch 2
    await assert.rejects(f.append([ev(1, 'note', 0)]), {code: 'ERR_CORRUPT_STORAGE'})
  }

  // 5. Pre-checkpoint journal records: skipped when at cpBatch, refused when out of order after cpBatch.
  {
    let cp = null
    let rows = []
    const s = {
      load: () => ({checkpoint: cp, journal: [...rows]}),
      append(_, r) { rows.push(r) },
      checkpoint(_, t) { cp = t }, // deliberately keep old journal records (crash before drop)
    }
    const f = await openFlow({policy: wsPolicy, store: s})
    await f.append([ev(1, 'signoff', 0)])
    await f.checkpoint()
    const r2 = await f.append([ev(2, 'submit', 1)])
    // Journal holds [rec1, rec2] with checkpoint at batch 1: retry skips rec1 and succeeds.
    const again = await f.append([ev(2, 'submit', 1)])
    assert.equal(again.batch, 2)
    assert.equal(again.replayed, true)
    assert.deepEqual(plain(again.report), plain(r2.report))
    // Add batch 3 and put old rec1 after rec2 -> out-of-order pre-checkpoint record fails with ERR_CORRUPT_STORAGE.
    await f.append([ev(3, 'note', 2)])
    rows = [rows[1], rows[0], rows[2]]
    await assert.rejects(f.append([ev(3, 'note', 2)]), {code: 'ERR_CORRUPT_STORAGE'})
  }

  // 6. Two-argument createMemoryStore.checkpoint below lastBatch keeps lastBatch/lastDigest intact,
  // and two-argument checkpoint restore sets lastDigest from checkpointStateDigest.
  {
    const base = createMemoryStore()
    const recs = []
    const recCtxs = []
    const cps = []
    const recorder = {
      load: s => base.load(s),
      append: (s, r, c) => { recs.push(r); recCtxs.push(c); return base.append(s, r, c) },
      checkpoint: (s, t, c) => { cps.push(t); return base.checkpoint(s, t, c) },
    }
    const f = await openFlow({policy: wsPolicy, store: recorder})
    await f.append([ev(1, 'signoff', 0)])
    await f.checkpoint()
    await f.append([ev(2, 'submit', 1)])
    await f.append([ev(3, 'note', 2)])

    const s = createMemoryStore()
    await s.append('ws', recs[0], recCtxs[0])
    await s.append('ws', recs[1], recCtxs[1])
    // Two-argument checkpoint at batch 1 while lastBatch is 2 must NOT lower lastBatch to 1.
    await s.checkpoint('ws', cps[0])
    await assert.rejects(s.append('ws', recs[1], recCtxs[1]), {code: 'ERR_CONCURRENT_WRITE'})
    await s.append('ws', recs[2], recCtxs[2])
    const reopened = await openFlow({policy: wsPolicy, store: s})
    assert.equal(reopened.batch, 3)

    // Restoring cp1 with two-argument checkpoint populates lastDigest so wrong expectedDigest is rejected.
    const s2 = createMemoryStore()
    await s2.checkpoint('ws', cps[0])
    await assert.rejects(
      s2.append('ws', recs[1], {...recCtxs[1], expectedDigest: '0'.repeat(64)}),
      {code: 'ERR_CONCURRENT_WRITE'},
    )
    await s2.append('ws', recs[1], recCtxs[1])
  }

  // 7. Reopened flow passes previous checkpoint's state digest as expectedDigest on next checkpoint().
  {
    const base = createMemoryStore()
    const cpCtxs = []
    const s = {
      load: st => base.load(st),
      append: (st, r, c) => base.append(st, r, c),
      checkpoint: (st, t, c) => { cpCtxs.push(c); return base.checkpoint(st, t, c) },
    }
    const f1 = await openFlow({policy: wsPolicy, store: s})
    await f1.append([ev(1, 'signoff', 0)])
    await f1.checkpoint()
    const f2 = await openFlow({policy: wsPolicy, store: s})
    await f2.append([ev(2, 'submit', 1)])
    await f2.checkpoint()
    assert.equal(cpCtxs.length, 2)
    assert.equal(cpCtxs[0].expectedBatch, 0)
    assert.equal(cpCtxs[0].expectedDigest, null)
    assert.match(cpCtxs[0].digest, /^[0-9a-f]{64}$/)
    assert.equal(cpCtxs[1].batch, 2)
    assert.equal(cpCtxs[1].expectedBatch, 1)
    assert.equal(cpCtxs[1].expectedDigest, cpCtxs[0].digest)
  }

  // 8. stateDigest must still cover snapshot: identical contentDigest, report, and identity at batch 3
  // with different snapshot rule state (signoff vs recheck at batch 2) must refuse retry and next submit.
  {
    const makeTx = async () => {
      const base = createMemoryStore()
      const {checkpoint} = await legacyCheckpoint(wsPolicy, ev(1, 'change', 0))
      await base.checkpoint(wsPolicy.scope, checkpoint)
      let buf = null
      return {
        begin() { buf = [] },
        rollback() { buf = null },
        load: async s => {
          const l = await base.load(s)
          return buf ? {checkpoint: l.checkpoint, journal: [...l.journal, ...buf]} : l
        },
        append: (s, r, c) => (buf ? void buf.push(r) : base.append(s, r, c)),
        checkpoint: (s, t, c) => (buf ? undefined : base.checkpoint(s, t, c)),
      }
    }
    const s = await makeTx()
    const fRetry = await openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 4})
    const fNext = await openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 4})
    for (const f of [fRetry, fNext]) {
      s.begin()
      await f.append([ev(2, 'signoff', 2)])
      await f.append([ev(3, 'note', 3)])
      s.rollback()
    }
    const w = await openFlow({policy: wsPolicy, store: s, maxIdentityEntries: 4})
    await w.append([ev(2, 'recheck', 2)])
    const committed = await w.append([ev(3, 'note', 3)])
    assert.deepEqual(plain(committed.report), plain(fRetry.last.report))
    assert.deepEqual(plain(committed.identity), plain(fRetry.last.identity))
    await assert.rejects(fRetry.append([ev(3, 'note', 3)]), {code: 'ERR_CONCURRENT_WRITE'})
    await assert.rejects(fNext.append([ev(4, 'submit', 4)]), {code: 'ERR_CONCURRENT_WRITE'})
  }
})
