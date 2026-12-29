// Reference evaluator for small valid histories. No implementation imports. Work backwards from
// each occurrence, never across its nearest reset. The caller supplies unique ids and positions.
import {expectedHistory} from './history.js'

export const resetsOf = rule => rule.reset === undefined ? [] : [].concat(rule.reset)

export function previous(events, rule, trigger) {
  const prior = events.filter(e => e.seq < trigger.seq).sort((a, b) => b.seq - a.seq)
  const reset = prior.find(e => resetsOf(rule).includes(e.step))
  const latest = rule.require.map(step => prior.find(e => e.step === step))
  const evidence = latest.filter(e => e && (!reset || e.seq > reset.seq))
  const stale = latest.filter(e => e && reset && e.seq < reset.seq)
  const missing = rule.require.filter(step => !evidence.some(e => e.step === step))
  return {reset, evidence, stale, missing}
}

// These windows have few missing positions. Fill just one at a time: any change to the latest
// reset, latest evidence or final pending state has a single-event witness. This also gives every
// causal range, not just the last one. Synthetic ids are symbols to avoid collisions with real ids.
export function influential(events, rule, trigger, ranges) {
  const before = previous(events, rule, trigger)
  return ranges.filter(([start, end]) => {
    const seq = Math.min(end, trigger.seq - 1)
    if (seq < start) return false
    return [...rule.require, ...resetsOf(rule)].some(step => {
      const after = previous([...events, {seq, step, id: Symbol()}], rule, trigger)
      return before.reset !== after.reset || after.evidence.length !== before.evidence.length ||
        after.evidence.some((e, i) => e !== before.evidence[i])
    })
  })
}

export function pendingTruth(events, rule, ranges) {
  const relevant = [rule.before, ...resetsOf(rule)]
  const last = events.filter(e => relevant.includes(e.step)).sort((a, b) => b.seq - a.seq)[0]
  const pending = last?.step !== rule.before
  const changing = ranges.filter(([, end]) => (!last || end > last.seq) &&
    relevant.some(step => (step !== rule.before) !== pending))
  return {pending, changing}
}

// Ranges supplied by the test are canonical, disjoint from observations.
export function reverseWindow(events, policy, ranges = []) {
  const checks = []
  const untriggered = []
  const undetermined = []
  for (const trigger of [...events].sort((a, b) => a.seq - b.seq)) {
    for (const rule of policy.rules.filter(r => r.before === trigger.step)) {
      const {reset, evidence, missing} = previous(events, rule, trigger)
      const hidden = influential(events, rule, trigger, ranges).at(-1) ?? null
      const status = !policy.complete || hidden ? 'unknown' : missing.length ? 'gap' : 'observed'
      checks.push({rule: rule.id, trigger: trigger.id, reset: reset?.id ?? null,
        evidence: evidence.map(({step, id}) => ({step, id})), missing, status, hidden})
    }
  }
  for (const rule of policy.rules) {
    const {pending, changing} = pendingTruth(events, rule, ranges)
    if (changing.length) undetermined.push(rule.id)
    else if (pending) untriggered.push(rule.id)
  }
  return {complete: policy.complete, checks, untriggered, undetermined, coverage: {missing: ranges}, historyFingerprint: expectedHistory(events)}
}

export function asRanges(positions) {
  const ranges = []
  for (const seq of [...new Set(positions)].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && seq === last[1] + 1) last[1] = seq
    else ranges.push([seq, seq])
  }
  return ranges
}
