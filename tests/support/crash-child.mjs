// A real process that kills itself with SIGKILL at a chosen write of the file store.
//   node crash-child.mjs <directory> <write number> <before|after>
import {openFlow} from '../../index.js'
import {createFileStore} from '../../file-store.js'
import {batches, policy} from './durable-input.js'

const [directory, at, mode] = process.argv.slice(2)
const files = createFileStore(directory)
let writes = 0
const step = async run => {
  const crash = writes++ === Number(at)
  if (crash && mode === 'before') process.kill(process.pid, 'SIGKILL')
  await run()
  if (crash) process.kill(process.pid, 'SIGKILL')
}
const store = {
  load: stream => files.load(stream),
  append: (stream, record) => step(() => files.append(stream, record)),
  checkpoint: (stream, text) => step(() => files.checkpoint(stream, text)),
}
const flow = await openFlow({policy, store, checkpointEvery: 3})
const deliver = ({batch, report}) => console.log(JSON.stringify({batch, checks: report.checks}))
if (flow.last) deliver(flow.last)
for (const [events, options] of batches.slice(Math.max(0, flow.batch - 1))) deliver(await flow.append(events, options))
await files.close()
