// Resource ceilings. Every limit fails the whole call with a fixed error or is reported in the
// result (snapshot compaction, identity horizon); nothing is truncated silently.
export const LIMITS = Object.freeze({
  maxInputBytes: 1048576, // CLI stdin ceiling (1 MiB)
  maxOutputBytes: 16777216, // default output budget for the CLI and encodeReport (16 MiB)
  maxOutputBytesCeiling: 268435456, // highest accepted output budget (256 MiB)
  maxChecks: 100000, // default and highest check limit per call (API option and CLI flag)
  maxEvaluations: 100000, // requirement evaluations per call
  maxRanges: 10000, // missing ranges per declared list (before merging), and exact ranges per batch result or snapshot
  maxIdentityEntries: 100000, // highest accepted identity window of a snapshot
  defaultIdentityEntries: 1024, // identity window of a new snapshot
  maxEnvelopes: 64, // coarse envelopes that summarize compacted ranges, per snapshot
})

export const SNAPSHOT_VERSION = 2
