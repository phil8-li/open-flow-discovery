// FL-09: a file store for openFlow. Node.js only; imported as open-flow-discovery/file-store.
//
// Two files per stream, named after the SHA-256 of the stream name, so that no stream name reaches
// the file system: <hash>.checkpoint and <hash>.journal. The journal has one line per record: its
// length in bytes, a space, the record.
//
// A record is durable when its line, newline included, has been synced. A crash in the middle leaves
// a last line that is too short and has no newline: it was never acknowledged, and load removes it.
// Any other line that does not have the stated length is damage, and load refuses the file.
//
// A checkpoint is written to a temporary file, synced and renamed over the old one, then the journal
// is truncated. One process may write a stream at a time; there is no lock. Two writers damage the
// journal, and the stream cannot be opened any more.
import {open, readFile, rename, mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {FlowError} from './errors.js'
import {sha256} from './sha256.js'

const absent = error => {
  if (error?.code === 'ENOENT') return null
  throw error
}

export function createFileStore(directory) {
  if (typeof directory !== 'string' || directory === '') throw new FlowError('invalid options')
  const journals = new Map()
  const path = (stream, kind) => join(directory, `${sha256(String(stream))}.${kind}`)

  // Make a created or renamed file name durable. Windows cannot open a directory for this.
  const syncDirectory = async () => {
    if (process.platform === 'win32') return
    const handle = await open(directory, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
  const journalOf = async stream => {
    let handle = journals.get(stream)
    if (handle === undefined) {
      await mkdir(directory, {recursive: true})
      handle = await open(path(stream, 'journal'), 'a')
      journals.set(stream, handle)
      await syncDirectory()
    }
    return handle
  }

  return Object.freeze({
    async load(stream) {
      const checkpoint = await readFile(path(stream, 'checkpoint'), 'utf8').catch(absent)
      const bytes = await readFile(path(stream, 'journal')).catch(absent)
      if (bytes === null) return {checkpoint, journal: []}
      const journal = []
      let at = 0
      while (at < bytes.length) {
        const space = bytes.indexOf(32, at)
        const digits = bytes.toString('latin1', at, space < 0 ? bytes.length : space)
        const start = at + digits.length + 1
        const end = start + Number(digits)
        const torn = bytes[bytes.length - 1] !== 10 && /^([1-9][0-9]*)?$/.test(digits) && (space < 0 || end > bytes.length)
        if (torn) {
          const handle = await journalOf(stream)
          await handle.truncate(at)
          await handle.sync()
          break
        }
        if (space < 0 || !/^[1-9][0-9]*$/.test(digits)) throw new FlowError('corrupt storage')
        // A whole record that lost only its newline was written: keep it, and end the line.
        if (end === bytes.length) {
          const handle = await journalOf(stream)
          await handle.appendFile('\n')
          await handle.datasync()
        } else if (bytes[end] !== 10) throw new FlowError('corrupt storage')
        journal.push(bytes.toString('utf8', start, end))
        at = end + 1
      }
      return {checkpoint, journal}
    },
    async append(stream, record) {
      const handle = await journalOf(stream)
      await handle.appendFile(`${Buffer.byteLength(record)} ${record}\n`, 'utf8')
      await handle.datasync()
    },
    async checkpoint(stream, text) {
      await mkdir(directory, {recursive: true})
      const target = path(stream, 'checkpoint')
      const temporary = `${target}.tmp`
      const handle = await open(temporary, 'w')
      try {
        await handle.writeFile(text, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporary, target)
      await syncDirectory()
      const journal = await journalOf(stream)
      await journal.truncate(0)
      await journal.datasync()
    },
    async close() {
      const handles = [...journals.values()]
      journals.clear()
      await Promise.all(handles.map(handle => handle.close()))
    },
  })
}
