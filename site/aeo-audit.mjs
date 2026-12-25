// Source-truth SEO & AEO audit for Open Flow Discovery.
// Supports --base-url http://127.0.0.1:<port>/ to verify staged/deployed responses without JS.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { generatedPages } from './aeo-gen.mjs'
import { stageDemoHtml } from './stage.mjs'
import entity from './entity.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }

const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } })
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const { url, facts, name, packageName, codeRepository: repo, comparison } = entity
const pages = generatedPages()
const home = pages['index.html']
const compare = pages['compare/index.html']
const route = (path) => path.replace(/index\.html$/, '')
const readme = read('../README.md')

// 1. Verify generated mirrors match deterministic source.
for (const [path, expected] of Object.entries(pages)) {
  assert.equal(read(path), expected, `${path} is stale; run node site/aeo-gen.mjs`)
}

// 2. Verify package.json source-of-truth parity.
assert.equal(pkg.name, packageName)
assert.equal(pkg.version, entity.version)
assert.equal(pkg.private, true, 'package.json must stay private: true')
assert.equal(pkg.license, 'MIT')
assert.equal(Object.keys(pkg.dependencies ?? {}).length, facts.dependencies)
assert.equal(pkg.engines.node, facts.minNode)
assert.ok(!pkg.files.includes('site'), 'site/ must stay outside package.json files')
assert.equal(new Date(entity.updatedDate).toISOString().slice(0, 10), entity.updatedDate)
assert.ok(entity.updatedDate <= new Date().toISOString().slice(0, 10), 'Future lastmod')

// 3. Verify zero invented npm registry install commands.
for (const [path, body] of Object.entries(pages)) {
  assert.doesNotMatch(body, /npm\s+(?:i|install)\s+open-flow-discovery(?:\s|$|@)/i, `${path} must not imply npm registry install`)
}

function text(html) {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replaceAll('&larr;', '←')
    .replace(/\s+/g, ' ')
    .trim()
}

function checkPage(html, path, expected) {
  const canonical = url + path
  function only(regex, label) {
    const matches = [...html.matchAll(regex)]
    assert.equal(matches.length, 1, `${canonical}: expected one ${label}`)
    return matches[0][1]
  }
  function tag(selector, key, value, attr) {
    const tags = [...html.matchAll(new RegExp(`<${selector}\\b[^>]*>`, 'gi'))]
      .filter(([t]) => t.includes(`${key}="${value}"`))
    assert.equal(tags.length, 1, `${canonical}: expected one ${value}`)
    const content = tags[0][0].match(new RegExp(`\\b${attr}="([^"]+)"`))?.[1]
    assert.ok(content, `${canonical}: ${value} missing ${attr}`)
    return text(content)
  }
  const meta = (key) => tag('meta', key.startsWith('og:') ? 'property' : 'name', key, 'content')
  assert.match(html, /<html\b[^>]*\blang="en"/)
  assert.equal(text(only(/<title>(.*?)<\/title>/gs, 'title')), expected.title)
  assert.equal(text(only(/<h1\b[^>]*>(.*?)<\/h1>/gs, 'heading')), expected.headline)
  assert.equal(meta('description'), expected.description)
  assert.notEqual(expected.title, expected.description)
  assert.equal(tag('link', 'rel', 'canonical', 'href'), canonical)
  assert.equal(new URL(tag('link', 'type', 'text/markdown', 'href'), canonical).href, canonical + 'index.md')
  assert.equal(meta('og:url'), canonical)
  assert.equal(meta('og:title'), expected.title)
  assert.equal(meta('og:image:width'), '1200')
  assert.equal(meta('og:image:height'), '630')
  assert.equal(meta('twitter:card'), 'summary_large_image')
  for (const protocol of ['og', 'twitter']) {
    assert.equal(meta(`${protocol}:image`), url + 'og.png')
    assert.ok(meta(`${protocol}:description`).length > 0)
  }
  assert.doesNotMatch(html, /<meta\b[^>]*\b(?:noindex|nofollow)\b/i)

  const data = JSON.parse(only(/<script type="application\/ld\+json">(.*?)<\/script>/gs, 'JSON-LD graph'))
  assert.equal(data['@context'], 'https://schema.org')
  assert.doesNotMatch(JSON.stringify(data), /"(?:aggregateRating|ratingValue|review|offers)":/)
  const nodes = Object.fromEntries(data['@graph'].map((node) => [node['@type'], node]))
  assert.equal(nodes.Person.name, entity.owner.name)
  assert.equal(nodes.Person.url, entity.owner.url)
  assert.equal(nodes.WebSite.url, url)
  assert.equal(nodes.SoftwareApplication.softwareVersion, pkg.version)
  assert.equal(nodes.SoftwareSourceCode.codeRepository, repo)
  assert.equal(nodes.SoftwareSourceCode.version, pkg.version)
  assert.equal(nodes.WebPage.url, canonical)
  assert.equal(nodes.WebPage.name, expected.title)
  assert.equal(nodes.WebPage.description, expected.description)
  assert.ok(nodes.BreadcrumbList && nodes.BreadcrumbList.itemListElement.length >= 1)
  assert.equal(Boolean(nodes.FAQPage), path === 'compare/')
  return nodes
}

checkPage(home, '', entity)
const { FAQPage } = checkPage(compare, 'compare/', comparison)

// 3b. Verify staged demo/index.html metadata, JSON-LD, and real favicons.
const stagedDemo = stageDemoHtml(read('../demo/index.html'))
function checkStagedDemo(html) {
  const canonical = `${url}demo/`
  function only(regex, label) {
    const matches = [...html.matchAll(regex)]
    assert.equal(matches.length, 1, `${canonical}: expected one ${label}`)
    return matches[0][1]
  }
  function tag(selector, key, value, attr) {
    const tags = [...html.matchAll(new RegExp(`<${selector}\\b[^>]*>`, 'gi'))]
      .filter(([t]) => t.includes(`${key}="${value}"`))
    assert.equal(tags.length, 1, `${canonical}: expected one ${value}`)
    const content = tags[0][0].match(new RegExp(`\\b${attr}="([^"]+)"`))?.[1]
    assert.ok(content, `${canonical}: ${value} missing ${attr}`)
    return text(content)
  }
  const meta = (key) => tag('meta', key.startsWith('og:') ? 'property' : 'name', key, 'content')
  const title = text(only(/<title>(.*?)<\/title>/gs, 'title'))
  const description = meta('description')
  assert.ok(title.length > 0 && description.length > 0 && title !== description, `${canonical}: title and description must be present and distinct`)
  assert.equal(tag('link', 'rel', 'canonical', 'href'), canonical)
  assert.doesNotMatch(html, /href="data:,"/, `${canonical}: must not keep data:, placeholder favicon`)
  assert.ok(html.includes('href="../favicon.svg"'), `${canonical}: missing ../favicon.svg`)
  assert.ok(html.includes('href="../favicon.ico"'), `${canonical}: missing ../favicon.ico`)
  assert.equal(meta('og:url'), canonical)
  assert.equal(meta('og:title'), title)
  assert.equal(meta('og:description'), description)
  assert.equal(meta('og:image'), url + 'og.png')
  assert.equal(meta('og:image:width'), '1200')
  assert.equal(meta('og:image:height'), '630')
  assert.equal(meta('twitter:card'), 'summary_large_image')
  assert.equal(meta('twitter:title'), title)
  assert.equal(meta('twitter:description'), description)
  assert.equal(meta('twitter:image'), url + 'og.png')
  assert.doesNotMatch(html, /<meta\b[^>]*\b(?:noindex|nofollow)\b/i)

  const data = JSON.parse(only(/<script type="application\/ld\+json">(.*?)<\/script>/gs, 'JSON-LD graph'))
  assert.equal(data['@context'], 'https://schema.org')
  assert.doesNotMatch(JSON.stringify(data), /"(?:aggregateRating|ratingValue|review|offers)":/)
  const nodes = Object.fromEntries(data['@graph'].map((node) => [node['@type'], node]))
  assert.equal(nodes.WebPage.url, canonical)
  assert.equal(nodes.WebPage.name, title)
  assert.equal(nodes.WebPage.description, description)
  assert.equal(nodes.BreadcrumbList.itemListElement.length, 2)
}
checkStagedDemo(stagedDemo)

// 4. Verify visible FAQ DOM parity with JSON-LD FAQPage and Markdown mirror.
const visibleFaq = [...compare.matchAll(/<article><h3>(.*?)<\/h3><p>(.*?)<\/p><\/article>/gs)]
  .map(([, q, a]) => [text(q), text(a)])
assert.ok(visibleFaq.length >= 8, 'Expected at least 8 priority AEO Q&As')
assert.deepEqual(visibleFaq, comparison.faq)
assert.deepEqual(
  FAQPage.mainEntity,
  visibleFaq.map(([question, answer]) => ({
    '@type': 'Question',
    name: question,
    acceptedAnswer: { '@type': 'Answer', text: answer },
  })),
)
for (const [question, answer] of visibleFaq) {
  assert.ok(pages['compare/index.md'].includes(`### ${question}\n\n${answer}`))
}

// 5. Verify hero opening introduces core entity cleanly.
const mainText = text(home.match(/<main\b[^>]*>(.*?)<\/main>/s)[1])
const opening = mainText.split(' ').slice(0, 80).join(' ')
for (const term of [name, entity.owner.alternateName, 'MIT', 'ESM', 'CLI']) {
  assert.ok(opening.includes(term), `Home introduction missing ${term}`)
}
assert.ok(mainText.includes(`${facts.tests} Passing Node tests`))
assert.ok(mainText.includes(`${facts.dependencies} Runtime dependencies`))
assert.ok(readme.startsWith(`# ${name}\n`))
assert.ok(readme.includes(`${packageName}-${pkg.version}.tgz`))

// 6. Verify robots.txt 14 search & AI crawlers and sitemap parity.
const robots = pages['robots.txt']
for (const agent of [
  '*', 'Googlebot', 'Google-Extended', 'OAI-SearchBot', 'GPTBot', 'ChatGPT-User',
  'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User',
  'Applebot', 'Applebot-Extended', 'bingbot',
]) {
  assert.ok(robots.includes(`User-agent: ${agent}\nAllow: /\n`), `Missing allow rule for ${agent}`)
}
assert.ok(robots.includes(`Sitemap: ${url}sitemap.xml`))

const locations = [...pages['sitemap.xml'].matchAll(/<loc>(.*?)<\/loc><lastmod>(.*?)<\/lastmod>/g)]
const expectedLocs = ['', 'compare/', 'demo/', 'index.md', 'compare/index.md', 'llms.txt', 'llms-full.txt']
  .map((p) => url + p)
  .sort()
assert.deepEqual(locations.map(([, loc]) => loc).sort(), expectedLocs)
for (const [, , date] of locations) assert.equal(date, entity.updatedDate)

console.log(`SEO/AEO passed: ${locations.length} sitemap URLs, ${visibleFaq.length} matching FAQs, source facts and static content.`)

if (values['base-url'] !== undefined) {
  const base = new URL(values['base-url'].replace(/\/*$/, '/'))
  assert.ok(['http:', 'https:'].includes(base.protocol) && !base.search && !base.hash, 'Use an HTTP(S) directory URL')
  const targets = [...Object.keys(pages), 'demo/index.html', 'og.png', 'favicon.ico']
  for (const path of targets) {
    const target = new URL(route(path), base)
    const response = await fetch(target, { signal: AbortSignal.timeout(15000), redirect: 'error' })
    assert.equal(response.status, 200, `${target} returned HTTP ${response.status}`)
    assert.doesNotMatch(response.headers.get('x-robots-tag') || '', /noindex/i)
    if (path === 'og.png' || path === 'favicon.ico') {
      assert.ok((await response.arrayBuffer()).byteLength > 0)
    } else if (path === 'demo/index.html') {
      assert.equal(await response.text(), stagedDemo, `Content at ${target} differs from staged demo HTML`)
    } else if (pages[path] !== undefined) {
      assert.equal(await response.text(), pages[path], `Content at ${target} differs from checked source`)
    }
    console.log(`HTTP 200 ${target}`)
  }
}
