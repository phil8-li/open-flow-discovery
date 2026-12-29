// FL-06 bounded output: encodedLength, encodeReport and the CLI limits.
import test from 'node:test'
import {expectedHistory} from './support/history.js'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {encodeReport, encodedLength, inspect, inspectWindow, LIMITS} from '../index.js'
import {runCli, parseFlags, MESSAGES} from '../src/cli-core.js'
import {utf8Length} from '../src/encode.js'
import {positive, negative} from './support/fixtures.js'
import {spawnCli, longIdentifierInput} from './support/cli.js'
import {rng, pick} from './support/random.js'

const example = readFileSync(new URL('../example.json', import.meta.url))
const {events, policy} = JSON.parse(example)
const pretty = report => JSON.stringify(report, null, 2) + '\n'

function outcome(run) {
  try {
    return {value: run()}
  } catch (error) {
    return {error}
  }
}

function randomString(random) {
  const pool = ['a', 'Z', ' ', '"', '\\', '\n', '\t', '\u0000', '\u001f', '\u007f', 'é', '中', '\u2028',
    '😀', '\ud800', '\udc00', '\ufeff', '/', '<', '\b', '\f', '\r']
  return Array.from({length: Math.floor(random() * 12)}, () => pick(random, pool)).join('')
}
function randomJson(random, depth = 0) {
  const roll = random()
  if (depth > 3 || roll < 0.35) {
    return pick(random, [null, true, false, 0, -0, 1, -17, 3.25, 1e21, 2 ** 53 - 1, -1e-7, NaN, Infinity,
      randomString(random), randomString(random), undefined])
  }
  if (roll < 0.65) return Array.from({length: Math.floor(random() * 4)}, () => randomJson(random, depth + 1))
  const object = {}
  for (let i = Math.floor(random() * 4); i > 0; i--) object[randomString(random)] = randomJson(random, depth + 1)
  return object
}

test('oracle: utf8Length equals Buffer.byteLength on random strings with surrogates', () => {
  const random = rng(3)
  for (let i = 0; i < 5000; i++) {
    const text = randomString(random)
    assert.equal(utf8Length(text), Buffer.byteLength(text))
  }
})

test('oracle: encodedLength equals the UTF-8 size of JSON.stringify for random JSON values', () => {
  const random = rng(17)
  let checked = 0
  for (let i = 0; i < 6000; i++) {
    const value = randomJson(random)
    if (value === undefined) continue
    for (const space of [0, 1, 2, 4, 10]) {
      const text = JSON.stringify(value, null, space)
      assert.equal(encodedLength(value, {space}), Buffer.byteLength(text))
      assert.equal(encodeReport(value, {space, maxOutputBytes: LIMITS.maxOutputBytesCeiling}), text)
      checked++
    }
  }
  assert(checked > 25000)
  for (const fixture of positive) {
    const report = inspectWindow(fixture.input.events, fixture.input.policy)
    assert.equal(encodedLength(report, {space: 2}), Buffer.byteLength(JSON.stringify(report, null, 2)))
  }
})

test('encodeReport returns JSON.stringify exactly within budget and fails one byte below', () => {
  const report = inspect(events, policy)
  for (const space of [0, 2]) {
    const text = JSON.stringify(report, null, space)
    const size = Buffer.byteLength(text)
    assert.equal(encodeReport(report, {maxOutputBytes: size, space}), text)
    assert.throws(() => encodeReport(report, {maxOutputBytes: size - 1, space}),
      {name: 'FlowError', message: 'output limit', code: 'ERR_OUTPUT_LIMIT'})
  }
  assert.equal(encodeReport(report), JSON.stringify(report), 'default: compact, 16 MiB budget')
  assert.throws(() => encodeReport('x', {maxOutputBytes: 0}), {message: 'output limit'})
})

test('encodeReport stops measuring early: a huge report is never serialized', () => {
  const long = 'x'.repeat(1 << 20)
  const huge = {checks: Array.from({length: 100000}, () => ({rule: long}))} // ~100 GiB as JSON
  const started = process.hrtime.bigint()
  assert.throws(() => encodeReport(huge, {maxOutputBytes: 1 << 20}), {message: 'output limit'})
  assert(Number(process.hrtime.bigint() - started) / 1e6 < 2000, 'stops at the first item over budget')
})

test('encodeReport and encodedLength reject values JSON cannot represent exactly', () => {
  const cycle = {}
  cycle.self = cycle
  class Box { constructor() { this.a = 1 } }
  const bad = [cycle, [cycle], 10n, {n: 10n}, new Date(0), {toJSON: () => 1}, new Box(), new Map(), undefined,
    () => 1, Symbol('s'), Object.assign(Object.create({inherited: 1}), {own: 1})]
  for (const value of bad) {
    assert.throws(() => encodeReport(value), {message: 'invalid report'})
    assert.throws(() => encodedLength(value), {message: 'invalid report'})
  }
  let deep = []
  for (let i = 0; i < 100000; i++) deep = [deep]
  assert.throws(() => encodeReport(deep), {message: 'invalid report'}, 'stack overflow becomes a fixed error')
  assert.equal(encodeReport({a: undefined, b: () => 1, c: [undefined]}), '{"c":[null]}')
  assert.equal(encodeReport(Object.assign(Object.create(null), {a: 1})), '{"a":1}')
})

test('encode options are validated', () => {
  for (const options of [null, [], {space: -1}, {space: 11}, {space: 1.5}, {space: '2'}, {maxOutputBytes: -1},
    {maxOutputBytes: 1.5}, {maxOutputBytes: LIMITS.maxOutputBytesCeiling + 1}, {budget: 1}, {maxOutputBytes: null},
    {space: null}])
    assert.throws(() => encodeReport({}, options), {message: 'invalid options'})
  for (const options of [null, {space: 11}, {space: null}, {maxOutputBytes: 1}])
    assert.throws(() => encodedLength({}, options), {message: 'invalid options'})
})

test('FL-06 acceptance: a 1 MiB input repeating a long identifier fails with exit 2 and no stdout', () => {
  const input = longIdentifierInput()
  assert(input.length > 1040000 && input.length <= LIMITS.maxInputBytes, `input is ${input.length} bytes`)
  const first = spawnCli([], input)
  const second = spawnCli([], input)
  for (const run of [first, second]) {
    assert.equal(run.status, 2)
    assert.equal(run.stdout, '', 'zero bytes of partial JSON')
    assert.equal(run.stderr, MESSAGES.output + '\n')
    assert(!run.stderr.includes('xxxx'), 'the identifier never reaches stderr')
  }
  assert.deepEqual([first.status, first.stdout, first.stderr], [second.status, second.stdout, second.stderr])
  // The same run in process: same result, and the budget really was the cause.
  assert.deepEqual(runCli([], input), {exitCode: 2, stdout: '', stderr: MESSAGES.output + '\n'})
  const unbounded = runCli(['--max-output-bytes', String(LIMITS.maxOutputBytesCeiling)], input)
  assert.equal(unbounded.exitCode, 0, 'a budget large enough lets the same report through')
  assert(Buffer.byteLength(unbounded.stdout) > LIMITS.maxOutputBytes)
})

test('CLI: --max-checks fails before any report is built', () => {
  const input = longIdentifierInput()
  const run = spawnCli(['--max-checks', '10'], input)
  assert.deepEqual([run.status, run.stdout, run.stderr], [2, '', MESSAGES.checks + '\n'])
  const small = JSON.stringify({events, policy})
  assert.equal(runCli(['--max-checks=2'], small).exitCode, 1)
  assert.deepEqual(runCli(['--max-checks=1'], small), {exitCode: 2, stdout: '', stderr: MESSAGES.checks + '\n'})
})

test('CLI: the output budget is exact and counts the final newline', () => {
  const expected = pretty(inspect(events, policy))
  const size = Buffer.byteLength(expected)
  const fits = spawnCli([`--max-output-bytes=${size}`], example)
  assert.equal(MESSAGES.review, 'Review needed (exit code 1). The report is on stdout: look at checks, untriggered, undetermined and coverage.')
  assert.deepEqual([fits.status, fits.stdout, fits.stderr], [1, expected, MESSAGES.review + '\n'])
  const over = spawnCli([`--max-output-bytes=${size - 1}`], example)
  assert.deepEqual([over.status, over.stdout, over.stderr], [2, '', MESSAGES.output + '\n'])
  assert.equal(runCli(['--max-output-bytes=1'], example).exitCode, 2)
})

test('CLI: flags are validated and never echoed', () => {
  const bad = [['--max-output-bytes=0'], ['--max-output-bytes=SECRET'], ['--max-output-bytes=1e3'],
    ['--max-output-bytes=-5'], ['--max-output-bytes'], [`--max-output-bytes=${LIMITS.maxOutputBytesCeiling + 1}`],
    ['--max-checks=0'], [`--max-checks=${LIMITS.maxChecks + 1}`], ['--max-checks=07'], ['--SECRET'],
    ['SECRET'], ['--max-checks=10', 'SECRET'], ['--max-output-bytes= 10']]
  for (const argv of bad) {
    assert.equal(parseFlags(argv), null, argv.join(' '))
    const result = runCli(argv, example)
    assert.deepEqual(result, {exitCode: 2, stdout: '', stderr: MESSAGES.arguments + '\n'})
    assert(!result.stderr.includes('SECRET'))
  }
  assert.deepEqual(parseFlags([]), {help: false, maxOutputBytes: LIMITS.maxOutputBytes, maxChecks: LIMITS.maxChecks})
  assert.deepEqual(parseFlags(['--max-output-bytes', '64', '--max-checks=5']), {help: false, maxOutputBytes: 64, maxChecks: 5})
  const spawned = spawnCli(['--SECRET'], example)
  assert.deepEqual([spawned.status, spawned.stdout, spawned.stderr], [2, '', MESSAGES.arguments + '\n'])
  const help = spawnCli(['--help'], Buffer.alloc(0))
  assert.deepEqual([help.status, help.stdout, help.stderr], [0, MESSAGES.usage + '\n', ''])
})

test('CLI: the input ceiling stays 1 MiB', () => {
  const base = JSON.stringify({events: events.slice(0, 3), policy})
  const atCeiling = Buffer.from(base + ' '.repeat(LIMITS.maxInputBytes - Buffer.byteLength(base)))
  assert.equal(atCeiling.length, LIMITS.maxInputBytes)
  assert.equal(spawnCli([], atCeiling).status, 0)
  const over = spawnCli([], Buffer.concat([atCeiling, Buffer.from(' ')]))
  assert.deepEqual([over.status, over.stdout, over.stderr], [2, '', MESSAGES.invalid + '\n'])
  assert.equal(runCli([], null).exitCode, 2)
})

test('CLI: fixtures give their documented exit codes and reports; unknown input keys fail', () => {
  for (const fixture of positive) {
    const result = runCli([], JSON.stringify(fixture.input))
    assert.equal(result.exitCode, fixture.exit, fixture.name)
    assert.equal(result.stderr, fixture.exit === 1 ? MESSAGES.review + '\n' : '')
    const expected = Object.hasOwn(fixture.input, 'missing') ? {...fixture.window, historyFingerprint: expectedHistory(fixture.input.events)}
      : inspect(fixture.input.events, fixture.input.policy)
    assert.equal(result.stdout, pretty(expected), fixture.name)
  }
  for (const fixture of negative)
    assert.deepEqual(runCli([], JSON.stringify(fixture.input)), {exitCode: 2, stdout: '', stderr: MESSAGES.invalid + '\n'})
  for (const input of [{events, policy, mising: []}, {events, policy, extra: 1}, [], 'null', '{"events":', ''])
    assert.equal(runCli([], typeof input === 'string' ? input : JSON.stringify(input)).exitCode, 2)
})

test('CLI: without missing ranges only the fingerprint extends the 0.3 CLI output', async () => {
  const {inspect: baseline} = await import('./support/baseline-0.3.0.js')
  for (const fixture of positive.filter(f => !Object.hasOwn(f.input, 'missing'))) {
    const result = spawnCli([], Buffer.from(JSON.stringify(fixture.input)))
    const {events, policy} = fixture.input
    const legacy = baseline(events, policy)
    assert.equal(result.stdout, pretty({...legacy, historyFingerprint: expectedHistory(events)}))
    const {historyFingerprint, ...original} = JSON.parse(result.stdout)
    assert.equal(pretty(original), pretty(legacy))
  }
})

test('encodeReport rejects a string that cannot fit without scanning it', () => {
  // Every UTF-16 code unit encodes to at least one byte, so length + 2 quotes is a lower bound.
  const long = 'a'.repeat(1 << 20)
  const original = String.prototype.charCodeAt
  let reads = 0
  const counted = function (index) {
    reads++
    return original.call(this, index)
  }
  const results = []
  String.prototype.charCodeAt = counted // eslint-disable-line no-extend-native
  try {
    for (const value of [long, {a: long}, {[long]: 1}, [1, long], {checks: [{rule: 'r', trigger: long}]}])
      results.push(outcome(() => encodeReport(value, {maxOutputBytes: 100})))
  } finally {
    String.prototype.charCodeAt = original // eslint-disable-line no-extend-native
  }
  assert(reads < 100, `scanned ${reads} code units`)
  for (const {error} of results) assert.equal(error?.message, 'output limit')
  // The bound is exact at the edge: a string of the budget minus its quotes still fits.
  const edge = 'a'.repeat(98)
  assert.equal(encodeReport(edge, {maxOutputBytes: 100}), JSON.stringify(edge))
  assert.throws(() => encodeReport(edge + 'a', {maxOutputBytes: 100}), {message: 'output limit'})
})

test('property: encodeReport fits at exactly its encoded size and fails one byte below', () => {
  const random = rng(29)
  let checked = 0
  for (let i = 0; i < 4000; i++) {
    const value = randomJson(random)
    if (value === undefined) continue
    for (const space of [0, 2]) {
      const text = JSON.stringify(value, null, space)
      const size = Buffer.byteLength(text)
      assert.equal(encodeReport(value, {maxOutputBytes: size, space}), text)
      if (size > 0) assert.throws(() => encodeReport(value, {maxOutputBytes: size - 1, space}), {message: 'output limit'})
      checked++
    }
  }
  assert(checked > 6000)
})
