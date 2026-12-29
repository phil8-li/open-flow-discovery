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
import {compilePolicy, deepFreeze, exactKeys, isCode, isKey, isObject, isRecord, isSeq, onlyKeys, own} from './input.js'
import {collectQueryIds, createSnapshot, digestOf, parseBounds, planAsyncBatch, resumeInspect, resumeInspectCompiled} from './snapshot.js'
import {parseOptions} from './window.js'
import {isSignal, openAsyncIndex, openIndex, validLimit, validTimeout} from './identity.js'
import {LIMITS} from './limits.js'
import {sha256} from './sha256.js'

const OPEN_KEYS = new Set([
  'store', 'policy', 'checkpointEvery', 'maxIdentityEntries', 'maxRanges',
  'identityIndex', 'asyncIdentityIndex', 'indexTimeoutMs', 'signal',
])
const APPEND_KEYS = new Set(['missing', 'maxChecks', 'signal'])
const CHECKPOINT_KEYS = new Set(['snapshot', 'last'])
const CHECKPOINT_CARRIED_KEYS = new Set(['snapshot', 'last', 'uncommitted', 'confirmedIndexed', 'requiresComplete'])
const LAST_RECORD_KEYS = new Set(['batch', 'digest', 'result'])
const LAST_RESULT_KEYS = new Set(['report', 'identity'])
const JOURNAL_BODY_KEYS = new Set(['content', 'limits', 'index'])
const CONTENT_KEYS = new Set(['events', 'missing', 'maxChecks'])
const LIMITS_KEYS = new Set(['maxIdentityEntries', 'maxRanges'])
const SYNC_INDEX_KEYS = new Set(['complete', 'found'])
const ASYNC_INDEX_KEYS = new Set(['mode', 'complete', 'found'])
const HEX64 = /^[0-9a-f]{64}$/
const JOURNAL = 'ofd-journal-1'
const CHECKPOINT = 'ofd-checkpoint-1'
const RECORD_BATCH = /^ofd-(?:journal|checkpoint)-1 ([1-9][0-9]{0,15}) /

const batchOf = record => {
  const match = typeof record === 'string' ? RECORD_BATCH.exec(record) : null
  return match === null ? null : Number(match[1])
}

const stateDigest = (snap, contentDigest, {report, identity}) => sha256(JSON.stringify([snap, contentDigest, report, identity]))

function checkpointStateDigest(text) {
  if (!SEALED.test(text)) return undefined
  try {
    const {body} = unseal(CHECKPOINT, text)
    if (!isRecord(body) || !isRecord(own(body, 'last'))) return undefined
    const d = own(body.last, 'digest')
    const s = own(body, 'snapshot')
    const r = own(body.last, 'result')
    return typeof d === 'string' && s !== undefined && isRecord(r) &&
      own(r, 'report') !== undefined && own(r, 'identity') !== undefined
      ? stateDigest(s, d, r)
      : undefined
  } catch {
    return undefined
  }
}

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
  let result
  try {
    result = await run()
  } catch (error) {
    if (error instanceof FlowError && error.code === 'ERR_CORRUPT_STORAGE') throw error
    if (isObject(error) && own(error, 'code') === 'ERR_CONCURRENT_WRITE') fail('concurrent write')
    return fail('storage failure')
  }
  if (isRecord(result) && own(result, 'conflict') === true) fail('concurrent write')
  return result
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

function readFoundTuples(found) {
  if (!Array.isArray(found)) fail('corrupt storage')
  for (let i = 0; i < found.length; i++) {
    const item = own(found, i)
    if (!Array.isArray(item) || item.length !== 3) fail('corrupt storage')
    const [id, seq, step] = [own(item, 0), own(item, 1), own(item, 2)]
    if (!isKey(id) || !isSeq(seq) || !isCode(step)) fail('corrupt storage')
  }
}

function recallAsync(notes) {
  if (!isRecord(notes) || !exactKeys(notes, ASYNC_INDEX_KEYS) || typeof own(notes, 'complete') !== 'boolean')
    fail('corrupt storage')
  const found = own(notes, 'found')
  readFoundTuples(found)
  const answers = new Map()
  for (let i = 0; i < found.length; i++) {
    const [id, seq, step] = own(found, i)
    answers.set(id, {seq: seq + 0, step})
  }
  return {complete: notes.complete, answers}
}

function readLast(value, expectedBatch) {
  if (!isRecord(value) || !exactKeys(value, LAST_RECORD_KEYS)) fail('corrupt storage')
  const batch = own(value, 'batch')
  const digest = own(value, 'digest')
  const result = own(value, 'result')
  if (batch !== expectedBatch || typeof digest !== 'string' || !HEX64.test(digest)) fail('corrupt storage')
  if (!isRecord(result) || !exactKeys(result, LAST_RESULT_KEYS)) fail('corrupt storage')
  if (!isRecord(own(result, 'report')) || !isRecord(own(result, 'identity'))) fail('corrupt storage')
  return value
}

function readJournalBody(body) {
  if (!isRecord(body) || !exactKeys(body, JOURNAL_BODY_KEYS)) fail('corrupt storage')
  const content = own(body, 'content')
  const limits = own(body, 'limits')
  const index = own(body, 'index')
  if (!isRecord(content) || !exactKeys(content, CONTENT_KEYS)) fail('corrupt storage')
  const events = own(content, 'events')
  const missing = own(content, 'missing')
  const maxChecks = own(content, 'maxChecks')
  if (!Array.isArray(events) || !Array.isArray(missing) || !isSeq(maxChecks) || maxChecks < 1 || maxChecks > LIMITS.maxChecks)
    fail('corrupt storage')
  for (let i = 0; i < events.length; i++) {
    const item = own(events, i)
    if (!Array.isArray(item) || item.length !== 3) fail('corrupt storage')
    if (!isSeq(own(item, 0)) || !isKey(own(item, 1)) || !isCode(own(item, 2))) fail('corrupt storage')
  }
  for (let i = 0; i < missing.length; i++) {
    const range = own(missing, i)
    if (!Array.isArray(range) || range.length !== 2) fail('corrupt storage')
    const [start, end] = [own(range, 0), own(range, 1)]
    if (!isSeq(start) || !isSeq(end) || start > end) fail('corrupt storage')
  }
  if (!isRecord(limits) || !exactKeys(limits, LIMITS_KEYS)) fail('corrupt storage')
  const maxIdentityEntries = own(limits, 'maxIdentityEntries')
  const maxRanges = own(limits, 'maxRanges')
  if (!validLimit(maxIdentityEntries) || !isSeq(maxRanges) || maxRanges < 1 || maxRanges > LIMITS.maxRanges)
    fail('corrupt storage')
  if (index !== null) {
    if (!isRecord(index)) fail('corrupt storage')
    if (own(index, 'mode') === 'async') {
      if (!exactKeys(index, ASYNC_INDEX_KEYS)) fail('corrupt storage')
    } else {
      if (!exactKeys(index, SYNC_INDEX_KEYS) || typeof own(index, 'complete') !== 'boolean') fail('corrupt storage')
      readFoundTuples(own(index, 'found'))
    }
  }
  return {content, limits, index}
}

function serializeAsyncNotes(complete, answers) {
  const found = []
  for (const [id, rec] of answers) if (rec !== null) found.push([id, rec.seq, rec.step])
  found.sort((a, b) => a[1] - b[1] ||
    (typeof a[0] === typeof b[0] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : typeof a[0] === 'number' ? -1 : 1))
  return {mode: 'async', complete, found}
}

function readUncommitted(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length === 0) fail('corrupt storage')
  const entries = []
  for (let i = 0; i < value.length; i++) {
    const item = own(value, i)
    if (!Array.isArray(item) || item.length !== 3) fail('corrupt storage')
    const [seq, id, step] = [own(item, 0), own(item, 1), own(item, 2)]
    if (!isSeq(seq) || !isKey(id) || !isCode(step)) fail('corrupt storage')
    entries.push({id, seq: seq + 0, step})
  }
  return entries
}

const ANCHOR_KEYS = new Set(['id', 'step', 'seq'])

function readAnchor(value, lastSeq) {
  if (value === null) return null
  if (!isRecord(value) || !exactKeys(value, ANCHOR_KEYS)) fail('corrupt storage')
  const [id, step, seq] = [own(value, 'id'), own(value, 'step'), own(value, 'seq')]
  if (!isKey(id) || !isCode(step) || !isSeq(seq) || lastSeq === null || seq > lastSeq) fail('corrupt storage')
  return {id, step, seq: seq + 0}
}

function readCarriedMeta(body, hasCarried, snapshotIndexed, lastSeq) {
  const rawConfirmed = own(body, 'confirmedIndexed')
  const rawRequiresComplete = own(body, 'requiresComplete')
  if (!hasCarried) {
    if (rawConfirmed !== undefined || rawRequiresComplete !== undefined) fail('corrupt storage')
    return {anchor: snapshotIndexed, requiresComplete: false}
  }
  if (rawConfirmed === undefined) fail('corrupt storage')
  if (rawRequiresComplete !== undefined && rawRequiresComplete !== true) fail('corrupt storage')
  return {
    anchor: readAnchor(rawConfirmed, lastSeq),
    requiresComplete: rawRequiresComplete === true,
  }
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
    const asyncIdentityIndex = own(options, 'asyncIdentityIndex')
    const indexTimeoutMs = own(options, 'indexTimeoutMs')
    const openSignal = own(options, 'signal')
    if (!isSeq(checkpointEvery) || checkpointEvery < 1) fail('invalid options')
    if (identityIndex !== undefined && asyncIdentityIndex !== undefined) fail('invalid options')
    if (indexTimeoutMs !== undefined && (!validTimeout(indexTimeoutMs) || typeof setTimeout !== 'function')) fail('invalid options')
    if (openSignal !== undefined && !isSignal(openSignal)) fail('invalid options')
    if (!isObject(store) || ['load', 'append', 'checkpoint'].some(name => typeof store[name] !== 'function')) fail('invalid options')
    const compiled = compilePolicy(policy, true)
    const bounds = parseBounds(options)
    const digest = digestOf(compiled)
    const stream = compiled.scope
    if (identityIndex !== undefined) openIndex(identityIndex, stream) // fails here, not at the first batch
    const asyncIndex = asyncIdentityIndex === undefined ? null : openAsyncIndex(asyncIdentityIndex, stream, indexTimeoutMs)

    let snapshot = createSnapshot(policy, bounds)
    let last = null // {batch, digest, result: {report, identity}}
    let batch = 0
    let pending = 0 // journal records since the checkpoint
    let cachedDigest = null
    let cachedBatch = -1
    const currentStateDigest = () => {
      if (batch === 0) return null
      if (cachedBatch !== batch) {
        cachedDigest = stateDigest(snapshot, last.digest, last.result)
        cachedBatch = batch
      }
      return cachedDigest
    }
    // Pure except for the identity index, which only receives events of the snapshot passed in. That
    // snapshot is already durable: it is a checkpoint plus journal records.
    const evaluateOn = (snap, content, limits, index) => {
      const events = content.events.map(([seq, id, step]) => ({id, stream, step, seq}))
      const {missing, maxChecks} = content
      return deepFreeze(resumeInspectCompiled(snap, events, compiled, digest,
        {missing, maxChecks, ...limits, identityIndex: index}))
    }
    const evaluateAsyncOn = (snap, content, limits, answers) => {
      const events = content.events.map(([seq, id, step]) => ({id, stream, step, seq}))
      const {missing, maxChecks} = content
      return planAsyncBatch(snap, events, policy, {missing, maxChecks, ...limits}, answers)
    }
    const evaluate = (content, limits, index) => evaluateOn(snapshot, content, limits, index)
    const evaluateAsync = (content, limits, answers) => evaluateAsyncOn(snapshot, content, limits, answers)
    const loadStored = async () => {
      const current = await stored(() => store.load(stream))
      const cpText = isRecord(current) ? own(current, 'checkpoint') : undefined
      const records = isRecord(current) ? own(current, 'journal') : undefined
      if ((cpText !== null && typeof cpText !== 'string') || !Array.isArray(records)) fail('storage failure')
      return {text: cpText, journal: records}
    }
    const readCheckpoint = cpText => {
      const {batch: number, policy: checkpointPolicy, body} = unseal(CHECKPOINT, cpText)
      if (!isRecord(body)) fail('corrupt storage')
      const hasUncommitted = own(body, 'uncommitted') !== undefined
      if (hasUncommitted ? !onlyKeys(body, CHECKPOINT_CARRIED_KEYS) || own(body, 'snapshot') === undefined ||
          own(body, 'last') === undefined || own(body, 'confirmedIndexed') === undefined
        : !exactKeys(body, CHECKPOINT_KEYS)) fail('corrupt storage')
      // Validates the whole snapshot, and refuses one of another policy, version or stream.
      resumeInspect(body.snapshot, [], policy)
      if (checkpointPolicy !== digest) fail('corrupt storage')
      const checkedLast = readLast(own(body, 'last'), number)
      return {batch: number, body, snapshot: body.snapshot, last: checkedLast}
    }
    const adopt = (number, contentDigest, {report, identity, snapshot: next}, knownDigest = null) => {
      snapshot = next
      batch = number
      last = {batch: number, digest: contentDigest, result: {report, identity}}
      if (knownDigest !== null) {
        cachedDigest = knownDigest
        cachedBatch = number
      } else {
        cachedBatch = -1
      }
    }

    const uncommittedById = new Map()
    let carriedFrom = [] // the stored records that `uncommitted` was read from
    const addUncommitted = entries => {
      for (const {id, seq, step} of entries)
        if (!uncommittedById.has(id)) uncommittedById.set(id, {id, seq, step})
    }
    let confirmedAnchor = null
    let requiresComplete = false

    const requiredAnchors = new Map()
    const addRequiredAnchor = anchor => {
      if (anchor !== null && !requiredAnchors.has(anchor.id))
        requiredAnchors.set(anchor.id, {id: anchor.id, seq: anchor.seq, step: anchor.step})
    }
    let recoveryNeedsComplete = false
    const pendingCommits = []
    const pendingCommitIds = new Set()
    const queueCommit = entries => {
      if (entries.length === 0) return
      pendingCommits.push(entries)
      for (const {id} of entries) pendingCommitIds.add(id)
    }

    const {text, journal} = await loadStored()
    if (text !== null) {
      const {batch: number, body, snapshot: cpSnapshot, last: checkedLast} = readCheckpoint(text)
      const carried = readUncommitted(own(body, 'uncommitted'))
      const snapshotIndexed = isRecord(own(cpSnapshot, 'identity')) ? own(cpSnapshot.identity, 'indexed') : null
      const meta = readCarriedMeta(body, carried.length > 0, snapshotIndexed, own(cpSnapshot, 'lastSeq'))
      snapshot = deepFreeze(cpSnapshot)
      batch = number
      last = deepFreeze(checkedLast)
      cachedDigest = stateDigest(snapshot, last.digest, last.result)
      cachedBatch = number
      confirmedAnchor = meta.anchor
      requiresComplete = meta.requiresComplete
      if (carried.length > 0) queueCommit(carried)
      if (meta.anchor !== null) addRequiredAnchor(meta.anchor)
      if (meta.requiresComplete) recoveryNeedsComplete = true
    }
    let checkpointed = batch
    let checkpointedDigest = cachedBatch === batch ? cachedDigest : null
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
      const {content, limits, index} = readJournalBody(record.body)
      const contentDigest = sha256(JSON.stringify(content))
      if (isRecord(index) && own(index, 'mode') === 'async') {
        const recalled = recallAsync(index)
        const prevIdentity = isRecord(own(snapshot, 'identity')) ? snapshot.identity : null
        const prevIndexed = prevIdentity === null ? null : prevIdentity.indexed
        const prevForgotten = prevIdentity === null ? null : prevIdentity.forgotten
        if (prevIndexed !== null && !pendingCommitIds.has(prevIndexed.id)) {
          addRequiredAnchor(prevIndexed)
        }
        let witness = null
        for (const [id, rec] of recalled.answers) {
          if (rec !== null && !pendingCommitIds.has(id) && snapshot.lastSeq !== null && rec.seq <= snapshot.lastSeq) {
            const entry = {id, seq: rec.seq, step: rec.step}
            addRequiredAnchor(entry)
            if (witness === null || entry.seq > witness.seq) witness = entry
          }
        }
        if (witness !== null && confirmedAnchor === null) confirmedAnchor = witness
        else if (witness === null && prevIndexed === null && prevForgotten !== null && recalled.complete === true) {
          recoveryNeedsComplete = true
          requiresComplete = true
        }
        const planned = evaluateAsync(content, limits, recalled)
        queueCommit(planned.toCommit)
        adopt(record.batch, contentDigest, planned)
      } else {
        const result = evaluate(content, limits, recall(index))
        const nextIndexed = result.snapshot.identity.indexed
        if (nextIndexed !== null && !pendingCommitIds.has(nextIndexed.id)) {
          addRequiredAnchor(nextIndexed)
          confirmedAnchor = nextIndexed
        }
        adopt(record.batch, contentDigest, result)
      }
      pending++
    }
    if (pendingCommits.length > 0) {
      if (asyncIndex !== null) {
        // Verify earlier confirmed anchors in one getMany before recovery writes to the index,
        // so replaying pending entries cannot mask an emptied or replaced index.
        if (recoveryNeedsComplete && !asyncIndex.complete) fail('identity index')
        if (requiredAnchors.size > 0) {
          const verified = await asyncIndex.getMany([...requiredAnchors.keys()], openSignal)
          for (const [id, expected] of requiredAnchors) {
            const actual = verified.get(id)
            if (actual === undefined || actual === null || actual.seq !== expected.seq || actual.step !== expected.step)
              fail('identity index')
          }
        }
        const merged = new Map()
        for (const entries of pendingCommits)
          for (const entry of entries) if (!merged.has(entry.id)) merged.set(entry.id, entry)
        const toCommit = [...merged.values()].sort((a, b) => a.seq - b.seq)
        if (toCommit.length > 0) await asyncIndex.commit(toCommit, openSignal)
      } else {
        // When detached, retain uncommitted entries and the confirmed anchor so a later checkpoint
        // neither drops unconfirmed writes nor masks a wiped index on reattach.
        for (const entries of pendingCommits) addUncommitted(entries)
        carriedFrom = [...(text === null ? [] : [text]), ...journal]
      }
    }
    const recovered = deepFreeze({checkpoint: checkpointed, replayed: pending, skipped})

    // After a failed write the store or index may or may not have the record. Only a new openFlow can tell.
    let broken = false
    let brokenReason = 'storage failure'
    let queue = Promise.resolve()
    const exclusive = run => {
      const result = queue.then(() => guardAsync(async () => {
        if (broken) fail(brokenReason)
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
        brokenReason = error instanceof FlowError && error.code === 'ERR_CONCURRENT_WRITE' ? 'concurrent write' : 'storage failure'
        throw error
      }
    }
    const confirmLastInStore = async () => {
      const {text: curText, journal: curJournal} = await loadStored()
      let curSnap = createSnapshot(policy, bounds)
      let curBatch = 0
      let curContentDigest = null
      let curResult = null
      if (curText !== null) {
        const cp = readCheckpoint(curText)
        curSnap = cp.snapshot
        curBatch = cp.batch
        curContentDigest = cp.last.digest
        curResult = cp.last.result
      }
      const cpBatch = curBatch
      for (let i = 0; i < curJournal.length && curBatch < last.batch; i++) {
        const rec = unseal(JOURNAL, own(curJournal, i))
        if (rec.policy !== digest) fail('policy digest mismatch')
        if (rec.batch <= cpBatch) {
          if (curBatch !== cpBatch) fail('corrupt storage')
          continue
        }
        if (rec.batch !== curBatch + 1) fail('corrupt storage')
        const {content, limits, index} = readJournalBody(rec.body)
        curContentDigest = sha256(JSON.stringify(content))
        const replayed = isRecord(index) && own(index, 'mode') === 'async'
          ? evaluateAsyncOn(curSnap, content, limits, recallAsync(index))
          : evaluateOn(curSnap, content, limits, recall(index))
        curSnap = replayed.snapshot
        curResult = replayed
        curBatch = rec.batch
      }
      return curBatch === last.batch && stateDigest(curSnap, curContentDigest, curResult) === currentStateDigest()
    }
    const saveCheckpoint = async () => {
      if (batch === 0 || pending === 0) return
      // The state digest does not cover carried index entries: write them only while their records are stored.
      if (uncommittedById.size > 0) {
        const {text: curText, journal: curJournal} = await loadStored()
        const present = new Set([curText, ...curJournal])
        if (!carriedFrom.every(record => present.has(record))) {
          broken = true
          brokenReason = 'concurrent write'
          fail('concurrent write')
        }
      }
      const body = uncommittedById.size > 0
        ? {
            snapshot,
            last,
            uncommitted: [...uncommittedById.values()]
              .sort((a, b) => a.seq - b.seq)
              .map(({seq, id, step}) => [seq, id, step]),
            confirmedIndexed: confirmedAnchor === null
              ? null
              : {id: confirmedAnchor.id, step: confirmedAnchor.step, seq: confirmedAnchor.seq},
            ...(requiresComplete ? {requiresComplete: true} : {}),
          }
        : {snapshot, last}
      const cpDigest = currentStateDigest()
      const sealed = seal(CHECKPOINT, batch, digest, JSON.stringify(body))
      await write(() => store.checkpoint(
        stream,
        sealed,
        {batch, expectedBatch: checkpointed, digest: cpDigest, expectedDigest: checkpointedDigest},
      ))
      checkpointed = batch
      checkpointedDigest = cpDigest
      if (uncommittedById.size > 0) carriedFrom = [sealed]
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
          const {ranges, maxChecks} = parseOptions(appendOptions, APPEND_KEYS)
          const signal = isRecord(appendOptions) ? own(appendOptions, 'signal') : undefined
          if (signal !== undefined && !isSignal(signal)) fail('invalid options')
          const copy = copyEvents(events)
          if (copy.some(event => event.stream !== stream || !isSeq(event.seq))) fail('invalid stream')
          copy.sort((a, b) => a.seq - b.seq)
          const seen = new Map()
          const distinct = copy.filter(({id, seq, step}) => {
            const first = seen.get(id)
            if (first === undefined) seen.set(id, {seq, step})
            return first === undefined || first.seq !== seq || first.step !== step
          })
          return {content: {events: distinct.map(({seq, id, step}) => [seq, id, step]), missing: ranges, maxChecks}, signal}
        })
        prepared.catch(() => {})
        return exclusive(async () => {
          const {content, signal} = await prepared
          const validKeys = content.events.every(([, id, step]) => isKey(id) && isCode(step))
          if (!validKeys) {
            if (asyncIndex !== null) fail('invalid stream')
            // Preserve 0.5.0 error precedence on sync/no-index paths without invoking JSON.stringify or last.digest.
            evaluate(content, bounds, listen(identityIndex).adapter)
            fail('invalid stream')
          }
          const contentText = JSON.stringify(content)
          const contentDigest = sha256(contentText)
          if (last !== null && last.digest === contentDigest) {
            if (!(await confirmLastInStore())) {
              broken = true
              brokenReason = 'concurrent write'
              fail('concurrent write')
            }
            return answer(true)
          }
          if (asyncIndex !== null) {
            // Order: validate keys -> getMany once -> decide -> append journal -> commit index -> checkpoint.
            const queryIds = collectQueryIds(snapshot, content.events)
            const answers = await asyncIndex.getMany(queryIds, signal)
            const planned = evaluateAsync(content, bounds, {complete: asyncIndex.complete, answers})
            const limits = {maxIdentityEntries: planned.snapshot.identity.limit, maxRanges: planned.snapshot.coverage.limit}
            const notes = serializeAsyncNotes(asyncIndex.complete, answers)
            const body = `{"content":${contentText},"limits":${JSON.stringify(limits)},"index":${JSON.stringify(notes)}}`
            const expectedDigest = currentStateDigest()
            const nextDigest = stateDigest(planned.snapshot, contentDigest, planned)
            await write(() => store.append(
              stream,
              seal(JOURNAL, batch + 1, digest, body),
              {batch: batch + 1, expectedBatch: batch, digest: nextDigest, expectedDigest},
            ))
            if (planned.toCommit.length > 0) {
              try {
                await asyncIndex.commit(planned.toCommit, signal)
              } catch (error) {
                broken = true
                brokenReason = error instanceof FlowError && error.code === 'ERR_CONCURRENT_WRITE' ? 'concurrent write' : 'identity index'
                throw error
              }
            }
            adopt(batch + 1, contentDigest, planned, nextDigest)
            pending++
            const reply = answer(false)
            if (pending >= checkpointEvery) await saveCheckpoint()
            return reply
          }
          const {adapter, notes} = listen(identityIndex)
          const result = evaluate(content, bounds, adapter)
          const limits = {maxIdentityEntries: result.snapshot.identity.limit, maxRanges: result.snapshot.coverage.limit}
          const body = `{"content":${contentText},"limits":${JSON.stringify(limits)},"index":${JSON.stringify(notes())}}`
          const expectedDigest = currentStateDigest()
          const nextDigest = stateDigest(result.snapshot, contentDigest, result)
          await write(() => store.append(
            stream,
            seal(JOURNAL, batch + 1, digest, body),
            {batch: batch + 1, expectedBatch: batch, digest: nextDigest, expectedDigest},
          ))
          adopt(batch + 1, contentDigest, result, nextDigest)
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

// A store in memory: for tests, demos and as a reference for the contract. Enforces batch
// and state-digest compare-and-set when context is supplied so at most one writer can advance a stream.
export function createMemoryStore() {
  const streams = new Map()
  const of = stream => {
    let state = streams.get(stream)
    if (state === undefined) {
      state = {checkpoint: null, checkpointBatch: 0, checkpointDigest: null, lastBatch: 0, lastDigest: null, journal: []}
      streams.set(stream, state)
    }
    return state
  }
  return Object.freeze({
    async load(stream) {
      const {checkpoint, journal} = of(stream)
      return {checkpoint, journal: journal.map(row => row.record)}
    },
    async append(stream, record, context) {
      const state = of(stream)
      const hasContext = isRecord(context)
      const expected = hasContext ? own(context, 'expectedBatch') : undefined
      const expectedDigest = hasContext ? own(context, 'expectedDigest') : undefined
      const number = hasContext ? own(context, 'batch') : batchOf(record)
      const recDigest = hasContext ? own(context, 'digest') : undefined
      if (expected !== undefined && state.lastBatch !== expected) fail('concurrent write')
      if (expectedDigest !== undefined && state.lastDigest !== undefined && state.lastDigest !== expectedDigest)
        fail('concurrent write')
      state.journal.push({batch: number, digest: recDigest, record})
      if (typeof number === 'number' && number > state.lastBatch) {
        state.lastBatch = number
        state.lastDigest = recDigest
      }
    },
    async checkpoint(stream, text, context) {
      const state = of(stream)
      const hasContext = isRecord(context)
      const number = hasContext ? own(context, 'batch') : batchOf(text)
      const ctxDigest = hasContext ? own(context, 'digest') : undefined
      if (typeof number === 'number') {
        if (number < state.checkpointBatch) fail('concurrent write')
        if (hasContext) {
          const row = state.journal.find(r => r.batch === number)
          if (number > state.checkpointBatch && row === undefined) fail('concurrent write')
          const storedDigest = row !== undefined ? row.digest : state.checkpointDigest
          if (ctxDigest !== undefined && storedDigest !== undefined && storedDigest !== ctxDigest) fail('concurrent write')
          if (row !== undefined && storedDigest === undefined && SEALED.test(row.record) && SEALED.test(text)) {
            const jBody = unseal(JOURNAL, row.record).body
            const cBody = unseal(CHECKPOINT, text).body
            if (isRecord(jBody) && isRecord(cBody) && isRecord(own(cBody, 'last')) &&
                own(cBody.last, 'digest') !== sha256(JSON.stringify(own(jBody, 'content'))))
              fail('concurrent write')
          }
          state.checkpointDigest = ctxDigest ?? storedDigest ?? checkpointStateDigest(text)
        } else {
          const cpDigest = checkpointStateDigest(text)
          state.checkpointDigest = cpDigest
          if (number >= state.lastBatch) {
            state.lastBatch = number
            state.lastDigest = cpDigest
          }
        }
        state.checkpoint = text
        state.checkpointBatch = number
        state.journal = state.journal.filter(r => r.batch !== null && r.batch > number)
      } else {
        streams.set(stream, {checkpoint: text, checkpointBatch: 0, checkpointDigest: null, lastBatch: 0, lastDigest: null, journal: []})
      }
    },
  })
}
