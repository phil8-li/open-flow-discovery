import {createHash} from 'node:crypto'

// Independent oracle for the extra JSON field on otherwise unchanged legacy results.
export function expectedHistory(events) {
  const unique = new Map(events.map(e => [e.id, e]))
  let hash = ''
  for (const {id, step, seq} of [...unique.values()].sort((a, b) => a.seq - b.seq))
    hash = createHash('sha256').update(hash + JSON.stringify([id, step, seq])).digest('hex')
  return {count: unique.size, hash}
}
