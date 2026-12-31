'use strict'
// Generates SheetJS (10, 11, 17) and PGlite PostgreSQL (12) corpus fixtures.
// Usage: NODE_PATH=<node_modules> node gen-sheetjs-pglite.cjs <output-dir>
const fs = require('node:fs')
const path = require('node:path')
const XLSX = require('xlsx')
const {PGlite} = require('@electric-sql/pglite')

const outDir = process.argv[2]
if (!outDir) {
  console.error('usage: gen-sheetjs-pglite.cjs <output-dir>')
  process.exit(1)
}
fs.mkdirSync(outDir, {recursive: true})

const SCENARIO_S = [
  ['rel-101', 'review', '2026-03-02T09:00:00Z'],
  ['rel-101', 'publish', '2026-03-02T10:00:00Z'],
  ['rel-102', 'review', '2026-03-02T09:00:00Z'],
  ['rel-102', 'edit', '2026-03-02T09:30:00Z'],
  ['rel-102', 'publish', '2026-03-02T10:00:00Z'],
  ['rel-103', 'publish', '2026-03-02T10:00:00Z'],
  ['rel-104', 'review', '2026-03-02T09:00:00Z'],
  ['rel-104', 'edit', '2026-03-02T09:30:00Z'],
  ['rel-104', 'review', '2026-03-02T09:45:00Z'],
  ['rel-104', 'publish', '2026-03-02T10:00:00Z'],
]

// 10-sheet-blank-rows.csv: ISO text times, a text cell '=SUM(A1:A3)', and three trailing ',,,' rows
{
  const aoa = [
    ['case', 'activity', 'timestamp', 'notes'],
    ...SCENARIO_S.map((r, i) => [...r, i === 0 ? '=SUM(A1:A3)' : 'ok']),
    ['', '', '', ''],
    ['', '', '', ''],
    ['', '', '', ''],
  ]
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  const csv = XLSX.utils.sheet_to_csv(ws, {blankrows: true})
  fs.writeFileSync(path.join(outDir, '10-sheet-blank-rows.csv'), csv.endsWith('\n') ? csv : csv + '\n', 'utf8')
}

// 11-sheet-us-dates.csv: Real Excel serial date cells formatted as mm/dd/yyyy hh:mm
{
  const toExcelSerial = iso => (Date.parse(iso) / 86400000) + 25569
  const ws = XLSX.utils.aoa_to_sheet([['case', 'activity', 'timestamp']])
  SCENARIO_S.forEach((row, idx) => {
    const r = idx + 2
    ws[`A${r}`] = {t: 's', v: row[0]}
    ws[`B${r}`] = {t: 's', v: row[1]}
    ws[`C${r}`] = {t: 'n', v: toExcelSerial(row[2]), z: 'mm/dd/yyyy hh:mm'}
  })
  ws['!ref'] = `A1:C${SCENARIO_S.length + 1}`
  const csv = XLSX.utils.sheet_to_csv(ws)
  fs.writeFileSync(path.join(outDir, '11-sheet-us-dates.csv'), csv.endsWith('\n') ? csv : csv + '\n', 'utf8')
}

// 17-sheet-rounded-ids.csv: False-clear trap (W3) — numeric 15-digit IDs in General format
{
  const ws = XLSX.utils.aoa_to_sheet([
    ['case', 'activity', 'timestamp'],
    [123456700000001, 'review', '2026-03-02T09:00:00Z'],
    [123456700000001, 'publish', '2026-03-02T10:00:00Z'],
    [123456700000002, 'publish', '2026-03-02T10:30:00Z'],
  ])
  const csv = XLSX.utils.sheet_to_csv(ws)
  fs.writeFileSync(path.join(outDir, '17-sheet-rounded-ids.csv'), csv.endsWith('\n') ? csv : csv + '\n', 'utf8')
}

// 12-postgres-copy.csv: PGlite (PostgreSQL 17.4) COPY ... CSV HEADER with timestamptz (+00)
async function generatePostgres() {
  const db = new PGlite()
  await db.exec(`
    SET TIME ZONE 'UTC';
    CREATE TABLE releases (
      "case" TEXT NOT NULL,
      activity TEXT NOT NULL,
      timestamp TIMESTAMPTZ NOT NULL
    );
    INSERT INTO releases ("case", activity, timestamp) VALUES
      ('rel-101', 'review',  '2026-03-02T09:00:00Z'),
      ('rel-101', 'publish', '2026-03-02T10:00:00Z'),
      ('rel-102', 'review',  '2026-03-02T09:00:00Z'),
      ('rel-102', 'edit',    '2026-03-02T09:30:00Z'),
      ('rel-102', 'publish', '2026-03-02T10:00:00Z'),
      ('rel-103', 'publish', '2026-03-02T10:00:00Z'),
      ('rel-104', 'review',  '2026-03-02T09:00:00Z'),
      ('rel-104', 'edit',    '2026-03-02T09:30:00Z'),
      ('rel-104', 'review',  '2026-03-02T09:45:00Z'),
      ('rel-104', 'publish', '2026-03-02T10:00:00Z');
  `)
  const res = await db.query(
    `COPY releases TO '/dev/blob' WITH (FORMAT csv, HEADER true)`
  )
  const text = await res.blob.text()
  fs.writeFileSync(path.join(outDir, '12-postgres-copy.csv'), text, 'utf8')
  await db.close()
}

generatePostgres().catch(err => {
  console.error(err)
  process.exit(1)
})
