// FL-06: bounded output. The exact UTF-8 size of JSON.stringify(value, null, space) is measured
// first, without building any output text, and the walk stops as soon as the budget is exceeded.
// Only a report that fits is serialized, so a huge report is never materialized.
import {fail, guard} from './errors.js'
import {isRecord, onlyKeys, own, isSeq} from './input.js'
import {LIMITS} from './limits.js'

const OVER = Symbol('over budget')

// UTF-8 bytes of a JS string. A lone surrogate counts as U+FFFD (3 bytes), as Buffer.byteLength does.
export function utf8Length(text) {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length &&
             text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

// UTF-8 bytes of JSON.stringify(text): quotes, short escapes, \u00XX for other controls and
// \uXXXX for lone surrogates (well-formed JSON.stringify, ES2019).
function quotedLength(text) {
  let bytes = 2
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x22 || c === 0x5c) bytes += 2
    else if (c < 0x20) bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6
    else if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        bytes += 4
        i++
      } else bytes += 6
    } else if (c >= 0xdc00 && c <= 0xdfff) bytes += 6
    else bytes += 3
  }
  return bytes
}

const omitted = x => x === undefined || typeof x === 'function' || typeof x === 'symbol'

// Plain JSON data only: plain objects, arrays, strings, finite or non-finite numbers, booleans and
// null. toJSON, class instances, BigInt and cycles are rejected as 'invalid report'.
function measure(value, space, limit) {
  const cache = new Map()
  const ancestors = new Set()
  let total = 0
  const add = n => {
    total += n
    if (total > limit) throw OVER
  }
  const quoted = text => {
    // Every UTF-16 code unit encodes to at least one byte, so a string that cannot fit even at
    // that lower bound fails before it is scanned.
    if (total + text.length + 2 > limit) throw OVER
    if (text.length < 32) return quotedLength(text)
    let n = cache.get(text)
    if (n === undefined) cache.set(text, (n = quotedLength(text)))
    return n
  }
  const walk = (item, depth) => {
    switch (typeof item) {
      case 'string': return add(quoted(item))
      case 'number': return add(Number.isFinite(item) ? String(item).length : 4)
      case 'boolean': return add(item ? 4 : 5)
      case 'object': break
      default: fail('invalid report')
    }
    if (item === null) return add(4)
    if (ancestors.has(item) || typeof item.toJSON === 'function') fail('invalid report')
    const array = Array.isArray(item)
    const proto = Object.getPrototypeOf(item)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      fail('invalid report')
    ancestors.add(item)
    const inner = space * (depth + 1)
    if (array) {
      const n = item.length
      if (n === 0) add(2)
      else {
        // brackets and commas, plus a newline and indent per item and before the closing bracket
        add(space ? 3 + n * (1 + inner) + (n - 1) + space * depth : 2 + (n - 1))
        for (let i = 0; i < n; i++) {
          // Not an own read, on purpose: JSON.stringify reads inherited elements of a hole too,
          // and the measurement must match its output byte for byte.
          const element = item[i]
          if (omitted(element)) add(4)
          else walk(element, depth + 1)
        }
      }
    } else {
      let count = 0
      for (const key of Object.keys(item)) {
        const element = item[key]
        if (omitted(element)) continue
        // comma, newline and indent, quoted key, colon and its space
        add((count ? 1 : 0) + (space ? 1 + inner : 0) + quoted(key) + (space ? 2 : 1))
        walk(element, depth + 1)
        count++
      }
      add(count === 0 || !space ? 2 : 3 + space * depth)
    }
    ancestors.delete(item)
  }
  if (omitted(value)) fail('invalid report')
  walk(value, 0)
  return total
}

const ENCODE_KEYS = new Set(['maxOutputBytes', 'space'])
const LENGTH_KEYS = new Set(['space'])
const validSpace = space => Number.isInteger(space) && space >= 0 && space <= 10

// undefined means the default; any other value, null included, must be valid.
function parseEncodeOptions(options, allowed) {
  if (options === undefined) return {maxOutputBytes: LIMITS.maxOutputBytes, space: 0}
  if (!isRecord(options) || !onlyKeys(options, allowed)) fail('invalid options')
  const bytes = own(options, 'maxOutputBytes')
  const space = own(options, 'space')
  const maxOutputBytes = bytes === undefined ? LIMITS.maxOutputBytes : bytes
  if (!isSeq(maxOutputBytes) || maxOutputBytes > LIMITS.maxOutputBytesCeiling) fail('invalid options')
  if (space !== undefined && !validSpace(space)) fail('invalid options')
  return {maxOutputBytes, space: space ?? 0}
}

export function encodedLength(value, options) {
  return guard(() => measure(value, parseEncodeOptions(options, LENGTH_KEYS).space, Infinity), 'invalid report')
}

export function encodeReport(value, options) {
  return guard(() => {
    const {maxOutputBytes, space} = parseEncodeOptions(options, ENCODE_KEYS)
    let size
    try {
      size = measure(value, space, maxOutputBytes)
    } catch (error) {
      if (error === OVER) fail('output limit')
      throw error
    }
    const text = JSON.stringify(value, null, space)
    // Defense in depth: a getter that changes between the two walks cannot exceed the budget.
    if (typeof text !== 'string' || utf8Length(text) !== size) fail('invalid report')
    return text
  }, 'invalid report')
}
