// The 0.3 contracts: discover and inspect. Outputs are unchanged for valid input; invalid input
// now always fails with a fixed FlowError message instead of an occasional TypeError.
import {fingerprint, withHistory} from './history.js'
import {fail, guard} from './errors.js'
import {codeList, compilePolicy, isObject, normalize, own} from './input.js'
import {evaluate, pending} from './engine.js'

export function discover(events, options) {
  return guard(() => {
    if (!isObject(options)) fail('invalid plan')
    const scope = own(options, 'scope')
    const complete = own(options, 'complete')
    const expected = codeList(own(options, 'expected'))
    if (!scope || !expected || typeof complete !== 'boolean') fail('invalid plan')
    const path = normalize(events, scope).map(e => e.step)
    const positions = new Map(expected.map((step, i) => [step, i]))
    const visited = new Set()
    const findings = []
    let highest = -1
    for (const step of path) {
      const index = positions.get(step) ?? -1
      if (index < 0) findings.push({kind: 'unexpected', step})
      if (visited.has(step)) findings.push({kind: 'repeat', step})
      if (index >= 0 && index < highest) findings.push({kind: 'backtrack', step})
      visited.add(step)
      highest = Math.max(highest, index)
    }
    for (const step of expected)
      if (!visited.has(step)) findings.push({kind: complete ? 'unobserved' : 'coverage_unknown', step})
    return {path, findings, complete}
  })
}

// Evaluate each occurrence against earlier observations, including repeated cycles.
// A reset invalidates earlier evidence only for the rule that declares it.
export function inspect(events, policy) {
  return inspectLimited(events, policy, Infinity)
}

// inspect with a check limit, for the CLI. Not exported from the package.
export function inspectLimited(events, policy, maxChecks) {
  return guard(() => {
    const compiled = compilePolicy(policy)
    const trace = normalize(events, compiled.scope)
    const latest = new Map()
    const checks = evaluate(compiled, latest, trace, {window: false, ranges: [], maxChecks})
    return withHistory({complete: compiled.complete, checks, untriggered: pending(compiled, latest, []).untriggered}, fingerprint(trace))
  })
}
