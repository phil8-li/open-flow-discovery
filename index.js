// Public entry point. Pure functions only: no I/O, no network, no global state.
export {FlowError} from './src/errors.js'
export {LIMITS, SNAPSHOT_VERSION} from './src/limits.js'
export {discover, inspect} from './src/inspect.js'
export {inspectWindow, normalizeRanges} from './src/window.js'
export {encodeReport, encodedLength} from './src/encode.js'
export {createSnapshot, policyDigest, resumeInspect} from './src/snapshot.js'
