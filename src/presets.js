// Built-in preset rules for common process checks. Each preset is a plain Rule that callers can
// pass directly to inspect, inspectWindow, inspectLog or customize with presetRule.
// Note on payment-approval: one approval covers subsequent payments until an amend resets it.
import {fail, guard} from './errors.js'
import {codeList, compilePolicy, deepFreeze, isCode, isRecord, onlyKeys, own} from './input.js'

export const PRESETS = deepFreeze({
  'release-review': {id: 'release-review', before: 'publish', require: ['review'], reset: 'edit'},
  'shipment-scan': {id: 'shipment-scan', before: 'ship', require: ['scan'], reset: 'repack'},
  'payment-approval': {id: 'payment-approval', before: 'pay', require: ['approve'], reset: 'amend'},
})

const OVERRIDE_KEYS = new Set(['id', 'before', 'require', 'reset'])

export function presetRule(name, overrides) {
  return guard(() => {
    if (typeof name !== 'string' || !Object.hasOwn(PRESETS, name)) fail('unknown preset')
    const base = PRESETS[name]
    if (overrides === undefined) return base
    if (!isRecord(overrides)) fail('invalid options')
    if (!onlyKeys(overrides, OVERRIDE_KEYS)) fail('unknown rule field')

    const rawId = own(overrides, 'id')
    const rawBefore = own(overrides, 'before')
    const rawNeeds = own(overrides, 'require')
    const rawReset = own(overrides, 'reset')

    const id = rawId === undefined ? base.id : rawId
    const before = rawBefore === undefined ? base.before : rawBefore
    const needs = rawNeeds === undefined ? [...base.require] : codeList(rawNeeds)
    if (!isCode(id) || !isCode(before) || !needs) fail('invalid rule')

    const rule = {id, before, require: needs}
    if (rawReset !== null) {
      const reset = rawReset === undefined ? base.reset
        : Array.isArray(rawReset) ? codeList(rawReset)
        : isCode(rawReset) ? rawReset : null
      if (reset === null) fail('invalid rule')
      rule.reset = reset
    }

    // Validate the resulting rule with the exact same checks as compilePolicy (overlaps, etc.).
    compilePolicy({scope: 'preset', complete: true, rules: [rule]}, false)
    return deepFreeze(rule)
  })
}
