// Hash the normalized sequence one event at a time so appends need only the
// prior digest. JSON tuples preserve id types and escape embedded delimiters.
import {sha256} from './sha256.js'
import {fail} from './errors.js'

export function fingerprint(events, prior) {
  let count = prior?.count ?? 0
  let hash = prior?.hash ?? ''
  for (const {id, step, seq} of events) {
    hash = sha256(hash + JSON.stringify([id, step, seq]))
    count++
  }
  return Object.freeze({count, hash})
}

export function withHistory(report, history) {
  if (history) report.historyFingerprint = history
  return report
}

export function requireHistory(expected, actual) {
  if (!actual || expected.count !== actual.count || expected.hash !== actual.hash)
    fail('history mismatch; make a new report')
}
