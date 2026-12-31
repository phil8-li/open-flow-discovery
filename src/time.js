// Timestamp parsing, precision intervals and order grouping for imported event logs.
// Every timestamp covers its stated precision as a half-open interval [start, end) in BigInt units
// (nanoseconds for ISO 8601, integers for plain integer timestamps). Every timestamp in one file
// must use the same kind: offset, naive (including date-only), or integer.
import {fail} from './errors.js'

const NS_SEC = 1000000000n
const NS_MIN = 60n * NS_SEC
const NS_HOUR = 3600n * NS_SEC
const NS_DAY = 86400n * NS_SEC

const INT_RE = /^(?:0|-?[1-9][0-9]{0,29})$/
const DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/
const DATETIME_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt ]([0-9]{2})(?::([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?)?(?:([Zz])|([+-])([0-9]{2})(?::?([0-9]{2}))?)?$/

const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

function validDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return false
  const limit = m === 2 && isLeap(y) ? 29 : MONTH_DAYS[m]
  return d <= limit
}

// Civil date (proleptic Gregorian, 0000-01-01 .. 9999-12-31) to days since 1970-01-01.
function daysFromCivil(y, m, d) {
  const yr = m <= 2 ? y - 1 : y
  const era = Math.floor(yr / 400)
  const yoe = yr - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

const POW10 = [
  1000000000n, 100000000n, 10000000n, 1000000n, 100000n,
  10000n, 1000n, 100n, 10n, 1n,
]

export function parseTimestamp(raw, line) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) fail('invalid timestamp', line)
    const start = BigInt(raw + 0)
    return {kind: 'integer', start, end: start + 1n}
  }
  if (typeof raw !== 'string') fail('invalid timestamp', line)
  const text = raw.trim()
  if (text.length === 0) fail('invalid timestamp', line)

  if (INT_RE.test(text)) {
    const start = BigInt(text)
    return {kind: 'integer', start, end: start + 1n}
  }

  let match = DATE_RE.exec(text)
  if (match !== null) {
    const y = Number(match[1])
    const m = Number(match[2])
    const d = Number(match[3])
    if (!validDate(y, m, d)) fail('invalid timestamp', line)
    const start = BigInt(daysFromCivil(y, m, d)) * NS_DAY
    return {kind: 'naive', start, end: start + NS_DAY}
  }

  match = DATETIME_RE.exec(text)
  if (match === null) fail('invalid timestamp', line)
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  const hh = Number(match[4])
  const hasMin = match[5] !== undefined
  const mm = hasMin ? Number(match[5]) : 0
  const hasSec = match[6] !== undefined
  const ss = hasSec ? Number(match[6]) : 0
  const frac = match[7]
  const zulu = match[8]
  const sign = match[9]

  if (!validDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) fail('invalid timestamp', line)

  let offsetNs = 0n
  let kind = 'naive'
  if (zulu !== undefined) {
    kind = 'offset'
  } else if (sign !== undefined) {
    const oh = Number(match[10])
    // +HH alone needs minutes in the time: 2026-03-02 09-05 is not clearly an offset.
    if (match[11] === undefined && !hasMin) fail('invalid timestamp', line)
    const om = Number(match[11] ?? 0)
    if (oh > 23 || om > 59) fail('invalid timestamp', line)
    kind = 'offset'
    const delta = BigInt(oh * 3600 + om * 60) * NS_SEC
    offsetNs = sign === '+' ? delta : -delta
  }

  const baseNs = BigInt(daysFromCivil(y, m, d)) * NS_DAY +
    BigInt(hh * 3600 + mm * 60 + ss) * NS_SEC - offsetNs

  let width
  let start = baseNs
  if (frac !== undefined) {
    width = POW10[frac.length]
    start = baseNs + BigInt(frac) * width
  } else if (hasSec) {
    width = NS_SEC
  } else if (hasMin) {
    width = NS_MIN
  } else {
    width = NS_HOUR
  }
  return {kind, start, end: start + width}
}

// Enforce one consistent timestamp kind across a whole file.
export function createTimeTracker() {
  let fileKind = null
  return {
    read(raw, line) {
      const parsed = parseTimestamp(raw, line)
      if (fileKind === null) fileKind = parsed.kind
      else if (parsed.kind !== fileKind) fail('invalid timestamp', line)
      return parsed
    },
  }
}

// Group a case's events by overlapping timestamp intervals in time order: sort by start, extend
// each group while the next start is strictly before the group's latest end, and order events
// inside each group by file order. Assigns seq = 0, 1, 2, ... per group.
export function groupByTime(items) {
  if (items.length === 0) return []
  const sorted = [...items].sort((a, b) =>
    a.time.start < b.time.start ? -1
      : a.time.start > b.time.start ? 1
      : a.fileIndex - b.fileIndex)
  const out = []
  let seq = 0
  let group = [sorted[0]]
  let groupEnd = sorted[0].time.end

  const flush = () => {
    if (group.length > 1) group.sort((a, b) => a.fileIndex - b.fileIndex)
    for (const item of group) {
      out.push({id: item.id, stream: item.stream, step: item.step, seq, line: item.line})
    }
    seq++
  }

  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i]
    if (item.time.start < groupEnd) {
      group.push(item)
      if (item.time.end > groupEnd) groupEnd = item.time.end
    } else {
      flush()
      group = [item]
      groupEnd = item.time.end
    }
  }
  flush()
  return out
}

// Where an event that was left out belongs in the result of groupByTime: a function from its time to
// the first seq that it can precede. A time that cannot be read or compared can precede every event.
export function seqsAtTime(items, events) {
  const seqs = new Map(events.map(event => [event.id, event.seq]))
  const ends = [] // the latest end of each group, ascending
  for (const {id, time} of items) {
    const seq = seqs.get(id)
    if (ends[seq] === undefined || time.end > ends[seq]) ends[seq] = time.end
  }
  return time => {
    if (time === null || !items.length || time.kind !== items[0].time.kind) return 0
    let lo = 0
    let hi = ends.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (ends[mid] <= time.start) lo = mid + 1
      else hi = mid
    }
    return lo
  }
}

// Check that a case's events in document order have no timestamp ending at or before an earlier
// event starts, and assign seq = 0, 1, 2, ... in file order.
export function orderByDocument(items) {
  let maxStart = null
  const out = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.time !== null) {
      if (maxStart !== null && item.time.end <= maxStart) fail('conflicting order', item.line)
      if (maxStart === null || item.time.start > maxStart) maxStart = item.time.start
    }
    out.push({id: item.id, stream: item.stream, step: item.step, seq: i, line: item.line})
  }
  return out
}
