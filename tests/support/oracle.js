// Independent oracle for inspectWindow: enumerate every possible content of the lost sequence
// numbers and run the frozen 0.3.0 inspect (complete coverage) on each completed history.
// It shares no code with src/: a check is determinate when all completions give the same value.
import {inspect as baselineInspect} from './baseline-0.3.0.js'

export function expand(ranges) {
  const seqs = []
  for (const [start, end] of ranges) for (let s = start; s <= end; s++) seqs.push(s)
  return seqs
}

const policySteps = policy => [...new Set(policy.rules.flatMap(r =>
  [r.before, ...r.require, ...(r.reset === undefined ? [] : [r.reset])]))]

// events: valid trace (unique ids and seqs); ranges: small, never containing an observed seq.
export function windowOracle(events, policy, ranges) {
  const hidden = [...new Set(expand(ranges))].sort((a, b) => a - b)
  const choices = [null, ...policySteps(policy)]
  const observed = new Set(events.map(e => e.id))
  const stream = policy.scope
  const worlds = []
  const total = choices.length ** hidden.length
  for (let w = 0; w < total; w++) {
    const extra = []
    let rest = w
    for (const seq of hidden) {
      const step = choices[rest % choices.length]
      rest = Math.floor(rest / choices.length)
      if (step !== null) extra.push({id: `hidden-${seq}`, stream, step, seq})
    }
    worlds.push(baselineInspect([...events, ...extra], {...policy, complete: true}))
  }
  const keyOf = c => `${c.rule}\u0000${typeof c.trigger}\u0000${c.trigger}`
  const base = worlds[0]
  const checks = base.checks.filter(c => observed.has(c.trigger)).map(check => {
    const same = worlds.every(world => {
      const other = world.checks.find(o => keyOf(o) === keyOf(check))
      return JSON.stringify(other) === JSON.stringify(check)
    })
    return {...check, determinate: same,
      status: !policy.complete || !same ? 'unknown' : check.status}
  })
  const untriggered = []
  const undetermined = []
  for (const rule of policy.rules) {
    const votes = worlds.map(world => world.untriggered.includes(rule.id))
    if (votes.every(Boolean)) untriggered.push(rule.id)
    else if (votes.some(Boolean)) undetermined.push(rule.id)
  }
  return {checks, untriggered, undetermined, worlds: total}
}
