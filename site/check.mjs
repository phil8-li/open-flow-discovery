// Static gate for the Open Flow Discovery landing page & staged artifact.
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { files, siteFiles, source, stageDemoHtml } from './stage.mjs'
import entity from './entity.json' with { type: 'json' }

const read = (name) => readFileSync(source(name), 'utf8')
const css = read('styles.css')
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// 1. CSS hygiene: zero raw hex outside token declarations, zero 100vh/100vw, zero transition: all, zero @import.
const cssWithoutTokens = css
  .replace(/:root\s*\{[^}]*\}/g, '')
  .replace(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{[^}]*\}\s*\}/g, '')
  .replace(/\[data-theme="dark"\]\s*\{[^}]*\}/g, '')
assert.doesNotMatch(cssWithoutTokens, /#[0-9a-f]{3,8}\b/i, 'Raw hex color found outside token declarations in site/styles.css')
assert.doesNotMatch(css, /100v[wh]|transition:\s*all\b|@import/i, 'Disallowed CSS pattern in site/styles.css')

// 2. Package.json hygiene.
assert.equal(pkg.private, true)
assert.ok(!pkg.files.includes('site'))

// 3. Verify og.png is valid 1200x630 PNG and favicon.ico/svg exist.
const png = readFileSync(source('og.png'))
assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'site/og.png is not a valid PNG')
assert.equal(png.readUInt32BE(16), 1200, 'site/og.png width must be 1200')
assert.equal(png.readUInt32BE(20), 630, 'site/og.png height must be 630')

const ico = readFileSync(source('favicon.ico'))
assert.ok(ico.length > 22 && ico.readUInt16LE(0) === 0 && ico.readUInt16LE(2) === 1, 'site/favicon.ico must be a valid ICO')

// 4. Leak scan, HTML structural checks, and link resolution.
const base = entity.url
const allowedExternalOrigins = new Set(['https://github.com', 'https://www.haoyangli.com'])
let bytes = 0
for (const file of files) {
  bytes += statSync(source(file)).size
  if (/\.(png|ico|woff2|jpg)$/.test(file)) continue
  const raw = file === 'demo/index.html' ? stageDemoHtml(read(file)) : read(file)
  assert.doesNotMatch(
    raw,
    /(?:\/home\/|\/Users\/|file:\/\/|localhost:|127\.0\.0\.1|@users\.noreply|\bgo\/|\w+\.corp\.|BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[\w]{30,})/i,
    `Forbidden leak pattern in ${file}`,
  )
  if (file === 'demo/index.html') {
    assert.match(raw, /rel="canonical"/, 'Missing canonical in staged demo/index.html')
    assert.doesNotMatch(raw, /href="data:,"/, 'Staged demo/index.html still has data:, favicon')
    assert.ok(raw.includes('href="../favicon.svg"') && raw.includes('href="../favicon.ico"'), 'Staged demo/index.html missing real favicons')
    continue
  }
  if (!siteFiles.includes(file) || !file.endsWith('.html')) continue

  const ids = [...raw.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(ids.length, new Set(ids).size, `Duplicate id in ${file}`)
  for (const element of ['title', 'main', 'h1']) {
    assert.equal(raw.match(new RegExp(`<${element}\\b`, 'g'))?.length, 1, `Expected single <${element}> in ${file}`)
  }
  assert.match(raw, /rel="canonical"/, `Missing canonical in ${file}`)
  assert.doesNotMatch(raw, /<(div|span)\b[^>]*\baria-label=/, `Disallowed aria-label on generic div/span in ${file}`)

  let prev = 0
  for (const [, level] of raw.matchAll(/<h([1-6])\b/g)) {
    assert.ok(+level <= prev + 1, `Skipped heading level in ${file} (h${prev} -> h${level})`)
    prev = +level
  }

  for (const [, attr, href] of raw.matchAll(/\s(href|src)="([^"]+)"/g)) {
    const resolved = new URL(href, base + file)
    if (resolved.origin !== new URL(base).origin) {
      assert.ok(attr === 'href' && allowedExternalOrigins.has(resolved.origin), `Unexpected external ${attr} in ${file}: ${href}`)
      continue
    }
    assert.ok(resolved.href.startsWith(base), `Out-of-scope URL in ${file}: ${href}`)
    const rel = resolved.pathname.slice(new URL(base).pathname.length).replace(/(^|\/)$/, '$1index.html')
    assert.ok(files.includes(rel), `Missing staged target ${rel} referenced from ${file} (${href})`)
    if (resolved.hash) {
      assert.ok(read(rel).includes(`id="${resolved.hash.slice(1)}"`), `Missing fragment ${resolved.hash} in ${rel}`)
    }
  }
}

assert.ok(bytes < 700 * 1024, `Staged site exceeds 700 KiB budget (${bytes} bytes)`)
console.log(`Static checks passed · ${files.length} files · ${bytes} bytes · og.png 1200x630 verified`)
