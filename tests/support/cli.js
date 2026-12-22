import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const cliPath = fileURLToPath(new URL('../../cli.js', import.meta.url))

// Run the real CLI process with stdin from a buffer. Returns {status, stdout, stderr, ms}.
export function spawnCli(args, input) {
  const started = process.hrtime.bigint()
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    input, encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return {status: result.status, stdout: result.stdout, stderr: result.stderr,
    ms: Number(process.hrtime.bigint() - started) / 1e6}
}

// The FL-06 acceptance input: just under 1 MiB, repeating one long identifier. The identifier is
// a required step and the id of its event, replayed exactly many times; every deployment check
// would repeat it twice in its evidence.
export function longIdentifierInput({identifierLength = 16000, ceiling = 1048576} = {}) {
  const long = 'id-' + 'x'.repeat(identifierLength)
  const policy = {scope: 's', complete: true, rules: [{id: 'release', before: 'deploy', require: [long]}]}
  const events = []
  for (let i = 0; i < 28; i++) events.push({id: long, stream: 's', step: long, seq: 0})
  let size = Buffer.byteLength(JSON.stringify({events, policy}))
  for (let seq = 1; ; seq++) {
    const event = {id: seq, stream: 's', step: 'deploy', seq}
    const added = Buffer.byteLength(JSON.stringify(event)) + 1
    if (size + added > ceiling) break
    events.push(event)
    size += added
  }
  const text = JSON.stringify({events, policy})
  return Buffer.from(text)
}
