// The CLI as a pure function: flags and input bytes in, exit code and output text out.
// stdout receives either one complete JSON report or nothing at all. stderr explains exits 1 and 2.
import {parseArgs} from 'node:util'
import {FlowError} from './errors.js'
import {isRecord, onlyKeys, own} from './input.js'
import {inspectLimited} from './inspect.js'
import {inspectWindow} from './window.js'
import {encodeReport} from './encode.js'
import {LIMITS} from './limits.js'

const USAGE = 'Usage: flow-check [--max-output-bytes N] [--max-checks N] < input.json'

export const MESSAGES = Object.freeze({
  usage: USAGE,
  arguments: `Invalid arguments.\n${USAGE}`,
  review: 'Review needed (exit code 1). The report is on stdout: look at checks, untriggered, undetermined and coverage.',
  invalid: 'Invalid input. Provide a single JSON object up to 1 MiB with events and policy.',
  output: 'Output limit exceeded. No report was written. Raise --max-output-bytes or narrow the input.',
  checks: 'Check limit exceeded. No report was written. Raise --max-checks or narrow the input.',
})

const INPUT_KEYS = new Set(['events', 'policy', 'missing'])
const FLAG_OPTIONS = {
  'max-output-bytes': {type: 'string'},
  'max-checks': {type: 'string'},
  help: {type: 'boolean', short: 'h'},
}

// A decimal integer from 1 to max, or NaN. Flag values are never echoed back.
const decimal = (text, max) =>
  /^[1-9][0-9]{0,15}$/.test(text) && Number(text) <= max ? Number(text) : NaN

// Returns {help, maxOutputBytes, maxChecks}, or null for any invalid or unknown flag.
export function parseFlags(argv) {
  let values
  try {
    ({values} = parseArgs({args: [...argv], options: FLAG_OPTIONS, strict: true, allowPositionals: false}))
  } catch {
    return null
  }
  const bytes = values['max-output-bytes']
  const checks = values['max-checks']
  const maxOutputBytes = bytes === undefined ? LIMITS.maxOutputBytes : decimal(bytes, LIMITS.maxOutputBytesCeiling)
  const maxChecks = checks === undefined ? LIMITS.maxChecks : decimal(checks, LIMITS.maxChecks)
  if (Number.isNaN(maxOutputBytes) || Number.isNaN(maxChecks)) return null
  return {help: values.help === true, maxOutputBytes, maxChecks}
}

const needsReview = report =>
  !report.complete || report.untriggered.length > 0 ||
  (report.undetermined !== undefined && report.undetermined.length > 0) ||
  (report.coverage !== undefined && report.coverage.missing.length > 0) ||
  report.checks.some(c => c.status !== 'observed')

// input: a Buffer or string with the whole stdin, or null when stdin exceeded the ceiling.
export function runCli(argv, input) {
  const flags = parseFlags(argv)
  if (flags === null) return {exitCode: 2, stdout: '', stderr: MESSAGES.arguments + '\n'}
  if (flags.help) return {exitCode: 0, stdout: USAGE + '\n', stderr: ''}
  try {
    if (input === null) throw new FlowError('invalid input')
    const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
    if (bytes.length > LIMITS.maxInputBytes) throw new FlowError('invalid input')
    const data = JSON.parse(bytes.toString('utf8'))
    if (!isRecord(data) || !onlyKeys(data, INPUT_KEYS)) throw new FlowError('invalid input')
    const events = own(data, 'events')
    const policy = own(data, 'policy')
    const report = Object.hasOwn(data, 'missing')
      ? inspectWindow(events, policy, {missing: own(data, 'missing'), maxChecks: flags.maxChecks})
      : inspectLimited(events, policy, flags.maxChecks)
    // The budget covers every byte written to stdout, including the final newline.
    const text = encodeReport(report, {maxOutputBytes: flags.maxOutputBytes - 1, space: 2})
    return needsReview(report)
      ? {exitCode: 1, stdout: text + '\n', stderr: MESSAGES.review + '\n'}
      : {exitCode: 0, stdout: text + '\n', stderr: ''}
  } catch (error) {
    const code = error instanceof FlowError ? error.code : undefined
    const message = code === 'ERR_OUTPUT_LIMIT' ? MESSAGES.output
      : code === 'ERR_CHECK_LIMIT' ? MESSAGES.checks : MESSAGES.invalid
    return {exitCode: 2, stdout: '', stderr: message + '\n'}
  }
}
