// Every error message is a fixed string from this table. Never build a message from caller input:
// identifiers, steps and payloads must not reach logs through an exception (trust boundary).
const CODES = new Map([
  ['invalid input', 'ERR_INVALID_INPUT'],
  ['invalid stream', 'ERR_INVALID_STREAM'],
  ['conflicting replay', 'ERR_CONFLICTING_REPLAY'],
  ['ambiguous sequence', 'ERR_AMBIGUOUS_SEQUENCE'],
  ['invalid plan', 'ERR_INVALID_PLAN'],
  ['invalid policy', 'ERR_INVALID_POLICY'],
  ['unknown rule field', 'ERR_UNKNOWN_RULE_FIELD'],
  ['invalid rule', 'ERR_INVALID_RULE'],
  ['evaluation limit', 'ERR_EVALUATION_LIMIT'],
  ['invalid options', 'ERR_INVALID_OPTIONS'],
  ['invalid range', 'ERR_INVALID_RANGE'],
  ['range limit', 'ERR_RANGE_LIMIT'],
  ['event inside missing range', 'ERR_EVENT_IN_MISSING_RANGE'],
  ['check limit', 'ERR_CHECK_LIMIT'],
  ['output limit', 'ERR_OUTPUT_LIMIT'],
  ['history mismatch; make a new report', 'ERR_INVALID_REPORT'],
  ['invalid report', 'ERR_INVALID_REPORT'],
  ['invalid snapshot', 'ERR_INVALID_SNAPSHOT'],
  ['snapshot version', 'ERR_SNAPSHOT_VERSION'],
  ['snapshot stream mismatch', 'ERR_SNAPSHOT_STREAM'],
  ['policy version mismatch', 'ERR_POLICY_VERSION'],
  ['policy digest mismatch', 'ERR_POLICY_DIGEST'],
  ['stale event', 'ERR_STALE_EVENT'],
  ['stale range', 'ERR_STALE_RANGE'],
  ['expired event', 'ERR_EXPIRED_EVENT'],
  ['identity index', 'ERR_IDENTITY_INDEX'],
  ['storage failure', 'ERR_STORAGE'],
  ['corrupt storage', 'ERR_CORRUPT_STORAGE'],
  ['invalid timing', 'ERR_INVALID_TIMING'],
  ['policy scope mismatch', 'ERR_POLICY_SCOPE'],
  ['no compatible snapshot', 'ERR_NO_COMPATIBLE_SNAPSHOT'],
  ['concurrent write', 'ERR_CONCURRENT_WRITE'],
  ['malformed log', 'ERR_MALFORMED_LOG'],
  ['invalid record', 'ERR_INVALID_RECORD'],
  ['invalid timestamp', 'ERR_INVALID_TIMESTAMP'],
  ['unknown column', 'ERR_UNKNOWN_COLUMN'],
  ['object type required', 'ERR_OBJECT_TYPE'],
  ['lifecycle required', 'ERR_LIFECYCLE'],
  ['conflicting order', 'ERR_CONFLICTING_ORDER'],
  ['unknown preset', 'ERR_UNKNOWN_PRESET'],
  ['log limit', 'ERR_LOG_LIMIT'],
  ['history limit', 'ERR_HISTORY_LIMIT'],
  ['line limit', 'ERR_LINE_LIMIT'],
  ['checkpoint mismatch', 'ERR_CHECKPOINT_MISMATCH'],
])

// Fixed names for the cause of an input error whose code covers several causes.
const REASONS = new Set(['stray-quote', 'open-quote', 'delimiter-comma', 'delimiter-semicolon', 'delimiter-tab',
  'delimiter-pipe', 'doctype', 'trace-name', 'duplicate-key', 'ocel-1', 'cut-off'])

// `line` (optional) is the 1-based input line of the problem. It is a separate number, never part of
// the message, and the property exists only when the line is known. The same holds for `reason`.
export class FlowError extends Error {
  constructor(message, line, reason) {
    const code = CODES.get(message)
    if (code === undefined) throw new TypeError('unregistered error message')
    super(message)
    Object.defineProperty(this, 'code', {value: code, enumerable: true})
    if (Number.isSafeInteger(line) && line >= 1) Object.defineProperty(this, 'line', {value: line, enumerable: true})
    if (reason !== undefined) {
      if (!REASONS.has(reason)) throw new TypeError('unregistered error reason')
      Object.defineProperty(this, 'reason', {value: reason, enumerable: true})
    }
  }
}
Object.defineProperty(FlowError.prototype, 'name', {value: 'FlowError'})

export function fail(message, line, reason) {
  throw new FlowError(message, line, reason)
}

// Run a public entry point. Known failures pass through unchanged; anything else (a throwing getter,
// a revoked proxy, a stack overflow on hostile nesting) becomes a fixed message, so no caller text
// can leak through an unexpected exception.
export function guard(run, fallback = 'invalid input') {
  try {
    return run()
  } catch (error) {
    if (error instanceof FlowError) throw error
    throw new FlowError(fallback)
  }
}

export async function guardAsync(run, fallback = 'invalid input') {
  try {
    return await run()
  } catch (error) {
    if (error instanceof FlowError) throw error
    throw new FlowError(fallback)
  }
}
