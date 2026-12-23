#!/usr/bin/env node
// FL-08 design experiment: two ways to bound identity and coverage in a snapshot. Not packed, not
// used by the package. Prints one JSON line per measurement; docs/BENCHMARKS.md has the results.
//
//   A (shipped)   exact window of recent ids + highest forgotten id per type (src/identity.js),
//                 and power-of-two envelopes with exact counts for old ranges (src/compact.js).
//   B (rejected)  Bloom filter over all accepted ids, and old ranges rounded out to fixed buckets.
//
// Both state their doubt: an id they cannot prove new is "unverified". A false clear is a reused id
// taken for a new one. A false doubt is a new id that could not be verified.
import {createHash} from 'node:crypto'
import {provablyNew, retire} from '../src/identity.js'
import {compact} from '../src/compact.js'
import {compilePolicy} from '../src/input.js'
import {evaluate} from '../src/engine.js'
import {union} from '../src/ranges.js'
import {rng} from '../tests/support/random.js'

const now = () => Number(process.hrtime.bigint()) / 1e6
const print = value => console.log(JSON.stringify(value))

// ---- Identity ---------------------------------------------------------------------------------

function windowIdentity(limit) {
  let forgotten = null
  let entries = []
  const held = new Set()
  return {
    // 'conflict' is certain, 'new' is certain, 'unverified' is neither.
    accept(event) {
      if (held.has(event.id)) return 'conflict'
      const verdict = provablyNew(forgotten, event.id) ? 'new' : 'unverified'
      entries.push(event)
      held.add(event.id)
      // The package retires once per call; a batch of 256 stands for one call here.
      if (entries.length >= limit + 256) {
        for (const {id} of entries.slice(0, entries.length - limit)) held.delete(id)
        ;({entries, forgotten} = retire(forgotten, entries, limit, () => false))
      }
      return verdict
    },
    bytes: () => JSON.stringify({entries: entries.slice(-limit).map(e => [e.seq, e.id, e.step]), forgotten}).length,
  }
}

function bloomIdentity(kibibytes, hashes = 5) {
  const bits = kibibytes * 8192
  const filter = new Uint8Array(kibibytes * 1024)
  return {
    accept({id}) {
      // Two 32-bit FNV-1a hashes with different seeds, combined (Kirsch-Mitzenmacher).
      let a = 0x811c9dc5
      let b = 0x9747b28c
      const text = typeof id === 'number' ? `n${id}` : `s${id}`
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        a = Math.imul(a ^ c, 0x01000193)
        b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 13)
      }
      let seen = true
      for (let i = 0; i < hashes; i++) {
        const bit = ((a >>> 0) + i * ((b | 1) >>> 0)) % bits
        const mask = 1 << (bit & 7)
        if (!(filter[bit >>> 3] & mask)) {
          seen = false
          filter[bit >>> 3] |= mask
        }
      }
      // A hit is a reuse or a collision: the filter cannot say which, so it is never a conflict.
      return seen ? 'unverified' : 'new'
    },
    bytes: () => Math.ceil(filter.length / 3) * 4,
  }
}

const SCHEMES = {
  increasing: i => i + 1,
  sortable: i => `01J${String(i).padStart(23, '0')}`, // ULID-shaped
  random: i => createHash('md5').update(String(i)).digest('hex'), // UUID-shaped, deterministic
}

function identityRun(name, make, scheme, count) {
  const random = rng(8)
  const state = make()
  const tally = {falseClears: 0, falseDoubts: 0, conflictsProven: 0, reuses: 0, fresh: 0}
  const ids = []
  const events = []
  for (let i = 0; i < count; i++) {
    const reuse = i > 10 && random() < 0.01
    events.push([{id: reuse ? ids[Math.floor(random() * ids.length)] : SCHEMES[scheme](i), seq: i, step: 'review'}, reuse])
    if (!reuse) ids.push(events[i][0].id)
  }
  const start = now()
  for (const [event, reuse] of events) {
    const verdict = state.accept(event)
    if (reuse) {
      tally.reuses++
      if (verdict === 'new') tally.falseClears++
      if (verdict === 'conflict') tally.conflictsProven++
    } else {
      tally.fresh++
      if (verdict !== 'new') tally.falseDoubts++
    }
  }
  print({experiment: 'identity', prototype: name, ids: scheme, events: count, falseClears: tally.falseClears,
    falseDoubtPercent: Math.round(tally.falseDoubts / tally.fresh * 10000) / 100,
    reuses: tally.reuses, provenConflicts: tally.conflictsProven, stateBytes: state.bytes(), ms: Math.round(now() - start)})
}

// ---- Coverage ---------------------------------------------------------------------------------

const policy = compilePolicy({scope: 's', complete: true,
  rules: [{id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'}]}, true)
const CYCLE = ['change', 'review', 'test', 'deploy']

// `count` lost sequence numbers, one in every `spacing`.
function gappy(count, spacing) {
  const events = []
  const gaps = []
  for (let seq = 0; gaps.length < count; seq++) {
    if (seq % spacing === spacing - 1) gaps.push([seq, seq])
    else events.push({id: seq + 1, seq, step: CYCLE[events.length % 4]})
  }
  events.push({id: spacing * count + 1, seq: spacing * count, step: 'deploy'})
  return {events, gaps}
}

// carry(ranges, state, lastSeq) -> what the snapshot keeps: {ranges, state}.
function coverageRun(name, carry, chunkSize, {events, gaps}, truth) {
  const latest = new Map()
  let ranges = []
  let state = null
  let gap = 0
  const statuses = []
  const start = now()
  for (let i = 0; i < events.length; i += chunkSize) {
    const chunk = events.slice(i, i + chunkSize)
    const lastSeq = chunk[chunk.length - 1].seq
    const declared = []
    while (gap < gaps.length && gaps[gap][0] < lastSeq) declared.push(gaps[gap++])
    ranges = union(ranges, declared)
    for (const check of evaluate(policy, latest, chunk, {window: true, ranges, maxChecks: Infinity})) statuses.push(check.status)
    ;({ranges, state} = carry(ranges, state, lastSeq))
  }
  const ms = Math.round(now() - start)
  print({experiment: 'coverage', prototype: name, eventsPerCall: chunkSize, gaps: gaps.length, checks: statuses.length,
    falseClears: statuses.filter((s, i) => s !== 'unknown' && truth[i] === 'unknown').length,
    falseUnknowns: statuses.filter((s, i) => s === 'unknown' && truth[i] !== 'unknown').length,
    claimedLost: ranges.reduce((n, [a, b]) => n + b - a + 1, 0) + (state?.envelopes ?? []).reduce((n, e) => n + e.sequences, 0),
    stateBytes: JSON.stringify({ranges, state}).length, ms})
}

const envelopes = limit => (ranges, state, lastSeq) => {
  const kept = compact(ranges, state, lastSeq, limit)
  return {ranges: kept.ranges, state: kept.compacted}
}
const everything = ranges => ({ranges, state: null})
// Rounded out, but never over the last event: that one was observed.
const buckets = width => (ranges, state, lastSeq) => ({state: null, ranges: union([], ranges.map(([a, b]) =>
  [Math.floor(a / width) * width, Math.max(b, Math.min(Math.floor(b / width) * width + width - 1, lastSeq - 1))]))})

for (const count of [1000, 10000, 100000, 1000000])
  for (const scheme of Object.keys(SCHEMES)) {
    identityRun('A window 1024 + maximum', () => windowIdentity(1024), scheme, count)
    identityRun('B Bloom 16 KiB', () => bloomIdentity(16), scheme, count)
    identityRun('B Bloom 128 KiB', () => bloomIdentity(128), scheme, count)
  }

for (const [count, spacing, chunkSize] of [[100000, 6, 5000], [20000, 41, 51]]) {
  const input = gappy(count, spacing)
  // The exact answer: every range in memory. In parts, because one call stops at 100,000 evaluations.
  const truth = []
  const latest = new Map()
  for (let i = 0; i < input.events.length; i += 50000)
    for (const check of evaluate(policy, latest, input.events.slice(i, i + 50000), {window: true, ranges: input.gaps, maxChecks: Infinity}))
      truth.push(check.status)
  if (chunkSize > 1000) coverageRun('none (0.4)', everything, chunkSize, input, truth)
  coverageRun('A envelopes, 64 exact', envelopes(64), chunkSize, input, truth)
  coverageRun('B buckets of 64', buckets(64), chunkSize, input, truth)
  coverageRun('B buckets of 4096', buckets(4096), chunkSize, input, truth)
}
