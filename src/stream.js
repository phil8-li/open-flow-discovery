// Goal 4: bounded-memory JSON Lines streaming processor with atomic crash-resume checkpointing.
// Node.js only; exported via open-flow-discovery/stream (never imported by index.js or browser.js).
import {constants, fstatSync} from 'node:fs'
import {createHash, randomUUID} from 'node:crypto'
import {open, realpath, rename, stat, unlink} from 'node:fs/promises'
import {basename, dirname, join} from 'node:path'
import {FlowError, fail, guardAsync} from './errors.js'
import {compilePolicy, deepFreeze, exactKeys, isCode, isKey, isObject, isRecord, isSeq, onlyKeys, own} from './input.js'
import {encodeReport} from './encode.js'
import {repeatsOwnKey} from './json-lines.js'
import {LIMITS, SNAPSHOT_VERSION} from './limits.js'
import {contains, covers, parseRanges, union} from './ranges.js'
import {compact} from './compact.js'
import {provablyNew} from './identity.js'
import {effectiveReset, evaluateEvent} from './engine.js'
import {
  createSnapshotCompiled, digestOf, parseBounds, snapshotPendingCompiled, validateSnapshotCompiled,
} from './snapshot.js'
import {sha256} from './sha256.js'

const CHUNK_MAX_LINES = 32768
const CHUNK_MAX_BYTES = 8 * 1024 * 1024
const READ_BUFFER_BYTES = 256 * 1024
const WRITE_FLUSH_BYTES = 131072
const TAIL_HASH_BYTES = 65536
const DEFAULT_CHECKPOINT_EVERY = 1000000
const MULTI_WINDOW_BUDGET = 160000
const MULTI_WINDOW_CEILING = 320000
const SLAB_SLACK_BYTES = 48

const SNAPSHOT_FORMAT = 'open-flow-discovery/snapshot'
const CHECKPOINT_FORMAT = 'open-flow-discovery/stream-checkpoint'
const CHECKPOINT_VERSION = 1

const STREAM_OPTION_KEYS = new Set([
  'input', 'output', 'policy', 'checkpoint', 'checkpointEveryLines',
  'maxStreams', 'maxIdentityEntries', 'maxRanges', 'onlyReview', 'signal',
])
const POLICY_KEYS = new Set(['scope', 'complete', 'rules', 'version'])
const RANGE_LINE_KEYS = new Set(['stream', 'missing'])
const CKPT_HEADER_KEYS = new Set(['format', 'version', 'settings', 'input', 'output', 'counts', 'done'])
const CKPT_INPUT_KEYS = new Set(['bytes', 'lines', 'tail'])
const CKPT_OUTPUT_KEYS = new Set(['bytes', 'tail'])
const CKPT_COUNTS_KEYS = new Set(['events', 'replayed', 'checks', 'unverified'])
const CKPT_CHECKS_KEYS = new Set(['observed', 'gap', 'unknown'])
const CKPT_CLOSING_KEYS = new Set(['streams', 'sha256'])
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/
const HEX64_RE = /^[0-9a-f]{64}$/

const UTF8_DECODER = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

const isSignal = value =>
  isObject(value) && typeof value.aborted === 'boolean' &&
  typeof value.addEventListener === 'function' && typeof value.removeEventListener === 'function'

const isAsyncIterable = value =>
  isObject(value) && typeof value[Symbol.asyncIterator] === 'function'

async function syncDirectory(dir) {
  if (process.platform === 'win32') return
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function hashTail(handle, endOffset) {
  const start = Math.max(0, endOffset - TAIL_HASH_BYTES)
  const len = endOffset - start
  const hasher = createHash('sha256')
  if (len > 0) {
    const buf = Buffer.allocUnsafe(len)
    let readTotal = 0
    while (readTotal < len) {
      const {bytesRead} = await handle.read(buf, readTotal, len - readTotal, start + readTotal)
      if (bytesRead === 0) break
      readTotal += bytesRead
    }
    if (readTotal !== len) fail('corrupt storage')
    hasher.update(buf)
  }
  return 'sha256:' + hasher.digest('hex')
}

// Off-heap UTF-8 snapshot slab with in-place overwrite and tight compaction so 10,000 stream
// snapshots never promote strings into V8 Old Space and never waste a permanent spare buffer.
class SnapshotSlab {
  constructor() {
    this.slab = Buffer.allocUnsafe(256 * 1024)
    this.pos = 0
    this.totalBytes = 0
    this.entries = new Map() // stream -> {stream, digest, off, len, cap}
  }

  get size() {
    return this.entries.size
  }

  get(stream) {
    return this.entries.get(stream)
  }

  has(stream) {
    return this.entries.has(stream)
  }

  values() {
    return this.entries.values()
  }

  readText(entry) {
    return this.slab.toString('utf8', entry.off, entry.off + entry.len)
  }

  readBuffer(entry) {
    return this.slab.subarray(entry.off, entry.off + entry.len)
  }

  _compact(extraNeeded) {
    // Move live slots toward the start in offset order. Repeated growth of many
    // interleaved streams must not leave whole retired slabs awaiting collection.
    const entries = [...this.entries.values()].sort((a, b) => a.off - b.off)
    let p = 0
    for (const e of entries) {
      this.slab.copyWithin(p, e.off, e.off + e.len)
      e.off = p
      e.cap = e.len ? Math.min(e.cap, e.len + SLAB_SLACK_BYTES) : 0
      p += e.cap
    }
    this.pos = p
    if (p + extraNeeded > this.slab.length) {
      const size = Math.max(p + extraNeeded, this.slab.length * 2)
      const dst = Buffer.allocUnsafe(Math.min(size, LIMITS.maxStreamStateBytes + LIMITS.maxStreams * SLAB_SLACK_BYTES))
      this.slab.copy(dst, 0, 0, p)
      this.slab = dst
    }
  }

  writeSnapshot(stream, digest, snapshot, line) {
    const available = LIMITS.maxStreamStateBytes - this.totalBytes + (this.get(stream)?.len ?? 0)
    if (!available) fail('log limit', line)
    try {
      // The encoder counts escaped UTF-8 incrementally before allocating text.
      return this.set(stream, digest, encodeReport(snapshot, {maxOutputBytes: available}), line)
    } catch (error) {
      if (error.code === 'ERR_OUTPUT_LIMIT') fail('log limit', line)
      throw error
    }
  }

  set(stream, digest, snapText, errorLine) {
    const byteLen = Buffer.byteLength(snapText, 'utf8')
    const existing = this.entries.get(stream)
    const nextTotal = this.totalBytes + (existing === undefined ? byteLen : byteLen - existing.len)
    if (nextTotal > LIMITS.maxStreamStateBytes) {
      if (errorLine !== undefined) fail('log limit', errorLine)
      fail('corrupt storage')
    }
    if (existing !== undefined && byteLen <= existing.cap) {
      this.slab.write(snapText, existing.off, byteLen, 'utf8')
      existing.len = byteLen
      this.totalBytes = nextTotal
      return existing
    }
    const allocCap = byteLen + SLAB_SLACK_BYTES
    if (this.pos + allocCap > this.slab.length) {
      // The old slot is no longer live once its replacement text is ready.
      if (existing) existing.len = 0
      this._compact(allocCap)
    }
    const off = this.pos
    this.slab.write(snapText, off, byteLen, 'utf8')
    this.pos += allocCap
    this.totalBytes = nextTotal
    if (existing !== undefined) {
      existing.off = off
      existing.len = byteLen
      existing.cap = allocCap
      return existing
    }
    const entry = {stream, digest, off, len: byteLen, cap: allocCap}
    this.entries.set(stream, entry)
    return entry
  }
}

// Reusable off-heap Buffer staging check lines for one chunk so check JSON strings never pile up
// in V8 new_space or old_space. On chunk failure, reset() discards all staged bytes with 0 I/O.
class CheckOutputSlab {
  constructor() {
    this.buf = Buffer.allocUnsafe(256 * 1024)
    this.pos = 0
    this.count = 0
    this.cap = 1024
    this.lines = new Float64Array(this.cap)
    this.orders = new Int32Array(this.cap)
    this.offs = new Int32Array(this.cap)
    this.lens = new Int32Array(this.cap)
    this.stage = Buffer.allocUnsafe(WRITE_FLUSH_BYTES)
  }

  reset() {
    this.pos = 0
    this.count = 0
  }

  push(line, order, stream, check) {
    const remaining = LIMITS.maxOutputBytes - this.pos - 1
    if (remaining < 0) fail('output limit', line)
    let text
    try {
      text = encodeReport({type: 'check', stream, line, check}, {maxOutputBytes: remaining}) + '\n'
    } catch (error) {
      if (error.code === 'ERR_OUTPUT_LIMIT') fail('output limit', line)
      throw error
    }
    const byteLen = Buffer.byteLength(text, 'utf8')
    if (this.pos + byteLen > this.buf.length) {
      let next = this.buf.length + Math.max(this.buf.length >> 1, 256 * 1024)
      while (next < this.pos + byteLen) next += Math.max(next >> 1, 256 * 1024)
      const grown = Buffer.allocUnsafe(Math.min(next, LIMITS.maxOutputBytes))
      this.buf.copy(grown, 0, 0, this.pos)
      this.buf = grown
    }
    const off = this.pos
    this.buf.write(text, off, byteLen, 'utf8')
    this.pos += byteLen

    if (this.count === this.cap) {
      const nextCap = this.cap * 2
      const nl = new Float64Array(nextCap); nl.set(this.lines); this.lines = nl
      const no = new Int32Array(nextCap); no.set(this.orders); this.orders = no
      const nf = new Int32Array(nextCap); nf.set(this.offs); this.offs = nf
      const ne = new Int32Array(nextCap); ne.set(this.lens); this.lens = ne
      this.cap = nextCap
    }
    const idx = this.count++
    this.lines[idx] = line
    this.orders[idx] = order
    this.offs[idx] = off
    this.lens[idx] = byteLen
  }

  async flushTo(writeBuf, sorted) {
    if (this.count === 0) return
    if (!sorted || this.count === 1) {
      await writeBuf(this.buf.subarray(0, this.pos))
      return
    }
    const indices = new Int32Array(this.count)
    for (let i = 0; i < this.count; i++) indices[i] = i
    const {lines, orders, offs, lens, buf, stage} = this
    indices.sort((a, b) => (lines[a] - lines[b]) || (orders[a] - orders[b]))

    let p = 0
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i]
      const off = offs[idx]
      const len = lens[idx]
      if (len > stage.length) {
        if (p > 0) {
          await writeBuf(stage.subarray(0, p))
          p = 0
        }
        await writeBuf(buf.subarray(off, off + len))
        continue
      }
      if (p + len > stage.length) {
        await writeBuf(stage.subarray(0, p))
        p = 0
      }
      buf.copy(stage, p, off, off + len)
      p += len
    }
    if (p > 0) await writeBuf(stage.subarray(0, p))
  }
}

// Flat zero-object linked-list buffer for multi-stream chunks up to CHUNK_MAX_LINES lines.
// Eliminates 32,768 parsed JS objects + 10,000 per-stream JS arrays in V8 new_space.
class MultiStreamChunkBuffer {
  constructor() {
    this.slotOf = new Map() // stream -> slot index 0..slotCount-1
    this.slotCount = 0
    this.slotStream = new Array(CHUNK_MAX_LINES)
    this.head = new Int32Array(CHUNK_MAX_LINES)
    this.tail = new Int32Array(CHUNK_MAX_LINES)

    this.itemCount = 0
    this.next = new Int32Array(CHUNK_MAX_LINES)
    this.itemLine = new Float64Array(CHUNK_MAX_LINES)
    this.itemSeq = new Float64Array(CHUNK_MAX_LINES) // -1 marks a range line
    this.itemId = new Array(CHUNK_MAX_LINES)
    this.itemStep = new Array(CHUNK_MAX_LINES)
    this.itemRanges = new Map() // itemIdx -> SeqRange[]
  }

  addEvent(stream, id, step, seq, line) {
    let slot = this.slotOf.get(stream)
    const idx = this.itemCount++
    if (slot === undefined) {
      slot = this.slotCount++
      this.slotOf.set(stream, slot)
      this.slotStream[slot] = stream
      this.head[slot] = idx
      this.tail[slot] = idx
    } else {
      this.next[this.tail[slot]] = idx
      this.tail[slot] = idx
    }
    this.next[idx] = -1
    this.itemLine[idx] = line
    this.itemSeq[idx] = seq
    this.itemId[idx] = id
    this.itemStep[idx] = step
  }

  addRange(stream, ranges, line) {
    let slot = this.slotOf.get(stream)
    const idx = this.itemCount++
    if (slot === undefined) {
      slot = this.slotCount++
      this.slotOf.set(stream, slot)
      this.slotStream[slot] = stream
      this.head[slot] = idx
      this.tail[slot] = idx
    } else {
      this.next[this.tail[slot]] = idx
      this.tail[slot] = idx
    }
    this.next[idx] = -1
    this.itemLine[idx] = line
    this.itemSeq[idx] = -1
    this.itemRanges.set(idx, ranges)
  }

  materializeSlot(slot) {
    const stream = this.slotStream[slot]
    const items = []
    for (let idx = this.head[slot]; idx !== -1; idx = this.next[idx]) {
      const seq = this.itemSeq[idx]
      if (seq === -1) {
        items.push({kind: 'range', stream, ranges: this.itemRanges.get(idx), line: this.itemLine[idx]})
      } else {
        items.push({kind: 'event', stream, id: this.itemId[idx], step: this.itemStep[idx], seq, line: this.itemLine[idx]})
      }
    }
    return items
  }

  reset() {
    for (let i = 0; i < this.slotCount; i++) this.slotStream[i] = undefined
    for (let i = 0; i < this.itemCount; i++) {
      this.itemId[i] = undefined
      this.itemStep[i] = undefined
    }
    this.slotOf.clear()
    this.itemRanges.clear()
    this.slotCount = 0
    this.itemCount = 0
  }
}

function parseStreamOptions(options) {
  if (!isRecord(options) || !onlyKeys(options, STREAM_OPTION_KEYS)) fail('invalid options')

  const input = own(options, 'input')
  const output = own(options, 'output')
  const policy = own(options, 'policy')
  const checkpoint = own(options, 'checkpoint')
  const rawCheckpointEvery = own(options, 'checkpointEveryLines')
  const rawMaxStreams = own(options, 'maxStreams')
  const rawOnlyReview = own(options, 'onlyReview')
  const signal = own(options, 'signal')

  const inputIsPath = typeof input === 'string' && input.length > 0
  if (!inputIsPath && !isAsyncIterable(input)) fail('invalid options')
  const outputIsPath = typeof output === 'string' && output.length > 0
  if (!outputIsPath && !(isObject(output) && typeof output.write === 'function')) fail('invalid options')

  if (checkpoint !== undefined) {
    if (typeof checkpoint !== 'string' || checkpoint.length === 0 || !inputIsPath || !outputIsPath)
      fail('invalid options')
  }

  const checkpointEveryLines = rawCheckpointEvery === undefined ? DEFAULT_CHECKPOINT_EVERY : rawCheckpointEvery
  if (!Number.isSafeInteger(checkpointEveryLines) || checkpointEveryLines < 1) fail('invalid options')

  const onlyReview = rawOnlyReview === undefined ? false : rawOnlyReview
  if (typeof onlyReview !== 'boolean') fail('invalid options')

  if (signal !== undefined && !isSignal(signal)) fail('invalid options')

  if (!isRecord(policy) || !onlyKeys(policy, POLICY_KEYS)) fail('invalid policy')
  const scope = own(policy, 'scope')
  const rawComplete = own(policy, 'complete')
  const complete = rawComplete === undefined ? false : rawComplete
  if (typeof complete !== 'boolean') fail('invalid policy')
  const rawVersion = own(policy, 'version')
  const syntheticPolicy = {
    scope: scope === undefined ? 'stream' : scope,
    complete,
    rules: own(policy, 'rules'),
    ...(rawVersion !== undefined ? {version: rawVersion} : {}),
  }
  const baseCompiled = compilePolicy(syntheticPolicy, true)
  const multiStream = scope === undefined

  const bounds = parseBounds(options)
  let maxStreams
  let maxIdentityEntries
  let maxRanges

  if (multiStream) {
    maxStreams = rawMaxStreams === undefined ? LIMITS.maxStreams : rawMaxStreams
    if (!Number.isSafeInteger(maxStreams) || maxStreams < 1 || maxStreams > LIMITS.maxStreams)
      fail('invalid options')
    const defaultWindow = Math.floor(MULTI_WINDOW_BUDGET / maxStreams)
    maxIdentityEntries = bounds.maxIdentityEntries === undefined
      ? Math.min(LIMITS.defaultIdentityEntries, defaultWindow)
      : bounds.maxIdentityEntries
    maxRanges = bounds.maxRanges === undefined
      ? Math.min(LIMITS.maxRanges, Math.max(1, defaultWindow))
      : bounds.maxRanges
    if (bounds.maxIdentityEntries !== undefined && bounds.maxIdentityEntries * maxStreams > MULTI_WINDOW_CEILING)
      fail('invalid options')
    if (bounds.maxRanges !== undefined && bounds.maxRanges * maxStreams > MULTI_WINDOW_CEILING)
      fail('invalid options')
  } else {
    if (rawMaxStreams !== undefined && (!Number.isSafeInteger(rawMaxStreams) || rawMaxStreams < 1 || rawMaxStreams > LIMITS.maxStreams))
      fail('invalid options')
    maxStreams = 1
    maxIdentityEntries = bounds.maxIdentityEntries ?? LIMITS.defaultIdentityEntries
    maxRanges = bounds.maxRanges ?? LIMITS.maxRanges
  }

  const settingsPayload = JSON.stringify({
    policy: {
      complete: baseCompiled.complete,
      rules: baseCompiled.rules.map(r => ({before: r.before, id: r.id, require: r.require, reset: r.reset ?? null})),
      scope: multiStream ? null : baseCompiled.scope,
      version: baseCompiled.version,
    },
    maxStreams,
    maxIdentityEntries,
    maxRanges,
    maxLineBytes: LIMITS.maxLineBytes,
    maxStreamStateBytes: LIMITS.maxStreamStateBytes,
    onlyReview,
    chunkMaxLines: CHUNK_MAX_LINES,
    chunkMaxBytes: CHUNK_MAX_BYTES,
  })
  const settingsDigest = 'sha256:' + sha256(settingsPayload)

  return {
    input,
    output,
    inputIsPath,
    outputIsPath,
    checkpoint,
    checkpointEveryLines: checkpointEveryLines + 0,
    onlyReview,
    signal,
    multiStream,
    scope: multiStream ? null : baseCompiled.scope,
    baseCompiled,
    maxStreams: maxStreams + 0,
    maxIdentityEntries,
    maxRanges,
    settingsDigest,
  }
}

function addStreamEntry(slab, stream, scratchCompiled, maxRanges, maxIdentityEntries, snapTextOverride, errorLine) {
  scratchCompiled.scope = stream
  const digest = digestOf(scratchCompiled)
  let snapText
  if (snapTextOverride !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(snapTextOverride)
    } catch {
      fail('corrupt storage')
    }
    try {
      validateSnapshotCompiled(parsed, scratchCompiled, digest)
    } catch {
      fail('corrupt storage')
    }
    snapText = snapTextOverride
  } else {
    return slab.writeSnapshot(stream, digest, createSnapshotCompiled(scratchCompiled, digest, maxRanges, maxIdentityEntries), errorLine)
  }
  return slab.set(stream, digest, snapText, errorLine)
}

function parseInputLine(text, lineNo, scope, stepIntern) {
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    fail('malformed log', lineNo)
  }
  if (!isRecord(obj)) fail('invalid record', lineNo)
  if (repeatsOwnKey(text, obj)) fail('malformed log', lineNo, 'duplicate-key')

  const hasMissing = Object.hasOwn(obj, 'missing')
  const hasEventKey = Object.hasOwn(obj, 'id') || Object.hasOwn(obj, 'step') || Object.hasOwn(obj, 'seq')

  if (hasMissing) {
    if (hasEventKey) fail('invalid record', lineNo)
    if (!onlyKeys(obj, RANGE_LINE_KEYS)) fail('invalid record', lineNo)
    let targetStream
    if (scope !== null) {
      if (Object.hasOwn(obj, 'stream')) {
        const s = own(obj, 'stream')
        if (!isCode(s)) fail('invalid record', lineNo)
        if (s !== scope) fail('invalid stream', lineNo)
      }
      targetStream = scope
    } else {
      const s = own(obj, 'stream')
      if (!isCode(s)) fail('invalid record', lineNo)
      targetStream = s
    }
    let ranges
    try {
      ranges = parseRanges(own(obj, 'missing'))
    } catch (error) {
      if (error instanceof FlowError) fail(error.message, lineNo)
      throw error
    }
    return {kind: 'range', stream: targetStream, ranges, line: lineNo}
  }

  const stream = own(obj, 'stream')
  if (!isCode(stream)) fail('invalid record', lineNo)
  if (scope !== null && stream !== scope) fail('invalid stream', lineNo)

  const id = own(obj, 'id')
  const rawStep = own(obj, 'step')
  const seq = own(obj, 'seq')
  if (!isKey(id) || !isCode(rawStep) || !isSeq(seq)) fail('invalid record', lineNo)
  const step = stepIntern.get(rawStep) ?? rawStep
  return {
    kind: 'event',
    stream,
    id: typeof id === 'number' ? id + 0 : id,
    step,
    seq: seq + 0,
    line: lineNo,
  }
}

const dumpRef = r => (r === undefined ? null : {id: r.id, seq: r.seq, verified: r.verified})

function unpackSnapshot(snapObj, compiled) {
  const latest = new Map()
  const heldById = new Map()
  let maxNumId = null
  let maxStrId = null

  const rememberHeld = (id, step, seq) => {
    if (!heldById.has(id)) {
      heldById.set(id, {seq, step})
      if (typeof id === 'number') {
        if (maxNumId === null || id > maxNumId) maxNumId = id
      } else {
        if (maxStrId === null || id > maxStrId) maxStrId = id
      }
    }
  }

  const snapEntries = snapObj.identity.entries
  for (let i = 0; i < snapEntries.length; i++) {
    const e = snapEntries[i]
    rememberHeld(e[1], e[2], e[0])
  }
  if (snapObj.last !== null) {
    rememberHeld(snapObj.last.id, snapObj.last.step, snapObj.last.seq)
  }

  const rules = compiled.rules
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    const state = snapObj.rules[i]
    if (state.trigger !== null) {
      const r = state.trigger
      latest.set(rule.before, {step: rule.before, id: r.id, seq: r.seq, verified: r.verified})
      rememberHeld(r.id, rule.before, r.seq)
    }
    if (rule.resets.length > 1) {
      for (let j = 0; j < rule.resets.length; j++) {
        const r = state.resets[j]
        if (r !== null) {
          latest.set(rule.resets[j], {step: rule.resets[j], id: r.id, seq: r.seq, verified: r.verified})
          rememberHeld(r.id, rule.resets[j], r.seq)
        }
      }
    } else if (rule.resets.length === 1 && state.reset !== null) {
      const r = state.reset
      latest.set(rule.resets[0], {step: rule.resets[0], id: r.id, seq: r.seq, verified: r.verified})
      rememberHeld(r.id, rule.resets[0], r.seq)
    }
    for (let j = 0; j < rule.require.length; j++) {
      const r = state.require[j]
      if (r !== null) {
        latest.set(rule.require[j], {step: rule.require[j], id: r.id, seq: r.seq, verified: r.verified})
        rememberHeld(r.id, rule.require[j], r.seq)
      }
    }
  }

  return {latest, heldById, maxNumId, maxStrId}
}

function buildDumpedSnapshot(compiled, digest, latest, newLastSeq, newLast, kept, maxRanges, identityLimit, newEntries, nextForgotten) {
  const rules = compiled.rules
  const newRules = new Array(rules.length)
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    const reqs = new Array(rule.require.length)
    for (let j = 0; j < rule.require.length; j++) reqs[j] = dumpRef(latest.get(rule.require[j]))
    const entry = {
      rule: rule.id,
      trigger: dumpRef(latest.get(rule.before)),
      reset: dumpRef(effectiveReset(rule, latest)),
    }
    if (rule.resets.length > 1) {
      const resetsArr = new Array(rule.resets.length)
      for (let j = 0; j < rule.resets.length; j++) resetsArr[j] = dumpRef(latest.get(rule.resets[j]))
      entry.resets = resetsArr
    }
    entry.require = reqs
    newRules[i] = entry
  }

  return {
    format: SNAPSHOT_FORMAT,
    snapshotVersion: SNAPSHOT_VERSION,
    stream: compiled.scope,
    policyVersion: compiled.version,
    policyDigest: digest,
    lastSeq: newLastSeq,
    last: newLast,
    rules: newRules,
    coverage: {limit: maxRanges, missing: kept.ranges, compacted: kept.compacted},
    identity: {limit: identityLimit, entries: newEntries, forgotten: nextForgotten, indexed: null},
  }
}

// Single-pass trusted snapshot advance reading either a materialized items[] array OR directly
// from a MultiStreamChunkBuffer slot (zero temporary item objects).
function stepStreamSnapshot(snapObj, source, compiled, digest, bounds, onlyReview, checkSlab) {
  const unpacked = unpackSnapshot(snapObj, compiled)
  const {latest, heldById} = unpacked
  let {maxNumId, maxStrId} = unpacked
  const forgotten = snapObj.identity.forgotten
  let curLastSeq = snapObj.lastSeq
  let knownRanges = snapObj.coverage.missing
  let declaredCount = 0
  const fresh = []
  let replayed = 0
  let unverified = 0
  let chunkById = null
  let knownBySeq = null

  const ensureChunkById = () => {
    if (chunkById === null) {
      chunkById = new Map()
      for (let k = 0; k < fresh.length; k++) {
        const f = fresh[k]
        chunkById.set(f.id, f)
      }
    }
    return chunkById
  }

  const ensureKnownBySeq = () => {
    if (knownBySeq === null) {
      knownBySeq = new Set()
      for (const rec of heldById.values()) knownBySeq.add(rec.seq)
      for (let k = 0; k < fresh.length; k++) knownBySeq.add(fresh[k].seq)
    }
    return knownBySeq
  }

  const acceptRange = (ranges, line) => {
    for (let r = 0; r < ranges.length; r++) {
      const [start, end] = ranges[r]
      if (curLastSeq !== null && start <= curLastSeq) {
        if (!covers(knownRanges, start, Math.min(end, curLastSeq))) fail('stale range', line)
      }
      declaredCount++
      if (declaredCount > LIMITS.maxRanges) fail('range limit', line)
    }
    knownRanges = union(knownRanges, ranges)
  }

  const acceptEvent = (id, step, seq, line) => {
    const isNum = typeof id === 'number'
    const strictlyHigherId = isNum
      ? (maxNumId === null || id > maxNumId)
      : (maxStrId === null || id > maxStrId)

    if (!strictlyHigherId) {
      const prev = heldById.get(id) ?? ensureChunkById().get(id)
      if (prev !== undefined) {
        if (prev.step !== step || prev.seq !== seq) fail('conflicting replay', line)
        replayed++
        return
      }
    }

    if (curLastSeq !== null && seq <= curLastSeq) {
      if (ensureKnownBySeq().has(seq)) fail('ambiguous sequence', line)
      const expired = forgotten !== null && seq <= forgotten.throughSeq
      fail(expired && !provablyNew(forgotten, id) ? 'expired event' : 'stale event', line)
    }

    if (knownRanges.length > 0 && contains(knownRanges, seq)) {
      fail('event inside missing range', line)
    }

    if (isNum) {
      if (maxNumId === null || id > maxNumId) maxNumId = id
    } else {
      if (maxStrId === null || id > maxStrId) maxStrId = id
    }
    curLastSeq = seq
    const verified = provablyNew(forgotten, id)
    if (!verified) unverified++
    const ev = {id, step, seq, verified, line}
    fresh.push(ev)
    if (chunkById !== null) chunkById.set(id, ev)
    if (knownBySeq !== null) knownBySeq.add(seq)
  }

  if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) {
      const item = source[i]
      if (item.kind === 'range') acceptRange(item.ranges, item.line)
      else acceptEvent(item.id, item.step, item.seq, item.line)
    }
  } else {
    const {buf, slot} = source
    for (let idx = buf.head[slot]; idx !== -1; idx = buf.next[idx]) {
      const seq = buf.itemSeq[idx]
      const line = buf.itemLine[idx]
      if (seq === -1) acceptRange(buf.itemRanges.get(idx), line)
      else acceptEvent(buf.itemId[idx], buf.itemStep[idx], seq, line)
    }
  }

  if (fresh.length === 0 && declaredCount === 0) {
    return {snapshot: snapObj, observed: 0, gap: 0, unknown: 0, acceptedEvents: 0, replayed, unverified: 0}
  }

  const maxRanges = bounds.maxRanges ?? snapObj.coverage.limit
  const nextSeq = fresh.length === 0 ? null : fresh[fresh.length - 1].seq
  const kept = knownRanges.length > 0
    ? compact(knownRanges, snapObj.coverage.compacted, nextSeq, maxRanges)
    : {ranges: knownRanges, compacted: snapObj.coverage.compacted}

  let budget = LIMITS.maxEvaluations
  const mode = {window: true, ranges: knownRanges, maxChecks: LIMITS.maxChecks}
  const tempOut = []
  let totalChecks = 0
  let observed = 0
  let gap = 0
  let unknown = 0
  const streamName = compiled.scope

  for (let i = 0; i < fresh.length; i++) {
    const ev = fresh[i]
    tempOut.length = 0
    budget = evaluateEvent(compiled, latest, ev, mode, budget, totalChecks, tempOut)
    const produced = tempOut.length
    totalChecks += produced
    for (let j = 0; j < produced; j++) {
      const check = tempOut[j]
      const st = check.status
      if (st === 'observed') observed++
      else if (st === 'gap') gap++
      else unknown++
      if (onlyReview && st === 'observed') continue
      checkSlab.push(ev.line, j, streamName, check)
    }
  }

  let newLastSeq = snapObj.lastSeq
  let newLast = snapObj.last
  if (fresh.length > 0) {
    const lastEv = fresh[fresh.length - 1]
    newLastSeq = lastEv.seq
    newLast = {id: lastEv.id, step: lastEv.step, seq: lastEv.seq}
  }

  const held = []
  for (const [id, rec] of heldById) held.push({id, step: rec.step, seq: rec.seq})
  if (held.length > 1) held.sort((a, b) => a.seq - b.seq)

  const identityLimit = bounds.maxIdentityEntries ?? snapObj.identity.limit
  const holds = new Set()
  for (const ref of latest.values()) holds.add(ref.id)
  if (newLast !== null) holds.add(newLast.id)

  const totalLen = held.length + fresh.length
  const cut = Math.max(0, totalLen - identityLimit)
  let nextForgotten = forgotten
  for (let i = 0; i < cut; i++) {
    const ev = i < held.length ? held[i] : fresh[i - held.length]
    if (holds.has(ev.id)) continue
    nextForgotten = nextForgotten === null
      ? {events: 0, throughSeq: ev.seq, maxNumber: null, maxString: null}
      : nextForgotten === forgotten ? {...forgotten} : nextForgotten
    if (ev.seq > nextForgotten.throughSeq) nextForgotten.throughSeq = ev.seq
    if (nextForgotten.events === null) continue
    nextForgotten.events++
    if (typeof ev.id === 'number') {
      if (nextForgotten.maxNumber === null || ev.id > nextForgotten.maxNumber) nextForgotten.maxNumber = ev.id
    } else {
      if (nextForgotten.maxString === null || ev.id > nextForgotten.maxString) nextForgotten.maxString = ev.id
    }
  }
  const newEntries = []
  for (let i = cut; i < totalLen; i++) {
    const ev = i < held.length ? held[i] : fresh[i - held.length]
    newEntries.push([ev.seq, ev.id, ev.step])
  }

  const snapshot = buildDumpedSnapshot(
    compiled, digest, latest, newLastSeq, newLast, kept, maxRanges, identityLimit, newEntries, nextForgotten,
  )

  return {snapshot, observed, gap, unknown, acceptedEvents: fresh.length, replayed, unverified}
}

function evaluateStreamItems(snapObj, source, compiled, digest, bounds, onlyReview, checkSlab) {
  const savedPos = checkSlab.pos
  const savedCount = checkSlab.count
  try {
    return stepStreamSnapshot(snapObj, source, compiled, digest, bounds, onlyReview, checkSlab)
  } catch (error) {
    checkSlab.pos = savedPos
    checkSlab.count = savedCount
    const items = Array.isArray(source) ? source : source.buf.materializeSlot(source.slot)
    if (error instanceof FlowError && (error.code === 'ERR_CHECK_LIMIT' || error.code === 'ERR_EVALUATION_LIMIT')) {
      if (items.length <= 1) fail(error.message, items[0].line)
      const mid = Math.floor(items.length / 2)
      const left = evaluateStreamItems(snapObj, items.slice(0, mid), compiled, digest, bounds, onlyReview, checkSlab)
      const right = evaluateStreamItems(left.snapshot, items.slice(mid), compiled, digest, bounds, onlyReview, checkSlab)
      return {
        snapshot: right.snapshot,
        observed: left.observed + right.observed,
        gap: left.gap + right.gap,
        unknown: left.unknown + right.unknown,
        acceptedEvents: left.acceptedEvents + right.acceptedEvents,
        replayed: left.replayed + right.replayed,
        unverified: left.unverified + right.unverified,
      }
    }
    if (error instanceof FlowError && error.line === undefined) {
      let lo = 1
      let hi = items.length
      let foundMessage = error.message
      const probeSlab = new CheckOutputSlab()
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        probeSlab.reset()
        try {
          evaluateStreamItems(snapObj, items.slice(0, mid), compiled, digest, bounds, onlyReview, probeSlab)
          lo = mid + 1
        } catch (subErr) {
          if (subErr instanceof FlowError) foundMessage = subErr.message
          hi = mid
        }
      }
      fail(foundMessage, items[lo - 1].line)
    }
    throw error
  }
}

// Streaming line-by-line single-stream chunk evaluator: evaluates each event as it arrives so V8
// never holds 32,768 parsed JS event objects in new_space at once.
class SingleStreamChunk {
  constructor(compiled, digest, bounds, onlyReview, checkSlab) {
    this.compiled = compiled
    this.digest = digest
    this.bounds = bounds
    this.onlyReview = onlyReview
    this.checkSlab = checkSlab
    this.seqArr = new Float64Array(CHUNK_MAX_LINES)
    this.idArr = new Array(CHUNK_MAX_LINES)
    this.stepArr = new Array(CHUNK_MAX_LINES)
    this.tempOut = []
  }

  begin(snapObj) {
    const {latest, heldById, maxNumId, maxStrId} = unpackSnapshot(snapObj, this.compiled)
    this.snapObj = snapObj
    this.latest = latest
    this.heldById = heldById
    this.maxNumId = maxNumId
    this.maxStrId = maxStrId
    this.forgotten = snapObj.identity.forgotten
    this.curLastSeq = snapObj.lastSeq
    this.knownRanges = snapObj.coverage.missing
    this.declaredCount = 0
    this.freshCount = 0
    this.replayed = 0
    this.unverified = 0
    this.observed = 0
    this.gap = 0
    this.unknown = 0
    this.totalChecks = 0
    this.budget = LIMITS.maxEvaluations
    this.chunkById = null
    this.knownBySeq = null
    this.checkSlab.reset()
  }

  _ensureChunkById() {
    if (this.chunkById === null) {
      this.chunkById = new Map()
      for (let i = 0; i < this.freshCount; i++) {
        this.chunkById.set(this.idArr[i], i)
      }
    }
    return this.chunkById
  }

  _ensureKnownBySeq() {
    if (this.knownBySeq === null) {
      this.knownBySeq = new Set()
      for (const rec of this.heldById.values()) this.knownBySeq.add(rec.seq)
      for (let i = 0; i < this.freshCount; i++) this.knownBySeq.add(this.seqArr[i])
    }
    return this.knownBySeq
  }

  feed(item) {
    if (item.kind === 'range') {
      for (let r = 0; r < item.ranges.length; r++) {
        const [start, end] = item.ranges[r]
        if (this.curLastSeq !== null && start <= this.curLastSeq) {
          if (!covers(this.knownRanges, start, Math.min(end, this.curLastSeq))) fail('stale range', item.line)
        }
        this.declaredCount++
        if (this.declaredCount > LIMITS.maxRanges) fail('range limit', item.line)
      }
      this.knownRanges = union(this.knownRanges, item.ranges)
      return
    }

    const id = item.id
    const isNum = typeof id === 'number'
    const strictlyHigherId = isNum
      ? (this.maxNumId === null || id > this.maxNumId)
      : (this.maxStrId === null || id > this.maxStrId)

    if (!strictlyHigherId) {
      const heldPrev = this.heldById.get(id)
      if (heldPrev !== undefined) {
        if (heldPrev.step !== item.step || heldPrev.seq !== item.seq) fail('conflicting replay', item.line)
        this.replayed++
        return
      }
      const prevIdx = this._ensureChunkById().get(id)
      if (prevIdx !== undefined) {
        if (this.stepArr[prevIdx] !== item.step || this.seqArr[prevIdx] !== item.seq) fail('conflicting replay', item.line)
        this.replayed++
        return
      }
    }

    if (this.curLastSeq !== null && item.seq <= this.curLastSeq) {
      if (this._ensureKnownBySeq().has(item.seq)) fail('ambiguous sequence', item.line)
      const expired = this.forgotten !== null && item.seq <= this.forgotten.throughSeq
      fail(expired && !provablyNew(this.forgotten, id) ? 'expired event' : 'stale event', item.line)
    }

    if (this.knownRanges.length > 0 && contains(this.knownRanges, item.seq)) {
      fail('event inside missing range', item.line)
    }

    if (isNum) {
      if (this.maxNumId === null || id > this.maxNumId) this.maxNumId = id
    } else {
      if (this.maxStrId === null || id > this.maxStrId) this.maxStrId = id
    }
    this.curLastSeq = item.seq
    const verified = provablyNew(this.forgotten, id)
    if (!verified) this.unverified++

    const idx = this.freshCount++
    this.seqArr[idx] = item.seq
    this.idArr[idx] = id
    this.stepArr[idx] = item.step
    if (this.chunkById !== null) this.chunkById.set(id, idx)
    if (this.knownBySeq !== null) this.knownBySeq.add(item.seq)

    const ev = {id, step: item.step, seq: item.seq, verified}
    this.tempOut.length = 0
    this.budget = evaluateEvent(
      this.compiled,
      this.latest,
      ev,
      {window: true, ranges: this.knownRanges, maxChecks: LIMITS.maxChecks},
      this.budget,
      this.totalChecks,
      this.tempOut,
    )
    const produced = this.tempOut.length
    this.totalChecks += produced
    const streamName = this.compiled.scope
    for (let j = 0; j < produced; j++) {
      const check = this.tempOut[j]
      const st = check.status
      if (st === 'observed') this.observed++
      else if (st === 'gap') this.gap++
      else this.unknown++
      if (this.onlyReview && st === 'observed') continue
      this.checkSlab.push(item.line, j, streamName, check)
    }
  }

  finish() {
    const freshCount = this.freshCount
    if (freshCount === 0 && this.declaredCount === 0) {
      return {
        snapshot: this.snapObj,
        observed: 0,
        gap: 0,
        unknown: 0,
        acceptedEvents: 0,
        replayed: this.replayed,
        unverified: 0,
      }
    }

    const maxRanges = this.bounds.maxRanges ?? this.snapObj.coverage.limit
    const nextSeq = freshCount === 0 ? null : this.seqArr[freshCount - 1]
    const kept = this.knownRanges.length > 0
      ? compact(this.knownRanges, this.snapObj.coverage.compacted, nextSeq, maxRanges)
      : {ranges: this.knownRanges, compacted: this.snapObj.coverage.compacted}

    let newLastSeq = this.snapObj.lastSeq
    let newLast = this.snapObj.last
    if (freshCount > 0) {
      const lastIdx = freshCount - 1
      newLastSeq = this.seqArr[lastIdx]
      newLast = {id: this.idArr[lastIdx], step: this.stepArr[lastIdx], seq: newLastSeq}
    }

    const held = []
    for (const [id, rec] of this.heldById) held.push({id, step: rec.step, seq: rec.seq})
    if (held.length > 1) held.sort((a, b) => a.seq - b.seq)

    const identityLimit = this.bounds.maxIdentityEntries ?? this.snapObj.identity.limit
    const holds = new Set()
    for (const ref of this.latest.values()) holds.add(ref.id)
    if (newLast !== null) holds.add(newLast.id)

    const heldLen = held.length
    const totalLen = heldLen + freshCount
    const cut = Math.max(0, totalLen - identityLimit)
    let nextForgotten = this.forgotten
    for (let i = 0; i < cut; i++) {
      let id
      let seq
      if (i < heldLen) {
        id = held[i].id
        seq = held[i].seq
      } else {
        const fi = i - heldLen
        id = this.idArr[fi]
        seq = this.seqArr[fi]
      }
      if (holds.has(id)) continue
      nextForgotten = nextForgotten === null
        ? {events: 0, throughSeq: seq, maxNumber: null, maxString: null}
        : nextForgotten === this.forgotten ? {...this.forgotten} : nextForgotten
      if (seq > nextForgotten.throughSeq) nextForgotten.throughSeq = seq
      if (nextForgotten.events === null) continue
      nextForgotten.events++
      if (typeof id === 'number') {
        if (nextForgotten.maxNumber === null || id > nextForgotten.maxNumber) nextForgotten.maxNumber = id
      } else {
        if (nextForgotten.maxString === null || id > nextForgotten.maxString) nextForgotten.maxString = id
      }
    }

    const newEntries = []
    for (let i = cut; i < totalLen; i++) {
      if (i < heldLen) {
        const ev = held[i]
        newEntries.push([ev.seq, ev.id, ev.step])
      } else {
        const fi = i - heldLen
        newEntries.push([this.seqArr[fi], this.idArr[fi], this.stepArr[fi]])
      }
    }

    for (let i = 0; i < freshCount; i++) {
      this.idArr[i] = undefined
      this.stepArr[i] = undefined
    }

    const snapshot = buildDumpedSnapshot(
      this.compiled, this.digest, this.latest, newLastSeq, newLast, kept, maxRanges, identityLimit, newEntries, nextForgotten,
    )
    return {
      snapshot,
      observed: this.observed,
      gap: this.gap,
      unknown: this.unknown,
      acceptedEvents: freshCount,
      replayed: this.replayed,
      unverified: this.unverified,
    }
  }
}

function validateCheckpointHeader(header) {
  if (!isRecord(header) || !exactKeys(header, CKPT_HEADER_KEYS)) fail('corrupt storage')
  if (own(header, 'format') !== CHECKPOINT_FORMAT || own(header, 'version') !== CHECKPOINT_VERSION)
    fail('corrupt storage')
  const settings = own(header, 'settings')
  if (typeof settings !== 'string' || !DIGEST_RE.test(settings)) fail('corrupt storage')
  const inp = own(header, 'input')
  const out = own(header, 'output')
  const counts = own(header, 'counts')
  const done = own(header, 'done')
  if (typeof done !== 'boolean') fail('corrupt storage')

  if (!isRecord(inp) || !exactKeys(inp, CKPT_INPUT_KEYS)) fail('corrupt storage')
  const inputBytes = own(inp, 'bytes')
  const inputLines = own(inp, 'lines')
  const inputTail = own(inp, 'tail')
  if (!isSeq(inputBytes) || !isSeq(inputLines) || typeof inputTail !== 'string' || !DIGEST_RE.test(inputTail))
    fail('corrupt storage')

  if (!isRecord(out) || !exactKeys(out, CKPT_OUTPUT_KEYS)) fail('corrupt storage')
  const outputBytes = own(out, 'bytes')
  const outputTail = own(out, 'tail')
  if (!isSeq(outputBytes) || typeof outputTail !== 'string' || !DIGEST_RE.test(outputTail))
    fail('corrupt storage')

  if (!isRecord(counts) || !exactKeys(counts, CKPT_COUNTS_KEYS)) fail('corrupt storage')
  const events = own(counts, 'events')
  const replayed = own(counts, 'replayed')
  const unverified = own(counts, 'unverified')
  const checks = own(counts, 'checks')
  if (!isSeq(events) || !isSeq(replayed) || !isSeq(unverified)) fail('corrupt storage')
  if (!isRecord(checks) || !exactKeys(checks, CKPT_CHECKS_KEYS)) fail('corrupt storage')
  const observed = own(checks, 'observed')
  const gap = own(checks, 'gap')
  const unknown = own(checks, 'unknown')
  if (!isSeq(observed) || !isSeq(gap) || !isSeq(unknown)) fail('corrupt storage')

  return {
    settings,
    input: {bytes: inputBytes + 0, lines: inputLines + 0, tail: inputTail},
    output: {bytes: outputBytes + 0, tail: outputTail},
    counts: {
      events: events + 0,
      replayed: replayed + 0,
      observed: observed + 0,
      gap: gap + 0,
      unknown: unknown + 0,
      unverified: unverified + 0,
    },
    done,
  }
}

async function loadCheckpointFile(ckptPath, cfg, scratchCompiled) {
  let handle
  try {
    handle = await open(ckptPath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    fail('storage failure')
  }

  const hasher = createHash('sha256')
  const slab = new SnapshotSlab()
  let header = null
  let lineIndex = 0
  let prevLineBuf = null

  const consumePriorLine = lineBuf => {
    hasher.update(lineBuf)
    hasher.update('\n')
    let text
    try {
      text = UTF8_DECODER.decode(lineBuf)
    } catch {
      fail('corrupt storage')
    }
    if (lineIndex === 0) {
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        fail('corrupt storage')
      }
      header = validateCheckpointHeader(parsed)
      if (header.settings !== cfg.settingsDigest) fail('checkpoint mismatch')
    } else {
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        fail('corrupt storage')
      }
      if (!isRecord(parsed)) fail('corrupt storage')
      const stream = own(parsed, 'stream')
      if (!isCode(stream) || slab.has(stream)) fail('corrupt storage')
      if (!cfg.multiStream && stream !== cfg.scope) fail('corrupt storage')
      if (slab.size >= cfg.maxStreams) fail('corrupt storage')
      addStreamEntry(slab, stream, scratchCompiled, cfg.maxRanges, cfg.maxIdentityEntries, text)
    }
    lineIndex++
  }

  try {
    const buf = Buffer.allocUnsafe(READ_BUFFER_BYTES)
    let carry = Buffer.alloc(0)
    let fileEndedWithNewline = false
    let totalBytes = 0
    while (true) {
      const {bytesRead} = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      const chunk = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
      let start = 0
      while (true) {
        const nl = chunk.indexOf(10, start)
        if (nl === -1) break
        const lineSlice = Buffer.from(chunk.subarray(start, nl))
        if (prevLineBuf !== null) consumePriorLine(prevLineBuf)
        prevLineBuf = lineSlice
        start = nl + 1
      }
      carry = start < chunk.length ? Buffer.from(chunk.subarray(start)) : Buffer.alloc(0)
      fileEndedWithNewline = start === chunk.length
    }

    if (totalBytes === 0 || !fileEndedWithNewline || carry.length > 0 || prevLineBuf === null || lineIndex < 1)
      fail('corrupt storage')

    let closingText
    try {
      closingText = UTF8_DECODER.decode(prevLineBuf)
    } catch {
      fail('corrupt storage')
    }
    let closing
    try {
      closing = JSON.parse(closingText)
    } catch {
      fail('corrupt storage')
    }
    if (!isRecord(closing) || !exactKeys(closing, CKPT_CLOSING_KEYS)) fail('corrupt storage')
    const expectedStreams = own(closing, 'streams')
    const recordedHash = own(closing, 'sha256')
    if (!isSeq(expectedStreams) || typeof recordedHash !== 'string' || !HEX64_RE.test(recordedHash))
      fail('corrupt storage')
    if (expectedStreams !== slab.size || recordedHash !== hasher.digest('hex')) fail('corrupt storage')
    if (!cfg.multiStream && (slab.size !== 1 || !slab.has(cfg.scope))) fail('corrupt storage')

    return {header, slab}
  } finally {
    await handle.close()
  }
}

async function writeCheckpointFile(ckptPath, cfg, state, inputHandle, outputHandle, done, publish) {
  await outputHandle.sync()
  const inputTail = await hashTail(inputHandle, state.inputBytes)
  const outputTail = await hashTail(outputHandle, state.outputBytes)
  const headerBuf = Buffer.from(JSON.stringify({
    format: CHECKPOINT_FORMAT,
    version: CHECKPOINT_VERSION,
    settings: cfg.settingsDigest,
    input: {bytes: state.inputBytes, lines: state.lines, tail: inputTail},
    output: {bytes: state.outputBytes, tail: outputTail},
    counts: {
      events: state.counts.events,
      replayed: state.counts.replayed,
      checks: {observed: state.counts.observed, gap: state.counts.gap, unknown: state.counts.unknown},
      unverified: state.counts.unverified,
    },
    done,
  }) + '\n', 'utf8')

  const tmpPath = `${ckptPath}.${randomUUID()}.tmp`
  const hasher = createHash('sha256')
  const tmpHandle = await open(tmpPath, 'wx')
  const stage = Buffer.allocUnsafe(WRITE_FLUSH_BYTES)
  let stagePos = 0

  const flushStage = async () => {
    if (stagePos === 0) return
    const slice = stage.subarray(0, stagePos)
    hasher.update(slice)
    await tmpHandle.writeFile(slice)
    stagePos = 0
  }

  const writeRaw = async buf => {
    if (buf.length > stage.length) {
      await flushStage()
      hasher.update(buf)
      await tmpHandle.writeFile(buf)
      return
    }
    if (stagePos + buf.length > stage.length) await flushStage()
    buf.copy(stage, stagePos)
    stagePos += buf.length
  }

  try {
    await writeRaw(headerBuf)
    const nlBuf = Buffer.from([10])
    for (const entry of state.slab.values()) {
      await writeRaw(state.slab.readBuffer(entry))
      await writeRaw(nlBuf)
    }
    await flushStage()
    const closingLine = JSON.stringify({streams: state.slab.size, sha256: hasher.digest('hex')}) + '\n'
    await tmpHandle.writeFile(closingLine, 'utf8')
    await tmpHandle.sync()
  } catch (error) {
    await tmpHandle.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
    throw error
  }
  let published = false
  try {
    await tmpHandle.close()
    if (done) {
      await publish()
      published = true
    }
    await rename(tmpPath, ckptPath)
  } catch (error) {
    // The new output is in place: its complete checkpoint stays for a manual rename.
    if (!published) await unlink(tmpPath).catch(() => {})
    throw error
  }
  await syncDirectory(dirname(ckptPath))
}

async function buildFinalStreamData(slab, counts, scratchCompiled, lines, write) {
  let tail = ''
  let untriggered = 0
  let undetermined = 0
  let incomplete = 0
  for (const entry of slab.values()) {
    scratchCompiled.scope = entry.stream
    const snapObj = JSON.parse(slab.readText(entry))
    const rep = snapshotPendingCompiled(snapObj, scratchCompiled, entry.digest)
    untriggered += rep.untriggered.length
    undetermined += rep.undetermined.length
    if (rep.coverage.missing.length > 0 || rep.coverage.compacted !== undefined) incomplete++
    if (write) tail += JSON.stringify({
      type: 'stream',
      stream: entry.stream,
      untriggered: rep.untriggered,
      undetermined: rep.undetermined,
      coverage: rep.coverage,
    }) + '\n'
    if (tail.length >= WRITE_FLUSH_BYTES) {
      await write(tail)
      tail = ''
    }
  }
  const summary = {
    type: 'summary',
    complete: scratchCompiled.complete,
    streams: slab.size,
    lines,
    events: counts.events,
    replayed: counts.replayed,
    checks: {observed: counts.observed, gap: counts.gap, unknown: counts.unknown},
    untriggered,
    undetermined,
    incomplete,
    unverified: counts.unverified,
  }
  if (write) await write(tail + JSON.stringify(summary) + '\n')
  return summary
}

// Compare existing links by identity and absent destinations by their real parent.
async function checkDestinations(cfg, inputs, partial) {
  const seen = new Set()
  async function identity(path) {
    try {
      const {dev, ino} = await stat(path, {bigint: true})
      return dev + '/' + ino
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      // Conservatively reserve case variants even before either name exists.
      const name = String(path)
      return join(await realpath(dirname(name)), basename(name).toLowerCase())
    }
  }
  async function streamKeys({path, fd}) {
    const keys = []
    if (typeof path === 'string' || Buffer.isBuffer(path)) keys.push(await identity(path))
    if (Number.isInteger(fd)) {
      const info = fstatSync(fd, {bigint: true})
      if (info.isFile()) keys.push(info.dev + '/' + info.ino)
    }
    return keys
  }
  if (cfg.inputIsPath) seen.add(await identity(cfg.input))
  else for (const key of await streamKeys(cfg.input)) seen.add(key)
  if (inputs !== undefined || cfg.input === process.stdin) {
    const info = fstatSync(0, {bigint: true})
    if (info.isFile()) seen.add(info.dev + '/' + info.ino)
  }
  for (const file of inputs ?? []) seen.add(await identity(file))
  if (!cfg.outputIsPath) {
    for (const key of await streamKeys(cfg.output)) if (seen.has(key)) fail('invalid options')
    return
  }
  for (const file of [cfg.output, cfg.checkpoint, partial]) {
    if (!file) continue
    const key = await identity(file)
    if (seen.has(key)) fail('invalid options')
    seen.add(key)
  }
}

export function streamInspect(options) {
  return inspectStreamFiles(options)
}

export function inspectStreamFiles(options, inputs) {
  return guardAsync(async () => {
    const cfg = parseStreamOptions(options)
    if (cfg.signal?.aborted) fail('storage failure')

    const scratchCompiled = {...cfg.baseCompiled}
    const checkSlab = new CheckOutputSlab()
    const stepIntern = new Map()
    for (const step of cfg.baseCompiled.steps) stepIntern.set(step, step)

    let inputHandle = null
    let outputHandle = null
    let temporary = null
    let preservePartial = false
    const partial = cfg.checkpoint && cfg.output + '.partial'
    await checkDestinations(cfg, inputs, partial)
    const stage = async () => {
      const path = cfg.output + '.' + randomUUID() + '.tmp'
      outputHandle = await open(path, 'wx+', 0o600)
      temporary = path
    }
    const publish = async () => {
      if (!cfg.checkpoint) await outputHandle.sync()
      await outputHandle.close()
      await rename(temporary, cfg.output)
      const removePartial = partial && temporary !== partial
      temporary = null
      if (removePartial) await unlink(partial).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    const state = {
      slab: new SnapshotSlab(),
      inputBytes: 0,
      outputBytes: 0,
      lines: 0,
      counts: {events: 0, replayed: 0, observed: 0, gap: 0, unknown: 0, unverified: 0},
    }
    let resumedFromLine = 0

    try {
      let loaded = null
      if (cfg.checkpoint !== undefined) {
        loaded = await loadCheckpointFile(cfg.checkpoint, cfg, scratchCompiled)
      }

      if (cfg.inputIsPath) {
        try {
          inputHandle = await open(cfg.input, 'r')
        } catch {
          fail('storage failure')
        }
      }

      if (loaded !== null) {
        const {header} = loaded
        const inputStat = await inputHandle.stat()
        if (inputStat.size < header.input.bytes) fail('checkpoint mismatch')
        if (header.done && inputStat.size !== header.input.bytes) fail('checkpoint mismatch')
        const actualInputTail = await hashTail(inputHandle, header.input.bytes)
        if (actualInputTail !== header.input.tail) fail('checkpoint mismatch')

        let source = cfg.output
        try {
          if (!header.done) {
            try {
              outputHandle = await open(partial, constants.O_RDONLY | constants.O_NOFOLLOW)
              source = partial
            } catch (error) {
              if (error.code !== 'ENOENT') throw error
            }
          }
          if (!outputHandle) outputHandle = await open(cfg.output, 'r')
        } catch (error) {
          if (error?.code === 'ENOENT') fail('corrupt storage')
          fail('storage failure')
        }
        const outputStat = await outputHandle.stat()
        if (outputStat.size < header.output.bytes) fail('corrupt storage')
        if (header.done && outputStat.size > header.output.bytes) fail('checkpoint mismatch')
        preservePartial = source === partial && outputStat.size > header.output.bytes
        // Stage unfinished output separately so resume never writes into the original inode.
        if (!header.done) {
          const previous = outputHandle
          try {
            await stage()
            const buf = Buffer.allocUnsafe(Math.min(READ_BUFFER_BYTES, header.output.bytes))
            for (let offset = 0; offset < header.output.bytes;) {
              const length = Math.min(buf.length, header.output.bytes - offset)
              const {bytesRead} = await previous.read(buf, 0, length, offset)
              if (!bytesRead) fail('corrupt storage')
              await outputHandle.writeFile(buf.subarray(0, bytesRead))
              offset += bytesRead
            }
          } finally {
            await previous.close()
          }
        }
        if ((await outputHandle.stat()).size !== header.output.bytes ||
            await hashTail(outputHandle, header.output.bytes) !== header.output.tail) fail('checkpoint mismatch')

        state.slab = loaded.slab
        state.inputBytes = header.input.bytes
        state.outputBytes = header.output.bytes
        state.lines = header.input.lines
        state.counts = header.counts
        resumedFromLine = header.input.lines

        if (header.done) {
          const summary = await buildFinalStreamData(state.slab, state.counts, scratchCompiled, state.lines)
          return deepFreeze({summary, resumedFromLine})
        }
      } else {
        if (!cfg.multiStream) {
          addStreamEntry(state.slab, cfg.scope, scratchCompiled, cfg.maxRanges, cfg.maxIdentityEntries)
        }
        if (cfg.outputIsPath) await stage()
      }

      const writeOutputBuf = async buf => {
        if (buf.length === 0) return
        if (outputHandle !== null) {
          let written = 0
          while (written < buf.length) {
            const {bytesWritten} = await outputHandle.write(buf, written, buf.length - written, state.outputBytes + written)
            written += bytesWritten
          }
          state.outputBytes += buf.length
        } else {
          await cfg.output.write(buf.toString('utf8'))
          state.outputBytes += buf.length
        }
      }

      const writeOutputText = async text => {
        if (text.length === 0) return
        if (outputHandle !== null) {
          await writeOutputBuf(Buffer.from(text, 'utf8'))
        } else {
          await cfg.output.write(text)
          state.outputBytes += Buffer.byteLength(text, 'utf8')
        }
      }

      const bounds = {maxIdentityEntries: cfg.maxIdentityEntries, maxRanges: cfg.maxRanges}
      const singleRunner = !cfg.multiStream
        ? new SingleStreamChunk(cfg.baseCompiled, state.slab.get(cfg.scope).digest, bounds, cfg.onlyReview, checkSlab)
        : null
      const multiBuf = cfg.multiStream ? new MultiStreamChunkBuffer() : null

      let rawChunkBuf = !cfg.multiStream ? Buffer.allocUnsafe(256 * 1024) : null
      let rawChunkLen = 0

      const appendRawChunkLine = contentBuf => {
        const needed = 12 + contentBuf.byteLength
        if (rawChunkLen + needed > rawChunkBuf.length) {
          let next = rawChunkBuf.length + Math.max(rawChunkBuf.length >> 1, 256 * 1024)
          while (next < rawChunkLen + needed) next += Math.max(next >> 1, 256 * 1024)
          const grown = Buffer.allocUnsafe(next)
          rawChunkBuf.copy(grown, 0, 0, rawChunkLen)
          rawChunkBuf = grown
        }
        rawChunkBuf.writeUInt32LE(contentBuf.byteLength, rawChunkLen)
        rawChunkBuf.writeDoubleLE(chunkLineEnd, rawChunkLen + 4)
        contentBuf.copy(rawChunkBuf, rawChunkLen + 12)
        rawChunkLen += needed
      }

      const parseRawChunkItems = () => {
        const items = []
        let off = 0
        while (off < rawChunkLen) {
          const len = rawChunkBuf.readUInt32LE(off)
          const lno = rawChunkBuf.readDoubleLE(off + 4)
          off += 12
          if (len > 0) {
            const text = UTF8_DECODER.decode(rawChunkBuf.subarray(off, off + len))
            if (text.trim().length > 0) items.push(parseInputLine(text, lno, cfg.scope, stepIntern))
          }
          off += len
        }
        return items
      }

      let chunkLines = 0
      let chunkBytes = 0
      let linesSinceCheckpoint = 0
      let chunkInputBytesEnd = state.inputBytes
      let chunkLineEnd = state.lines
      let singleChunkNeedsFallback = false

      const flushChunk = async () => {
        if (chunkLines === 0) return
        if (cfg.signal?.aborted) fail('storage failure')

        if (!cfg.multiStream) {
          const entry = state.slab.get(cfg.scope)
          let res
          if (singleChunkNeedsFallback) {
            const snapObj = JSON.parse(state.slab.readText(entry))
            const items = parseRawChunkItems()
            checkSlab.reset()
            res = evaluateStreamItems(snapObj, items, cfg.baseCompiled, entry.digest, bounds, cfg.onlyReview, checkSlab)
          } else {
            try {
              res = singleRunner.finish()
            } catch (error) {
              if (error instanceof FlowError && error.line === undefined) {
                const snapObj = JSON.parse(state.slab.readText(entry))
                const items = parseRawChunkItems()
                checkSlab.reset()
                res = evaluateStreamItems(snapObj, items, cfg.baseCompiled, entry.digest, bounds, cfg.onlyReview, checkSlab)
              } else {
                throw error
              }
            }
          }
          state.slab.writeSnapshot(cfg.scope, entry.digest, res.snapshot, chunkLineEnd)
          await checkSlab.flushTo(writeOutputBuf, false)
          checkSlab.reset()

          state.counts.events += res.acceptedEvents
          state.counts.replayed += res.replayed
          state.counts.observed += res.observed
          state.counts.gap += res.gap
          state.counts.unknown += res.unknown
          state.counts.unverified += res.unverified
          state.inputBytes = chunkInputBytesEnd
          state.lines = chunkLineEnd
          linesSinceCheckpoint += chunkLines

          chunkLines = 0
          chunkBytes = 0
          rawChunkLen = 0
          singleChunkNeedsFallback = false
        } else {
          checkSlab.reset()
          let chunkEvents = 0
          let chunkReplayed = 0
          let chunkObserved = 0
          let chunkGap = 0
          let chunkUnknown = 0
          let chunkUnverified = 0
          let lowestError = null

          const recordError = err => {
            if (!(err instanceof FlowError)) throw err
            if (lowestError === null) {
              lowestError = err
            } else if (err.line !== undefined && (lowestError.line === undefined || err.line < lowestError.line)) {
              lowestError = err
            }
          }

          const slotCount = multiBuf.slotCount
          const multiInChunk = slotCount > 1
          const sourceRef = {buf: multiBuf, slot: 0}

          for (let slot = 0; slot < slotCount; slot++) {
            const stream = multiBuf.slotStream[slot]
            const firstLine = multiBuf.itemLine[multiBuf.head[slot]]
            const lastLine = multiBuf.itemLine[multiBuf.tail[slot]]
            try {
              let entry = state.slab.get(stream)
              if (entry === undefined) {
                if (state.slab.size >= cfg.maxStreams) fail('log limit', firstLine)
                entry = addStreamEntry(state.slab, stream, scratchCompiled, cfg.maxRanges, cfg.maxIdentityEntries, undefined, firstLine)
              }
              scratchCompiled.scope = stream
              const snapObj = JSON.parse(state.slab.readText(entry))
              sourceRef.slot = slot
              const res = evaluateStreamItems(snapObj, sourceRef, scratchCompiled, entry.digest, bounds, cfg.onlyReview, checkSlab)
              state.slab.writeSnapshot(stream, entry.digest, res.snapshot, lastLine)
              chunkEvents += res.acceptedEvents
              chunkReplayed += res.replayed
              chunkObserved += res.observed
              chunkGap += res.gap
              chunkUnknown += res.unknown
              chunkUnverified += res.unverified
            } catch (error) {
              recordError(error)
            }
          }

          multiBuf.reset()
          if (lowestError !== null) throw lowestError

          await checkSlab.flushTo(writeOutputBuf, multiInChunk)
          checkSlab.reset()

          state.counts.events += chunkEvents
          state.counts.replayed += chunkReplayed
          state.counts.observed += chunkObserved
          state.counts.gap += chunkGap
          state.counts.unknown += chunkUnknown
          state.counts.unverified += chunkUnverified
          state.inputBytes = chunkInputBytesEnd
          state.lines = chunkLineEnd
          linesSinceCheckpoint += chunkLines

          chunkLines = 0
          chunkBytes = 0
        }

        if (cfg.checkpoint !== undefined && !preservePartial && linesSinceCheckpoint >= cfg.checkpointEveryLines) {
          // Keep unfinished output discoverable after a crash without changing checkpoint bytes.
          if (temporary !== partial) {
            await rename(temporary, partial)
            temporary = partial
          }
          await writeCheckpointFile(cfg.checkpoint, cfg, state, inputHandle, outputHandle, false)
          linesSinceCheckpoint = 0
        }
      }

      const handleLine = async (contentBuf, rawLineBytes) => {
        const nextLineNo = chunkLineEnd + 1
        if (contentBuf.byteLength > LIMITS.maxLineBytes) fail('line limit', nextLineNo)
        // One byte order mark at the start of the input. rawLineBytes still counts it for a resume.
        if (nextLineNo === 1 && contentBuf[0] === 0xef && contentBuf[1] === 0xbb && contentBuf[2] === 0xbf)
          contentBuf = contentBuf.subarray(3)
        if (chunkLines > 0 && chunkBytes + rawLineBytes > CHUNK_MAX_BYTES) {
          await flushChunk()
        }
        if (!cfg.multiStream && chunkLines === 0) {
          const entry = state.slab.get(cfg.scope)
          singleRunner.begin(JSON.parse(state.slab.readText(entry)))
        }
        chunkLineEnd++
        chunkInputBytesEnd += rawLineBytes
        chunkLines++
        chunkBytes += rawLineBytes

        if (contentBuf.byteLength > 0) {
          let lineText
          try {
            lineText = UTF8_DECODER.decode(contentBuf)
          } catch {
            fail('malformed log', chunkLineEnd)
          }
          if (lineText.trim().length > 0) {
            const parsed = parseInputLine(lineText, chunkLineEnd, cfg.scope, stepIntern)
            if (!cfg.multiStream) {
              appendRawChunkLine(contentBuf)
              if (!singleChunkNeedsFallback) {
                try {
                  singleRunner.feed(parsed)
                } catch (error) {
                  if (error instanceof FlowError && (error.code === 'ERR_CHECK_LIMIT' || error.code === 'ERR_EVALUATION_LIMIT')) {
                    singleChunkNeedsFallback = true
                  } else {
                    throw error
                  }
                }
              }
            } else if (parsed.kind === 'range') {
              multiBuf.addRange(parsed.stream, parsed.ranges, parsed.line)
            } else {
              multiBuf.addEvent(parsed.stream, parsed.id, parsed.step, parsed.seq, parsed.line)
            }
          }
        }

        if (chunkLines >= CHUNK_MAX_LINES || chunkBytes >= CHUNK_MAX_BYTES) {
          await flushChunk()
        }
      }

      const lineScratch = Buffer.allocUnsafe(LIMITS.maxLineBytes + 2)
      let carryLen = 0

      const feedBytes = async buf => {
        let start = 0
        const len = buf.length
        while (start < len) {
          const nl = buf.indexOf(10, start)
          if (nl === -1) {
            const rem = len - start
            if (carryLen + rem > LIMITS.maxLineBytes + 1) fail('line limit', chunkLineEnd + 1)
            buf.copy(lineScratch, carryLen, start, len)
            carryLen += rem
            break
          }
          const segLen = nl - start
          if (carryLen === 0) {
            const rawLineBytes = segLen + 1
            const end = segLen > 0 && buf[nl - 1] === 13 ? nl - 1 : nl
            await handleLine(buf.subarray(start, end), rawLineBytes)
          } else {
            const rawLineBytes = carryLen + segLen + 1
            if (carryLen + segLen > LIMITS.maxLineBytes + 1) fail('line limit', chunkLineEnd + 1)
            buf.copy(lineScratch, carryLen, start, nl)
            const totalContent = carryLen + segLen
            const end = totalContent > 0 && lineScratch[totalContent - 1] === 13 ? totalContent - 1 : totalContent
            carryLen = 0
            await handleLine(lineScratch.subarray(0, end), rawLineBytes)
          }
          start = nl + 1
        }
      }

      if (inputHandle !== null) {
        const readBuf = Buffer.allocUnsafe(READ_BUFFER_BYTES)
        let readPos = state.inputBytes
        while (true) {
          if (cfg.signal?.aborted) fail('storage failure')
          const {bytesRead} = await inputHandle.read(readBuf, 0, readBuf.length, readPos)
          if (bytesRead === 0) break
          readPos += bytesRead
          await feedBytes(readBuf.subarray(0, bytesRead))
        }
      } else {
        for await (const chunk of cfg.input) {
          if (cfg.signal?.aborted) fail('storage failure')
          if (!(chunk instanceof Uint8Array)) fail('invalid input')
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          await feedBytes(buf)
        }
      }

      if (carryLen > 0) {
        const finalLen = carryLen
        carryLen = 0
        try {
          await handleLine(lineScratch.subarray(0, finalLen), finalLen)
        } catch (error) {
          // The last line has no line end, so it was probably cut off while it was written.
          if (error instanceof FlowError && error.code === 'ERR_MALFORMED_LOG' && error.reason === undefined)
            fail(error.message, error.line, 'cut-off')
          throw error
        }
      }

      await flushChunk()

      const summary = await buildFinalStreamData(state.slab, state.counts, scratchCompiled, state.lines, writeOutputText)

      if (cfg.checkpoint !== undefined) {
        await writeCheckpointFile(cfg.checkpoint, cfg, state, inputHandle, outputHandle, true, publish)
      } else if (outputHandle !== null) {
        await publish()
      }

      return deepFreeze({summary, resumedFromLine})
    } finally {
      await inputHandle?.close().catch(() => {})
      await outputHandle?.close().catch(() => {})
      if (temporary && temporary !== partial) await unlink(temporary).catch(() => {})
    }
  }, 'storage failure')
}
