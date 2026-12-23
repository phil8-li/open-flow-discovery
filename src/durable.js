// FL-09: durable recovery. openFlow keeps one stream's snapshot in memory and makes every batch
// durable before its report is returned: write-ahead journal first, checkpoint now and then. The
// host supplies the storage.
//
// Store contract, all methods may be asynchronous:
//   load(stream)              -> {checkpoint: string | null, journal: string[]}, journal in order
//   append(stream, record)    make one record durable. After a crash it is there whole or not at all
//   checkpoint(stream, text)  replace the checkpoint atomically, then drop the journal. A crash
//                             between the two is harmless: old records are recognized and skipped
//
// Batches are numbered from 1. A host that awaits each append has only the last batch in doubt after a
// crash: recorded, but its report not delivered. `last` holds that report after recovery, and
// appending the same batch again returns it instead of evaluating the events twice.
//
// Recovery evaluates the journal again and must reach the reports that were given. So a record also
// holds what the evaluation took from outside: the bounds in force, and what the identity index
// answered. The index itself is not consulted for the past; the host may attach, fill or detach it.
import {fail, FlowError, guardAsync} from './errors.js'
import {compilePolicy, deepFreeze, isObject, isRecord, isSeq, onlyKeys, own} from './input.js'
import {createSnapshot, digestOf, parseBounds, resumeInspect} from './snapshot.js'
import {parseOptions} from './window.js'
import {openIndex} from './identity.js'
import {sha256} from './sha256.js'

const OPEN_KEYS = new Set(['store', 'policy', 'checkpointEvery', 'maxIdentityEntries', 'maxRanges', 'identityIndex'])
const JOURNAL = 'ofd-journal-1'
const CHECKPOINT = 'ofd-checkpoint-1'

// One line: tag, batch number, policy digest, checksum of all the rest, JSON body.
function seal(tag, batch, policy, body) {
  return `${tag} ${batch} ${policy} ${sha256(`${tag} ${batch} ${policy} ${body}`)} ${body}`
}

const SEALED = /^(ofd-[a-z]+-1) ([1-9][0-9]{0,15}) (sha256:[0-9a-f]{64}) ([0-9a-f]{64}) ([^]*)$/

// A record that does not match its checksum was changed after it was written: never guess past it.
function unseal(tag, text) {
  const match = typeof text === 'string' ? SEALED.exec(text) : null
  if (match === null || match[1] !== tag) fail('corrupt storage')
  const [, , batch, policy, sum, body] = match
  if (sha256(`${tag} ${batch} ${policy} ${body}`) !== sum) fail('corrupt storage')
  try {
    return {batch: Number(batch), policy, body: JSON.parse(body)}
  } catch {
    return fail('corrupt storage')
  }
}

async function stored(run) {
  try {
    return await run()
  } catch (error) {
    if (error instanceof FlowError && error.code === 'ERR_CORRUPT_STORAGE') throw error
    return fail('storage failure')
  }
}

// Pass an identity index through and note the records it returned.
function listen(index) {
  if (!isObject(index) && typeof index !== 'function') return {adapter: index, notes: () => null}
  const found = new Map()
  const inherited = name => index[name] === Object.prototype[name]
  const adapter = {
    get(stream, id) {
      const record = index.get(stream, id)
      if (record !== undefined && record !== null) found.set(id, record)
      return record
    },
    set: typeof index.set === 'function' && !inherited('set') ? (stream, id, record) => index.set(stream, id, record) : undefined,
    commit: typeof index.commit === 'function' && !inherited('commit') ? (stream, records) => index.commit(stream, records) : undefined,
    complete: own(index, 'complete'),
  }
  if (typeof index.get !== 'function') delete adapter.get
  return {adapter, notes: () => ({complete: adapter.complete === true, found: [...found].map(([id, {seq, step}]) => [id, seq, step])})}
}

// The answers an index gave then. What it was told to store, it has: that came before the record.
function recall(notes) {
  if (notes === null) return undefined
  const found = new Map(notes.found.map(([id, seq, step]) => [id, {seq, step}]))
  return {complete: notes.complete, get: (_, id) => found.get(id), set() {}}
}

// Only the fields that matter, read once, so that what is evaluated is what is recorded.
function copyEvents(events) {
  if (!Array.isArray(events)) fail('invalid stream')
  return Array.from({length: events.length}, (_, i) => {
    const event = own(events, i)
    if (!isObject(event)) fail('invalid stream')
    return {id: own(event, 'id'), stream: own(event, 'stream'), step: own(event, 'step'), seq: own(event, 'seq')}
  })
}

export function openFlow(options) {
  return guardAsync(async () => {
    if (!isRecord(options) || !onlyKeys(options, OPEN_KEYS)) fail('invalid options')
    const policy = own(options, 'policy')
    const store = own(options, 'store')
    const checkpointEvery = own(options, 'checkpointEvery') ?? 64
    const identityIndex = own(options, 'identityIndex')
    if (!isSeq(checkpointEvery) || checkpointEvery < 1) fail('invalid options')
    if (!isObject(store) || ['load', 'append', 'checkpoint'].some(name => typeof store[name] !== 'function')) fail('invalid options')
    const compiled = compilePolicy(policy, true)
    const bounds = parseBounds(options)
    const digest = digestOf(compiled)
    const stream = compiled.scope
    if (identityIndex !== undefined) openIndex(identityIndex, stream) // fails here, not at the first batch

    let snapshot = createSnapshot(policy, bounds)
    let last = null // {batch, digest, result: {report, identity}}
    let batch = 0
    let pending = 0 // journal records since the checkpoint

    // Pure except for the identity index, which only receives events of the snapshot passed in. That
    // snapshot is already durable: it is a checkpoint plus journal records.
    const evaluate = (content, limits, index) => {
      const events = content.events.map(([seq, id, step]) => ({id, stream, step, seq}))
      const {missing, maxChecks} = content
      return resumeInspect(snapshot, events, policy, {missing, maxChecks, ...limits, identityIndex: index})
    }
    const adopt = (number, contentDigest, {report, identity, snapshot: next}) => {
      snapshot = next
      batch = number
      last = {batch: number, digest: contentDigest, result: {report, identity}}
    }

    const loaded = await stored(() => store.load(stream))
    const text = isRecord(loaded) ? own(loaded, 'checkpoint') : undefined
    const journal = isRecord(loaded) ? own(loaded, 'journal') : undefined
    if ((text !== null && typeof text !== 'string') || !Array.isArray(journal)) fail('storage failure')
    if (text !== null) {
      const {batch: number, body} = unseal(CHECKPOINT, text)
      if (!isRecord(body) || !(own(body, 'last') === null || isRecord(own(body, 'last')))) fail('corrupt storage')
      // Validates the whole snapshot, and refuses one of another policy, version or stream.
      resumeInspect(body.snapshot, [], policy)
      snapshot = deepFreeze(body.snapshot)
      batch = number
      last = deepFreeze(body.last)
    }
    const checkpointed = batch
    let skipped = 0
    for (let i = 0; i < journal.length; i++) {
      const record = unseal(JOURNAL, own(journal, i))
      if (record.policy !== digest) fail('policy digest mismatch')
      if (record.batch <= checkpointed) {
        // Written before the checkpoint; the crash came before the journal was dropped.
        if (batch !== checkpointed) fail('corrupt storage')
        skipped++
        continue
      }
      if (record.batch !== batch + 1) fail('corrupt storage') // a hole, or two writers
      const {content, limits, index} = record.body
      adopt(record.batch, sha256(JSON.stringify(content)), evaluate(content, limits, recall(index)))
      pending++
    }
    const recovered = deepFreeze({checkpoint: checkpointed, replayed: pending, skipped})

    // After a failed write the store may or may not have the record. Only a new openFlow can tell.
    let broken = false
    let queue = Promise.resolve()
    const exclusive = run => {
      const result = queue.then(() => guardAsync(async () => {
        if (broken) fail('storage failure')
        return run()
      }))
      queue = result.catch(() => {})
      return result
    }
    const write = async run => {
      try {
        await stored(run)
      } catch (error) {
        broken = true
        throw error
      }
    }
    const saveCheckpoint = async () => {
      if (batch === 0 || pending === 0) return
      await write(() => store.checkpoint(stream, seal(CHECKPOINT, batch, digest, JSON.stringify({snapshot, last}))))
      pending = 0
    }
    const answer = replayed => deepFreeze({batch: last.batch, replayed, ...last.result})

    return Object.freeze({
      stream,
      recovered,
      get snapshot() { return snapshot },
      get batch() { return batch },
      get last() { return last === null ? null : answer(true) },
      append(events, appendOptions) {
        // Read the caller's arrays now, not when the queue gets here. The order of events within a
        // batch and exact duplicates have no meaning, so a retry that differs in them is the same batch.
        const prepared = guardAsync(async () => {
          const {ranges, maxChecks} = parseOptions(appendOptions)
          const copy = copyEvents(events)
          if (copy.some(event => event.stream !== stream || !isSeq(event.seq))) fail('invalid stream')
          copy.sort((a, b) => a.seq - b.seq)
          const seen = new Map()
          const distinct = copy.filter(({id, seq, step}) => {
            const first = seen.get(id)
            if (first === undefined) seen.set(id, {seq, step})
            return first === undefined || first.seq !== seq || first.step !== step
          })
          return {events: distinct.map(({seq, id, step}) => [seq, id, step]), missing: ranges, maxChecks}
        })
        prepared.catch(() => {})
        return exclusive(async () => {
          const content = await prepared
          const contentText = JSON.stringify(content)
          const contentDigest = sha256(contentText)
          if (last !== null && last.digest === contentDigest) return answer(true)
          const {adapter, notes} = listen(identityIndex)
          const result = evaluate(content, bounds, adapter)
          const limits = {maxIdentityEntries: result.snapshot.identity.limit, maxRanges: result.snapshot.coverage.limit}
          const body = `{"content":${contentText},"limits":${JSON.stringify(limits)},"index":${JSON.stringify(notes())}}`
          await write(() => store.append(stream, seal(JOURNAL, batch + 1, digest, body)))
          adopt(batch + 1, contentDigest, result)
          pending++
          const reply = answer(false)
          if (pending >= checkpointEvery) await saveCheckpoint()
          return reply
        })
      },
      checkpoint: () => exclusive(saveCheckpoint),
    })
  })
}

// A store in memory: for tests, demos and as a reference for the contract.
export function createMemoryStore() {
  const streams = new Map()
  const of = stream => {
    if (!streams.has(stream)) streams.set(stream, {checkpoint: null, journal: []})
    return streams.get(stream)
  }
  return Object.freeze({
    async load(stream) {
      const {checkpoint, journal} = of(stream)
      return {checkpoint, journal: [...journal]}
    },
    async append(stream, record) { of(stream).journal.push(record) },
    async checkpoint(stream, text) { streams.set(stream, {checkpoint: text, journal: []}) },
  })
}
