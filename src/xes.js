// IEEE 1849 XES (XML) event-log parser. Small browser-safe XML reader with exact 1-based line
// reporting, 5 standard entities, numeric character references, CDATA and comments. DOCTYPE is
// rejected as malformed log. Reads direct children of <trace> and <event>, ignoring <global>.
import {fail, guard} from './errors.js'
import {codeList, deepFreeze, isCode, isRecord, onlyKeys, own} from './input.js'
import {LIMITS} from './limits.js'
import {utf8Length} from './encode.js'
import {createTimeTracker, groupByTime, orderByDocument, parseTimestamp, seqsAtTime} from './time.js'

const OPTION_KEYS = new Set(['order', 'lifecycle'])
const MAX_XML_DEPTH = 256
const ATTR_TAGS = new Set(['string', 'date', 'int', 'float', 'boolean', 'id'])

function checkLogBytes(text) {
  if (typeof text !== 'string') fail('invalid input')
  if (text.length > LIMITS.maxLogBytes) fail('log limit')
  if (text.length * 3 > LIMITS.maxLogBytes && utf8Length(text) > LIMITS.maxLogBytes) fail('log limit')
}

export function parseXesOptions(options) {
  if (options === undefined) return {order: 'time', lifecycle: undefined}
  if (!isRecord(options) || !onlyKeys(options, OPTION_KEYS)) fail('invalid options')
  const rawOrder = own(options, 'order')
  const order = rawOrder === undefined ? 'time' : rawOrder
  if (order !== 'time' && order !== 'document') fail('invalid options')
  const rawLifecycle = own(options, 'lifecycle')
  let lifecycle
  if (rawLifecycle === undefined) {
    lifecycle = undefined
  } else if (rawLifecycle === 'all') {
    lifecycle = 'all'
  } else {
    const list = codeList(rawLifecycle)
    if (list === null) fail('invalid options')
    lifecycle = new Set(list.map(v => v.toLowerCase()))
  }
  return {order, lifecycle}
}

// XML 1.0 NameStartChar and NameChar, including supplementary code points.
const nameStart = /[:A-Z_a-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02ff\u0370-\u037d\u037f-\u1fff\u200c-\u200d\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd\u{10000}-\u{effff}]/u
const xmlName = new RegExp(nameStart.source + '(?:' + nameStart.source + '|[-.0-9·\\u0300-\\u036f\\u203f-\\u2040])*', 'uy')

function isWs(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
}

function isValidXmlCodePoint(cp) {
  return cp === 0x09 || cp === 0x0a || cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
}

function decodeEntities(raw, startLine) {
  if (!raw.includes('&')) return raw
  let out = ''
  let i = 0
  let line = startLine
  const len = raw.length
  while (i < len) {
    const c = raw.charCodeAt(i)
    if (c === 0x0a) {
      out += '\n'
      line++
      i++
      continue
    }
    if (c === 0x0d) {
      out += '\r'
      line++
      i++
      if (i < len && raw.charCodeAt(i) === 0x0a) {
        out += '\n'
        i++
      }
      continue
    }
    if (c !== 0x26) {
      out += raw[i]
      i++
      continue
    }
    const semi = raw.indexOf(';', i + 1)
    if (semi === -1) fail('malformed log', line)
    const body = raw.slice(i + 1, semi)
    if (body === 'amp') out += '&'
    else if (body === 'lt') out += '<'
    else if (body === 'gt') out += '>'
    else if (body === 'quot') out += '"'
    else if (body === 'apos') out += "'"
    else if (body.length > 1 && body.charCodeAt(0) === 0x23) {
      let cp = -1
      if (body.charCodeAt(1) === 0x78) {
        const hex = body.slice(2)
        if (/^[0-9a-fA-F]{1,6}$/.test(hex)) cp = parseInt(hex, 16)
      } else {
        const dec = body.slice(1)
        if (/^[0-9]{1,7}$/.test(dec)) cp = parseInt(dec, 10)
      }
      if (!isValidXmlCodePoint(cp)) fail('malformed log', line)
      out += String.fromCodePoint(cp)
    } else {
      fail('malformed log', line)
    }
    i = semi + 1
  }
  return out
}

function parseXml(text, handlers) {
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let pos = start
  const len = text.length
  let line = 1
  const stack = []
  let rootSeen = false

  const advanceRange = (from, to) => {
    for (let i = from; i < to; i++) {
      const c = text.charCodeAt(i)
      if (c === 0x0a) line++
      else if (c === 0x0d) {
        line++
        if (i + 1 < to && text.charCodeAt(i + 1) === 0x0a) i++
      }
    }
  }

  const skipWs = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x20 || c === 0x09) {
        pos++
      } else if (c === 0x0a) {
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
  }

  const readName = () => {
    xmlName.lastIndex = pos
    const match = xmlName.exec(text)
    if (!match) fail('malformed log', line)
    pos = xmlName.lastIndex
    return match[0]
  }

  while (pos < len) {
    const c = text.charCodeAt(pos)
    if (c === 0x3c) { // <
      const openLine = line
      if (pos + 1 >= len) fail('malformed log', openLine)
      const next = text.charCodeAt(pos + 1)
      if (next === 0x3f) { // <? processing instruction / xml decl
        const end = text.indexOf('?>', pos + 2)
        const declaration = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])[A-Za-z][A-Za-z0-9._-]*\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\3)?[ \t\r\n]*\?>$/
        const begin = pos
        pos += 2
        const target = readName()
        if (end === -1 || (pos !== end && !isWs(text.charCodeAt(pos)))) fail('malformed log', openLine)
        if (target.toLowerCase() === 'xml' && (begin !== start || !declaration.test(text.slice(begin, end + 2))))
          fail('malformed log', openLine)
        advanceRange(pos, end)
        pos = end + 2
        continue
      }
      if (next === 0x21) { // <! comment, CDATA, or DOCTYPE
        if (text.startsWith('<!--', pos)) {
          const end = text.indexOf('-->', pos + 4)
          if (end === -1) fail('malformed log', openLine)
          if (text.indexOf('--', pos + 4) < end) fail('malformed log', openLine)
          advanceRange(pos + 4, end)
          pos = end + 3
          continue
        }
        if (text.startsWith('<![CDATA[', pos)) {
          if (stack.length === 0) fail('malformed log', openLine)
          const end = text.indexOf(']]>', pos + 9)
          if (end === -1) fail('malformed log', openLine)
          const body = text.slice(pos + 9, end)
          advanceRange(pos + 9, end)
          pos = end + 3
          handlers.onText(stack, body)
          continue
        }
        // DOCTYPE and any other <! declaration are rejected.
        fail('malformed log', openLine, text.startsWith('<!DOCTYPE', pos) ? 'doctype' : undefined)
      }
      if (next === 0x2f) { // </ closing tag
        pos += 2
        const name = readName()
        skipWs()
        if (pos >= len || text.charCodeAt(pos) !== 0x3e) fail('malformed log', openLine)
        pos++
        if (stack.length === 0 || stack[stack.length - 1].name !== name) fail('malformed log', openLine)
        const closed = stack.pop()
        handlers.onClose(closed, stack, openLine)
        continue
      }

      // Opening or self-closing tag.
      if (stack.length === 0) {
        if (rootSeen) fail('malformed log', openLine)
        rootSeen = true
      }
      if (stack.length >= MAX_XML_DEPTH) fail('malformed log', openLine)
      pos++
      const name = readName()
      const attrs = new Map()
      let selfClosing = false
      while (true) {
        const hadWs = pos < len && isWs(text.charCodeAt(pos))
        skipWs()
        if (pos >= len) fail('malformed log', openLine)
        const ch = text.charCodeAt(pos)
        if (ch === 0x3e) {
          pos++
          break
        }
        if (ch === 0x2f) {
          if (pos + 1 >= len || text.charCodeAt(pos + 1) !== 0x3e) fail('malformed log', line)
          pos += 2
          selfClosing = true
          break
        }
        if (!hadWs) fail('malformed log', line)
        const attrLine = line
        const attrName = readName()
        if (attrs.has(attrName)) fail('malformed log', attrLine)
        skipWs()
        if (pos >= len || text.charCodeAt(pos) !== 0x3d) fail('malformed log', line)
        pos++
        skipWs()
        if (pos >= len) fail('malformed log', line)
        const quote = text.charCodeAt(pos)
        if (quote !== 0x22 && quote !== 0x27) fail('malformed log', line)
        pos++
        const valLine = line
        const valStart = pos
        while (pos < len) {
          const vc = text.charCodeAt(pos)
          if (vc === quote) break
          if (vc === 0x3c) fail('malformed log', line)
          if (vc === 0x0a) line++
          else if (vc === 0x0d) {
            line++
            if (pos + 1 < len && text.charCodeAt(pos + 1) === 0x0a) pos++
          }
          pos++
        }
        if (pos >= len) fail('malformed log', valLine)
        const rawVal = text.slice(valStart, pos)
        pos++
        attrs.set(attrName, decodeEntities(rawVal, valLine))
      }

      const node = {name, attrs, line: openLine, text: ''}
      handlers.onOpen(node, stack)
      if (selfClosing) {
        handlers.onClose(node, stack, openLine)
      } else {
        stack.push(node)
      }
    } else {
      const textStart = pos
      const textLine = line
      while (pos < len && text.charCodeAt(pos) !== 0x3c) {
        const tc = text.charCodeAt(pos)
        if (tc === 0x0a) line++
        else if (tc === 0x0d) {
          line++
          if (pos + 1 < len && text.charCodeAt(pos + 1) === 0x0a) pos++
        }
        pos++
      }
      const raw = text.slice(textStart, pos)
      if (stack.length === 0) {
        if (/[^ \t\r\n]/.test(raw)) fail('malformed log', textLine)
      } else {
        if (raw.includes(']]>')) fail('malformed log', textLine)
        handlers.onText(stack, decodeEntities(raw, textLine))
      }
    }
  }

  if (stack.length > 0) fail('malformed log', stack[stack.length - 1].line)
  if (!rootSeen) fail('malformed log', 1)
}

const localName = name => name.slice(name.indexOf(':') + 1)

export function parseXesInternal(text, parsedOptions) {
  checkLogBytes(text)
  // XML character restrictions apply even inside comments and CDATA.
  let line = 1
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)
    if (!isValidXmlCodePoint(cp)) fail('malformed log', line)
    if (cp === 13 || (cp === 10 && text.charCodeAt(i - 1) !== 13)) line++
    if (cp > 0xffff) i++
  }
  const {order, lifecycle} = parsedOptions
  const tracker = createTimeTracker()
  const rawTraces = []
  const seenTraceNames = new Set()
  let skippedLifecycle = 0
  let eventCounter = 0
  let totalEvents = 0
  let fileIndex = 0

  let currentTrace = null
  let currentEvent = null
  // An event outside every trace, or one that this reader does not recognize because of a wrapper or a
  // namespace prefix. It is not counted, so it is noted.
  let stray = null
  const notes = []
  const isStrayAttribute = (node, parent) =>
    stray !== null && parent === stray.node && ATTR_TAGS.has(localName(node.name)) && node.attrs.get('key') === 'concept:name'

  // A left-out event never failed on its time, and it still does not.
  const readTime = event => {
    try {
      return parseTimestamp(event.rawTime, event.line)
    } catch {
      return null
    }
  }

  const isDirectChildOfTrace = stack =>
    stack.length === 2 && stack[0].name === 'log' && stack[1].name === 'trace'
  const isDirectChildOfEvent = stack =>
    stack.length === 3 && stack[0].name === 'log' && stack[1].name === 'trace' && stack[2].name === 'event'

  parseXml(text, {
    onOpen(node, stack) {
      if (stack.length === 0) {
        if (node.name !== 'log') fail('malformed log', node.line)
        return
      }
      if (stack.length === 1 && stack[0].name === 'log' && node.name === 'trace') {
        currentTrace = {name: undefined, nameLine: 0, line: node.line, items: [], maxStart: null, counted: [], dropped: []}
        return
      }
      if (isDirectChildOfTrace(stack) && node.name === 'event') {
        eventCounter++
        currentEvent = {
          id: `E${eventCounter}`,
          line: node.line,
          step: undefined,
          rawTime: undefined,
          timeLine: 0,
          transition: undefined,
        }
        return
      }
      if (stray === null && currentEvent === null && localName(node.name) === 'event')
        stray = {node, step: undefined}
    },
    onText(stack, chunk) {
      const top = stack[stack.length - 1]
      if (isStrayAttribute(top, stack[stack.length - 2])) top.text += chunk
      if (ATTR_TAGS.has(top.name)) {
        const parentDepth = stack.length - 1
        if ((parentDepth === 2 && stack[0].name === 'log' && stack[1].name === 'trace') ||
            (parentDepth === 3 && stack[0].name === 'log' && stack[1].name === 'trace' && stack[2].name === 'event')) {
          top.text += chunk
        }
      }
    },
    onClose(node, stack) {
      // Note: `stack` is the ancestor stack AFTER popping `node`.
      if (stray !== null) {
        if (node === stray.node) {
          if (isCode(stray.step)) notes.push({note: 'unplaced-event', step: stray.step, line: node.line})
          stray = null
        } else if (isStrayAttribute(node, stack[stack.length - 1]))
          stray.step ??= node.attrs.has('value') ? node.attrs.get('value') : node.text
        return
      }
      if (isDirectChildOfTrace(stack)) {
        if (node.name === 'event') {
          const ev = currentEvent
          currentEvent = null
          if (!isCode(ev.step)) fail('invalid record', ev.line)
          if (ev.transition !== undefined) {
            if (!isCode(ev.transition)) fail('invalid record', ev.line)
            const lower = ev.transition.toLowerCase()
            if (lifecycle === undefined) {
              if (lower !== 'complete') fail('lifecycle required', ev.transitionLine)
            } else if (lifecycle !== 'all' && !lifecycle.has(lower)) {
              skippedLifecycle++
              currentTrace.dropped.push({step: ev.step, line: ev.line, lifecycle: ev.transition,
                time: order === 'time' ? readTime(ev) : null, before: currentTrace.items.length})
              return
            }
          }
          let parsedTime = null
          if (order === 'time') {
            if (ev.rawTime === undefined || ev.rawTime === '') fail('invalid timestamp', ev.line)
            parsedTime = tracker.read(ev.rawTime, ev.timeLine || ev.line)
          } else if (ev.rawTime !== undefined && ev.rawTime !== '') {
            parsedTime = tracker.read(ev.rawTime, ev.timeLine || ev.line)
            if (currentTrace.maxStart !== null && parsedTime.end <= currentTrace.maxStart)
              fail('conflicting order', ev.line)
            if (currentTrace.maxStart === null || parsedTime.start > currentTrace.maxStart)
              currentTrace.maxStart = parsedTime.start
          }
          totalEvents++
          if (totalEvents > LIMITS.maxLogEvents) fail('log limit', ev.line)
          currentTrace.items.push({
            id: ev.id,
            stream: '',
            step: ev.step,
            line: ev.line,
            fileIndex: fileIndex++,
            time: parsedTime,
          })
          if (ev.transition !== undefined && ev.transition.toLowerCase() !== 'complete')
            currentTrace.counted.push({step: ev.step, line: ev.line, lifecycle: ev.transition, id: ev.id})
          return
        }
        if (ATTR_TAGS.has(node.name) && node.attrs.get('key') === 'concept:name') {
          const value = node.attrs.has('value') ? node.attrs.get('value') : node.text
          if (currentTrace.name !== undefined || !isCode(value)) fail('invalid record', node.line)
          currentTrace.name = value
          currentTrace.nameLine = node.line
        }
        return
      }
      if (isDirectChildOfEvent(stack) && ATTR_TAGS.has(node.name)) {
        const key = node.attrs.get('key')
        if (key === undefined) return
        const value = node.attrs.has('value') ? node.attrs.get('value') : node.text
        if (key === 'concept:name') {
          if (currentEvent.step !== undefined || !isCode(value)) fail('invalid record', node.line)
          currentEvent.step = value
        } else if (key === 'time:timestamp') {
          if (currentEvent.rawTime !== undefined) fail('invalid record', node.line)
          currentEvent.rawTime = value.trim()
          currentEvent.timeLine = node.line
        } else if (key === 'lifecycle:transition') {
          if (currentEvent.transition !== undefined) fail('invalid record', node.line)
          currentEvent.transition = value.trim()
          currentEvent.transitionLine = node.line
        }
        return
      }
      if (stack.length === 1 && stack[0].name === 'log' && node.name === 'trace') {
        const trace = currentTrace
        currentTrace = null
        if (trace.name === undefined) fail('invalid record', trace.line, 'trace-name')
        if (seenTraceNames.has(trace.name)) fail('invalid record', trace.nameLine)
        seenTraceNames.add(trace.name)
        for (const item of trace.items) item.stream = trace.name
        rawTraces.push(trace)
      }
    },
  })

  const cases = rawTraces.map(trace => {
    const stream = trace.name
    const events = order === 'time' ? groupByTime(trace.items) : orderByDocument(trace.items)
    for (const {step, line, lifecycle, id} of trace.counted)
      notes.push({note: 'counted-lifecycle', step, line, stream, lifecycle, id})
    const seqOf = order === 'time' && trace.dropped.length ? seqsAtTime(trace.items, events) : null
    for (const {step, line, lifecycle, time, before} of trace.dropped)
      notes.push({note: 'dropped-lifecycle', step, line, stream, lifecycle, seq: seqOf ? seqOf(time) : before})
    return {stream, events}
  })
  const log = {
    format: 'xes',
    order,
    cases,
    skipped: {replayed: 0, lifecycle: skippedLifecycle, unrelated: 0},
  }
  if (notes.length) log.notes = notes.sort((a, b) => a.line - b.line)
  return log
}

export function parseXes(text, options) {
  return guard(() => deepFreeze(parseXesInternal(text, parseXesOptions(options))))
}
