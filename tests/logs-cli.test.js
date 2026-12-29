// Independent failing oracle tests for Goal 1 CLI flags (--format, --preset, --policy,
// --complete, --column, --delimiter, --object-type, --lifecycle, --order).
// --explain is tested separately in Wave 3.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {LIMITS, presetRule} from '../index.js'
import {MESSAGES, parseFlags, runCli} from '../src/cli-core.js'

const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url))

test('CLI log flags: parseFlags([]) keeps its exact 3-key backward-compatible shape', () => {
  assert.deepEqual(parseFlags([]), {
    help: false,
    maxOutputBytes: LIMITS.maxOutputBytes,
    maxChecks: LIMITS.maxChecks,
  })
})

test('CLI log flags: CSV with --preset defaults to exit 1 (unknown completeness), --complete exits 0', () => {
  const csv = [
    'case,activity,timestamp',
    'r1,review,2026-01-05T10:00:00Z',
    'r1,publish,2026-01-05T11:00:00Z',
  ].join('\n')

  const review = runCli(['--format', 'csv', '--preset', 'release-review'], csv)
  assert.equal(review.exitCode, 1)
  assert.equal(review.stderr, MESSAGES.review + '\n')
  const parsed = JSON.parse(review.stdout)
  assert.equal(review.stdout, JSON.stringify(parsed, null, 2) + '\n')
  assert.equal(parsed.completeness, 'unknown')
  assert.equal(parsed.cases[0].report.checks[0].status, 'unknown')

  const ok = runCli(['--format', 'csv', '--preset', 'release-review', '--complete'], csv)
  assert.equal(ok.exitCode, 0)
  assert.equal(ok.stderr, '')
  const parsedOk = JSON.parse(ok.stdout)
  assert.equal(parsedOk.completeness, 'attested')
  assert.equal(parsedOk.cases[0].report.checks[0].status, 'observed')
})

test('CLI log flags: --column, --delimiter tab, --order, multiple --preset and --policy ordering', () => {
  const tsv = 'ORD\tACT\tTS\no1\tscan\t1\no1\tship\t2\no1\tapprove\t3\no1\tpay\t4\n'
  const policyText = JSON.stringify({
    complete: false,
    rules: [{id: 'custom', before: 'pay', require: ['ship']}],
  })
  const result = runCli([
    '--format', 'csv',
    '--delimiter', 'tab',
    '--column', 'case=ORD',
    '--column', 'activity=ACT',
    '--column', 'timestamp=TS',
    '--order', 'document',
    '--preset', 'shipment-scan',
    '--preset', 'payment-approval',
    '--policy', 'ignored-by-runCli.json',
    '--complete',
  ], tsv, policyText)

  assert.equal(result.exitCode, 0)
  assert.equal(result.stderr, '')
  const report = JSON.parse(result.stdout)
  assert.equal(report.order, 'document')
  assert.equal(report.complete, true)
  // Preset rules come first in flag order, then policy file rules.
  assert.deepEqual(
    report.cases[0].report.checks.map(c => c.rule),
    ['shipment-scan', 'payment-approval', 'custom'],
  )
})

test('CLI log flags: XES --lifecycle and OCEL --object-type', () => {
  const xes = `<?xml version="1.0"?>
<log><trace>
  <string key="concept:name" value="t1"/>
  <event><string key="concept:name" value="review"/><string key="lifecycle:transition" value="start"/><date key="time:timestamp" value="2026-01-05T10:00:00Z"/></event>
  <event><string key="concept:name" value="review"/><string key="lifecycle:transition" value="complete"/><date key="time:timestamp" value="2026-01-05T10:05:00Z"/></event>
  <event><string key="concept:name" value="publish"/><date key="time:timestamp" value="2026-01-05T10:10:00Z"/></event>
</trace></log>`

  const needLc = runCli(['--format', 'xes', '--preset', 'release-review', '--complete'], xes)
  assert.deepEqual(needLc, {
    exitCode: 2,
    stdout: '',
    stderr: 'Invalid XES input at line 4. This XES file has lifecycle values other than complete. Choose with --lifecycle.\n',
  })

  const withLc = runCli(['--format', 'xes', '--preset', 'release-review', '--complete', '--lifecycle', 'complete'], xes)
  assert.equal(withLc.exitCode, 0)
  assert.equal(JSON.parse(withLc.stdout).skipped.lifecycle, 1)

  const ocel = JSON.stringify({
    objectTypes: [{name: 'order'}, {name: 'parcel'}],
    eventTypes: [{name: 'scan'}, {name: 'ship'}],
    objects: [{id: 'o1', type: 'order'}, {id: 'p1', type: 'parcel'}],
    events: [
      {id: 'e1', type: 'scan', time: '2026-01-05T10:00:00Z', relationships: [{objectId: 'o1'}]},
      {id: 'e2', type: 'ship', time: '2026-01-05T11:00:00Z', relationships: [{objectId: 'o1'}]},
    ],
  })

  const needType = runCli(['--format', 'ocel', '--preset', 'shipment-scan', '--complete'], ocel)
  assert.deepEqual(needType, {
    exitCode: 2,
    stdout: '',
    stderr: 'This OCEL file has several object types. Choose one with --object-type.\n',
  })

  const withType = runCli(['--format', 'ocel', '--preset', 'shipment-scan', '--complete', '--object-type', 'order'], ocel)
  assert.equal(withType.exitCode, 0)
  assert.equal(JSON.parse(withType.stdout).cases.length, 1)
})

test('CLI log flags: exact stderr messages, invalid UTF-8, JSON restrictions and no echoing', () => {
  // Explicit --format json works like default.
  const jsonInput = JSON.stringify({
    events: [{id: 1, stream: 's', step: 'review', seq: 0}, {id: 2, stream: 's', step: 'publish', seq: 1}],
    policy: {scope: 's', complete: true, rules: [presetRule('release-review')]},
  })
  assert.equal(runCli(['--format', 'json'], jsonInput).exitCode, 0)

  // With JSON format, every new log flag is an argument error.
  for (const args of [
    ['--preset', 'release-review'],
    ['--format', 'json', '--preset', 'release-review'],
    ['--format', 'json', '--complete'],
    ['--format', 'json', '--delimiter', ','],
    ['--format', 'json', '--column', 'case=c'],
    ['--format', 'json', '--object-type', 'o'],
    ['--format', 'json', '--lifecycle', 'complete'],
    ['--format', 'json', '--order', 'document'],
  ]) {
    const r = runCli(args, jsonInput)
    assert.deepEqual(r, {exitCode: 2, stdout: '', stderr: MESSAGES.arguments + '\n'}, args.join(' '))
  }

  // Log format requires --preset or --policy.
  const noPolicy = runCli(['--format', 'csv'], 'case,activity,timestamp\n')
  assert.deepEqual(noPolicy, {exitCode: 2, stdout: '', stderr: MESSAGES.arguments + '\n'})

  // Unknown preset -> arguments message, never echoes name.
  const badPreset = runCli(['--format', 'csv', '--preset', 'SECRET_PRESET'], 'case,activity,timestamp\n')
  assert.deepEqual(badPreset, {exitCode: 2, stdout: '', stderr: MESSAGES.arguments + '\n'})
  assert(!badPreset.stderr.includes('SECRET_PRESET'))

  // Malformed CSV with line -> Invalid CSV input at line N.
  const badCsv = runCli(['--format', 'csv', '--preset', 'release-review'], 'case,activity,timestamp\nSECRET,only-two\n')
  assert.deepEqual(badCsv, {exitCode: 2, stdout: '', stderr: 'Invalid CSV input at line 2.\n'})
  assert(!badCsv.stderr.includes('SECRET'))

  // Unknown column -> exact hint.
  const badCol = runCli(['--format', 'csv', '--preset', 'release-review'], 'SECRET_COL,activity,timestamp\n')
  assert.deepEqual(badCol, {
    exitCode: 2,
    stdout: '',
    stderr: 'Invalid CSV input at line 1. A column was not found or is ambiguous. Set it with --column, for example --column case=NAME.\n',
  })
  assert(!badCol.stderr.includes('SECRET_COL'))

  // Bad policy -> Invalid policy.
  const badPolicy = runCli(['--format', 'csv', '--policy', 'p.json'], 'case,activity,timestamp\n', '{not json SECRET')
  assert.deepEqual(badPolicy, {exitCode: 2, stdout: '', stderr: 'Invalid policy.\n'})
  assert(!badPolicy.stderr.includes('SECRET'))

  // Invalid UTF-8 bytes -> Invalid CSV input.
  const badUtf8 = Buffer.from([0x63, 0x61, 0x73, 0x65, 0xff, 0xfe])
  const utf8Res = runCli(['--format', 'csv', '--preset', 'release-review'], badUtf8)
  assert.deepEqual(utf8Res, {exitCode: 2, stdout: '', stderr: 'Invalid CSV input.\n'})
})

test('CLI subprocess: reads --policy file and --format csv from disk/stdin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-cli-logs-'))
  try {
    const policyFile = join(dir, 'policy.json')
    writeFileSync(policyFile, JSON.stringify({complete: true, rules: [presetRule('release-review')]}))
    const csv = 'case,activity,timestamp\nr1,review,2026-01-05T10:00:00Z\nr1,publish,2026-01-05T11:00:00Z\n'
    const res = spawnSync(process.execPath, [cliPath, '--format', 'csv', '--policy', policyFile], {
      input: csv, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(res.status, 0)
    assert.equal(res.stderr, '')
    assert.equal(JSON.parse(res.stdout).cases[0].report.checks[0].status, 'observed')
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
})
