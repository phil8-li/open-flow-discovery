// Resource ceilings. Every limit fails the whole call with a fixed error; nothing is truncated silently.
export const LIMITS = Object.freeze({
  maxInputBytes: 1048576, // CLI stdin ceiling (1 MiB)
  maxOutputBytes: 16777216, // default output budget for the CLI and encodeReport (16 MiB)
  maxOutputBytesCeiling: 268435456, // highest accepted output budget (256 MiB)
  maxChecks: 100000, // default and highest check limit per call (API option and CLI flag)
  maxEvaluations: 100000, // requirement evaluations per call
  maxRanges: 10000, // missing ranges per declared list (before merging), per merged call result and per snapshot
})

export const SNAPSHOT_VERSION = 1
