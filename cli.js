#!/usr/bin/env node
// flow-check: read one JSON object or event log (CSV, XES, OCEL 2.0) from stdin, write one JSON
// report or nothing.
// Exit 0: every rule triggered after its latest reset, all checks observed, full coverage.
// Exit 1: review needed. Exit 2: invalid arguments or input, or a check or output limit exceeded.
import {open} from 'node:fs/promises'
import {parseFlags, runCli} from './src/cli-core.js'
import {LIMITS} from './src/limits.js'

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

const argv = process.argv.slice(2)
let input = null
let policyText
const flags = parseFlags(argv)
if (flags !== null && !flags.help) {
  const maxInput = flags.format !== undefined && flags.format !== 'json'
    ? LIMITS.maxLogBytes
    : LIMITS.maxInputBytes
  const chunks = []
  let bytes = 0
  let overflow = false
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > maxInput) {
        overflow = true
        break
      }
      chunks.push(chunk)
    }
  } catch {
    overflow = true
  }
  input = overflow ? null : Buffer.concat(chunks)
  if (flags.policy !== undefined) {
    policyText = await readBoundedFile(flags.policy, LIMITS.maxInputBytes)
  }
}
const {exitCode, stdout, stderr} = runCli(argv, input, policyText)
if (stdout) process.stdout.write(stdout)
if (stderr) process.stderr.write(stderr)
process.exitCode = exitCode
