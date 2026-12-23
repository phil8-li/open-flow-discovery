// The forward scan shared by inspect, inspectWindow and resumeInspect.
//
// `latest` maps each step the policy references to its most recent event {id, seq, verified}. A
// check at a trigger reads only earlier events: the trigger updates `latest` after its own checks.
//
// An event with `verified: false` has an id that could repeat one the snapshot has forgotten
// (FL-08). A batch over the whole history might reject it, so a check that has it as trigger,
// reset or evidence is unknown and names it in `identity`.
import {fail} from './errors.js'
import {latestWithin, anyAfter} from './ranges.js'
import {LIMITS} from './limits.js'

// mode: {window: boolean, ranges: canonical missing ranges, maxChecks: number}
export function evaluate(compiled, latest, trace, mode) {
  let budget = LIMITS.maxEvaluations
  const checks = []
  for (const event of trace) {
    const rules = compiled.triggers.get(event.step)
    if (rules !== undefined) for (const rule of rules) {
      budget -= rule.require.length
      if (budget < 0) fail('evaluation limit')
      const reset = rule.reset === undefined ? undefined : latest.get(rule.reset)
      const evidence = []
      const missing = []
      let earliest = Infinity
      for (const step of rule.require) {
        const prior = latest.get(step)
        if (prior && (!reset || prior.seq > reset.seq)) {
          evidence.push({step, id: prior.id})
          if (prior.seq < earliest) earliest = prior.seq
        } else missing.push(step)
      }
      if (checks.length >= mode.maxChecks) fail('check limit')
      const status = !compiled.complete ? 'unknown' : missing.length ? 'gap' : 'observed'
      const check = {rule: rule.id, trigger: event.id, reset: reset?.id ?? null, evidence, missing, status}
      if (mode.window) {
        // A lost event can change this check only inside the open interval (low, trigger):
        // a hidden reset after the observed one, a hidden requirement after an observed witness,
        // or a hidden requirement that fills a gap. Outside it, every completion agrees.
        const low = rule.reset !== undefined ? (reset ? reset.seq : -1) : missing.length ? -1 : earliest
        check.hidden = latestWithin(mode.ranges, low + 1, event.seq - 1)
        if (check.hidden) check.status = 'unknown'
        const doubts = doubtsOf(rule, event, reset, evidence, latest)
        if (doubts.length) {
          check.status = 'unknown'
          check.identity = {reason: 'identity-horizon', unverified: doubts}
        }
      }
      checks.push(check)
    }
    if (compiled.steps.has(event.step))
      latest.set(event.step, {id: event.id, seq: event.seq, verified: event.verified !== false})
  }
  return checks
}

function doubtsOf(rule, event, reset, evidence, latest) {
  const doubts = []
  if (event.verified === false) doubts.push({role: 'trigger', step: rule.before, id: event.id})
  if (reset?.verified === false) doubts.push({role: 'reset', step: rule.reset, id: reset.id})
  for (const {step, id} of evidence)
    if (latest.get(step).verified === false) doubts.push({role: 'evidence', step, id})
  return doubts
}

// Rules with no checkpoint since their own latest reset. With missing ranges, a rule whose state a
// lost trigger or reset could flip is undetermined instead of listed either way. An unverified
// trigger or reset that decides the state has the same effect.
export function pending(compiled, latest, ranges) {
  const untriggered = []
  const undetermined = []
  for (const rule of compiled.rules) {
    const trigger = latest.get(rule.before)
    const reset = rule.reset === undefined ? undefined : latest.get(rule.reset)
    if (!trigger || (reset && reset.seq > trigger.seq)) {
      // Without a verified reset, a lost trigger counts wherever it was.
      const low = reset?.verified ? reset.seq : -1
      if (anyAfter(ranges, low) || (trigger && !reset.verified)) undetermined.push(rule.id)
      else untriggered.push(rule.id)
    } else if (trigger.verified === false || (rule.reset !== undefined && anyAfter(ranges, trigger.seq)))
      undetermined.push(rule.id)
  }
  return {untriggered, undetermined}
}
