// Closed integer ranges [start, end] of sequence numbers whose events are lost (missing coverage).
// Canonical form: sorted by start, start <= end, and every range starts at least two after the
// previous end, so overlapping and adjacent ranges are merged.
import {fail} from './errors.js'
import {isSeq, own} from './input.js'
import {LIMITS} from './limits.js'

// Validate caller ranges and return a fresh canonical list. undefined means no missing coverage.
// The range limit applies to the declared list before merging, so a caller cannot make the merge
// sort an unbounded list; the merged result is therefore within the limit too.
export function parseRanges(input) {
  if (input === undefined) return []
  if (!Array.isArray(input)) fail('invalid range')
  if (input.length > LIMITS.maxRanges) fail('range limit')
  const list = []
  for (let i = 0; i < input.length; i++) {
    const range = own(input, i)
    if (!Array.isArray(range) || range.length !== 2) fail('invalid range')
    const start = own(range, 0)
    const end = own(range, 1)
    if (!isSeq(start) || !isSeq(end) || start > end) fail('invalid range')
    list.push([start + 0, end + 0]) // + 0 turns -0 into 0
  }
  return merge(list)
}

// Sort and merge a list of fresh [start, end] pairs. Mutates only those fresh pairs.
export function merge(list) {
  list.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out = []
  for (const [start, end] of list) {
    const last = out[out.length - 1]
    if (last !== undefined && start <= last[1] + 1) {
      if (end > last[1]) last[1] = end
    } else out.push([start, end])
  }
  return out
}

export const union = (a, b) => merge([...a, ...b].map(([start, end]) => [start, end]))

// Index of the last range whose start is at most x, or -1.
function lastStartingBy(ranges, x) {
  let low = 0
  let high = ranges.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (ranges[mid][0] <= x) {
      found = mid
      low = mid + 1
    } else high = mid - 1
  }
  return found
}

export function contains(ranges, x) {
  const i = lastStartingBy(ranges, x)
  return i >= 0 && ranges[i][1] >= x
}

// True when every integer in [low, high] is missing. Canonical ranges are never adjacent, so a
// contiguous interval is covered only by a single range.
export function covers(ranges, low, high) {
  const i = lastStartingBy(ranges, low)
  return i >= 0 && ranges[i][1] >= high
}

// The latest missing range that meets [low, high], clipped to it, or null.
export function latestWithin(ranges, low, high) {
  if (low > high) return null
  const i = lastStartingBy(ranges, high)
  if (i < 0 || ranges[i][1] < low) return null
  return [Math.max(ranges[i][0], low), Math.min(ranges[i][1], high)]
}

export const anyAfter = (ranges, x) => ranges.length > 0 && ranges[ranges.length - 1][1] > x
