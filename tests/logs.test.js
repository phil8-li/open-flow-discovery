// Independent failing oracle tests for Goal 1: presets, timestamps, tied-order semantics,
// CSV, XES, OCEL 2.0, inspectLog, limits and hardening.
import test from 'node:test'
import {expectedHistory} from './support/history.js'
import assert from 'node:assert/strict'
import {
  FlowError,
  LIMITS,
  PRESETS,
  inspectCsv,
  inspectLog,
  inspectOcel,
  inspectWindow,
  inspectXes,
  parseCsv,
  parseOcel,
  parseXes,
  presetRule,
} from '../index.js'
import {tiePermutationOracle} from './support/tie-oracle.js'
import {pick, rng} from './support/random.js'

const plain = value => JSON.parse(JSON.stringify(value))
const keyOf = check => `${check.rule}\u0000${typeof check.trigger}\u0000${check.trigger}`

function assertFlowError(fn, expectedMessage, expectedCode, expectedLine) {
  let caught = null
  try {
    fn()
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
// Presets
// ---------------------------------------------------------------------------
test('presets: exact definitions, frozen objects, overrides and reset removal', () => {
  assert.deepEqual(Object.keys(PRESETS).sort(), ['payment-approval', 'release-review', 'shipment-scan'])
  assert.deepEqual(PRESETS['release-review'], {id: 'release-review', before: 'publish', require: ['review'], reset: 'edit'})
  assert.deepEqual(PRESETS['shipment-scan'], {id: 'shipment-scan', before: 'ship', require: ['scan'], reset: 'repack'})
  assert.deepEqual(PRESETS['payment-approval'], {id: 'payment-approval', before: 'pay', require: ['approve'], reset: 'amend'})
  assert(Object.isFrozen(PRESETS))
  for (const name of Object.keys(PRESETS)) {
    assert(Object.isFrozen(PRESETS[name]))
    assert(Object.isFrozen(PRESETS[name].require))
    const rule = presetRule(name)
    assert(Object.isFrozen(rule))
    assert.deepEqual(rule, PRESETS[name])
  }

  // Overrides: single reset, multi reset, reset: null removes the key.
  const renamed = presetRule('release-review', {id: 'docs', before: 'deploy', require: ['qa', 'sec'], reset: 'patch'})
  assert(Object.isFrozen(renamed))
  assert.deepEqual(renamed, {id: 'docs', before: 'deploy', require: ['qa', 'sec'], reset: 'patch'})

  const multi = presetRule('shipment-scan', {reset: ['repack', 'reroute']})
  assert.deepEqual(multi, {id: 'shipment-scan', before: 'ship', require: ['scan'], reset: ['repack', 'reroute']})

  const noReset = presetRule('payment-approval', {reset: null})
  assert.equal(Object.hasOwn(noReset, 'reset'), false)
  assert.deepEqual(noReset, {id: 'payment-approval', before: 'pay', require: ['approve']})

  // Errors: unknown preset, invalid override.
  assertFlowError(() => presetRule('does-not-exist'), 'unknown preset', 'ERR_UNKNOWN_PRESET')
  assertFlowError(() => presetRule('release-review', {bogus: 1}), 'unknown rule field', 'ERR_UNKNOWN_RULE_FIELD')
  assertFlowError(() => presetRule('release-review', {reset: []}), 'invalid rule', 'ERR_INVALID_RULE')
  assertFlowError(() => presetRule('release-review', null), 'invalid options', 'ERR_INVALID_OPTIONS')
})

test('payment-approval preset: one approval covers multiple payments until an amend', () => {
  const csv = [
    'case,activity,timestamp',
    'inv-1,approve,2026-01-05T10:00:00Z',
    'inv-1,pay,2026-01-05T11:00:00Z',
    'inv-1,pay,2026-01-05T12:00:00Z',
    'inv-1,amend,2026-01-05T13:00:00Z',
    'inv-1,pay,2026-01-05T14:00:00Z',
  ].join('\n')
  const report = inspectCsv(csv, {rules: [presetRule('payment-approval')], complete: true})
  assert.equal(report.completeness, 'attested')
  assert.equal(report.complete, true)
  const checks = report.cases[0].report.checks
  assert.equal(checks.length, 3)
  assert.deepEqual(checks.map(c => c.status), ['observed', 'observed', 'gap'])
  assert.deepEqual(checks.map(c => c.reset), [null, null, 'L5'])
  assert.deepEqual(checks[0].evidence, [{step: 'approve', id: 'L2'}])
  assert.deepEqual(checks[1].evidence, [{step: 'approve', id: 'L2'}])
  assert.deepEqual(checks[2].missing, ['approve'])
  assert.deepEqual(report.totals, {cases: 1, events: 5, tied: 0, observed: 2, gap: 1, unknown: 0})
})

// ---------------------------------------------------------------------------
// Exact #13 example
// ---------------------------------------------------------------------------
test('inspectCsv: exact #13 release-review example defaults to complete: false', () => {
  const text = [
    'case,activity,timestamp',
    'r1,review,2026-01-05T10:00:00Z',
    'r1,publish,2026-01-05T11:00:00Z',
  ].join('\n')
  const report = inspectCsv(text, {rules: [presetRule('release-review')]})
  assert.deepEqual(plain(report), {
    format: 'csv',
    order: 'time',
    complete: false,
    completeness: 'unknown',
    cases: [{
      stream: 'r1',
      report: {
        historyFingerprint: expectedHistory([{id: 'L2', step: 'review', seq: 0}, {id: 'L3', step: 'publish', seq: 1}]),
        complete: false,
        checks: [{
          rule: 'release-review',
          trigger: 'L3',
          reset: null,
          evidence: [{step: 'review', id: 'L2'}],
          missing: [],
          status: 'unknown',
          hidden: null,
        }],
        untriggered: [],
        undetermined: [],
        coverage: {missing: []},
      },
    }],
    totals: {cases: 1, events: 2, tied: 0, observed: 0, gap: 0, unknown: 1},
    skipped: {replayed: 0, lifecycle: 0, unrelated: 0},
    unseenSteps: ['edit'],
  })
  assert(Object.isFrozen(report))
  assert(Object.isFrozen(report.cases[0].report.checks[0].evidence))

  const attested = inspectCsv(text, {rules: [presetRule('release-review')], complete: true})
  assert.equal(attested.completeness, 'attested')
  assert.equal(attested.cases[0].report.checks[0].status, 'observed')
  assert.deepEqual(attested.totals, {cases: 1, events: 2, tied: 0, observed: 1, gap: 0, unknown: 0})
})

// ---------------------------------------------------------------------------
// Brute-force permutation oracle for tied timestamps (1,200 random histories)
// ---------------------------------------------------------------------------
test('oracle: inspectLog matches brute-force group permutation oracle on 1,200 random tied histories', () => {
  const random = rng(20261229)
  const steps = ['a', 'b', 'c', 'r1', 'r2', 't']
  const policies = [
    {rules: [{id: 'one', before: 't', require: ['a', 'b'], reset: 'r1'}]},
    {rules: [{id: 'multi', before: 't', require: ['a', 'b'], reset: ['r1', 'r2']}]},
    {rules: [{id: 'noreset', before: 't', require: ['a', 'c']}]},
    {rules: [
      {id: 'first', before: 't', require: ['a'], reset: 'r1'},
      {id: 'second', before: 't', require: ['b', 'c'], reset: ['r1', 'r2']},
    ]},
  ]

  let checkedWorlds = 0
  let checkedChecks = 0
  let ambiguousChecks = 0

  for (let i = 0; i < 1200; i++) {
    const numGroups = 1 + Math.floor(random() * 5)
    const events = []
    let line = 2
    let idNum = 1
    let tiedCount = 0
    for (let seq = 0; seq < numGroups; seq++) {
      // Keep max factorial product small: at most one size-3 group or several size-2 groups.
      const sizeRoll = random()
      const size = sizeRoll < 0.55 ? 1 : sizeRoll < 0.9 ? 2 : 3
      if (size > 1) tiedCount += size
      for (let j = 0; j < size; j++) {
        events.push({id: `E${idNum++}`, stream: 's', step: pick(random, steps), seq, line: line++})
      }
    }
    const basePolicy = pick(random, policies)
    const complete = random() > 0.25
    const policy = {...basePolicy, complete}
    const log = {
      format: 'csv',
      order: 'time',
      cases: [{stream: 's', events}],
      skipped: {replayed: 0, lifecycle: 0, unrelated: 0},
    }

    const oracle = tiePermutationOracle(events, policy, 's')
    const actual = inspectLog(log, policy)
    const caseReport = actual.cases[0].report
    checkedWorlds += oracle.worlds

    assert.equal(actual.totals.tied, tiedCount, `seed case ${i}: totals.tied`)
    assert.deepEqual(caseReport.untriggered, oracle.untriggered, `seed case ${i}: untriggered`)
    assert.deepEqual(caseReport.undetermined, oracle.undetermined, `seed case ${i}: undetermined`)
    assert.equal(caseReport.checks.length, oracle.checks.size, `seed case ${i}: check count`)

    for (const check of caseReport.checks) {
      checkedChecks++
      const exp = oracle.checks.get(keyOf(check))
      assert(exp, `seed case ${i}: missing oracle check ${keyOf(check)}`)
      assert.equal(check.status, exp.status, `seed case ${i} ${keyOf(check)}: status`)
      assert.equal(check.reset, exp.reset, `seed case ${i} ${keyOf(check)}: reset`)
      assert.deepEqual(check.evidence, exp.evidence, `seed case ${i} ${keyOf(check)}: evidence`)
      assert.deepEqual(check.missing, exp.missing, `seed case ${i} ${keyOf(check)}: missing`)
      assert.equal(check.hidden, null, `seed case ${i} ${keyOf(check)}: hidden`)

      // Soundness: never produce a false observed or false gap.
      if (check.status === 'observed') assert.deepEqual([...exp.possibleStatuses], ['observed'])
      if (check.status === 'gap') assert.deepEqual([...exp.possibleStatuses], ['gap'])

      if (exp.ambiguous) {
        ambiguousChecks++
        assert.equal(check.order?.reason, 'ambiguous-order', `seed case ${i}: expected order.reason`)
        assert(Array.isArray(check.order.tied) && check.order.tied.length > 0, `seed case ${i}: expected non-empty tied`)
      } else {
        assert.equal(Object.hasOwn(check, 'order'), false, `seed case ${i}: unexpected order field on unambiguous check`)
      }
    }

    // When there are no ties at all, result must equal inspectWindow on the same events.
    if (tiedCount === 0) {
      const linear = events.map(({id, stream, step, seq}) => ({id, stream, step, seq}))
      const expected = inspectWindow(linear, {...policy, scope: 's'})
      assert.deepEqual(plain(caseReport), plain(expected), `seed case ${i}: untied must equal inspectWindow`)
    }
  }

  assert(checkedWorlds > 5000, `expected >5000 permutation worlds, got ${checkedWorlds}`)
  assert(checkedChecks > 1000, `expected >1000 checks, got ${checkedChecks}`)
  assert(ambiguousChecks > 200, `expected >200 ambiguous checks, got ${ambiguousChecks}`)
})

// ---------------------------------------------------------------------------
// Exact order.tied shapes: trigger, peer, reset, reset-trigger, canonical order
// ---------------------------------------------------------------------------
test('order.tied: exact entries for trigger, peer, reset and reset-trigger conflicts', () => {
  const makeLog = events => ({
    format: 'csv',
    order: 'time',
    cases: [{stream: 's', events}],
    skipped: {replayed: 0, lifecycle: 0, unrelated: 0},
  })

  // 1. trigger conflict: evidence step in same group K as trigger
  {
    const log = makeLog([
      {id: 'L2', stream: 's', step: 'review', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'publish', seq: 0, line: 3},
    ])
    const report = inspectLog(log, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(plain(report.cases[0].report.checks[0].order), {
      reason: 'ambiguous-order',
      tied: [{role: 'evidence', step: 'review', ids: ['L2'], conflict: 'trigger', with: ['L3']}],
    })
  }

  // 2. peer conflict: two distinct candidates of same required step in earlier group
  {
    const log = makeLog([
      {id: 'L2', stream: 's', step: 'review', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'review', seq: 0, line: 3},
      {id: 'L4', stream: 's', step: 'publish', seq: 1, line: 4},
    ])
    const report = inspectLog(log, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(plain(report.cases[0].report.checks[0].order), {
      reason: 'ambiguous-order',
      tied: [{role: 'evidence', step: 'review', ids: ['L2', 'L3'], conflict: 'peer', with: []}],
    })
  }

  // 3. peer conflict with multi-reset: reset entries come first in canonical UTF-16 order, with = other reset ids
  {
    const log = makeLog([
      {id: 'L2', stream: 's', step: 'zeta', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'alpha', seq: 0, line: 3},
      {id: 'L4', stream: 's', step: 'review', seq: 1, line: 4},
      {id: 'L5', stream: 's', step: 'publish', seq: 2, line: 5},
    ])
    const policy = {rules: [{id: 'r', before: 'publish', require: ['review'], reset: ['zeta', 'alpha']}], complete: true}
    const report = inspectLog(log, policy)
    assert.deepEqual(plain(report.cases[0].report.checks[0].order), {
      reason: 'ambiguous-order',
      tied: [
        {role: 'reset', step: 'alpha', ids: ['L3'], conflict: 'peer', with: ['L2']},
        {role: 'reset', step: 'zeta', ids: ['L2'], conflict: 'peer', with: ['L3']},
      ],
    })
  }

  // 4. reset conflict: Ks = Kr
  {
    const log = makeLog([
      {id: 'L2', stream: 's', step: 'edit', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'review', seq: 0, line: 3},
      {id: 'L4', stream: 's', step: 'publish', seq: 1, line: 4},
    ])
    const report = inspectLog(log, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(plain(report.cases[0].report.checks[0].order), {
      reason: 'ambiguous-order',
      tied: [{role: 'evidence', step: 'review', ids: ['L3'], conflict: 'reset', with: ['L2']}],
    })
  }

  // 5. reset-trigger conflict: K has a reset, and required step had one clear earlier witness
  {
    const log = makeLog([
      {id: 'L2', stream: 's', step: 'review', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'edit', seq: 1, line: 3},
      {id: 'L4', stream: 's', step: 'publish', seq: 1, line: 4},
    ])
    const report = inspectLog(log, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(plain(report.cases[0].report.checks[0].order), {
      reason: 'ambiguous-order',
      tied: [
        {role: 'reset', step: 'edit', ids: ['L3'], conflict: 'trigger', with: ['L4']},
        {role: 'evidence', step: 'review', ids: ['L2'], conflict: 'reset-trigger', with: ['L3']},
      ],
    })
  }

  // 6. K has a reset, and earlier state was already ambiguous (Ks = Kr): use earlier 'reset' entry, NOT 'reset-trigger'
  {
    const log = makeLog([
      {id: 'L2', stream: 's', step: 'edit', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'review', seq: 0, line: 3},
      {id: 'L4', stream: 's', step: 'edit', seq: 1, line: 4},
      {id: 'L5', stream: 's', step: 'publish', seq: 1, line: 5},
    ])
    const report = inspectLog(log, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(plain(report.cases[0].report.checks[0].order), {
      reason: 'ambiguous-order',
      tied: [
        {role: 'reset', step: 'edit', ids: ['L4'], conflict: 'trigger', with: ['L5']},
        {role: 'evidence', step: 'review', ids: ['L3'], conflict: 'reset', with: ['L2']},
      ],
    })
  }

  // 7. Pending rule: reset and trigger in last group -> undetermined; reset after trigger -> untriggered
  {
    const tiedPending = makeLog([
      {id: 'L2', stream: 's', step: 'edit', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'publish', seq: 0, line: 3},
    ])
    const r1 = inspectLog(tiedPending, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(r1.cases[0].report.undetermined, ['release-review'])
    assert.deepEqual(r1.cases[0].report.untriggered, [])

    const afterPending = makeLog([
      {id: 'L2', stream: 's', step: 'publish', seq: 0, line: 2},
      {id: 'L3', stream: 's', step: 'edit', seq: 1, line: 3},
    ])
    const r2 = inspectLog(afterPending, {rules: [presetRule('release-review')], complete: true})
    assert.deepEqual(r2.cases[0].report.untriggered, ['release-review'])
    assert.deepEqual(r2.cases[0].report.undetermined, [])
  }
})

// ---------------------------------------------------------------------------
// Timestamps & order modes
// ---------------------------------------------------------------------------
test('timestamps: precision intervals, date-only as no-offset, leap seconds and mixed kinds', () => {
  // Minute precision: 10:05 covers [10:05:00, 10:06:00), so it overlaps 10:05:30 but not 10:06:00.
  const minuteOverlap = [
    'case,activity,timestamp',
    'c1,review,2026-01-05T10:05',
    'c1,publish,2026-01-05T10:05:30',
    'c1,edit,2026-01-05T10:06:00',
  ].join('\n')
  const log1 = parseCsv(minuteOverlap)
  assert.deepEqual(log1.cases[0].events.map(e => e.seq), [0, 0, 1])

  // Transitive overlap group: A overlaps B, B overlaps C, A ends before C starts -> all seq 0.
  const chain = [
    'case,activity,timestamp',
    'c1,review,2026-01-05T10:05:00',
    'c1,edit,2026-01-05T10:05',
    'c1,publish,2026-01-05T10:05:59',
  ].join('\n')
  const log2 = parseCsv(chain)
  assert.deepEqual(log2.cases[0].events.map(e => e.seq), [0, 0, 0])

  // Date-only counts as without offset: valid alone and with naive datetime, invalid with offset.
  const dateOnly = [
    'case,activity,timestamp',
    'c1,review,2026-01-05',
    'c1,publish,2026-01-06',
  ].join('\n')
  assert.deepEqual(parseCsv(dateOnly).cases[0].events.map(e => e.seq), [0, 1])

  const dateAndNaive = [
    'case,activity,timestamp',
    'c1,review,2026-01-05',
    'c1,publish,2026-01-05T12:00:00',
  ].join('\n')
  assert.deepEqual(parseCsv(dateAndNaive).cases[0].events.map(e => e.seq), [0, 0])

  const dateAndOffset = [
    'case,activity,timestamp',
    'c1,review,2026-01-05',
    'c1,publish,2026-01-05T12:00:00Z',
  ].join('\n')
  assertFlowError(() => parseCsv(dateAndOffset), 'invalid timestamp', 'ERR_INVALID_TIMESTAMP', 3)

  // Mixed integer and ISO timestamps -> invalid timestamp.
  const intAndIso = [
    'case,activity,timestamp',
    'c1,review,100',
    'c1,publish,2026-01-05T10:00:00Z',
  ].join('\n')
  assertFlowError(() => parseCsv(intAndIso), 'invalid timestamp', 'ERR_INVALID_TIMESTAMP', 3)

  // Plain integers valid when consistent; fractional seconds up to 9 digits valid, 10 invalid.
  const ints = ['case,activity,timestamp', 'c1,review,10', 'c1,publish,10', 'c1,edit,11'].join('\n')
  assert.deepEqual(parseCsv(ints).cases[0].events.map(e => e.seq), [0, 0, 1])

  const nano = ['case,activity,timestamp', 'c1,review,2026-01-05T10:00:00.123456789Z', 'c1,publish,2026-01-05T10:00:00.123456790Z'].join('\n')
  assert.deepEqual(parseCsv(nano).cases[0].events.map(e => e.seq), [0, 1])

  const tooPrecise = ['case,activity,timestamp', 'c1,review,2026-01-05T10:00:00.1234567890Z'].join('\n')
  assertFlowError(() => parseCsv(tooPrecise), 'invalid timestamp', 'ERR_INVALID_TIMESTAMP', 2)

  // Leap second :60 rejected.
  const leap = ['case,activity,timestamp', 'c1,review,2026-01-05T23:59:60Z'].join('\n')
  assertFlowError(() => parseCsv(leap), 'invalid timestamp', 'ERR_INVALID_TIMESTAMP', 2)

  // Different offsets resolve to exact instants.
  const offsets = [
    'case,activity,timestamp',
    'c1,publish,2026-01-05T12:00:00+02:00',
    'c1,review,2026-01-05T09:59:59Z',
  ].join('\n')
  const logOff = parseCsv(offsets)
  assert.deepEqual(logOff.cases[0].events.map(e => [e.step, e.seq]), [['review', 0], ['publish', 1]])

  // Document order: missing timestamps allowed, sequential seq 0,1,2; strictly earlier/non-overlapping -> conflicting order.
  const docOk = [
    'case,activity,timestamp',
    'c1,review,',
    'c1,publish,',
  ].join('\n')
  assert.deepEqual(parseCsv(docOk, {order: 'document'}).cases[0].events.map(e => e.seq), [0, 1])

  // Equal/overlapping timestamps in document order are accepted (ends after previous starts).
  const docOverlap = [
    'case,activity,timestamp',
    'c1,review,2026-01-05T10:05:00Z',
    'c1,publish,2026-01-05T10:05Z',
  ].join('\n')
  assert.deepEqual(parseCsv(docOverlap, {order: 'document'}).cases[0].events.map(e => e.seq), [0, 1])

  // Earlier timestamp ending at or before previous start -> conflicting order with line.
  const docBack = [
    'case,activity,timestamp',
    'c1,review,2026-01-05T10:05:00Z',
    'c1,publish,2026-01-05T10:04:00Z',
  ].join('\n')
  assertFlowError(() => parseCsv(docBack, {order: 'document'}), 'conflicting order', 'ERR_CONFLICTING_ORDER', 3)

  // Time order rejects missing timestamp.
  assertFlowError(() => parseCsv(docOk), 'invalid timestamp', 'ERR_INVALID_TIMESTAMP', 2)
})

// ---------------------------------------------------------------------------
// CSV parser
// ---------------------------------------------------------------------------
test('parseCsv: RFC 4180 quotes, multiline cells, BOM, CRLF/CR, delimiters, untrimmed values, empty lines', () => {
  const bom = '\uFEFF'
  const text = bom + [
    'Case ID,Concept:Name,Time:Timestamp',
    '',
    '"case ""1""",  review ,"2026-01-05T10:00:00Z"',
    '"line1\nline2",publish, 2026-01-05T11:00:00Z ',
  ].join('\r\n') + '\r\n'
  const log = parseCsv(text)
  assert.equal(log.format, 'csv')
  assert.equal(log.order, 'time')
  assert.deepEqual(log.cases.map(c => c.stream), ['case "1"', 'line1\nline2'])
  // Cell values are NOT trimmed except timestamps.
  assert.equal(log.cases[0].events[0].step, '  review ')
  assert.equal(log.cases[0].events[0].id, 'L3')
  assert.equal(log.cases[0].events[0].line, 3)
  assert.equal(log.cases[1].events[0].id, 'L4')
  assert.equal(log.cases[1].events[0].line, 4)

  // CR-only endings and alternative delimiters (;, tab, |).
  for (const delimiter of [';', '\t', '|']) {
    const dText = `case${delimiter}activity${delimiter}timestamp\rc1${delimiter}review${delimiter}1\rc1${delimiter}publish${delimiter}2`
    const parsed = parseCsv(dText, {delimiter})
    assert.equal(parsed.cases[0].events.length, 2)
  }
  assertFlowError(() => parseCsv('a:b:c\n1:2:3', {delimiter: ':'}), 'invalid options', 'ERR_INVALID_OPTIONS')
})

test('parseCsv: explicit columns, aliases, id replay/conflict and exact error line numbers', () => {
  // Explicit column names match trimmed header exactly (case-sensitive).
  const explicit = ' Order , Action , When , EventId \no1,scan,1,ev-1\no1,ship,2,ev-2\no1,scan,1,ev-1\n'
  const log = parseCsv(explicit, {columns: {case: 'Order', activity: 'Action', timestamp: 'When', id: 'EventId'}})
  assert.deepEqual(log.skipped, {replayed: 1, lifecycle: 0, unrelated: 0})
  assert.deepEqual(log.cases[0].events.map(e => e.id), ['ev-1', 'ev-2'])
  assertFlowError(
    () => parseCsv(explicit, {columns: {case: 'order', activity: 'Action', timestamp: 'When'}}),
    'unknown column', 'ERR_UNKNOWN_COLUMN', 1,
  )

  // Default alias ambiguous or missing -> unknown column at line 1.
  assertFlowError(() => parseCsv('case,case_id,activity,timestamp\n1,2,a,1'), 'unknown column', 'ERR_UNKNOWN_COLUMN', 1)
  assertFlowError(() => parseCsv('foo,activity,timestamp\n1,a,1'), 'unknown column', 'ERR_UNKNOWN_COLUMN', 1)

  // Conflicting replay with same id (different step or timestamp) reports line.
  const conflict = 'case,activity,timestamp,id\nc1,review,1,X1\nc1,publish,2,X1\n'
  assertFlowError(
    () => parseCsv(conflict, {columns: {case: 'case', activity: 'activity', timestamp: 'timestamp', id: 'id'}}),
    'conflicting replay', 'ERR_CONFLICTING_REPLAY', 3,
  )

  // Same id in different cases is allowed (ids are per case).
  const perCase = 'case,activity,timestamp,id\nc1,review,1,X1\nc2,publish,2,X1\n'
  const logPerCase = parseCsv(perCase, {columns: {case: 'case', activity: 'activity', timestamp: 'timestamp', id: 'id'}})
  assert.equal(logPerCase.cases.length, 2)

  // Malformed CSV: wrong field count reports record start line; stray quote; unclosed quote reports open line.
  const wrongCount = 'case,activity,timestamp\nc1,"a\nb",1\nc1,only-two\n'
  assertFlowError(() => parseCsv(wrongCount), 'malformed log', 'ERR_MALFORMED_LOG', 4)

  const strayQuote = 'case,activity,timestamp\nc1,a"b,1\n'
  assertFlowError(() => parseCsv(strayQuote), 'malformed log', 'ERR_MALFORMED_LOG', 2)

  const unclosed = 'case,activity,timestamp\nc1,"open\nline3\nline4\n'
  assertFlowError(() => parseCsv(unclosed), 'malformed log', 'ERR_MALFORMED_LOG', 2)
})

// ---------------------------------------------------------------------------
// XES parser
// ---------------------------------------------------------------------------
test('parseXes: IEEE 1849 XML, entities, numeric refs, CDATA, comments, direct children, empty traces', () => {
  const xes = `<?xml version="1.0" encoding="UTF-8"?>
<log xes.version="1.0">
  <global scope="trace"><string key="concept:name" value="IGNORED"/></global>
  <global scope="event"><string key="concept:name" value="IGNORED"/></global>
  <!-- a comment with <event> inside -->
  <trace>
    <string key="concept:name" value="t&amp;1&lt;x&gt;&quot;y&apos; &#65;&#x42;"/>
    <list key="nested"><string key="concept:name" value="WRONG"/></list>
    <event>
      <string key="concept:name" value="review"/>
      <date key="time:timestamp" value="2026-01-05T10:00:00Z"/>
      <string key="lifecycle:transition" value="COMPLETE"/>
      <list key="meta"><string key="concept:name" value="NESTED_IGNORED"/></list>
    </event>
    <event>
      <string key="concept:name"><![CDATA[publish]]></string>
      <date key="time:timestamp" value="2026-01-05T11:00:00Z"/>
    </event>
  </trace>
  <trace>
    <string key="concept:name" value="empty-trace"/>
  </trace>
</log>`
  const log = parseXes(xes)
  assert.equal(log.format, 'xes')
  assert.equal(log.cases.length, 2)
  assert.equal(log.cases[0].stream, 't&1<x>"y\' AB')
  assert.deepEqual(log.cases[0].events.map(e => [e.id, e.step, e.seq]), [['E1', 'review', 0], ['E2', 'publish', 1]])
  assert.equal(log.cases[0].events[0].line, 9)
  assert.equal(log.cases[0].events[1].line, 15)
  assert.equal(log.cases[1].stream, 'empty-trace')
  assert.deepEqual(log.cases[1].events, [])
  assert.deepEqual(log.skipped, {replayed: 0, lifecycle: 0, unrelated: 0})
})

test('parseXes: lifecycle filter requirement, skipped counts, DOCTYPE and record errors', () => {
  const withStart = `<?xml version="1.0"?>
<log>
  <trace>
    <string key="concept:name" value="t1"/>
    <event>
      <string key="concept:name" value="review"/>
      <string key="lifecycle:transition" value="start"/>
      <date key="time:timestamp" value="2026-01-05T10:00:00Z"/>
    </event>
    <event>
      <string key="concept:name" value="review"/>
      <string key="lifecycle:transition" value="complete"/>
      <date key="time:timestamp" value="2026-01-05T10:05:00Z"/>
    </event>
    <event>
      <string key="concept:name" value="publish"/>
      <date key="time:timestamp" value="2026-01-05T10:10:00Z"/>
    </event>
  </trace>
</log>`
  assertFlowError(() => parseXes(withStart), 'lifecycle required', 'ERR_LIFECYCLE', 7)

  const keptComplete = parseXes(withStart, {lifecycle: ['complete']})
  assert.equal(keptComplete.cases[0].events.length, 2)
  assert.deepEqual(keptComplete.skipped, {replayed: 0, lifecycle: 1, unrelated: 0})

  const keptAll = parseXes(withStart, {lifecycle: 'all'})
  assert.equal(keptAll.cases[0].events.length, 3)
  assert.equal(keptAll.skipped.lifecycle, 0)

  const report = inspectXes(withStart, {rules: [presetRule('release-review')], complete: true}, {lifecycle: ['complete']})
  assert.equal(report.cases[0].report.checks[0].status, 'observed')

  // DOCTYPE rejected with line number.
  const doctype = '<?xml version="1.0"?>\n<!DOCTYPE log [<!ENTITY x "boom">]>\n<log/>'
  assertFlowError(() => parseXes(doctype), 'malformed log', 'ERR_MALFORMED_LOG', 2)

  // Missing trace concept:name -> invalid record with line.
  const noName = '<log>\n  <trace>\n    <event><string key="concept:name" value="a"/><date key="time:timestamp" value="2026-01-05T10:00:00Z"/></event>\n  </trace>\n</log>'
  assertFlowError(() => parseXes(noName), 'invalid record', 'ERR_INVALID_RECORD', 2)

  // Repeated trace concept:name -> invalid record with line.
  const dupName = '<log>\n  <trace>\n    <string key="concept:name" value="a"/>\n    <string key="concept:name" value="b"/>\n  </trace>\n</log>'
  assertFlowError(() => parseXes(dupName), 'invalid record', 'ERR_INVALID_RECORD', 4)

  // Malformed XML tag mismatch reports line.
  const badTag = '<log>\n  <trace>\n    <string key="concept:name" value="a"/>\n  </oops>\n</log>'
  assertFlowError(() => parseXes(badTag), 'malformed log', 'ERR_MALFORMED_LOG', 4)
})

// ---------------------------------------------------------------------------
// OCEL 2.0 parser
// ---------------------------------------------------------------------------
test('parseOcel: single/multi objectType, multi-object projection, empty objects and skipped unrelated', () => {
  const ocel = JSON.stringify({
    objectTypes: [{name: 'order', attributes: []}, {name: 'parcel', attributes: []}],
    eventTypes: [{name: 'scan', attributes: []}, {name: 'ship', attributes: []}, {name: 'audit', attributes: []}],
    objects: [
      {id: 'o1', type: 'order'},
      {id: 'o2', type: 'order'},
      {id: 'o3', type: 'order'},
      {id: 'p1', type: 'parcel'},
    ],
    events: [
      {id: 'e1', type: 'scan', time: '2026-01-05T10:00:00Z', relationships: [{objectId: 'o1', qualifier: 'subject'}, {objectId: 'o2', qualifier: 'subject'}]},
      {id: 'e2', type: 'ship', time: '2026-01-05T11:00:00Z', relationships: [{objectId: 'o1', qualifier: 'subject'}]},
      {id: 'e3', type: 'audit', time: '2026-01-05T12:00:00Z', relationships: [{objectId: 'p1', qualifier: 'subject'}]},
    ],
  }, null, 2)

  // Multiple objectTypes -> object type required.
  assertFlowError(() => parseOcel(ocel), 'object type required', 'ERR_OBJECT_TYPE')

  // Undeclared objectType -> invalid options (no line).
  assertFlowError(() => parseOcel(ocel, {objectType: 'invoice'}), 'invalid options', 'ERR_INVALID_OPTIONS')

  // document order is invalid options for OCEL.
  assertFlowError(() => parseOcel(ocel, {objectType: 'order', order: 'document'}), 'invalid options', 'ERR_INVALID_OPTIONS')

  const log = parseOcel(ocel, {objectType: 'order'})
  assert.equal(log.format, 'ocel')
  assert.equal(log.order, 'time')
  assert.deepEqual(log.cases.map(c => c.stream), ['o1', 'o2', 'o3'])
  assert.deepEqual(log.cases[0].events.map(e => [e.id, e.step, e.seq]), [['e1', 'scan', 0], ['e2', 'ship', 1]])
  assert.deepEqual(log.cases[1].events.map(e => [e.id, e.step, e.seq]), [['e1', 'scan', 0]])
  assert.deepEqual(log.cases[2].events, [])
  assert.deepEqual(log.skipped, {replayed: 0, lifecycle: 0, unrelated: 1})

  const report = inspectOcel(ocel, {rules: [presetRule('shipment-scan')], complete: true}, {objectType: 'order'})
  assert.equal(report.cases[0].report.checks[0].status, 'observed')
  assert.deepEqual(report.cases[1].report.untriggered, ['shipment-scan'])
  assert.deepEqual(report.cases[2].report.untriggered, ['shipment-scan'])
  assert.deepEqual(report.totals, {cases: 3, events: 3, tied: 0, observed: 1, gap: 0, unknown: 0})
})

test('parseOcel: strict JSON line numbers, duplicate keys, depth > 64, syntax before content and invalid records', () => {
  // Duplicate key -> malformed log at exact line.
  const dupKey = '{\n  "objectTypes": [],\n  "objectTypes": []\n}'
  assertFlowError(() => parseOcel(dupKey), 'malformed log', 'ERR_MALFORMED_LOG', 3)

  // Depth > 64 -> malformed log with line.
  const deep = '[\n' + '['.repeat(65) + ']' .repeat(65) + '\n]'
  assertFlowError(() => parseOcel(deep), 'malformed log', 'ERR_MALFORMED_LOG', 2)

  // Syntax error later in file comes BEFORE content error earlier in file.
  const syntaxAfterContent = '{\n  "objectTypes": [{"name": "order"}],\n  "objects": [{"id": "o1", "type": "MISSING"}],\n  "events": [\n}'
  assertFlowError(() => parseOcel(syntaxAfterContent), 'malformed log', 'ERR_MALFORMED_LOG', 5)

  // Undeclared object type -> invalid record with line.
  const badObjType = `{
  "objectTypes": [{"name": "order"}],
  "eventTypes": [{"name": "scan"}],
  "objects": [
    {"id": "o1", "type": "unknown"}
  ],
  "events": []
}`
  assertFlowError(() => parseOcel(badObjType), 'invalid record', 'ERR_INVALID_RECORD', 5)

  // Repeated object id -> invalid record with line.
  const dupObjId = `{
  "objectTypes": [{"name": "order"}],
  "eventTypes": [{"name": "scan"}],
  "objects": [
    {"id": "o1", "type": "order"},
    {"id": "o1", "type": "order"}
  ],
  "events": []
}`
  assertFlowError(() => parseOcel(dupObjId), 'invalid record', 'ERR_INVALID_RECORD', 6)

  // Undeclared event type -> invalid record with line.
  const badEvType = `{
  "objectTypes": [{"name": "order"}],
  "eventTypes": [{"name": "scan"}],
  "objects": [{"id": "o1", "type": "order"}],
  "events": [
    {"id": "e1", "type": "ship", "time": "2026-01-05T10:00:00Z", "relationships": [{"objectId": "o1"}]}
  ]
}`
  assertFlowError(() => parseOcel(badEvType), 'invalid record', 'ERR_INVALID_RECORD', 6)

  // Relationship to undeclared object -> invalid record with line.
  const badLink = `{
  "objectTypes": [{"name": "order"}],
  "eventTypes": [{"name": "scan"}],
  "objects": [{"id": "o1", "type": "order"}],
  "events": [
    {"id": "e1", "type": "scan", "time": "2026-01-05T10:00:00Z", "relationships": [{"objectId": "ghost"}]}
  ]
}`
  assertFlowError(() => parseOcel(badLink), 'invalid record', 'ERR_INVALID_RECORD', 6)
})

// ---------------------------------------------------------------------------
// inspectLog validation, limits and trust boundary
// ---------------------------------------------------------------------------
test('inspectLog: rejects policy.scope, decreasing seq, check limit and never leaks caller text', () => {
  const validLog = parseCsv('case,activity,timestamp\nc1,review,1\nc1,publish,2\n')
  assertFlowError(
    () => inspectLog(validLog, {scope: 'c1', rules: [presetRule('release-review')]}),
    'invalid policy', 'ERR_INVALID_POLICY',
  )
  assertFlowError(
    () => inspectLog(validLog, {rules: [presetRule('release-review')]}, {maxChecks: 0}),
    'invalid options', 'ERR_INVALID_OPTIONS',
  )
  const many = parseCsv('case,activity,timestamp\nc1,publish,1\nc1,publish,2\nc1,publish,3\n')
  assertFlowError(
    () => inspectLog(many, {rules: [presetRule('release-review')]}, {maxChecks: 2}),
    'check limit', 'ERR_CHECK_LIMIT',
  )

  const badSeq = {
    format: 'csv',
    order: 'time',
    cases: [{stream: 'c1', events: [
      {id: 'L2', stream: 'c1', step: 'review', seq: 2, line: 2},
      {id: 'L3', stream: 'c1', step: 'publish', seq: 1, line: 3},
    ]}],
    skipped: {replayed: 0, lifecycle: 0, unrelated: 0},
  }
  assertFlowError(() => inspectLog(badSeq, {rules: [presetRule('release-review')]}), 'invalid stream', 'ERR_INVALID_STREAM')

  // Trust boundary: secret caller text never appears in FlowError.message.
  const secretErr = assertFlowError(
    () => parseCsv('case,activity,timestamp\nSECRET_TOKEN,bad"quote,1\n'),
    'malformed log', 'ERR_MALFORMED_LOG', 2,
  )
  assert(!secretErr.message.includes('SECRET_TOKEN'))
  assert(!secretErr.message.includes('2'))

  // maxLogBytes limit check (only allocate just over 64 MiB briefly).
  const overBytes = ' '.repeat(LIMITS.maxLogBytes + 1)
  assertFlowError(() => parseCsv(overBytes), 'log limit', 'ERR_LOG_LIMIT')
})
