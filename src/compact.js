// FL-08: bounded coverage. A missing range that ends before lastSeq can change a later check only
// if it is the latest such range: `hidden` names the latest range before a trigger, and the pending
// rules read only the end of the last range. So older ranges can be summarized without changing any
// later check or pending rule. What is lost is the exact list of missing sequence numbers in the
// report, and that loss is stated: each envelope says how many ranges and sequence numbers inside
// [start, end] are missing, not which ones, and it never says that they were observed.
//
// Envelopes are aligned to power-of-two widths. A range belongs to the bucket floor(start / width),
// and the width doubles while there are more than LIMITS.maxEnvelopes buckets. Buckets nest, so the
// result depends only on the set of compacted ranges, not on the calls that compacted them.
import {fail} from './errors.js'
import {exactKeys, isRecord, isSeq, own} from './input.js'
import {LIMITS} from './limits.js'

const bucket = (start, width) => Math.floor(start / width)

function coarsen(envelopes, width) {
  const out = []
  for (const envelope of envelopes) {
    const last = out[out.length - 1]
    if (last !== undefined && bucket(last.start, width) === bucket(envelope.start, width)) {
      last.end = envelope.end
      last.ranges += envelope.ranges
      last.sequences += envelope.sequences
    } else out.push({...envelope})
  }
  return out
}

// Keep at most `limit` exact ranges. Every range that ends after lastSeq must stay exact, and so must
// the latest one before it. Fails when those alone are over the limit. Returns {ranges, compacted}.
export function compact(ranges, compacted, lastSeq, limit) {
  let past = 0
  while (lastSeq !== null && past < ranges.length && ranges[past][1] < lastSeq) past++
  if (ranges.length - past + Math.min(past, 1) > limit) fail('range limit')
  const drop = ranges.length - limit
  if (drop <= 0) return {ranges, compacted}
  let width = compacted?.width ?? 1
  const added = ranges.slice(0, drop).map(([start, end]) => ({start, end, ranges: 1, sequences: end - start + 1}))
  let envelopes = coarsen([...(compacted?.envelopes ?? []), ...added], width)
  while (envelopes.length > LIMITS.maxEnvelopes) envelopes = coarsen(envelopes, (width *= 2))
  return {ranges: ranges.slice(drop), compacted: {precisionLoss: true, width, envelopes}}
}

const COMPACTED_KEYS = new Set(['precisionLoss', 'width', 'envelopes'])
const ENVELOPE_KEYS = new Set(['start', 'end', 'ranges', 'sequences'])
const isPowerOfTwo = x => isSeq(x) && x > 0 && 2 ** Math.round(Math.log2(x)) === x

// Validate the stored summary against the exact ranges that follow it.
export function readCompacted(value, ranges, lastSeq) {
  if (value === null) return null
  const invalid = () => fail('invalid snapshot')
  if (!isRecord(value) || !exactKeys(value, COMPACTED_KEYS) || own(value, 'precisionLoss') !== true) invalid()
  const width = own(value, 'width')
  const list = own(value, 'envelopes')
  if (!isPowerOfTwo(width) || !Array.isArray(list) || !list.length || list.length > LIMITS.maxEnvelopes) invalid()
  // The latest range that ended before lastSeq always stays exact, after every envelope.
  if (lastSeq === null || !ranges.length || ranges[0][1] >= lastSeq) invalid()
  const envelopes = []
  for (let i = 0; i < list.length; i++) {
    const item = own(list, i)
    if (!isRecord(item) || !exactKeys(item, ENVELOPE_KEYS)) invalid()
    const [start, end, count, sequences] = ['start', 'end', 'ranges', 'sequences'].map(key => own(item, key))
    if (![start, end, count, sequences].every(isSeq) || start > end || count < 1) invalid()
    const span = end - start + 1
    // Ranges are at least one sequence number apart and one long.
    if (sequences < count || sequences > span - (count - 1) || (count === 1 && sequences !== span)) invalid()
    const previous = envelopes[i - 1]
    if (previous && (start <= previous.end + 1 || bucket(start, width) === bucket(previous.start, width))) invalid()
    envelopes.push({start: start + 0, end: end + 0, ranges: count, sequences})
  }
  if (envelopes[envelopes.length - 1].end + 1 >= ranges[0][0]) invalid()
  return {precisionLoss: true, width, envelopes}
}
