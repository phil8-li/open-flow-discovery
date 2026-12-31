// Minimized regression tests for the defects that the real-world corpus found. Each one failed before
// its fix. The first group are false clears: exit 0 although the file itself gives a reason to doubt it.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runInNewContext} from 'node:vm'
import {
  LIMITS, explainLog, inspectCsv, inspectLog, inspectOcel, inspectXes, parseCsv, parseOcel, parseXes, presetRule,
} from '../index.js'
import {streamInspect} from '../stream.js'
import {MESSAGES, runCli} from '../src/cli-core.js'
import {csvMapping} from '../demo/csv-mapping.js'

const policy = {complete: true, rules: [presetRule('release-review')]}
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const at = time => `2026-03-02T${time}:00Z`
const rows = (header, ...lines) => [header, ...lines].join('\n') + '\n'
const csv = (...lines) => rows('case,activity,timestamp', ...lines)
const cli = (format, input, ...flags) =>
  runCli(['--format', format, '--preset', 'release-review', '--complete', ...flags], input)
const codes = report => (report.warnings ?? []).map(w => w.code)

const event = (step, time, lifecycle, prefix = '') =>
  `<${prefix}event><string key="concept:name" value="${step}"/>` +
  (lifecycle ? `<string key="lifecycle:transition" value="${lifecycle}"/>` : '') +
  `<date key="time:timestamp" value="${at(time)}"/></${prefix}event>`
const trace = (name, ...events) => `<trace><string key="concept:name" value="${name}"/>${events.join('')}</trace>`
const xes = (...parts) => `<log>\n${parts.join('\n')}\n</log>`

const ocel = (events, extra = {}) => JSON.stringify({
  objectTypes: [{name: 'release'}, {name: 'document'}],
  eventTypes: [{name: 'review'}, {name: 'edit'}, {name: 'publish'}],
  objects: [{id: 'r1', type: 'release', relationships: [{objectId: 'd1', qualifier: 'contains'}]}, {id: 'd1', type: 'document'}],
  events: events.map(([type, time, ...ids], i) =>
    ({id: 'e' + i, type, time: at(time), relationships: ids.map(objectId => ({objectId, qualifier: 'q'}))})),
  ...extra,
}, null, 1)

// The trap must exit 1 with exactly this warning, change no check, and say so in the explanation.
function assertWarns(format, input, flags, code, examples, count = examples.length) {
  const result = cli(format, input, ...flags)
  assert.equal(result.exitCode, 1, result.stderr)
  assert.equal(result.stderr, `${MESSAGES.review}\n${MESSAGES.warnings}\n`)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.warnings, [{code, count, examples}])
  assert(report.cases.every(c => c.report.checks.every(check => check.status === 'observed')))
  const {explanation} = JSON.parse(cli(format, input, ...flags, '--explain').stdout)
  assert.deepEqual(explanation.warnings.map(w => [w.code, w.count]), [[code, count]])
  for (const entry of explanation.cases) {
    assert.doesNotMatch(entry.coverage.sentence, /Coverage is complete/)
    assert.match(entry.coverage.sentence, /^Coverage is marked complete;.* 1 warning \(see warnings\)/)
  }
  return explanation.warnings[0].sentence
}

const silent = (format, input, ...flags) => {
  const result = cli(format, input, ...flags)
  assert.deepEqual([result.exitCode, result.stderr], [0, ''])
  assert(!('warnings' in JSON.parse(result.stdout)))
}

// ---- Wrong and certain ------------------------------------------------------------------------

test('C00: a report without a doubt has no warnings key, in any reader', () => {
  const input = csv(`r1,review,${at('09:00')}`, `r1,publish,${at('10:00')}`)
  silent('csv', input)
  assert.deepEqual(Object.keys(parseCsv(input)), ['format', 'order', 'cases', 'skipped'])
  const log = parseCsv(input)
  assert.deepEqual(Object.keys(explainLog(inspectLog(log, policy), log, policy)), ['cases'])
})

test('C01: a rule step with other spaces, case or invisible characters is named, not ignored', () => {
  for (const step of ['Edit ', 'EDIT', 'edit\u00a0', 'edit\u200b', '\ufeffedit', '\uff45dit', 'e\u00addit']) {
    const input = csv(`r1,review,${at('09:00')}`, `r1,${step},${at('09:30')}`, `r1,publish,${at('10:00')}`)
    const sentence = assertWarns('csv', input, [], 'similar-step', [{stream: 'r1', line: 3, step, similarTo: 'edit'}])
    assert.match(sentence, /\(line 3\) looks like the rule step "edit" but is spelled differently, so it was not counted\.$/)
  }
  // Inner spaces count as one.
  const spaced = {complete: true, rules: [{id: 'r', before: 'pay out', require: ['sign off'], reset: 'amend it'}]}
  const report = inspectCsv(csv(`r1,sign off,1`, `r1,amend  it,2`, `r1,pay out,3`), spaced)
  assert.deepEqual(report.warnings[0].examples, [{stream: 'r1', line: 3, step: 'amend  it', similarTo: 'amend it'}])
  // A required step too: today's gap can be false.
  const gap = inspectCsv(csv(`r1,Review,${at('09:00')}`, `r1,publish,${at('10:00')}`), policy)
  assert.equal(gap.totals.gap, 1)
  assert.deepEqual(codes(gap), ['similar-step'])
})

test('C01: other steps and exact rule steps stay silent', () => {
  silent('csv', csv(`r1,review,${at('09:00')}`, `r1,edited,${at('09:30')}`, `r1,comment,${at('09:40')}`, `r1,publish,${at('10:00')}`))
  const both = {complete: true, rules: [{id: 'r', before: 'publish', require: ['review'], reset: ['Edit', 'edit']}]}
  assert(!('warnings' in inspectCsv(csv('r1,Edit,1', 'r1,edit,2', 'r1,review,3', 'r1,publish,4'), both)))
})

test('C01: a warning lists at most 10 examples and counts all of them', () => {
  const many = Array.from({length: 25}, (_, i) => `r1,Edit,2026-03-01T00:${String(i + 10)}:00Z`)
  const report = inspectCsv(csv(...many, `r1,review,${at('09:00')}`, `r1,publish,${at('10:00')}`), policy)
  assert.equal(report.warnings[0].count, 25)
  assert.deepEqual(report.warnings[0].examples.map(e => e.line), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  const log = parseCsv(csv(...many, `r1,review,${at('09:00')}`, `r1,publish,${at('10:00')}`))
  assert.match(explainLog(report, log, policy).warnings[0].sentence,
    /24 more like this: lines 3, 4, 5, 6, 7, 8, 9, 10, 11 and others\.$/)
})

test('C02: case ids that differ only in spaces or invisible characters are named', () => {
  for (const id of ['r1 ', ' r1', 'r1\u00a0', 'r1\u200b']) {
    const sentence = assertWarns('csv', csv(`r1,review,${at('09:00')}`, `${id},edit,${at('09:30')}`,
      `${id},review,${at('09:40')}`, `${id},publish,${at('09:50')}`, `r1,publish,${at('10:00')}`), [],
    'similar-case', [{stream: id, line: 3, similarTo: 'r1'}])
    assert.match(sentence, /\(line 3\) looks like case "r1" but is spelled differently, so the two were checked apart\.$/)
  }
  // aB and Ab can be two real ids, so letter case is not compared.
  silent('csv', csv(`aB,review,${at('09:00')}`, `aB,publish,${at('10:00')}`, `Ab,review,${at('09:00')}`, `Ab,publish,${at('10:00')}`))
})

test('C03: a case id that a spreadsheet rounded is named', () => {
  for (const [id, flags] of [['1.23457E+14', []], ['1E+14', []], ['1.2345678901E+17', []], ['1,23457E+14', ['--delimiter', ';']]]) {
    const separator = flags.length ? ';' : ','
    const input = csv(`${id},review,${at('09:00')}`, `${id},publish,${at('10:00')}`).split('\n')
      .map((line, i) => i && line ? line.replace(/,(?=review|publish|2026)/g, separator) : line.replaceAll(',', separator)).join('\n')
    const sentence = assertWarns('csv', input, flags, 'rounded-case', [{stream: id, line: 2}])
    assert.match(sentence, /looks like a number that a spreadsheet rounded, so one case can hold the events of several\.$/)
  }
  for (const id of ['1e14ab', '5e12345', '123456700000001', '1.5', 'E+14'])
    silent('csv', csv(`${id},review,${at('09:00')}`, `${id},publish,${at('10:00')}`))
})

test('C04: an event id that comes back in one case is named when no id column is set', () => {
  const lines = [`r1,review,${at('09:00')},e1`, `r1,edit,${at('09:30')},e2`, `r1,review,${at('09:45')},e1`, `r1,publish,${at('10:00')},e3`]
  for (const name of ['event_id', 'Event ID', 'eventId', 'id']) {
    const input = rows(`case,activity,timestamp,${name}`, ...lines)
    const sentence = assertWarns('csv', input, [], 'repeated-event-id',
      [{stream: 'r1', line: 4, step: 'review', eventId: 'e1', firstLine: 2}])
    assert.match(sentence, /^"review" \(line 4\) repeats the event id "e1" of line 2, so an old event can count as a new one\./)
    assert.equal(cli('csv', input, '--column', `id=${name}`).exitCode, 2)
  }
  // The same value on every row of a case is not an event id, and the case column itself never is.
  silent('csv', rows('case,activity,timestamp,id', `r1,review,${at('09:00')},7`, `r1,publish,${at('10:00')},7`))
  silent('csv', rows('id,activity,timestamp', `r1,review,${at('09:00')}`, `r1,publish,${at('10:00')}`), '--column', 'case=id')
  silent('csv', rows('case,activity,timestamp,event_id', `r1,review,${at('09:00')},`, `r1,publish,${at('10:00')},`))
  silent('csv', rows('case,activity,timestamp,event_id', `r1,review,${at('09:00')},e1`, `r1,publish,${at('10:00')},e2`,
    `r2,review,${at('09:00')},e1`, `r2,publish,${at('10:00')},e2`))
})

test('C05: a rule step that belongs to no case is named with its line', () => {
  const file = ocel([['review', '09:00', 'r1'], ['edit', '09:30'], ['publish', '10:00', 'r1']])
  const line = file.split('\n').findIndex(text => text.includes('"e1"'))
  assert.equal(assertWarns('ocel', file, ['--object-type', 'release'], 'unplaced-event', [{stream: null, line, step: 'edit'}]),
    `"edit" (line ${line}) belongs to no case, so it was not counted.`)

  const good = trace('r1', event('review', '09:00'), event('publish', '10:00'))
  const lost = trace('r1', event('edit', '09:30'))
  for (const outside of [event('edit', '09:30'), event('edit', '09:30', 'complete', 'x:'), `<traces>${lost}</traces>`,
    lost.replaceAll('trace>', 'x:trace>')])
    assertWarns('xes', xes(good, outside), [], 'unplaced-event', [{stream: null, line: 3, step: 'edit'}])
  // An event of another namespace inside a real trace.
  assertWarns('xes', xes(trace('r1', event('review', '09:00'), '\n' + event('edit', '09:30', '', 'x:'), event('publish', '10:00'))), [],
    'unplaced-event', [{stream: null, line: 3, step: 'edit'}])
  // A step that no rule uses, and the global defaults of an event, change nothing.
  silent('xes', xes('<global scope="event"><string key="concept:name" value="edit"/></global>', good, event('comment', '09:30')))
  silent('ocel', ocel([['review', '09:00', 'r1'], ['publish', '10:00', 'r1']]), '--object-type', 'release')
})

test('C11: a rule step that is linked only to other object types is named', () => {
  const file = ocel([['review', '09:00', 'r1'], ['edit', '09:30', 'd1'], ['publish', '10:00', 'r1']])
  const line = file.split('\n').findIndex(text => text.includes('"e1"'))
  assert.equal(assertWarns('ocel', file, ['--object-type', 'release'], 'other-object-event', [{stream: null, line, step: 'edit'}]),
    `"edit" (line ${line}) is linked only to other object types, so it was not counted.`)
  // A code forces exit 1, so a person must be able to look up every one of them.
  const declared = read('index.d.ts').match(/type LogWarningCode =([^]*?)\n\n/)[1].match(/[a-z-]+(?=')/g)
  assert.equal(declared.length, 7)
  for (const path of ['README.md', 'CHANGELOG.md', 'docs/MIGRATION.md'])
    assert.deepEqual(declared.filter(code => !read(path).includes('`' + code + '`')), [], path)
})

test('C06: a started edit that never finishes is named with --lifecycle complete', () => {
  const file = xes(trace('r1', event('review', '09:00', 'complete'), '\n', event('edit', '09:30', 'start'), event('publish', '10:00', 'complete')))
  const example = {stream: 'r1', line: 3, step: 'edit', lifecycle: 'start', counted: false}
  assert.equal(assertWarns('xes', file, ['--lifecycle', 'complete'], 'unfinished-step', [example]),
    '"edit" (line 3) has the lifecycle value "start", so it was not counted, but it can change the result.')
  // It finishes only after the publish.
  const late = inspectXes(xes(trace('r1', event('review', '09:00', 'complete'), event('edit', '09:30', 'start'),
    event('publish', '10:00', 'complete'), event('edit', '10:30', 'complete'))), policy, {lifecycle: ['complete']})
  assert.deepEqual(codes(late), ['unfinished-step'])
  // Document order has the same answer.
  assert.deepEqual(codes(inspectXes(file, policy, {lifecycle: ['complete'], order: 'document'})), ['unfinished-step'])
})

test('C06: planned or withdrawn evidence is named with --lifecycle all', () => {
  for (const value of ['schedule', 'withdraw', 'ate_abort']) {
    const file = xes(trace('r1', event('review', '09:00', value), event('publish', '10:00', 'complete')))
    assert.equal(assertWarns('xes', file, ['--lifecycle', 'all'], 'unfinished-step',
      [{stream: 'r1', line: 2, step: 'review', lifecycle: value, counted: true}]),
    `"review" (line 2) has the lifecycle value "${value}", not "complete", but it was counted as done.`)
  }
  // An edit that is still open when the later review is counted.
  const open = xes(trace('r1', event('edit', '08:00', 'start'), event('review', '09:00', 'complete'), event('publish', '10:00', 'complete')))
  assertWarns('xes', open, ['--lifecycle', 'all'], 'unfinished-step',
    [{stream: 'r1', line: 2, step: 'edit', lifecycle: 'start', counted: true}])
})

test('C06: work that starts and finishes stays silent', () => {
  const pairs = xes(trace('r1', event('edit', '08:00', 'start'), event('edit', '08:30', 'complete'),
    event('review', '08:50', 'start'), event('review', '09:00', 'complete'), event('publish', '10:00', 'complete')))
  silent('xes', pairs, '--lifecycle', 'complete')
  silent('xes', pairs, '--lifecycle', 'all')
  // A second review that has started does not undo the first, which is finished.
  silent('xes', xes(trace('r1', event('review', '09:00', 'complete'), event('review', '09:30', 'start'),
    event('publish', '10:00', 'complete'))), '--lifecycle', 'all')
})

test('C07: a lifecycle column in a CSV is read as a doubt', () => {
  const pm4py = 'case:concept:name,concept:name,time:timestamp,lifecycle:transition'
  for (const header of [pm4py, 'case,activity,timestamp,lifecycle'])
    assertWarns('csv', rows(header, `r1,review,${at('09:00')},schedule`, `r1,publish,${at('10:00')},complete`), [],
      'unfinished-step', [{stream: 'r1', line: 2, step: 'review', lifecycle: 'schedule', counted: true}])
  silent('csv', rows(pm4py, `r1,review,${at('08:50')},start`, `r1,review,${at('09:00')},COMPLETE`, `r1,publish,${at('10:00')},`))
  // A lifecycle column can also mean the stage of a product.
  silent('csv', rows('case,activity,timestamp,lifecycle', `r1,review,${at('09:00')},staging`, `r1,publish,${at('10:00')},production`))
})

test('C08: one header cell with another separator names the separator, not the columns', () => {
  for (const [separator, flag] of [[';', '";"'], ['\t', 'tab'], ['|', '"|"']]) {
    const input = csv(`r1,review,${at('09:00')}`).replaceAll(',', separator)
    const message = `Invalid CSV input at line 1. The columns are separated by another character. Set it with --delimiter ${flag}.\n`
    assert.deepEqual(cli('csv', input), {exitCode: 2, stdout: '', stderr: message})
    assert.equal(cli('csv', input, '--column', 'case=case').stderr, message)
    assert.throws(() => parseCsv(input), {code: 'ERR_UNKNOWN_COLUMN', line: 1})
  }
  assert.match(cli('csv', csv(`r1,review,${at('09:00')}`), '--delimiter', ';').stderr, /Set it with --delimiter ","\.\n$/)
  assert.equal(cli('csv', 'one\nr1\n').stderr, `Invalid CSV input at line 1. ${MESSAGES.unknownColumn}\n`)
})

test('C09: the coverage sentence names events that were left out', () => {
  const coverage = (parse, text, options) => {
    const log = parse(text, options)
    return explainLog(inspectLog(log, policy), log, policy).cases[0].coverage.sentence
  }
  const steps = ['review', '09:00', 'r1']
  assert.equal(coverage(parseOcel, ocel([steps, ['publish', '10:00', 'r1']]), {objectType: 'release'}),
    'Coverage is complete with no missing ranges.')
  const other = {eventTypes: [{name: 'review'}, {name: 'note'}, {name: 'publish'}]}
  assert.equal(coverage(parseOcel, ocel([steps, ['note', '09:30', 'd1'], ['publish', '10:00', 'r1']], other), {objectType: 'release'}),
    'Coverage is marked complete; no missing ranges; 1 event left out (see skipped).')
  assert.equal(coverage(parseXes, xes(trace('r1', event('review', '08:00', 'schedule'), event('review', '08:30', 'start'),
    event('review', '09:00', 'complete'), event('publish', '10:00', 'complete'))), {lifecycle: ['complete']}),
  'Coverage is marked complete; no missing ranges; 2 events left out (see skipped).')
})

const history = (...events) => `{"events":[${events.join()}],"policy":{"scope":"r","complete":true,"rules":[{"id":"x","before":"publish","require":["review"],"reset":"edit"}]}}`
const REVIEW = '{"id":1,"stream":"r","seq":0,"step":"review"}'
const PUBLISH = '{"id":2,"stream":"r","seq":1,"step":"publish"}'

test('C10: the JSON input refuses repeated keys and text that is not UTF-8', () => {
  const invalid = {exitCode: 2, stdout: '', stderr: MESSAGES.invalid + '\n'}
  assert.equal(runCli([], history(REVIEW, PUBLISH)).exitCode, 0)
  const good = history(REVIEW, PUBLISH)
  for (const text of [
    history('{"id":1,"stream":"r","seq":0,"step":"edit","step":"review"}', PUBLISH),
    history('{"id":1,"stream":"r","seq":0,"step":"edit","st\\u0065p":"review"}', PUBLISH),
    good.replace('{"events"', '{"events":[{"id":9,"stream":"r","seq":0,"step":"edit"}],"events"'),
    good.replace('{"events"', '{"missing":[[0,5]],"missing":[],"events"'),
    good.replace('"reset":"edit"', '"reset":"edit","reset":"other"'),
  ]) assert.deepEqual(runCli([], text), invalid, text)
  assert.deepEqual(runCli([], Buffer.from(good.replace('"edit"', '"\u00e9dit"'), 'latin1')), invalid)
  // Quotes, colons and brackets inside a string are not keys, and deep metadata stays valid.
  const deep = `${'['.repeat(5000)}${']'.repeat(5000)}`
  const text = history(REVIEW.replace('{', `{"note":"\\\\\\"a\\":{[:,","__proto__":{"a":1},"deep":${deep},`), PUBLISH)
  assert.equal(runCli([], text).exitCode, 0)
})

test('C10: a policy file refuses repeated keys', () => {
  const input = csv(`r1,edit,${at('09:00')}`, `r1,review,${at('09:10')}`, `r1,edit,${at('09:30')}`, `r1,publish,${at('10:00')}`)
  const text = JSON.stringify(policy)
  const run = body => runCli(['--format', 'csv', '--policy', 'p.json'], input, body)
  assert.equal(run(text).exitCode, 1)
  assert.equal(run('\ufeff' + text).exitCode, 1)
  assert.deepEqual(run(text.replace('"reset":"edit"', '"reset":"edit","reset":"other"')), {exitCode: 2, stdout: '', stderr: 'Invalid policy.\n'})
})

const streamed = async (chunks, extra) => {
  const out = []
  const result = await streamInspect({input: (async function* () { for (const chunk of chunks) yield Buffer.from(chunk) })(),
    output: {write(text) { out.push(text) }}, policy: {complete: true, rules: policy.rules}, ...extra})
  return {...result, text: out.join('')}
}

test('C10: JSON Lines refuses a repeated key with its line', async () => {
  for (const scope of [undefined, 'r'])
    await assert.rejects(streamed([REVIEW + '\n', '{"id":2,"stream":"r","seq":1,"step":"edit","step":"review"}\n'],
      {policy: {...policy, ...(scope ? {scope} : {})}}), {code: 'ERR_MALFORMED_LOG', line: 2, reason: 'duplicate-key'})
  const {summary} = await streamed([REVIEW.replace('{', '{"meta":{"a:b":"\\"{:"},"n":[1,{"c":2}],') + '\n' + PUBLISH + '\n'])
  assert.equal(summary.checks.observed, 1)
})

test('C19: JSON and JSON Lines accept one byte order mark at the start', async () => {
  assert.equal(runCli([], Buffer.from('\ufeff' + history(REVIEW, PUBLISH))).exitCode, 0)
  assert.equal(runCli([], Buffer.from('\ufeff\ufeff' + history(REVIEW, PUBLISH))).exitCode, 2)
  for (const scope of [undefined, 'r']) {
    const options = {policy: {...policy, ...(scope ? {scope} : {})}}
    assert.equal((await streamed(['\ufeff' + REVIEW + '\n' + PUBLISH + '\n'], options)).summary.checks.observed, 1)
    await assert.rejects(streamed([REVIEW + '\n\ufeff' + PUBLISH + '\n'], options), {code: 'ERR_MALFORMED_LOG', line: 2})
  }
})

test('C19: a stream that starts with a byte order mark resumes from its checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofd-bom-'))
  try {
    // 40,000 checks of one stream in the first chunk also take the second parse path of a chunk.
    const wide = {scope: 'r', complete: true, rules: Array.from({length: 4}, (_, i) => ({id: 'x' + i, before: 'publish', require: ['review']}))}
    const lines = Array.from({length: 33000}, (_, i) => JSON.stringify({id: i + 1, stream: 'r', seq: i, step: i ? 'publish' : 'review'}))
    const [input, output, checkpoint, plain] = ['in.jsonl', 'out.jsonl', 'ck', 'plain.jsonl'].map(name => join(dir, name))
    writeFileSync(input, '\ufeff' + lines.join('\n') + '\n{')
    const options = {input, output, checkpoint, checkpointEveryLines: 1, policy: wide, onlyReview: true}
    await assert.rejects(streamInspect(options), {code: 'ERR_MALFORMED_LOG', line: 33001})
    writeFileSync(input, '\ufeff' + lines.join('\n') + '\n')
    const {summary, resumedFromLine} = await streamInspect(options)
    assert.equal(resumedFromLine, 32768)
    writeFileSync(plain, lines.join('\n') + '\n')
    assert.deepEqual(summary, (await streamInspect({input: plain, output: output + '.plain', policy: wide, onlyReview: true})).summary)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
})

test('C20: the demo leaves the case open next to an id column that is not a case', () => {
  for (const header of ['Customer ID,Order,Activity,Date', 'Order,User Id,Step,Time', 'order,line_id,action,when',
    'Order,Item ID,Activity,Date', 'Order,CustomerId,Activity,Date', 'Order,Assigned user_id,Activity,Date'])
    assert.equal(csvMapping(header + '\n').columns.case, undefined, header)
  for (const [header, name] of [['Order,Release ID,Activity', 'Release ID'], ['Order,Ticket_ID,Activity', 'Ticket_ID'],
    ['Order,Event ID,Activity', 'Order'], ['Order,Pipeline ID,Activity', 'Pipeline ID'], ['Order,Activity', 'Order']])
    assert.equal(csvMapping(header + '\n').columns.case, name, header)
})

// ---- Honest, but not clear --------------------------------------------------------------------

test('C12: a row whose cells are all blank is skipped and later lines do not move', () => {
  const base = [`r1,review,${at('09:00')},x`, `r1,publish,${at('10:00')},y`]
  for (const blank of [',,,', ' , ,\u00a0,', '"","","",""', ',', ',,,,,,']) {
    const log = parseCsv(rows('case,activity,timestamp,note', base[0], blank, base[1], blank))
    assert.deepEqual(log.cases[0].events.map(e => e.line), [2, 4])
  }
  assert.equal(cli('csv', rows('case,activity,timestamp,note', base[0], ',,,only a note')).stderr,
    'Invalid CSV input at line 3. A case, activity or id is empty.\n')
})

test('C13: an offset without minutes is read when the time has minutes', () => {
  const seqs = times => parseCsv(csv(...times.map((time, i) => `r1,s${i},${time}`))).cases[0].events.map(e => e.seq)
  assert.deepEqual(seqs(['2026-03-02 09:00:00+00', '2026-03-02 09:00:00+00:00', '2026-03-02T04:00:00-05', '2026-03-02 14:30:00+0530',
    '2026-03-02 14:30:00+05:30', '2026-03-02 10:00:00.5+00']), [0, 0, 0, 0, 0, 1])
  for (const time of ['2026-03-02 09:00:00+05:53:28', '2026-03-02 09:00:00 UTC', '2026-03-02 09+00', '2026-03-02 09-05',
    '2026-03-02 09:00:00+24', '2026-03-02 09:00:00+5', '2026-03-02 09:00:00+000'])
    assert.throws(() => parseCsv(csv(`r1,review,${time}`)), {code: 'ERR_INVALID_TIMESTAMP', line: 2}, time)
})

test('C14: a time error names the time', () => {
  for (const [input, line] of [[csv('r1,review,03/02/2026 09:00'), 2], [csv(`r1,review,${at('09:00')}`, 'r1,publish,2026-03-02 10:00:00'), 3],
    [csv('r1,review,'), 2]])
    assert.deepEqual(cli('csv', input), {exitCode: 2, stdout: '',
      stderr: `Invalid CSV input at line ${line}. The time is missing or not supported. Use a form such as 2026-03-02T09:00:00Z, and one kind of time in the whole file.\n`})
})

test('C15: other kinds of file and large files have a reason', () => {
  for (const [bytes, text] of [
    [[0x50, 0x4b, 3, 4, 20, 0], 'Invalid CSV input. This is a workbook or ZIP file. Export it as CSV.'],
    [[0x1f, 0x8b, 8, 0], 'Invalid CSV input. This is a gzip file. Unpack it first.'],
    [[0xff, 0xfe, 0x63, 0], 'Invalid CSV input. This is UTF-16 text. Save it as UTF-8.'],
    [[0xfe, 0xff, 0, 0x63], 'Invalid CSV input. This is UTF-16 text. Save it as UTF-8.'],
    [[0x63, 0xe9], 'Invalid CSV input.'],
  ]) assert.deepEqual(cli('csv', Buffer.from(bytes)), {exitCode: 2, stdout: '', stderr: text + '\n'})
  const large = 'The input is larger than the 1 MiB limit of this command. The parser API accepts up to 64 MiB.\n'
  assert.equal(cli('csv', Buffer.alloc(LIMITS.maxInputBytes + 1, 97)).stderr, large)
  assert.equal(cli('xes', null).stderr, large)
  assert.equal(LIMITS.maxInputBytes, 1048576)
})

test('C16: a line error names its cause without repeating the input', () => {
  const file = (name, format, flags, reason, line, text) => {
    const result = cli(format, name, ...flags)
    const label = format.toUpperCase()
    assert.deepEqual(result, {exitCode: 2, stdout: '', stderr: `Invalid ${label} input at line ${line}. ${text}\n`})
    if (reason) assert.throws(() => ({csv: parseCsv, xes: parseXes, ocel: parseOcel})[format](name), {line, reason})
  }
  file(csv(`r1,review,${at('09:00')}`, 'r1,SECRET "draft",x'), 'csv', [], 'stray-quote', 3,
    'A quote mark is in the wrong place. Put the whole cell in quotes, and write each quote mark inside it twice.')
  file(csv('"r1"SECRET,review,x'), 'csv', [], 'stray-quote', 2,
    'A quote mark is in the wrong place. Put the whole cell in quotes, and write each quote mark inside it twice.')
  file(csv('r1,"review,x'), 'csv', [], 'open-quote', 2, 'A quoted cell starts here and never ends.')
  file('<?xml version="1.0"?>\n<!DOCTYPE log SYSTEM "log.dtd">\n<log/>', 'xes', [], 'doctype', 2,
    'A DOCTYPE is not supported. Remove it. No other file is ever read.')
  file('{\n"objectTypes":[],\n"objectTypes":[]}', 'ocel', [], 'duplicate-key', 3, 'A JSON key is repeated in one object.')
  file(rows('case,activity,timestamp,event_id', `r1,review,${at('09:00')},e1`, `r1,edit,${at('09:30')},e1`), 'csv',
    ['--column', 'id=event_id'], null, 3, 'This id was used before in the same case, with another step or time.')
  file(csv(`r1,publish,${at('10:00')}`, `r1,review,${at('09:00')}`), 'csv', ['--order', 'document'], null, 3,
    'The time runs backwards here. Leave out --order document, or sort the rows.')
  // Only a reason that is known is a property, and the ragged row keeps its text.
  assert.throws(() => parseCsv(csv('r1,review')), error => error.line === 2 && !('reason' in error))
})

test('C16: a stream that is cut off says so below the released line', async () => {
  await assert.rejects(streamed([REVIEW + '\n', '{"id":2,']), {code: 'ERR_MALFORMED_LOG', line: 2, reason: 'cut-off'})
  await assert.rejects(streamed([REVIEW + '\n', '{"id":2,\n']), error => error.line === 2 && !('reason' in error))
})

test('C17: valid files of another standard name what is missing', () => {
  assert.equal(cli('xes', '<log>\n<trace>\n<event/>\n</trace>\n</log>').exitCode, 2)
  assert.equal(cli('xes', xes(`<trace>${event('review', '09:00')}</trace>`)).stderr,
    'Invalid XES input at line 2. This trace has no concept:name, so the case is unknown.\n')
  assert.equal(cli('ocel', '{"ocel:events":{},"ocel:objects":{}}').stderr,
    'Invalid OCEL input at line 1. This is OCEL 1.0. This command reads OCEL 2.0.\n')
})

test('an object type that is not in the file is named as the cause', () => {
  assert.equal(cli('ocel', ocel([]), '--object-type', 'Release').stderr,
    'The object type was not found in this file. Check --object-type. Letter case counts.\n')
})

test('C18: --help explains the input, the quotes, --complete and the exit codes', () => {
  const {stdout, exitCode} = runCli(['--help'], null)
  assert.equal(exitCode, 0)
  assert.match(stdout, /^Usage: flow-check /)
  assert.match(stdout, /flow-check --format csv .* < \S+\.csv/)
  assert.match(stdout, /--delimiter ";"/)
  assert.match(stdout, /--complete .*every/)
  for (const code of [0, 1, 2]) assert.match(stdout, new RegExp(`^ +${code} +\\S`, 'm'))
  assert(runCli(['file.csv'], null).stderr.includes('standard input'))
})

// ---- Contracts of the additions ---------------------------------------------------------------

test('parse then inspect equals the one-call form, with warnings, and the notes are checked', () => {
  const files = [
    [parseCsv, inspectCsv, rows('case,activity,timestamp,event_id,lifecycle', `r1,review,${at('09:00')},e1,schedule`, `r1,Edit,${at('09:30')},e2,`,
      `r1,review,${at('09:45')},e1,start`, `r1,publish,${at('10:00')},e3,`), {}],
    [parseXes, inspectXes, xes(trace('r1', event('review', '09:00', 'complete'), event('edit', '09:30', 'start'),
      event('publish', '10:00', 'complete')), event('edit', '09:40')), {lifecycle: ['complete']}],
    [parseOcel, inspectOcel, ocel([['review', '09:00', 'r1'], ['edit', '09:20'], ['edit', '09:30', 'd1'], ['publish', '10:00', 'r1']]), {objectType: 'release'}],
  ]
  for (const [parse, inspect, text, options] of files) {
    const log = parse(text, options)
    const report = inspectLog(log, policy)
    assert(report.warnings.length >= 2)
    assert.deepEqual(inspect(text, policy, options), report)
    assert.deepEqual(inspectLog(JSON.parse(JSON.stringify(log)), policy), report)
    assert(Object.isFrozen(log.notes[0]) && Object.isFrozen(report.warnings[0].examples[0]))
    // Without the optional key the log is still valid.
    const {notes, ...released} = log
    assert.doesNotThrow(() => inspectLog(released, policy))
    for (const bad of [null, {}, [null], [{note: 'other'}], [{...notes[0], extra: 1}], [{...notes[0], line: 0}], [{...notes[0], step: ''}]])
      assert.throws(() => inspectLog({...released, notes: bad}, policy), {code: 'ERR_INVALID_STREAM'})
  }
})

test('a large file with many doubts stays fast and small', () => {
  const lines = []
  for (let i = 0; i < 60000; i++) lines.push(`r${i % 7},${['review', 'Edit', 'edit', 'publish'][i % 4]},${i},${i % 1000},${i % 3 ? 'start' : 'schedule'}`)
  const started = performance.now()
  const report = inspectCsv(rows('case,activity,timestamp,event_id,lifecycle', ...lines), policy)
  assert(performance.now() - started < 5000)
  assert(report.warnings.every(w => w.examples.length <= 10 && w.count >= w.examples.length))
  assert(JSON.stringify(report.warnings).length < 10000)
})

// ---- Demo -------------------------------------------------------------------------------------

// A small stand-in for the page, as in log-safety.test.js.
function openDemo() {
  class Element {
    children = []
    handlers = {}
    setAttribute(name, value) { this[name] = value }
    addEventListener(name, listener) { this.handlers[name] = listener }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.children = children; this.textContent = '' }
    querySelector(selector) { return selector === 'span' ? new Element() : null }
    focus() { document.activeElement = this }
    toString() { return this.textContent || this.children.join(' ') }
  }
  const nodes = new Map()
  for (const [, id] of read('demo/index.html').matchAll(/ id="([^"]+)"/g)) nodes.set(id, new Element())
  const get = id => nodes.get(id)
  const document = Object.assign(new Element(), {body: new Element(), documentElement: {classList: {toggle() {}}},
    createElement: () => new Element(), createElementNS: () => new Element(), getElementById: get})
  const context = {document, TextEncoder, TextDecoder, setTimeout: run => { setImmediate(run) }, location: {hash: '#empty'},
    matchMedia: () => ({}), addEventListener() {}}
  for (const script of ['vendor/open-flow-discovery', 'app']) runInNewContext(read('demo/' + script + '.js'), context)
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
  return {get, async open(name, bytes) {
    const body = Uint8Array.from(bytes)
    get('file').handlers.change({target: {files: [{name, size: body.length, type: '', arrayBuffer: async () => body.buffer, text: async () => new TextDecoder().decode(body)}]}})
    await settle()
  }, check() {
    get('csv-preset').value = 'release-review'
    get('csv-form').handlers.submit({preventDefault() {}})
    return String(get('csv-result'))
  }}
}
const corpus = name => readFileSync(new URL('../fixtures/real-world/' + name, import.meta.url))

test('C21: the demo opens files with another separator and shows the choice', async () => {
  const demo = openDemo()
  for (const [name, separator] of [['05-european-semicolon.csv', 'semicolon'], ['06-sqlite-tabs.tsv', 'tab']]) {
    await demo.open(name, corpus(name))
    assert.equal(demo.get('csv-delimiter').value, separator)
    assert.deepEqual(['case', 'activity', 'timestamp'].map(key => demo.get('csv-' + key).value), ['case', 'activity', 'timestamp'])
    assert.match(demo.check(), /4 cases/)
  }
  await demo.open('07-sqlite-pipe.txt', corpus('07-sqlite-pipe.txt'))
  assert.equal(demo.get('csv-delimiter').value, 'pipe')
  // Another choice reads the header again.
  await demo.open('a.csv', Buffer.from('case,activity,timestamp,a;b;c\nr1,review,1,x\n'))
  assert.equal(demo.get('csv-delimiter').value, 'comma')
  demo.get('csv-delimiter').value = 'semicolon'
  demo.get('csv-delimiter').handlers.change({stopPropagation() {}})
  assert.equal(demo.get('csv-case').children.length, 3)
})

test('C21: the demo names other kinds of file', async () => {
  const demo = openDemo()
  for (const [name, text] of [['19-workbook.xlsx', /workbook or ZIP file/], ['09-utf16le-tabs.txt', /UTF-16/], ['22-pm4py-lifecycle.xes', /XES/]]) {
    await demo.open(name, corpus(name))
    assert.match(String(demo.get('summary')), text, name)
    assert.doesNotMatch(String(demo.get('summary')), /not valid JSON/)
  }
  await demo.open('history.json', Buffer.from('{'))
  assert.match(String(demo.get('summary')), /It is not valid JSON\./)
})

test('C00: the demo shows the warnings above its results', async () => {
  const demo = openDemo()
  await demo.open('16-two-teams-spelling.csv', corpus('16-two-teams-spelling.csv'))
  const text = demo.check()
  assert.match(text, /"Edit " \(line 3\) looks like the rule step "edit".*rel-161/)
})

test('C10: the demo refuses a repeated key and text that is not UTF-8 in a JSON history', async () => {
  const demo = openDemo()
  const good = history(REVIEW, PUBLISH)
  await demo.open('history.json', Buffer.from(good.replace('"step":"review"', '"step":"edit","step":"review"')))
  assert.match(String(demo.get('summary')), /It repeats a key in one JSON object\./)
  await demo.open('history.json', Buffer.from(good.replace('"edit"', '"\u00e9dit"'), 'latin1'))
  assert.match(String(demo.get('summary')), /It is not UTF-8 text\./)
})

test('C15: input that cannot be read is not called too large', () => {
  assert.deepEqual(cli('csv', undefined), {exitCode: 2, stdout: '', stderr: 'Invalid CSV input.\n'})
  assert.deepEqual(runCli([], undefined), {exitCode: 2, stdout: '', stderr: MESSAGES.invalid + '\n'})
})
