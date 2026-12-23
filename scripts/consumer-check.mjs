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
import {join, relative, resolve} from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const {values} = parseArgs({options: {tarball: {type: 'string'}, tsc: {type: 'string'},
  typescript: {type: 'string'}, keep: {type: 'boolean'}}})
if (!values.tsc && !values.typescript) throw new Error('pass --tsc <path> or --typescript <version>')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const EXPECTED_FILES = ['LICENSE', 'README.md', 'cli.js', 'docs/ARCHITECTURE.md', 'docs/BENCHMARKS.md', 'docs/HANDOFF.md',
  'docs/MIGRATION.md', 'docs/REQUIREMENTS.md', 'docs/ROADMAP.md', 'docs/TESTING.md', 'example.json', 'example.mjs', 'index.d.ts',
  'index.js', 'package.json', 'schema/snapshot-v1.schema.json', 'schema/snapshot-v2.schema.json',
  'src/cli-core.js', 'src/compact.js', 'src/encode.js', 'src/engine.js', 'src/errors.js', 'src/identity.js', 'src/input.js', 'src/inspect.js', 'src/limits.js', 'src/ranges.js',
  'src/snapshot.js', 'src/window.js']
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
  console.log(`packed files ok: ${files.length}`)

  // 2. The README example, imported by package name from the clean project.
  const readme = readFileSync(join(repo, 'README.md'), 'utf8')
  const snippet = /^~~~js\n([\s\S]*?)^~~~$/m.exec(readme)?.[1]
  if (!snippet) throw new Error('README has no ~~~js example')
  writeFileSync(join(app, 'smoke.mjs'), snippet)
  process.stdout.write(run(process.execPath, ['smoke.mjs'], app, 0))

  // 3. The installed CLI: the sample exits 1 (review); invalid input exits 2.
  const cli = join(installed, 'cli.js')
  run(process.execPath, [cli], app, 1, readFileSync(join(installed, 'example.json')))
  run(process.execPath, [cli, '--max-output-bytes=64'], app, 2, readFileSync(join(installed, 'example.json')))
  run(process.execPath, [cli], app, 2, 'not json')
  if (process.platform !== 'win32')
    run(join(app, 'node_modules', '.bin', 'flow-check'), [], app, 1, readFileSync(join(installed, 'example.json')))
  console.log('installed CLI ok')

  // 4. The schema subpath exports resolve.
  for (const version of [1, 2])
    run(process.execPath, ['--input-type=module', '-e',
      `const {default: s} = await import('open-flow-discovery/schema/snapshot-v${version}.schema.json', {with: {type: 'json'}}); if (s.properties.snapshotVersion.const !== ${version}) process.exit(3)`],
    app, 0)

  // 5. Strict NodeNext TypeScript consumer.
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
