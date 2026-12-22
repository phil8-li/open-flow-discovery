#!/usr/bin/env node
// Benchmarks with synthetic input. Each scenario runs in a fresh child process so that peak RSS
// (process.resourceUsage().maxRSS) belongs to that scenario alone. Prints one JSON line per scenario.
//   node scripts/bench.mjs            run all scenarios
//   node scripts/bench.mjs <name>     run one scenario in this process
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {
  inspect, inspectWindow, createSnapshot, resumeInspect, encodeReport, encodedLength,
} from '../index.js'
import {runCli} from '../src/cli-core.js'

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

const scenarios = {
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
  const result = scenarios[name]()
  console.log(JSON.stringify({scenario: name, ...result, maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024)}))
} else {
  console.log(JSON.stringify({node: process.version, platform: process.platform, arch: process.arch}))
  for (const scenario of Object.keys(scenarios)) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), scenario], {encoding: 'utf8'})
    process.stdout.write(child.stdout || child.stderr)
  }
}
