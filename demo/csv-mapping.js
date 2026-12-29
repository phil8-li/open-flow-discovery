// Bundled only for the local demo. Use the same quoted header reader as parseCsv.
import {readRecord} from '../src/csv.js'

export function csvMapping(text) {
  const header = readRecord(text, text.charCodeAt(0) === 0xfeff ? 1 : 0, 1, 44)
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
    if (candidates.length === 1) columns[key] = candidates[0]
  }
  return {headers, columns, line: header?.startLine ?? 1}
}
