// Independent brute-force permutation oracle for tied timestamps in EventLog cases.
// Enumerates every ordering within each overlapping seq group and compares against inspectWindow
// (complete: true) with no shared code from src/log.js.
import {inspectWindow} from '../../index.js'

function permutations(items) {
  if (items.length <= 1) return [items]
  const out = []
  for (let i = 0; i < items.length; i++) {
    const head = items[i]
    const rest = items.slice(0, i).concat(items.slice(i + 1))
    for (const tail of permutations(rest)) out.push([head, ...tail])
  }
  return out
}

// Group events by their seq number (each seq is one overlap group), in ascending seq order.
function groupBySeq(events) {
  const map = new Map()
  for (const event of events) {
    if (!map.has(event.seq)) map.set(event.seq, [])
    map.get(event.seq).push(event)
  }
  return [...map.keys()].sort((a, b) => a - b).map(seq => map.get(seq))
}

const keyOf = check => `${check.rule}\u0000${typeof check.trigger}\u0000${check.trigger}`

// Returns {worlds, checks, untriggered, undetermined} for one case's events.
// `events` is [{id, stream, step, seq, line?}] with shared seq for tied events.
// Keep group sizes small (e.g. product of factorials <= 120) so enumeration stays fast.
export function tiePermutationOracle(events, policy, stream = 's') {
  const groups = groupBySeq(events)
  const groupPerms = groups.map(group => permutations(group))
  const fullPolicy = {...policy, scope: stream, complete: true}
  const reports = []

  const expand = (index, acc) => {
    if (index === groupPerms.length) {
      const linear = acc.map((event, seq) => ({id: event.id, stream, step: event.step, seq}))
      reports.push(inspectWindow(linear, fullPolicy))
      return
    }
    for (const perm of groupPerms[index]) expand(index + 1, acc.concat(perm))
  }
  expand(0, [])

  // Build map of rule+trigger -> array of check objects across every permutation.
  const allKeys = []
  const seen = new Set()
  const byWorld = reports.map(report => {
    const map = new Map()
    for (const check of report.checks) {
      const key = keyOf(check)
      map.set(key, check)
      if (!seen.has(key)) {
        seen.add(key)
        allKeys.push(key)
      }
    }
    return map
  })

  const checks = new Map()
  for (const key of allKeys) {
    const instances = byWorld.map(map => map.get(key))
    const first = instances[0]
    const rule = policy.rules.find(r => r.id === first.rule)

    // Reset: certain only if every permutation picks the exact same reset id (or all null).
    const sameReset = instances.every(c => c.reset === first.reset && typeof c.reset === typeof first.reset)
    const reset = sameReset ? first.reset : null

    // Per required step: certain evidence only if every permutation has the same witness id;
    // certain missing only if every permutation has it missing.
    const evidence = []
    const missing = []
    let ambiguous = !sameReset
    for (const step of rule.require) {
      const statuses = instances.map(c => {
        if (c.missing.includes(step)) return {kind: 'missing'}
        const found = c.evidence.find(e => e.step === step)
        return {kind: 'evidence', id: found.id}
      })
      const head = statuses[0]
      if (head.kind === 'missing' && statuses.every(s => s.kind === 'missing')) {
        missing.push(step)
      } else if (head.kind === 'evidence' && statuses.every(s => s.kind === 'evidence' && s.id === head.id && typeof s.id === typeof head.id)) {
        evidence.push({step, id: head.id})
      } else {
        ambiguous = true
      }
    }

    let status
    if (!policy.complete || ambiguous) status = 'unknown'
    else status = missing.length > 0 ? 'gap' : 'observed'

    // Soundness check: if not ambiguous, every permutation must agree on status.
    if (!ambiguous) {
      const expectedRaw = missing.length > 0 ? 'gap' : 'observed'
      for (const c of instances) {
        if (c.status !== expectedRaw) throw new Error('oracle internal mismatch')
      }
    }

    checks.set(key, {
      rule: first.rule,
      trigger: first.trigger,
      reset,
      evidence,
      missing,
      status,
      hidden: null,
      ambiguous,
      possibleStatuses: new Set(instances.map(c => c.status)),
    })
  }

  const untriggered = []
  const undetermined = []
  for (const rule of policy.rules) {
    const votes = reports.map(report => report.untriggered.includes(rule.id))
    if (votes.every(Boolean)) untriggered.push(rule.id)
    else if (votes.some(Boolean)) undetermined.push(rule.id)
  }

  return {worlds: reports.length, checks, untriggered, undetermined}
}
