#!/usr/bin/env node
// flow-check: read one JSON object from stdin, write one JSON report or nothing.
// Exit 0: every rule triggered after its latest reset, all checks observed, full coverage.
// Exit 1: review needed; stderr says so in one fixed line. Exit 2: invalid arguments or input, or a check or output limit exceeded.
import {parseFlags, runCli} from './src/cli-core.js'
import {LIMITS} from './src/limits.js'

const argv = process.argv.slice(2)
let input = null
const flags = parseFlags(argv)
if (flags !== null && !flags.help) {
  const chunks = []
  let bytes = 0
  let overflow = false
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > LIMITS.maxInputBytes) {
        overflow = true
        break
      }
      chunks.push(chunk)
    }
  } catch {
    overflow = true
  }
  input = overflow ? null : Buffer.concat(chunks)
}
const {exitCode, stdout, stderr} = runCli(argv, input)
if (stdout) process.stdout.write(stdout)
if (stderr) process.stderr.write(stderr)
process.exitCode = exitCode
