// RFC 4180 CSV event-log parser. Browser-safe, zero runtime dependencies, exact 1-based line
// reporting on every error.
import {fail, guard} from './errors.js'
import {deepFreeze, isCode, isRecord, onlyKeys, own} from './input.js'
import {LIMITS} from './limits.js'
import {utf8Length} from './encode.js'
import {createTimeTracker, groupByTime, orderByDocument} from './time.js'

const OPTION_KEYS = new Set(['order', 'delimiter', 'columns'])
const COLUMN_KEYS = new Set(['case', 'activity', 'timestamp', 'id'])
const DELIMITERS = new Set([',', ';', '\t', '|'])

const ALIASES = {
  case: new Set(['case', 'case_id', 'case id', 'caseid', 'case:concept:name']),
  activity: new Set(['activity', 'step', 'event', 'concept:name']),
  timestamp: new Set(['timestamp', 'time', 'time:timestamp']),
}

function checkLogBytes(text) {
  if (typeof text !== 'string') fail('invalid input')
  if (text.length > LIMITS.maxLogBytes) fail('log limit')
  if (text.length * 3 > LIMITS.maxLogBytes && utf8Length(text) > LIMITS.maxLogBytes) fail('log limit')
}

export function parseCsvOptions(options) {
  if (options === undefined) return {order: 'time', delimiter: ',', columns: null}
  if (!isRecord(options) || !onlyKeys(options, OPTION_KEYS)) fail('invalid options')
  const rawOrder = own(options, 'order')
  const order = rawOrder === undefined ? 'time' : rawOrder
  if (order !== 'time' && order !== 'document') fail('invalid options')
  const rawDelimiter = own(options, 'delimiter')
  const delimiter = rawDelimiter === undefined ? ',' : rawDelimiter
  if (typeof delimiter !== 'string' || !DELIMITERS.has(delimiter)) fail('invalid options')
  const rawColumns = own(options, 'columns')
  let columns = null
  if (rawColumns !== undefined) {
    if (!isRecord(rawColumns) || !onlyKeys(rawColumns, COLUMN_KEYS)) fail('invalid options')
    columns = Object.create(null)
    for (const key of COLUMN_KEYS) {
      const value = own(rawColumns, key)
      if (value !== undefined) {
        if (!isCode(value)) fail('invalid options')
        columns[key] = value
      }
    }
  }
  return {order, delimiter, columns}
}

// Read one RFC 4180 record starting at pos/line, skipping empty lines first.
// Returns {fields, startLine, pos, line} or null at EOF.
export function readRecord(text, pos, line, delimCode) {
  const len = text.length
  while (pos < len) {
    const c = text.charCodeAt(pos)
    if (c === 0x0a) {
      pos++
      line++
    } else if (c === 0x0d) {
      pos++
      if (pos < len && text.charCodeAt(pos) === 0x0a) pos++
      line++
    } else {
      break
    }
  }
  if (pos >= len) return null

  const startLine = line
  const fields = []
  while (true) {
    if (pos < len && text.charCodeAt(pos) === 0x22) { // quoted field
      const openLine = line
      pos++
      let value = ''
      let chunkStart = pos
      let closed = false
      while (pos < len) {
        const c = text.charCodeAt(pos)
        if (c === 0x22) {
          value += text.slice(chunkStart, pos)
          pos++
          if (pos < len && text.charCodeAt(pos) === 0x22) {
            value += '"'
            pos++
            chunkStart = pos
            continue
          }
          closed = true
          break
        }
        if (c === 0x0a) {
          line++
          pos++
        } else if (c === 0x0d) {
          line++
          pos++
          if (pos < len && text.charCodeAt(pos) === 0x0a) pos++
        } else {
          pos++
        }
      }
      if (!closed) fail('malformed log', openLine)
      fields.push(value)
      if (pos >= len) return {fields, startLine, pos, line}
      const next = text.charCodeAt(pos)
      if (next === delimCode) {
        pos++
        continue
      }
      if (next === 0x0a) {
        pos++
        line++
        return {fields, startLine, pos, line}
      }
      if (next === 0x0d) {
        pos++
        if (pos < len && text.charCodeAt(pos) === 0x0a) pos++
        line++
        return {fields, startLine, pos, line}
      }
      fail('malformed log', line)
    } else { // unquoted field
      const start = pos
      while (pos < len) {
        const c = text.charCodeAt(pos)
        if (c === 0x22) fail('malformed log', line)
        if (c === delimCode || c === 0x0a || c === 0x0d) break
        pos++
      }
      fields.push(text.slice(start, pos))
      if (pos >= len) return {fields, startLine, pos, line}
      const next = text.charCodeAt(pos)
      if (next === delimCode) {
        pos++
        continue
      }
      if (next === 0x0a) {
        pos++
        line++
        return {fields, startLine, pos, line}
      }
      if (next === 0x0d) {
        pos++
        if (pos < len && text.charCodeAt(pos) === 0x0a) pos++
        line++
        return {fields, startLine, pos, line}
      }
    }
  }
}

function resolveColumn(trimmedHeaders, explicitName, aliasSet, required, headerLine) {
  let found = -1
  if (explicitName !== undefined) {
    for (let i = 0; i < trimmedHeaders.length; i++) {
      if (trimmedHeaders[i] === explicitName) {
        if (found !== -1) fail('unknown column', headerLine)
        found = i
      }
    }
    if (found === -1) fail('unknown column', headerLine)
    return found
  }
  if (aliasSet === null) return -1
  for (let i = 0; i < trimmedHeaders.length; i++) {
    if (aliasSet.has(trimmedHeaders[i].toLowerCase())) {
      if (found !== -1) fail('unknown column', headerLine)
      found = i
    }
  }
  if (found === -1 && required) fail('unknown column', headerLine)
  return found
}

export function parseCsvInternal(text, parsedOptions) {
  checkLogBytes(text)
  const {order, delimiter, columns} = parsedOptions
  const delimCode = delimiter.charCodeAt(0)
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let line = 1

  const header = readRecord(text, pos, line, delimCode)
  if (header === null) fail('malformed log', 1)
  pos = header.pos
  line = header.line
  const width = header.fields.length
  const trimmedHeaders = header.fields.map(h => h.trim())

  const caseIdx = resolveColumn(trimmedHeaders, columns?.case, ALIASES.case, true, header.startLine)
  const activityIdx = resolveColumn(trimmedHeaders, columns?.activity, ALIASES.activity, true, header.startLine)
  const timeIdx = resolveColumn(trimmedHeaders, columns?.timestamp, ALIASES.timestamp, order === 'time', header.startLine)
  const idIdx = resolveColumn(trimmedHeaders, columns?.id, null, false, header.startLine)

  const tracker = createTimeTracker()
  const casesMap = new Map() // stream -> {items, byId, maxStart}
  let replayed = 0
  let totalEvents = 0
  let fileIndex = 0

  while (true) {
    const record = readRecord(text, pos, line, delimCode)
    if (record === null) break
    pos = record.pos
    line = record.line
    const recLine = record.startLine
    if (record.fields.length !== width) fail('malformed log', recLine)

    const stream = record.fields[caseIdx]
    const step = record.fields[activityIdx]
    if (!isCode(stream) || !isCode(step)) fail('invalid record', recLine)

    let id
    if (idIdx >= 0) {
      id = record.fields[idIdx]
      if (!isCode(id)) fail('invalid record', recLine)
    } else {
      id = `L${recLine}`
    }

    const rawTime = timeIdx >= 0 ? record.fields[timeIdx].trim() : ''
    let parsedTime = null
    if (order === 'time') {
      if (rawTime === '') fail('invalid timestamp', recLine)
      parsedTime = tracker.read(rawTime, recLine)
    } else if (rawTime !== '') {
      parsedTime = tracker.read(rawTime, recLine)
    }

    let entry = casesMap.get(stream)
    if (entry === undefined) {
      entry = {items: [], byId: new Map(), maxStart: null}
      casesMap.set(stream, entry)
    }

    if (idIdx >= 0) {
      const prev = entry.byId.get(id)
      if (prev !== undefined) {
        const sameTime = prev.time === null
          ? parsedTime === null
          : parsedTime !== null && prev.time.start === parsedTime.start && prev.time.end === parsedTime.end
        if (prev.step === step && sameTime) {
          replayed++
          continue
        }
        fail('conflicting replay', recLine)
      }
      entry.byId.set(id, {step, time: parsedTime})
    }

    if (order === 'document' && parsedTime !== null) {
      if (entry.maxStart !== null && parsedTime.end <= entry.maxStart) fail('conflicting order', recLine)
      if (entry.maxStart === null || parsedTime.start > entry.maxStart) entry.maxStart = parsedTime.start
    }

    totalEvents++
    if (totalEvents > LIMITS.maxLogEvents) fail('log limit', recLine)
    entry.items.push({id, stream, step, line: recLine, fileIndex: fileIndex++, time: parsedTime})
  }

  const cases = []
  for (const [stream, entry] of casesMap) {
    const events = order === 'time' ? groupByTime(entry.items) : orderByDocument(entry.items)
    cases.push({stream, events})
  }
  return {
    format: 'csv',
    order,
    cases,
    skipped: {replayed, lifecycle: 0, unrelated: 0},
  }
}

export function parseCsv(text, options) {
  return guard(() => deepFreeze(parseCsvInternal(text, parseCsvOptions(options))))
}
