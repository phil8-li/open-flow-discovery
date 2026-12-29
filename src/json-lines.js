// Strict RFC 8259 JSON parser with 1-based line tracking, duplicate-key rejection and a bounded
// nesting depth (default 64). Every syntax violation throws FlowError('malformed log', line).
import {fail} from './errors.js'

const HEX = /^[0-9a-fA-F]{4}$/

export function parseJsonWithLines(text, maxDepth = 64) {
  if (typeof text !== 'string') fail('malformed log', 1)
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const len = text.length
  let line = 1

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

  const readString = () => {
    const startLine = line
    pos++ // consume opening "
    let out = ''
    let chunkStart = pos
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x22) {
        out += text.slice(chunkStart, pos)
        pos++
        return {type: 'string', value: out, line: startLine}
      }
      if (c === 0x5c) {
        out += text.slice(chunkStart, pos)
        pos++
        if (pos >= len) fail('malformed log', startLine)
        const esc = text.charCodeAt(pos)
        pos++
        switch (esc) {
          case 0x22: out += '"'; break
          case 0x5c: out += '\\'; break
          case 0x2f: out += '/'; break
          case 0x62: out += '\b'; break
          case 0x66: out += '\f'; break
          case 0x6e: out += '\n'; break
          case 0x72: out += '\r'; break
          case 0x74: out += '\t'; break
          case 0x75: {
            const hex = text.slice(pos, pos + 4)
            if (hex.length !== 4 || !HEX.test(hex)) fail('malformed log', startLine)
            out += String.fromCharCode(parseInt(hex, 16))
            pos += 4
            break
          }
          default: fail('malformed log', startLine)
        }
        chunkStart = pos
        continue
      }
      if (c < 0x20) fail('malformed log', startLine)
      pos++
    }
    fail('malformed log', startLine)
  }

  const readNumber = () => {
    const startLine = line
    const start = pos
    if (text.charCodeAt(pos) === 0x2d) pos++
    if (pos >= len) fail('malformed log', startLine)
    const first = text.charCodeAt(pos)
    if (first === 0x30) {
      pos++
    } else if (first >= 0x31 && first <= 0x39) {
      pos++
      while (pos < len) {
        const d = text.charCodeAt(pos)
        if (d < 0x30 || d > 0x39) break
        pos++
      }
    } else {
      fail('malformed log', startLine)
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++
      const fracStart = pos
      while (pos < len) {
        const d = text.charCodeAt(pos)
        if (d < 0x30 || d > 0x39) break
        pos++
      }
      if (pos === fracStart) fail('malformed log', startLine)
    }
    if (pos < len) {
      const e = text.charCodeAt(pos)
      if (e === 0x65 || e === 0x45) {
        pos++
        if (pos < len) {
          const s = text.charCodeAt(pos)
          if (s === 0x2b || s === 0x2d) pos++
        }
        const expStart = pos
        while (pos < len) {
          const d = text.charCodeAt(pos)
          if (d < 0x30 || d > 0x39) break
          pos++
        }
        if (pos === expStart) fail('malformed log', startLine)
      }
    }
    const raw = text.slice(start, pos)
    const value = Number(raw) + 0
    return {type: 'number', value, line: startLine}
  }

  const readValue = depth => {
    skipWs()
    if (pos >= len) fail('malformed log', line)
    const c = text.charCodeAt(pos)
    if (c === 0x7b) { // {
      const nextDepth = depth + 1
      if (nextDepth > maxDepth) fail('malformed log', line)
      const startLine = line
      pos++
      const entries = new Map()
      skipWs()
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++
        return {type: 'object', entries, line: startLine}
      }
      while (true) {
        skipWs()
        if (pos >= len || text.charCodeAt(pos) !== 0x22) fail('malformed log', line)
        const keyNode = readString()
        if (entries.has(keyNode.value)) fail('malformed log', keyNode.line)
        skipWs()
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) fail('malformed log', line)
        pos++
        const valueNode = readValue(nextDepth)
        entries.set(keyNode.value, {keyLine: keyNode.line, node: valueNode})
        skipWs()
        if (pos >= len) fail('malformed log', line)
        const sep = text.charCodeAt(pos)
        if (sep === 0x7d) {
          pos++
          return {type: 'object', entries, line: startLine}
        }
        if (sep !== 0x2c) fail('malformed log', line)
        pos++
      }
    }
    if (c === 0x5b) { // [
      const nextDepth = depth + 1
      if (nextDepth > maxDepth) fail('malformed log', line)
      const startLine = line
      pos++
      const items = []
      skipWs()
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++
        return {type: 'array', items, line: startLine}
      }
      while (true) {
        items.push(readValue(nextDepth))
        skipWs()
        if (pos >= len) fail('malformed log', line)
        const sep = text.charCodeAt(pos)
        if (sep === 0x5d) {
          pos++
          return {type: 'array', items, line: startLine}
        }
        if (sep !== 0x2c) fail('malformed log', line)
        pos++
      }
    }
    if (c === 0x22) return readString()
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return readNumber()
    if (text.startsWith('true', pos)) {
      const startLine = line
      pos += 4
      return {type: 'boolean', value: true, line: startLine}
    }
    if (text.startsWith('false', pos)) {
      const startLine = line
      pos += 5
      return {type: 'boolean', value: false, line: startLine}
    }
    if (text.startsWith('null', pos)) {
      const startLine = line
      pos += 4
      return {type: 'null', value: null, line: startLine}
    }
    fail('malformed log', line)
  }

  const root = readValue(0)
  skipWs()
  if (pos < len) fail('malformed log', line)
  return root
}
