// Bundled only for the local demo. Use the same quoted header reader as parseCsv, and the JSON reader
// of the CLI, which refuses a repeated key.
import {otherDelimiter, readRecord} from '../src/csv.js'
export {parseStrictJson} from '../src/json-lines.js'

// Columns such as Customer ID or line_id identify something other than a case. As the case they would
// mix or split cases, so next to a column called Order the person has to choose.
const NOT_A_CASE = new Set(['customer', 'client', 'user', 'actor', 'employee', 'resource', 'vendor', 'supplier', 'product',
  'item', 'account', 'row', 'line', 'record', 'log', 'entry', 'message', 'activity', 'step'])
const namesNoCase = name => {
  const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[ .,_:-]+/).filter(Boolean)
  return NOT_A_CASE.has(words.at(-2))
}

// Without a separator, the comma is used, or the one that a header of a single cell holds. The page
// shows it as a choice.
export function csvMapping(text, separator) {
  const read = delimiter => readRecord(text, text.charCodeAt(0) === 0xfeff ? 1 : 0, 1, delimiter.charCodeAt(0))
  let delimiter = separator ?? ','
  let header = read(delimiter)
  const other = separator === undefined && header ? otherDelimiter(header.fields, delimiter) : undefined
  if (other) header = read(delimiter = other.delimiter)
  const headers = header?.fields.map(name => name.trim()) ?? []
  const names = headers.map(name => name.toLowerCase().replace(/[ .,_:-]/g, ''))
  const columns = {}
  const choices = {
    case: ['case', 'caseid', 'caseconceptname', 'order', 'orderid', 'ticket', 'ticketid', 'stream'],
    activity: ['activity', 'step', 'event', 'action', 'conceptname'],
    timestamp: ['timestamp', 'time', 'timetimestamp', 'date', 'when', 'datetime'],
  }
  for (const [key, aliases] of Object.entries(choices)) {
    const exact = headers.filter(name => name.toLowerCase() === key)
    const known = headers.filter((_, i) => aliases.includes(names[i]))
    // Order can be a position: a named case column or the id column of something else comes first.
    const named = key === 'case' && names.includes('order')
      ? headers.filter((_, i) => aliases.includes(names[i]) && /id$|^caseconceptname$/.test(names[i])) : []
    const ids = key === 'case' && !named.length && names.includes('order')
      ? headers.filter((name, i) => names[i] !== 'eventid' && (/[ .,_:-]id$/i.test(name) || /(?:Id|ID)$/.test(name)))
      : []
    const candidates = [exact, named, ids, known].find(list => list.length) ?? []
    if (candidates.length === 1 && !(candidates === ids && namesNoCase(ids[0]))) columns[key] = candidates[0]
  }
  return {headers, columns, delimiter, line: header?.startLine ?? 1}
}
