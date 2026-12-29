import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {backfillInspect, explainLog, explainReport, inspectCsv, inspectLog, inspectWindow, parseCsv, parseXes, presetRule} from '../index.js'
import {streamInspect} from '../stream.js'
import {runCli} from '../src/cli-core.js'

const rules = [presetRule('release-review')]
const policy = {scope: 's', complete: true, rules}
const logPolicy = {rules, complete: true}
const event = (step, seq) => ({id: seq + 1, stream: 's', step, seq})
const history = [event('review', 0), event('publish', 2)]
const header = 'case,activity,timestamp\n'
const flags = ['--format', 'csv', '--complete', '--preset', 'release-review']
function stream(events, config = policy) {
  return streamInspect({input: (async function* () {
    for (const item of events) yield Buffer.from(JSON.stringify(item) + '\n')
  })(), output: {write() {}}, policy: config})
}

test('mixed range record', async () => {
  await assert.rejects(stream([history[0], {...history[1], missing: [[1, 1]]}]), {code: 'ERR_INVALID_RECORD', line: 2})
})
test('empty log review', () => {
  assert.equal(runCli(flags, header).exitCode, 1)
})
test('report coverage wins', () => {
  const report = inspectWindow(history, policy, {missing: [[1, 1]]})
  assert.deepEqual(explainReport(report, policy, {missing: []}).coverage.missing, [[1, 1]])
})

test('serialized reports disclose snapshot gaps', async () => {
  const {createSnapshot, resumeInspect} = await import('../index.js')
  for (let index = 0; index < 12; index++) {
    const events = [event('review', index), event('publish', index + 4)]
    const report = JSON.parse(JSON.stringify(inspectWindow(events, policy)))
    delete report.historyFingerprint // Legacy JSON report.
    const missing = index % 3 ? [[index + 1, index + index % 3]] : []
    const {snapshot} = resumeInspect(createSnapshot(policy), events, policy, {missing})
    const result = explainReport(report, policy, {snapshot})
    assert.equal(result.checks[0].exhaustive, missing.length === 0)
    assert.deepEqual(result.coverage.missing, missing)
    assert.match(result.coverage.sentence, missing.length ? /1 missing range/ : /no missing ranges/)
  }
})

test('CSV pending lines follow resets rather than previous triggers', async () => {
  const {runInNewContext} = await import('node:vm')
  const flow = await import('../index.js')
  const source = read('demo/app.js')
  const submit = source.slice(source.indexOf("form.addEventListener('submit'"), source.indexOf("document.addEventListener('dragover'"))
  const fields = ['case', 'activity', 'timestamp']
  for (const [preset, rule] of Object.entries(flow.PRESETS)) {
    for (let index = 0; index < 24; index++) {
      const count = index % 3 + 1
      const triggers = index < 12 ? (index % 4 ? 1 : 0) : [200, 1, 2, 198, 199, 200, 201, 202, 210, 220, 250, 300][index - 12]
      const previous = Array.from({length: triggers}, (_, n) => `s,${rule.before},${10 + n}\n`).join('')
      const reset = index < 12 ? 14 : 314
      const csvText = header + previous + `s,${rule.reset},${reset}\n`.repeat(count) + `s,memo,${reset + 3 + index}`
      const locations = []
      runInNewContext(submit, {flow, csvText, fields, MAX_SHOWN: 200, plural: String,
        $: key => ({value: key === 'csv-preset' ? preset : key.slice(4)}),
        form: {addEventListener(name, callback) { callback({preventDefault() {}}) }},
        results: {replaceChildren() {}, focus() {}}, csvError(error) { throw error },
        h(tag, attrs, text, location) { if (tag === 'strong') locations.push(location) }})
      const lines = Array.from({length: count}, (_, offset) => offset + triggers + 2)
      const shown = Array.from({length: Math.min(triggers, 200)}, (_, n) => ` · Line ${n + 2}`)
      assert.deepEqual(locations, [...shown, ` · Line${count > 1 ? 's' : ''} ${lines.join(', ')}`])
    }
  }
})
test('conflicting witness', () => {
  const report = inspectWindow(history, policy)
  for (const events of [[event('edit', 0), history[1]], [{...history[0], seq: 3}, history[1]]])
    assert.throws(() => explainReport(report, policy, {events}), {code: 'ERR_INVALID_REPORT'})
})
test('pending peers', () => {
  const log = parseCsv(header + 's,review,1\ns,publish,2\ns,edit,3\ns,edit,3')
  const [item] = explainLog(inspectLog(log, logPolicy), log, logPolicy).cases[0].rules
  assert.equal(item.reset, null)
  assert.deepEqual(item.resolve[0], {action: 'add-order', ids: ['L4', 'L5']})
  assert.equal(item.exhaustive, false)
})
test('pending backfill', () => {
  const events = [history[0], event('publish', 1), event('note', 3)]
  const result = backfillInspect({events, missing: []}, [event('edit', 2)], policy)
  assert.deepEqual(result.summary.pendingChanges, [{rule: 'release-review', before: 'triggered', after: 'untriggered',
    reason: {cause: 'reset', step: 'edit', id: 3, seq: 2}}])
})
test('CSV byte ceiling', () => {
  const input = (header + 's,review,1\ns,publish,2\n').padEnd(1048576, '\n')
  assert.equal(runCli(flags, input).exitCode, 0)
  assert.equal(runCli(flags, input + '\n').exitCode, 2)
})
test('shared evaluation budget', () => {
  const require = Array.from({length: 50001}, (_, i) => 'step' + i)
  assert.throws(() => inspectCsv(header + 'a,publish,1\nb,publish,1', {rules: [{id: 'r', before: 'publish', require}]}),
    {code: 'ERR_EVALUATION_LIMIT'})
})
test('bounded check staging', async () => {
  const events = [{...history[0], id: 'x'.repeat(60000)}, ...Array.from({length: 300}, (_, i) => event('publish', i + 1))]
  for (const config of [policy, logPolicy]) await assert.rejects(stream(events, config), {code: 'ERR_OUTPUT_LIMIT'})
})
test('bounded tie expansion', () => {
  assert.throws(() => inspectCsv(header + 'a,review,1\n'.repeat(400) + 'a,publish,1\n'.repeat(400), logPolicy),
    {code: 'ERR_EVALUATION_LIMIT'})
})
test('header diagnostic', () => {
  assert.match(runCli(flags, 'case,activity\n').stderr, /line 1/)
})
test('XML literal characters', () => {
  for (const value of ['\0', '\ud800', '\ufffe', '<!--\x01-->', '<string value="\x0b"/>'])
    assert.throws(() => parseXes('<log>\r\n' + value + '</log>'), {code: 'ERR_MALFORMED_LOG', line: 2})
})
const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
test('CSV demo controls', () => {
  assert.ok(read('demo/index.html').includes('.csv'))
  assert.ok(read('demo/app.js').includes("addEventListener('drop'"))
})
test('stream benchmark counts', () => {
  const doc = read('docs/BENCHMARKS.md')
  for (const count of ['3,333,333', '3,330,000']) assert.ok(doc.includes(count))
})
test('installed CSV', () => assert.ok(JSON.parse(read('package.json')).files.includes('examples/release-log.csv')))
test('stream changelog', () => assert.ok(read('CHANGELOG.md').includes('flow-check-stream')))
test('portable renderer', () => assert.doesNotMatch(read('scripts/build-og.mjs'), /^\s*['"]\//m))

test('stream benchmark gate', async () => {
  const {verifyStreamRun} = await import('../scripts/stream-budget.mjs')
  const summary = {lines: 10000000, streams: 10000, events: 10000000, complete: true, untriggered: 10000,
    undetermined: 0, unverified: 0, incomplete: 0, replayed: 0, checks: {observed: 3330000, gap: 0, unknown: 0}}
  verifyStreamRun(summary, 10000, 262144)
  assert.throws(() => verifyStreamRun(summary, 10000, 262145), /RSS/)
  assert.throws(() => verifyStreamRun({...summary, checks: {...summary.checks, observed: 2500000}}, 10000, 1), /checks/)
})

test('CSV mapping and source lines', async () => {
  const {runInNewContext} = await import('node:vm')
  const context = {TextEncoder}
  runInNewContext(read('demo/vendor/open-flow-discovery.js'), context)
  const csv = '\ufeff"Action","Ticket, ID",When\na,s,1\npublish,s,2'
  const {headers, columns} = context.csvMapping(csv)
  assert.deepEqual(Array.from(headers), ['Action', 'Ticket, ID', 'When'])
  assert.deepEqual({...columns}, {case: 'Ticket, ID', activity: 'Action', timestamp: 'When'})
  const log = parseCsv(csv, {columns})
  const result = explainLog(inspectLog(log, {rules}), log, {rules})
  assert.equal(result.cases[0].checks[0].trigger.line, 3)
  assert.equal(result.cases[0].checks[0].status, 'unknown')
})

test('intervening reset contradicts evidence', () => {
  const report = inspectWindow(history, policy)
  assert.throws(() => explainReport(report, policy, {events: [...history, event('edit', 1)]}), {code: 'ERR_INVALID_REPORT'})
})
test('unrelated peers do not consume tie budget', () => {
  const input = header + 's,note,1\n'.repeat(500) + 's,edit,1\ns,review,2\n' + 's,publish,3\n'.repeat(300)
  assert.equal(inspectCsv(input, logPolicy).totals.observed, 300)
})

test('pending trigger peers preserve the explanation contract', () => {
  const log = parseCsv(header + 's,publish,2\ns,publish,2\ns,edit,3')
  const [item] = explainLog(inspectLog(log, logPolicy), log, logPolicy).cases[0].rules
  assert.equal(item.trigger, null)
  assert.equal(item.reset.line, 4)
  assert.equal(item.causes.length, item.resolve.length)
  assert.deepEqual(item.resolve[0], {action: 'add-order', ids: ['L2', 'L3']})
  assert.match(item.sentence, /L4/)
  assert.equal(item.exhaustive, false)
})

test('CSV drop and chooser render local findings', async () => {
  const {runInNewContext} = await import('node:vm')
  // Tiny DOM stand-in for the classic scripts. Layout and keyboard checks need a browser.
  class Element {
    children = []
    handlers = {}
    setAttribute(name, value) { this[name] = value }
    addEventListener(name, listener) { this.handlers[name] = listener }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.children = children }
    querySelector(selector) { return selector === 'span' ? new Element() : null }
    focus() { document.activeElement = this }
    toString() { return this.children.join(' ') }
  }
  const nodes = new Map()
  const get = id => nodes.get(id)
  for (const [, id] of read('demo/index.html').matchAll(/ id="([^"]+)"/g)) nodes.set(id, new Element())
  const document = Object.assign(new Element(), {body: new Element(), documentElement: {classList: {toggle() {}}},
    createElement: () => new Element(), createElementNS: () => new Element(), getElementById: get})
  const context = {document, TextEncoder, TextDecoder, location: {hash: '#empty'}, matchMedia: () => ({}), addEventListener() {}}
  for (const script of ['vendor/open-flow-discovery', 'app']) runInNewContext(read('demo/' + script + '.js'), context)
  const file = {name: 'log.csv', arrayBuffer: async () => new TextEncoder().encode(read('examples/release-log.csv'))}
  const preventDefault = () => {}
  const pendingLines = []
  for (let i = 0; i < 12; i++) {
    file.arrayBuffer = async () => new TextEncoder().encode(header + 's,note,1\n'.repeat(i) +
      's,edit,2\ns,edit,2\ns,note,10')
    get('file').handlers.change({target: {files: [file]}})
    await new Promise(resolve => setImmediate(resolve))
    get('csv-preset').value = 'release-review'
    get('csv-form').handlers.submit({preventDefault})
    pendingLines.push(String(get('csv-result')).match(/Lines? [0-9, ]+/)?.[0].trim())
  }
  assert.deepEqual(pendingLines, pendingLines.map((_, i) => 'Lines ' + (i + 2) + ', ' + (i + 3)))
  for (let i = 0; i < 12; i++) {
    file.arrayBuffer = async () => new TextEncoder().encode(header + 's,note,1\n'.repeat(i) +
      (i % 3 === 1 ? 's,note,2' : 's,review,2') + (i % 3 === 2 ? '\ns,note,3' : ''))
    get('file').handlers.change({target: {files: [file]}})
    await new Promise(resolve => setImmediate(resolve))
    get('csv-preset').value = 'release-review'
    get('csv-form').handlers.submit({preventDefault})
    assert.ok(String(get('csv-result')).includes('Line ' + (i + (i % 3 === 2 ? 3 : 2))))
  }
  for (let i = 0; i < 12; i++) {
    const method = i % 2 ? 'choose' : 'drop'
    file.arrayBuffer = async () => new TextEncoder().encode(read('examples/release-log.csv') + 'rel-104,publish,2026-01-05T11:01:00Z\n'.repeat(i))
    if (method === 'drop') document.handlers.drop({preventDefault, dataTransfer: {files: [file]}})
    else get('file').handlers.change({target: {files: [file]}})
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(document.activeElement, get('csv-case'))
    assert.equal(get('csv-preset').children.length, 3)
    get('csv-preset').value = 'release-review'
    get('csv-form').handlers.submit({preventDefault})
    assert.equal(document.activeElement, get('csv-result'))
    assert.doesNotMatch(String(get('csv-result')), /\bfalse\b/)
    assert.match(String(get('csv-result')), /Line 6.*missing "review" after "edit".*line 5/)
  }
})

test('tied witnesses match the supplied history', () => {
  for (let i = 1; i <= 12; i++) {
    const source = header + 's,review,1\n'.repeat(i) + 's,publish,1'
    const log = parseCsv(source)
    const report = inspectLog(log, logPolicy)
    assert.equal(explainLog(report, log, logPolicy).cases[0].checks[0].status, 'unknown')
    for (const changed of [source.replace('review', 'edit'), source.replace('publish,1', 'publish,2')])
      assert.throws(() => explainLog(JSON.parse(JSON.stringify(report)), parseCsv(changed), logPolicy),
        {code: 'ERR_INVALID_REPORT'})
  }
})

test('named witnesses retain identity and position', () => {
  for (let i = 0; i < 12; i++) {
    const events = [event('review', i), event('publish', i + 2)]
    const report = inspectWindow(events, policy)
    assert.equal(explainReport(report, policy, {events}).checks[0].status, 'observed')
    for (const change of [{id: 100 + i}, {seq: i + 1}, {step: 'edit'}])
      assert.throws(() => explainReport(report, policy, {events: [{...events[0], ...change}, events[1]]}),
        {code: 'ERR_INVALID_REPORT'})
  }
})

const sizes = [1, 3, 7, 100, 223, 224, 250, 300, 315, 316, 317, 320, 420]
function checkLimit(count, run) {
  if (count > 100000) assert.throws(run, {code: 'ERR_EVALUATION_LIMIT'})
  else assert.doesNotThrow(run)
}
test('stale witness budget', () => {
  for (const n of sizes) {
    const log = parseCsv(header + 's,review,1\n'.repeat(n) + 's,edit,2\n' + 's,publish,3\n'.repeat(n))
    const report = inspectLog(log, logPolicy)
    checkLimit(n * n, () => explainLog(report, log, logPolicy))
  }
})
test('reset conflict budget includes every with reference', () => {
  for (const n of sizes) {
    const require = Array.from({length: n}, (_, i) => 'step' + i)
    const text = header + require.map(step => 's,' + step + ',1\n').join('') + 's,edit,2\n'.repeat(n) + 's,publish,2'
    checkLimit((n + 1) ** 2, () => inspectCsv(text, {rules: [{id: 'r', before: 'publish', reset: 'edit', require}]}))
  }
})
test('reset peer budget counts witnesses once', () => {
  for (const n of sizes)
    checkLimit(n * n, () => inspectCsv(header + 's,edit,1\n'.repeat(n) + 's,publish,2\n'.repeat(n), logPolicy))
})

test('XML declaration grammar and placement', () => {
  const decl = '<?xml version="1.0"?>'
  for (const prefix of ['', '\ufeff', decl, '\ufeff' + decl, "<?xml version='1.0'?>", '<?xml version = "1.0"?>',
    '<?xml version="1.0" encoding="UTF-8"?>', '<?xml version="1.0" standalone="no"?>',
    '<?xml\nversion="1.0" standalone="yes" ?>', '<?xml version="1.0" encoding="utf-8" standalone="yes"?>'])
    assert.equal(parseXes(prefix + '<log/>').cases.length, 0)
  for (const prefix of ['<?xml bogus?>', '<??>', '<?pi!?>', ' ' + decl, decl + decl, '<?XML version="1.0"?>',
    '<?xml version=1.0?>', '<?xml version="2.0"?>', '<?xml encoding="utf-8"?>', '<?xml version="1.0" standalone="true"?>',
    '<?xml version="1.0" encoding="1"?>', '<?xml version="1.0"version="1.0"?>'])
    assert.throws(() => parseXes(prefix + '<log/>'), {code: 'ERR_MALFORMED_LOG'})
  assert.throws(() => parseXes('<log>' + decl + '</log>'), {code: 'ERR_MALFORMED_LOG'})
})

test('CSV guesses rank exact headers and abstain on ties', async () => {
  const {csvMapping} = await import('../demo/csv-mapping.js')
  for (const [key, a, b] of [['case', 'Order', 'Ticket'], ['activity', 'Action', 'Step'], ['timestamp', 'Time', 'Date']]) {
    for (const pair of [[a, b], [b, a]]) {
      for (const name of [key.toUpperCase(), key[0].toUpperCase() + key.slice(1)])
        assert.equal(csvMapping([pair[0], name, pair[1]].join(',')).columns[key], name)
      assert.equal(csvMapping(pair.join(',')).columns[key], undefined)
      for (let i = 0; i <= 2; i++)
        assert.equal(csvMapping(pair.toSpliced(i, 0, key).join(',')).columns[key], key)
    }
  }
})
test('CSV guesses prefer a named case column to a position called Order', async () => {
  const {csvMapping} = await import('../demo/csv-mapping.js')
  for (const [header, want] of [['Order,Invoice.id,Activity', 'Invoice.id'], ['Release ID,Order,Activity', 'Release ID'],
    ['Order,case:concept:name,Event ID,Activity', 'case:concept:name'], ['Order,Event ID,Activity', 'Order'], ['Order,Event.ID,Activity', 'Order'], ['Order,Activity', 'Order']]) {
    assert.equal(csvMapping(header).columns.case, want, header)
  }
})
test('header diagnostics use the first nonempty line', () => {
  for (let i = 0; i < 12; i++)
    assert.throws(() => parseCsv('\n'.repeat(i) + 'case,activity'), {code: 'ERR_UNKNOWN_COLUMN', line: i + 1})
  assert.match(read('README.md'), /ERR_UNKNOWN_COLUMN. at the header line/)
})

test('ties and stale witnesses share one budget across cases', () => {
  const base = header + 'a,edit,1\n'.repeat(250) + 'a,publish,2\n'.repeat(200) +
    'b,review,1\n'.repeat(250) + 'b,edit,2\n' + 'b,publish,3\n'.repeat(200)
  for (let extra = 0; extra < 10; extra++) {
    const log = parseCsv(base + (extra ? 'c,review,1\n'.repeat(extra) + 'c,edit,2\nc,publish,3' : ''))
    const report = inspectLog(log, logPolicy)
    checkLimit(100000 + extra, () => explainLog(report, log, logPolicy))
  }
})

test('snapshot budget precedes serialization', async () => {
  const stringify = JSON.stringify
  let expanded = false
  JSON.stringify = function (value, ...args) {
    if (value?.format === 'open-flow-discovery/snapshot' && value.rules?.length > 1100 && value.lastSeq !== null) {
      expanded = true
      throw new Error('oversized serialization')
    }
    return stringify(value, ...args)
  }
  try {
    for (const config of [policy, logPolicy]) for (const count of [1, 2, 7, 18, 1200, 9000]) {
      const rules = Array.from({length: count}, (_, i) => ({...config.rules[0], id: 'rule' + i}))
      const result = stream([{...history[0], id: 'x'.repeat(60000)}], {...config, rules})
      if (count < 1100) assert.equal((await result).summary.events, 1)
      else await assert.rejects(result, {code: 'ERR_LOG_LIMIT'})
    }
    assert.equal(expanded, false)
  } finally { JSON.stringify = stringify }
})

for (const source of ['snapshot', 'events']) test('report history matches ' + source, async () => {
  const {PRESETS, createSnapshot, resumeInspect, inspect} = await import('../index.js')
  for (const rule of Object.values(PRESETS)) for (let i = 0; i < 4; i++) {
    const config = {...policy, rules: [rule]}
    const rows = [event(rule.require[0], i), event(rule.before, i + 2), event(rule.reset, i + 3)]
    const context = events => source === 'events' ? {events} :
      {snapshot: resumeInspect(createSnapshot(config), events, config).snapshot}
    for (const report of [inspectWindow(rows, config), inspect(rows, config)]) {
      assert.equal(explainReport(report, config, context(rows)).checks[0].status, 'observed')
      for (const changed of [rows.map(e => ({...e, seq: e.seq + 1})), [...rows, event(rule.before, i + 4)],
        [...rows, event('note', i + 5)], rows.slice(0, 2)])
        assert.throws(() => explainReport(report, config, context(changed)),
          {code: 'ERR_INVALID_REPORT', message: /new report/})
      const old = JSON.parse(JSON.stringify(report))
      delete old.historyFingerprint
      const result = explainReport(old, config, context(rows))
      assert.deepEqual(result, explainReport(report, config, context(rows)))
    }
  }
})

test('XML processing instruction targets and data', () => {
  for (const target of ['pi', 'export', 'xml-stylesheet', 'a:b', 'É', '名前', 'a.b', 'a1', '_', 'a-b', '𐀀', 'a·'])
    for (const data of ['', ' ok', '\nvalue=">"'])
      assert.equal(parseXes(`<?${target}${data}?><log><?${target}?></log><?${target}?>`).cases.length, 0)
  for (const invalid of ['<?', '<?a', '<?a!?>', '<?9?>', '<? a?>', '<?a=?>', '<?a/?>', '<?×?>', '<?a\u00a0?>', '<?a?><??>'])
    assert.throws(() => parseXes(invalid + '<log/>'), {code: 'ERR_MALFORMED_LOG'})
})
test('XML name and whitespace ranges', () => {
  for (const c of ['×','÷','\u0300','\u037e','\u2000','\u203f','\u2054','\u2ff0','\u3000','\ufdd0','\ufffe','\u{f0000}'])
    assert.throws(() => parseXes(`<log ${c}="1"/>`), {code: 'ERR_MALFORMED_LOG'})
  for (const c of ['\u00a0','\u1680','\u2000','\u2002','\u2003','\u2007','\u2028','\u2029','\u202f','\u205f','\u3000','\ufeff'])
    assert.throws(() => parseXes('<log/>' + c), {code: 'ERR_MALFORMED_LOG'})
  for (const c of ['À','Ø','ø','\u0370','\u037f','\u200c','\u2070','\u3001','\uf900','\ufdf0','𐀀','\u{effff}'])
    assert.equal(parseXes(`<log ${c}́‿="1"/> \t\r\n`).cases.length, 0)
})
test('benchmark exit reason', async () => {
  const {verifyStreamRun} = await import('../scripts/stream-budget.mjs')
  for (const streams of [1, 10000]) {
    const summary = {lines: 10000000, streams, events: 10000000, complete: true, untriggered: streams,
      undetermined: 0, unverified: 0, incomplete: 0, replayed: 0,
      checks: {observed: streams === 1 ? 3333333 : 3330000, gap: 0, unknown: 0}}
    verifyStreamRun(summary, streams, 1)
    for (const [key, value] of Object.entries({events: 0, complete: false, untriggered: 0, undetermined: 1,
      unverified: 1, incomplete: streams, replayed: 1})) assert.throws(() => verifyStreamRun({...summary, [key]: value}, streams, 1))
  }
})

test('snapshot copies agree on every event position', async () => {
  const {createSnapshot, resumeInspect, explainCheck} = await import('../index.js')
  for (let i = 0; i < 12; i++) {
    const rows = [event('review', i), event('publish', i + 2)]
    const report = inspectWindow(rows, policy)
    const {snapshot} = resumeInspect(createSnapshot(policy), rows, policy)
    const copy = JSON.parse(JSON.stringify(snapshot))
    assert.equal(explainReport(report, policy, {snapshot: copy}).checks[0].status, 'observed')
    copy.identity.entries[0][0]++
    assert.throws(() => explainReport(report, policy, {snapshot: copy}), {code: 'ERR_INVALID_REPORT', message: /new report/})
    const shifted = resumeInspect(createSnapshot(policy), rows.map(e => ({...e, seq: e.seq + 1})), policy)
    assert.throws(() => explainCheck(report.checks[0], policy, {snapshot: shifted.snapshot}), {code: 'ERR_INVALID_REPORT'})
  }
})

test('snapshot gaps constrain explanations', async () => {
  const {createSnapshot, resumeInspect, explainCheck} = await import('../index.js')
  const outcomes = []
  for (let i = 0; i < 12; i++) {
    const events = [event('review', i), event('publish', i + 2)]
    const report = inspectWindow(events, policy)
    const {snapshot, report: matching} = resumeInspect(createSnapshot(policy), events, policy,
      {missing: [[i + 1, i + 1]]})
    assert.equal(explainReport(report, policy, {events}).checks[0].exhaustive, true)
    const clean = resumeInspect(createSnapshot(policy), events, policy).snapshot
    assert.equal(explainReport(report, policy, {snapshot: clean}).checks[0].exhaustive, true)
    let code = null
    try { explainReport(report, policy, {snapshot}) } catch (error) {
      assert.match(error.message, /new report/)
      code = error.code
    }
    outcomes.push([code, explainReport(matching, policy, {snapshot, events}).checks[0].exhaustive,
      explainCheck(matching.checks[0], policy, {snapshot, events, missing: snapshot.coverage.missing}).exhaustive])
  }
  assert.deepEqual(outcomes, outcomes.map(() => ['ERR_INVALID_REPORT', false, false]))
})

test('JSON preserves report fingerprints without extending saved snapshots', async () => {
  const {createSnapshot, resumeInspect} = await import('../index.js')
  const copy = value => JSON.parse(JSON.stringify(value))
  for (let i = 0; i < 12; i++) {
    const events = Array.from({length: i + 1}, (_, seq) => event('note', seq))
    events.push(event('review', i + 1), event('publish', i + 2))
    const start = createSnapshot(policy, {maxIdentityEntries: [1, 0, 2, 32][i % 4]})
    const {report, snapshot} = resumeInspect(start, events, policy)
    const saved = copy(snapshot)
    assert.equal(explainReport(report, policy, {events, snapshot: saved}).checks[0].status, 'observed')
    assert.equal(copy(report).historyFingerprint.count, events.length)
    assert.equal(Object.hasOwn(saved, 'historyFingerprint'), false)
    assert.deepEqual(copy(report).historyFingerprint, inspectWindow(events, policy).historyFingerprint)
    const prefix = resumeInspect(start, events.slice(0, -1), policy)
    const resumed = resumeInspect(copy(prefix.snapshot), events.slice(-1), policy)
    assert.deepEqual(resumed.snapshot, saved)
    const changed = [{...events[0], step: 'other'}, ...events.slice(1)]
    assert.throws(() => explainReport(copy(report), policy, {events: changed}), {code: 'ERR_INVALID_REPORT'})
    assert.deepEqual(resumed.report.historyFingerprint,
      prefix.snapshot.identity.forgotten === null ? report.historyFingerprint : undefined)
    const item = explainReport(report, policy, {snapshot: saved}).checks[0]
    assert.equal(item.status, 'observed')
    assert.equal(item.exhaustive, true)
  }
})

test('legacy reports use available witnesses without a history comparison', async () => {
  const {createSnapshot, resumeInspect} = await import('../index.js')
  for (let i = 0; i < 12; i++) {
    const events = [event('note', i), event('review', i + 1), event('publish', i + 2)]
    const {snapshot, report} = resumeInspect(createSnapshot(policy), events, policy)
    const {historyFingerprint, ...legacy} = report
    const changed = [{...events[0], step: 'memo'}, ...events.slice(1)]
    const expected = explainReport(report, policy, {events, snapshot})
    assert.equal(expected.checks[0].exhaustive, true)
    assert.deepEqual(explainReport(legacy, policy, {events: changed, snapshot}), expected)
    assert.throws(() => explainReport(report, policy, {events: changed, snapshot}), {code: 'ERR_INVALID_REPORT'})
    const copy = JSON.parse(JSON.stringify(snapshot))
    copy.identity.entries[0][2] = 'memo'
    assert.throws(() => explainReport(report, policy, {snapshot: copy}), {code: 'ERR_INVALID_REPORT'})
  }
})

test('legacy log cases without fingerprints remain explainable', async () => {
  const {PRESETS} = await import('../index.js')
  for (const rule of Object.values(PRESETS)) for (let i = 1; i <= 4; i++) {
    const log = parseCsv(header + `s,${rule.require[0]},${i}\ns,${rule.before},${2 * i}\ns,${rule.reset},${3 * i}`)
    const config = {...logPolicy, rules: [rule]}
    const report = JSON.parse(JSON.stringify(inspectLog(log, config)))
    const [current] = explainLog(report, log, config).cases
    delete report.cases[0].report.historyFingerprint
    const [legacy] = explainLog(report, log, config).cases
    assert.deepEqual(legacy, current)
  }
})

test('CSV case identifiers take priority over event order', async () => {
  const {csvMapping} = await import('../demo/csv-mapping.js')
  for (const id of ['Release ID', 'Batch_ID', 'RunId', 'Project-id', 'Document ID', 'ID', 'Task ID',
    'Process ID', 'Ticket ID', 'Order ID', 'Case ID', 'Case']) {
    const labels = [['Activity', 'Timestamp'], ['Step', 'Time'], ['event', 'date'], ['Action', 'When'], ['ACTIVITY', 'TIMESTAMP']]
    for (const [activity, timestamp] of labels) for (const reversed of [false, true]) {
      const row = (key, order, step, time) => [...(reversed ? [order, key] : [key, order]), step, time].join(',')
      const csv = [row(id, 'Order', activity, timestamp), row('a', 1, 'review', 1),
        row('a', 2, 'publish', 2), row('b', 1, 'edit', 3), row('b', 2, 'publish', 4)].join('\n')
      const {columns} = csvMapping(csv)
      assert.equal(columns.case, id)
      const result = inspectLog(parseCsv(csv, {columns}), logPolicy)
      assert.deepEqual(result.cases.map(c => c.report.checks[0].status), ['observed', 'gap'])
    }
  }
  assert.equal(csvMapping('Order,Activity,Timestamp').columns.case, 'Order')
  assert.equal(csvMapping('Order,Release ID,Run ID').columns.case, undefined)
})
