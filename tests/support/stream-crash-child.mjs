// Subprocess helper for real SIGKILL crash-resume testing of streamInspect.
// Usage: node tests/support/stream-crash-child.mjs <input> <output> <checkpoint> <scope|-> <checkpointEveryLines>
import {streamInspect} from '../../stream.js'
import {presetRule} from '../../index.js'

const [input, output, checkpoint, scopeArg, everyArg] = process.argv.slice(2)
const policy = {
  ...(scopeArg === '-' ? {} : {scope: scopeArg}),
  complete: true,
  rules: [presetRule('release-review')],
}
const result = await streamInspect({
  input,
  output,
  checkpoint,
  policy,
  checkpointEveryLines: Number(everyArg),
})
process.stdout.write(JSON.stringify(result) + '\n')
