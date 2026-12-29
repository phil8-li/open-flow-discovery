import type {CancelSignal, Coverage, Rule, WindowCheck} from './index.js'

/**
 * Policy for streaming JSON Lines inspection. With `scope`, runs in single-stream mode and rejects
 * events from other streams. Without `scope`, runs in bounded multi-stream mode (up to maxStreams).
 * `complete` defaults to false.
 */
export type StreamPolicy = {
  scope?: string | undefined
  complete?: boolean | undefined
  version?: string | number | undefined
  rules: readonly Rule[]
}

export type StreamWriter = {
  write(text: string): void | Promise<void>
}

/** Input, output and checkpoint must refer to distinct files. File output is renamed on success.
 * File streams are checked by path and descriptor. Resume verifies the recorded tail and copies only
 * the checkpointed prefix of unfinished output. Completed output must also match the exact size.
 * Keep the adjacent .partial file for unfinished checkpoints. Each chunk stages at most
 * 16 MiB of check output. A larger chunk fails with ERR_OUTPUT_LIMIT. */
export type StreamOptions = {
  input: string | AsyncIterable<Uint8Array>
  output: string | StreamWriter
  policy: StreamPolicy
  /** Checkpoint file path. Requires file paths for both `input` and `output`. */
  checkpoint?: string | undefined
  /** Write a checkpoint after at least this many lines at a chunk boundary. Default 1,000,000. */
  checkpointEveryLines?: number | undefined
  /** Maximum distinct streams in multi-stream mode (1 to LIMITS.maxStreams). Default 10,000. */
  maxStreams?: number | undefined
  /** Per-stream snapshot identity window. In multi-stream mode, maxIdentityEntries * maxStreams <= 320,000. */
  maxIdentityEntries?: number | undefined
  /** Per-stream exact missing-range cap. In multi-stream mode, maxRanges * maxStreams <= 320,000. */
  maxRanges?: number | undefined
  /** Omit `observed` check lines from output while preserving full summary counts. Default false. */
  onlyReview?: boolean | undefined
  signal?: CancelSignal | undefined
}

export type StreamCheckLine = Readonly<{
  type: 'check'
  stream: string
  line: number
  check: WindowCheck
}>

export type StreamEndLine = Readonly<{
  type: 'stream'
  stream: string
  untriggered: readonly string[]
  undetermined: readonly string[]
  coverage: Coverage
}>

export type StreamSummary = Readonly<{
  type: 'summary'
  complete: boolean
  streams: number
  lines: number
  events: number
  replayed: number
  checks: Readonly<{observed: number; gap: number; unknown: number}>
  untriggered: number
  undetermined: number
  incomplete: number
  unverified: number
}>

export type StreamResult = Readonly<{
  summary: StreamSummary
  /** 1-based line count already processed before resuming; 0 for a fresh run. */
  resumedFromLine: number
}>

/**
 * Process a large JSON Lines event stream with bounded memory and optional atomic crash-resume
 * checkpointing. Node.js only.
 */
export function streamInspect(options: StreamOptions): Promise<StreamResult>
