// Independent failing oracle tests for Goal 4: streamInspect (open-flow-discovery/stream)
// and flow-check-stream CLI. Never imported from index.js or browser.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import files from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {
  existsSync,
  createReadStream,
  openSync, closeSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {FlowError, LIMITS, inspectWindow, presetRule} from '../index.js'
import {streamInspect} from '../stream.js'
import {pick, rng} from './support/random.js'

const streamCliPath = fileURLToPath(new URL('../stream-cli.js', import.meta.url))
const crashChildPath = fileURLToPath(new URL('./support/stream-crash-child.mjs', import.meta.url))
const plain = value => JSON.parse(JSON.stringify(value))
const keyOf = check => `${check.rule}\u0000${typeof check.trigger}\u0000${check.trigger}`

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-stream-test-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

async function withTmpAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-stream-test-'))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

async function collectStream(options) {
  const lines = []
  const result = await streamInspect({
    ...options,
    output: {
      write(text) {
        lines.push(text)
      },
    },
  })
  const raw = lines.join('')
  const records = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  return {raw, records, result}
}

async function* chunksOf(text, size = 13) {
  const buf = Buffer.from(text, 'utf8')
  for (let i = 0; i < buf.length; i += size) {
    yield buf.subarray(i, i + size)
  }
}

async function assertRejectsFlow(promise, expectedMessage, expectedCode, expectedLine) {
  let caught = null
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert(caught instanceof FlowError, `expected FlowError(${expectedMessage}), got ${caught}`)
  assert.equal(caught.message, expectedMessage)
  assert.equal(caught.code, expectedCode)
  if (expectedLine === undefined) assert.equal(Object.hasOwn(caught, 'line'), false, 'unexpected line property')
  else assert.equal(caught.line, expectedLine)
  return caught
}

// ---------------------------------------------------------------------------
// Module isolation: stream is not reachable from index.js or browser.js
// ---------------------------------------------------------------------------
test('stream isolation: index.js and browser.js do not expose streamInspect', async () => {
  const core = await import('../index.js')
  const browser = await import('../browser.js')
  assert.equal('streamInspect' in core, false)
  assert.equal('streamInspect' in browser, false)
  assert.equal(typeof streamInspect, 'function')
})

// ---------------------------------------------------------------------------
// Single-stream & multi-stream oracle vs inspectWindow
// ---------------------------------------------------------------------------
test('stream oracle: single-stream increasing IDs match inspectWindow exactly, including gaps and CRLF/EOF', async () => {
  const random = rng(101)
  const policy = {
    scope: 's1',
    complete: true,
    rules: [
      {id: 'release', before: 'publish', require: ['review'], reset: ['edit', 'amend']},
      {id: 'sec', before: 'publish', require: ['scan']},
    ],
  }
  const steps = ['review', 'scan', 'edit', 'amend', 'publish']
  const events = []
  const missing = []
  const jsonLines = []
  let seq = 0

  for (let i = 0; i < 120; i++) {
    if (random() < 0.12) {
      const start = seq
      const end = seq + (random() < 0.5 ? 0 : 1)
      missing.push([start, end])
      jsonLines.push(JSON.stringify({missing: [[start, end]]}))
      seq = end + 1
      continue
    }
    const ev = {id: i + 1, stream: 's1', step: pick(random, steps), seq}
    events.push(ev)
    jsonLines.push(JSON.stringify(ev))
    if (random() < 0.15) jsonLines.push('') // blank line counted
    if (random() < 0.2) jsonLines.push(JSON.stringify({...ev, extra: 'ignored'})) // exact replay
    seq++
  }

  // Mix CRLF and omit final newline on purpose.
  const inputText = jsonLines.join('\r\n')
  const {records, result} = await collectStream({input: chunksOf(inputText, 17), policy})
  const expected = inspectWindow(events, policy, {missing})

  const checkLines = records.filter(r => r.type === 'check')
  const streamLines = records.filter(r => r.type === 'stream')
  const summaries = records.filter(r => r.type === 'summary')

  assert.equal(streamLines.length, 1)
  assert.equal(summaries.length, 1)
  assert.equal(result.resumedFromLine, 0)
  assert.deepEqual(plain(summaries[0]), plain(result.summary))
  assert.equal(summaries[0].streams, 1)
  assert.equal(summaries[0].lines, jsonLines.length)
  assert.equal(summaries[0].events, events.length)
  assert.deepEqual(checkLines.map(r => r.check), plain(expected.checks))
  assert.deepEqual(streamLines[0], {
    type: 'stream',
    stream: 's1',
    untriggered: plain(expected.untriggered),
    undetermined: plain(expected.undetermined),
    coverage: plain(expected.coverage),
  })
  assert.deepEqual(records.at(-1), summaries[0])
})

test('stream oracle: multi-stream interleaved events match inspectWindow per stream and sort by trigger line', async () => {
  const random = rng(202)
  const policy = {
    // scope omitted -> multi-stream mode, complete defaults to false
    rules: [presetRule('release-review')],
  }
  const streams = ['alpha', 'beta', 'gamma', 'delta']
  const steps = ['review', 'edit', 'publish']
  const perStream = new Map(streams.map(s => [s, {seq: 0, events: [], missing: []}]))
  const jsonLines = []
  let nextId = 1

  for (let i = 0; i < 200; i++) {
    const s = pick(random, streams)
    const st = perStream.get(s)
    if (random() < 0.1) {
      const range = [st.seq, st.seq]
      st.missing.push(range)
      jsonLines.push(JSON.stringify({stream: s, missing: [range]}))
      st.seq++
      continue
    }
    const ev = {id: nextId++, stream: s, step: pick(random, steps), seq: st.seq++}
    st.events.push(ev)
    jsonLines.push(JSON.stringify(ev))
  }

  // Run with default complete: false and also with complete: true.
  for (const complete of [false, true]) {
    const {records} = await collectStream({
      input: chunksOf(jsonLines.join('\n') + '\n', 29),
      policy: {...policy, complete},
    })
    const checkLines = records.filter(r => r.type === 'check')
    const streamLines = records.filter(r => r.type === 'stream')
    const summary = records.at(-1)

    assert.equal(summary.type, 'summary')
    assert.equal(summary.complete, complete)
    assert.equal(summary.streams, streamLines.length)

    // Check lines sorted by trigger input line (ascending), then rule order.
    for (let i = 1; i < checkLines.length; i++) {
      assert(checkLines[i].line >= checkLines[i - 1].line, 'check lines must be sorted by trigger input line')
    }

    // Compare each stream's checks against inspectWindow.
    for (const s of streamLines.map(sl => sl.stream)) {
      const st = perStream.get(s)
      const expected = inspectWindow(st.events, {...policy, scope: s, complete}, {missing: st.missing})
      const actualChecks = checkLines.filter(c => c.stream === s).map(c => c.check)
      assert.deepEqual(actualChecks, plain(expected.checks), `stream ${s} complete=${complete}`)
      const sl = streamLines.find(x => x.stream === s)
      assert.deepEqual(sl.untriggered, plain(expected.untriggered))
      assert.deepEqual(sl.undetermined, plain(expected.undetermined))
      assert.deepEqual(sl.coverage, plain(expected.coverage))
    }
  }
})

test('stream oracle: random IDs beyond small identity window only differ as unknown with identity field', async () => {
  const random = rng(303)
  const policy = {scope: 'rand', complete: true, rules: [presetRule('release-review')]}
  const steps = ['review', 'edit', 'publish']
  const events = []
  const lines = []
  for (let seq = 0; seq < 80; seq++) {
    const id = `r-${Math.floor(random() * 1e9)}-${seq}`
    const ev = {id, stream: 'rand', step: pick(random, steps), seq}
    events.push(ev)
    lines.push(JSON.stringify(ev))
  }
  const expected = inspectWindow(events, policy)
  const expMap = new Map(expected.checks.map(c => [keyOf(c), c]))

  const {records} = await collectStream({
    input: chunksOf(lines.join('\n') + '\n', 64),
    policy,
    maxIdentityEntries: 4,
  })
  const checkLines = records.filter(r => r.type === 'check')
  assert.equal(checkLines.length, expected.checks.length)
  for (const {check} of checkLines) {
    const exp = expMap.get(keyOf(check))
    assert(exp)
    if (JSON.stringify(check) !== JSON.stringify(plain(exp))) {
      assert.equal(check.status, 'unknown', 'random-id divergence must only become unknown')
      assert(check.identity !== undefined, 'unknown divergence must include identity field')
    }
  }
})

test('stream: onlyReview drops observed check lines while keeping full summary counts', async () => {
  const policy = {scope: 's', complete: true, rules: [presetRule('release-review')]}
  const input = [
    JSON.stringify({id: 1, stream: 's', step: 'review', seq: 0}),
    JSON.stringify({id: 2, stream: 's', step: 'publish', seq: 1}), // observed
    JSON.stringify({id: 3, stream: 's', step: 'edit', seq: 2}),
    JSON.stringify({id: 4, stream: 's', step: 'publish', seq: 3}), // gap
  ].join('\n') + '\n'
  const {records} = await collectStream({input: chunksOf(input, 32), policy, onlyReview: true})
  const checks = records.filter(r => r.type === 'check')
  assert.equal(checks.length, 1)
  assert.equal(checks[0].check.status, 'gap')
  const summary = records.at(-1)
  assert.deepEqual(summary.checks, {observed: 1, gap: 1, unknown: 0})
})

test('stream: empty input with policy.scope still emits exactly one stream line and summary', async () => {
  const policy = {scope: 'empty', complete: true, rules: [presetRule('release-review')]}
  const {records} = await collectStream({input: chunksOf('', 8), policy})
  assert.deepEqual(records, [
    {type: 'stream', stream: 'empty', untriggered: ['release-review'], undetermined: [], coverage: {missing: []}},
    {
      type: 'summary', complete: true, streams: 1, lines: 0, events: 0, replayed: 0,
      checks: {observed: 0, gap: 0, unknown: 0}, untriggered: 1, undetermined: 0, incomplete: 0, unverified: 0,
    },
  ])
})

// ---------------------------------------------------------------------------
// Multi-stream bounds & options
// ---------------------------------------------------------------------------
test('stream: multi-stream maxStreams cap and budget validation', async () => {
  const policy = {rules: [presetRule('release-review')], complete: true}
  const input = [
    JSON.stringify({id: 1, stream: 'a', step: 'review', seq: 0}),
    JSON.stringify({id: 2, stream: 'b', step: 'review', seq: 0}),
    JSON.stringify({id: 3, stream: 'c', step: 'review', seq: 0}),
  ].join('\n') + '\n'

  await assertRejectsFlow(
    collectStream({input: chunksOf(input, 16), policy, maxStreams: 2}),
    'log limit', 'ERR_LOG_LIMIT', 3,
  )

  // maxIdentityEntries * maxStreams > 320,000 -> invalid options
  await assertRejectsFlow(
    collectStream({input: chunksOf(input, 16), policy, maxStreams: 10000, maxIdentityEntries: 33}),
    'invalid options', 'ERR_INVALID_OPTIONS',
  )

  // checkpoint requires file paths for both input and output
  await assertRejectsFlow(
    collectStream({input: chunksOf(input, 16), policy, checkpoint: '/tmp/unused-ckpt'}),
    'invalid options', 'ERR_INVALID_OPTIONS',
  )
})

// ---------------------------------------------------------------------------
// Line-numbered error handling
// ---------------------------------------------------------------------------
test('stream: exact 1-based line numbers for malformed, record, limit and engine errors', async () => {
  const policy = {scope: 's', complete: true, rules: [presetRule('release-review')]}

  // Malformed JSON at line 2
  await assertRejectsFlow(
    collectStream({input: chunksOf('{"id":1,"stream":"s","step":"review","seq":0}\n{bad json\n', 16), policy}),
    'malformed log', 'ERR_MALFORMED_LOG', 2,
  )

  // Invalid UTF-8 at line 2
  async function* badUtf8() {
    yield Buffer.from('{"id":1,"stream":"s","step":"review","seq":0}\n', 'utf8')
    yield Buffer.from([0xff, 0xfe, 0x0a])
  }
  await assertRejectsFlow(collectStream({input: badUtf8(), policy}), 'malformed log', 'ERR_MALFORMED_LOG', 2)

  // Extra key on range line -> invalid record with line
  await assertRejectsFlow(
    collectStream({input: chunksOf('{"missing":[[0,0]],"extra":true}\n', 16), policy}),
    'invalid record', 'ERR_INVALID_RECORD', 1,
  )

  // Missing stream in multi-stream range line -> invalid record with line
  await assertRejectsFlow(
    collectStream({input: chunksOf('{"missing":[[0,0]]}\n', 16), policy: {rules: [presetRule('release-review')]}}),
    'invalid record', 'ERR_INVALID_RECORD', 1,
  )

  // Valid JSON that is not an event -> invalid record with line
  await assertRejectsFlow(
    collectStream({input: chunksOf('\n"hello"\n', 16), policy}),
    'invalid record', 'ERR_INVALID_RECORD', 2,
  )

  // Line over maxLineBytes -> line limit with line
  const longLine = JSON.stringify({id: 1, stream: 's', step: 'review', seq: 0, pad: 'x'.repeat(LIMITS.maxLineBytes + 10)}) + '\n'
  await assertRejectsFlow(
    collectStream({input: chunksOf(longLine, 4096), policy}),
    'line limit', 'ERR_LINE_LIMIT', 1,
  )

  // Invalid range [[5,4]] -> invalid range with line
  await assertRejectsFlow(
    collectStream({input: chunksOf('{"missing":[[5,4]]}\n', 16), policy}),
    'invalid range', 'ERR_INVALID_RANGE', 1,
  )

  // Wrong stream with policy.scope -> invalid stream with line
  await assertRejectsFlow(
    collectStream({input: chunksOf('{"id":1,"stream":"other","step":"review","seq":0}\n', 16), policy}),
    'invalid stream', 'ERR_INVALID_STREAM', 1,
  )

  // Stale event -> stale event with line
  await assertRejectsFlow(
    collectStream({
      input: chunksOf(
        '{"id":1,"stream":"s","step":"review","seq":2}\n' +
        '{"id":2,"stream":"s","step":"publish","seq":1}\n', 16),
      policy,
    }),
    'stale event', 'ERR_STALE_EVENT', 2,
  )

  // Stale range -> stale range with line
  await assertRejectsFlow(
    collectStream({
      input: chunksOf(
        '{"id":1,"stream":"s","step":"review","seq":2}\n' +
        '{"missing":[[0,1]]}\n', 16),
      policy,
    }),
    'stale range', 'ERR_STALE_RANGE', 2,
  )

  // Conflicting replay -> conflicting replay with line
  await assertRejectsFlow(
    collectStream({
      input: chunksOf(
        '{"id":1,"stream":"s","step":"review","seq":0}\n' +
        '{"id":1,"stream":"s","step":"publish","seq":0}\n', 16),
      policy,
    }),
    'conflicting replay', 'ERR_CONFLICTING_REPLAY', 2,
  )

  // Ambiguous sequence -> ambiguous sequence with line
  await assertRejectsFlow(
    collectStream({
      input: chunksOf(
        '{"id":1,"stream":"s","step":"review","seq":0}\n' +
        '{"id":2,"stream":"s","step":"publish","seq":0}\n', 16),
      policy,
    }),
    'ambiguous sequence', 'ERR_AMBIGUOUS_SEQUENCE', 2,
  )

  // Event inside missing range -> event inside missing range with line
  await assertRejectsFlow(
    collectStream({
      input: chunksOf(
        '{"missing":[[0,2]]}\n' +
        '{"id":1,"stream":"s","step":"review","seq":1}\n', 16),
      policy,
    }),
    'event inside missing range', 'ERR_EVENT_IN_MISSING_RANGE', 2,
  )

  // Nothing written from a failing chunk
  const written = []
  await assert.rejects(
    streamInspect({
      input: chunksOf(
        '{"id":1,"stream":"s","step":"review","seq":0}\n' +
        '{"id":2,"stream":"s","step":"publish","seq":1}\n' +
        '{bad\n', 32),
      output: {write(t) { written.push(t) }},
      policy,
    }),
    {code: 'ERR_MALFORMED_LOG', line: 3},
  )
  assert.equal(written.length, 0, 'nothing from a failing chunk may be written')
})

// ---------------------------------------------------------------------------
// Checkpoint mismatch, corrupt storage, truncation & fresh start without ckpt
// ---------------------------------------------------------------------------
test('stream checkpoint: fresh truncate, truncation resume, done check, mismatch and corrupt storage', async () => {
  await withTmpAsync(async dir => {
    const input = join(dir, 'in.jsonl')
    const output = join(dir, 'out.jsonl')
    const checkpoint = join(dir, 'ckpt.jsonl')
    const policy = {scope: 's', complete: true, rules: [presetRule('release-review')]}

    // Small file with 6 lines.
    const lines = [
      JSON.stringify({id: 1, stream: 's', step: 'review', seq: 0}),
      JSON.stringify({id: 2, stream: 's', step: 'publish', seq: 1}),
      JSON.stringify({id: 3, stream: 's', step: 'edit', seq: 2}),
      JSON.stringify({id: 4, stream: 's', step: 'publish', seq: 3}),
    ]
    writeFileSync(input, lines.join('\n') + '\n')

    // No checkpoint file -> start fresh and truncate stale output.
    writeFileSync(output, 'STALE GARBAGE FROM PREVIOUS CRASH\n')
    const first = await streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1})
    assert.equal(first.resumedFromLine, 0)
    const cleanOut = readFileSync(output, 'utf8')
    assert(!cleanOut.includes('STALE GARBAGE'))

    // Finished run: resuming returns stored summary without rewriting.
    const resumedDone = await streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1})
    assert.equal(resumedDone.resumedFromLine, lines.length)
    assert.deepEqual(plain(resumedDone.summary), plain(first.summary))
    assert.equal(readFileSync(output, 'utf8'), cleanOut)

    // Altered input size after done -> checkpoint mismatch.
    writeFileSync(input, lines.join('\n') + '\n\n')
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1}),
      'checkpoint mismatch', 'ERR_CHECKPOINT_MISMATCH',
    )
    writeFileSync(input, lines.join('\n') + '\n')

    // Different settings (onlyReview: true) -> checkpoint mismatch.
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1, onlyReview: true}),
      'checkpoint mismatch', 'ERR_CHECKPOINT_MISMATCH',
    )

    // Output shorter than outputBytes -> corrupt storage.
    const fullSize = statSync(output).size
    truncateSync(output, fullSize - 5)
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1}),
      'corrupt storage', 'ERR_CORRUPT_STORAGE',
    )
    writeFileSync(output, cleanOut)

    // Output file missing while checkpoint exists -> corrupt storage.
    unlinkSync(output)
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1}),
      'corrupt storage', 'ERR_CORRUPT_STORAGE',
    )
    writeFileSync(output, cleanOut)

    // Altered output bytes inside hashed tail -> checkpoint mismatch.
    const mutated = cleanOut.replace('observed', 'OBSERVED')
    writeFileSync(output, mutated)
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1}),
      'checkpoint mismatch', 'ERR_CHECKPOINT_MISMATCH',
    )
    writeFileSync(output, cleanOut)

    // Corrupt checkpoint closing hash -> corrupt storage.
    const goodCkpt = readFileSync(checkpoint, 'utf8')
    const badCkpt = goodCkpt.slice(0, -4) + 'xxxx'
    writeFileSync(checkpoint, badCkpt)
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1}),
      'corrupt storage', 'ERR_CORRUPT_STORAGE',
    )
    writeFileSync(checkpoint, goodCkpt)

    // Truncated checkpoint (missing closing line) -> corrupt storage.
    const ckptLines = goodCkpt.split('\n').filter(Boolean)
    writeFileSync(checkpoint, ckptLines.slice(0, -1).join('\n') + '\n')
    await assertRejectsFlow(
      streamInspect({input, output, checkpoint, policy, checkpointEveryLines: 1}),
      'corrupt storage', 'ERR_CORRUPT_STORAGE',
    )
  })
})

// ---------------------------------------------------------------------------
// Real subprocess SIGKILL crash-resume byte-for-byte parity
// ---------------------------------------------------------------------------
test('stream SIGKILL: killed mid-run resumes to byte-for-byte identical output', {skip: process.platform === 'win32'}, async () => {
  await withTmpAsync(async dir => {
    const input = join(dir, 'big.jsonl')
    const expectedOut = join(dir, 'expected.jsonl')
    const crashOut = join(dir, 'crash.jsonl')
    const checkpoint = join(dir, 'crash.ckpt')
    const policy = {scope: 's', complete: true, rules: [presetRule('release-review')]}

    // 140,000 lines (> 4 chunks of 32,768 lines) so checkpoint lands early while work remains.
    const rows = []
    for (let i = 0; i < 140000; i++) {
      const step = i % 3 === 0 ? 'review' : i % 3 === 1 ? 'publish' : 'edit'
      rows.push(`{"id":${i + 1},"stream":"s","step":"${step}","seq":${i}}`)
    }
    writeFileSync(input, rows.join('\n') + '\n')

    // Uninterrupted baseline.
    const baseline = await streamInspect({input, output: expectedOut, policy})
    const baselineBytes = readFileSync(expectedOut)

    // Spawn child with checkpointEveryLines=1 and SIGKILL as soon as checkpoint appears.
    const killResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [crashChildPath, input, crashOut, checkpoint, 's', '1'], {
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      let killed = false
      const timer = setInterval(() => {
        if (!killed && existsSync(checkpoint) && statSync(checkpoint).size > 0) {
          killed = true
          clearInterval(timer)
          child.kill('SIGKILL')
        }
      }, 5)
      child.on('error', err => {
        clearInterval(timer)
        reject(err)
      })
      child.on('exit', (code, signal) => {
        clearInterval(timer)
        resolve({code, signal, killed})
      })
    })
    assert.equal(killResult.killed, true, 'child should have written at least one checkpoint before SIGKILL')
    assert.equal(killResult.signal, 'SIGKILL', 'child should have died from SIGKILL')

    // Resume from checkpoint and verify byte-for-byte parity.
    const resumed = await streamInspect({input, output: crashOut, checkpoint, policy, checkpointEveryLines: 1})
    assert(resumed.resumedFromLine > 0 && resumed.resumedFromLine <= 140000)
    assert.deepEqual(plain(resumed.summary), plain(baseline.summary))
    const resumedBytes = readFileSync(crashOut)
    assert(resumedBytes.equals(baselineBytes), 'resumed output must be byte-for-byte identical to uninterrupted run')
  })
})

// ---------------------------------------------------------------------------
// CLI flow-check-stream
// ---------------------------------------------------------------------------
test('flow-check-stream CLI: exit 0, exit 1 with review hint, exit 2 on error, and --help note', () => {
  withTmp(dir => {
    const okInput = [
      '{"id":1,"stream":"s","step":"review","seq":0}',
      '{"id":2,"stream":"s","step":"publish","seq":1}',
    ].join('\n') + '\n'
    const r0 = spawnSync(process.execPath, [streamCliPath, '--preset', 'release-review', '--scope', 's', '--complete'], {
      input: okInput, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r0.status, 0)
    assert.equal(r0.stderr, '')
    const lines0 = r0.stdout.split('\n').filter(Boolean).map(l => JSON.parse(l))
    assert.equal(lines0.at(-1).type, 'summary')
    assert.equal(lines0.at(-1).checks.observed, 1)

    // Without --complete -> exit 1 with review hint on stderr
    const r1 = spawnSync(process.execPath, [streamCliPath, '--preset', 'release-review', '--scope', 's'], {
      input: okInput, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r1.status, 1)
    assert(r1.stderr.includes('Review needed (exit code 1).'))

    // Empty input with --scope and --complete -> 0 observed, 1 untriggered -> exit 1
    const rEmpty = spawnSync(process.execPath, [streamCliPath, '--preset', 'release-review', '--scope', 's', '--complete'], {
      input: '', encoding: 'utf8', timeout: 20000,
    })
    assert.equal(rEmpty.status, 1)

    // Malformed line -> exit 2
    const r2 = spawnSync(process.execPath, [streamCliPath, '--preset', 'release-review', '--scope', 's'], {
      input: '{bad json\n', encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r2.status, 2)
    assert.equal(r2.stdout, '')

    // --input / --output / --policy files
    const inFile = join(dir, 'in.jsonl')
    const outFile = join(dir, 'out.jsonl')
    const policyFile = join(dir, 'policy.json')
    writeFileSync(inFile, okInput)
    writeFileSync(policyFile, JSON.stringify({scope: 's', complete: true, rules: [presetRule('release-review')]}))
    const rf = spawnSync(process.execPath, [streamCliPath, '--policy', policyFile, '--input', inFile, '--output', outFile], {
      encoding: 'utf8', timeout: 20000,
    })
    assert.equal(rf.status, 0)
    assert(readFileSync(outFile, 'utf8').includes('"type":"summary"'))

    // --help mentions output file is overwritten
    const rh = spawnSync(process.execPath, [streamCliPath, '--help'], {encoding: 'utf8', timeout: 20000})
    assert.equal(rh.status, 0)
    assert(/overwrit/i.test(rh.stdout), '--help should state that the output file is overwritten')
  })
})

for (const alias of ['same', 'symbolic', 'hard', 'checkpoint', 'shared destination', 'temporary']) {
  test('stream path safety: ' + alias, () => withTmpAsync(async dir => {
    const input = join(dir, 'events')
    const output = join(dir, 'checks')
    const checkpoint = join(dir, 'state')
    const data = '{"id":1,"stream":"s","step":"review","seq":0}\n'
    writeFileSync(input, data)
    const options = {input, output, checkpoint, policy: {scope: 's', rules: [presetRule('release-review')]}}
    if (alias === 'same') options.output = input
    if (alias === 'symbolic') symlinkSync(input, output)
    if (alias === 'hard') linkSync(input, output)
    if (alias === 'checkpoint') linkSync(input, checkpoint)
    if (alias === 'shared destination') options.checkpoint = output
    if (['same', 'symbolic', 'hard'].includes(alias)) {
      await assert.rejects(streamInspect({...options, checkpoint: undefined}), {code: 'ERR_INVALID_OPTIONS'})
      assert.equal(readFileSync(input, 'utf8'), data)
    }
    if (alias === 'temporary') {
      symlinkSync(input, checkpoint + '.tmp')
      await streamInspect(options)
    } else await assert.rejects(streamInspect(options), {code: 'ERR_INVALID_OPTIONS'})
    assert.equal(readFileSync(input, 'utf8'), data)
  }))
}

for (const source of ['stdin', 'policy']) {
  test('stream destination protects ' + source, () => withTmp(dir => {
    for (let i = 0; i < 12; i++) {
      const path = join(dir, 'source' + i)
      const output = i % 4 === 0 ? path : join(dir, 'result' + i)
      const data = JSON.stringify(source === 'stdin' ? {id: i + 1, stream: 's', step: 'publish', seq: i}
        : {rules: [presetRule('release-review')], complete: i % 2 === 0})
      writeFileSync(path, data)
      if (i % 4 === 1) linkSync(path, output)
      if (i % 4 === 2) symlinkSync(path, output)
      const fd = openSync(path, 'r')
      const args = source === 'stdin' ? ['--preset', 'release-review'] : ['--policy', path]
      const result = spawnSync(process.execPath, [streamCliPath, ...args, '--output', output],
        {stdio: [source === 'stdin' ? fd : 'ignore', 'pipe', 'pipe']})
      closeSync(fd)
      if (i % 4 === 3) assert.ok(result.status < 2)
      else assert.equal(result.status, 2)
      assert.equal(readFileSync(path, 'utf8'), data)
    }
  }))
}

test('failed streams preserve finished files', () => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  const output = join(dir, 'output')
  for (let i = 0; i < 12; i++) {
    writeFileSync(input, '\n'.repeat(i) + '{')
    writeFileSync(output, 'finished ' + i)
    await assert.rejects(streamInspect({input, output, checkpoint: i % 2 ? join(dir, 'state') : undefined,
      policy: {rules: [presetRule('release-review')]}}), {code: 'ERR_MALFORMED_LOG'})
    assert.equal(readFileSync(output, 'utf8'), 'finished ' + i)
  }
}))

test('redirected files stay protected alongside named inputs', () => withTmp(dir => {
  const input = join(dir, 'events')
  const redirected = join(dir, 'redirected')
  writeFileSync(input, '')
  for (let i = 0; i < 10; i++) {
    writeFileSync(redirected, 'keep ' + i)
    const fd = openSync(redirected, 'r')
    const out = join(dir, 'alias' + i)
    if (i % 2) linkSync(redirected, out)
    else symlinkSync(redirected, out)
    const result = spawnSync(process.execPath, [streamCliPath, '--preset', 'release-review',
      '--input', input, '--output', out], {stdio: [fd, 'pipe', 'pipe']})
    closeSync(fd)
    assert.equal(result.status, 2)
    assert.equal(readFileSync(redirected, 'utf8'), 'keep ' + i)
  }
}))

const filePolicy = {scope: 's', complete: true, rules: [presetRule('release-review')]}
const reviewLine = JSON.stringify({id: 1, stream: 's', step: 'review', seq: 0}) + '\n'

test('resume after every output and checkpoint write', context => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  const handle = await files.open(input, 'w')
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  let stop, steps, retained, atPublish
  for (const [target, method] of [[prototype, 'write'], [prototype, 'writeFile'], [prototype, 'sync'], [files, 'rename']]) {
    const original = target[method]
    context.mock.method(target, method, async function (...args) {
      if (method === 'rename' && args[1] === retained) atPublish = statSync(retained + '.partial').ino
      const result = await original.apply(this, args)
      if (++steps === stop) throw new Error('interrupted')
      return result
    })
  }
  syncBuiltinESMExports()
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports() })
  for (let count = 1; count <= 10; count++) {
    const rows = Array.from({length: count}, (_, index) => JSON.stringify({id: index + 2, stream: 's', step: 'publish', seq: index + 1}))
    writeFileSync(input, reviewLine + rows.join('\n') + (count % 2 ? '\n' : ''))
    const baseline = join(dir, 'baseline')
    await streamInspect({input, output: baseline, policy: filePolicy})
    for (let point = 1; ; point++) {
      const output = join(dir, `${count}-${point}`)
      const options = {input, output, checkpoint: output + '.state', policy: filePolicy, checkpointEveryLines: 1}
      steps = 0
      stop = point
      const error = await streamInspect(options).then(() => null, error => error.code)
      stop = null
      if (!error) break
      assert.equal(error, 'ERR_STORAGE')
      const partial = output + '.partial'
      const saved = existsSync(partial) && readFileSync(partial)
      if (saved) linkSync(partial, output + '.saved')
      const grown = saved && existsSync(options.checkpoint) &&
        saved.length > JSON.parse(readFileSync(options.checkpoint, 'utf8').split('\n')[0]).output.bytes
      retained = grown ? output : null
      const inode = grown && statSync(partial).ino
      await streamInspect(options)
      if (grown) assert.equal(atPublish, inode)
      assert.deepEqual(readFileSync(output), readFileSync(baseline))
      if (saved) assert.deepEqual(readFileSync(output + '.saved'), saved)
      assert.equal(existsSync(partial), false)
    }
  }
}))

test('interrupted prefix copies retain the original until publication', context => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  const handle = await files.open(input, 'w')
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  for (let index = 0; index < 12; index++) {
    const output = join(dir, String(index))
    const partial = output + '.partial'
    const options = {input, output, checkpoint: output + '.state', policy: filePolicy, checkpointEveryLines: 1}
    const prefix = reviewLine + JSON.stringify({id: 2, stream: 's', step: 'publish', seq: index + 1}) + '\n'.repeat(32767)
    writeFileSync(input, prefix + '{')
    await assert.rejects(streamInspect(options), {code: 'ERR_MALFORMED_LOG'})
    const original = readFileSync(partial)
    const grown = Buffer.concat([original, Buffer.alloc(index + 1, 35)])
    if (index % 3 === 0) grown[index] ^= 1
    writeFileSync(partial, grown)
    writeFileSync(input, prefix + JSON.stringify({id: 3, stream: 's', step: 'publish', seq: index + 2}))
    if (index % 3) {
      const method = index % 3 === 1 ? 'writeFile' : 'write'
      const write = prototype[method]
      const interrupt = context.mock.method(prototype, method, async function (...args) {
        await write.apply(this, args)
        throw new Error('interrupted')
      })
      await assert.rejects(streamInspect(options), {code: 'ERR_STORAGE'})
      interrupt.mock.restore()
    } else await assert.rejects(streamInspect(options), {code: 'ERR_CHECKPOINT_MISMATCH'})
    assert.deepEqual(readFileSync(partial), grown)
    if (index % 3 === 0) writeFileSync(partial, original)
    await streamInspect(options)
    await streamInspect({input, output: output + '.expected', policy: filePolicy})
    assert.deepEqual(readFileSync(output), readFileSync(output + '.expected'))
    assert.equal(existsSync(partial), false)
  }
}))

test('CLI stdout checks file identity before reading events', () => withTmp(dir => {
  const outcomes = []
  for (let index = 0; index < 12; index++) {
    const input = join(dir, 'input' + index)
    const path = join(dir, 'redirect' + index)
    writeFileSync(input, reviewLine.repeat(index) + '{')
    if (index % 3 === 0) linkSync(input, path)
    else if (index % 3 === 1) symlinkSync(input, path)
    else writeFileSync(path, '')
    const fd = openSync(path, 'r')
    try {
      const result = spawnSync(process.execPath, [streamCliPath, '--input', input, '--preset', 'release-review'],
        {stdio: ['ignore', fd, 'pipe'], encoding: 'utf8'})
      outcomes.push(result.stderr.split('\n')[0])
    } finally { closeSync(fd) }
  }
  assert.deepEqual(outcomes, outcomes.map((_, index) => index % 3 === 2 ? `Invalid stream input at line ${index + 1}.` : 'Invalid arguments.'))
}))

test('file streams protect path and descriptor aliases', () => withTmpAsync(async dir => {
  for (const kind of ['path', 'buffer', 'fd']) for (const alias of ['distinct', 'direct', 'hard', 'symbolic']) {
    const path = join(dir, kind + alias)
    writeFileSync(path, reviewLine)
    const output = alias === 'direct' ? path : path + '.out'
    if (alias === 'hard') linkSync(path, output)
    if (alias === 'symbolic') symlinkSync(path, output)
    const input = kind === 'fd' ? createReadStream(null, {fd: openSync(path, 'r')})
      : createReadStream(kind === 'buffer' ? Buffer.from(path) : path)
    try {
      const result = streamInspect({input, output, policy: filePolicy})
      if (alias === 'distinct') assert.equal((await result).summary.events, 1)
      else await assert.rejects(result, {code: 'ERR_INVALID_OPTIONS'})
      assert.equal(readFileSync(path, 'utf8'), reviewLine)
    } finally { input.destroy() }
  }
}))

for (const resume of [true, false]) test(resume ? 'resume copies an empty checkpoint prefix' : 'fresh start replaces orphan partial',
  () => withTmpAsync(async dir => {
    const input = join(dir, 'input')
    const prefix = reviewLine + '\n'.repeat(32767)
    for (let i = 0; i < 12; i++) {
      const output = join(dir, String(i))
      const options = {input, output, checkpoint: output + '.state', policy: filePolicy, checkpointEveryLines: 1}
      const partial = output + '.partial'
      if (resume) {
        writeFileSync(input, prefix + '{')
        await assert.rejects(streamInspect(options), {code: 'ERR_MALFORMED_LOG'})
      }
      const bytes = 'unrelated'.repeat(i)
      writeFileSync(partial, bytes)
      linkSync(partial, output + '.saved')
      writeFileSync(input, prefix)
      const result = await streamInspect(options)
      assert.equal(result.summary.events, 1)
      const baseline = output + '.baseline'
      await streamInspect({input, output: baseline, policy: filePolicy})
      assert.deepEqual(readFileSync(output), readFileSync(baseline))
      assert.equal(readFileSync(output + '.saved', 'utf8'), bytes)
      assert.equal(existsSync(partial), false)
    }
  }))

test('writer identities are checked before writing', () => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  writeFileSync(input, reviewLine)
  const outcomes = []
  for (let i = 0; i < 12; i++) {
    const path = join(dir, 'writer' + i)
    if (i % 3 === 0) linkSync(input, path)
    else if (i % 3 === 1) symlinkSync(input, path)
    else writeFileSync(path, '')
    const fd = openSync(path, 'r')
    try {
      let writes = 0
      const output = {write() { writes++ }}
      if (i % 4 !== 2) output.path = i % 4 === 1 ? Buffer.from(path) : path
      if (i % 4 >= 2) output.fd = fd
      const code = await streamInspect({input, output, policy: filePolicy}).then(() => null, e => e.code)
      outcomes.push([code, writes > 0])
    } finally { closeSync(fd) }
  }
  assert.deepEqual(outcomes, outcomes.map((_, i) => i % 3 === 2 ? [null, true] : ['ERR_INVALID_OPTIONS', false]))
}))

test('absent destinations compare case in the resolved folder', () => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  writeFileSync(input, reviewLine)
  symlinkSync(dir, join(dir, 'link'))
  const codes = []
  for (let i = 0; i < 12; i++) {
    const output = join(dir, 'Report' + i)
    const checkpoint = join(dir, i % 2 ? 'link' : '.', (i % 3 ? 'REPORT' : 'state') + i)
    codes.push(await streamInspect({input, output, checkpoint, policy: filePolicy}).then(() => null, e => e.code))
  }
  assert.deepEqual(codes, codes.map((_, i) => i % 3 ? 'ERR_INVALID_OPTIONS' : null))
}))

for (const done of [false, true]) test(done ? 'exact resume size for completed output' : 'resume copies a matching partial prefix', () => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  const outcomes = []
  for (let i = 0; i < 12; i++) {
    const output = join(dir, 'output' + i)
    const options = {input, output, checkpoint: output + '.state', policy: filePolicy, checkpointEveryLines: 1}
    const prefix = reviewLine + JSON.stringify({id: 2, stream: 's', step: 'publish', seq: i + 1}) + '\n'.repeat(32767)
    writeFileSync(input, prefix + (done ? '' : '{'))
    if (done) await streamInspect(options)
    else await assert.rejects(streamInspect(options), {code: 'ERR_MALFORMED_LOG'})
    writeFileSync(input, prefix)
    const file = done ? output : output + '.partial'
    const saved = readFileSync(file, 'utf8')
    const bytes = saved + 'x'.repeat(i * i)
    if (!done) {
      assert.ok(saved.length)
      const damaged = '!' + bytes.slice(1)
      writeFileSync(file, damaged)
      await assert.rejects(streamInspect(options), {code: 'ERR_CHECKPOINT_MISMATCH'})
      assert.equal(readFileSync(file, 'utf8'), damaged)
      linkSync(file, output + '.saved')
    }
    writeFileSync(file, bytes)
    const code = await streamInspect(options).then(() => null, e => e.code)
    if (!done) {
      const baseline = output + '.baseline'
      await streamInspect({input, output: baseline, policy: filePolicy})
      assert.deepEqual(readFileSync(output), readFileSync(baseline))
      assert.equal(existsSync(file), false)
    }
    outcomes.push([code, readFileSync(done ? file : output + '.saved', 'utf8') === bytes])
  }
  assert.deepEqual(outcomes, outcomes.map((_, i) => [done && i ? 'ERR_CHECKPOINT_MISMATCH' : null, true]))
}))

test('short fresh runs remove orphan partials', () => withTmpAsync(async dir => {
  const input = join(dir, 'input')
  const leftovers = []
  for (let i = 0; i < 12; i++) {
    const output = join(dir, 'output' + i)
    writeFileSync(input, reviewLine + '\n'.repeat(i))
    if (i % 3) writeFileSync(output + '.partial', 'old'.repeat(i))
    await streamInspect({input, output, checkpoint: output + '.state', policy: filePolicy})
    if (existsSync(output + '.partial')) leftovers.push(i)
  }
  assert.deepEqual(leftovers, [])
}))
