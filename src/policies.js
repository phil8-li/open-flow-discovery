// FL-12: compare two policy versions on the same history, and return to an earlier one safely.
import {fail, FlowError, guard} from './errors.js'
import {compilePolicy, deepFreeze, isSeq, own} from './input.js'
import {digestOf, resumeInspect} from './snapshot.js'
import {inspectWindow} from './window.js'

const FIELDS = ['before', 'require', 'reset']
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function side(compiled, report) {
  const counts = {observed: 0, gap: 0, unknown: 0}
  for (const check of report.checks) counts[check.status]++
  return {version: compiled.version, digest: digestOf(compiled), complete: compiled.complete, counts,
    untriggered: report.untriggered, undetermined: report.undetermined}
}

// Both policies are evaluated from the same events and missing ranges, so every difference comes from
// the rules. Checks are matched by rule id and trigger event.
export function comparePolicies(events, before, after, options) {
  return guard(() => {
    const from = compilePolicy(before, true)
    const to = compilePolicy(after, true)
    if (from.scope !== to.scope) fail('policy scope mismatch')
    const old = inspectWindow(events, before, options)
    const next = inspectWindow(events, after, options)

    const key = check => JSON.stringify([check.rule, check.trigger])
    const oldChecks = new Map(old.checks.map(check => [key(check), check]))
    const changed = []
    const added = []
    let unchanged = 0
    for (const check of next.checks) {
      const previous = oldChecks.get(key(check))
      oldChecks.delete(key(check))
      if (previous === undefined) added.push(check)
      else if (same(previous, check)) unchanged++
      else changed.push({rule: check.rule, trigger: check.trigger, statusChanged: previous.status !== check.status,
        before: previous, after: check})
    }

    const oldRules = new Map(from.rules.map(rule => [rule.id, rule]))
    // The order of rules is part of a policy: it orders the checks.
    const shared = (list, other) => {
      const ids = new Set(other.map(rule => rule.id))
      return list.map(rule => rule.id).filter(id => ids.has(id))
    }
    const reordered = !same(shared(from.rules, to.rules), shared(to.rules, from.rules))
    const rules = {added: [], removed: [], changed: [], reordered}
    for (const rule of to.rules) {
      const previous = oldRules.get(rule.id)
      oldRules.delete(rule.id)
      if (previous === undefined) rules.added.push(rule.id)
      else {
        const fields = FIELDS.filter(field => !same(previous[field], rule[field]))
        if (fields.length) rules.changed.push({rule: rule.id, fields})
      }
    }
    rules.removed.push(...oldRules.keys())

    return deepFreeze({
      scope: to.scope,
      samePolicy: digestOf(from) === digestOf(to),
      before: side(from, old),
      after: side(to, next),
      rules,
      checks: {unchanged, changed, added, removed: [...oldChecks.values()]},
      coverage: next.coverage,
    })
  })
}

// Find the state to continue from after a return to `policy`. A snapshot belongs to one policy digest:
// state of another policy, version or stream is refused, never converted. Returns the compatible
// snapshot with the highest lastSeq, certain ones first among equals, and the first sequence number to
// replay after it.
export function rollbackTo(policy, snapshots) {
  return guard(() => {
    compilePolicy(policy, true)
    if (!Array.isArray(snapshots)) fail('invalid snapshot')
    let best = null
    const refused = []
    for (let index = 0; index < snapshots.length; index++) {
      try {
        const {snapshot, identity} = resumeInspect(own(snapshots, index), [], policy)
        const ahead = best === null ? 1 : (snapshot.lastSeq ?? -1) - (best.snapshot.lastSeq ?? -1)
        if (ahead > 0 || (ahead === 0 && identity.certain && !best.certain)) best = {index, snapshot, certain: identity.certain}
      } catch (error) {
        if (!(error instanceof FlowError)) throw error
        refused.push({index, code: error.code})
      }
    }
    if (best === null) fail('no compatible snapshot')
    const {lastSeq} = best.snapshot
    // null after the highest possible sequence number: nothing can follow it.
    const next = lastSeq === null ? 0 : lastSeq + 1
    return deepFreeze({...best, replayFrom: isSeq(next) ? next : null, refused})
  })
}
