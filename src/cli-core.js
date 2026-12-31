// The CLI as a pure function: flags and input bytes in, exit code and output text out.
// stdout receives either one complete JSON report or nothing at all. stderr explains exits 1 and 2.
import {parseArgs} from 'node:util'
import {FlowError} from './errors.js'
import {codeList, isCode, isRecord, onlyKeys, own} from './input.js'
import {inspectLimited} from './inspect.js'
import {inspectWindow} from './window.js'
import {encodeReport} from './encode.js'
import {parseStrictJson} from './json-lines.js'
import {LIMITS} from './limits.js'
import {PRESETS, presetRule} from './presets.js'
import {parseCsv} from './csv.js'
import {parseXes} from './xes.js'
import {parseOcel} from './ocel.js'
import {compileLogPolicy, inspectCsv, inspectLog, inspectOcel, inspectXes} from './log.js'
import {explainLog, explainReport} from './explain.js'

const USAGE =
  'Usage: flow-check [--format json|csv|xes|ocel] [--preset NAME] [--policy FILE] [--complete] ' +
  '[--column key=name] [--delimiter ,|;|tab||] [--object-type NAME] [--lifecycle VALUE|all] ' +
  '[--order time|document] [--explain] [--max-output-bytes N] [--max-checks N] < input\n' + `
Reads one file from standard input, so put < before the file name. A log format needs --preset or --policy.
Example: flow-check --format csv --preset release-review --complete --explain < releases.csv

  --format      json (default), csv, xes or ocel
  --preset      ${Object.keys(PRESETS).join(', ')}
  --policy      a JSON file with your own rules
  --complete    you state that the file holds every event; without it every check is unknown
  --column      the name of a CSV column: case, activity, timestamp or id, such as --column case=order_no
  --delimiter   the CSV separator, such as --delimiter ";" (or ",", "|" or tab); keep the quotes for the shell
  --lifecycle   the XES lifecycle value to count, such as complete, or all
  --explain     add one sentence with line numbers for each result

Exit codes:
  0  every rule is met and nothing is in doubt
  1  the report needs a review: a gap, an unknown, a rule that did not apply, or a warning
  2  no report: the arguments or the input are not valid, or a limit was reached`

export const MESSAGES = Object.freeze({
  usage: USAGE,
  arguments: `Invalid arguments.\n${USAGE}`,
  review: 'Review needed (exit code 1). The report is on stdout: look at checks, untriggered, undetermined and coverage.',
  // On its own line after `review`, whose text is fixed.
  warnings: 'The report has warnings: something in the input can make these results wrong. Read "warnings" in the report.',
  invalid: 'Invalid input. Provide a single JSON object up to 1 MiB with events and policy.',
  output: 'Output limit exceeded. No report was written. Raise --max-output-bytes or narrow the input.',
  checks: 'Check limit exceeded. No report was written. Raise --max-checks or narrow the input.',
  policy: 'Invalid policy.',
  unknownColumn: 'A column was not found or is ambiguous. Set it with --column, for example --column case=NAME.',
  objectType: 'This OCEL file has several object types. Choose one with --object-type.',
  lifecycle: 'This XES file has lifecycle values other than complete. Choose with --lifecycle.',
  noObjectType: 'The object type was not found in this file. Check --object-type. Letter case counts.',
  size: 'The input is larger than the 1 MiB limit of this command. The parser API accepts up to 64 MiB.',
  evaluations: 'Evaluation limit exceeded. No report was written. Narrow the input or the rules.',
})

// What a line error means, by FlowError reason or code. Fixed text: it never repeats the input.
const QUOTE_HINT = 'A quote mark is in the wrong place. Put the whole cell in quotes, and write each quote mark inside it twice.'
const delimiterHint = value => `The columns are separated by another character. Set it with --delimiter ${value}.`
const HINTS = {
  'stray-quote': QUOTE_HINT,
  'open-quote': 'A quoted cell starts here and never ends.',
  'delimiter-comma': delimiterHint('","'),
  'delimiter-semicolon': delimiterHint('";"'),
  'delimiter-tab': delimiterHint('tab'),
  'delimiter-pipe': delimiterHint('"|"'),
  doctype: 'A DOCTYPE is not supported. Remove it. No other file is ever read.',
  'trace-name': 'This trace has no concept:name, so the case is unknown.',
  'duplicate-key': 'A JSON key is repeated in one object.',
  'ocel-1': 'This is OCEL 1.0. This command reads OCEL 2.0.',
  ERR_UNKNOWN_COLUMN: MESSAGES.unknownColumn,
  ERR_LIFECYCLE: MESSAGES.lifecycle,
  ERR_INVALID_TIMESTAMP: 'The time is missing or not supported. Use a form such as 2026-03-02T09:00:00Z, and one kind of time in the whole file.',
  ERR_CONFLICTING_REPLAY: 'This id was used before in the same case, with another step or time.',
  ERR_CONFLICTING_ORDER: 'The time runs backwards here. Leave out --order document, or sort the rows.',
}

// Files that are not text at all, by their first bytes.
const FILE_KINDS = [
  [[0x50, 0x4b, 0x03, 0x04], 'This is a workbook or ZIP file. Export it as CSV.'],
  [[0x1f, 0x8b], 'This is a gzip file. Unpack it first.'],
  [[0xff, 0xfe], 'This is UTF-16 text. Save it as UTF-8.'],
  [[0xfe, 0xff], 'This is UTF-16 text. Save it as UTF-8.'],
]
const fileKind = input => input instanceof Uint8Array
  ? FILE_KINDS.find(([bytes]) => bytes.every((byte, i) => input[i] === byte))?.[1] : undefined

const INPUT_KEYS = new Set(['events', 'policy', 'missing'])
const POLICY_FILE_KEYS = new Set(['rules', 'complete', 'version'])
const FORMATS = new Set(['json', 'csv', 'xes', 'ocel'])
const FORMAT_LABELS = {csv: 'CSV', xes: 'XES', ocel: 'OCEL'}
const COLUMN_KEYS = new Set(['case', 'activity', 'timestamp', 'id'])
const DELIMITERS = new Map([[',', ','], [';', ';'], ['|', '|'], ['tab', '\t'], ['\t', '\t']])

const FLAG_OPTIONS = {
  'max-output-bytes': {type: 'string'},
  'max-checks': {type: 'string'},
  format: {type: 'string'},
  preset: {type: 'string', multiple: true},
  policy: {type: 'string'},
  complete: {type: 'boolean'},
  column: {type: 'string', multiple: true},
  delimiter: {type: 'string'},
  'object-type': {type: 'string'},
  lifecycle: {type: 'string', multiple: true},
  order: {type: 'string'},
  explain: {type: 'boolean'},
  help: {type: 'boolean', short: 'h'},
}

// A decimal integer from 1 to max, or NaN. Flag values are never echoed back.
const decimal = (text, max) =>
  /^[1-9][0-9]{0,15}$/.test(text) && Number(text) <= max ? Number(text) : NaN

// Returns {help, maxOutputBytes, maxChecks} when only legacy/JSON flags are used, adds format and
// log flag fields when a log format is selected, or returns null for any invalid or unknown flag.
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

  const format = values.format === undefined ? 'json' : values.format
  if (!FORMATS.has(format)) return null

  const hasLogFlag = values.preset !== undefined || values.policy !== undefined ||
    values.complete === true || values.column !== undefined || values.delimiter !== undefined ||
    values['object-type'] !== undefined || values.lifecycle !== undefined || values.order !== undefined

  if (format === 'json') {
    if (hasLogFlag) return null
    const parsed = {help: values.help === true, maxOutputBytes, maxChecks}
    if (values.explain === true) parsed.explain = true
    return parsed
  }

  const help = values.help === true
  const presets = values.preset ?? []
  for (const name of presets) {
    if (!Object.hasOwn(PRESETS, name)) return null
  }
  const policy = values.policy
  if (policy !== undefined && policy.length === 0) return null
  if (!help && presets.length === 0 && policy === undefined) return null

  let columns
  if (values.column !== undefined) {
    if (format !== 'csv') return null
    columns = Object.create(null)
    for (const spec of values.column) {
      const eq = spec.indexOf('=')
      if (eq <= 0) return null
      const key = spec.slice(0, eq)
      const name = spec.slice(eq + 1)
      if (!COLUMN_KEYS.has(key) || Object.hasOwn(columns, key) || !isCode(name)) return null
      columns[key] = name
    }
  }

  let delimiter
  if (values.delimiter !== undefined) {
    if (format !== 'csv') return null
    delimiter = DELIMITERS.get(values.delimiter)
    if (delimiter === undefined) return null
  }

  let objectType
  if (values['object-type'] !== undefined) {
    if (format !== 'ocel' || !isCode(values['object-type'])) return null
    objectType = values['object-type']
  }

  let lifecycle
  if (values.lifecycle !== undefined) {
    if (format !== 'xes') return null
    if (values.lifecycle.includes('all')) {
      if (values.lifecycle.length !== 1) return null
      lifecycle = 'all'
    } else {
      const list = codeList(values.lifecycle)
      if (list === null) return null
      lifecycle = list
    }
  }

  let order
  if (values.order !== undefined) {
    if (format === 'ocel') return null
    if (values.order !== 'time' && values.order !== 'document') return null
    order = values.order
  }

  const parsed = {help, maxOutputBytes, maxChecks, format}
  if (presets.length > 0) parsed.presets = presets
  if (policy !== undefined) parsed.policy = policy
  if (values.complete === true) parsed.complete = true
  if (columns !== undefined) parsed.columns = columns
  if (delimiter !== undefined) parsed.delimiter = delimiter
  if (objectType !== undefined) parsed.objectType = objectType
  if (lifecycle !== undefined) parsed.lifecycle = lifecycle
  if (order !== undefined) parsed.order = order
  if (values.explain === true) parsed.explain = true
  return parsed
}

const needsReview = report =>
  !report.complete || report.untriggered.length > 0 ||
  (report.undetermined !== undefined && report.undetermined.length > 0) ||
  (report.coverage !== undefined && report.coverage.missing.length > 0) ||
  report.checks.some(c => c.status !== 'observed')

const logNeedsReview = report => !report.complete || report.warnings !== undefined || !report.cases.length || report.cases.some(c => needsReview(c.report))

const UTF8_DECODER = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

function decodeStrictUtf8(input, maxBytes, limitError, utf8Error) {
  if (input === null) throw new FlowError(limitError)
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > maxBytes) throw new FlowError(limitError)
    return input
  }
  if (input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) throw new FlowError(limitError)
    try {
      return UTF8_DECODER.decode(input)
    } catch {
      throw new FlowError(utf8Error)
    }
  }
  throw new FlowError(utf8Error)
}

function buildLogPolicy(flags, policyText) {
  let filePolicy = null
  if (flags.policy !== undefined) {
    let raw
    try {
      raw = decodeStrictUtf8(policyText, LIMITS.maxInputBytes, 'invalid policy', 'invalid policy')
    } catch {
      throw new FlowError('invalid policy')
    }
    let parsed
    try {
      parsed = parseStrictJson(raw)
    } catch {
      throw new FlowError('invalid policy')
    }
    if (!isRecord(parsed) || !onlyKeys(parsed, POLICY_FILE_KEYS)) throw new FlowError('invalid policy')
    const fileRules = own(parsed, 'rules')
    if (!Array.isArray(fileRules)) throw new FlowError('invalid policy')
    if (Object.hasOwn(parsed, 'complete') && typeof own(parsed, 'complete') !== 'boolean')
      throw new FlowError('invalid policy')
    filePolicy = parsed
  }

  const presetRules = (flags.presets ?? []).map(name => presetRule(name))
  const fileRules = filePolicy ? own(filePolicy, 'rules') : []
  const rules = [...presetRules, ...fileRules]
  const complete = flags.complete === true ? true
    : filePolicy && Object.hasOwn(filePolicy, 'complete') ? own(filePolicy, 'complete') : false
  const policy = {rules, complete}
  if (filePolicy && Object.hasOwn(filePolicy, 'version')) policy.version = own(filePolicy, 'version')
  return policy
}

function logErrorMessage(format, error, input) {
  const code = error instanceof FlowError ? error.code : undefined
  if (code === 'ERR_OUTPUT_LIMIT') return MESSAGES.output
  if (code === 'ERR_CHECK_LIMIT') return MESSAGES.checks
  if (code === 'ERR_EVALUATION_LIMIT') return MESSAGES.evaluations
  if (code === 'ERR_LOG_LIMIT' && error.line === undefined) return MESSAGES.size
  if (code === 'ERR_OBJECT_TYPE') return MESSAGES.objectType
  // The flags are checked before, so this is an --object-type that the file does not declare.
  if (code === 'ERR_INVALID_OPTIONS' && format === 'ocel') return MESSAGES.noObjectType
  if (code === 'ERR_INVALID_POLICY' || code === 'ERR_INVALID_RULE' || code === 'ERR_UNKNOWN_RULE_FIELD')
    return MESSAGES.policy
  const label = FORMAT_LABELS[format]
  const kind = fileKind(input)
  if (kind) return `Invalid ${label} input. ${kind}`
  if (code === undefined || error.line === undefined) return `Invalid ${label} input.`
  const hint = HINTS[error.reason] ?? HINTS[code] ??
    (format === 'csv' && code === 'ERR_INVALID_RECORD' ? 'A case, activity or id is empty.' : undefined)
  return `Invalid ${label} input at line ${error.line}.${hint ? ' ' + hint : ''}`
}

// input: a Buffer/Uint8Array or string with the whole stdin, null when stdin exceeded the
// ceiling, or undefined when it could not be read.
// policyText (optional): UTF-8 string or Buffer of the --policy file, or null if reading failed.
export function runCli(argv, input, policyText) {
  const flags = parseFlags(argv)
  if (flags === null) return {exitCode: 2, stdout: '', stderr: MESSAGES.arguments + '\n'}
  if (flags.help) return {exitCode: 0, stdout: USAGE + '\n', stderr: ''}

  if (flags.format !== undefined && flags.format !== 'json') {
    try {
      const policy = buildLogPolicy(flags, policyText)
      const text = decodeStrictUtf8(input, LIMITS.maxInputBytes, 'log limit', 'malformed log')
      const parseOpts = {}
      if (flags.format === 'csv') {
        if (flags.order !== undefined) parseOpts.order = flags.order
        if (flags.delimiter !== undefined) parseOpts.delimiter = flags.delimiter
        if (flags.columns !== undefined) parseOpts.columns = flags.columns
      } else if (flags.format === 'xes') {
        if (flags.order !== undefined) parseOpts.order = flags.order
        if (flags.lifecycle !== undefined) parseOpts.lifecycle = flags.lifecycle
      } else if (flags.objectType !== undefined) {
        parseOpts.objectType = flags.objectType
      }
      let report
      let payload
      if (flags.explain === true) {
        compileLogPolicy(policy)
        const log = flags.format === 'csv' ? parseCsv(text, parseOpts)
          : flags.format === 'xes' ? parseXes(text, parseOpts) : parseOcel(text, parseOpts)
        report = inspectLog(log, policy, {maxChecks: flags.maxChecks})
        payload = {report, explanation: explainLog(report, log, policy)}
      } else {
        const opts = {maxChecks: flags.maxChecks, ...parseOpts}
        report = flags.format === 'csv' ? inspectCsv(text, policy, opts)
          : flags.format === 'xes' ? inspectXes(text, policy, opts) : inspectOcel(text, policy, opts)
        payload = report
      }
      const out = encodeReport(payload, {maxOutputBytes: flags.maxOutputBytes - 1, space: 2})
      return logNeedsReview(report)
        ? {exitCode: 1, stdout: out + '\n', stderr: MESSAGES.review + '\n' + (report.warnings ? MESSAGES.warnings + '\n' : '')}
        : {exitCode: 0, stdout: out + '\n', stderr: ''}
    } catch (error) {
      return {exitCode: 2, stdout: '', stderr: logErrorMessage(flags.format, error, input) + '\n'}
    }
  }

  try {
    if (input === null) throw new FlowError('invalid input')
    const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
    if (bytes.length > LIMITS.maxInputBytes) throw new FlowError('invalid input')
    const data = parseStrictJson(UTF8_DECODER.decode(bytes))
    if (!isRecord(data) || !onlyKeys(data, INPUT_KEYS)) throw new FlowError('invalid input')
    const events = own(data, 'events')
    const policy = own(data, 'policy')
    const report = Object.hasOwn(data, 'missing')
      ? inspectWindow(events, policy, {missing: own(data, 'missing'), maxChecks: flags.maxChecks})
      : inspectLimited(events, policy, flags.maxChecks)
    const payload = flags.explain === true ? {report, explanation: explainReport(report, policy, {events})} : report
    // The budget covers every byte written to stdout, including the final newline.
    const text = encodeReport(payload, {maxOutputBytes: flags.maxOutputBytes - 1, space: 2})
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
