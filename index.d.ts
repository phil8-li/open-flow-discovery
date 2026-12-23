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
  /** Present only when a resume cannot verify the id of a witness (FL-08). The status is unknown. */
  identity?: IdentityDoubt
}>

/**
 * These witnesses have ids that may repeat an event the snapshot has forgotten. A batch over the
 * whole history could reject them as a conflicting replay.
 */
export type IdentityDoubt = Readonly<{
  reason: 'identity-horizon'
  unverified: readonly Readonly<{role: 'trigger' | 'reset' | 'evidence'; step: string; id: Key}>[]
}>

export type Coverage = Readonly<{
  missing: readonly SeqRange[]
  /**
   * Present only in a resumed report whose snapshot summarized old ranges (FL-08). `missing` then
   * lists the latest ranges only.
   */
  compacted?: CompactedCoverage
}>

/**
 * Old missing ranges, summarized. Inside [start, end] of an envelope, `sequences` sequence numbers in
 * `ranges` separate ranges are missing. Which ones is no longer known, so none of them may be
 * treated as observed. Checks and pending rules are not affected.
 */
export type CompactedCoverage = Readonly<{
  precisionLoss: true
  /** Envelopes are aligned to buckets of this many sequence numbers, a power of two. */
  width: number
  envelopes: readonly Readonly<{start: number; end: number; ranges: number; sequences: number}>[]
}>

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

/** `verified: false`: the id may repeat an event the snapshot has forgotten. */
export type EventRef = Readonly<{id: Key; seq: number; verified: boolean}>
export type RuleState = Readonly<{
  rule: string
  trigger: EventRef | null
  /** Always null for a rule without a reset. */
  reset: EventRef | null
  /** Latest event per required step, in the rule's order. */
  require: readonly (EventRef | null)[]
}>

export type LastEvent = Readonly<{id: Key; step: string; seq: number}>

/** The accepted events the snapshot no longer holds. */
export type ForgottenIdentity = Readonly<{
  /** How many, or null for an unknown history (a migrated v1 snapshot). */
  events: number | null
  /** No forgotten event has a later sequence number. */
  throughSeq: number
  /** The highest forgotten id of each type. A higher id cannot be a forgotten one. */
  maxNumber: number | null
  maxString: string | null
}>

/** Versioned plain JSON. Store it as text; resumeInspect validates it again. Deeply frozen. */
export type Snapshot = Readonly<{
  format: 'open-flow-discovery/snapshot'
  snapshotVersion: 2
  stream: string
  policyVersion: string | number | null
  /** 'sha256:' + hex digest of the RFC 8785 canonical policy. */
  policyDigest: string
  lastSeq: number | null
  last: LastEvent | null
  rules: readonly RuleState[]
  coverage: Readonly<{limit: number; missing: readonly SeqRange[]; compacted: CompactedCoverage | null}>
  identity: Readonly<{
    limit: number
    /** The latest accepted events, in sequence order. */
    entries: readonly (readonly [seq: number, id: Key, step: string])[]
    forgotten: ForgottenIdentity | null
    /** Every accepted event up to this one is in the host identity index. */
    indexed: LastEvent | null
  }>
}>

/** The 0.4 format. resumeInspect reads it with an unknown id history and returns version 2. */
export type SnapshotV1 = Readonly<{
  format: 'open-flow-discovery/snapshot'
  snapshotVersion: 1
  stream: string
  policyVersion: string | number | null
  policyDigest: string
  lastSeq: number | null
  last: LastEvent | null
  rules: readonly Readonly<{
    rule: string
    trigger: Readonly<{id: Key; seq: number}> | null
    reset: Readonly<{id: Key; seq: number}> | null
    require: readonly (Readonly<{id: Key; seq: number}> | null)[]
  }>[]
  coverage: Readonly<{missing: readonly SeqRange[]}>
}>

export type SnapshotBounds = {
  /** Accepted events whose ids stay exact in the snapshot: 0 to LIMITS.maxIdentityEntries. Default 1024. */
  maxIdentityEntries?: number | undefined
  /**
   * Missing ranges kept exact in the snapshot: 1 to LIMITS.maxRanges, the default. Ranges that end
   * after the last event, and the latest one before it, must fit, else 'range limit'.
   */
  maxRanges?: number | undefined
}

export type IdentityRecord = {seq: number; step: string}

/**
 * Host storage of accepted ids, for exact verification beyond the snapshot. Synchronous: an adapter
 * that returns a promise fails with 'identity index'. Durable: an evicted record makes its id look
 * new. Records are plain objects. Store the returned snapshot before passing it back: its events are
 * written on the next call. Ids 1 and '1' are different ids.
 */
export type IdentityIndex = {
  get(stream: string, id: Key): Readonly<IdentityRecord> | null | undefined
  /**
   * true (an own property) attests that the index holds, for every id accepted in the stream so far,
   * the first event with that id, and no event that was rejected. Needed only when the snapshot forgot events before the index was attached.
   */
  complete?: boolean | undefined
} & (
  | {set(stream: string, id: Key, record: IdentityRecord): void}
  /** One atomic write per call. Preferred over set when both exist. */
  | {commit(stream: string, records: readonly {id: Key; seq: number; step: string}[]): void}
)

export type ResumeOptions = WindowOptions & SnapshotBounds & {identityIndex?: IdentityIndex | undefined}

export type Resumed = Readonly<{
  /** Checks for the events new to this call; untriggered, undetermined and coverage are cumulative. */
  report: WindowReport
  snapshot: Snapshot
  /** What this call could verify about ids. */
  identity: Readonly<{
    source: 'window' | 'index'
    /** False: a new id that is not above the forgotten ones cannot be verified. */
    certain: boolean
    /** Events accepted by this call without proof that their id is new. */
    unverified: number
    /** Events the snapshot holds exactly: the window, the rules and the last event. */
    held: number
    forgotten: ForgottenIdentity | null
  }>
}>

export function createSnapshot(policy: WindowPolicy, options?: SnapshotBounds): Snapshot
export function resumeInspect(snapshot: Snapshot | SnapshotV1, events: readonly Event[], policy: WindowPolicy, options?: ResumeOptions): Resumed
export function policyDigest(policy: WindowPolicy): string

// ---- Errors and limits -----------------------------------------------------------------------

export type FlowErrorCode =
  | 'ERR_INVALID_INPUT' | 'ERR_INVALID_STREAM' | 'ERR_CONFLICTING_REPLAY' | 'ERR_AMBIGUOUS_SEQUENCE'
  | 'ERR_INVALID_PLAN' | 'ERR_INVALID_POLICY' | 'ERR_UNKNOWN_RULE_FIELD' | 'ERR_INVALID_RULE'
  | 'ERR_EVALUATION_LIMIT' | 'ERR_INVALID_OPTIONS' | 'ERR_INVALID_RANGE' | 'ERR_RANGE_LIMIT'
  | 'ERR_EVENT_IN_MISSING_RANGE' | 'ERR_CHECK_LIMIT' | 'ERR_OUTPUT_LIMIT' | 'ERR_INVALID_REPORT'
  | 'ERR_INVALID_SNAPSHOT' | 'ERR_SNAPSHOT_VERSION' | 'ERR_SNAPSHOT_STREAM' | 'ERR_POLICY_VERSION'
  | 'ERR_POLICY_DIGEST' | 'ERR_STALE_EVENT' | 'ERR_STALE_RANGE'
  | 'ERR_EXPIRED_EVENT' | 'ERR_IDENTITY_INDEX'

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
  /** Missing ranges per declared list (before merging), and exact ranges per batch or snapshot. */
  maxRanges: 10000
  /** Highest maxIdentityEntries. */
  maxIdentityEntries: 100000
  /** Default maxIdentityEntries. */
  defaultIdentityEntries: 1024
  /** Envelopes in one compacted coverage summary. */
  maxEnvelopes: 64
}>
export const SNAPSHOT_VERSION: 2
