// FL-05: inspect a window whose coverage has explicit holes.
import {fingerprint, withHistory} from './history.js'
import {fail, guard} from './errors.js'
import {compilePolicy, deepFreeze, isRecord, normalize, onlyKeys, own} from './input.js'
import {contains, parseRanges} from './ranges.js'
import {evaluate, pending} from './engine.js'
import {LIMITS} from './limits.js'

const OPTION_KEYS = new Set(['missing', 'maxChecks'])

export function parseOptions(options, allowed = OPTION_KEYS) {
  if (options === undefined) return {ranges: [], maxChecks: LIMITS.maxChecks}
  if (!isRecord(options) || !onlyKeys(options, allowed)) fail('invalid options')
  const maxChecks = own(options, 'maxChecks')
  // 1 to LIMITS.maxChecks, the same range the CLI accepts for --max-checks.
  if (maxChecks !== undefined && !(Number.isSafeInteger(maxChecks) && maxChecks > 0 && maxChecks <= LIMITS.maxChecks))
    fail('invalid options')
  return {ranges: parseRanges(own(options, 'missing')), maxChecks: maxChecks ?? LIMITS.maxChecks}
}

// `compacted` is set only when a snapshot has summarized old ranges (FL-08), so every other report
// keeps the exact 0.4 shape.
export function buildReport(compiled, latest, ranges, checks, compacted = null) {
  const {untriggered, undetermined} = pending(compiled, latest, ranges)
  const coverage = compacted === null ? {missing: ranges} : {missing: ranges, compacted}
  return {complete: compiled.complete, checks, untriggered, undetermined, coverage}
}

export function inspectWindow(events, policy, options) {
  return guard(() => {
    const compiled = compilePolicy(policy, true)
    const {ranges, maxChecks} = parseOptions(options)
    const trace = normalize(events, compiled.scope)
    for (const event of trace) if (contains(ranges, event.seq)) fail('event inside missing range')
    const latest = new Map()
    const checks = evaluate(compiled, latest, trace, {window: true, ranges, maxChecks})
    return deepFreeze(withHistory(buildReport(compiled, latest, ranges, checks), fingerprint(trace)))
  })
}

export function normalizeRanges(ranges) {
  return guard(() => {
    if (ranges === undefined) fail('invalid range')
    return deepFreeze(parseRanges(ranges))
  })
}
