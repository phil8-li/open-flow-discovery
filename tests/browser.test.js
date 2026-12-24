// FL-11 and FL-12: the browser entry, the demo bundle and the demo files, without a browser. The demo
// itself is driven by scripts/browser-check.mjs; docs/TESTING.md has the list.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import {request} from 'node:http'
import {dirname, resolve} from 'node:path'
import vm from 'node:vm'
import * as core from '../index.js'
import * as browser from '../browser.js'
import {sha256} from '../src/sha256.js'
import {bundle} from '../scripts/build-demo.mjs'
import {server} from '../demo/serve.mjs'
import {positive, negative} from './support/fixtures.js'
import {rng} from './support/random.js'

const root = resolve(import.meta.dirname, '..')
const read = path => readFileSync(resolve(root, path), 'utf8')
const plain = value => JSON.parse(JSON.stringify(value))

test('the browser entry has the whole API and reaches no Node.js module or global', () => {
  assert.deepEqual(Object.keys(browser), Object.keys(core))
  const seen = new Set()
  const visit = file => {
    if (seen.has(file)) return
    seen.add(file)
    const text = readFileSync(file, 'utf8')
    for (const [, specifier] of text.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
      assert(specifier.startsWith('./'), `${file} imports ${specifier}`)
      visit(resolve(dirname(file), specifier))
    }
    const code = text.replace(/\/\/.*$/gm, '')
    assert.deepEqual(code.match(/(?<![./\w])(Buffer|process|require|__dirname|setImmediate)\s*[.(]/g) ?? [], [], file)
  }
  visit(resolve(root, 'browser.js'))
  assert(seen.size > 12)
  assert(![...seen].some(file => /cli-core|file-store/.test(file)))
})

test('sha256 equals node:crypto for every block boundary, Unicode and lone surrogates', () => {
  const random = rng(6)
  const expect = text => createHash('sha256').update(text, 'utf8').digest('hex')
  for (let n = 0; n < 200; n++) assert.equal(sha256('a'.repeat(n)), expect('a'.repeat(n)))
  for (let i = 0; i < 2000; i++) {
    const text = String.fromCharCode(...Array.from({length: Math.floor(random() * 150)}, () => Math.floor(random() * 65536)))
    assert.equal(sha256(text), expect(text))
  }
  assert.equal(sha256('x'.repeat(1000003)), expect('x'.repeat(1000003)))
})

test('the demo bundle is current and gives the same results as the package without any Node.js global', async () => {
  const text = read('demo/vendor/open-flow-discovery.js')
  assert.equal(text, bundle(), 'run node scripts/build-demo.mjs')
  const context = vm.createContext({TextEncoder})
  vm.runInContext(text, context)
  const packed = context.OpenFlowDiscovery
  assert.deepEqual(Object.keys(packed).sort(), Object.keys(core))
  const call = (api, run) => {
    try {
      return plain(run(api))
    } catch (error) {
      return {name: error.name, code: error.code, message: error.message}
    }
  }
  for (const {input} of [...positive, ...negative]) {
    const options = Object.hasOwn(input, 'missing') ? {missing: input.missing} : undefined
    for (const run of [api => api.inspectWindow(input.events, input.policy, options), api => api.policyDigest(input.policy),
      api => api.resumeInspect(api.createSnapshot(input.policy), input.events, input.policy, options)])
      assert.deepEqual(call(packed, run), call(core, run))
  }
  const {events, policy} = positive[0].input
  const store = packed.createMemoryStore()
  await (await packed.openFlow({policy, store})).append(events)
  assert.equal((await packed.openFlow({policy, store})).recovered.replayed, 1)
  const asyncStore = packed.createMemoryStore()
  const asyncIndex = packed.createMemoryAsyncIdentityIndex()
  const asyncFlow = await packed.openFlow({policy, store: asyncStore, asyncIdentityIndex: asyncIndex, maxIdentityEntries: 0})
  const asyncRes = await asyncFlow.append(events)
  assert.deepEqual(plain(asyncRes.report.checks), plain(core.inspectWindow(events, policy).checks))
  assert.equal((await packed.openFlow({policy, store: asyncStore, asyncIdentityIndex: asyncIndex, maxIdentityEntries: 0})).recovered.replayed, 1)
})

test('the demo refers only to its own files and to symbols that exist', () => {
  const html = read('demo/index.html')
  const app = read('demo/app.js')
  for (const [, target] of html.matchAll(/(?:src|href)="([^"#][^"]*)"/g))
    if (!target.startsWith('data:')) assert(existsSync(resolve(root, 'demo', target)), target)
  const symbols = new Set([...html.matchAll(/<symbol id="icon-([\w-]+)"/g)].map(m => m[1]))
  for (const [, name] of html.matchAll(/href="#icon-([\w-]+)"/g)) assert(symbols.has(name), name)
  for (const [, name] of app.matchAll(/icon\('([\w-]+)'/g)) assert(symbols.has(name), name)
  for (const file of ['demo/index.html', 'demo/app.js', 'demo/app.css', 'demo/vendor/palette.css', 'demo/vendor/tokens.css'])
    assert.doesNotMatch(read(file).replaceAll('http://www.w3.org/2000/svg', ''), /https?:\/\//, `${file} loads nothing from the network`)
  assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML|document\.write|eval\(|localStorage|fetch\(/)
  // Every id the script looks up in the page is there or made by the script.
  for (const [, id] of app.matchAll(/\$\('([\w-]+)'\)/g)) assert(html.includes(`id="${id}"`) || app.includes(`id: '${id}'`), id)
})

test('the demo server serves its folder on this computer only, with a strict content policy', async () => {
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const {port, address} = server.address()
  assert.equal(address, '127.0.0.1')
  const get = (path, method = 'GET') => new Promise((done, fail) => {
    request({port, host: '127.0.0.1', path, method}, response => {
      let body = ''
      response.on('data', part => { body += part }).on('end', () => done({status: response.statusCode, headers: response.headers, body}))
    }).on('error', fail).end()
  })
  try {
    const page = await get('/')
    assert.equal(page.status, 200)
    assert.match(page.headers['content-security-policy'], /default-src 'self'/)
    assert.equal(page.body, read('demo/index.html'))
    assert.match((await get('/vendor/tokens.css')).headers['content-type'], /text\/css/)
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/vendor/../../index.js', '/serve.mjs', '/none.html', '/%'])
      assert.equal((await get(path)).status, 404, path)
    assert.equal((await get('/', 'POST')).status, 405)
    assert.equal((await get('/', 'HEAD')).body, '')
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
