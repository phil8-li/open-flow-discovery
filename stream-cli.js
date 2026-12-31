#!/usr/bin/env node
// flow-check-stream: bounded-memory JSON Lines streaming checker.
// Exit 0: complete, >= 1 stream, zero gap/unknown checks, zero untriggered/undetermined/incomplete.
// Exit 1: review needed (prints review hint to stderr). Exit 2: invalid arguments, policy or input.
import {open} from 'node:fs/promises'
import {parseArgs} from 'node:util'
import {FlowError} from './src/errors.js'
import {isCode, isRecord, onlyKeys, own} from './src/input.js'
import {LIMITS} from './src/limits.js'
import {PRESETS, presetRule} from './src/presets.js'
import {MESSAGES} from './src/cli-core.js'
import {parseStrictJson} from './src/json-lines.js'
import {inspectStreamFiles} from './src/stream.js'

const USAGE = [
  'Usage: flow-check-stream (--policy FILE | --preset NAME)... [--scope NAME] [--complete]',
  '  [--input FILE] [--output FILE] [--checkpoint FILE] [--checkpoint-every N]',
  '  [--max-streams N] [--max-identity-entries N] [--only-review]',
  '',
  'Reads JSON Lines from --input (default stdin) and writes JSON Lines to --output (default stdout).',
  'Without an existing checkpoint file, --output is overwritten.',
].join('\n')

const FLAG_OPTIONS = {
  policy: {type: 'string'},
  preset: {type: 'string', multiple: true},
  scope: {type: 'string'},
  complete: {type: 'boolean'},
  input: {type: 'string'},
  output: {type: 'string'},
  checkpoint: {type: 'string'},
  'checkpoint-every': {type: 'string'},
  'max-streams': {type: 'string'},
  'max-identity-entries': {type: 'string'},
  'only-review': {type: 'boolean'},
  help: {type: 'boolean', short: 'h'},
}

const POLICY_KEYS = new Set(['scope', 'complete', 'rules', 'version'])
const UTF8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

const parsePosInt = (text, min, max) => {
  if (!/^(?:0|[1-9][0-9]{0,15})$/.test(text)) return NaN
  const n = Number(text)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : NaN
}

async function readBoundedFile(path, maxBytes) {
  let handle
  try {
    handle = await open(path, 'r')
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxBytes) return null
    const buf = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const {bytesRead} = await handle.read(buf, offset, stat.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return offset === stat.size ? buf : buf.subarray(0, offset)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

function parseStreamFlags(argv) {
  let values
  try {
    ({values} = parseArgs({args: [...argv], options: FLAG_OPTIONS, strict: true, allowPositionals: false}))
  } catch {
    return null
  }
  const help = values.help === true
  const presets = values.preset ?? []
  for (const name of presets) if (!Object.hasOwn(PRESETS, name)) return null
  if (values.policy !== undefined && values.policy.length === 0) return null
  if (values.scope !== undefined && !isCode(values.scope)) return null
  if (values.input !== undefined && values.input.length === 0) return null
  if (values.output !== undefined && values.output.length === 0) return null
  if (values.checkpoint !== undefined && values.checkpoint.length === 0) return null
  if (!help && presets.length === 0 && values.policy === undefined) return null

  const checkpointEveryLines = values['checkpoint-every'] === undefined
    ? undefined
    : parsePosInt(values['checkpoint-every'], 1, Number.MAX_SAFE_INTEGER)
  const maxStreams = values['max-streams'] === undefined
    ? undefined
    : parsePosInt(values['max-streams'], 1, LIMITS.maxStreams)
  const maxIdentityEntries = values['max-identity-entries'] === undefined
    ? undefined
    : parsePosInt(values['max-identity-entries'], 0, LIMITS.maxIdentityEntries)

  if (Number.isNaN(checkpointEveryLines) || Number.isNaN(maxStreams) || Number.isNaN(maxIdentityEntries))
    return null
  if (values.checkpoint !== undefined && (values.input === undefined || values.output === undefined))
    return null

  return {
    help,
    policy: values.policy,
    presets,
    scope: values.scope,
    complete: values.complete === true,
    input: values.input,
    output: values.output,
    checkpoint: values.checkpoint,
    checkpointEveryLines,
    maxStreams,
    maxIdentityEntries,
    onlyReview: values['only-review'] === true,
  }
}

const stdoutWriter = {
  fd: process.stdout.fd,
  write(text) {
    if (process.stdout.write(text)) return
    return new Promise((resolve, reject) => {
      const onDrain = () => {
        process.stdout.off('error', onErr)
        resolve()
      }
      const onErr = err => {
        process.stdout.off('drain', onDrain)
        reject(err)
      }
      process.stdout.once('drain', onDrain)
      process.stdout.once('error', onErr)
    })
  },
}

const isClear = summary =>
  summary.complete === true &&
  summary.streams >= 1 &&
  summary.checks.gap === 0 &&
  summary.checks.unknown === 0 &&
  summary.untriggered === 0 &&
  summary.undetermined === 0 &&
  summary.incomplete === 0

// On a second line, because the text of the first line is fixed.
const HINTS = {
  'cut-off': 'The last line is not complete. The file was cut off, or it is still being written.',
  'duplicate-key': 'A JSON key is repeated in one object.',
}

function formatError(error) {
  const code = error instanceof FlowError ? error.code : undefined
  if (code === 'ERR_INVALID_POLICY' || code === 'ERR_INVALID_RULE' || code === 'ERR_UNKNOWN_RULE_FIELD')
    return 'Invalid policy.'
  if (code === 'ERR_CHECKPOINT_MISMATCH') return 'Checkpoint mismatch.'
  if (code === 'ERR_CORRUPT_STORAGE') return 'Corrupt storage.'
  if (code === 'ERR_STORAGE') return 'Storage error.'
  if (code === 'ERR_INVALID_OPTIONS') return `Invalid arguments.\n${USAGE}`
  if (error instanceof FlowError && error.line !== undefined) {
    const hint = HINTS[error.reason]
    return `Invalid stream input at line ${error.line}.${hint ? '\n' + hint : ''}`
  }
  return 'Invalid stream input.'
}

async function main() {
  const flags = parseStreamFlags(process.argv.slice(2))
  if (flags === null) {
    process.stderr.write(`Invalid arguments.\n${USAGE}\n`)
    process.exitCode = 2
    return
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`)
    process.exitCode = 0
    return
  }

  try {
    let filePolicy = null
    if (flags.policy !== undefined) {
      const rawBytes = await readBoundedFile(flags.policy, LIMITS.maxInputBytes)
      if (rawBytes === null) throw new FlowError('invalid policy')
      let text
      try {
        text = UTF8.decode(rawBytes)
      } catch {
        throw new FlowError('invalid policy')
      }
      let parsed
      try {
        parsed = parseStrictJson(text)
      } catch {
        throw new FlowError('invalid policy')
      }
      if (!isRecord(parsed) || !onlyKeys(parsed, POLICY_KEYS)) throw new FlowError('invalid policy')
      if (!Array.isArray(own(parsed, 'rules'))) throw new FlowError('invalid policy')
      if (Object.hasOwn(parsed, 'complete') && typeof own(parsed, 'complete') !== 'boolean')
        throw new FlowError('invalid policy')
      filePolicy = parsed
    }

    const presetRules = flags.presets.map(name => presetRule(name))
    const fileRules = filePolicy ? own(filePolicy, 'rules') : []
    const rules = [...presetRules, ...fileRules]
    const complete = flags.complete ? true
      : filePolicy && Object.hasOwn(filePolicy, 'complete') ? own(filePolicy, 'complete') : false
    const scope = flags.scope !== undefined ? flags.scope
      : filePolicy && Object.hasOwn(filePolicy, 'scope') ? own(filePolicy, 'scope') : undefined

    const policy = {rules, complete}
    if (scope !== undefined) policy.scope = scope
    if (filePolicy && Object.hasOwn(filePolicy, 'version')) policy.version = own(filePolicy, 'version')

    const opts = {
      input: flags.input ?? process.stdin,
      output: flags.output ?? stdoutWriter,
      policy,
      onlyReview: flags.onlyReview,
    }
    if (flags.checkpoint !== undefined) opts.checkpoint = flags.checkpoint
    if (flags.checkpointEveryLines !== undefined) opts.checkpointEveryLines = flags.checkpointEveryLines
    if (flags.maxStreams !== undefined) opts.maxStreams = flags.maxStreams
    if (flags.maxIdentityEntries !== undefined) opts.maxIdentityEntries = flags.maxIdentityEntries

    const {summary} = await inspectStreamFiles(opts, flags.policy ? [flags.policy] : [])
    if (isClear(summary)) {
      process.exitCode = 0
    } else {
      process.stderr.write(MESSAGES.review + '\n')
      process.exitCode = 1
    }
  } catch (error) {
    process.stderr.write(formatError(error) + '\n')
    process.exitCode = 2
  }
}

await main()
