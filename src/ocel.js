// OCEL 2.0 JSON event-log parser. Uses the strict line-numbered JSON reader (depth limit 64,
// duplicate keys rejected) so syntax errors always precede content errors.
import {fail, guard} from './errors.js'
import {deepFreeze, isCode, isKey, isRecord, onlyKeys, own} from './input.js'
import {LIMITS} from './limits.js'
import {utf8Length} from './encode.js'
import {parseJsonWithLines} from './json-lines.js'
import {createTimeTracker, groupByTime} from './time.js'

const OPTION_KEYS = new Set(['objectType'])

function checkLogBytes(text) {
  if (typeof text !== 'string') fail('invalid input')
  if (text.length > LIMITS.maxLogBytes) fail('log limit')
  if (text.length * 3 > LIMITS.maxLogBytes && utf8Length(text) > LIMITS.maxLogBytes) fail('log limit')
}

export function parseOcelOptions(options) {
  if (options === undefined) return {objectType: undefined}
  if (!isRecord(options) || !onlyKeys(options, OPTION_KEYS)) fail('invalid options')
  const objectType = own(options, 'objectType')
  if (objectType !== undefined && !isCode(objectType)) fail('invalid options')
  return {objectType}
}

const fieldOf = (objNode, key) => objNode.entries.get(key)?.node

export function parseOcelInternal(text, parsedOptions) {
  checkLogBytes(text)
  const {objectType} = parsedOptions
  const root = parseJsonWithLines(text, 64)
  if (root.type !== 'object') fail('invalid record', root.line)

  const objectTypesNode = fieldOf(root, 'objectTypes')
  const eventTypesNode = fieldOf(root, 'eventTypes')
  const objectsNode = fieldOf(root, 'objects')
  const eventsNode = fieldOf(root, 'events')

  // OCEL 1.0 is valid in its own standard and has other keys.
  if (!(objectTypesNode && eventTypesNode && objectsNode && eventsNode) &&
      [...root.entries.keys()].some(key => key.startsWith('ocel:'))) fail('invalid record', root.line, 'ocel-1')
  if (objectTypesNode?.type !== 'array') fail('invalid record', objectTypesNode?.line ?? root.line)
  if (eventTypesNode?.type !== 'array') fail('invalid record', eventTypesNode?.line ?? root.line)
  if (objectsNode?.type !== 'array') fail('invalid record', objectsNode?.line ?? root.line)
  if (eventsNode?.type !== 'array') fail('invalid record', eventsNode?.line ?? root.line)

  const declaredObjectTypes = new Set()
  for (const item of objectTypesNode.items) {
    if (item.type !== 'object') fail('invalid record', item.line)
    const nameNode = fieldOf(item, 'name')
    if (nameNode?.type !== 'string' || !isCode(nameNode.value) || declaredObjectTypes.has(nameNode.value))
      fail('invalid record', item.line)
    declaredObjectTypes.add(nameNode.value)
  }

  const declaredEventTypes = new Set()
  for (const item of eventTypesNode.items) {
    if (item.type !== 'object') fail('invalid record', item.line)
    const nameNode = fieldOf(item, 'name')
    if (nameNode?.type !== 'string' || !isCode(nameNode.value) || declaredEventTypes.has(nameNode.value))
      fail('invalid record', item.line)
    declaredEventTypes.add(nameNode.value)
  }

  let targetType
  if (objectType !== undefined) {
    if (!declaredObjectTypes.has(objectType)) fail('invalid options')
    targetType = objectType
  } else {
    if (declaredObjectTypes.size !== 1) fail('object type required')
    targetType = declaredObjectTypes.values().next().value
  }

  const objectsById = new Map() // id -> type
  const targetCases = new Map() // id -> raw event items (in objects array order)
  for (const item of objectsNode.items) {
    if (item.type !== 'object') fail('invalid record', item.line)
    const idNode = fieldOf(item, 'id')
    const typeNode = fieldOf(item, 'type')
    if (idNode?.type !== 'string' || !isCode(idNode.value)) fail('invalid record', item.line)
    if (typeNode?.type !== 'string' || !declaredObjectTypes.has(typeNode.value)) fail('invalid record', item.line)
    if (objectsById.has(idNode.value)) fail('invalid record', item.line)
    objectsById.set(idNode.value, typeNode.value)
    if (typeNode.value === targetType) targetCases.set(idNode.value, [])
  }

  const tracker = createTimeTracker()
  const seenEventIds = new Set()
  const notes = []
  let unrelated = 0
  let totalEvents = 0
  let fileIndex = 0

  for (const item of eventsNode.items) {
    if (item.type !== 'object') fail('invalid record', item.line)
    const idNode = fieldOf(item, 'id')
    const typeNode = fieldOf(item, 'type')
    const timeNode = fieldOf(item, 'time')
    const relNode = fieldOf(item, 'relationships')

    if (!idNode || (idNode.type !== 'string' && idNode.type !== 'number') || !isKey(idNode.value))
      fail('invalid record', item.line)
    if (seenEventIds.has(idNode.value)) fail('invalid record', item.line)
    seenEventIds.add(idNode.value)

    if (typeNode?.type !== 'string' || !declaredEventTypes.has(typeNode.value)) fail('invalid record', item.line)
    if (!timeNode || (timeNode.type !== 'string' && timeNode.type !== 'number'))
      fail('invalid timestamp', timeNode?.line ?? item.line)
    const parsedTime = tracker.read(timeNode.value, timeNode.line)

    const linkedTargets = new Set()
    let linked = false
    if (relNode !== undefined) {
      if (relNode.type !== 'array') fail('invalid record', relNode.line)
      for (const rel of relNode.items) {
        if (rel.type !== 'object') fail('invalid record', rel.line)
        const objIdNode = fieldOf(rel, 'objectId')
        if (objIdNode?.type !== 'string' || !objectsById.has(objIdNode.value)) fail('invalid record', rel.line)
        linked = true
        if (objectsById.get(objIdNode.value) === targetType) linkedTargets.add(objIdNode.value)
      }
    }

    if (linkedTargets.size === 0) {
      unrelated++
      notes.push({note: linked ? 'other-object-event' : 'unplaced-event', step: typeNode.value, line: item.line})
      continue
    }
    const idx = fileIndex++
    for (const objId of linkedTargets) {
      totalEvents++
      if (totalEvents > LIMITS.maxLogEvents) fail('log limit', item.line)
      targetCases.get(objId).push({
        id: idNode.value,
        stream: objId,
        step: typeNode.value,
        line: item.line,
        fileIndex: idx,
        time: parsedTime,
      })
    }
  }

  const cases = []
  for (const [stream, items] of targetCases) {
    cases.push({stream, events: groupByTime(items)})
  }
  const log = {
    format: 'ocel',
    order: 'time',
    cases,
    skipped: {replayed: 0, lifecycle: 0, unrelated},
  }
  if (notes.length) log.notes = notes
  return log
}

export function parseOcel(text, options) {
  return guard(() => deepFreeze(parseOcelInternal(text, parseOcelOptions(options))))
}
