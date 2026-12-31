// ---- 0.3 contracts (unchanged) -------------------------------------------------------------

/** An id: a non-blank string or a safe integer from 1. 0 is not an id. Sequence numbers start at 0. */
export type Key = string | number
export type Event = {id: Key; stream: string; step: string; seq: number}
export type Base = {scope: string; complete: boolean}
/**
 * `reset`: a step after which earlier evidence no longer counts, or a non-empty list of such steps
 * without repeats. The latest event of any of them counts. The order of the list has no effect, and a
 * list of one step is the same policy as that step alone.
 */
export type Rule = {id: string; before: string; require: readonly string[]; reset?: string | readonly string[]}
export type Policy = Base & {rules: readonly Rule[]}
export type Check = {
  rule: string; trigger: Key; reset: Key | null
  evidence: {step: string; id: Key}[]; missing: string[]
  status: 'unknown' | 'gap' | 'observed'
}
/** Serializable digest of normalized events. Older reports and snapshots may omit it. */
export type HistoryFingerprint = Readonly<{count: number; hash: string}>
export type Report = {readonly historyFingerprint?: HistoryFingerprint; complete: boolean; checks: Check[]; untriggered: string[]}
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
  /** Present only in log inspection when overlapping timestamps leave event order ambiguous. The status is unknown. */
  order?: OrderDoubt
}>

/** One ambiguous witness or reset entry in a tied-timestamp group. */
export type TiedOrderEntry = Readonly<{
  role: 'reset' | 'evidence'
  step: string
  ids: readonly Key[]
  conflict: 'trigger' | 'peer' | 'reset' | 'reset-trigger'
  with: readonly Key[]
}>

/** Overlapping timestamps prevented ordering the witnesses of this check. */
export type OrderDoubt = Readonly<{
  reason: 'ambiguous-order'
  tied: readonly TiedOrderEntry[]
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
  historyFingerprint?: HistoryFingerprint
  /**
   * The `complete` of the policy, repeated. It is not a verdict about coverage: a report covers its
   * whole range only when this is true, coverage.missing is empty and coverage.compacted is absent.
   */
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
  /** The latest reset. Always null for a rule without a reset. */
  reset: EventRef | null
  /** Only for a rule with two or more reset steps: the latest event of each, steps sorted by code unit. */
  resets?: readonly (EventRef | null)[]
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

// ---- FL-09 durable recovery & FL-13 asynchronous identity index ------------------------------

/** Minimal AbortSignal shape so declarations need neither DOM nor @types/node. */
export type CancelSignal = {
  readonly aborted: boolean
  addEventListener(type: 'abort', listener: () => void, options?: {once?: boolean}): void
  removeEventListener(type: 'abort', listener: () => void): void
}

/**
 * Batch context passed to FlowStore writes (FL-13 / 0.6.1).
 * `openFlow` always supplies all four fields (`digest` and `expectedDigest` are optional in the
 * type only for backwards compatibility with callers constructing contexts manually).
 * - In `append`: `batch` is `lastBatch + 1`, `expectedBatch` is `lastBatch`, `digest` is the
 *   SHA-256 hex digest of `[snapshot, contentDigest, report, identity]` at `batch`, and `expectedDigest` is the `digest` of
 *   `expectedBatch` (`null` when `expectedBatch` is 0). Store `digest` with the journal record and
 *   compare-and-set on both `(expectedBatch, expectedDigest)` so a stale writer after a rollback
 *   cannot append onto another writer's history at the same batch number. When upgrading streams
 *   written before 0.6.1 whose stored tip digest is NULL (`lastBatch > 0`), compare by
 *   `expectedBatch` only for that write and store `digest` on the new row (never keep flows across
 *   transactions while 0.6.0 writers or NULL tips remain; see docs/MIGRATION.md).
 * - In `checkpoint`: `batch` is the batch being checkpointed, `digest` is the state digest at
 *   `batch`, and `expectedBatch` / `expectedDigest` are the previous checkpoint batch and digest
 *   known to this DurableFlow instance (not `lastBatch` / `lastDigest`). Do not compare
 *   `expectedBatch` with `lastBatch`; refuse when `batch` is below the stored checkpoint or above
 *   the last stored batch, when `batch > storedCheckpointBatch` has no journal row, OR when the
 *   stored digest at `batch` (in the journal row for `batch`, or the stored checkpoint when `batch`
 *   equals the stored checkpoint batch) is non-NULL and differs from `digest`. When the stored
 *   digest at `batch` is NULL (pre-0.6.1 row/checkpoint), accept by batch number and store `digest`
 *   as the new checkpoint digest.
 */
export type FlowStoreWriteContext = Readonly<{
  batch: number
  expectedBatch: number
  digest?: string | undefined
  expectedDigest?: string | null | undefined
}>
export type WriteOutcome = void | Readonly<{conflict?: boolean | undefined}>

/**
 * Host storage for one or more streams. Methods may return promises.
 * Without a compare-and-set store, use one writer per stream (`createFileStore` is single-writer
 * and ignores `context`).
 * append: after a crash the record is there whole or not at all; for multi-writer and rollback
 * safety, store context.digest with the row, compare-and-set on both context.expectedBatch and
 * context.expectedDigest (falling back to expectedBatch alone when upgrading a pre-0.6.1 row or
 * checkpoint whose stored digest is NULL), and reject with ERR_CONCURRENT_WRITE (or return {conflict: true}).
 * checkpoint: never regress below the stored checkpoint; verify context.batch is between the stored
 * checkpoint and last stored batch, that a journal row exists when context.batch > stored checkpoint,
 * and that context.digest matches the stored digest at context.batch when non-NULL; replace the
 * checkpoint text and stored checkpoint digest atomically, then drop journal records at or below
 * context.batch while keeping newer journal records. Do not compare context.expectedBatch with the
 * last stored batch.
 */
export type FlowStore = {
  load(stream: string): StoredFlow | Promise<StoredFlow>
  append(stream: string, record: string, context?: FlowStoreWriteContext): WriteOutcome | Promise<WriteOutcome>
  checkpoint(stream: string, text: string, context?: FlowStoreWriteContext): WriteOutcome | Promise<WriteOutcome>
}
/** A plain object. A missing checkpoint with an empty journal is a new stream: a store must not lose one silently. */
export type StoredFlow = {checkpoint: string | null; journal: readonly string[]}

/** One accepted event entry committed to an identity index. */
export type IdentityEntry = Readonly<{id: Key; seq: number; step: string}>
/** One answer returned by AsyncIdentityIndex.getMany: record is null when the id is absent. */
export type AsyncIdentityAnswer = Readonly<{id: Key; record: Readonly<IdentityRecord> | null}>
/** Per-call cancellation context passed to AsyncIdentityIndex methods when a timeout or signal is active. */
export type AsyncIdentityCallOptions = Readonly<{signal?: CancelSignal | undefined}>

/**
 * Optional asynchronous exact identity index for openFlow (FL-13). Methods may return promises.
 * getMany: called once per batch (and at most once on openFlow recovery before committing pending
 * entries to verify earlier confirmed anchors); must answer for every requested id exactly once, in any order.
 * Missing, extra, duplicated or malformed answers fail with ERR_IDENTITY_INDEX and record nothing.
 * commit: called after the journal append (and coalesced into one idempotent call on recovery); must apply
 * entries atomically with conditional put (exact match is a no-op; conflict rejects with
 * ERR_CONCURRENT_WRITE or returns {conflict: true} without mutating).
 */
export type AsyncIdentityIndex = {
  getMany(
    stream: string,
    ids: readonly Key[],
    options?: AsyncIdentityCallOptions,
  ): readonly AsyncIdentityAnswer[] | Promise<readonly AsyncIdentityAnswer[]>
  commit(
    stream: string,
    entries: readonly IdentityEntry[],
    options?: AsyncIdentityCallOptions,
  ): WriteOutcome | Promise<WriteOutcome>
  /**
   * true (an own property) attests that the index already holds, for every id accepted in the
   * stream so far, the first event with that id, and no event that was rejected.
   * When used to bridge a stream that already forgot events, keep passing `complete: true` on
   * reopens until a checkpoint has been written with the index attached; before that checkpoint,
   * recovery fails closed with ERR_IDENTITY_INDEX without it when no pre-existing witness exists.
   */
  complete?: boolean | undefined
}

export type OpenFlowOptions = SnapshotBounds & {
  policy: WindowPolicy
  store: FlowStore
  /** Write a checkpoint after this many journal records. Default 64. */
  checkpointEvery?: number | undefined
  /** Positive integer timeout in milliseconds (1 to 2147483647, i.e. 2^31 - 1) for each asyncIdentityIndex call (FL-13). */
  indexTimeoutMs?: number | undefined
  /** Optional cancellation signal for openFlow recovery calls to asyncIdentityIndex (FL-13). */
  signal?: CancelSignal | undefined
} & (
  | {
    /** Used for new batches. Recovery uses the answers that were recorded, so it may change. */
    identityIndex?: IdentityIndex | undefined
    asyncIdentityIndex?: undefined
  }
  | {
    identityIndex?: undefined
    /** Asynchronous batched identity index for remote hosts (FL-13). Cannot be combined with identityIndex. */
    asyncIdentityIndex?: AsyncIdentityIndex | undefined
  }
)

export type AppendOptions = WindowOptions & {
  /** Optional cancellation signal for this append's asyncIdentityIndex calls (FL-13). */
  signal?: CancelSignal | undefined
}

/** `replayed`: this batch was already recorded; the report is the one it gave then. */
export type AppendResult = Readonly<{batch: number; replayed: boolean; report: WindowReport; identity: Resumed['identity']}>

export type DurableFlow = Readonly<{
  stream: string
  /** What openFlow found: the batch of the checkpoint, and journal records replayed and skipped. */
  recovered: Readonly<{checkpoint: number; replayed: number; skipped: number}>
  snapshot: Snapshot
  /** The number of the last recorded batch, from 1. 0 before the first. */
  batch: number
  /**
   * The last recorded batch. After a crash its report may not have been delivered: read it right
   * after openFlow, before another append replaces it.
   */
  last: AppendResult | null
  /**
   * Evaluate a batch and return once it is durable. Await each call before the next, so that only one
   * batch can be in doubt after a crash. The same batch again (the same events in any order, with or
   * without exact duplicates, ranges and limit) rebuilds and verifies the committed state digest from
   * the store up to `last.batch` before returning `replayed: true` (refusing a history whose
   * state or answer differs with ERR_CONCURRENT_WRITE); a different batch
   * with the same events gives no checks for them. After a write failure ('storage failure',
   * 'identity index' on commit, or 'concurrent write'), the flow refuses further calls: open it
   * again, then repeat the batch. If a host runs the store inside an outer transaction that rolls
   * back after append resolved, this DurableFlow instance is stale: discard it, call openFlow
   * again, then repeat the batch (reusing a stale instance against a store without digest CAS can
   * lose a reset and yield a false 'observed').
   */
  append(events: readonly Event[], options?: AppendOptions): Promise<AppendResult>
  /** Write a checkpoint now. Does nothing when there is nothing new. Never call on a flow whose outer transaction rolled back. */
  checkpoint(): Promise<void>
}>

export function openFlow(options: OpenFlowOptions): Promise<DurableFlow>
/** In memory only: for tests, demos and as a reference for the FlowStore CAS contract. */
export function createMemoryStore(): Readonly<{
  load(stream: string): Promise<StoredFlow>
  append(stream: string, record: string, context?: FlowStoreWriteContext): Promise<void>
  checkpoint(stream: string, text: string, context?: FlowStoreWriteContext): Promise<void>
}>
/** In memory only: for tests and as a reference for the AsyncIdentityIndex conditional-put contract (FL-13). */
export function createMemoryAsyncIdentityIndex(): Readonly<{
  getMany(stream: string, ids: readonly Key[]): Promise<readonly AsyncIdentityAnswer[]>
  commit(stream: string, entries: readonly IdentityEntry[]): Promise<void>
}>

// ---- FL-10 process diagnostics ---------------------------------------------------------------

/** Optional fields that analyzeFlow reads. Times are integer milliseconds of one clock. A piece of work has one actor. */
export type ActivityEvent = Event & {actor?: string | undefined} & (
  | {startedAt?: number | undefined; endedAt?: number | undefined; phase?: undefined; at?: undefined; work?: undefined}
  | {phase: 'start' | 'end'; at: number; work: Key; startedAt?: undefined; endedAt?: undefined}
  | {at: number; phase?: undefined; work?: undefined; startedAt?: undefined; endedAt?: undefined}
)

export type AnalyzeOptions = Base & {
  /** The usual order of steps, for skipped steps. */
  expected?: readonly string[] | undefined
  missing?: readonly SeqRange[] | undefined
  /** Witnesses listed per finding, 1 to 100. Default 5. Counts are never cut. */
  maxWitnesses?: number | undefined
}

export type Witness = Readonly<{id: Key; seq: number}>
export type Move = Readonly<{from: Witness; to: Witness}>
/** `of` is the number of cases looked at. `abstained` means the events cannot answer; see `reason`. */
type Measured = {status: 'measured' | 'abstained'; reason: string | null; of: number}
/**
 * For handoff-rework, `of` counts certain transitions with both actors known and excludes
 * possible returns. `withHandoff` groups actor changes and `without` groups same-actor moves.
 * `value` counts certain returns in that group. For handoff-waiting it sums milliseconds
 * over `of` idle periods with both actors known.
 */
export type Ratio = Readonly<{value: number; of: number}>

export type FlowAnalysis = Readonly<{
  scope: string
  complete: boolean
  coverage: Readonly<{missing: readonly SeqRange[]}>
  events: number
  /** Events, with the start and end of one piece of work counted once. */
  activities: number
  /** Consecutive activities. Uncertain: an event may be missing in between. */
  transitions: Readonly<{total: number; uncertain: number}>
  handoffs: Readonly<Measured & {
    total: number | null
    /** Handoffs with missing events in between: a third person may have been there. */
    uncertain: number
    unknownActor: number
    repeated: readonly Readonly<{from: string; to: string; count: number; uncertain: number; witnesses: readonly Move[]}>[]
  }>
  skipped: Readonly<Measured & {
    steps: readonly Readonly<{
      step: string; count: number; uncertain: number
      /** Cases where the step was done before the flow went back: not repeated, rather than never done. */
      doneEarlier: number
      witnesses: readonly Readonly<{after: Witness | null; before: Witness; uncertain: boolean; doneEarlier: boolean}>[]
    }>[]
  }>
  rework: Readonly<Measured & {
    /** Certain returns after another step. Only these have witnesses in steps. */
    total: number
    /** Uncertain repeats, including untimed returns after a gap. Excluded from both handoff-rework groups. */
    possible: number
    steps: readonly Readonly<{
      step: string; count: number
      witnesses: readonly Readonly<{first: Witness; again: Witness; activitiesBetween: number
        /** The distinct steps of the first eight activities in between. */
        between: readonly string[]}>[]
    }>[]
  }>
  time: Readonly<{
    /** 'partial': some work is not in view, so idle time cannot be called waiting. */
    status: 'measured' | 'partial' | 'abstained'
    reason: string | null
    /** Milliseconds with at least one work interval. */
    active: number | null
    /** Idle milliseconds. null unless the window is complete and every activity has an interval. */
    waiting: number | null
    waitingReason: string | null
    /** Idle milliseconds that unseen work could explain: all of them, or none. */
    unattributed: number | null
    elapsed: number | null
    /** Milliseconds counted twice because intervals overlap. */
    overlap: number | null
    of: Readonly<{activities: number; timed: number; pointOnly: number; unpaired: number; untimed: number}>
    /** The longest idle periods. */
    idle: readonly Readonly<{after: Witness; before: Witness; ms: number}>[]
  }>
  /** Correlations in this one stream. Never causes. */
  hypotheses: readonly Readonly<{
    label: 'hypothesis'
    kind: 'handoff-rework' | 'handoff-waiting'
    statement: string
    withHandoff: Ratio
    without: Ratio
    witnesses: readonly Move[]
  }>[]
  abstained: readonly Readonly<{kind: string; reason: string; withHandoff: Ratio; without: Ratio}>[]
}>

export function analyzeFlow(events: readonly ActivityEvent[], options: AnalyzeOptions): FlowAnalysis

// ---- FL-12 policy versions -------------------------------------------------------------------

export type PolicySide = Readonly<{
  version: string | number | null
  digest: string
  complete: boolean
  counts: Readonly<{observed: number; gap: number; unknown: number}>
  untriggered: readonly string[]
  undetermined: readonly string[]
}>

export type PolicyComparison = Readonly<{
  scope: string
  /** True when both have the same digest. */
  samePolicy: boolean
  before: PolicySide
  after: PolicySide
  rules: Readonly<{
    added: readonly string[]
    removed: readonly string[]
    changed: readonly Readonly<{rule: string; fields: readonly ('before' | 'require' | 'reset')[]}>[]
    /** The rules on both sides come in another order. */
    reordered: boolean
  }>
  /** Matched by rule id and trigger event. */
  checks: Readonly<{
    unchanged: number
    changed: readonly Readonly<{rule: string; trigger: Key; statusChanged: boolean; before: WindowCheck; after: WindowCheck}>[]
    added: readonly WindowCheck[]
    removed: readonly WindowCheck[]
  }>
  coverage: Coverage
}>

/** Evaluate two policies of the same scope on the same events, and list every outcome that differs. */
export function comparePolicies(events: readonly Event[], before: WindowPolicy, after: WindowPolicy, options?: WindowOptions): PolicyComparison

export type Rollback = Readonly<{
  /** Position in the given list. */
  index: number
  snapshot: Snapshot
  /** False: see Resumed.identity.certain. */
  certain: boolean
  /** Replay the stream from this sequence number. null: the state is at the last possible one. */
  replayFrom: number | null
  /** Snapshots that belong to another policy or stream, or are damaged. */
  refused: readonly Readonly<{index: number; code: FlowErrorCode}>[]
}>

/** The compatible snapshot with the highest lastSeq; among equals, one with certain ids. Fails with 'no compatible snapshot'. */
export function rollbackTo(policy: WindowPolicy, snapshots: readonly (Snapshot | SnapshotV1)[]): Rollback

// ---- Backfill and immutable revision history -------------------------------------------------

export type FlowHistoryOptions = {
  /** Save an internal rewind checkpoint every N events. Safe integer >= 1; default 1024. */
  checkpointEvery?: number | undefined
}

export type BackfillOptions = WindowOptions & {
  /** Ranges to remove from the current missing coverage. Must lie inside the current missing coverage. */
  resolved?: readonly SeqRange[] | undefined
}

export type BackfillEventRef = Readonly<{step: string; id: Key; seq: number}>

export type BackfillReason =
  | Readonly<{cause: 'late-reset'; event: BackfillEventRef; undeclared: boolean}>
  | Readonly<{cause: 'late-evidence'; event: BackfillEventRef; undeclared: boolean}>
  | Readonly<{cause: 'coverage-changed'; before: SeqRange | null; after: SeqRange | null}>

export type BackfillCorrection = Readonly<{
  rule: string; trigger: Key; seq: number
  before: WindowCheck; after: WindowCheck
  statusChanged: boolean
  reason: readonly BackfillReason[]
}>

export type BackfillAdded = Readonly<{
  rule: string; trigger: Key; seq: number; late: boolean; check: WindowCheck
}>

export type BackfillCoverage = Readonly<{
  before: readonly SeqRange[]; after: readonly SeqRange[]
}>

export type BackfillSummary = Readonly<{
  /** Rule-level changes are separate from changed historical checks. */
  pendingChanges?: readonly Readonly<{
    rule: string
    before: 'triggered' | 'untriggered' | 'undetermined'
    after: 'triggered' | 'untriggered' | 'undetermined'
    reason: Readonly<{cause: 'coverage-changed'} | ({cause: 'trigger' | 'reset'} & BackfillEventRef)>
  }>[]
  sentence: string
  events: Readonly<{new: number; late: number; replayed: number}>
  rewoundTo: number | null
  changed: number; added: number
  transitions: Readonly<Record<string, number>>
}>

/** One immutable revision returned by FlowHistory.add and FlowHistory.revision. */
export type BackfillRevision = Readonly<{
  revision: number
  report: WindowReport
  corrections: readonly BackfillCorrection[]
  added: readonly BackfillAdded[]
  coverage: BackfillCoverage
  summary: BackfillSummary
}>

export type BackfillHistory = {
  events: readonly Event[]
  missing?: readonly SeqRange[] | undefined
}

/** Result of stateless backfillInspect, including the updated normalized history for the next call. */
export type BackfillResult = Readonly<{
  report: WindowReport
  corrections: readonly BackfillCorrection[]
  added: readonly BackfillAdded[]
  coverage: BackfillCoverage
  summary: BackfillSummary
  history: Readonly<{events: readonly Readonly<Event>[]; missing: readonly SeqRange[]}>
}>

/** Stateful in-memory history with checkpoint rewind and immutable revisions. */
export type FlowHistory = Readonly<{
  readonly report: WindowReport
  readonly coverage: readonly SeqRange[]
  readonly revisions: number
  add(events: readonly Event[], options?: BackfillOptions): BackfillRevision
  revision(n: number): BackfillRevision
}>

/** Create a stateful backfill history. Revision 0 is the empty history. */
export function createFlowHistory(policy: WindowPolicy, options?: FlowHistoryOptions): FlowHistory
/** Recompute a history with late or new events and return the diff plus the updated history. */
export function backfillInspect(history: BackfillHistory, late: readonly Event[], policy: WindowPolicy, options?: BackfillOptions): BackfillResult

// ---- Log parsers and presets -----------------------------------------------------------------

export type PresetName = 'release-review' | 'shipment-scan' | 'payment-approval'

export type PresetOverrides = {
  id?: string | undefined
  before?: string | undefined
  require?: readonly string[] | undefined
  /** Pass null to remove the preset's reset step. */
  reset?: string | readonly string[] | null | undefined
}

/**
 * Built-in rule templates. Note on payment-approval: one approval covers subsequent payments
 * until an amend resets it.
 */
export const PRESETS: Readonly<Record<PresetName, Readonly<Rule>>>
export function presetRule(name: PresetName, overrides?: PresetOverrides): Readonly<Rule>

export type LogFormat = 'csv' | 'xes' | 'ocel'
export type LogOrder = 'time' | 'document'

export type LogEvent = Readonly<{id: Key; stream: string; step: string; seq: number; line: number}>
export type LogSkipped = Readonly<{replayed: number; lifecycle: number; unrelated: number}>

/** A fact that a parser saw and that can matter once the rules are known. Pass it on to inspectLog. */
export type LogNote =
  /** An unmapped event id column has the same value on two rows of one case. */
  | Readonly<{note: 'repeated-event-id'; step: string; line: number; stream: string; eventId: string; firstLine: number}>
  /** `unplaced-event`: the event belongs to no case. `other-object-event`: only to other object types. */
  | Readonly<{note: 'unplaced-event' | 'other-object-event'; step: string; line: number}>
  /** The event was counted although its lifecycle value is not `complete`. */
  | Readonly<{note: 'counted-lifecycle'; step: string; line: number; stream: string; lifecycle: string; id: Key}>
  /** The chosen lifecycle left the event out. `seq` is the first counted position that it can precede. */
  | Readonly<{note: 'dropped-lifecycle'; step: string; line: number; stream: string; lifecycle: string; seq: number}>

export type EventLog = Readonly<{
  format: LogFormat
  order: LogOrder
  cases: readonly Readonly<{stream: string; events: readonly LogEvent[]}>[]
  skipped: LogSkipped
  /** Present only when the parser has something to say. */
  notes?: readonly LogNote[]
}>

/**
 * A reason in the file to doubt the results. A warning never changes a check.
 * - `similar-step`: a step equals a rule step except for spaces, letter case or invisible characters.
 * - `similar-case`: the same for two case ids. Letter case is not compared: `r1` and `R1` stay silent.
 * - `rounded-case`: a CSV case id such as `1.23457E+14`, which a spreadsheet rounded.
 * - `repeated-event-id`: an unmapped `event_id` or `id` column repeats a value in one case.
 * - `unplaced-event`: a rule step on an event that belongs to no case (XES, OCEL).
 * - `other-object-event`: a rule step on an event that is linked only to other object types (OCEL).
 * - `unfinished-step`: a lifecycle value other than `complete` decides a check, or was left out of it.
 */
export type LogWarningCode = 'similar-step' | 'similar-case' | 'rounded-case' | 'repeated-event-id'
  | 'unplaced-event' | 'other-object-event' | 'unfinished-step'

export type LogWarningExample = Readonly<{
  /** The case, or null when the event belongs to none. */
  stream: string | null
  line?: number
  step?: string
  /** The rule step or the earlier case id that this one looks like. */
  similarTo?: string
  eventId?: string
  /** The line that had the event id first. */
  firstLine?: number
  lifecycle?: string
  /** Whether the event with this lifecycle value was counted. */
  counted?: boolean
}>

/** `count` is exact. `examples` has at most 10 entries. */
export type LogWarning = Readonly<{code: LogWarningCode; count: number; examples: readonly LogWarningExample[]}>

/** Policy for multi-case log inspection. `complete` defaults to false; `scope` is forbidden. */
export type LogPolicy = {
  rules: readonly Rule[]
  complete?: boolean | undefined
  version?: string | number | undefined
}

export type LogInspectOptions = {
  maxChecks?: number | undefined
}

export type LogReport = Readonly<{
  format: LogFormat
  order: LogOrder
  complete: boolean
  completeness: 'unknown' | 'attested'
  cases: readonly Readonly<{stream: string; report: WindowReport}>[]
  totals: Readonly<{cases: number; events: number; tied: number; observed: number; gap: number; unknown: number}>
  skipped: LogSkipped
  /** Rule steps that no counted event has. */
  unseenSteps: readonly string[]
  /** Present only when the file gives a reason to doubt the results. The CLI then exits 1. */
  warnings?: readonly LogWarning[]
}>

export type CsvColumns = {
  case?: string | undefined
  activity?: string | undefined
  timestamp?: string | undefined
  id?: string | undefined
}

export type CsvOptions = {
  order?: LogOrder | undefined
  delimiter?: ',' | ';' | '\t' | '|' | undefined
  columns?: CsvColumns | undefined
}

export type XesOptions = {
  order?: LogOrder | undefined
  lifecycle?: 'all' | readonly string[] | undefined
}

export type OcelOptions = {
  objectType?: string | undefined
}

export function parseCsv(text: string, options?: CsvOptions): EventLog
export function parseXes(text: string, options?: XesOptions): EventLog
export function parseOcel(text: string, options?: OcelOptions): EventLog
export function inspectLog(log: EventLog, policy: LogPolicy, options?: LogInspectOptions): LogReport
export function inspectCsv(text: string, policy: LogPolicy, options?: CsvOptions & LogInspectOptions): LogReport
export function inspectXes(text: string, policy: LogPolicy, options?: XesOptions & LogInspectOptions): LogReport
export function inspectOcel(text: string, policy: LogPolicy, options?: OcelOptions & LogInspectOptions): LogReport

// ---- Explanations ----------------------------------------------------------------------------

/** Event reference in an explanation. `seq` is null without context; `step` is null only for an unidentified multi-reset. */
export type ExplainRef = Readonly<{step: string | null; id: Key; seq: number | null; line?: number}>

export type ExplainContext = {
  /** Full event history for the stream. Missing or contradictory named witnesses raise ERR_INVALID_REPORT. */
  events?: readonly Event[] | undefined
  /** Snapshot supplying verified/unverified flags and held references. */
  snapshot?: Snapshot | SnapshotV1 | undefined
  /** Missing ranges when calling explainCheck directly. explainReport reads them from report.coverage. */
  missing?: readonly SeqRange[] | undefined
}

export type ExplainCause =
  | Readonly<{cause: 'missing-evidence'; steps: readonly string[]; reset: ExplainRef | null; stale: readonly ExplainRef[] | null}>
  | Readonly<{cause: 'completeness-unknown'}>
  | Readonly<{cause: 'missing-range'; ranges: readonly SeqRange[]}>
  | Readonly<{cause: 'identity-horizon'; unverified: readonly Readonly<{role: 'trigger' | 'reset' | 'evidence'; step: string; id: Key}>[]}>
  | Readonly<{cause: 'ambiguous-order'; tied: readonly TiedOrderEntry[]; triggers?: readonly Key[]}>
  | Readonly<{cause: 'no-trigger'; step: string}>
  | Readonly<{cause: 'reset-after-trigger'; trigger: ExplainRef; reset: ExplainRef}>
  | Readonly<{cause: 'pending'}>

export type ExplainResolve =
  | Readonly<{action: 'add-record'; steps: readonly string[]; after: ExplainRef | null; before: ExplainRef | null}>
  | Readonly<{action: 'attest-complete'}>
  | Readonly<{action: 'add-events'; ranges: readonly SeqRange[]; steps: readonly string[]}>
  | Readonly<{action: 'verify-ids'; ids: readonly Key[]}>
  | Readonly<{action: 'add-order'; ids: readonly Key[]}>

export type CheckExplanation = Readonly<{
  kind: 'check'
  rule: string
  trigger: ExplainRef
  reset: ExplainRef | null
  evidence: readonly ExplainRef[]
  status: 'unknown' | 'gap' | 'observed'
  /** What present records show ignoring completeness, ranges and ids; null when order is ambiguous. */
  recorded: 'observed' | 'gap' | null
  sentence: string
  causes: readonly ExplainCause[]
  /** One resolution per entry in `causes`, in the same order. */
  resolve: readonly ExplainResolve[]
  /** False when stale evidence, missing ranges or pending state could not be determined completely. */
  exhaustive: boolean
}>

export type RuleExplanation = Readonly<{
  kind: 'rule'
  rule: string
  trigger: ExplainRef | null
  reset: ExplainRef | null
  status: 'untriggered' | 'undetermined'
  sentence: string
  causes: readonly ExplainCause[]
  resolve: readonly ExplainResolve[]
  exhaustive: boolean
}>

export type ReportExplanation = Readonly<{
  summary: Readonly<{observed: number; gap: number; unknown: number; untriggered: number; undetermined: number}>
  checks: readonly CheckExplanation[]
  rules: readonly RuleExplanation[]
  coverage: Readonly<{complete: boolean; missing: readonly SeqRange[]; compacted: CompactedCoverage | null; sentence: string}>
}>

export type DiscoverExplanation = Readonly<{
  findings: readonly Readonly<{
    kind: 'repeat' | 'backtrack' | 'unexpected' | 'unobserved' | 'coverage_unknown'
    step: string
    index: number | null
    related: number | null
    sentence: string
    resolve: readonly ExplainResolve[]
  }>[]
}>

export type LogExplanation = Readonly<{
  cases: readonly (Readonly<{stream: string}> & ReportExplanation)[]
  /** One sentence for each warning of the log. Present only when there is one. */
  warnings?: readonly Readonly<{code: LogWarningCode; count: number; sentence: string}>[]
}>

export function explainCheck(check: Check | WindowCheck, policy: Policy, context?: ExplainContext): CheckExplanation
export function explainReport(report: Report | WindowReport, policy: Policy, context?: ExplainContext): ReportExplanation
export function explainDiscover(
  result: {complete: boolean; path: readonly string[]; findings: readonly {kind: string; step: string}[]},
  options: {expected: readonly string[]},
): DiscoverExplanation
export function explainLog(logReport: LogReport, log: EventLog, policy: LogPolicy): LogExplanation

// ---- Errors and limits -----------------------------------------------------------------------

export type FlowErrorCode =
  | 'ERR_INVALID_INPUT' | 'ERR_INVALID_STREAM' | 'ERR_CONFLICTING_REPLAY' | 'ERR_AMBIGUOUS_SEQUENCE'
  | 'ERR_INVALID_PLAN' | 'ERR_INVALID_POLICY' | 'ERR_UNKNOWN_RULE_FIELD' | 'ERR_INVALID_RULE'
  | 'ERR_EVALUATION_LIMIT' | 'ERR_INVALID_OPTIONS' | 'ERR_INVALID_RANGE' | 'ERR_RANGE_LIMIT'
  | 'ERR_EVENT_IN_MISSING_RANGE' | 'ERR_CHECK_LIMIT' | 'ERR_OUTPUT_LIMIT' | 'ERR_INVALID_REPORT'
  | 'ERR_INVALID_SNAPSHOT' | 'ERR_SNAPSHOT_VERSION' | 'ERR_SNAPSHOT_STREAM' | 'ERR_POLICY_VERSION'
  | 'ERR_POLICY_DIGEST' | 'ERR_STALE_EVENT' | 'ERR_STALE_RANGE'
  | 'ERR_EXPIRED_EVENT' | 'ERR_IDENTITY_INDEX' | 'ERR_STORAGE' | 'ERR_CORRUPT_STORAGE'
  | 'ERR_INVALID_TIMING' | 'ERR_POLICY_SCOPE' | 'ERR_NO_COMPATIBLE_SNAPSHOT' | 'ERR_CONCURRENT_WRITE'
  | 'ERR_MALFORMED_LOG' | 'ERR_INVALID_RECORD' | 'ERR_INVALID_TIMESTAMP' | 'ERR_UNKNOWN_COLUMN'
  | 'ERR_OBJECT_TYPE' | 'ERR_LIFECYCLE' | 'ERR_CONFLICTING_ORDER' | 'ERR_UNKNOWN_PRESET' | 'ERR_LOG_LIMIT'
  | 'ERR_HISTORY_LIMIT' | 'ERR_LINE_LIMIT' | 'ERR_CHECKPOINT_MISMATCH'

/** The cause of an input error whose code covers several causes. A `delimiter-` reason names the separator to set. */
export type FlowErrorReason = 'stray-quote' | 'open-quote' | 'delimiter-comma' | 'delimiter-semicolon' | 'delimiter-tab'
  | 'delimiter-pipe' | 'doctype' | 'trace-name' | 'duplicate-key' | 'ocel-1' | 'cut-off'

/** Every failure. The message is a fixed phrase and never contains caller input. */
export class FlowError extends Error {
  private constructor()
  readonly name: 'FlowError'
  readonly code: FlowErrorCode
  /** The 1-based input line of the problem. Present only when a line is known. */
  readonly line?: number
  /** A fixed name for the cause. Present only when it is known. */
  readonly reason?: FlowErrorReason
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
  /** Requirement evaluations per call. Every reset step of a rule after the first counts as one more. */
  maxEvaluations: 100000
  /** Missing ranges per declared list (before merging), and exact ranges per batch or snapshot. */
  maxRanges: 10000
  /** Highest maxIdentityEntries. */
  maxIdentityEntries: 100000
  /** Default maxIdentityEntries. */
  defaultIdentityEntries: 1024
  /** Envelopes in one compacted coverage summary. */
  maxEnvelopes: 64
  /** Text of one imported log file (64 MiB). */
  maxLogBytes: 67108864
  /** Events of one imported log file. */
  maxLogEvents: 1000000
  /** Events of one backfill history. */
  maxHistoryEvents: 1000000
  /** Revisions of one backfill history. */
  maxRevisions: 100000
  /** One line of a JSON Lines stream (64 KiB). */
  maxLineBytes: 65536
  /** Streams in one JSON Lines run. */
  maxStreams: 10000
  /** Stored snapshot text of all streams in one JSON Lines run (64 MiB). */
  maxStreamStateBytes: 67108864
}>
export const SNAPSHOT_VERSION: 2
