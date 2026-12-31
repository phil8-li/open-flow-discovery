#!/usr/bin/env node
// Install the packed tarball into a clean temporary ESM project, outside the repository, and run
// from there: the packed file audit, the README example, the CLI, the schema export and a strict
// NodeNext TypeScript check. Removes its temporary directory unless --keep is given.
//
//   node scripts/consumer-check.mjs --typescript 5.8.3      (installs that TypeScript; CI)
//   node scripts/consumer-check.mjs --tsc /path/to/bin/tsc  (uses a local compiler; offline)
//   add --tarball file.tgz to check an existing tarball instead of packing.
import {parseArgs} from 'node:util'
import {execFileSync, spawnSync} from 'node:child_process'
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, posix, relative, resolve} from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const {values} = parseArgs({options: {tarball: {type: 'string'}, tsc: {type: 'string'},
  typescript: {type: 'string'}, keep: {type: 'boolean'}}})
if (!values.tsc && !values.typescript) throw new Error('pass --tsc <path> or --typescript <version>')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const EXPECTED_FILES = ['CHANGELOG.md', 'LICENSE', 'README.md', 'browser.d.ts', 'browser.js', 'cli.js',
  'docs/ABOUT.md', 'docs/ARCHITECTURE.md', 'docs/BENCHMARKS.md', 'docs/MIGRATION.md',
  'docs/REQUIREMENTS.md', 'docs/ROADMAP.md', 'docs/TESTING.md', 'example.json', 'example.mjs', 'examples/release-log.csv',
  'file-store.d.ts', 'file-store.js', 'index.d.ts', 'index.js', 'package.json',
  'schema/snapshot-v1.schema.json', 'schema/snapshot-v2.schema.json', 'src/backfill.js', 'src/cli-core.js', 'src/compact.js',
  'src/csv.js', 'src/durable.js', 'src/encode.js', 'src/engine.js', 'src/errors.js', 'src/explain.js', 'src/file-store.js',
  'src/history.js', 'src/identity.js', 'src/input.js', 'src/inspect.js', 'src/json-lines.js', 'src/limits.js', 'src/log.js',
  'src/ocel.js', 'src/policies.js', 'src/presets.js', 'src/process.js', 'src/ranges.js', 'src/sha256.js',
  'src/snapshot.js', 'src/stream.js', 'src/time.js', 'src/warnings.js', 'src/window.js', 'src/xes.js', 'stream-cli.js', 'stream.d.ts',
  'stream.js']
// Absolute paths, file URLs and private hosts must not ship.
const FORBIDDEN = [/\/Users\//, /\/home\//, /[A-Z]:\\/, /file:\/\//, /airlock/i, /corp\.google/i, /googleplex/i]

function run(command, args, cwd, expectedStatus, input) {
  const result = spawnSync(command, args, {cwd, input, encoding: 'utf8', timeout: 120000})
  if (result.error) throw result.error
  if (result.status !== expectedStatus) {
    process.stderr.write(result.stdout + result.stderr)
    throw new Error(`${relative(cwd, command) || command} exited ${result.status}, expected ${expectedStatus}`)
  }
  return result.stdout
}

const walk = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? walk(path) : [path]
})

const work = mkdtempSync(join(tmpdir(), 'ofd-consumer-'))
try {
  let tarball = values.tarball ? resolve(values.tarball) : undefined
  if (!tarball) {
    const packed = execFileSync(npm, ['pack', '--json', '--pack-destination', work], {cwd: repo, encoding: 'utf8'})
    tarball = join(work, JSON.parse(packed)[0].filename)
  }
  const app = join(work, 'app')
  mkdirSync(app)
  writeFileSync(join(app, 'package.json'), JSON.stringify({name: 'consumer', private: true, type: 'module'}))
  const deps = [tarball, ...(values.typescript ? [`typescript@${values.typescript}`] : [])]
  execFileSync(npm, ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...deps], {cwd: app, stdio: 'inherit'})

  // 1. Packed file audit.
  const installed = join(app, 'node_modules', 'open-flow-discovery')
  const files = walk(installed).map(p => relative(installed, p).split('\\').join('/')).sort()
  if (JSON.stringify(files) !== JSON.stringify(EXPECTED_FILES))
    throw new Error(`unexpected packed files: ${JSON.stringify(files)}`)
  for (const file of files) {
    const text = readFileSync(join(installed, file), 'utf8')
    for (const pattern of FORBIDDEN) if (pattern.test(text)) throw new Error(`${file} matches ${pattern}`)
    if (file.endsWith('.js'))
      for (const [, specifier] of text.matchAll(/\bfrom\s+'([^']+)'/g))
        if (!specifier.startsWith('./') && !specifier.startsWith('node:')) throw new Error(`${file} imports ${specifier}`)
  }
  // Every relative Markdown link must resolve inside the installed package, heading included.
  const anchors = text => new Set([...text.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
    title.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-')))
  let links = 0
  for (const file of files.filter(name => name.endsWith('.md'))) {
    const text = readFileSync(join(installed, file), 'utf8').replace(/^~~~[^]*?^~~~$/gm, '')
    for (const [, link] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https:\/\//.test(link)) continue
      const [path, anchor] = link.split('#')
      const target = path === '' ? file : posix.join(posix.dirname(file), path)
      if (!files.includes(target)) throw new Error(`${file} links to ${link}, which is not packed`)
      if (anchor && !anchors(readFileSync(join(installed, target), 'utf8')).has(anchor)) throw new Error(`${file} links to missing heading ${link}`)
      links++
    }
  }
  console.log(`packed files ok: ${files.length}, relative links ok: ${links}`)

  // 2. The README examples, imported by package name. The first runs verbatim in an empty
  // directory (no package.json) and its stdout must match the following ~~~text block.
  const readme = readFileSync(join(repo, 'README.md'), 'utf8')
  const jsMatches = [...readme.matchAll(/^~~~js\n((?:(?!^~~~$)[\s\S])*)^~~~$/gm)]
  const firstMatch = /^~~~js\n((?:(?!^~~~$)[\s\S])*)^~~~\n+^~~~text\n((?:(?!^~~~$)[\s\S])*)^~~~$/m.exec(readme)
  if (!firstMatch || !jsMatches.length || firstMatch.index !== jsMatches[0].index)
    throw new Error('README has no first ~~~js example followed immediately by ~~~text output')
  const fresh = join(work, 'fresh')
  mkdirSync(fresh)
  execFileSync(npm, ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball], {cwd: fresh, stdio: 'inherit'})
  writeFileSync(join(fresh, 'first.mjs'), firstMatch[1])
  const firstOut = run(process.execPath, ['first.mjs'], fresh, 0)
  if (firstOut !== firstMatch[2])
    throw new Error(`first README example output mismatch:\nactual:   ${JSON.stringify(firstOut)}\nexpected: ${JSON.stringify(firstMatch[2])}`)
  console.log('first README example ok (empty directory)')
  const snippet = jsMatches[1]?.[1]
  if (!snippet) throw new Error('README has no second ~~~js example')
  writeFileSync(join(app, 'smoke.mjs'), snippet)
  process.stdout.write(run(process.execPath, ['smoke.mjs'], app, 0))

  // 3. The installed CLI: the sample exits 1 (review); invalid input exits 2.
  const cli = join(installed, 'cli.js')
  const command = readme.match(/^node (.+ --format csv .+) < (.+)$/m)
  if (!command) throw new Error('Missing README CSV command')
  const csv = readFileSync(join(fresh, command[2]))
  const checked = JSON.parse(run(process.execPath, command[1].split(' '), fresh, 1, csv))
  const finding = checked.explanation.cases[1].checks[0]
  if (finding.trigger.line !== 6 || finding.recorded !== 'gap') throw new Error('Unexpected CSV finding')
  for (let lines = 1; lines <= 10; lines++) {
    const shifted = JSON.parse(run(process.execPath, command[1].split(' '), fresh, 1, '\n'.repeat(lines) + csv))
    if (shifted.explanation.cases[1].checks[0].trigger.line !== 6 + lines) throw new Error('Unexpected source line')
  }
  const json = readme.match(/Run `node (\S+) < (\S+?)`/)
  if (!json) throw new Error('Missing README JSON command')
  run(process.execPath, [json[1]], fresh, 1, readFileSync(join(fresh, json[2])))
  run(process.execPath, [cli], app, 1, readFileSync(join(installed, 'example.json')))
  run(process.execPath, [cli, '--max-output-bytes=64'], app, 2, readFileSync(join(installed, 'example.json')))
  run(process.execPath, [cli], app, 2, 'not json')
  const streamCli = join(installed, 'stream-cli.js')
  const sampleJsonl = '{"id":1,"stream":"s","step":"review","seq":0}\n{"id":2,"stream":"s","step":"publish","seq":1}\n'
  run(process.execPath, [streamCli, '--preset', 'release-review', '--scope', 's', '--complete'], app, 0, sampleJsonl)
  if (process.platform !== 'win32') {
    run(join(app, 'node_modules', '.bin', 'flow-check'), [], app, 1, readFileSync(join(installed, 'example.json')))
    run(join(app, 'node_modules', '.bin', 'flow-check-stream'), ['--preset', 'release-review', '--scope', 's', '--complete'], app, 0, sampleJsonl)
  }
  console.log('installed CLI ok')

  // 4. The schema subpath exports resolve.
  for (const version of [1, 2])
    run(process.execPath, ['--input-type=module', '-e',
      `const {default: s} = await import('open-flow-discovery/schema/snapshot-v${version}.schema.json', {with: {type: 'json'}}); if (s.properties.snapshotVersion.const !== ${version}) process.exit(3)`],
    app, 0)

  // 5. The browser and file store entries work by package name, and the core does not load node: modules.
  writeFileSync(join(app, 'entries.mjs'), `import * as core from 'open-flow-discovery'
import * as browser from 'open-flow-discovery/browser'
import {createFileStore} from 'open-flow-discovery/file-store'
import {streamInspect} from 'open-flow-discovery/stream'
import {mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
if (Object.keys(core).join() !== Object.keys(browser).join() || 'createFileStore' in core || 'streamInspect' in core) process.exit(3)
const out = []
const streamed = await streamInspect({
  input: (async function* () { yield Buffer.from('{"id":1,"stream":"s","step":"review","seq":0}\\n{"id":2,"stream":"s","step":"publish","seq":1}\\n') })(),
  output: {write(t) { out.push(t) }},
  policy: {scope: 's', complete: true, rules: [core.presetRule('release-review')]},
})
if (streamed.summary.checks.observed !== 1 || !out.join('').includes('"type":"summary"')) process.exit(6)
const directory = mkdtempSync(join(import.meta.dirname, 'store-'))
const store = createFileStore(directory)
const policy = {scope: 's', complete: true, rules: [{id: 'r', before: 'ship', require: ['check']}]}
const flow = await core.openFlow({policy, store})
await flow.append([{id: 1, stream: 's', step: 'check', seq: 1}])
const again = await browser.openFlow({policy, store})
const {report} = await again.append([{id: 2, stream: 's', step: 'ship', seq: 2}])
await store.close()
rmSync(directory, {recursive: true})
if (again.recovered.replayed !== 1 || report.checks[0].status !== 'observed') process.exit(4)
const memStore = browser.createMemoryStore()
const asyncIdx = browser.createMemoryAsyncIdentityIndex()
const af = await browser.openFlow({policy, store: memStore, asyncIdentityIndex: asyncIdx, maxIdentityEntries: 0})
await af.append([{id: 1, stream: 's', step: 'check', seq: 1}])
const af2 = await core.openFlow({policy, store: memStore, asyncIdentityIndex: asyncIdx, maxIdentityEntries: 0})
const ar = await af2.append([{id: 2, stream: 's', step: 'ship', seq: 2}])
if (af2.recovered.replayed !== 1 || ar.report.checks[0].status !== 'observed') process.exit(5)
`)
  run(process.execPath, ['entries.mjs'], app, 0)
  console.log('browser and file store entries ok')

  // 6. Strict NodeNext TypeScript consumer.
  for (const file of ['consumer.ts', 'tsconfig.json']) copyFileSync(join(repo, 'tests', 'consumer', file), join(app, file))
  const tsc = values.tsc ? resolve(values.tsc) : join(app, 'node_modules', '.bin', 'tsc')
  console.log(run(tsc, ['--version'], app, 0).trim())
  run(tsc, ['-p', 'tsconfig.json'], app, 0)
  console.log('strict NodeNext typecheck ok')
  console.log('consumer check passed')
} finally {
  if (values.keep) console.log(`kept ${work}`)
  else rmSync(work, {recursive: true, force: true})
}
