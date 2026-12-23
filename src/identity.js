// FL-08: identity across calls. A batch rejects an id that returns at another sequence number. A
// resume can do the same only while it remembers the id, so a snapshot keeps:
//   entries    the latest `limit` accepted events, exactly;
//   forgotten  null, or a summary of the accepted events the snapshot no longer holds: how many, up
//              to which sequence number, and the highest id of each type;
//   indexed    null, or the event up to which every accepted event is in the host identity index.
// An id above the highest forgotten id of its type cannot be a forgotten one, so increasing ids
// (database keys, ULIDs, UUIDv7) stay exact without limit. Any other new id after something was
// forgotten is accepted as unverified, unless an index proves it is new.
import {fail} from './errors.js'
import {exactKeys, isCode, isKey, isObject, isRecord, isSeq, own} from './input.js'
import {LIMITS} from './limits.js'

const IDENTITY_KEYS = new Set(['limit', 'entries', 'forgotten', 'indexed'])
const FORGOTTEN_KEYS = new Set(['events', 'throughSeq', 'maxNumber', 'maxString'])
const EVENT_KEYS = new Set(['id', 'step', 'seq'])

export const validLimit = x => isSeq(x) && x <= LIMITS.maxIdentityEntries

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
