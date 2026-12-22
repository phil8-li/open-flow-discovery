import {readdirSync, readFileSync} from 'node:fs'

const root = new URL('../../fixtures/', import.meta.url)
const load = folder => readdirSync(new URL(folder, root)).filter(f => f.endsWith('.json')).sort()
  .map(file => JSON.parse(readFileSync(new URL(`${folder}${file}`, root), 'utf8')))

export const positive = load('positive/')
export const negative = load('negative/')
export const readFixture = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'))

export const windowOptions = input => (Object.hasOwn(input, 'missing') ? {missing: input.missing} : undefined)

// The positive fixtures as sorted traces with replays kept adjacent to their originals.
export function sortedWithReplays(events) {
  return events.map((event, index) => ({event, index}))
    .sort((a, b) => a.event.seq - b.event.seq || a.index - b.index).map(x => x.event)
}

// Deep copy and freeze, to prove that no API writes to its inputs.
export function deepFrozenCopy(value) {
  const copy = structuredClone(value)
  const stack = [copy]
  while (stack.length) {
    const item = stack.pop()
    if (item !== null && typeof item === 'object') {
      Object.freeze(item)
      stack.push(...Object.values(item))
    }
  }
  return copy
}
