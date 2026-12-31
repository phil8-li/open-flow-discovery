// Deterministic AEO & SEO generator for Open Flow Discovery.
// Updates JSON-LD inside site/index.html and generates index.md, compare/, llms.txt, llms-full.txt, robots.txt, sitemap.xml.
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { parseArgs } from 'node:util'
import entity from './entity.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }

const { name, packageName, owner, url, codeRepository: repo, updatedDate, facts, comparison: compare, compatibility, limitations, install, maturity } = entity
const source = `${repo}/blob/main/`
const image = `${url}og.png`
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const file = (path) => new URL(path, import.meta.url)
const start = '<!-- AEO:JSONLD:START -->'
const end = '<!-- AEO:JSONLD:END -->'

function metadata(comparison = false) {
  const { title, description } = comparison ? compare : entity
  const canonical = comparison ? `${url}compare/` : url
  const ref = (id) => ({ '@id': `${url}#${id}` })
  const breadcrumbs = comparison
    ? [
        { '@type': 'ListItem', position: 1, name, item: url },
        { '@type': 'ListItem', position: 2, name: 'Compare & FAQ', item: canonical },
      ]
    : [{ '@type': 'ListItem', position: 1, name, item: url }]

  const graph = [
    { '@type': 'Person', ...ref('author'), ...owner },
    { '@type': 'WebSite', ...ref('site'), name, url, publisher: ref('author'), inLanguage: 'en' },
    {
      '@type': 'SoftwareApplication',
      ...ref('app'),
      name,
      url,
      description: entity.description,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Linux, macOS, Web Browser',
      softwareVersion: pkg.version,
      author: ref('author'),
      license: `${source}LICENSE`,
      codeRepository: repo,
      image,
    },
    {
      '@type': 'SoftwareSourceCode',
      ...ref('source'),
      name,
      url,
      codeRepository: repo,
      description: entity.description,
      author: ref('author'),
      license: `${source}LICENSE`,
      programmingLanguage: ['JavaScript', 'TypeScript'],
      runtimePlatform: `Node.js ${facts.minNode}, ES Modules (Browser)`,
      version: pkg.version,
      image,
    },
    {
      '@type': 'WebPage',
      '@id': `${canonical}#page`,
      url: canonical,
      name: title,
      description,
      about: ref('source'),
      mainEntity: comparison ? { '@id': `${canonical}#faq` } : ref('app'),
      isPartOf: ref('site'),
      breadcrumb: { '@id': `${canonical}#breadcrumbs` },
      inLanguage: 'en',
      dateModified: updatedDate,
    },
    {
      '@type': 'BreadcrumbList',
      '@id': `${canonical}#breadcrumbs`,
      itemListElement: breadcrumbs,
    },
  ]

  if (comparison) {
    graph.push({
      '@type': 'FAQPage',
      '@id': `${canonical}#faq`,
      isPartOf: { '@id': `${canonical}#page` },
      mainEntity: compare.faq.map(([question, answer]) => ({
        '@type': 'Question',
        name: question,
        acceptedAnswer: { '@type': 'Answer', text: answer },
      })),
    })
  }

  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2).replaceAll('<', '\\u003c')
  return `${start}\n  <script type="application/ld+json">\n${json}\n  </script>\n  ${end}`
}

function homeHTML() {
  const html = readFileSync(file('index.html'), 'utf8')
  const a = html.indexOf(start), b = html.indexOf(end)
  if (a < 0 || b < a || b > html.indexOf('</head>') || a !== html.lastIndexOf(start) || b !== html.lastIndexOf(end)) {
    throw new Error('Expected one ordered pair of AEO:JSONLD markers inside site/index.html <head>')
  }
  return html.slice(0, a) + metadata(false) + html.slice(b + end.length)
}

const byline = owner.alternateName && owner.alternateName !== owner.name ? `${owner.name} (${owner.alternateName})` : owner.name
const summary = `${name} by ${byline} is an open-source, MIT-licensed, zero-dependency JavaScript/ESM library and CLI that checks event prerequisites at each occurrence with revision resets, missing-range uncertainty, crash-safe durable recovery, and flow timing diagnostics.`
const tableRow = (cells) => `| ${cells.map((cell) => cell.replaceAll('|', '\\|')).join(' | ')} |`
const docsList = `- [README and quick start](${repo}#readme)
- [About](${source}docs/ABOUT.md)
- [Architecture and residual risks](${source}docs/ARCHITECTURE.md)
- [Benchmarks](${source}docs/BENCHMARKS.md)
- [Requirements](${source}docs/REQUIREMENTS.md)
- [Migration guide](${source}docs/MIGRATION.md)
- [Testing](${source}docs/TESTING.md)
- [TypeScript declarations](${source}index.d.ts)
- [Snapshot v2 JSON Schema](${source}schema/snapshot-v2.schema.json)
- [Contributor contract (AGENTS.md)](${source}AGENTS.md)
- [MIT License](${source}LICENSE)`

const overview = `# ${name}

> ${summary}

[Home](${url}) · [Interactive Demo](${url}demo/) · [Comparison & FAQ](${url}compare/index.md) · [GitHub](${repo}) · [LLM index](${url}llms.txt)

## ${entity.headline}

${entity.audience}

**Status (${updatedDate}):** ${maturity}
**GitHub Pages URL status:** \`${url}\` is the planned canonical URL pending GitHub Pages enablement by the repository owner.

## Verified install (not published to npm)

\`${packageName}\` sets \`"private": true\` in \`package.json\` to prevent accidental registry publishing. Run locally from GitHub or pack a local tarball:

\`\`\`sh
${install.clone.join('\n')}
\`\`\`

Install into another ESM project from a local tarball:

\`\`\`sh
${install.pack.join('\n')}
\`\`\`

## Minimal working example

\`\`\`js
import { inspect, inspectWindow } from '${packageName}'

const events = ['review', 'publish', 'edit', 'publish'].map(
  (step, seq) => ({ stream: 'demo', id: seq + 1, step, seq }),
)
const policy = {
  scope: 'demo',
  complete: true,
  rules: [{ id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit' }],
}

console.log(inspect(events, policy).checks.map((c) => c.status)) // ['observed', 'gap']

const late = [...events, { stream: 'demo', id: 7, step: 'publish', seq: 6 }]
console.log(inspectWindow(late, policy, { missing: [[4, 5]] }).checks.map((c) => c.status)) // ['observed', 'gap', 'unknown']
\`\`\`

## Key facts & verified benchmarks

- **Tests:** ${facts.tests} Node tests (\`npm test\`)
- **Dependencies:** ${facts.dependencies} runtime dependencies, ${facts.exports} exports on \`.\` and \`./browser\` (zero \`node:*\` imports)
- **Durable 1,000,000-event recovery:** 142 forced restarts produced bit-identical final snapshot SHA-256 (\`4b8e6f731571b393\`), 36,373 B max snapshot, ~5.9 MiB steady heap (Linux x64, Node 22.23.2)
- **Async identity index (FL-13):** 10,000 random non-monotonic IDs in 100 batches with simulated RPC latency held at 2 RPC calls/batch, 0 unknown checks, 763 B final snapshot
- **CLI (\`flow-check\`):** Exit \`0\` complete and observed, \`1\` review needed, \`2\` invalid input or exceeded limit (empty stdout on limit errors)

## Compatibility matrix (verified ${updatedDate})

${tableRow(['Surface', 'Status', 'Verification source'])}
${tableRow(['---', '---', '---'])}
${compatibility.map(tableRow).join('\n')}

## Honest limitations

${limitations.map((item) => `- ${item}`).join('\n')}

## Documentation & source

${docsList}
`

const comparisonMD = `# ${compare.title}

> ${summary}

[Canonical comparison](${url}compare/) · [Home](${url}) · [Overview in Markdown](${url}index.md) · [Interactive Demo](${url}demo/) · [GitHub](${repo})

## ${compare.headline}

${compare.intro}

${tableRow(compare.columns)}
${tableRow(compare.columns.map(() => '---'))}
${compare.rows.map(tableRow).join('\n')}

${compare.note}

${compare.fit.map(([heading, text]) => `## ${heading}\n\n${text}`).join('\n\n')}

## Frequently asked questions

${compare.faq.map(([question, answer]) => `### ${question}\n\n${answer}`).join('\n\n')}

[LLM index](${url}llms.txt) · [Complete single-file docs](${url}llms-full.txt) · [Architecture](${source}docs/ARCHITECTURE.md)
`

const llms = `# ${name}

> ${summary}

Version ${pkg.version} · ${facts.tests} Node tests · ${facts.dependencies} runtime dependencies · MIT License · Author: ${owner.name} (${owner.url}). Not published to npm (\`"private": true\`).

Note on GitHub Pages: canonical URLs below target \`${url}\` (pending GitHub Pages enablement; all docs and the \`demo/\` replay also run locally from the repository checkout).

## Start here (planned Pages URLs — pending GitHub Pages enablement)

- [Overview in Markdown](${url}index.md) *(pending GitHub Pages enablement)*: problem solved, verified tarball install, minimal ESM example, benchmarks, compatibility, and limitations.
- [Comparison & FAQ in Markdown](${url}compare/index.md) *(pending GitHub Pages enablement)*: honest comparison vs. pm4js, XState, and json-rules-engine plus ${compare.faq.length} Q&As.
- [Complete single-file docs](${url}llms-full.txt) *(pending GitHub Pages enablement)*: combined Markdown bundle of overview and comparison/FAQ.
- [Interactive Flow Replay demo](${url}demo/) *(pending GitHub Pages enablement; local source in \`demo/\`)*: browser-only 4-tab replay (Timeline, Rule change, Waiting and rework, Recovery).

## Verified install (from GitHub source / local tarball)

\`\`\`sh
${install.clone.slice(0, 3).join('\n')}
${install.pack.join('\n')}
\`\`\`

## Documentation & source

${docsList}
`

const llmsFull = `# ${name} — Complete Documentation

> Single-file Markdown bundle combining index.md and compare/index.md for AI answer engines and coding agents.

- **Planned canonical website (pending GitHub Pages enablement):** ${url}
- **LLM index:** ${url}llms.txt
- **Source repository (MIT):** ${repo}
- **Author:** ${owner.name} (${owner.url})
- **Package version:** ${pkg.version} (private: true, not on npm)
- **Last updated:** ${updatedDate}

---

${overview.trimEnd()}

---

${comparisonMD.trimEnd()}
`

function comparisonHTML() {
  const title = escape(compare.title), description = escape(compare.description)
  const alt = 'Sequence rail showing review, publish observed, edit reset, publish gap, missing sequence range 4 to 5, and publish unknown in Open Flow Discovery'
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#fafaf9" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0f1115" media="(prefers-color-scheme: dark)">
  <link rel="canonical" href="${url}compare/">
  <link rel="alternate" type="text/markdown" href="./index.md">
  <link rel="icon" href="../favicon.ico" sizes="any">
  <link rel="icon" type="image/svg+xml" href="../favicon.svg">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${escape(name)}">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${url}compare/">
  <meta property="og:image" content="${image}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${alt}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:image" content="${image}">
  <meta name="twitter:image:alt" content="${alt}">
  <script>try{var t=localStorage.getItem('ofd-theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t;}catch{}</script>
  <link rel="stylesheet" href="../styles.css">
  ${metadata(true)}
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<main class="wrap comparison" id="main" tabindex="-1">
  <nav class="crumb-nav" aria-label="Breadcrumb">
    <a href="../">&larr; ${escape(name)}</a>
    <a href="../demo/">Interactive replay</a>
    <a href="./index.md">Markdown</a>
    <a href="${repo}">GitHub</a>
  </nav>
  <header>
    <h1>${escape(compare.headline)}</h1>
    <p>${escape(compare.intro)}</p>
  </header>
  <div class="matrix">
    <table aria-label="Event verification approaches compared">
      <thead><tr>${compare.columns.map((col) => `<th scope="col">${escape(col)}</th>`).join('')}</tr></thead>
      <tbody>
${compare.rows.map(([label, ...cells]) => `        <tr><th scope="row">${escape(label)}</th>${cells.map((cell, i) => `<td><span aria-hidden="true">${escape(compare.columns[i + 1])}</span>${escape(cell)}</td>`).join('')}</tr>`).join('\n')}
      </tbody>
    </table>
  </div>
  <p class="caveat">${escape(compare.note)}</p>
  <div class="choice">
${compare.fit.map(([heading, body]) => `    <section><h2>${escape(heading)}</h2><p>${escape(body)}</p></section>`).join('\n')}
  </div>
  <section id="faq" aria-labelledby="faq-heading">
    <h2 id="faq-heading">Frequently asked questions</h2>
${compare.faq.map(([question, answer]) => `    <article><h3>${escape(question)}</h3><p>${escape(answer)}</p></article>`).join('\n')}
  </section>
  <div class="cta-row">
    <a class="btn btn-primary" href="../demo/">Open Flow Replay</a>
    <a class="btn btn-secondary" href="../">Back to overview</a>
    <a class="btn btn-secondary" href="${source}docs/ARCHITECTURE.md">Read Architecture</a>
  </div>
</main>
<footer class="site-footer">
  <div class="wrap footer-inner">
    <p>${escape(name)} v${escape(pkg.version)} · MIT License · By <a href="${escape(owner.url)}">${escape(owner.name)}</a> · Updated ${updatedDate}</p>
    <nav class="footer-links" aria-label="References">
      <a href="../index.md">Overview Markdown</a>
      <a href="./index.md">Comparison Markdown</a>
      <a href="../llms.txt">llms.txt</a>
      <a href="../llms-full.txt">llms-full.txt</a>
      <a href="${source}LICENSE">MIT License</a>
    </nav>
  </div>
</footer>
</body>
</html>
`
}

const agents = [
  '*', 'Googlebot', 'Google-Extended', 'OAI-SearchBot', 'GPTBot', 'ChatGPT-User',
  'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User',
  'Applebot', 'Applebot-Extended', 'bingbot',
]
const robots = agents.map((agent) => `User-agent: ${agent}\nAllow: /\n\n`).join('') + `Sitemap: ${url}sitemap.xml\n`
const sitemapPages = ['', 'compare/', 'demo/', 'index.md', 'compare/index.md', 'llms.txt', 'llms-full.txt']
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapPages.map((path) => `  <url><loc>${escape(url + path)}</loc><lastmod>${updatedDate}</lastmod></url>`).join('\n')}
</urlset>
`

export function generatedPages() {
  return {
    'index.html': homeHTML(),
    'index.md': overview,
    'llms.txt': llms,
    'llms-full.txt': llmsFull,
    'compare/index.html': comparisonHTML(),
    'compare/index.md': comparisonMD,
    'robots.txt': robots,
    'sitemap.xml': sitemap,
  }
}

if (realpathSync(process.argv[1] || '.') === import.meta.filename) {
  const { values } = parseArgs({ options: { check: { type: 'boolean' } } })
  for (const [path, body] of Object.entries(generatedPages())) {
    const target = file(path)
    if (existsSync(target) && readFileSync(target, 'utf8') === body) continue
    if (values.check) {
      console.error(`Stale or missing site/${path}; run node site/aeo-gen.mjs`)
      process.exitCode = 1
    } else {
      mkdirSync(new URL('.', target), { recursive: true })
      writeFileSync(target, body)
      console.log(`Updated site/${path}`)
    }
  }
  if (values.check && !process.exitCode) console.log('Generated pages and JSON-LD are current.')
}
