// ---- 0.3 contracts (unchanged) -------------------------------------------------------------

export type Key = string | number
export type Event = {id: Key; stream: string; step: string; seq: number}
export type Base = {scope: string; complete: boolean}
export type Rule = {id: string; before: string; require: readonly string[]; reset?: string}
export type Policy = Base & {rules: readonly Rule[]}
export type Check = {
  rule: string; trigger: Key; reset: Key | null
  evidence: {step: string; id: Key}[]; missing: string[]
  status: 'unknown' | 'gap' | 'observed'
}
export type Report = {complete: boolean; checks: Check[]; untriggered: string[]}
export function inspect(events: readonly Event[], policy: Policy): Report
export function discover(events: readonly Event[], options: Base & {expected: readonly string[]}): {
  complete: boolean; path: string[]
  findings: {kind:'repeat'|'backtrack'|'unexpected'|'unobserved'|'coverage_unknown'; step:string}[]
}

// ---- FL-05 coverage intervals ----------------------------------------------------------------

/** A closed range of sequence numbers whose events are lost: [start, end], 0 <= start <= end. */
export type SeqRange = readonly [start: number, end: number]

/**
 * The window and snapshot APIs accept only these keys. `version` labels a policy revision: a
 * non-blank string or a safe integer >= 0. `undefined` means no version (stored as null).
 */
export type WindowPolicy = Policy & {version?: string | number | undefined}

export type WindowOptions = {
  /**
   * Missing coverage. Merged when adjacent or overlapping. No observed event may fall inside.
   * At most LIMITS.maxRanges ranges, counted before merging.
   */
  missing?: readonly SeqRange[] | undefined
  /**
   * Fail with 'check limit' instead of producing more checks. An integer from 1 to
   * LIMITS.maxChecks (the --max-checks range); default LIMITS.maxChecks.
   */
  maxChecks?: number | undefined
}

export type WindowCheck = Readonly<{
  rule: string; trigger: Key; reset: Key | null
  evidence: readonly Readonly<{step: string; id: Key}>[]
  missing: readonly string[]
  status: 'unknown' | 'gap' | 'observed'
  /** The latest missing range that could change this check, clipped; null when none can. */
  hidden: SeqRange | null
}>

export type Coverage = Readonly<{missing: readonly SeqRange[]}>

/** Deeply frozen. */
export type WindowReport = Readonly<{
  complete: boolean
  checks: readonly WindowCheck[]
  /** Rules with no checkpoint since their latest reset, in every completion of the gaps. */
  untriggered: readonly string[]
  /** Rules whose pending state a lost trigger or reset could change. */
  undetermined: readonly string[]
  coverage: Coverage
}>

export function inspectWindow(events: readonly Event[], policy: WindowPolicy, options?: WindowOptions): WindowReport
/** Validate and return the canonical form: sorted, merged, deeply frozen. */
export function normalizeRanges(ranges: readonly SeqRange[]): readonly SeqRange[]

// ---- FL-06 bounded output --------------------------------------------------------------------

export type EncodeOptions = {
  /** Fail with 'output limit' when the UTF-8 text would exceed this. Default LIMITS.maxOutputBytes. */
  maxOutputBytes?: number | undefined
  /** JSON.stringify indentation, 0 to 10. Default 0. */
  space?: number | undefined
}
/** JSON.stringify(value, null, space), measured first and never built beyond the budget. */
export function encodeReport(value: unknown, options?: EncodeOptions): string
/** Exact UTF-8 length of JSON.stringify(value, null, space), without building the text. */
export function encodedLength(value: unknown, options?: {space?: number | undefined}): number

// ---- FL-07 incremental replay ----------------------------------------------------------------

export type EventRef = Readonly<{id: Key; seq: number}>
export type RuleState = Readonly<{
  rule: string
  trigger: EventRef | null
  /** Always null for a rule without a reset. */
  reset: EventRef | null
  /** Latest event per required step, in the rule's order. */
  require: readonly (EventRef | null)[]
}>

/** Versioned plain JSON. Store it as text; resumeInspect validates it again. Deeply frozen. */
export type Snapshot = Readonly<{
  format: 'open-flow-discovery/snapshot'
  snapshotVersion: 1
  stream: string
  policyVersion: string | number | null
  /** 'sha256:' + hex digest of the RFC 8785 canonical policy. */
  policyDigest: string
  lastSeq: number | null
  last: Readonly<{id: Key; step: string; seq: number}> | null
  rules: readonly RuleState[]
  coverage: Coverage
}>

export type Resumed = Readonly<{
  /** Checks for the events new to this call; untriggered, undetermined and coverage are cumulative. */
  report: WindowReport
  snapshot: Snapshot
}>

export function createSnapshot(policy: WindowPolicy): Snapshot
export function resumeInspect(snapshot: Snapshot, events: readonly Event[], policy: WindowPolicy, options?: WindowOptions): Resumed
export function policyDigest(policy: WindowPolicy): string

// ---- Errors and limits -----------------------------------------------------------------------

export type FlowErrorCode =
  | 'ERR_INVALID_INPUT' | 'ERR_INVALID_STREAM' | 'ERR_CONFLICTING_REPLAY' | 'ERR_AMBIGUOUS_SEQUENCE'
  | 'ERR_INVALID_PLAN' | 'ERR_INVALID_POLICY' | 'ERR_UNKNOWN_RULE_FIELD' | 'ERR_INVALID_RULE'
  | 'ERR_EVALUATION_LIMIT' | 'ERR_INVALID_OPTIONS' | 'ERR_INVALID_RANGE' | 'ERR_RANGE_LIMIT'
  | 'ERR_EVENT_IN_MISSING_RANGE' | 'ERR_CHECK_LIMIT' | 'ERR_OUTPUT_LIMIT' | 'ERR_INVALID_REPORT'
  | 'ERR_INVALID_SNAPSHOT' | 'ERR_SNAPSHOT_VERSION' | 'ERR_SNAPSHOT_STREAM' | 'ERR_POLICY_VERSION'
  | 'ERR_POLICY_DIGEST' | 'ERR_STALE_EVENT' | 'ERR_STALE_RANGE'

/** Every failure. The message is a fixed phrase and never contains caller input. */
export class FlowError extends Error {
  private constructor()
  readonly name: 'FlowError'
  readonly code: FlowErrorCode
}

export const LIMITS: Readonly<{
  /** CLI stdin ceiling (1 MiB). */
  maxInputBytes: 1048576
  /** Default output budget for the CLI and encodeReport (16 MiB). */
  maxOutputBytes: 16777216
  /** Highest accepted output budget (256 MiB). */
  maxOutputBytesCeiling: 268435456
  /** Default and highest check limit per call, for the maxChecks option and --max-checks. */
  maxChecks: 100000
  /** Requirement evaluations per call. */
  maxEvaluations: 100000
  /** Missing ranges per declared list (before merging), per merged call result and per snapshot. */
  maxRanges: 10000
}>
export const SNAPSHOT_VERSION: 1
