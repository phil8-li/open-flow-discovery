// Verbatim copy of index.js at 0.3.0 (commit 61fc9d2), kept as an independent reference oracle.
// Test support only; never packed. MIT, same project.
// One authorized stream at a time. Order is the source sequence, not arrival time.
const code = x => typeof x === 'string' && x.trim().length > 0
const key = x => code(x) || (Number.isSafeInteger(x) && x > 0)
function normalize(events, scope) {
  if (!Array.isArray(events) || !code(scope)) throw new Error('invalid stream')

  const seen = new Map()
  for (const {id, stream, step, seq} of events) {
    if (stream !== scope || !key(id) || !Number.isSafeInteger(seq) || seq < 0 ||
        !code(step)) throw new Error('invalid stream')
    const previous = seen.get(id)
    if (previous && (previous.step !== step || previous.seq !== seq))
      throw new Error('conflicting replay')
    seen.set(id,{id,step,seq})
  }
  const trace = [...seen.values()].sort((a,b)=>a.seq-b.seq)
  for (let i=1;i<trace.length;i++)
    if (trace[i-1].seq===trace[i].seq) throw new Error('ambiguous sequence')
  return trace
}

export function discover(events, {scope, expected, complete}) {
  if (!scope || !Array.isArray(expected) || !expected.length || !expected.every(code) ||
      new Set(expected).size !== expected.length || typeof complete !== 'boolean')
    throw new Error('invalid plan')
  const path = normalize(events,scope).map(e=>e.step)
  const positions = new Map(expected.map((step,i)=>[step,i]))
  const visited = new Set()
  const findings = []
  let highest = -1
  for (const step of path) {
    const index = positions.get(step) ?? -1
    if (index < 0) findings.push({kind:'unexpected',step})
    if (visited.has(step)) findings.push({kind:'repeat',step})
    if (index >= 0 && index < highest) findings.push({kind:'backtrack',step})
    visited.add(step)
    highest = Math.max(highest,index)
  }
  for (const step of expected)
    if (!visited.has(step)) findings.push({kind:complete?'unobserved':'coverage_unknown',step})
  return {path, findings, complete}
}

// Evaluate each occurrence against earlier observations, including repeated cycles.
// A reset invalidates earlier evidence only for the rule that declares it.
export function inspect(events, {scope, complete, rules}) {
  if (typeof complete !== 'boolean' || !Array.isArray(rules) || !rules.length)
    throw new Error('invalid policy')
  let budget = 100000
  const ids = new Set()
  const triggers = new Map()
  for (const rule of rules) {
    if (Object.keys(rule).some(k=>!['id','before','require','reset'].includes(k)))
      throw new Error('unknown rule field')
    const {id, before, require: needs, reset} = rule
    if (!code(id) || ids.has(id) || !code(before) || !Array.isArray(needs) ||
        !needs.length || !needs.every(code) || new Set(needs).size!==needs.length ||
        needs.includes(before) || (reset !== undefined &&
          (!code(reset) || reset===before || needs.includes(reset))))
      throw new Error('invalid rule')
    ids.add(id)
    if (!triggers.has(before)) triggers.set(before,[])
    triggers.get(before).push(rule)
  }
  const latest = new Map()
  const checks = []
  for (const event of normalize(events,scope)) {
    for (const rule of triggers.get(event.step) ?? []) {
      budget -= rule.require.length
      if (budget < 0) throw new Error('evaluation limit')
      const reset = latest.get(rule.reset)
      const evidence = []
      const missing = []
      for (const step of rule.require) {
        const prior = latest.get(step)
        if (prior && (!reset || prior.seq > reset.seq))
          evidence.push({step, id:prior.id})
        else missing.push(step)
      }
      checks.push({
        rule:rule.id, trigger:event.id, reset:reset?.id ?? null, evidence, missing,
        status:!complete ? 'unknown' : missing.length ? 'gap' : 'observed'
      })
    }
    latest.set(event.step,event)
  }
  return {complete,checks,untriggered:rules.filter(r=>{
    const trigger = latest.get(r.before)
    const reset = latest.get(r.reset)
    return !trigger || (reset && reset.seq > trigger.seq)
  }).map(r=>r.id)}
}
