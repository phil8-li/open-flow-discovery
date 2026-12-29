import test from 'node:test'
import assert from 'node:assert/strict'
import * as flow from '../index.js'
import {rng, pick, POLICIES} from './support/random.js'
import {deepFrozenCopy} from './support/fixtures.js'
import {causalTruth, pathTruth, ref} from './support/causes.js'
import {asRanges} from './support/reverse.js'
import {spawnCli} from './support/cli.js'

const event = (step, seq, id = seq + 1) => ({stream: 's', id, step, seq})
const release = {id: 'release', before: 'deploy', require: ['review'], reset: 'edit'}
const shared = {scope: 's', complete: true, rules: [
  {...release, reset: ['edit', 'change'], require: ['test', 'review']},
  {id: 'once', before: 'deploy', require: ['review']},
  {id: 'audit', before: 'change', require: ['test'], reset: 'deploy'}]}

const formatToken = value => typeof value === 'number' ? String(value) :
  JSON.stringify(value).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))

function causeTokens(causes) {
  const tokens = []
  for (const c of causes ?? []) {
    for (const step of c.steps ?? []) tokens.push(step)
    if (c.step) tokens.push(c.step)
    if (c.reset) {
      if (c.reset.step !== null) tokens.push(c.reset.step)
      tokens.push(c.reset.id)
    }
    if (c.trigger) {
      if (c.trigger.step !== null) tokens.push(c.trigger.step)
      tokens.push(c.trigger.id)
    }
    for (const s of c.stale ?? []) { tokens.push(s.step); tokens.push(s.id) }
    for (const u of c.unverified ?? []) { tokens.push(u.step); tokens.push(u.id) }
    for (const t of c.tied ?? []) {
      tokens.push(t.step)
      for (const id of t.ids) tokens.push(id)
      for (const id of t.with) tokens.push(id)
    }
  }
  return tokens
}

// Compare *every* structured field and every item, including the absence of any extra item.
// Human phrasing is flexible but must identify the same occurrence on one safe line.
function machine(value) {
  if (!value || typeof value !== 'object') return value
  assert(Object.isFrozen(value))
  if (Array.isArray(value)) return value.map(machine)
  const {sentence, ...fields} = value
  if (value.kind || 'compacted' in value) {
    assert.equal(typeof sentence, 'string')
    assert.match(sentence, /^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+\.$/u)
    const lower = sentence.toLowerCase()
    const has = token => lower.includes(formatToken(token).toLowerCase())
    if (value.trigger) {
      if (value.trigger.step !== null) assert(has(value.trigger.step), sentence)
      assert(has(value.trigger.id), sentence)
    }
    for (const token of causeTokens(value.causes)) assert(has(token), `${sentence} (missing ${formatToken(token)})`)
  } else assert.equal(sentence, undefined)
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, machine(v)]))
}

function checkAttributions(report, policy, context, truth, label) {
  const explained = flow.explainReport(report, policy, context)
  assert.deepEqual(machine(explained), truth, label)
  for (let i = 0; i < truth.checks.length; i++) {
    const options = {...context, missing: truth.coverage.missing}
    assert.deepEqual(machine(flow.explainCheck(report.checks[i], policy, options)), truth.checks[i], label)
  }
}

test('causal oracle: 1,000 windows, full occurrence and pending witnesses, every resolution and path finding', () => {
  const random = rng(8821)
  const statuses = new Set()
  const reasons = new Set()
  const kinds = new Set()
  let stale = 0
  let several = 0
  for (let round = 0; round < 1000; round++) {
    const policy = {...pick(random, [shared, shared, ...POLICIES]), complete: random() > 0.25}
    const events = []
    const gaps = []
    for (let seq = 0; seq < 13; seq++) {
      const step = pick(random, ['edit', 'change', 'review', 'test', 'deploy', 'deploy', 'note', null, null])
      if (step === null) gaps.push(seq)
      else events.push(event(step, seq, seq % 2 ? String(seq) : seq + 1))
    }
    const missing = asRanges(gaps)
    const truth = causalTruth(events, policy, missing)
    const input = deepFrozenCopy([...events].reverse())
    const report = flow.inspectWindow(input, policy, {missing})
    checkAttributions(report, policy, {events: input}, truth, `window ${round}`)
    for (const item of [...truth.checks, ...truth.rules]) {
      statuses.add(item.status)
      for (const cause of item.causes) {
        reasons.add(cause.cause)
        if (cause.stale?.length) stale++
        if (cause.ranges?.length > 1) several++
      }
    }
    const expected = ['edit', 'review', 'test', 'deploy', 'archive']
    const path = events.map(e => e.step)
    const pathReport = flow.discover(input, {scope: 's', expected, complete: policy.complete})
    const findings = pathTruth(path, expected, policy.complete)
    assert.deepEqual(machine(flow.explainDiscover(pathReport, {expected})), findings, `path ${round}`)
    for (const item of findings.findings) kinds.add(item.kind)
  }
  assert.deepEqual(statuses, new Set(['observed', 'gap', 'unknown', 'untriggered', 'undetermined']))
  assert.deepEqual(reasons, new Set(['missing-evidence', 'missing-range', 'completeness-unknown', 'no-trigger', 'reset-after-trigger']))
  assert.deepEqual(kinds, new Set(['repeat', 'unexpected', 'backtrack', 'unobserved', 'coverage_unknown']))
  assert(stale > 50 && several > 50)
})

test('causal oracle: 1,000 identity horizons including simultaneous hidden, incomplete and unverified causes', () => {
  const random = rng(97153)
  const roles = new Set()
  let combined = 0
  for (let round = 0; round < 1000; round++) {
    const policy = {...shared, complete: random() > 0.3}
    // The sole forgotten id is 1000. In the next single delivery numbers below it are in doubt;
    // higher numbers are provably new. Never read the implementation's verification flags as truth.
    const prefix = [event('note', 0, 1000), event('note', 1, 2000)]
    const first = flow.resumeInspect(flow.createSnapshot(policy, {maxIdentityEntries: 0}), prefix, policy)
    const suffix = []
    const gaps = []
    for (let seq = 2; seq < 11; seq++) {
      const step = pick(random, ['edit', 'change', 'review', 'test', 'deploy', 'deploy', null])
      if (!step) gaps.push(seq)
      else suffix.push(event(step, seq, random() < 0.5 ? seq : 3000 + seq))
    }
    const missing = asRanges(gaps)
    const events = [...prefix, ...suffix]
    const truth = causalTruth(events.map(e => ({...e, doubt: e.id < 1000})), policy, missing)
    const {report, snapshot} = flow.resumeInspect(first.snapshot, suffix, policy, {missing})
    if (missing.length) {
      for (const item of [...truth.checks, ...truth.rules]) item.exhaustive = false
    }
    checkAttributions(report, policy, {events, snapshot}, truth, `identity ${round}`)
    for (const item of truth.checks) {
      const cause = item.causes.find(c => c.cause === 'identity-horizon')
      if (!cause) continue
      for (const witness of cause.unverified) roles.add(witness.role)
      if (!policy.complete && item.causes.some(c => c.cause === 'missing-range')) combined++
    }
  }
  assert.deepEqual(roles, new Set(['reset', 'trigger', 'evidence']))
  assert(combined > 50)
})

// Templates describe genuinely ambiguous pairs. Vary file order, prior cycles and completeness;
// ids/lines are assigned by us, not copied from a parser or report.
function tiedCase(random) {
  const rows = []
  const group = (...steps) => {
    const seq = rows.length ? rows.at(-1).seq + 1 : 0
    const add = step => {
      const line = rows.length + 2
      const row = {...event(step, seq, `L${line}`), line}
      rows.push(row)
      return row
    }
    if (random() < 0.5) return steps.map(add)
    return steps.reverse().map(add).reverse()
  }
  for (let i = 0, n = Math.floor(random() * 4); i < n; i++) group(pick(random, ['note', 'review', 'edit']))
  const [base] = group('edit')
  const complete = random() < 0.5
  const policy = {rules: [release], complete}
  const tied = []
  const tie = (role, step, candidates, conflict, others) => tied.push({role, step,
    ids: candidates.map(e => e.id), conflict, with: others.map(e => e.id)})
  let reset = ref(base)
  let trigger
  let pending = false
  const type = pick(random, ['trigger', 'peer', 'reset', 'reset-trigger'])
  if (type === 'trigger') {
    const [e, t] = group('review', 'deploy')
    trigger = ref(t)
    tie('evidence', 'review', [e], type, [t])
  } else if (type === 'peer') {
    group('review', 'review')
    tie('evidence', 'review', rows.slice(-2), type, [])
    trigger = ref(group('deploy')[0])
  } else if (type === 'reset') {
    const [e, r] = group('review', 'edit')
    reset = ref(r)
    tie('evidence', 'review', [e], type, [r])
    trigger = ref(group('deploy')[0])
  } else {
    const [e] = group('review')
    const [r, t] = group('edit', 'deploy')
    trigger = ref(t)
    reset = null
    pending = true
    tie('reset', 'edit', [r], 'trigger', [t])
    tie('evidence', 'review', [e], type, [r])
  }
  const causes = complete ? [] : [{cause: 'completeness-unknown'}]
  const resolve = complete ? [] : [{action: 'attest-complete'}]
  causes.push({cause: 'ambiguous-order', tied})
  resolve.push({action: 'add-order', ids: [...tied[0].ids, ...tied[0].with]})
  const check = {kind: 'check', rule: 'release', trigger, reset, status: 'unknown', recorded: null,
    evidence: [], causes, resolve, exhaustive: true}
  const rule = {kind: 'rule', rule: 'release', trigger, reset: null, status: 'undetermined', exhaustive: true,
    causes: [{cause: 'ambiguous-order', tied: [tied[0]]}], resolve: [resolve.at(-1)]}
  const expected = {cases: [{stream: 's', summary: {observed: 0, gap: 0, unknown: 1, untriggered: 0, undetermined: +pending},
    checks: [check], rules: pending ? [rule] : [], coverage: {complete, missing: [], compacted: null}}]}
  const csv = ['case,activity,timestamp', ...rows.map(row => `s,${row.step},${row.seq}`)].join('\n')
  return {expected, csv, policy, type}
}

test('causal oracle: 1,000 timestamp ties resolve the exact conflicting records, never a bystander', () => {
  const random = rng(39172)
  const covered = new Set()
  for (let round = 0; round < 1000; round++) {
    const {expected, csv, policy, type} = tiedCase(random)
    const log = flow.parseCsv(csv)
    const report = flow.inspectLog(log, policy)
    assert.deepEqual(machine(flow.explainLog(report, log, policy)), expected, `tie ${round}: ${type}`)
    covered.add(type)
  }
  assert.equal(covered.size, 4)
})

test('explain: partial context and compacted coverage must not claim exhaustive evidence', () => {
  const policy = {scope: 's', complete: true, rules: [release]}
  const events = ['review', 'edit', null, 'note', null, 'deploy'].flatMap((s, i) => s ? [event(s, i)] : [])
  const missing = [[2, 2], [4, 4]]
  const window = flow.inspectWindow(events, policy, {missing})
  const partial = flow.explainCheck(window.checks[0], policy)
  assert.equal(partial.exhaustive, false)
  assert.deepEqual(partial.trigger, {step: 'deploy', id: 6, seq: null})
  assert.equal(partial.causes[0].stale, null)
  assert.deepEqual(partial.causes[1], {cause: 'missing-range', ranges: [[4, 4]]})
  const {report, snapshot} = flow.resumeInspect(flow.createSnapshot(policy, {maxRanges: 1}), events, policy, {missing})
  const compacted = flow.explainReport(report, policy, {events, snapshot})
  assert.equal(compacted.checks[0].exhaustive, false)
  assert.deepEqual(compacted.coverage.compacted, report.coverage.compacted)
  const pending = flow.explainReport(flow.inspect([], policy), policy).rules[0]
  assert.equal(pending.exhaustive, false)
  assert.deepEqual(pending.causes, [{cause: 'pending'}])
  // Multi-reset check without events or snapshot cannot identify which reset step fired.
  const multi = {scope: 's', complete: true, rules: [{...release, reset: ['edit', 'reopen']}]}
  const multiReport = flow.inspect([event('reopen', 0), event('deploy', 1)], multi)
  const multiNoCtx = machine(flow.explainReport(multiReport, multi))
  assert.deepEqual(multiNoCtx.checks[0].reset, {step: null, id: 1, seq: null})
  assert.equal(multiNoCtx.checks[0].exhaustive, false)
  assert.deepEqual(multiNoCtx.coverage, {complete: true, missing: [], compacted: null})
  // Even an earlier compacted gap prevents an exhaustive snapshot explanation.
  const earlyEvents = [null, 'edit', 'review', null, 'deploy'].flatMap((s, i) => s ? [event(s, i)] : [])
  const early = flow.resumeInspect(flow.createSnapshot(policy, {maxRanges: 1}), earlyEvents, policy, {missing: [[0, 0], [3, 3]]})
  assert.equal(flow.explainReport(early.report, policy, {events: earlyEvents}).checks[0].exhaustive, true)
  assert.equal(flow.explainReport(early.report, policy, {events: earlyEvents, snapshot: early.snapshot}).checks[0].exhaustive, false)
})

test('explain: pinned spec examples, tied stale log evidence, and XES/OCEL logs', () => {
  const pub = {scope: 'doc', complete: true, rules: [{id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit'}]}
  const ex1Events = [
    {stream: 'doc', id: 1, step: 'review', seq: 0},
    {stream: 'doc', id: 2, step: 'publish', seq: 1},
    {stream: 'doc', id: 3, step: 'edit', seq: 2},
    {stream: 'doc', id: 4, step: 'publish', seq: 3},
    {stream: 'doc', id: 7, step: 'publish', seq: 6},
  ]
  const ex1Report = flow.inspectWindow(ex1Events, pub, {missing: [[4, 5]]})
  assert.deepEqual(machine(flow.explainReport(ex1Report, pub, {events: ex1Events}).checks[2]), {
    kind: 'check', rule: 'publish-check',
    trigger: {step: 'publish', id: 7, seq: 6},
    reset: {step: 'edit', id: 3, seq: 2},
    evidence: [], status: 'unknown', recorded: 'gap',
    causes: [
      {cause: 'missing-evidence', steps: ['review'], reset: {step: 'edit', id: 3, seq: 2}, stale: [{step: 'review', id: 1, seq: 0}]},
      {cause: 'missing-range', ranges: [[4, 5]]},
    ],
    resolve: [
      {action: 'add-record', steps: ['review'], after: {step: 'edit', id: 3, seq: 2}, before: {step: 'publish', id: 7, seq: 6}},
      {action: 'add-events', ranges: [[4, 5]], steps: ['edit', 'review']},
    ],
    exhaustive: true,
  })
  const ex2Policy = {rules: [flow.presetRule('release-review')]}
  const ex2Log = flow.parseCsv('case,activity,timestamp\nr1,review,1\nr1,publish,1\n')
  const ex2Check = machine(flow.explainLog(flow.inspectLog(ex2Log, ex2Policy), ex2Log, ex2Policy).cases[0].checks[0])
  assert.deepEqual(ex2Check.causes.map(c => c.cause), ['completeness-unknown', 'ambiguous-order'])
  assert.deepEqual(ex2Check.resolve[1], {action: 'add-order', ids: ['L2', 'L3']})
  // Tied stale evidence in a log lists every event of the step in its latest earlier group.
  const staleLog = flow.parseCsv('case,activity,timestamp\nc1,review,1\nc1,review,1\nc1,edit,2\nc1,publish,3\n')
  const stalePolicy = {rules: [flow.presetRule('release-review')], complete: true}
  const staleCheck = machine(flow.explainLog(flow.inspectLog(staleLog, stalePolicy), staleLog, stalePolicy).cases[0].checks[0])
  assert.deepEqual(staleCheck.causes[0].stale, [
    {step: 'review', id: 'L2', seq: 0, line: 2},
    {step: 'review', id: 'L3', seq: 0, line: 3},
  ])
})

test('explain: quote control characters in sentences, distinguish typed ids and never copy metadata', () => {
  const step = 'review\n"\\\u007f\u009f\u2028\u2029\u202a\u202e\u2066\u2069'
  const policy = {scope: 's', complete: true, rules: [{...release, require: [step]}]}
  const events = [{...event(step, 0, '1'), note: 'EXCLUDE'}, event('edit', 1, 2), event('deploy', 2, 1)]
  const report = flow.inspectWindow(events, policy)
  const result = flow.explainReport(report, policy, {events})
  assert.deepEqual(machine(result), causalTruth(events, policy, []))
  const sentence = result.checks[0].sentence
  assert(sentence.includes('"1"') && sentence.includes('"edit"') && sentence.includes('"deploy"'), sentence)
  assert.match(sentence, /\\u202e/i)
  assert(!JSON.stringify(result).includes('EXCLUDE'))
})

test('explain: validates inputs, isolates polluted prototypes and never leaks hostile getter text', () => {
  const policy = {scope: 's', complete: true, rules: [release]}
  const report = flow.inspectWindow([event('deploy', 0)], policy)
  assert.throws(() => flow.explainReport(report, {...policy, rules: []}), {name: 'FlowError'})
  assert.throws(() => flow.explainReport(report, policy, {extra: 1}), {message: 'invalid options'})
  assert.throws(() => flow.explainCheck(report.checks[0], policy, {extra: 1}), {message: 'invalid options'})
  assert.throws(() => flow.explainLog(flow.inspectLog(flow.parseCsv('case,activity,timestamp\nc,publish,1\n'),
    {rules: [flow.presetRule('release-review')]}), flow.parseCsv('case,activity,timestamp\nc,publish,1\n'),
  {scope: 'c', rules: [flow.presetRule('release-review')]}), {message: 'invalid policy'})
  assert.throws(() => flow.explainDiscover({path: [], complete: true, findings: []}, {expected: []}), {message: 'invalid plan'})
  const S = 'SECRET-explain'
  const hostile = Object.defineProperty({}, 'events', {get() { throw new Error(S) }})
  assert.throws(() => flow.explainReport(report, policy, hostile), e => e instanceof flow.FlowError && !e.message.includes(S))
  Object.defineProperty(Object.prototype, 'missing', {value: [[9, 9]], configurable: true, writable: true})
  try {
    assert.deepEqual(machine(flow.explainReport(flow.inspect([event('deploy', 0)], policy), policy)).coverage.missing, [])
  } finally {
    delete Object.prototype.missing
  }
})

test('CLI --explain wraps JSON, CSV, XES and OCEL reports, preserving stdout report and exit code', () => {
  const policy = {scope: 's', complete: true, rules: [release]}
  const events = [event('deploy', 0)]
  const xes = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<log xes.version="1.0">',
    '  <trace>',
    '    <string key="concept:name" value="t1"/>',
    '    <event><string key="concept:name" value="publish"/><date key="time:timestamp" value="2026-01-05T10:00:00Z"/></event>',
    '  </trace>',
    '</log>',
  ].join('\n')
  const ocel = JSON.stringify({
    objectTypes: [{name: 'release', attributes: []}],
    eventTypes: [{name: 'publish', attributes: []}],
    objects: [{id: 'o1', type: 'release', attributes: []}],
    events: [{id: 'ev1', type: 'publish', time: '2026-01-05T10:00:00Z', attributes: [], relationships: [{objectId: 'o1', qualifier: 'target'}]}],
  }, null, 2)
  for (const [flags, data, step, id, isLog] of [
    [[], JSON.stringify({events, policy}), 'deploy', 1, false],
    [[], JSON.stringify({events: [event('deploy', 1)], policy, missing: [[0, 0]]}), 'deploy', 2, false],
    [['--format', 'json'], JSON.stringify({events, policy}), 'deploy', 1, false],
    [['--format', 'csv', '--preset', 'release-review'], 'case,activity,timestamp\ns,publish,1\n', 'publish', 'L2', true],
    [['--format', 'xes', '--preset', 'release-review'], xes, 'publish', 'E1', true],
    [['--format', 'ocel', '--preset', 'release-review'], ocel, 'publish', 'ev1', true],
  ]) {
    const plain = spawnCli(flags, data)
    const explained = spawnCli([...flags, '--explain'], data)
    assert.equal(plain.status, 1, flags.join(' '))
    assert.equal(explained.status, 1, flags.join(' '))
    assert.equal(explained.stderr, plain.stderr, flags.join(' '))
    const {report, explanation} = JSON.parse(explained.stdout)
    assert.equal(JSON.stringify(report, null, 2) + '\n', plain.stdout, flags.join(' '))
    const check = (isLog ? explanation.cases[0] : explanation).checks[0]
    assert.deepEqual([check.trigger.step, check.trigger.id, check.resolve[0].steps], [step, id, ['review']], flags.join(' '))
    if (isLog) assert.equal(typeof check.trigger.line, 'number')
  }
})

test('explain: undetermined identity-horizon without snapshot, explainCheck compacted snapshot, and report guards', () => {
  const policy = {scope: 's', complete: true, rules: [release]}
  const prefix = [event('note', 0, 1000), event('note', 1, 2000)]
  const first = flow.resumeInspect(flow.createSnapshot(policy, {maxIdentityEntries: 0}), prefix, policy)
  // Repro A: unverified trigger without snapshot falls back to pending, never empty causes or "; .".
  const suffixA = [event('review', 2, 3000), event('deploy', 3, 5)]
  const resA = flow.resumeInspect(first.snapshot, suffixA, policy)
  assert.deepEqual(resA.report.undetermined, ['release'])
  const ruleA = flow.explainReport(resA.report, policy, {events: [...prefix, ...suffixA]}).rules[0]
  assert.deepEqual(ruleA.causes, [{cause: 'pending'}])
  assert.deepEqual(ruleA.resolve, [{action: 'add-record', steps: ['deploy'], after: null, before: null}])
  assert.equal(ruleA.exhaustive, false)
  assert(!ruleA.sentence.includes('; .') && ruleA.sentence.includes('"deploy"') && ruleA.sentence.includes('5'))
  // Repro B: unverified reset hiding earlier gap without snapshot also falls back to pending.
  const suffixB = [event('edit', 4, 5)]
  const resB = flow.resumeInspect(first.snapshot, suffixB, policy, {missing: [[3, 3]]})
  assert.deepEqual(resB.report.undetermined, ['release'])
  const ruleB = flow.explainReport(resB.report, policy, {events: [...prefix, ...suffixB]}).rules[0]
  assert.deepEqual(ruleB.causes, [{cause: 'pending'}])
  assert.deepEqual(ruleB.resolve, [{action: 'add-record', steps: ['deploy'], after: {step: 'edit', id: 5, seq: 4}, before: null}])
  assert.equal(ruleB.exhaustive, false)
  assert(!ruleB.sentence.includes('; .'))
  // explainCheck propagates snapshot.coverage.compacted into exhaustiveness.
  const events = ['review', 'edit', null, 'note', null, 'deploy'].flatMap((s, i) => s ? [event(s, i)] : [])
  const comp = flow.resumeInspect(flow.createSnapshot(policy, {maxRanges: 1}), events, policy, {missing: [[2, 2], [4, 4]]})
  const chk = flow.explainCheck(comp.report.checks[0], policy, {events, snapshot: comp.snapshot, missing: comp.report.coverage.missing})
  assert.equal(chk.exhaustive, false)
  // Caller-supplied missing omitting check.hidden leaves exhaustive false.
  const win = flow.inspectWindow(events, policy, {missing: [[2, 2], [4, 4]]})
  const omitted = flow.explainCheck(win.checks[0], policy, {events, missing: []})
  assert.equal(omitted.exhaustive, false)
  assert.deepEqual(omitted.causes[1], {cause: 'missing-range', ranges: [[4, 4]]})
  // Consistency guards on invalid reports.
  assert.throws(() => flow.explainReport({complete: true, checks: [], untriggered: [], undetermined: [], coverage: {}}, policy),
    {message: 'invalid report'})
  assert.throws(() => flow.explainReport({complete: true, checks: [], untriggered: ['release'], undetermined: ['release'], coverage: {missing: []}}, policy),
    {message: 'invalid report'})
  const log = flow.parseCsv('case,activity,timestamp\ns,publish,1\n')
  const lp = {rules: [flow.presetRule('release-review')], complete: true}
  assert.throws(() => flow.explainLog({cases: [{stream: 's', report: {complete: true, checks: [], untriggered: [], undetermined: ['release-review'], coverage: {missing: []}}}]}, log, lp),
    {message: 'invalid report'})
  assert.throws(() => flow.explainCheck(comp.report.checks[0], policy, {snapshot: {...comp.snapshot, coverage: null}}),
    {message: 'invalid snapshot'})
})
