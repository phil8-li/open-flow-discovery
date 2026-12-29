// Independent failing tests for scripts/build-og.mjs --check.
// Copies scripts/build-og.mjs and site/og.{svg,png} into a temp directory so missing/stale/
// wrong-size cases are tested without mutating the repository or assuming a tEXt keyword.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {crc32} from 'node:zlib'

const scriptPath = fileURLToPath(new URL('../scripts/build-og.mjs', import.meta.url))
const svgSource = fileURLToPath(new URL('../site/og.svg', import.meta.url))
const pngSource = fileURLToPath(new URL('../site/og.png', import.meta.url))

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0, 0)
  return Buffer.concat([len, body, crc])
}

function makeFakePng(width, height, textEntry) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const chunks = [pngChunk('IHDR', ihdr)]
  if (textEntry) chunks.push(pngChunk('tEXt', Buffer.from(textEntry, 'latin1')))
  chunks.push(pngChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat([sig, ...chunks])
}

function runCheck(cwdScript) {
  return spawnSync(process.execPath, [cwdScript, '--check'], {encoding: 'utf8', timeout: 20000})
}

test('build-og.mjs --check: validates 1200x630 PNG & SVG SHA-256 tEXt chunk without a browser', () => {
  assert(existsSync(scriptPath), 'scripts/build-og.mjs must exist')

  const dir = mkdtempSync(join(tmpdir(), 'ofd-og-check-'))
  try {
    mkdirSync(join(dir, 'scripts'))
    mkdirSync(join(dir, 'site'))
    const tempScript = join(dir, 'scripts', 'build-og.mjs')
    const tempSvg = join(dir, 'site', 'og.svg')
    const tempPng = join(dir, 'site', 'og.png')
    copyFileSync(scriptPath, tempScript)
    copyFileSync(svgSource, tempSvg)

    // 1. Missing og.png -> exit 1
    assert.equal(runCheck(tempScript).status, 1, 'missing og.png must exit 1')

    // 2. Non-PNG / truncated og.png -> exit 1
    writeFileSync(tempPng, Buffer.from('not a png'))
    assert.equal(runCheck(tempScript).status, 1, 'corrupt og.png must exit 1')

    // 3. Unstamped / wrong-size og.png -> exit 1
    const svgHash = createHash('sha256').update(readFileSync(tempSvg)).digest('hex')
    writeFileSync(tempPng, makeFakePng(800, 600, `svg-sha256\0${svgHash}`))
    assert.equal(runCheck(tempScript).status, 1, 'wrong-size og.png must exit 1')

    // 4. Right size, wrong hash -> exit 1
    writeFileSync(tempPng, makeFakePng(1200, 630, `svg-sha256\0${'0'.repeat(64)}`))
    assert.equal(runCheck(tempScript).status, 1, 'stale-hash og.png must exit 1')

    // 5. Real repo PNG check: exits 0 (matching 1200x630 + SVG SHA-256) or 1 (not yet regenerated).
    const real = runCheck(scriptPath)
    assert(real.status === 0 || real.status === 1, `unexpected exit ${real.status}: ${real.stderr}`)
    if (real.status === 0) {
      const pngBytes = readFileSync(pngSource)
      assert.equal(pngBytes.readUInt32BE(16), 1200)
      assert.equal(pngBytes.readUInt32BE(20), 630)
      assert(pngBytes.includes(Buffer.from(svgHash, 'ascii')), 'current og.png must embed SVG SHA-256')
      copyFileSync(pngSource, tempPng)
      assert.equal(runCheck(tempScript).status, 0, 'copied matching og.png must exit 0')
      writeFileSync(tempSvg, readFileSync(tempSvg, 'utf8') + '\n<!-- stale -->\n')
      assert.equal(runCheck(tempScript).status, 1, 'modified og.svg must make --check exit 1')
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
})
