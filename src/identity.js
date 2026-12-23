// FL-08: identity across calls. A batch rejects an id that returns at another sequence number. A
// resume can do the same only while it remembers the id, so a snapshot keeps:
//   entries    the latest `limit` accepted events, exactly;
//   forgotten  null, or a summary of the accepted events the snapshot no longer holds: how many, up
//              to which sequence number, and the highest id of each type;
//   indexed    null, or the event up to which every accepted event is in the host identity index.
// An id above the highest forgotten id of its type cannot be a forgotten one, so increasing ids
// (database keys, ULIDs, UUIDv7) stay exact without limit. Any other new id after something was
// forgotten is accepted as unverified, unless an index proves it is new.
import {fail, FlowError} from './errors.js'
import {exactKeys, isCode, isKey, isObject, isRecord, isSeq, own} from './input.js'
import {LIMITS} from './limits.js'

const IDENTITY_KEYS = new Set(['limit', 'entries', 'forgotten', 'indexed'])
const FORGOTTEN_KEYS = new Set(['events', 'throughSeq', 'maxNumber', 'maxString'])
const EVENT_KEYS = new Set(['id', 'step', 'seq'])
const ANSWER_KEYS = new Set(['id', 'record'])
const RECORD_KEYS = new Set(['seq', 'step'])

const MAX_TIMEOUT_MS = 2147483647 // 2^31 - 1: highest 32-bit signed delay accepted by setTimeout
export const validLimit = x => isSeq(x) && x <= LIMITS.maxIdentityEntries
export const validTimeout = x => Number.isSafeInteger(x) && x >= 1 && x <= MAX_TIMEOUT_MS
export const isSignal = x => isObject(x) && typeof x.aborted === 'boolean' &&
  typeof x.addEventListener === 'function' && typeof x.removeEventListener === 'function'

export const emptyIdentity = limit => ({limit, entries: [], forgotten: null, indexed: null})

// `events: null` marks an unknown history, such as that of a v1 snapshot: nothing can be proven new.
export const unknownHistory = (limit, lastSeq) =>
  ({limit, entries: [], forgotten: {events: null, throughSeq: lastSeq, maxNumber: null, maxString: null}, indexed: null})

const highest = (a, b) => (a === null || b > a ? b : a)

// True when the id cannot belong to an event the snapshot has forgotten.
export function provablyNew(forgotten, id) {
  if (forgotten === null) return true
  if (forgotten.events === null) return false
  const max = typeof id === 'number' ? forgotten.maxNumber : forgotten.maxString
  return max === null || id > max
}

// Keep the latest `keep` of `all` (sorted by sequence) and summarize the rest, except the events
// that the snapshot holds elsewhere (`retains`).
export function retire(forgotten, all, keep, retains) {
  const cut = Math.max(0, all.length - keep)
  let next = forgotten
  for (let i = 0; i < cut; i++) {
    const {id, seq} = all[i]
    if (retains(id)) continue
    next = next === null ? {events: 0, throughSeq: seq, maxNumber: null, maxString: null}
      : next === forgotten ? {...forgotten} : next
    if (seq > next.throughSeq) next.throughSeq = seq
    if (next.events === null) continue
    next.events++
    if (typeof id === 'number') next.maxNumber = highest(next.maxNumber, id)
    else next.maxString = highest(next.maxString, id)
  }
  return {entries: all.slice(cut), forgotten: next}
}

export const dumpIdentity = ({limit, entries, forgotten, indexed}) => ({
  limit,
  entries: entries.map(e => [e.seq, e.id, e.step]),
  forgotten: forgotten === null ? null : {...forgotten},
  indexed: indexed === null ? null : {id: indexed.id, step: indexed.step, seq: indexed.seq},
})

// Validate the stored identity. `known` maps each id the rules and last event hold to {seq, step}.
export function readIdentity(value, lastSeq, latest, known, inMissing) {
  const invalid = () => fail('invalid snapshot')
  if (!isRecord(value) || !exactKeys(value, IDENTITY_KEYS)) invalid()
  const limit = own(value, 'limit')
  const list = own(value, 'entries')
  if (!validLimit(limit) || !Array.isArray(list)) invalid()
  const entries = []
  const ids = new Set()
  for (let i = 0; i < list.length; i++) {
    const item = own(list, i)
    if (!Array.isArray(item) || item.length !== 3) invalid()
    const [seq, id, step] = [own(item, 0), own(item, 1), own(item, 2)]
    if (!isSeq(seq) || !isKey(id) || !isCode(step) || ids.has(id)) invalid()
    if (lastSeq === null || seq > lastSeq || (i && seq <= entries[i - 1].seq) || inMissing(seq)) invalid()
    ids.add(id)
    const elsewhere = known.get(id)
    if (elsewhere !== undefined && (elsewhere.seq !== seq || elsewhere.step !== step)) invalid()
    // An event of a policy step can never be later than the latest event the rules hold for it.
    if (latest.has(step) && (latest.get(step) === null || latest.get(step).seq < seq)) invalid()
    entries.push({id, step, seq: seq + 0})
  }
  const seqs = new Set(entries.map(e => e.seq))
  for (const [id, {seq}] of known)
    if (!ids.has(id) && (seqs.has(seq) || entries.length < limit || (entries.length && seq > entries[0].seq))) invalid()

  let forgotten = own(value, 'forgotten')
  if (forgotten !== null) {
    if (!isRecord(forgotten) || !exactKeys(forgotten, FORGOTTEN_KEYS)) invalid()
    const [events, throughSeq, maxNumber, maxString] =
      ['events', 'throughSeq', 'maxNumber', 'maxString'].map(key => own(forgotten, key))
    if (lastSeq === null || !isSeq(throughSeq) || throughSeq > lastSeq) invalid()
    if (maxNumber !== null && !(typeof maxNumber === 'number' && isKey(maxNumber))) invalid()
    if (maxString !== null && !isCode(maxString)) invalid()
    if (events === null ? maxNumber !== null || maxString !== null
      : !isSeq(events) || events < 1 || (maxNumber === null && maxString === null)) invalid()
    forgotten = {events, throughSeq: throughSeq + 0, maxNumber, maxString}
  }

  let indexed = own(value, 'indexed')
  if (indexed !== null) {
    if (!isRecord(indexed) || !exactKeys(indexed, EVENT_KEYS)) invalid()
    const [id, step, seq] = ['id', 'step', 'seq'].map(key => own(indexed, key))
    if (!isKey(id) || !isCode(step) || !isSeq(seq) || lastSeq === null || seq > lastSeq) invalid()
    indexed = {id, step, seq: seq + 0}
  }
  return {limit: limit + 0, entries, forgotten, indexed}
}

// ---- Host identity index ----------------------------------------------------------------------
//
// {get(stream, id) -> {seq, step} | undefined, set(stream, id, {seq, step})}, or commit(stream,
// [{id, seq, step}, ...]) instead of set for one atomic write. Synchronous. Only events of the input
// snapshot are written, never events of the current call, so the index never holds an event that no
// stored snapshot has accepted. `complete: true` attests that the index holds every event accepted
// so far, for a snapshot that started without it. The index must be durable: a record that is evicted
// or lost makes its id look new, and only the loss of the `indexed` event is noticed.

// Any failure or malformed answer of the adapter is 'identity index'; its text never surfaces.
function call(run) {
  try {
    return run()
  } catch {
    return fail('identity index')
  }
}

export function openIndex(adapter, stream) {
  if (!isObject(adapter) && typeof adapter !== 'function') fail('invalid options')
  // Methods may come from a class, but not from a polluted Object.prototype.
  const method = name => (adapter[name] === Object.prototype[name] ? undefined : adapter[name])
  const {get, set, commit, complete} = call(() =>
    ({get: method('get'), set: method('set'), commit: method('commit'), complete: own(adapter, 'complete')}))
  if (typeof get !== 'function' || (typeof set !== 'function' && typeof commit !== 'function') ||
      (complete !== undefined && typeof complete !== 'boolean'))
    fail('invalid options')
  const read = id => {
    const record = call(() => get.call(adapter, stream, id))
    if (record === undefined || record === null) return undefined
    return call(() => {
      const seq = own(record, 'seq')
      const step = own(record, 'step')
      if (!isSeq(seq) || !isCode(step)) throw new TypeError()
      return {seq: seq + 0, step}
    })
  }
  return {
    complete: complete === true,
    read,
    // The first record of an id wins: a stored original is never overwritten.
    write(events) {
      const fresh = events.filter(({id}) => read(id) === undefined)
      const done = value => {
        if (isObject(value) && typeof value.then === 'function') throw new TypeError()
      }
      call(() => {
        if (typeof commit === 'function') {
          if (fresh.length) done(commit.call(adapter, stream, fresh.map(({id, seq, step}) => ({id, seq, step}))))
        } else for (const {id, seq, step} of fresh) done(set.call(adapter, stream, id, {seq, step}))
      })
    },
  }
}

// ---- FL-13: Asynchronous host identity index --------------------------------------------------
//
// {getMany(stream, ids, options?) -> [{id, record: {seq, step} | null}, ...],
//  commit(stream, entries, options?) -> void | {conflict?: boolean}, complete?: boolean}.
// Methods may return promises. Answers must cover every requested id exactly once, in any order.
// Missing, extra, duplicated or malformed answers fail with 'identity index'.

function parseAnswers(raw, ids) {
  if (!Array.isArray(raw)) fail('identity index')
  const requested = new Set(ids)
  const answers = new Map()
  for (let i = 0; i < raw.length; i++) {
    const item = own(raw, i)
    if (!isRecord(item) || !exactKeys(item, ANSWER_KEYS)) fail('identity index')
    const id = own(item, 'id')
    if (!isKey(id) || !requested.has(id) || answers.has(id)) fail('identity index')
    const record = own(item, 'record')
    if (record === null) {
      answers.set(id, null)
      continue
    }
    if (!isRecord(record) || !exactKeys(record, RECORD_KEYS)) fail('identity index')
    const seq = own(record, 'seq')
    const step = own(record, 'step')
    if (!isSeq(seq) || !isCode(step)) fail('identity index')
    answers.set(id, {seq: seq + 0, step})
  }
  if (answers.size !== requested.size) fail('identity index')
  return answers
}

function mapAsyncError(error) {
  if (isObject(error) && own(error, 'code') === 'ERR_CONCURRENT_WRITE') return new FlowError('concurrent write')
  return new FlowError('identity index')
}

async function invokeAsync(run, timeoutMs, signal) {
  if (signal?.aborted) fail('identity index')
  if (timeoutMs !== undefined && typeof setTimeout !== 'function') fail('invalid options')
  const useController = (timeoutMs !== undefined || signal !== undefined) && typeof AbortController === 'function'
  const controller = useController ? new AbortController() : null
  const callOptions = controller ? Object.freeze({signal: controller.signal}) : undefined
  const work = Promise.resolve().then(() => run(callOptions))
  if (timeoutMs === undefined && signal === undefined) {
    try {
      return await work
    } catch (error) {
      throw mapAsyncError(error)
    }
  }
  let timer
  let onAbort
  let settled = false
  const raced = new Promise((resolve, reject) => {
    const abort = () => {
      if (settled) return
      settled = true
      controller?.abort()
      reject(new FlowError('identity index'))
    }
    if (signal !== undefined) {
      onAbort = abort
      signal.addEventListener('abort', onAbort, {once: true})
      if (signal.aborted) {
        abort()
        return
      }
    }
    if (timeoutMs !== undefined) timer = setTimeout(abort, timeoutMs)
    work.then(
      value => {
        if (settled) return
        settled = true
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        reject(mapAsyncError(error))
      },
    )
  })
  // Absorb late rejections from a timed-out or aborted call so they never become unhandled.
  work.catch(() => {})
  try {
    return await raced
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

export function openAsyncIndex(adapter, stream, timeoutMs) {
  if (!isObject(adapter) && typeof adapter !== 'function') fail('invalid options')
  const method = name => (adapter[name] === Object.prototype[name] ? undefined : adapter[name])
  const {getMany, commit, complete} = call(() =>
    ({getMany: method('getMany'), commit: method('commit'), complete: own(adapter, 'complete')}))
  if (typeof getMany !== 'function' || typeof commit !== 'function' ||
      (complete !== undefined && typeof complete !== 'boolean'))
    fail('invalid options')
  return {
    complete: complete === true,
    async getMany(ids, signal) {
      if (ids.length === 0) return new Map()
      const copy = Object.freeze([...ids])
      const raw = await invokeAsync(
        opts => (opts ? getMany.call(adapter, stream, copy, opts) : getMany.call(adapter, stream, copy)),
        timeoutMs, signal)
      return call(() => parseAnswers(raw, copy))
    },
    async commit(entries, signal) {
      if (entries.length === 0) return
      const payload = Object.freeze(entries.map(({id, seq, step}) => Object.freeze({id, seq, step})))
      const result = await invokeAsync(
        opts => (opts ? commit.call(adapter, stream, payload, opts) : commit.call(adapter, stream, payload)),
        timeoutMs, signal)
      if (isRecord(result) && own(result, 'conflict') === true) fail('concurrent write')
    },
  }
}

// Reference asynchronous identity index in memory: atomic conditional put per (stream, id) and
// (stream, seq), idempotent on exact replay.
export function createMemoryAsyncIdentityIndex() {
  const streams = new Map()
  const of = stream => {
    let state = streams.get(stream)
    if (state === undefined) {
      state = {byId: new Map(), bySeq: new Map()}
      streams.set(stream, state)
    }
    return state
  }
  return Object.freeze({
    async getMany(stream, ids) {
      const {byId} = of(stream)
      return ids.map(id => {
        const record = byId.get(id)
        return {id, record: record === undefined ? null : {seq: record.seq, step: record.step}}
      })
    },
    async commit(stream, entries) {
      const {byId, bySeq} = of(stream)
      const pendingById = new Map()
      const pendingBySeq = new Map()
      for (const {id, seq, step} of entries) {
        const prevId = pendingById.get(id) ?? byId.get(id)
        if (prevId !== undefined && (prevId.seq !== seq || prevId.step !== step)) fail('concurrent write')
        const prevSeq = pendingBySeq.get(seq) ?? bySeq.get(seq)
        if (prevSeq !== undefined && (prevSeq.id !== id || prevSeq.step !== step)) fail('concurrent write')
        pendingById.set(id, {seq, step})
        pendingBySeq.set(seq, {id, step})
      }
      for (const [id, record] of pendingById) byId.set(id, record)
      for (const [seq, record] of pendingBySeq) bySeq.set(seq, record)
    },
  })
}
