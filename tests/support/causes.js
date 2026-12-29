// Independent explanation model for complete event contexts. No report, snapshot or implementation
// input: all refs, the stale evidence, each influential range and each cure follow from the history.
import {influential, pendingTruth, previous, resetsOf} from './reverse.js'

export const ref = e => e ? {step: e.step, id: e.id, seq: e.seq, ...(e.line ? {line: e.line} : {})} : null
const resets = rule => resetsOf(rule).sort()
const unverified = (role, e) => e?.doubt ? [{role, step: e.step, id: e.id}] : []

function attribution() {
  const causes = []
  const resolve = []
  return {
    causes, resolve,
    add(cause, action) { causes.push(cause); resolve.push(action) },
    lost(ranges, steps) {
      if (ranges.length) this.add({cause: 'missing-range', ranges}, {action: 'add-events', ranges, steps})
    },
    uncertain(witnesses) {
      if (witnesses.length) this.add({cause: 'identity-horizon', unverified: witnesses},
        {action: 'verify-ids', ids: witnesses.map(e => e.id)})
    },
  }
}

function checkTruth(events, policy, rule, at, missing) {
  const {reset: boundary, evidence, stale, missing: steps} = previous(events, rule, at)
  const reset = ref(boundary)
  const trigger = ref(at)
  const why = attribution()
  if (steps.length) why.add({cause: 'missing-evidence', steps, reset, stale: stale.map(ref)},
    {action: 'add-record', steps, after: reset, before: trigger})
  if (!policy.complete) why.add({cause: 'completeness-unknown'}, {action: 'attest-complete'})
  why.lost(influential(events, rule, at, missing), [...resets(rule), ...rule.require])
  why.uncertain([...unverified('trigger', at), ...unverified('reset', boundary),
    ...evidence.flatMap(e => unverified('evidence', e))])
  const recorded = steps.length ? 'gap' : 'observed'
  const status = why.causes.some(c => c.cause !== 'missing-evidence') ? 'unknown' : recorded
  return {kind: 'check', rule: rule.id, trigger, reset, evidence: evidence.map(ref), status, recorded,
    causes: why.causes, resolve: why.resolve, exhaustive: true}
}

function pendingItem(events, rule, missing) {
  const step = rule.before
  const boundary = events.findLast(e => resets(rule).includes(e.step))
  const last = events.findLast(e => e.step === step)
  const reset = ref(boundary)
  const trigger = ref(last)
  const {pending, changing} = pendingTruth(events, rule, missing)
  const doubts = pending ? (last ? unverified('reset', boundary) : []) : unverified('trigger', last)
  const ranges = pending && boundary?.doubt ? missing : changing
  if (!pending && !doubts.length && !ranges.length) return []
  const why = attribution()
  why.lost(ranges, [step, ...resets(rule)])
  why.uncertain(doubts)
  const status = why.causes.length ? 'undetermined' : 'untriggered'
  if (status === 'untriggered') why.add(trigger ? {cause: 'reset-after-trigger', trigger, reset} :
    {cause: 'no-trigger', step}, {action: 'add-record', steps: [step], after: reset, before: null})
  return [{kind: 'rule', rule: rule.id, trigger, reset, status, causes: why.causes, resolve: why.resolve, exhaustive: true}]
}

export function causalTruth(events, policy, missing) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  const checks = sorted.flatMap(trigger => policy.rules.filter(r => r.before === trigger.step)
    .map(rule => checkTruth(sorted, policy, rule, trigger, missing)))
  const rules = policy.rules.flatMap(rule => pendingItem(sorted, rule, missing))
  const summary = {observed: 0, gap: 0, unknown: 0, untriggered: 0, undetermined: 0}
  for (const item of [...checks, ...rules]) summary[item.status]++
  return {summary, checks, rules, coverage: {complete: policy.complete, missing, compacted: null}}
}

export function pathTruth(path, expected, complete) {
  const findings = []
  for (const [index, step] of path.entries()) {
    const earlier = path.slice(0, index)
    const ranks = earlier.map(s => expected.indexOf(s))
    const highest = Math.max(-1, ...ranks)
    const rank = expected.indexOf(step)
    const add = (kind, related) => findings.push({kind, step, index, related, resolve: []})
    if (rank === -1) add('unexpected', null)
    if (earlier.includes(step)) add('repeat', earlier.lastIndexOf(step))
    if (rank >= 0 && rank < highest) add('backtrack', ranks.indexOf(highest))
  }
  for (const step of expected.filter(step => !path.includes(step))) {
    const resolve = [{action: 'add-record', steps: [step], after: null, before: null}]
    if (!complete) resolve.push({action: 'attest-complete'})
    findings.push({kind: complete ? 'unobserved' : 'coverage_unknown', step, index: null, related: null, resolve})
  }
  return {findings}
}
