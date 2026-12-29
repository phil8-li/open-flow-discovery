#!/usr/bin/env node
// Render site/og.png (1200x630) from site/og.svg via headless Chrome and stamp the SVG's SHA-256
// digest into a PNG tEXt chunk so --check verifies freshness without launching a browser.
//   node scripts/build-og.mjs [--chrome /path/to/chrome]   render & stamp site/og.png
//   node scripts/build-og.mjs --check                      exit 0 if site/og.png matches site/og.svg
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {crc32} from 'node:zlib'

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const EXPECTED_WIDTH = 1200
const EXPECTED_HEIGHT = 630
const TEXT_KEYWORD = 'svg-sha256'

const root = resolve(import.meta.dirname, '..')
const svgPath = resolve(root, 'site', 'og.svg')
const pngPath = resolve(root, 'site', 'og.png')

function makeChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0, 0)
  return Buffer.concat([len, body, crc])
}

function parsePng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null
  let offset = 8
  let width = 0
  let height = 0
  let sawIhdr = false
  let sawIend = false
  const chunks = []

  while (offset < buf.length) {
    if (offset + 12 > buf.length) return null
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buf.length) return null
    const recordedCrc = buf.readUInt32BE(dataEnd)
    const computedCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0
    if (recordedCrc !== computedCrc) return null
    const data = buf.subarray(dataStart, dataEnd)
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return null
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      sawIhdr = true
    }
    chunks.push({type, data, raw: buf.subarray(offset, dataEnd + 4)})
    offset = dataEnd + 4
    if (type === 'IEND') {
      sawIend = true
      break
    }
  }
  if (!sawIhdr || !sawIend || offset !== buf.length) return null
  return {width, height, chunks}
}

function readSvgHashFromPng(parsed) {
  for (const chunk of parsed.chunks) {
    if (chunk.type !== 'tEXt') continue
    const nul = chunk.data.indexOf(0)
    if (nul <= 0) continue
    const key = chunk.data.toString('latin1', 0, nul)
    if (key === TEXT_KEYWORD) return chunk.data.toString('latin1', nul + 1)
  }
  return null
}

function stampPng(buf, svgHash) {
  const parsed = parsePng(buf)
  if (parsed === null) throw new Error('rendered PNG is invalid')
  if (parsed.width !== EXPECTED_WIDTH || parsed.height !== EXPECTED_HEIGHT)
    throw new Error(`expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}, got ${parsed.width}x${parsed.height}`)

  const outChunks = [PNG_SIG]
  const stamp = makeChunk('tEXt', Buffer.from(`${TEXT_KEYWORD}\0${svgHash}`, 'latin1'))
  for (const chunk of parsed.chunks) {
    if (chunk.type === 'tEXt') {
      const nul = chunk.data.indexOf(0)
      if (nul > 0 && chunk.data.toString('latin1', 0, nul) === TEXT_KEYWORD) continue
    }
    if (chunk.type === 'IEND') outChunks.push(stamp)
    outChunks.push(chunk.raw)
  }
  return Buffer.concat(outChunks)
}

function findChrome(explicit) {
  if (explicit) return explicit
  if (process.env.CHROME) return process.env.CHROME
  const candidates = [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['--version'], {encoding: 'utf8', timeout: 5000})
    if (!probe.error && probe.status === 0) return cmd
  }
  throw new Error('Chrome not found; pass --chrome /path/to/chrome')
}

const {values} = parseArgs({
  options: {
    chrome: {type: 'string'},
    check: {type: 'boolean'},
  },
  strict: true,
  allowPositionals: false,
})

const svgBytes = readFileSync(svgPath)
const expectedHash = createHash('sha256').update(svgBytes).digest('hex')

if (values.check) {
  if (!existsSync(pngPath)) {
    console.error('site/og.png is missing: run node scripts/build-og.mjs')
    process.exit(1)
  }
  const pngBytes = readFileSync(pngPath)
  const parsed = parsePng(pngBytes)
  if (parsed === null) {
    console.error('site/og.png is not a valid PNG: run node scripts/build-og.mjs')
    process.exit(1)
  }
  if (parsed.width !== EXPECTED_WIDTH || parsed.height !== EXPECTED_HEIGHT) {
    console.error(`site/og.png is ${parsed.width}x${parsed.height}, expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}`)
    process.exit(1)
  }
  const recorded = readSvgHashFromPng(parsed)
  if (recorded !== expectedHash) {
    console.error('site/og.png is stale: run node scripts/build-og.mjs')
    process.exit(1)
  }
  console.log(`site/og.png ok (${parsed.width}x${parsed.height}, sha256:${expectedHash.slice(0, 12)})`)
  process.exit(0)
}

const chrome = findChrome(values.chrome)
const tmpRaw = resolve(root, 'site', `.og-raw-${process.pid}.png`)
const tmpStamped = resolve(root, 'site', `.og-stamped-${process.pid}.png`)
try {
  const args = [
    '--headless',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--window-size=${EXPECTED_WIDTH},${EXPECTED_HEIGHT}`,
    `--screenshot=${tmpRaw}`,
    pathToFileURL(svgPath).href,
  ]
  const res = spawnSync(chrome, args, {encoding: 'utf8', timeout: 30000})
  if (res.error) throw res.error
  if (res.status !== 0 || !existsSync(tmpRaw)) {
    throw new Error(`chrome exited ${res.status}: ${res.stderr}`)
  }
  const stamped = stampPng(readFileSync(tmpRaw), expectedHash)
  writeFileSync(tmpStamped, stamped)
  renameSync(tmpStamped, pngPath)
  console.log(`site/og.png: ${stamped.length} bytes (${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}, sha256:${expectedHash.slice(0, 12)})`)
} finally {
  rmSync(tmpRaw, {force: true})
  rmSync(tmpStamped, {force: true})
}
