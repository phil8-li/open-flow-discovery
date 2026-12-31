// The 30 files of fixtures/real-world through every way in: the API, the CLI with and without
// --explain, the stream CLI and the column guess of the demo. The truth of each run is in
// MANIFEST.json, worked out from the file and not from this tool. An outcome is right (every status
// and line equals the truth) or honest (no answer, with the cause). Nothing may be clear when the
// file gives a reason to doubt it. tests/real-world-regressions.test.js has the minimized cases.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {inflateRawSync} from 'node:zlib'
import {
  FlowError, explainLog, explainReport, inspectCsv, inspectLog, inspectOcel, inspectWindow, inspectXes, parseCsv, parseOcel,
  parseXes, presetRule,
} from '../index.js'
import {streamInspect} from '../stream.js'
import {MESSAGES} from '../src/cli-core.js'
import {csvMapping} from '../demo/csv-mapping.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const folder = join(root, 'fixtures/real-world')
const manifest = JSON.parse(readFileSync(join(folder, 'MANIFEST.json'), 'utf8'))
const bytesOf = file => readFileSync(join(folder, file.filename))
const byId = new Map(manifest.files.map(file => [file.id, file]))
const LICENSES = new Set(['MIT', 'CC0-1.0', 'Apache-2.0', 'BSD-3-Clause', 'CC-BY-4.0'])
const PUBLISHED = ['02', '20', '21', '24', '25']

// The parts of a ZIP file with their times, from its central directory.
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const parts = []
  let at = view.getUint32(bytes.length - 6, true)
  while (view.getUint32(at, true) === 0x02014b50) {
    const [nameLength, extra, comment] = [28, 30, 32].map(offset => view.getUint16(at + offset, true))
    const local = view.getUint32(at + 42, true)
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
    parts.push({name: bytes.toString('utf8', at + 46, at + 46 + nameLength), time: view.getUint32(at + 12, true), extra: extra + comment,
      text: inflateRawSync(bytes.subarray(start, start + view.getUint32(at + 20, true))).toString('utf8')})
    at += 46 + nameLength + extra + comment
  }
  return parts
}

// All text that a person or a scanner can find in a file.
function readableText(name, bytes) {
  if (name.endsWith('.xlsx')) return unzip(bytes).map(part => part.name + '\n' + part.text).join('\n')
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  return new TextDecoder(name.startsWith('08-') ? 'windows-1252' : 'utf-8', {fatal: true}).decode(bytes)
}

// ---- The corpus itself ------------------------------------------------------------------------

test('corpus: the manifest lists exactly the 30 files, with their size and digest', () => {
  assert.equal(manifest.total_files, 30)
  assert.equal(manifest.files.length, 30)
  assert.deepEqual(manifest.files.map(f => f.id), Array.from({length: 30}, (_, i) => String(i + 1).padStart(2, '0')))
  assert.deepEqual(readdirSync(folder).filter(name => /^[0-9]/.test(name)).sort(), manifest.files.map(f => f.filename).sort())
  let total = 0
  for (const file of manifest.files) {
    const bytes = bytesOf(file)
    total += bytes.length
    assert(file.filename.startsWith(file.id + '-'))
    assert.equal(bytes.length, file.bytes, file.filename)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, file.filename)
  }
  assert.equal(total, manifest.total_bytes)
})

test('corpus: every file records its source, an allowed license and its program', () => {
  const licenses = readFileSync(join(folder, 'LICENSES.md'), 'utf8')
  const readme = readFileSync(join(folder, 'README.md'), 'utf8')
  for (const file of manifest.files) {
    for (const key of ['source', 'authors', 'attribution', 'license', 'program', 'program_version', 'command', 'scenario'])
      assert(typeof file[key] === 'string' && file[key].trim(), `${file.id} ${key}`)
    assert(LICENSES.has(file.license), file.id)
    assert(file.attribution.includes(file.license), file.id)
    assert.equal(file.route, PUBLISHED.includes(file.id) ? 'A' : 'B')
    assert(readme.includes(`\`${file.filename}\``), file.id)
    if (file.route === 'A') {
      assert.match(file.source, /^https:\/\/(?:zenodo\.org|github\.com)\//)
      assert.match(file.upstream_sha256, /^[0-9a-f]{64}$/)
      assert(licenses.includes(file.filename) && licenses.includes(file.upstream_sha256), file.id)
      // A dataset is not a program. The script that prepared the copy has its own field.
      assert.equal(file.program, 'not stated by the publisher')
      assert.match(file.preparation, /^fixtures\/real-world\/generate\//)
      if (file.changes.startsWith('None')) assert.equal(file.sha256, file.upstream_sha256)
    } else {
      assert.equal(file.license, 'MIT')
      assert.doesNotMatch(file.program, /publish|upstream/i)
    }
  }
  assert.match(readme, /not records of real work: 25 hold invented data that a real program wrote, and 5 are published/)
})

test('corpus: no file, script or record has a private address, path or host', () => {
  const texts = [...manifest.files.map(file => [file.filename, readableText(file.filename, bytesOf(file))]),
    ...['MANIFEST.json', 'LICENSES.md', 'README.md', ...readdirSync(join(folder, 'generate')).map(name => 'generate/' + name)]
      .map(name => [name, readFileSync(join(folder, name), 'utf8')])]
  assert.equal(texts.filter(([name]) => /^[0-9]/.test(name)).length, 30)
  const hosts = new Set(['www.xes-standard.org', 'xes-standard.org', 'zenodo.org', 'creativecommons.org', 'github.com', 'purl.org', 'www.w3.org',
    'schemas.openxmlformats.org', 'schemas.microsoft.com'])
  for (const [name, text] of texts) {
    // git needs an address for its invented author; .invalid can never be a real one.
    for (const [address] of text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) assert.match(address, /@(?:[\w-]+\.)*(?:invalid|example)$|@example\.(?:com|org|net)$/, name)
    assert.doesNotMatch(text, /\/(?:Users|home)\/|[A-Z]:\\|file:\/\/|\b(?:10|127|192\.168)(?:\.[0-9]{1,3}){2,3}\b/, name)
    for (const [, host] of text.matchAll(/https?:\/\/([^/\s"'<>`)]+)/g)) assert(hosts.has(host), `${name} names the host ${host}`)
  }
  // The names of people in the published files are roles, not people.
  const resources = name => [...readableText(name, bytesOf(byId.get(name.slice(0, 2)))).matchAll(/key="org:resource" value="([^"]*)"/g)].map(m => m[1])
  assert.deepEqual([...new Set(resources('21-public-no-case-names.xes'))].sort(), ['Agent', 'User10', 'User11', 'UserX'])
})

test('corpus: the workbook holds the scenario and does not show the clock of its author', () => {
  const parts = unzip(bytesOf(byId.get('19')))
  assert.equal(parts.length, 9)
  for (const part of parts) assert.deepEqual([part.time, part.extra], [parts[0].time, 0], part.name)
  const properties = parts.find(part => part.name === 'docProps/core.xml').text
  assert.deepEqual([...properties.matchAll(/2026-[^<]*/g)].map(m => m[0]), ['2026-03-02T10:00:00Z', '2026-03-02T10:00:00Z'])
  assert.deepEqual([...properties.matchAll(/(?:creator|lastModifiedBy)[^>]*>([^<]+)</g)].map(m => m[1]), ['example', 'example'])
  const cells = [...parts.find(part => part.name.endsWith('sheet1.xml')).text.matchAll(/<t>([^<]*)<\/t>/g)].map(m => m[1])
  assert.deepEqual(cells, readableText('01-sqlite-releases.csv', bytesOf(byId.get('01'))).trim().split(/[\r\n,]+/))
})

// ---- Every run --------------------------------------------------------------------------------

const PARSE = {csv: parseCsv, xes: parseXes, ocel: parseOcel}
const INSPECT = {csv: inspectCsv, xes: inspectXes, ocel: inspectOcel}
const DELIMITERS = {tab: '\t'}

// The options of the API for the flags of the CLI.
function parserOptions(args) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--delimiter') options.delimiter = DELIMITERS[args[i + 1]] ?? args[i + 1]
    if (args[i] === '--order') options.order = args[i + 1]
    if (args[i] === '--object-type') options.objectType = args[i + 1]
    if (args[i] === '--lifecycle') options.lifecycle = args[i + 1] === 'all' ? 'all' : [args[i + 1]]
    if (args[i] === '--column') {
      const [key, name] = args[i + 1].split('=')
      options.columns = {...options.columns, [key]: name}
    }
  }
  return options
}
const policyOf = run => typeof run.policy === 'object' ? run.policy : {complete: true, rules: [presetRule('release-review')]}

function runCommand(program, args, input, policy) {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-corpus-'))
  try {
    const flags = [...args]
    if (policy) {
      writeFileSync(join(dir, 'policy.json'), JSON.stringify(policy))
      flags.push('--policy', join(dir, 'policy.json'))
    }
    const result = spawnSync(process.execPath, [join(root, program), ...flags],
      {input, encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024})
    if (result.error) throw result.error
    return {exit: result.status, stdout: result.stdout, stderr: result.stderr}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

const REVIEW = MESSAGES.review + '\n'
const DOUBT = REVIEW + MESSAGES.warnings + '\n'
const TIME = 'The time is missing or not supported. Use a form such as 2026-03-02T09:00:00Z, and one kind of time in the whole file.'

// The exact text of every refusal, by file and run. Each names a cause that is in the bytes. File 08 is
// the exception: an older test fixes its text, so it stays honest without a cause.
const REFUSED = {
  '03.1': ['ERR_CONFLICTING_ORDER', 3, 'Invalid CSV input at line 3. The time runs backwards here. Leave out --order document, or sort the rows.'],
  '05.1': ['ERR_UNKNOWN_COLUMN', 1, 'Invalid CSV input at line 1. The columns are separated by another character. Set it with --delimiter ";".'],
  '08.0': [null, null, 'Invalid CSV input.'],
  '09.0': [null, null, 'Invalid CSV input. This is UTF-16 text. Save it as UTF-8.'],
  '11.0': ['ERR_INVALID_TIMESTAMP', 2, `Invalid CSV input at line 2. ${TIME}`],
  '15.1': ['ERR_CONFLICTING_REPLAY', 4, 'Invalid CSV input at line 4. This id was used before in the same case, with another step or time.'],
  '18.0': ['ERR_MALFORMED_LOG', 3, 'Invalid CSV input at line 3. A quote mark is in the wrong place. Put the whole cell in quotes, and write each quote mark inside it twice.'],
  '19.0': [null, null, 'Invalid CSV input. This is a workbook or ZIP file. Export it as CSV.'],
  '21.0': ['ERR_INVALID_RECORD', 3, 'Invalid XES input at line 3. This trace has no concept:name, so the case is unknown.'],
  '22.0': ['ERR_LIFECYCLE', 8, 'Invalid XES input at line 8. This XES file has lifecycle values other than complete. Choose with --lifecycle.'],
  '23.0': ['ERR_MALFORMED_LOG', 2, 'Invalid XES input at line 2. A DOCTYPE is not supported. Remove it. No other file is ever read.'],
  '24.0': ['ERR_OBJECT_TYPE', null, 'This OCEL file has several object types. Choose one with --object-type.'],
  '25.0': ['ERR_INVALID_RECORD', 1, 'Invalid OCEL input at line 1. This is OCEL 1.0. This command reads OCEL 2.0.'],
  '27.0': ['ERR_MALFORMED_LOG', 33, 'Invalid OCEL input at line 33. A JSON key is repeated in one object.'],
  '30.0': ['ERR_MALFORMED_LOG', 8, 'Invalid stream input at line 8.\nThe last line is not complete. The file was cut off, or it is still being written.'],
}

// Every run whose result can be wrong because of something in the file, with its sentence.
const DOUBTED = {
  '15.0': ['repeated-event-id', {stream: 'rel-151', line: 4, step: 'review', eventId: 'e1', firstLine: 2},
    '"review" (line 4) repeats the event id "e1" of line 2, so an old event can count as a new one. Set the id column to check this.'],
  '16.0': ['similar-step', {stream: 'rel-161', line: 3, step: 'Edit ', similarTo: 'edit'},
    '"Edit " (line 3) looks like the rule step "edit" but is spelled differently, so it was not counted.'],
  '17.0': ['rounded-case', {stream: '1.23457E+14', line: 2},
    'Case "1.23457E+14" (line 2) looks like a number that a spreadsheet rounded, so one case can hold the events of several.'],
  '22.1': ['unfinished-step', {stream: 'rel-221', line: 24, step: 'edit', lifecycle: 'start', counted: false},
    '"edit" (line 24) has the lifecycle value "start", so it was not counted, but it can change the result.'],
  '22.2': ['unfinished-step', {stream: 'rel-222', line: 37, step: 'review', lifecycle: 'schedule', counted: true},
    '"review" (line 37) has the lifecycle value "schedule", not "complete", but it was counted as done.'],
  '24.2': ['other-object-event', {stream: null, line: 382, step: 'Insert Payment'},
    '"Insert Payment" (line 382) is linked only to other object types, so it was not counted. 3 more like this: lines 403, 424, 496.'],
  '26.0': ['unplaced-event', {stream: null, line: 72, step: 'edit'}, '"edit" (line 72) belongs to no case, so it was not counted.'],
}

// Compare one explained case with the truth of the manifest.
function assertCase(actual, truth, label) {
  if (truth.untriggered || truth === 'untriggered') {
    assert.deepEqual([actual.checks.length, actual.rules.map(rule => rule.status)], [0, ['untriggered']], label)
    return
  }
  assert.equal(actual.checks.length, 1, label)
  const [check] = actual.checks
  assert.equal(check.status, truth.status ?? 'observed', label)
  if (truth.trigger_line) assert.equal(check.trigger.line, truth.trigger_line, label)
  if (truth.evidence_line) assert.deepEqual(check.evidence.map(ref => ref.line), [truth.evidence_line], label)
  if (truth.status) assert.equal(check.reset?.line, truth.reset_line, label)
  if (truth.order) assert.deepEqual(check.causes.map(cause => cause.cause), [truth.order], label)
  assert.match(check.sentence, new RegExp(`\\(line ${check.trigger.line}\\)`))
}

const outcomes = new Map()
const covered = new Set()

for (const file of manifest.files.filter(f => PARSE[f.format])) test(`corpus ${file.filename}`, () => {
  const bytes = bytesOf(file)
  for (const [index, run] of file.runs.entries()) {
    const key = `${file.id}.${index}`
    const policy = policyOf(run)
    const options = parserOptions(run.args)
    const filePolicy = typeof run.policy === 'object' ? run.policy : undefined
    const plain = runCommand('cli.js', run.args, bytes, filePolicy)
    const explained = runCommand('cli.js', [...run.args, '--explain'], bytes, filePolicy)
    covered.add(key)
    assert.equal(plain.exit, run.exit, key)

    if (run.exit === 2) {
      const [code, line, text] = REFUSED[key]
      for (const result of [plain, explained]) assert.deepEqual(result, {exit: 2, stdout: '', stderr: text + '\n'}, key)
      // The manifest names the same code and line.
      if (run.truth.code) assert.equal(code, run.truth.code, key)
      if (run.line !== null) assert.equal(line, run.line, key)
      if (code !== null) for (const read of [() => PARSE[file.format](bytes.toString('utf8'), options), () => INSPECT[file.format](bytes.toString('utf8'), policy, options)])
        assert.throws(read, error => error instanceof FlowError && error.code === code && (error.line ?? null) === line, key)
      else assert.throws(() => new TextDecoder('utf-8', {fatal: true}).decode(bytes), key)
      outcomes.set(key, 'honest')
      continue
    }

    const report = JSON.parse(plain.stdout)
    const {report: again, explanation} = JSON.parse(explained.stdout)
    assert.deepEqual([explained.exit, explained.stderr, again], [plain.exit, plain.stderr, report], key)
    // The API gives the same report and explanation as the CLI.
    const log = PARSE[file.format](bytes.toString('utf8'), options)
    assert.deepEqual(JSON.parse(JSON.stringify(inspectLog(log, policy))), report, key)
    assert.deepEqual(JSON.parse(JSON.stringify(INSPECT[file.format](bytes.toString('utf8'), policy, options))), report, key)
    assert.deepEqual(JSON.parse(JSON.stringify(explainLog(inspectLog(log, policy), log, policy))), explanation, key)

    const {truth} = run
    const count = (truth.case_count ?? Object.keys(truth.cases ?? {}).length) || report.totals.cases
    assert.equal(report.totals.cases, count, key)
    if (truth.totals) {
      const {observed, gap, unknown} = report.totals
      const untriggered = report.cases.reduce((sum, entry) => sum + entry.report.untriggered.length, 0)
      assert.deepEqual({observed, gap, unknown, untriggered}, truth.totals, key)
    }
    if (truth.skipped_unrelated !== undefined) assert.equal(report.skipped.unrelated, truth.skipped_unrelated, key)
    const cases = new Map(explanation.cases.map(entry => [entry.stream, entry]))
    for (const [name, expected] of Object.entries(truth.cases ?? {})) assertCase(cases.get(name), expected, `${key} ${name}`)
    for (const [name, expected] of Object.entries(truth)) if (name.startsWith('rel-')) assertCase(cases.get(name), expected, `${key} ${name}`)

    const doubt = DOUBTED[key]
    if (doubt) {
      const [code, example, sentence] = doubt
      assert.equal(plain.stderr, DOUBT, key)
      assert.equal(report.warnings.length, 1, key)
      assert.equal(report.warnings[0].code, code, key)
      assert.deepEqual(report.warnings[0].examples[0], example, key)
      assert.deepEqual(explanation.warnings.map(w => w.sentence), [sentence], key)
      for (const entry of explanation.cases) assert.match(entry.coverage.sentence, /^Coverage is marked complete;/, key)
    } else {
      assert.equal(plain.stderr, plain.exit === 1 ? REVIEW : '', key)
      assert(!('warnings' in report) && !('warnings' in explanation), key)
    }
    // A clear result needs every check observed and no doubt, and nothing else may exit 0.
    const clear = !doubt && report.totals.gap + report.totals.unknown === 0 &&
      report.cases.every(entry => entry.report.untriggered.length + entry.report.undetermined.length === 0)
    assert.equal(plain.exit === 0, clear, key)
    outcomes.set(key, doubt ? 'honest' : 'right')
  }
  // The manifest says which warning a trap needs.
  for (const [index, {truth}] of file.runs.entries())
    for (const claim of [truth, ...Object.values(truth)]) if (claim?.warning) {
      const [code, example] = DOUBTED[`${file.id}.${index}`]
      assert.deepEqual([code, example.line], [claim.warning, claim.warning_line])
    }
})

test('corpus 28-json-lost-range.json', () => {
  const file = byId.get('28')
  const {events, policy, missing} = JSON.parse(bytesOf(file).toString('utf8'))
  const plain = runCommand('cli.js', [], bytesOf(file))
  const explained = runCommand('cli.js', ['--explain'], bytesOf(file))
  assert.deepEqual([plain.exit, plain.stderr, explained.exit], [1, REVIEW, 1])
  const report = JSON.parse(plain.stdout)
  assert.deepEqual(report, JSON.parse(JSON.stringify(inspectWindow(events, policy, {missing}))))
  const {explanation} = JSON.parse(explained.stdout)
  assert.deepEqual(explanation, JSON.parse(JSON.stringify(explainReport(report, policy, {events}))))
  assert.deepEqual(explanation.checks.map((check, i) => ({trigger: check.trigger.id, status: check.status,
    ...(report.checks[i].hidden && {recorded: check.recorded, hidden: report.checks[i].hidden})})), file.runs[0].truth.checks)
  assert.match(explanation.checks[1].sentence, /missing sequence range 2\.\.3/)
  covered.add('28.0')
  outcomes.set('28.0', 'right')
})

const streamed = async (bytes, scope) => {
  const lines = []
  const result = await streamInspect({input: (async function* () { yield bytes })(), output: {write(text) { lines.push(text) }},
    policy: {complete: true, rules: [presetRule('release-review')], ...(scope && {scope})}})
  return {...result, text: lines.join('')}
}

test('corpus 29-streams-crlf.jsonl', async () => {
  const file = byId.get('29')
  const result = runCommand('stream-cli.js', file.runs[0].args, bytesOf(file))
  assert.deepEqual([result.exit, result.stderr], [1, REVIEW])
  assert.equal(result.stdout, (await streamed(bytesOf(file))).text)
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  const summary = lines.at(-1)
  assert.deepEqual({streams: summary.streams, checks: summary.checks}, file.runs[0].truth)
  for (const [stream, expected] of Object.entries(file.ground_truth.cases)) {
    const [{check}] = lines.filter(line => line.type === 'check' && line.stream === stream)
    assert.deepEqual([check.status, check.trigger, check.reset, check.hidden],
      [expected.status, expected.trigger, expected.reset ?? null, expected.hidden ?? null], stream)
  }
  covered.add('29.0')
  outcomes.set('29.0', 'right')
})

test('corpus 30-stream-cut-off.jsonl', async () => {
  const file = byId.get('30')
  const [code, line, text] = REFUSED['30.0']
  const result = runCommand('stream-cli.js', file.runs[0].args, bytesOf(file))
  assert.deepEqual([result.exit, result.stderr], [2, text + '\n'])
  assert.doesNotMatch(result.stdout, /"summary"/)
  await assert.rejects(streamed(bytesOf(file)), {code, line, reason: 'cut-off'})
  assert.equal(line, file.runs[0].line)
  covered.add('30.0')
  outcomes.set('30.0', 'honest')
})

test('corpus: the column guess of the demo is right or left open, and gives the results of the CLI', () => {
  const standard = {case: 'case', activity: 'activity', timestamp: 'timestamp'}
  const expected = {'02': [{...standard, timestamp: 'time'}, ','], '05': [standard, ';'], '06': [standard, '\t'], '07': [{}, '|']}
  for (const file of manifest.files.filter(f => f.format === 'csv' && !['08', '09', '19'].includes(f.id))) {
    const text = bytesOf(file).toString('utf8')
    const {columns, delimiter} = csvMapping(text)
    const [names, separator] = expected[file.id] ?? [standard, ',']
    assert.deepEqual([{...columns}, delimiter], [names, separator], file.filename)
    const run = file.runs[0]
    const read = () => inspectLog(parseCsv(text, {columns, delimiter}), policyOf(run))
    if (file.id === '07') {
      // The page asks for the columns. With them, the result is the same.
      const chosen = parserOptions(run.args)
      assert.deepEqual(inspectLog(parseCsv(text, {columns: chosen.columns, delimiter}), policyOf(run)), inspectCsv(text, policyOf(run), chosen))
    } else if (run.exit === 2) assert.throws(read, {code: REFUSED[`${file.id}.0`][0]})
    else assert.deepEqual(read(), inspectCsv(text, policyOf(run), parserOptions(run.args)), file.filename)
  }
})

test('corpus: a separate count of the public pizza log agrees', () => {
  const cases = new Map()
  for (const row of bytesOf(byId.get('02')).toString('utf8').trim().split(/\r?\n/).slice(1)) {
    const [name, activity, time] = row.split(',')
    if (!cases.has(name)) cases.set(name, [])
    cases.get(name).push([activity, time])
  }
  assert.equal(cases.size, 1278)
  let good = 0
  for (const rows of cases.values()) {
    const [bake, ...more] = rows.filter(([activity]) => activity === 'bake in oven')
    assert(bake && !more.length)
    if (rows.some(([activity, time]) => activity === 'add cheese' && time < bake[1])) good++
  }
  assert.equal(good, 1278)
})

test('corpus: every run was checked, and none is wrong or wrong and certain', () => {
  const runs = manifest.files.flatMap(file => file.runs.map((_, index) => `${file.id}.${index}`))
  assert.deepEqual([...covered].sort(), runs.sort())
  assert.deepEqual(Object.keys({...REFUSED, ...DOUBTED}).filter(key => !covered.has(key)), [])
  // A file is right when one of its runs answers without a doubt. Otherwise it is honest.
  const right = manifest.files.filter(file => file.runs.some((_, index) => outcomes.get(`${file.id}.${index}`) === 'right'))
  assert.deepEqual(right.map(file => file.id),
    ['01', '02', '03', '04', '05', '06', '07', '10', '12', '13', '14', '20', '24', '28', '29'])
  assert.deepEqual([...new Set(outcomes.values())].sort(), ['honest', 'right'])
})
