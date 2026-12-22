#!/usr/bin/env node
import { inspect } from './index.js'
const chunks = []
let bytes = 0
try {
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 1024 * 1024) throw new Error()
    chunks.push(chunk)
  }
  const {events, policy} = JSON.parse(Buffer.concat(chunks).toString())
  const report = inspect(events,policy)
  console.log(JSON.stringify(report,null,2))
  if (!report.complete || report.untriggered.length || report.checks.some(c=>c.status!=='observed'))
    process.exitCode = 1
} catch {
  console.error('Invalid input. Provide a single JSON object up to 1 MiB with events and policy.')
  process.exitCode = 2
}
