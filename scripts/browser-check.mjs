#!/usr/bin/env node
// Drive the demo in real browsers: axe, keyboard, focus, announcements, words for uncertainty, recovery
// after an invalid file, narrow screens, errors and requests. Checkout tooling, not packed.
//   node scripts/browser-check.mjs --playwright <folder with playwright and axe-core>
//     [--browsers chromium,firefox,webkit] [--shots folder] [--out file.json]
// Exit code 1 when a check fails, 2 on wrong usage.
import assert from 'node:assert/strict'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {server} from '../demo/serve.mjs'

const root = resolve(import.meta.dirname, '..')
const ENGINES = ['chromium', 'firefox', 'webkit']
function usage(problem) {
  console.error(`${problem}\nusage: node scripts/browser-check.mjs --playwright <folder> [--browsers ${ENGINES}] [--shots folder] [--out file.json]`)
  process.exit(2)
}
let options
try {
  options = parseArgs({options: {playwright: {type: 'string'}, browsers: {type: 'string', default: ENGINES.join()}, shots: {type: 'string'}, out: {type: 'string'}}}).values
} catch (error) {
  usage(error.message)
}
if (!options.playwright) usage('--playwright is missing')
const names = options.browsers.split(',')
if (names.some(name => !ENGINES.includes(name))) usage(`unknown browser in ${options.browsers}`)
let playwright, axeSource, versions
try {
  const tools = createRequire(join(resolve(options.playwright), 'package.json'))
  playwright = tools('playwright')
  axeSource = readFileSync(tools.resolve('axe-core/axe.min.js'), 'utf8')
  versions = Object.fromEntries(['playwright', 'axe-core'].map(name => [name, tools(`${name}/package.json`).version]))
} catch (error) {
  usage(`playwright and axe-core were not found: ${error.message.split('\n')[0]}`)
}
if (options.shots) mkdirSync(options.shots, {recursive: true})

const SAMPLES = ['approved', 'edited', 'lost', 'replayed', 'empty']
const VIEWS = ['timeline', 'rules', 'time', 'recovery']
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa', 'best-practice']
const POLICY = {scope: 'd', complete: true, rules: [{id: 'p', before: 'publish', require: ['review'], reset: 'edit'}]}
const json = value => ({name: 'history.json', mimeType: 'application/json', buffer: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))})
const VALID = json(readFileSync(join(root, 'example.json'), 'utf8'))
const INVALID = {
  'broken JSON': [json('{'), /It is not valid JSON\./],
  'no events': [json({policy: POLICY}), /It has no list of “events” or no “policy”\./],
  'wrong rules': [json({events: [], policy: {...POLICY, rules: 1}}), /Its rules are not valid\./],
  'wrong range': [json({events: [], policy: POLICY, missing: [[3, 1]]}), /The list of missing ranges is not valid\./],
  'too many ranges': [json({events: [], policy: POLICY, missing: Array.from({length: 10001}, (_, i) => [i * 2, i * 2])}), /The list of missing ranges is not valid\./],
  'event without a step': [json({events: [{id: 1, stream: 'd', seq: 1}], policy: POLICY}), /Some events have no step or no position in the order\./],
  'more than 1 MB': [json(`"${'x'.repeat(1100000)}"`), /It is larger than 1 MB\./],
}
const LONG = 'verylongunbrokenword'.repeat(8)
const LONG_FILE = json({events: [{id: `a-${LONG}`, stream: 'd', step: `edit-${LONG}`, actor: `Ana${LONG}`, seq: 1}, {id: `b-${LONG}`, stream: 'd', step: `review-${LONG}`, seq: 2},
  {id: `c-${LONG}`, stream: 'd', step: `publish-${LONG}`, actor: `Ana${LONG}`, seq: 5}], missing: [[3, 4]],
policy: {scope: 'd', complete: true, rules: [{id: 'p', before: `publish-${LONG}`, require: [`review-${LONG}`], reset: `edit-${LONG}`}]}})

await new Promise(done => server.listen(0, '127.0.0.1', done))
const origin = `http://127.0.0.1:${server.address().port}`
const report = {versions, browsers: {}, checks: [], axe: []}

// Runs in the page before its own scripts. Requests that the content policy stops never become a
// request event in every browser, so they are printed here.
function watch() {
  addEventListener('securitypolicyviolation', event => console.debug(`POLICY ${event.blockedURI}`))
  addEventListener('DOMContentLoaded', () => {
    window.heard = []
    window.kindOf = node => {
      const panel = node.closest('[role=tabpanel]')?.id ?? 'page'
      if (node.dataset.key) return node.dataset.key.startsWith('gap') ? 'missing events' : 'event'
      if (node.getAttribute('role') === 'region') return `region ${node.getAttribute('aria-label') ?? node.getAttribute('aria-labelledby')}`
      if (node.id) return node.id
      if (node.closest('.evidence')) return 'evidence'
      if (node.classList.contains('link')) return `${panel} link`
      return node.textContent.trim()
    }
    for (const region of document.querySelectorAll('[aria-live=polite], [role=status], [role=alert]')) new MutationObserver(() => {
      const text = region.innerText.trim().replace(/\s+/g, ' ')
      if (text && region.getClientRects().length && !region.closest('[aria-hidden=true]')) window.heard.push(text)
    }).observe(region, {childList: true, subtree: true, characterData: true})
  })
}

async function run(name) {
  const browser = await playwright[name].launch({timeout: 180000})
  report.browsers[name] = browser.version()
  // Playwright's WebKit on macOS, like Safari there, reaches buttons with Option+Tab unless full keyboard access is on.
  const option = name === 'webkit' && process.platform === 'darwin' ? 'Alt+' : ''
  const problems = [] // console errors and page errors
  const outside = new Set() // requests that leave this computer
  const seen = new Set() // kinds of controls on any audited screen
  const used = new Set() // kinds of controls that worked with the keyboard
  const local = url => /^(data|blob|about):/.test(url) || url.startsWith(`${origin}/`) || url.startsWith(pathToFileURL(`${root}/`).href)
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, colorScheme: 'light'})
  context.setDefaultTimeout(60000)
  context.on('request', request => { if (!local(request.url())) outside.add(request.url()) })
  await context.route(url => !local(url.href), route => route.abort())
  await context.addInitScript(watch)
  let visits = 0
  let screen = ''
  let quiet = false // WebKit reports the style that Playwright adds for a screenshot; that is not a page error

  async function openPage(state = 'approved/timeline', {base = `${origin}/`, from = context} = {}) {
    screen = state
    const page = await from.newPage()
    page.on('console', message => {
      const text = message.text()
      if (/^POLICY (https?|wss?):/.test(text) && !local(text.slice(7))) outside.add(`${text.slice(7)} (stopped by the content policy)`)
      if (message.type() === 'error' && !(quiet && /stylesheet|inline style/i.test(text))) problems.push(`${screen}: ${text}`)
    })
    page.on('pageerror', error => problems.push(`${screen}: ${error.message}`))
    page.on('websocket', socket => outside.add(socket.url()))
    await page.goto(`${base}?visit=${++visits}#${state}`)
    return page
  }

  // ---- What the page shows and says ---

  const where = page => page.evaluate(() => {
    const node = document.activeElement
    return !node || node === document.body ? 'nowhere' : node.dataset.key ? `event ${node.dataset.key}` : node.id || node.textContent.trim()
  })
  /** Poll with evaluate: Playwright's own waitForFunction needs eval, which the content policy refuses. */
  async function until(page, title, probe, argument) {
    let value
    for (const end = Date.now() + 15000; Date.now() < end; await page.waitForTimeout(20)) {
      value = await page.evaluate(probe, argument)
      if (value === true) return
    }
    throw Error(`${title}. Last value: ${JSON.stringify(value)}`)
  }
  const says = (page, pattern) => until(page, `not announced: ${pattern}`,
    source => window.heard.some(text => new RegExp(source).test(text)) || window.heard, pattern.source)
  const lands = (page, expected, action) => until(page, `focus after "${action}" should be on "${expected}"`, wanted => {
    const node = document.activeElement
    const at = !node || node === document.body ? 'nowhere' : node.dataset.key ? `event ${node.dataset.key}` : node.id || node.textContent.trim()
    return at === wanted || at
  }, expected)
  const heading = (page, expected) => until(page, `the summary should start with "${expected}"`, text => {
    const now = document.querySelector('#summary h2')?.innerText ?? ''
    return now.startsWith(text) || now
  }, expected)

  // ---- Keyboard ---

  // Every stop needs a visible focus ring and must be on the screen.
  const stop = page => page.evaluate(() => {
    const node = document.activeElement
    if (!node || node === document.body || node.id === 'main') return {kind: node?.id ?? '', fault: ''}
    if (node.getAttribute('role') === 'region') node.dataset.reached = 'true'
    const style = getComputedStyle(node)
    const box = node.getBoundingClientRect()
    const fault = !node.matches(':focus-visible') || style.outlineStyle === 'none' || parseFloat(style.outlineWidth) < 2 ? 'has no focus ring'
      : box.bottom <= 0 || box.top >= innerHeight || box.right <= 0 || box.left >= innerWidth ? 'is outside the screen' : ''
    return {kind: window.kindOf(node), region: node.getAttribute('role') === 'region', fault}
  })
  async function pressTab(page, back = false) {
    await page.keyboard.press(`${option}${back ? 'Shift+' : ''}Tab`)
    const at = await stop(page)
    assert.equal(at.fault, '', `"${at.kind}" ${at.fault}`)
    if (at.region) used.add(at.kind)
    return at.kind
  }
  async function tabTo(page, target) {
    const path = []
    for (let i = 0; i < 60; i++) {
      const side = await target.evaluate(node => node === document.activeElement ? 'here'
        : node.compareDocumentPosition(document.activeElement) & Node.DOCUMENT_POSITION_FOLLOWING ? 'back' : 'on')
      if (side === 'here') return
      path.push(await pressTab(page, side === 'back'))
    }
    throw Error(`not reached with the keyboard. Stops: ${path.join(' > ')}`)
  }
  async function use(page, target, key = 'Enter') {
    const locator = typeof target === 'string' ? page.locator(target) : target
    await tabTo(page, locator)
    used.add(await locator.evaluate(node => window.kindOf(node)))
    await page.evaluate(() => { window.heard.length = 0 })
    await page.keyboard.press(key)
  }
  const inPanel = (page, text) => page.locator('[role=tabpanel]:not([hidden])').getByRole('button', {name: text, exact: true})
  async function toView(page, view) {
    await tabTo(page, page.locator('[role=tab][aria-selected=true]'))
    for (let i = 0; i < VIEWS.length && await where(page) !== `tab-${view}`; i++) await page.keyboard.press('ArrowRight')
    assert.equal(await where(page), `tab-${view}`)
    assert.equal(await page.getAttribute(`#tab-${view}`, 'aria-selected'), 'true')
    assert.deepEqual(await page.$$eval('[role=tabpanel]', panels => panels.filter(p => p.getClientRects().length).map(p => p.id)), [`view-${view}`])
    used.add(`tab-${view}`)
  }
  /** Choose by its first letter, which is unique in each list. Says so when a browser did not take the letter. */
  const menus = new Set()
  async function pick(page, id, value, letter) {
    await tabTo(page, page.locator(`#${id}`))
    await page.waitForTimeout(1200) // letters typed within one second count as one word
    await page.evaluate(() => { window.heard.length = 0 })
    await page.keyboard.press(letter)
    for (const end = Date.now() + 1000; Date.now() < end && await page.inputValue(`#${id}`) !== value;) await page.waitForTimeout(20)
    if (await page.inputValue(`#${id}`) !== value) {
      menus.add(id)
      await page.selectOption(`#${id}`, value)
    }
    used.add(id)
    await lands(page, id, `choose ${value}`)
  }

  // ---- Files ---

  async function give(page, opener, file) {
    const locator = typeof opener === 'string' ? page.locator(opener) : opener
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), use(page, locator)])
    await chooser.setFiles(file)
    await until(page, 'the file was not read', () => window.heard.length > 0 && document.querySelector('#summary h2').innerText !== 'Reading the file')
  }

  // ---- Audit of one screen ---

  async function audit(page, state, {themes = ['light', 'dark']} = {}) {
    const before = await page.evaluate(() => document.documentElement.classList.contains('dark'))
    for (const theme of themes) {
      // Colors are judged at rest: a transition starts one frame after the class changes.
      await page.evaluate(async dark => {
        document.documentElement.classList.toggle('dark', dark)
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
        await Promise.all(document.getAnimations().filter(a => a.effect.getComputedTiming().endTime !== Infinity).map(a => a.finished.catch(() => {})))
      }, theme === 'dark')
      await page.evaluate(axeSource) // runs as text, so the content policy stays as served
      const {violations, incomplete} = await page.evaluate(tags => window.axe.run(document, {runOnly: tags, resultTypes: ['violations', 'incomplete']}), AXE_TAGS)
      const found = violations.map(v => ({id: v.id, impact: v.impact, nodes: v.nodes.map(n => n.target.join(' '))}))
      report.axe.push({browser: name, state, theme, violations: found, incomplete: incomplete.map(v => v.id)})
      if (options.shots) {
        quiet = true
        await page.screenshot({path: join(options.shots, `${name}-${state.replaceAll(/[^\w-]+/g, '-')}-${theme}.png`), fullPage: true})
        await page.evaluate(() => new Promise(done => setTimeout(done, 20)))
        quiet = false
      }
      assert.deepEqual(found.map(v => `${v.id}: ${v.nodes.join(', ')}`), [], `axe: ${state}, ${theme}`)
    }
    await page.evaluate(dark => { document.documentElement.classList.toggle('dark', dark) }, before)
    const facts = await page.evaluate(() => {
      const shown = node => node.getClientRects().length > 0
      const WORDS = {good: 'Covered', bad: 'Not covered', unsure: 'Cannot tell'}
      const silent = []
      // A colored result needs its word. Any other colored mark needs words beside it.
      for (const node of [...document.querySelectorAll('.good, .bad, .unsure, .conflict')].filter(shown)) {
        const tone = Object.keys(WORDS).find(t => node.classList.contains(t))
        const text = (node.closest('.status, li, button, #summary, .state') ?? node).innerText.trim()
        if (node.classList.contains('status') ? text !== WORDS[tone] : node.classList.contains('conflict') ? !/Same event ID twice/.test(text) : !text) silent.push(`${node.getAttribute('class')}: "${text}"`)
      }
      return {silent, kinds: [...document.querySelectorAll('a[href], button, select, summary, [tabindex="0"]')].filter(shown).map(window.kindOf),
        wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        leaked: [...document.querySelectorAll('[hidden]')].filter(shown).map(node => node.id || node.tagName)}
    })
    for (const kind of facts.kinds) seen.add(kind)
    assert.deepEqual(facts.silent, [], `state shown without words: ${state}`)
    assert.deepEqual(facts.leaked, [], `hidden but shown: ${state}`)
    assert.ok(facts.wide <= 0, `${state} is ${facts.wide}px too wide`)
  }

  async function check(title, body) {
    try {
      const note = await body()
      report.checks.push({browser: name, check: title, passed: true, ...(note ? {note} : {})})
      console.log(`ok   ${name}: ${title}${note ? ` (${note})` : ''}`)
    } catch (error) {
      report.checks.push({browser: name, check: title, passed: false, error: error.message})
      console.log(`FAIL ${name}: ${title}\n     ${error.message.split('\n').slice(0, 14).join('\n     ')}`)
    } finally {
      for (const page of context.pages()) await page.close()
    }
  }

  // ---- Checks ---

  for (const sample of SAMPLES) for (const view of VIEWS) {
    await check(`${sample}/${view}: axe in both themes, words for every state, and each control in the tab order`, async () => {
      const page = await openPage(`${sample}/${view}`)
      await audit(page, `${sample}/${view}`)
      const expected = await page.evaluate(() => [...document.querySelectorAll('a[href], button, select, summary, [tabindex="0"]')]
        .filter(node => node.getClientRects().length && node.tabIndex >= 0 && !(node.tagName === 'PRE' && !node.closest('details').open)).map(window.kindOf))
      const stops = []
      while (stops.at(-1) !== 'theme' && stops.length < 60) stops.push(await pressTab(page))
      // A browser may add stops of its own, such as an area that scrolls.
      assert.equal(stops.filter(kind => expected.includes(kind)).join(' > '), expected.join(' > '), `tab order was: ${stops.join(' > ')}\nexpected: ${expected.join(' > ')}`)
    })
  }

  await check('names and roles of the controls', async () => {
    const page = await openPage()
    const has = async (role, label, extra = {}) => assert.equal(await page.getByRole(role, {name: label, exact: true, ...extra}).count(), 1, `${role} "${label}"`)
    await has('link', 'Skip to the timeline')
    await has('combobox', 'History')
    await has('region', 'Result summary')
    await has('tablist', 'Views')
    for (const [i, label] of ['Timeline', 'Rule change', 'Waiting and rework', 'Recovery'].entries()) await has('tab', label, {selected: i === 0})
    await has('tabpanel', 'Timeline')
    await has('list', 'Events in order')
    for (const label of ['Open a file', 'Simulate an edit', 'Dark appearance']) await has('button', label)
    await has('button', 'Publish Ana, 15:10 Covered', {pressed: true})
    await has('button', 'Review Ben, 14:40 Counts for the selected event', {pressed: false})
    assert.equal(await page.locator('[data-key="40"]').evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).innerText), 'Starts over')
    await use(page, 'summary')
    await has('region', 'Raw event data')
    await toView(page, 'rules')
    await has('combobox', 'Proposed change')
    await has('table', '2 results would change')
    await has('region', '2 results would change')
    await toView(page, 'time')
    assert.match(await page.getByRole('img').getAttribute('aria-label'), /^Work by Ana and Ben from 09:00\./)
    assert.deepEqual(await page.$$eval('svg.icon, svg.sprite', icons => icons.filter(i => i.getAttribute('aria-hidden') !== 'true').length), 0)
  })

  await check('keyboard: skip link, tabs with arrows, Home and End, and the dark theme', async () => {
    const page = await openPage()
    await use(page, '.skip')
    await lands(page, 'main', 'Skip to the timeline')
    assert.equal(await pressTab(page), 'tab-timeline', 'the next stop is after the header')
    await page.setViewportSize({width: 320, height: 900}) // the row of tabs scrolls here, and must still be no stop of its own
    await use(page, '.skip')
    await lands(page, 'main', 'Skip to the timeline')
    assert.equal(await pressTab(page), 'tab-timeline', 'the next stop is after the header at 320 px')
    await page.setViewportSize({width: 1280, height: 900})
    for (const [key, view] of [['ArrowLeft', 'recovery'], ['ArrowRight', 'timeline'], ['End', 'recovery'], ['Home', 'timeline'], ['ArrowRight', 'rules'], ['ArrowRight', 'time']]) {
      await page.keyboard.press(key)
      await lands(page, `tab-${view}`, key)
      used.add(`tab-${view}`)
      assert.equal(await page.getAttribute(`#tab-${view}`, 'aria-selected'), 'true')
    }
    await use(page, '#theme', 'Space')
    await lands(page, 'theme', 'Dark appearance')
    assert.equal((await page.innerText('#theme')).trim(), 'Light appearance')
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark')
    await use(page, '#theme')
    assert.equal((await page.innerText('#theme')).trim(), 'Dark appearance')
    const dark = await browser.newContext({colorScheme: 'dark'})
    try {
      await dark.addInitScript(watch)
      assert.equal((await (await openPage('approved/timeline', {from: dark})).innerText('#theme')).trim(), 'Light appearance', 'the page starts in the theme of the system')
    } finally {
      await dark.close()
    }
  })

  await check('keyboard: move along the timeline and through the evidence', async () => {
    const page = await openPage('lost/timeline')
    await tabTo(page, page.locator('[data-key="90"]'))
    for (const [key, at] of [['ArrowLeft', 80], ['ArrowUp', 70], ['Home', 10], ['ArrowLeft', 10], ['ArrowRight', 20], ['ArrowDown', 30], ['ArrowRight', 'gap-31'], ['End', 90]]) {
      await page.keyboard.press(key)
      await lands(page, `event ${at}`, key)
      assert.equal(await page.locator('[data-key][aria-pressed=true]').getAttribute('data-key'), String(at))
      assert.equal(await page.locator('[data-key][tabindex="0"]').count(), 1, 'one stop for the whole timeline')
      used.add(await page.evaluate(() => window.kindOf(document.activeElement)))
    }
    await use(page, page.locator('.evidence button').first())
    await lands(page, 'event 80', 'open the evidence')
    await use(page, 'summary', 'Space')
    assert.equal(await page.locator('details').evaluate(node => node.open), true)
    await tabTo(page, page.locator('pre'))
    await audit(page, 'lost/event with its data')
  })

  await check('choose each history: focus stays, and the result is announced', async () => {
    const page = await openPage()
    for (const [value, letter, title] of [['edited', 'e', /^Every publish so far is covered\. One more is due/], ['lost', 's', /^1 of 3 publishes cannot be judged/],
      ['replayed', 'a', /^This history contradicts itself/], ['empty', 'n', /^Nothing to check yet/], ['approved', 'r', /^Both publishes are covered/]]) {
      await pick(page, 'sample', value, letter)
      await says(page, title)
    }
    return menus.has('sample') ? 'chosen by the script, not with a key' : 'chosen with a key'
  })

  await check('simulate an edit, repair it and undo: focus and announcements', async () => {
    const page = await openPage()
    await use(page, '#simulate')
    await lands(page, 'simulate', 'Simulate an edit')
    await says(page, /^1 of 2 publishes is not covered The publish went ahead without a valid review\./)
    await says(page, /^Added: Edit by Ana, 15:02\./)
    assert.match(await page.innerText('#inspector'), /It approved an older version, so it no longer counts for this publish\./)
    await audit(page, 'approved/after an edit')
    await use(page, '#repair', 'Space')
    await lands(page, 'event 80', 'Add review and publish')
    await says(page, /^Added 2 steps\./)
    await use(page, '#undo')
    await lands(page, 'undo', 'Undo')
    await says(page, /^Change undone\./)
    await use(page, '#undo')
    await lands(page, 'simulate', 'the last Undo')
    await says(page, /^Both publishes are covered/)
  })

  await check('an old review that comes back: the reason, and focus after it is recorded as new', async () => {
    const page = await openPage('replayed/timeline')
    const simulate = page.locator('#simulate')
    assert.equal(await simulate.getAttribute('aria-disabled'), 'true')
    assert.equal(await page.locator(`#${await simulate.getAttribute('aria-describedby')}`).textContent(), 'No covered checkpoint with a reset rule is available to edit.')
    await use(page, simulate)
    await lands(page, 'simulate', 'the unavailable Simulate an edit')
    await heading(page, 'This history contradicts itself')
    await use(page, inPanel(page, 'Record it as a new event'))
    await lands(page, 'event 60', 'Record it as a new event')
    await says(page, /^Recorded as a new event\./)
    await says(page, /^Both publishes are covered/)
  })

  await check('rule change: focus and announcements for each choice, use and return', async () => {
    const page = await openPage()
    await toView(page, 'rules')
    await pick(page, 'proposal', '1', 'd')
    await says(page, /No result would change/)
    await audit(page, 'approved/second proposal')
    await pick(page, 'proposal', '0', 'a')
    await says(page, /2 results would change/)
    await use(page, page.locator('#view-rules .link').first())
    await lands(page, 'event 30', 'the first changed result')
    await toView(page, 'rules')
    await use(page, '#use')
    await lands(page, 'back', 'Use the proposed rule')
    await says(page, /^Version 2 is in use\./)
    await says(page, /^2 of 2 publishes are not covered/)
    await audit(page, 'approved/new rule in use')
    await use(page, '#back')
    await lands(page, 'use', 'Return to version 1')
    await says(page, /^Continued from the state that version 1 had saved/)
    await audit(page, 'approved/rule taken back')
    // Using the proposed rule repeatedly must always propose a fresh step name without crashing.
    for (let step = 2; step <= 5; step++) {
      await use(page, '#use')
      await says(page, new RegExp(`^Version ${step} is in use\\.`))
    }
    return menus.has('proposal') ? 'chosen by the script, not with a key' : 'chosen with a key'
  })

  await check('waiting and rework: focus and announcements', async () => {
    const page = await openPage()
    await toView(page, 'time')
    await use(page, '#points')
    await lands(page, 'points', 'Use single timestamps')
    await says(page, /Waiting cannot be measured here/)
    await audit(page, 'approved/single timestamps')
    await use(page, '#points', 'Space')
    await lands(page, 'points', 'Use start and end times')
    await says(page, /Work and waiting/)
    await use(page, page.locator('#view-time .link').first())
    await until(page, 'focus should be on an event', () => document.activeElement.dataset.key !== undefined || document.activeElement.id)
    // Paired start/end activities render valid work and idle lane percentages without NaN.
    const paired = json({
      policy: POLICY,
      events: [
        {id: 1, stream: 'd', step: 'review', seq: 1, actor: 'Ana', phase: 'start', at: 0, work: 'w1'},
        {id: 2, stream: 'd', step: 'review', seq: 2, actor: 'Ana', phase: 'end', at: 60000, work: 'w1'},
        {id: 3, stream: 'd', step: 'publish', seq: 3, actor: 'Ben', phase: 'start', at: 180000, work: 'w2'},
        {id: 4, stream: 'd', step: 'publish', seq: 4, actor: 'Ben', phase: 'end', at: 240000, work: 'w2'},
      ],
    })
    await give(page, '#open-file', paired)
    await toView(page, 'time')
    const laneStyles = await page.$$eval('#view-time .lanes .bar, #view-time .lanes .idle', nodes =>
      nodes.map(n => ({cls: n.className, left: n.style.left, width: n.style.width})))
    assert.equal(laneStyles.filter(x => x.cls === 'bar').length, 2)
    assert.equal(laneStyles.filter(x => x.cls === 'idle').length, 1)
    for (const item of laneStyles) {
      assert.match(item.left, /^\d+(\.\d+)?%$/, `valid left style: ${JSON.stringify(item)}`)
      assert.match(item.width, /^\d+(\.\d+)?%$/, `valid width style: ${JSON.stringify(item)}`)
    }
  })

  await check('recovery: every crash and restart keeps focus and is announced', async () => {
    const page = await openPage()
    await toView(page, 'recovery')
    await use(page, '#save')
    await lands(page, 'save', 'Save the next part')
    await says(page, /^Part 1 saved, then its result was given\./)
    await use(page, '#crash-before')
    await lands(page, 'restart', 'Crash before saving')
    await says(page, /^Power lost before part 2 was saved\./)
    await audit(page, 'approved/power off')
    await use(page, '#restart')
    await lands(page, 'save', 'Restart')
    await says(page, /^Restarted from what was saved: 1 part\./)
    await use(page, '#crash-after', 'Space')
    await lands(page, 'restart', 'Crash after saving')
    await says(page, /^Power lost after part 2 was saved/)
    await use(page, '#restart')
    await says(page, /The result of part 2 had not arrived before the crash\. It is here now\./)
    await use(page, '#save')
    await lands(page, 'again', 'save the last part')
    assert.match(await page.innerText('#view-recovery h2'), /^Recovered: the same result as without a crash/)
    await audit(page, 'approved/recovered')
    await use(page, '#again')
    await lands(page, 'save', 'Start again')
    await says(page, /^Started again\. Nothing is saved yet\./)
  })

  await check('uncertainty is in words on every view, for people who see the page and for assistive technology', async () => {
    const page = await openPage('lost/timeline')
    const results = () => page.$$eval('#view-timeline [data-key]', nodes => nodes.map(n => [n.dataset.key, n.innerText.match(/Not covered|Covered|Cannot tell|\d+ positions missing/)?.[0]]).filter(([, word]) => word).map(x => x.join(' ')))
    assert.deepEqual(await results(), ['30 Covered', 'gap-31 15 positions missing', '60 Cannot tell', '90 Covered'])
    assert.equal(await page.getByRole('button', {name: 'Publish Ana, 15:10 Cannot tell'}).count(), 1)
    await tabTo(page, page.locator('[data-key="90"]'))
    for (const key of ['ArrowLeft', 'ArrowLeft', 'ArrowLeft']) await page.keyboard.press(key)
    await lands(page, 'event 60', 'ArrowLeft')
    const inspector = await page.innerText('#inspector')
    assert.match(inspector, /Events are missing between .* One of them could be an edit that started over, so this result stays open\./)
    assert.match(inspector, /Would count, if nothing missing came after it/)
    await audit(page, 'lost/result that cannot be judged')
    await use(page, '#repair')
    await lands(page, 'event 120', 'Add a clean cycle')
    await toView(page, 'time')
    await page.close()
    const time = await openPage('lost/time')
    assert.match(await time.innerText('#view-time .figures'), /Waiting\s+Unknown[\s\S]*Cannot tell\s+\d/)
    assert.match(await time.innerText('#view-time'), /Hypothesis|not enough cases to compare/)
    await time.close()
    const recovery = await openPage('lost/recovery')
    for (let i = 0; i < 4; i++) await use(recovery, '#save')
    await until(recovery, 'the results of the recovery tab', () => /Cannot tell/.test(document.getElementById('view-recovery').innerText))
    await recovery.close()
    const stopped = await openPage()
    await use(stopped, '#simulate')
    assert.deepEqual(await stopped.$$eval('#view-timeline [data-key]', nodes => nodes.filter(n => /Stopped counting|Not covered/.test(n.innerText)).map(n => n.innerText.match(/Stopped counting|Not covered/)[0])), ['Stopped counting', 'Not covered'])
    await stopped.close()
    const twice = await openPage('replayed/timeline')
    assert.equal(await twice.getByRole('button', {name: /Same event ID twice/}).count(), 2)
  })

  await check('the empty and the unavailable screens lead back to a sample', async () => {
    for (const [state, action, target] of [['empty/timeline', 'Show a sample', 'simulate'], ['empty/rules', 'Show the sample', 'proposal'],
      ['empty/time', 'Show the sample', 'points'], ['replayed/recovery', 'Show the sample', 'save']]) {
      const page = await openPage(state)
      await use(page, inPanel(page, action))
      await lands(page, target, `${action} on ${state}`)
      await says(page, /^Both publishes are covered/)
      await page.close()
    }
  })

  await check('open a valid file: focus from the header, the empty and the failure panel', async () => {
    const page = await openPage()
    await give(page, '#open-file', VALID)
    await lands(page, 'open-file', 'a valid file from the header')
    await says(page, /^Reading the file/)
    await says(page, /^1 of 2 deploys is not covered/)
    assert.equal(await page.inputValue('#sample'), 'file')
    await audit(page, 'file/opened')
    for (const view of ['rules', 'time', 'recovery']) {
      await toView(page, view)
      await audit(page, `file/${view}`)
    }
    await pick(page, 'sample', 'edited', 'e')
    assert.equal(await page.locator('#sample option[value=file]').count(), 0, 'a history that is gone is not offered')
    await page.close()
    for (const [from, state] of [['empty', 'empty/timeline'], ['failure', 'approved/timeline']]) {
      const other = await openPage(state)
      if (from === 'failure') await give(other, '#open-file', INVALID['broken JSON'][0])
      await give(other, inPanel(other, 'Open a file'), VALID)
      await lands(other, 'event 6', `a valid file from the ${from} panel`)
      await says(other, /^1 of 2 deploys is not covered/)
      await other.close()
    }
  })

  await check('open an invalid file: the reason is announced, focus is kept, and there is a way back', async () => {
    const page = await openPage()
    for (const [kind, [file, reason]] of Object.entries(INVALID)) {
      await give(page, '#open-file', file)
      await lands(page, 'open-file', `${kind} from the header`)
      await says(page, /^The file could not be used/)
      await says(page, reason)
    }
    await audit(page, 'file/invalid')
    await give(page, inPanel(page, 'Open a file'), INVALID['broken JSON'][0])
    await lands(page, 'Open a file', 'an invalid file from the failure panel')
    await use(page, inPanel(page, 'Back to the sample'))
    await lands(page, 'simulate', 'Back to the sample')
    await says(page, /^Both publishes are covered/)
    assert.equal(await page.inputValue('#sample'), 'approved')
    await give(page, '#open-file', INVALID['broken JSON'][0])
    await give(page, '#open-file', VALID)
    await heading(page, '1 of 2 deploys is not covered')
    await page.close()
    const empty = await openPage('empty/timeline')
    await give(empty, inPanel(empty, 'Open a file'), INVALID['broken JSON'][0])
    await lands(empty, 'Open a file', 'an invalid file from the empty panel')
    await empty.close()
    const rules = await openPage('approved/rules')
    await give(rules, '#open-file', INVALID['broken JSON'][0])
    await lands(rules, 'open-file', 'an invalid file on another tab')
    await audit(rules, 'file/invalid on the rules tab')
    await use(rules, inPanel(rules, 'Show the sample'))
    await lands(rules, 'proposal', 'Show the sample after an invalid file')
  })

  await check('no sideways scrolling at 390 and 320 px, also with long words, and axe at 320 px', async () => {
    const wide = []
    const measure = async (page, state) => {
      const extra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      if (extra > 0) wide.push(`${state} at ${page.viewportSize().width}px: ${extra}px`)
    }
    for (const sample of SAMPLES) for (const view of VIEWS) {
      const page = await openPage(`${sample}/${view}`)
      for (const width of [390, 320]) {
        await page.setViewportSize({width, height: 800})
        await page.waitForTimeout(180) // the page draws again 120 ms after a resize
        await measure(page, `${sample}/${view}`)
      }
      if (!wide.length) await audit(page, `320px ${sample}/${view}`)
      await page.close()
    }
    const page = await openPage()
    await page.setViewportSize({width: 320, height: 800})
    await give(page, '#open-file', INVALID['broken JSON'][0])
    await measure(page, 'invalid file')
    await give(page, '#open-file', LONG_FILE)
    for (const view of VIEWS) {
      if (view !== 'timeline') await toView(page, view)
      await measure(page, `long words/${view}`)
      if (view === 'timeline') {
        await use(page, '#simulate')
        await measure(page, 'long words/after an edit')
      }
      if (view === 'recovery') {
        for (let i = 0; i < 2; i++) await use(page, '#save')
        await measure(page, 'long words/recovery with results')
      }
    }
    assert.deepEqual(wide, [])
  })

  await check('a change of the window size, as zoom also makes, keeps focus, opened data and the curves in place', async () => {
    const page = await openPage()
    await use(page, 'summary')
    let width = 1280
    for (const target of ['#simulate', '[data-key="60"]', '.evidence li:first-child button', 'summary', 'pre']) {
      await tabTo(page, page.locator(target))
      const at = await where(page)
      await page.setViewportSize({width: width -= 100, height: 900})
      await page.waitForTimeout(250)
      await lands(page, at, `resize on ${target}`)
      assert.equal(await page.locator('details').evaluate(node => node.open), true, 'opened data stays open')
    }
    const arcs = tab => tab.$$eval('.arcs path', paths => paths.map(path => path.getAttribute('d')).join())
    await page.setViewportSize({width: 1280, height: 900})
    await page.waitForTimeout(250)
    const drawn = await arcs(page)
    assert.equal(await page.locator('.arcs').count(), 1)
    await page.close()
    const other = await openPage()
    assert.equal(await arcs(other), drawn)
  })

  await check('the page also works when it is opened from disk', async () => {
    const page = await openPage('lost/timeline', {base: pathToFileURL(join(root, 'demo/index.html')).href})
    await heading(page, '1 of 3 publishes cannot be judged')
    await use(page, '#simulate')
    await lands(page, 'simulate', 'Simulate an edit')
  })

  await check('every control on every audited screen worked with the keyboard', async () => {
    assert.deepEqual([...seen].filter(kind => !used.has(kind)), [])
    return `${seen.size} kinds`
  })
  await check('no page errors and no console errors', async () => assert.deepEqual(problems, []))
  await check('no request leaves this computer', async () => assert.deepEqual([...outside], []))
  await browser.close()
}

try {
  for (const name of names) {
    try {
      await run(name)
    } catch (error) {
      report.checks.push({browser: name, check: 'browser run', passed: false, error: error.message.slice(0, 600)})
      console.log(`FAIL ${name}: ${error.message.split('\n')[0]}`)
    }
  }
} finally {
  server.close()
  server.closeAllConnections()
}
if (options.out) writeFileSync(options.out, `${JSON.stringify(report, null, 1)}\n`)
let failed = 0
for (const name of names) {
  const checks = report.checks.filter(c => c.browser === name)
  const states = report.axe.filter(a => a.browser === name)
  const bad = checks.filter(c => !c.passed).length
  failed += bad
  console.log(`${name} ${report.browsers[name] ?? 'did not start'}: ${checks.length - bad} passed, ${bad} failed; axe states ${states.length}, violations ${states.reduce((n, a) => n + a.violations.length, 0)}`)
}
process.exit(failed ? 1 : 0)
