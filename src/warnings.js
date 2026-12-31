// Facts in a log that can make its results wrong although every check follows from the counted events.
// A parser records what it left out or could not judge as `notes`, before the rules are known. Here
// they are compared with the rules. A warning never changes a check: it names the lines to look at.
import {isCode, isKey, isRecord, isSeq, onlyKeys, own} from './input.js'
import {fail} from './errors.js'

const MAX_EXAMPLES = 10
const CODES = ['similar-step', 'similar-case', 'rounded-case', 'repeated-event-id', 'unplaced-event',
  'other-object-event', 'unfinished-step']

// The keys of each kind of note. `line` is always there, and `step` is always a code.
const NOTE_KEYS = {
  'repeated-event-id': ['stream', 'eventId', 'firstLine'],
  'unplaced-event': [],
  'other-object-event': [],
  // An event that was counted although its lifecycle value is not `complete`.
  'counted-lifecycle': ['stream', 'lifecycle', 'id'],
  // An event that the chosen lifecycle left out. `seq`: no event with a lower seq can follow it.
  'dropped-lifecycle': ['stream', 'lifecycle', 'seq'],
}
const isLine = value => Number.isSafeInteger(value) && value >= 1
const VALID = {stream: isCode, step: isCode, lifecycle: isCode, eventId: isCode, id: isKey, seq: isSeq,
  line: isLine, firstLine: isLine}

// Validated copies of the notes of a caller's log.
export function readNotes(raw, streams) {
  if (!Array.isArray(raw)) fail('invalid stream')
  const notes = []
  for (let i = 0; i < raw.length; i++) {
    const item = own(raw, i)
    if (!isRecord(item)) fail('invalid stream')
    const kind = own(item, 'note')
    if (typeof kind !== 'string' || !Object.hasOwn(NOTE_KEYS, kind)) fail('invalid stream')
    const keys = ['step', 'line', ...NOTE_KEYS[kind]]
    if (Object.keys(item).length !== keys.length + 1) fail('invalid stream')
    const note = {note: kind}
    for (const key of keys) {
      const value = own(item, key)
      if (!VALID[key](value) || (key === 'stream' && !streams.has(value))) fail('invalid stream')
      note[key] = typeof value === 'number' ? value + 0 : value
    }
    notes.push(note)
  }
  return notes
}

// The same text for a person: without invisible format characters, with one form of each letter and
// with single spaces. NFKC and trim alone keep a zero-width space.
function plainForm(text) {
  if (/^[!-~]+$/.test(text)) return text
  return text.replace(/\p{Cf}/gu, '').normalize('NFKC').trim().replace(/\s+/g, ' ')
}

// 1.23457E+14 or 1,23457E+14: how a spreadsheet shows a long number. The plus sign is required, so a
// short hash such as 5e12345 is not one.
const ROUNDED = /^-?[0-9](?:[.,][0-9]+)?E\+[0-9]{1,3}$/i

// Binary searches in ascending lists of seqs. firstFrom: the index of the first value >= low.
function firstFrom(list, low, seqOf = value => value) {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (seqOf(list[mid]) < low) lo = mid + 1
    else hi = mid
  }
  return lo
}
// Is there a value v with low <= v < high?
const hasBetween = (list, low, high) => {
  const index = firstFrom(list, low)
  return index < list.length && list[index] < high
}

const NONE = {all: [], done: [], open: []}

// The lifecycle notes of one case that can change a check of this case.
function unfinishedNotes(compiled, ruleById, events, notes, checks, ruleStep) {
  const counted = new Map()
  for (const note of notes) if (note.note === 'counted-lifecycle') counted.set(note.id, note)
  const seqOf = new Map()
  const bySteps = new Map()
  for (const {id, step, seq} of events) {
    seqOf.set(id, seq)
    let entry = bySteps.get(step)
    if (entry === undefined) bySteps.set(step, entry = {all: [], done: [], open: []})
    entry.all.push(seq)
    const note = counted.get(id)
    if (note === undefined) entry.done.push(seq)
    else entry.open.push({note, seq})
  }
  const at = step => bySteps.get(step) ?? NONE
  const flagged = new Set()

  if (counted.size) for (const check of checks) {
    if (check.order) continue
    const trigger = seqOf.get(check.trigger)
    const reset = check.reset === null ? -1 : seqOf.get(check.reset)
    // Evidence that is not finished, with no finished event of this step in the same cycle.
    for (const {step, id} of check.evidence)
      if (counted.has(id) && !hasBetween(at(step).done, reset + 1, trigger)) flagged.add(counted.get(id))
    // A reset that began and did not finish before the trigger. A gap already shows it.
    if (!check.missing.length) for (const step of ruleById.get(check.rule).resets) {
      const {open, done} = at(step)
      const last = open[firstFrom(open, trigger, item => item.seq) - 1]
      if (last && !hasBetween(done, last.seq, trigger)) flagged.add(last.note)
    }
  }

  // A reset that was left out counts only through another event of the same step: after it when it
  // had not finished, or anywhere in the same cycle when it was the finish itself.
  for (const note of notes) {
    if (note.note !== 'dropped-lifecycle') continue
    const step = ruleStep(note.step)
    if (step === null) continue
    for (const rule of compiled.rules) {
      if (!rule.resets.includes(step)) continue
      const triggers = at(rule.before).all
      if (!triggers.length) continue
      const index = firstFrom(triggers, note.seq)
      const next = triggers[index] ?? Infinity
      const low = note.lifecycle.toLowerCase() === 'complete' ? (triggers[index - 1] ?? -1) + 1 : note.seq
      if (hasBetween(at(step).all, low, next)) continue
      flagged.add(note)
      break
    }
  }
  return [...flagged].sort((a, b) => a.line - b.line)
}

// The warnings of a validated log and its case reports, or undefined when there are none.
export function findWarnings(log, compiled, cases) {
  const found = new Map()
  const add = (code, example) => {
    let entry = found.get(code)
    if (entry === undefined) found.set(code, entry = {code, count: 0, examples: []})
    entry.count++
    if (entry.examples.length < MAX_EXAMPLES) entry.examples.push(example)
  }
  const located = (stream, line, rest) => line === undefined ? {stream, ...rest} : {stream, line, ...rest}

  // The rule step that a log step stands for: itself, one that only looks different, or null.
  const forms = new Map()
  for (const step of compiled.steps) {
    const form = plainForm(step).toLowerCase()
    if (!forms.has(form)) forms.set(form, step)
  }
  const known = new Map()
  const ruleStep = step => {
    if (compiled.steps.has(step)) return step
    let match = known.get(step)
    if (match === undefined) known.set(step, match = forms.get(plainForm(step).toLowerCase()) ?? null)
    return match
  }

  const lifecycles = new Map()
  for (const note of log.notes ?? []) {
    if (note.note === 'counted-lifecycle' || note.note === 'dropped-lifecycle') {
      const list = lifecycles.get(note.stream)
      if (list === undefined) lifecycles.set(note.stream, [note])
      else list.push(note)
    } else if (ruleStep(note.step) !== null) {
      const {note: code, step, line, stream = null, ...rest} = note
      add(code, {stream, line, step, ...rest})
    }
  }

  const ruleById = new Map(compiled.rules.map(rule => [rule.id, rule]))
  const streams = new Map()
  for (let i = 0; i < log.cases.length; i++) {
    const {stream, events} = log.cases[i]
    const firstLine = () => events.reduce((min, e) => e.line !== undefined && !(e.line >= min) ? e.line : min, undefined)
    // Letter case is not compared here: aB and Ab can be two real ids.
    const form = plainForm(stream)
    if (streams.has(form)) add('similar-case', located(stream, firstLine(), {similarTo: streams.get(form)}))
    else streams.set(form, stream)
    if (log.format === 'csv' && ROUNDED.test(form)) add('rounded-case', located(stream, firstLine()))
    for (const {step, line} of events) {
      const similarTo = ruleStep(step)
      if (similarTo !== null && similarTo !== step) add('similar-step', located(stream, line, {step, similarTo}))
    }
    const notes = lifecycles.get(stream)
    if (notes !== undefined)
      for (const {note, step, line, lifecycle} of unfinishedNotes(compiled, ruleById, events, notes, cases[i].report.checks, ruleStep))
        add('unfinished-step', {stream, line, step, lifecycle, counted: note === 'counted-lifecycle'})
  }
  return found.size ? CODES.filter(code => found.has(code)).map(code => found.get(code)) : undefined
}

// One sentence for the first example, and the lines of the others.
export function warningSentence({code, count, examples}, quote) {
  const [{stream, line, step, similarTo, eventId, firstLine, lifecycle, counted}] = examples
  const place = line === undefined ? '' : ` (line ${line})`
  const text = {
    'similar-step': () => `${quote(step)}${place} looks like the rule step ${quote(similarTo)} but is spelled differently, so it was not counted.`,
    'similar-case': () => `Case ${quote(stream)}${place} looks like case ${quote(similarTo)} but is spelled differently, so the two were checked apart.`,
    'rounded-case': () => `Case ${quote(stream)}${place} looks like a number that a spreadsheet rounded, so one case can hold the events of several.`,
    'repeated-event-id': () => `${quote(step)}${place} repeats the event id ${quote(eventId)} of line ${firstLine}, so an old event can count as a new one. Set the id column to check this.`,
    'unplaced-event': () => `${quote(step)}${place} belongs to no case, so it was not counted.`,
    'other-object-event': () => `${quote(step)}${place} is linked only to other object types, so it was not counted.`,
    'unfinished-step': () => counted
      ? `${quote(step)}${place} has the lifecycle value ${quote(lifecycle)}, not "complete", but it was counted as done.`
      : `${quote(step)}${place} has the lifecycle value ${quote(lifecycle)}, so it was not counted, but it can change the result.`,
  }[code]()
  if (count === 1) return text
  const lines = examples.slice(1).map(e => e.line).filter(value => value !== undefined)
  const where = lines.length ? `: ${lines.length > 1 ? 'lines' : 'line'} ${lines.join(', ')}${count > examples.length ? ' and others' : ''}` : ''
  return `${text} ${count - 1} more like this${where}.`
}
