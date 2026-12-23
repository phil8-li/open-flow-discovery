// Validation shared by every entry point. One authorized stream at a time. Order is the source
// sequence, not arrival time. Fields and array elements are read as own properties only, so a
// polluted Object.prototype or Array.prototype cannot supply a missing step, reset, scope or a
// hole in a caller array. Accepted numbers are normalized with `+ 0`, so -0 never reaches output.
import {fail} from './errors.js'

export const isCode = x => typeof x === 'string' && x.trim().length > 0
export const isKey = x => isCode(x) || (Number.isSafeInteger(x) && x > 0)
export const isSeq = x => Number.isSafeInteger(x) && x >= 0
export const isObject = x => x !== null && typeof x === 'object'
export const isRecord = x => isObject(x) && !Array.isArray(x)
export const own = (value, key) => (Object.hasOwn(value, key) ? value[key] : undefined)
export const onlyKeys = (value, allowed) => Object.keys(value).every(k => allowed.has(k))
export const exactKeys = (value, allowed) =>
  onlyKeys(value, allowed) && Object.keys(value).length === allowed.size

// A dense copy of a non-empty list of unique codes, or null. Holes count as invalid entries, even
// when a prototype defines that index.
export function codeList(list) {
  if (!Array.isArray(list) || !list.length) return null
  const copy = []
  for (let i = 0; i < list.length; i++) {
    const item = own(list, i)
    if (!isCode(item)) return null
    copy.push(item)
  }
  return new Set(copy).size === copy.length ? copy : null
}

// Validate, deduplicate exact replays by id and sort by sequence. Returns fresh {id, step, seq}
// records; caller objects and unrelated metadata are never kept.
// `known` (optional) lists validated {id, step, seq} records that precede `events`, such as the
// events a snapshot retains. They take part in the replay and sequence checks exactly as earlier
// events of one batch would, and they are included in the returned trace.
// `lookup` (optional) returns the {seq, step} already on record for an id outside `known`, or
// undefined. A record that disagrees is a conflicting replay, with the same precedence.
export function normalize(events, scope, known = [], lookup = undefined) {
  if (!Array.isArray(events) || !isCode(scope)) fail('invalid stream')
  const seen = new Map()
  for (const record of known) seen.set(record.id, record)
  for (let i = 0; i < events.length; i++) {
    const event = own(events, i)
    if (!isObject(event)) fail('invalid stream')
    const id = own(event, 'id')
    const step = own(event, 'step')
    const declared = own(event, 'seq')
    if (own(event, 'stream') !== scope || !isKey(id) || !isSeq(declared) || !isCode(step))
      fail('invalid stream')
    const seq = declared + 0
    const previous = seen.get(id) ?? lookup?.(id)
    if (previous !== undefined && (previous.step !== step || previous.seq !== seq)) fail('conflicting replay')
    if (!seen.has(id)) seen.set(id, {id, step, seq})
  }
  const trace = [...seen.values()].sort((a, b) => a.seq - b.seq)
  for (let i = 1; i < trace.length; i++)
    if (trace[i - 1].seq === trace[i].seq) fail('ambiguous sequence')
  return trace
}

const POLICY_KEYS = new Set(['scope', 'complete', 'rules', 'version'])
const RULE_KEYS = new Set(['id', 'before', 'require', 'reset'])

// Compile a policy into frozen rules indexed by trigger. `strict` is used by the window and
// snapshot APIs: it also rejects unknown policy keys and validates the optional version, then the
// rules, then the scope, so the order matches inspect, which checks the scope with the events.
// inspect keeps the 0.3 behavior (extra policy keys ignored).
export function compilePolicy(policy, strict = false) {
  if (!isRecord(policy)) fail('invalid policy')
  if (strict && !onlyKeys(policy, POLICY_KEYS)) fail('invalid policy')
  const scope = own(policy, 'scope')
  const complete = own(policy, 'complete')
  const rules = own(policy, 'rules')
  if (typeof complete !== 'boolean' || !Array.isArray(rules) || !rules.length) fail('invalid policy')
  let version = null
  if (strict) {
    const declared = own(policy, 'version')
    if (declared !== undefined) {
      if (!isCode(declared) && !isSeq(declared)) fail('invalid policy')
      version = typeof declared === 'number' ? declared + 0 : declared
    }
  }
  const ids = new Set()
  const triggers = new Map()
  const steps = new Set()
  const list = []
  for (let i = 0; i < rules.length; i++) {
    const rule = own(rules, i)
    if (!isObject(rule)) fail('invalid rule')
    if (!onlyKeys(rule, RULE_KEYS)) fail('unknown rule field')
    const id = own(rule, 'id')
    const before = own(rule, 'before')
    const reset = own(rule, 'reset')
    const needs = codeList(own(rule, 'require'))
    if (!isCode(id) || ids.has(id) || !isCode(before) || !needs || needs.includes(before) ||
        (reset !== undefined && (!isCode(reset) || reset === before || needs.includes(reset))))
      fail('invalid rule')
    ids.add(id)
    const compiled = Object.freeze({id, before, require: Object.freeze(needs), reset})
    list.push(compiled)
    if (!triggers.has(before)) triggers.set(before, [])
    triggers.get(before).push(compiled)
    steps.add(before)
    for (const step of needs) steps.add(step)
    if (reset !== undefined) steps.add(reset)
  }
  if (strict && !isCode(scope)) fail('invalid stream')
  return {scope, complete, version, rules: list, triggers, steps}
}

// Freeze a freshly built output tree. Outputs never contain caller objects, only primitives.
export function deepFreeze(value) {
  const stack = [value]
  const seen = new Set()
  while (stack.length) {
    const item = stack.pop()
    if (!isObject(item) || seen.has(item)) continue
    seen.add(item)
    Object.freeze(item)
    for (const key of Object.keys(item)) stack.push(item[key])
  }
  return value
}
