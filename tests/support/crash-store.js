// A store that loses power. `disk` (a Map) survives; the store object is the process and does not.
// `crashes` maps the number of a write, counted over all processes in `clock.writes`, to a mode:
//   before   the write never happened
//   after    the write is on disk, but the caller never heard about it
//   between  a checkpoint replaced the old one, but the journal was not dropped yet
// After a crash every call of that store fails, as in a dead process.
export function crashStore(disk, clock, crashes) {
  let dead = false
  const step = async (whole, half) => {
    if (dead) throw new Error('dead process: secret-token')
    const mode = crashes.get(clock.writes++)
    if (mode === undefined) return whole()
    dead = true
    if (mode === 'after') whole()
    if (mode === 'between') half()
    throw new Error(`power loss ${mode}: secret-token`)
  }
  const on = stream => disk.get(stream) ?? {checkpoint: null, journal: []}
  return {
    async load(stream) {
      if (dead) throw new Error('dead process')
      return {checkpoint: on(stream).checkpoint, journal: [...on(stream).journal]}
    },
    append: (stream, record) => step(
      () => { disk.set(stream, {...on(stream), journal: [...on(stream).journal, record]}) }, () => {}),
    checkpoint: (stream, text) => step(
      () => { disk.set(stream, {checkpoint: text, journal: []}) },
      () => { disk.set(stream, {...on(stream), checkpoint: text}) }),
  }
}
