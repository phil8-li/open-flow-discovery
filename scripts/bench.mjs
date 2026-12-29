#!/usr/bin/env node
// Benchmarks with synthetic input. Each scenario runs in a fresh child process so that peak RSS
// (process.resourceUsage().maxRSS) belongs to that scenario alone. Prints one JSON line per scenario.
//   node scripts/bench.mjs            run all scenarios
//   node scripts/bench.mjs <name>     run one scenario in this process
import {verifyStreamRun} from './stream-budget.mjs'
import {createHash} from 'node:crypto'
import {spawn, spawnSync} from 'node:child_process'
import {existsSync, mkdtempSync, openSync, readSync, writeSync, closeSync, readdirSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  comparePolicies, createMemoryAsyncIdentityIndex, createMemoryStore, createSnapshot, encodeReport, encodedLength,
  inspect, inspectWindow, openFlow, presetRule, resumeInspect,
} from '../index.js'
import {createFileStore} from '../file-store.js'
import {streamInspect} from '../stream.js'
import {runCli} from '../src/cli-core.js'
import {sha256} from '../src/sha256.js'

const policy = {scope: 'bench', complete: true,
  rules: [{id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'}]}
const CYCLE = ['review', 'test', 'deploy', 'change']

function stream(count, gapEvery = 0) {
  const events = []
  const missing = []
  for (let seq = 0; events.length < count; seq++) {
    if (gapEvery && seq % gapEvery === gapEvery - 1) {
      missing.push([seq, seq])
      continue
    }
    events.push({id: seq + 1, stream: 'bench', step: CYCLE[seq % 4], seq})
  }
  return {events, missing}
}

// The largest {events, policy} JSON text up to 1 MiB, built in linear time.
function fill(events, rules, make, firstSeq) {
  let size = Buffer.byteLength(JSON.stringify({events, policy: rules}))
  for (let seq = firstSeq; ; seq++) {
    const event = make(seq)
    const added = Buffer.byteLength(JSON.stringify(event)) + (events.length ? 1 : 0)
    if (size + added > 1048576) break
    events.push(event)
    size += added
  }
  return JSON.stringify({events, policy: rules})
}

const time = run => {
  const started = process.hrtime.bigint()
  const value = run()
  return {value, ms: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10}
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// FL-13: batched async identity index over a simulated remote link (or zero-delay local overhead).
async function asyncIndexRemote({seed = 13001, batches = 100, batchSize = 100, checkpointEvery = 16, simulateDelay = true} = {}) {
  const rand = mulberry32(seed)
  const store = createMemoryStore()
  const backing = createMemoryAsyncIdentityIndex()
  let getManyCalls = 0
  let commitCalls = 0
  const rpcDelay = () => {
    const r = rand()
    // Base 2..6 ms plus 5 % tail spike of 10..16 ms so p50 and p95 separate cleanly.
    const ms = r > 0.95 ? 10 + Math.floor(rand() * 7) : 2 + Math.floor(rand() * 5)
    return new Promise(resolve => setTimeout(resolve, ms))
  }
  const remote = {
    async getMany(stream, ids) {
      getManyCalls++
      if (simulateDelay) await rpcDelay()
      return backing.getMany(stream, ids)
    },
    async commit(stream, entries) {
      commitCalls++
      if (simulateDelay) await rpcDelay()
      return backing.commit(stream, entries)
    },
  }
  const flow = await openFlow({policy, store, asyncIdentityIndex: remote, checkpointEvery, maxIdentityEntries: 0})
  const latencies = []
  let checks = 0
  let unknown = 0
  let peakHeap = 0
  const started = process.hrtime.bigint()
  let seq = 0
  for (let b = 0; b < batches; b++) {
    const list = []
    for (let i = 0; i < batchSize; i++) {
      // Non-monotonic random-like string IDs that defeat the max-id horizon without an index.
      const tag = Math.floor(rand() * 0xffffff).toString(16).padStart(6, '0')
      list.push({id: `r-${tag}-${seq}`, stream: 'bench', step: CYCLE[seq % 4], seq})
      seq++
    }
    const t0 = process.hrtime.bigint()
    const {report} = await flow.append(list)
    const elapsed = Number(process.hrtime.bigint() - t0) / 1e6
    latencies.push(elapsed)
    checks += report.checks.length
    for (const c of report.checks) if (c.status === 'unknown') unknown++
    const heap = process.memoryUsage().heapUsed
    if (heap > peakHeap) peakHeap = heap
  }
  const totalMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6)
  const sorted = [...latencies].sort((a, b) => a - b)
  const round1 = n => Math.round(n * 10) / 10
  return {
    seed,
    events: batches * batchSize,
    batches,
    batchSize,
    getManyCalls,
    commitCalls,
    callsPerBatch: round1((getManyCalls + commitCalls) / batches),
    checks,
    unknown,
    ms: totalMs,
    p50Ms: round1(percentile(sorted, 0.5)),
    p95Ms: round1(percentile(sorted, 0.95)),
    maxMs: round1(sorted[sorted.length - 1]),
    peakHeapMiB: round1(peakHeap / 1048576),
    finalSnapshotBytes: encodedLength(flow.snapshot),
  }
}

// FL-09: one stream through openFlow and the file store. Events are made per batch and dropped, so
// the process holds only what the package keeps. Every record is synced to disk.
async function durable(total, {batch = 1000, gapEvery = 11, crashEvery = 0, bounds}) {
  const directory = mkdtempSync(join(tmpdir(), 'ofd-bench-'))
  const samples = []
  let [checks, unknown, largestSnapshot, largestDisk, restarts, seq, events] = [0, 0, 0, 0, 0, 0, 0]
  let files = createFileStore(directory)
  try {
    const started = process.hrtime.bigint()
    const open = () => openFlow({policy, store: files, checkpointEvery: 16, ...bounds})
    let flow = await open()
    for (let n = 1; events < total; n++) {
      const list = []
      const missing = []
      while (list.length < batch) {
        if (seq % gapEvery === gapEvery - 1) missing.push([seq, seq])
        else list.push({id: seq + 1, stream: 'bench', step: CYCLE[seq % 4], seq})
        seq++
      }
      const {report} = await flow.append(list, {missing})
      events += list.length
      checks += report.checks.length
      for (const check of report.checks) if (check.status === 'unknown') unknown++
      if (crashEvery && n % crashEvery === 0) { // drop everything in memory and recover from the files
        await files.close()
        files = createFileStore(directory)
        flow = await open()
        restarts++
      }
      if (n % Math.ceil(total / batch / 20) === 0) {
        globalThis.gc?.()
        largestSnapshot = Math.max(largestSnapshot, encodedLength(flow.snapshot))
        largestDisk = Math.max(largestDisk, readdirSync(directory).reduce((sum, name) => sum + statSync(join(directory, name)).size, 0))
        samples.push({rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed})
      }
    }
    const ms = Math.round(Number(process.hrtime.bigint() - started) / 1e6)
    const mib = bytes => Math.round(bytes / 1048576 * 10) / 10
    const second = samples.slice(samples.length / 2)
    return {events, batches: flow.batch, restarts, checks, unknown, ms, eventsPerSecond: Math.round(events / ms * 1000),
      lostSequences: flow.snapshot.coverage.missing.length + (flow.snapshot.coverage.compacted?.envelopes.reduce((sum, e) => sum + e.sequences, 0) ?? 0),
      largestSnapshotBytes: largestSnapshot, largestDiskBytes: largestDisk, finalState: sha256(JSON.stringify(flow.snapshot)).slice(0, 16),
      heapAfterGcMiB: samples.map(s => mib(s.heap)).filter((_, i) => i % 4 === 3), rssMiB: samples.map(s => Math.round(s.rss / 1048576)).filter((_, i) => i % 4 === 3),
      heapGrowthSecondHalfMiB: mib(second[second.length - 1].heap - second[0].heap)}
  } finally {
    await files.close()
    rmSync(directory, {recursive: true, force: true})
  }
}

// FL-09/FL-13: host that opens the flow per user action with small batches of 1 to 3 events.
async function openPerAction({eventsTotal = 20000, checkpointEvery = 1, maxIdentityEntries = 0, mode = 'sync', seed = 14001} = {}) {
  const rand = mulberry32(seed)
  const store = createMemoryStore()
  const syncRecords = new Map()
  const syncIndex = {
    get: (stream, id) => syncRecords.get(`${stream} ${typeof id} ${id}`),
    set: (stream, id, record) => { syncRecords.set(`${stream} ${typeof id} ${id}`, record) },
  }
  const asyncIndex = createMemoryAsyncIdentityIndex()
  const indexOpts = mode === 'async' ? {asyncIdentityIndex: asyncIndex} : mode === 'sync' ? {identityIndex: syncIndex} : {}
  const openMs = []
  const appendMs = []
  let seq = 0
  let actions = 0
  let maxSnapshotBytes = 0
  const started = process.hrtime.bigint()
  while (seq < eventsTotal) {
    const size = Math.min(eventsTotal - seq, 1 + Math.floor(rand() * 3))
    const list = []
    for (let i = 0; i < size; i++) {
      list.push({id: `e-${seq}`, stream: 'bench', step: CYCLE[seq % 4], seq})
      seq++
    }
    const t0 = process.hrtime.bigint()
    const flow = await openFlow({policy, store, checkpointEvery, maxIdentityEntries, ...indexOpts})
    const t1 = process.hrtime.bigint()
    await flow.append(list)
    const t2 = process.hrtime.bigint()
    openMs.push(Number(t1 - t0) / 1e6)
    appendMs.push(Number(t2 - t1) / 1e6)
    actions++
    if (actions % 100 === 0 || seq >= eventsTotal) maxSnapshotBytes = Math.max(maxSnapshotBytes, encodedLength(flow.snapshot))
  }
  const totalMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6)
  const round2 = n => Math.round(n * 100) / 100
  const sortedOpen = [...openMs].sort((a, b) => a - b)
  const sortedAppend = [...appendMs].sort((a, b) => a - b)
  const half = Math.floor(actions / 2)
  const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length
  return {
    events: eventsTotal,
    actions,
    mode,
    checkpointEvery,
    maxIdentityEntries,
    totalMs,
    openP50Ms: round2(percentile(sortedOpen, 0.5)),
    openP95Ms: round2(percentile(sortedOpen, 0.95)),
    appendP50Ms: round2(percentile(sortedAppend, 0.5)),
    appendP95Ms: round2(percentile(sortedAppend, 0.95)),
    firstHalfAvgActionMs: round2(avg(openMs.slice(0, half)) + avg(appendMs.slice(0, half))),
    secondHalfAvgActionMs: round2(avg(openMs.slice(half)) + avg(appendMs.slice(half))),
    maxSnapshotBytes,
  }
}

// Write a synthetic JSONL stream file into a reusable fixed Buffer so file generation keeps RSS flat.
function writeStreamFixture(filePath, {lines, flows, randomIds}) {
  const rand = randomIds ? mulberry32(40404) : null
  const fd = openSync(filePath, 'w')
  const steps = ['review', 'publish', 'edit']
  const buf = Buffer.allocUnsafe(262144)
  let pos = 0
  let bytes = 0
  try {
    for (let i = 0; i < lines; i++) {
      const flowIdx = flows === 1 ? 0 : i % flows
      const seq = flows === 1 ? i : Math.floor(i / flows)
      const streamName = flows === 1 ? 'bench' : `s${flowIdx}`
      const step = steps[seq % 3]
      const id = randomIds
        ? `"r-${Math.floor(rand() * 0xffffffff).toString(16)}-${seq}"`
        : String(seq + 1)
      const line = `{"id":${id},"stream":"${streamName}","step":"${step}","seq":${seq}}\n`
      if (pos + line.length > buf.length) {
        bytes += writeSync(fd, buf, 0, pos)
        pos = 0
      }
      pos += buf.write(line, pos, 'utf8')
    }
    if (pos > 0) bytes += writeSync(fd, buf, 0, pos)
  } finally {
    closeSync(fd)
  }
  return bytes
}

async function runStreamBench({lines, flows, randomIds, checkpointEveryLines}) {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-stream-bench-'))
  const input = join(dir, 'input.jsonl')
  const output = join(dir, 'output.jsonl')
  const checkpoint = join(dir, 'ckpt.jsonl')
  try {
    const inputBytes = writeStreamFixture(input, {lines, flows, randomIds})
    if (lines === 10000000) {
      // Isolate the real CLI from fixture generation. Read only the final summary line.
      const started = performance.now()
      const child = spawnSync(process.execPath, ['--input-type=module', '-e',
        "await import('./stream-cli.js'); console.log(process.resourceUsage().maxRSS)",
        'stream-cli.js', '--preset', 'release-review', '--complete', '--input', input,
        '--output', output, '--checkpoint', checkpoint, '--checkpoint-every', String(checkpointEveryLines),
        ...(flows === 1 ? ['--scope', 'bench'] : ['--max-streams', String(flows)])],
        {cwd: new URL('../', import.meta.url), encoding: 'utf8'})
      const ms = Math.round(performance.now() - started)
      if (child.status !== 1 || child.error) throw child.error ?? new Error(child.stderr || 'Expected pending review')
      const maxRssKiB = Number(child.stdout)
      const outputBytes = statSync(output).size
      const tail = Buffer.alloc(1024)
      const fd = openSync(output, 'r')
      try { readSync(fd, tail, 0, tail.length, outputBytes - tail.length) } finally { closeSync(fd) }
      const summary = JSON.parse(tail.toString().trimEnd().split('\n').at(-1))
      verifyStreamRun(summary, flows, maxRssKiB)
      return {lines, flows, inputBytes, outputBytes, checks: summary.checks, ms, maxRssKiB}
    }
    const streamPolicy = flows === 1
      ? {scope: 'bench', complete: true, rules: [presetRule('release-review')]}
      : {complete: true, rules: [presetRule('release-review')]}
    const started = process.hrtime.bigint()
    const {summary} = await streamInspect({
      input,
      output,
      checkpoint,
      checkpointEveryLines,
      policy: streamPolicy,
      maxStreams: Math.max(1, flows),
    })
    const ms = Math.round(Number(process.hrtime.bigint() - started) / 1e6)
    const outputBytes = statSync(output).size
    const checkpointBytes = existsSync(checkpoint) ? statSync(checkpoint).size : 0
    return {
      lines,
      flows,
      randomIds,
      inputBytes,
      outputBytes,
      checkpointBytes,
      checks: summary.checks,
      unverified: summary.unverified,
      ms,
      linesPerSecond: Math.round(lines / (ms / 1000)),
      maxRssKiB: process.resourceUsage().maxRSS,
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

function sha256File(filePath) {
  const fd = openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(262144)
  const hasher = createHash('sha256')
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      hasher.update(buf.subarray(0, n))
    }
  } finally {
    closeSync(fd)
  }
  return hasher.digest('hex')
}

async function runStreamSigkillBench({lines, checkpointEveryLines}) {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-sigkill-bench-'))
  const input = join(dir, 'input.jsonl')
  const baseOut = join(dir, 'baseline.jsonl')
  const crashOut = join(dir, 'crash.jsonl')
  const checkpoint = join(dir, 'crash.ckpt')
  const childHelper = fileURLToPath(new URL('../tests/support/stream-crash-child.mjs', import.meta.url))
  try {
    const inputBytes = writeStreamFixture(input, {lines, flows: 1, randomIds: false})
    const streamPolicy = {scope: 'bench', complete: true, rules: [presetRule('release-review')]}
    const t0 = process.hrtime.bigint()
    await streamInspect({input, output: baseOut, policy: streamPolicy})
    const baselineMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e6)

    const killed = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [childHelper, input, crashOut, checkpoint, 'bench', String(checkpointEveryLines)], {
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      let didKill = false
      const timer = setInterval(() => {
        if (!didKill && existsSync(checkpoint) && statSync(checkpoint).size > 0) {
          didKill = true
          clearInterval(timer)
          child.kill('SIGKILL')
        }
      }, 10)
      child.on('error', err => { clearInterval(timer); reject(err) })
      child.on('exit', (code, signal) => { clearInterval(timer); resolve({code, signal, didKill}) })
    })
    const t1 = process.hrtime.bigint()
    const resumed = await streamInspect({input, output: crashOut, checkpoint, checkpointEveryLines, policy: streamPolicy})
    const resumeMs = Math.round(Number(process.hrtime.bigint() - t1) / 1e6)
    const byteIdentical = statSync(baseOut).size === statSync(crashOut).size &&
      sha256File(baseOut) === sha256File(crashOut)
    return {
      lines,
      inputBytes,
      baselineMs,
      resumeMs,
      resumedFromLine: resumed.resumedFromLine,
      killedSignal: killed.signal,
      byteIdentical,
      checks: resumed.summary.checks,
      maxRssKiB: process.resourceUsage().maxRSS,
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

const scenarios = {
  async 'stream-10m-single'() {
    return runStreamBench({lines: 10000000, flows: 1, randomIds: false, checkpointEveryLines: 1000000})
  },
  async 'stream-10m-10k-streams'() {
    return runStreamBench({lines: 10000000, flows: 10000, randomIds: false, checkpointEveryLines: 1000000})
  },
  async 'stream-1m-random-ids'() {
    return runStreamBench({lines: 1000000, flows: 1, randomIds: true, checkpointEveryLines: 1000000})
  },
  async 'stream-sigkill-resume'() {
    return runStreamSigkillBench({lines: 1000000, checkpointEveryLines: 250000})
  },
  'open-per-action-20k-tuned-sync'() {
    return openPerAction({eventsTotal: 20000, checkpointEvery: 1, maxIdentityEntries: 0, mode: 'sync'})
  },
  'open-per-action-20k-tuned-async'() {
    return openPerAction({eventsTotal: 20000, checkpointEvery: 1, maxIdentityEntries: 0, mode: 'async'})
  },
  'open-per-action-600-defaults-sync'() {
    return openPerAction({eventsTotal: 600, checkpointEvery: 64, maxIdentityEntries: 1024, mode: 'sync'})
  },
  'async-identity-index-remote'() {
    return asyncIndexRemote({simulateDelay: true})
  },
  'async-identity-index-local'() {
    return asyncIndexRemote({simulateDelay: false})
  },
  'durable-1m-events'() {
    return durable(1000000, {bounds: {maxRanges: 256}})
  },
  'durable-1m-events-restart-every-7-batches'() {
    return durable(1000000, {bounds: {maxRanges: 256}, crashEvery: 7})
  },
  'compare-policies-100k-events'() {
    const {events, missing} = stream(100000, 17)
    const after = {...policy, version: 2, rules: [{...policy.rules[0], require: ['test']}]}
    const {value, ms} = time(() => comparePolicies(events, policy, after, {missing}))
    return {events: events.length, changed: value.checks.changed.length, unchanged: value.checks.unchanged, ms}
  },
  'inspect-100k-events'() {
    const {events} = stream(100000)
    const {value, ms} = time(() => inspect(events, policy))
    return {events: events.length, checks: value.checks.length, ms}
  },
  'window-100k-events-6k-ranges'() {
    const {events, missing} = stream(100000, 17)
    const {value, ms} = time(() => inspectWindow(events, policy, {missing}))
    return {events: events.length, ranges: missing.length, checks: value.checks.length,
      unknown: value.checks.filter(c => c.status === 'unknown').length, ms}
  },
  'resume-100k-events-in-100-chunks'() {
    const {events, missing} = stream(100000, 17)
    const {value, ms} = time(() => {
      let snapshot = createSnapshot(policy)
      let checks = 0
      let bytes = 0
      for (let i = 0; i < events.length; i += 1000) {
        const chunk = events.slice(i, i + 1000)
        const last = chunk[chunk.length - 1].seq
        const ranges = missing.filter(([s]) => s <= last + 1 && s > (snapshot.lastSeq ?? -1))
        const step = resumeInspect(snapshot, chunk, policy, {missing: ranges})
        checks += step.report.checks.length
        const text = JSON.stringify(step.snapshot)
        bytes = text.length
        snapshot = JSON.parse(text)
      }
      return {checks, bytes}
    })
    return {events: events.length, calls: 100, checks: value.checks, finalSnapshotBytes: value.bytes, ms}
  },
  'encode-25k-checks'() {
    const {events} = stream(100000)
    const report = inspect(events, policy)
    const measured = time(() => encodedLength(report, {space: 2}))
    const native = time(() => JSON.stringify(report, null, 2).length)
    const bounded = time(() => encodeReport(report, {space: 2, maxOutputBytes: 268435456}).length)
    return {checks: report.checks.length, bytes: measured.value, measureMs: measured.ms,
      stringifyMs: native.ms, encodeReportMs: bounded.ms}
  },
  'cli-1mib-long-identifier'() {
    const long = 'id-' + 'x'.repeat(16000)
    const events = Array.from({length: 28}, () => ({id: long, stream: 's', step: long, seq: 0}))
    const text = fill(events, {scope: 's', complete: true, rules: [{id: 'release', before: 'deploy', require: [long]}]},
      seq => ({id: seq, stream: 's', step: 'deploy', seq}), 1)
    const {value, ms} = time(() => runCli([], text))
    return {inputBytes: Buffer.byteLength(text), exitCode: value.exitCode, stdoutBytes: value.stdout.length, ms}
  },
  'cli-1mib-normal'() {
    const text = fill([], policy, seq => ({id: seq + 1, stream: 'bench', step: CYCLE[seq % 4], seq}), 0)
    const {value, ms} = time(() => runCli([], text))
    return {inputBytes: Buffer.byteLength(text), exitCode: value.exitCode, stdoutBytes: Buffer.byteLength(value.stdout), ms}
  },
  'node-baseline'() {
    return {}
  },
}

const name = process.argv[2]
if (name) {
  const result = await scenarios[name]()
  console.log(JSON.stringify({scenario: name, ...result, maxRssMiB: Math.round((result.maxRssKiB ?? process.resourceUsage().maxRSS) / 1024)}))
} else {
  console.log(JSON.stringify({node: process.version, platform: process.platform, arch: process.arch}))
  for (const scenario of Object.keys(scenarios)) {
    const child = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), scenario], {encoding: 'utf8'})
    process.stdout.write(child.stdout || child.stderr)
    if (child.status !== 0) process.exitCode = 1
  }
}
