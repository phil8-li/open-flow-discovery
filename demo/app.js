// The replay demo. A classic script, so that index.html also works when it is opened from disk. Every
// result on the page comes from the package (vendor/open-flow-discovery.js); this file only shows it.
// Text from a loaded file is always set as text, never as markup.
(() => {
  'use strict'
  const flow = globalThis.OpenFlowDiscovery
  const $ = id => document.getElementById(id)
  const MAX_SHOWN = 200
  const MINUTE = 60000

  // ---- Small DOM helpers ----------------------------------------------------------------------

  const SVG = new Set(['svg', 'use', 'path', 'text'])
  function h(tag, props = {}, ...children) {
    const node = SVG.has(tag) ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
      else if (key === 'style') for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v)
      else node.setAttribute(key, value === true ? '' : value)
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false))
    return node
  }
  const icon = (name, extra = '') => h('svg', {class: `icon ${extra}`, 'aria-hidden': 'true', focusable: 'false'}, h('use', {href: `#icon-${name}`}))
  const button = (label, name, onclick, {quiet = false, disabled = false, id, describedBy} = {}) =>
    h('button', {type: 'button', id, class: `button${quiet ? ' quiet' : ''}`, 'aria-disabled': disabled ? 'true' : null,
      'aria-describedby': describedBy ?? null, onclick: disabled ? null : onclick}, name ? icon(name) : null, label)
  const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`
  const capital = text => text.charAt(0).toUpperCase() + text.slice(1)
  const withArticle = word => `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`
  const either = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
  const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

  // ---- Samples --------------------------------------------------------------------------------

  const DAY = Date.UTC(2026, 0, 12)
  const clock = text => DAY + (Number(text.slice(0, 2)) * 60 + Number(text.slice(3))) * MINUTE
  const event = (id, seq, step, actor, from, to) =>
    ({id, stream: 'launch-note', seq, step, actor, startedAt: clock(from), endedAt: clock(to)})
  const RULE = {id: 'publish-check', before: 'publish', require: ['review'], reset: 'edit'}
  const POLICY = {scope: 'launch-note', version: 1, complete: true, rules: [RULE]}
  const morning = [event('e1', 10, 'edit', 'Ana', '09:00', '09:40'), event('e2', 20, 'review', 'Ben', '10:20', '10:40'),
    event('e3', 30, 'publish', 'Ana', '10:50', '10:55')]
  const afternoon = [event('e4', 40, 'edit', 'Ana', '13:00', '13:30'), event('e5', 50, 'review', 'Ben', '14:40', '15:00'),
    event('e6', 60, 'publish', 'Ana', '15:10', '15:15')]

  const SAMPLES = {
    approved: {name: 'Reviewed before every publish', events: [...morning, ...afternoon]},
    edited: {name: 'Edited after the last publish', events: [...morning, afternoon[0]]},
    lost: {name: 'Some events are missing', events: [...morning, afternoon[1], afternoon[2],
      event('e7', 70, 'edit', 'Ana', '15:40', '16:00'), event('e8', 80, 'review', 'Ben', '16:20', '16:35'), event('e9', 90, 'publish', 'Ana', '16:40', '16:45')],
    missing: [[31, 45]]},
    replayed: {name: 'An old review comes back', events: [...morning, afternoon[0], {...afternoon[1], id: 'e2'}, afternoon[2]]},
    empty: {name: 'No events yet', events: []},
  }

  // ---- State ----------------------------------------------------------------------------------

  const state = {
    sample: 'approved', view: 'timeline', phase: 'ready', failure: '',
    events: [], missing: [], policy: POLICY, retired: null, rollback: null, inserted: new Set(),
    selected: null, pointsOnly: false, proposal: 0, undo: [], recovery: null,
  }

  function choose(sample, {focus = false} = {}) {
    loadId++
    csvText = ''
    $('csv').hidden = true
    $('replay').hidden = false
    const {events, missing = [], policy = POLICY} = SAMPLES[sample]
    Object.assign(state, {sample, phase: 'ready', failure: '', events: events.map(e => ({...e})), missing, policy, retired: null,
      rollback: null, inserted: new Set(), selected: null, undo: [], proposal: 0, recovery: null})
    $('sample').querySelector('[value="file"]')?.remove() // the opened file is gone
    evaluate()
    const last = [...state.events].reverse().find(e => isTrigger(e.step))
    state.selected = last ? keyOf(last) : state.events.length ? keyOf(state.events[state.events.length - 1]) : null
    render()
    if (focus) {
      const target = document.querySelector(`#view-${state.view} [aria-pressed="true"], #view-${state.view} button, #view-${state.view} select`) ?? $('sample')
      target?.focus()
    }
  }

  const keyOf = e => `${e.seq}`
  const isTrigger = step => state.policy.rules.some(rule => rule.before === step)
  const resetsOf = rule => (rule.reset === undefined ? [] : [].concat(rule.reset)) // one step or a list
  const isReset = step => state.policy.rules.some(rule => resetsOf(rule).includes(step))

  // Run the package. A rejected history is a result too: `error` keeps its code.
  let result = null
  function evaluate() {
    state.events.sort((a, b) => a.seq - b.seq)
    try {
      result = {report: flow.inspectWindow(state.events, state.policy, {missing: state.missing}), error: null}
    } catch (error) {
      result = {report: null, error}
    }
    result.checks = new Map()
    for (const check of result.report?.checks ?? []) {
      if (!result.checks.has(check.trigger)) result.checks.set(check.trigger, [])
      result.checks.get(check.trigger).push(check)
    }
    index = new Map()
    for (const e of state.events) if (!index.has(e.id)) index.set(e.id, e)
  }

  let index = new Map()
  const byId = id => index.get(id)
  const timeOf = e => {
    const at = e.startedAt ?? e.at
    if (at === undefined) return `no. ${e.seq}`
    const date = new Date(at)
    return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`
  }
  const nameOf = e => `${capital(e.step)} ${e.actor ? `by ${e.actor}, ${timeOf(e)}` : timeOf(e)}`
  const checksOf = e => result.checks.get(e.id) ?? []
  const worst = checks => ['gap', 'unknown', 'observed'].find(s => checks.some(check => check.status === s))
  const STATUS = {
    observed: {word: 'Covered', icon: 'circle-check', tone: 'good'},
    gap: {word: 'Not covered', icon: 'circle-x', tone: 'bad'},
    unknown: {word: 'Cannot tell', icon: 'circle-alert', tone: 'unsure'},
  }
  const badge = status => h('span', {class: `status ${STATUS[status].tone}`}, icon(STATUS[status].icon), STATUS[status].word)

  // Earlier events of a required step that a reset has put out of play for this check.
  function stopped(check, trigger) {
    const rule = state.policy.rules.find(r => r.id === check.rule)
    const reset = check.reset === null ? null : byId(check.reset)
    if (!reset) return []
    return check.missing.map(step => state.events.filter(e => e.step === step && e.seq < reset.seq && e.seq < trigger.seq).pop())
      .filter(Boolean).map(e => ({event: e, reset, rule}))
  }

  // ---- Editing the history --------------------------------------------------------------------

  const remember = () => state.undo.push({events: state.events.map(e => ({...e})), missing: state.missing, inserted: new Set(state.inserted), selected: state.selected})
  const nextId = () => {
    let n = state.events.length + 1
    while (byId(`new-${n}`)) n++
    return `new-${n}`
  }

  // A new event right before `trigger`. Without a free position between the two events, everything
  // from the trigger on moves up by one: this is a simulation, and only the order matters.
  function insertBefore(trigger, step, actor) {
    const before = state.events[state.events.indexOf(trigger) - 1]
    let seq = Math.floor(((before?.seq ?? -1) + trigger.seq) / 2)
    const taken = seq <= (before?.seq ?? -1) || state.missing.some(([start, end]) => seq >= start && seq <= end)
    if (taken) {
      seq = trigger.seq
      for (const e of state.events) if (e.seq >= seq) e.seq++
      state.missing = state.missing.map(([start, end]) => (start > seq ? [start + 1, end + 1] : [start, end]))
    }
    const added = {id: nextId(), stream: state.policy.scope, seq, step}
    if (actor) added.actor = actor
    if (trigger.startedAt !== undefined && before?.endedAt !== undefined && trigger.startedAt - before.endedAt >= 4 * MINUTE) {
      added.startedAt = before.endedAt + 2 * MINUTE
      added.endedAt = trigger.startedAt - 2 * MINUTE
    }
    state.events.push(added)
    return added
  }

  // The check that an edit would undo: the selected trigger, or else the last covered one.
  function editTarget() {
    if (!result.report) return null
    const covered = state.events.filter(e => worst(checksOf(e)) === 'observed' && checksOf(e).some(c => resetsOf(ruleOf(c)).length))
    return covered.find(e => keyOf(e) === state.selected) ?? covered[covered.length - 1] ?? null
  }
  const ruleOf = check => state.policy.rules.find(rule => rule.id === check.rule)

  function simulateEdit() {
    const target = editTarget()
    if (!target) return
    remember()
    const reset = resetsOf(ruleOf(checksOf(target).find(c => resetsOf(ruleOf(c)).length)))[0]
    const added = insertBefore(target, reset, state.sample ? 'Ana' : undefined)
    state.inserted = new Set([added.id])
    state.selected = keyOf(target)
    state.recovery = null
    evaluate()
    render()
    $('simulate')?.focus()
    say(`Added: ${nameOf(added)}.`)
  }

  function repeatSteps(trigger) {
    const check = checksOf(trigger).find(c => c.status !== 'observed')
    const rule = ruleOf(check)
    remember()
    const last = state.events[state.events.length - 1]
    let seq = Math.max(last.seq, ...state.missing.map(([, end]) => end))
    let time = last.endedAt
    state.inserted = new Set()
    // After missing events, only an explicit reset starts a cycle that is known in full.
    const steps = [...(check.status === 'unknown' ? resetsOf(rule).slice(0, 1) : []), ...(check.status === 'unknown' ? rule.require : check.missing), rule.before]
    for (const step of steps) {
      const previous = [...state.events].reverse().find(e => e.step === step)
      const added = {id: nextId(), stream: state.policy.scope, seq: (seq += 10), step}
      if (previous?.actor ?? trigger.actor) added.actor = previous?.actor ?? trigger.actor
      if (time !== undefined) {
        added.startedAt = time + 10 * MINUTE
        time = added.endedAt = added.startedAt + 10 * MINUTE
      }
      state.events.push(added)
      index.set(added.id, added)
      state.inserted.add(added.id)
    }
    state.selected = `${seq}`
    state.recovery = null
    evaluate()
    render()
    document.querySelector('#view-timeline [aria-pressed="true"]')?.focus()
    say(`Added ${plural(steps.length, 'step')}.`)
  }

  function undo() {
    Object.assign(state, state.undo.pop(), {recovery: null})
    evaluate()
    render()
    const next = $('undo') ?? $('simulate')
    next?.focus()
    say('Change undone.')
  }

  // A polite message for screen readers, apart from the visible summary.
  const live = h('p', {class: 'visually-hidden', role: 'status'})
  document.body.append(live)
  const say = text => {
    live.textContent = ''
    setTimeout(() => { live.textContent = text }, 16)
  }

  // ---- Summary --------------------------------------------------------------------------------

  function summary() {
    const words = (name, tone, title, text, spin) => [h('span', {class: `plate ${tone}`}, icon(name, spin ? 'spin' : '')),
      h('div', {class: 'words'}, h('h2', {}, title), h('p', {}, text))]
    if (state.phase === 'loading') return words('loader-circle', 'none', 'Reading the file', 'The history is being checked in this page.', true)
    if (state.phase === 'failed') return words('circle-x', 'bad', 'The file could not be used', state.failure)
    if (result.error) {
      const {title, text} = explainError(result.error)
      return words('circle-x', 'bad', title, text)
    }
    const {checks, untriggered, undetermined} = result.report
    if (!state.events.length) return words('minus', 'none', 'Nothing to check yet', 'Choose a history above, or open a file with events and rules.')
    const count = status => new Set(checks.filter(c => c.status === status).map(c => c.trigger)).size
    const triggers = state.events.filter(e => isTrigger(e.step))
    const what = triggers.every(e => e.step === triggers[0].step) && triggers.length ? triggers[0].step : 'checkpoint'
    const total = n => plural(n, what, what.endsWith('sh') ? `${what}es` : `${what}s`)
    const waiting = [...new Set(untriggered.map(id => {
      const rule = state.policy.rules.find(r => r.id === id)
      return ` There has been no ${rule.before}${state.events.some(e => e.step === rule.before) ? ` since the latest ${either(resetsOf(rule))}` : ' yet'}.`
    }))].join('')
    const open = undetermined.length ? ' The missing events could also hide a later change.' : ''
    if (count('gap')) return words('circle-x', 'bad', `${count('gap')} of ${total(triggers.length)} ${count('gap') === 1 ? 'is' : 'are'} not covered`,
      `The ${what} went ahead without a valid ${list([...new Set(checks.filter(c => c.status === 'gap').flatMap(c => c.missing))])}.${count('unknown') ? ` ${total(count('unknown'))} cannot be judged.` : ''}${waiting}`)
    if (count('unknown')) return words('circle-alert', 'unsure', `${count('unknown')} of ${total(triggers.length)} cannot be judged`,
      state.policy.complete ? `Events are missing, and one of them could have started over. The other ${total(triggers.length - count('unknown'))} ${triggers.length - count('unknown') === 1 ? 'is' : 'are'} covered.${waiting}${open}` : 'The history is marked as incomplete, so nothing in it can be confirmed.')
    if (untriggered.length || undetermined.length) return words('clock', 'none', triggers.length ? `Every ${what} so far is covered. One more is due` : `No ${what} yet`,
      `${waiting.trim()}${open} Earlier results stay as they are.`)
    return words('circle-check', 'good', triggers.length === 1 ? `The ${what} is covered` : `${triggers.length === 2 ? 'Both' : `All ${triggers.length.toLocaleString('en')}`} ${total(2).slice(2)} are covered`,
      `Each one had a valid ${list([...new Set(state.policy.rules.flatMap(r => r.require))])} after the latest change.`)
  }

  function explainError(error) {
    const twice = conflicts()
    if (error.code === 'ERR_CONFLICTING_REPLAY' && twice.length) return {title: 'This history contradicts itself',
      text: `The event ID “${twice[0].id}” appears at ${timeOf(twice[0])} and again at ${timeOf(twice[1])}. One event cannot happen twice, so no result is given.`}
    const texts = {
      ERR_CONFLICTING_REPLAY: 'Two different events share one event ID, so no result is given.',
      ERR_AMBIGUOUS_SEQUENCE: 'Two events claim the same position in the order, so no result is given.',
      ERR_EVENT_IN_MISSING_RANGE: 'An event is inside a range that is marked as missing. Correct the range and try again.',
      ERR_INVALID_STREAM: 'An event is incomplete or belongs to another history.',
    }
    return {title: 'This history cannot be checked', text: texts[error.code] ?? 'The events or the rules are not valid.'}
  }
  const conflicts = () => {
    const first = new Map()
    for (const e of state.events) {
      const other = first.get(e.id)
      if (other && (other.seq !== e.seq || other.step !== e.step)) return [other, e]
      first.set(e.id, e)
    }
    return []
  }

  // ---- Timeline -------------------------------------------------------------------------------

  const STEP_ICONS = {edit: 'pencil', change: 'pencil', review: 'eye', publish: 'share', deploy: 'share', ship: 'share'}
  const stepIcon = step => STEP_ICONS[step] ?? (isTrigger(step) ? 'flag' : isReset(step) ? 'rotate-ccw' : 'file-text')

  function select(key, focus = true) {
    state.selected = key
    drawTimeline()
    if (focus) document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus()
  }

  function items() {
    const shown = state.events.slice(0, MAX_SHOWN).map(e => ({key: keyOf(e), seq: e.seq, event: e}))
    const last = shown.length ? shown[shown.length - 1].seq : -1
    const cut = state.events.length > MAX_SHOWN
    const gaps = (result.report ? result.report.coverage.missing : state.missing).filter(([start]) => !cut || start < last)
      .map(range => ({key: `gap-${range[0]}`, seq: range[0], range}))
    return [...shown, ...gaps].sort((a, b) => a.seq - b.seq)
  }

  let fit = null // place the curves again after a resize, without a new timeline: focus and open data stay
  function drawTimeline() {
    const view = $('view-timeline')
    fit = null
    if (state.phase === 'loading') return view.replaceChildren(h('div', {class: 'panel', 'aria-busy': 'true'}, h('div', {class: 'skeleton'}, h('i'), h('i'), h('i'), h('i'), h('i'))))
    if (state.phase === 'failed') return view.replaceChildren(h('div', {class: 'panel state'}, icon('triangle-alert', 'large bad'), h('h2', {}, 'Open another file'),
      h('p', {}, 'Choose a CSV with three columns or one JSON object with “events” and “policy”, and “missing” if events were lost. example.json in the repository has this form.'),
      h('div', {class: 'actions'}, button('Open a file', 'folder-open', clickEvent => promptFile(clickEvent.currentTarget)), button('Back to the sample', 'arrow-right', () => choose('approved', {focus: true}), {quiet: true}))))
    if (!state.events.length) return view.replaceChildren(h('div', {class: 'panel state'}, icon('file-text', 'large'), h('h2', {}, 'No events yet'),
      h('p', {}, 'When something is edited, reviewed or published, it appears here in order.'),
      h('div', {class: 'actions'}, button('Show a sample', 'play', () => choose('approved', {focus: true})), button('Open a file', 'folder-open', clickEvent => promptFile(clickEvent.currentTarget), {quiet: true}))))

    const all = items()
    if (!all.some(item => item.key === state.selected)) state.selected = all[all.length - 1].key
    const chosen = all.find(item => item.key === state.selected)
    const checks = chosen.event ? checksOf(chosen.event) : []
    const witnesses = new Set(checks.flatMap(c => c.evidence.map(e => e.id)))
    const ended = checks.flatMap(c => stopped(c, chosen.event))
    const conflict = new Set(result.error ? conflicts().map(keyOf) : [])

    const move = (key, by) => {
      const index = all.findIndex(item => item.key === key) + by
      if (index >= 0 && index < all.length) select(all[index].key)
    }
    const keys = keyEvent => {
      const key = keyEvent.currentTarget.dataset.key
      const action = {ArrowRight: () => move(key, 1), ArrowDown: () => move(key, 1), ArrowLeft: () => move(key, -1), ArrowUp: () => move(key, -1),
        Home: () => select(all[0].key), End: () => select(all[all.length - 1].key)}[keyEvent.key]
      if (!action) return
      keyEvent.preventDefault()
      action()
    }
    const common = item => ({type: 'button', 'data-key': item.key, 'aria-pressed': String(item === chosen), tabindex: item === chosen ? '0' : '-1',
      onclick: () => select(item.key), onkeydown: keys})

    const track = h('ol', {class: 'track', 'aria-label': 'Events in order'}, all.map(item => {
      if (item.range) {
        const size = item.range[1] - item.range[0] + 1
        return h('li', {class: 'gap'}, h('button', {...common(item), class: 'hole'}, icon('triangle-alert'), size === 1 ? 'Position missing' : `${plural(size, 'position')} missing`))
      }
      const e = item.event
      const status = worst(checksOf(e))
      const reset = isReset(e.step)
      const resetId = reset ? `reset-${item.key}` : null
      const role = conflict.has(item.key) ? 'Same event ID twice' : witnesses.has(e.id) ? 'Counts for the selected event'
        : ended.some(x => x.event === e) ? 'Stopped counting' : null
      return h('li', {class: `${reset ? 'reset' : ''} ${state.inserted.has(e.id) ? 'inserted' : ''}`}, reset ? h('span', {id: resetId, class: 'reset-label'}, 'Starts over') : null,
        h('button', {...common(item), 'aria-describedby': resetId, class: `event ${isTrigger(e.step) ? 'trigger' : ''} ${role ? 'witness' : ''} ${conflict.has(item.key) ? 'conflict' : ''}`},
          h('span', {class: 'dot'}, icon(stepIcon(e.step))), h('strong', {}, capital(e.step)),
          h('small', {}, [e.actor, timeOf(e)].filter(Boolean).join(', ')),
          state.inserted.has(e.id) ? h('small', {class: 'new'}, 'Just added') : null,
          status ? badge(status) : role ? h('small', {class: 'new'}, role) : null))
    }))
    const wrap = h('div', {class: 'track-wrap'}, track)
    const target = editTarget()
    const scroll = view.querySelector('.track-wrap')?.scrollLeft
    view.replaceChildren(
      h('div', {class: 'panel'},
        h('div', {class: 'panel-head'},
          h('div', {}, h('h2', {}, 'What happened'), h('p', {}, state.events.length > MAX_SHOWN ? `The first ${MAX_SHOWN} of ${plural(state.events.length, 'event')}.` : ruleText(state.policy))),
          h('div', {class: 'actions'},
            button(`Simulate ${withArticle(state.policy.rules.flatMap(resetsOf)[0] ?? 'edit')}`, 'pencil', simulateEdit,
              {id: 'simulate', disabled: !target, describedBy: !target ? 'simulate-reason' : null}),
            !target ? h('span', {id: 'simulate-reason', class: 'visually-hidden'}, 'No covered checkpoint with a reset rule is available to edit.') : null,
            state.undo.length ? button('Undo', 'rotate-ccw', undo, {quiet: true, id: 'undo'}) : null)),
        wrap,
        h('p', {class: 'hint'}, 'Select an event to see why it counts. Arrow keys move along the timeline.')),
      inspector(chosen, checks, ended))
    if (scroll) wrap.scrollLeft = scroll
    fit = () => {
      wrap.querySelector('.arcs')?.remove()
      drawArcs(wrap, track, chosen, witnesses, ended)
      const box = track.querySelector('[aria-pressed="true"]')?.closest('li')
      if (box && (box.offsetLeft < wrap.scrollLeft || box.offsetLeft + box.offsetWidth > wrap.scrollLeft + wrap.clientWidth - 40))
        wrap.scrollLeft = box.offsetLeft - wrap.clientWidth / 2
    }
    fit()
  }

  // Curves from the selected event to its evidence. Solid: counts. Dashed: stopped counting.
  function drawArcs(wrap, track, chosen, witnesses, ended) {
    if (!chosen.event || (!witnesses.size && !ended.length)) return
    const center = key => {
      const node = track.querySelector(`[data-key="${CSS.escape(key)}"]`)?.closest('li')
      return node ? node.offsetLeft + node.offsetWidth / 2 : null
    }
    const to = center(chosen.key)
    const svg = h('svg', {class: 'arcs', width: track.scrollWidth, height: 80, 'aria-hidden': 'true'})
    const arc = (key, word, tone) => {
      const from = center(key)
      if (from === null || to === null) return
      const lift = Math.min(66, 40 + Math.abs(to - from) / 16)
      svg.append(h('path', {class: tone, d: `M${from} 74 C${from} ${74 - lift} ${to} ${74 - lift} ${to} 74`}),
        h('text', {class: tone, x: (from + to) / 2, y: 74 - lift * 0.75 + 17, 'text-anchor': 'middle'}, word))
    }
    for (const id of witnesses) if (byId(id)) arc(keyOf(byId(id)), 'counts', '')
    for (const {event: e} of ended) arc(keyOf(e), 'stopped counting', 'stopped')
    wrap.prepend(svg)
  }

  const ruleText = policy => policy.rules.map(rule =>
    `Rule: ${list(rule.require)} before ${rule.before}${resetsOf(rule).length ? `, and again after each ${either(resetsOf(rule))}` : ''}.`).join(' ')

  // ---- Inspector: what happened, evidence, next action ----------------------------------------

  function inspector(chosen, checks, ended) {
    const part = (title, ...content) => h('div', {class: title === 'Next' ? 'next' : ''}, h('h3', {}, title), ...content)
    const witness = (e, text, name, tone) => h('li', {}, h('button', {type: 'button', onclick: () => select(keyOf(e))}, icon(name, tone), h('span', {}, nameOf(e), h('small', {}, text))))
    const shell = (title, status, ...parts) => h('div', {class: 'panel', id: 'inspector'}, h('div', {class: 'inspector'},
      h('div', {class: 'title'}, h('h2', {}, title), status ? badge(status) : null), ...parts), raw(chosen, checks))
    if (chosen.range) {
      const affected = result.report ? result.report.checks.filter(c => c.hidden && c.hidden[0] >= chosen.range[0] && c.hidden[1] <= chosen.range[1]) : []
      return shell('Missing events', null,
        part('What happened', h('p', {}, `Positions ${chosen.range[0]} to ${chosen.range[1]} have no record. There may have been events, or none.`)),
        part('Effect', affected.length ? h('ul', {class: 'evidence'}, affected.map(c => witness(byId(c.trigger), 'Cannot be judged because of this gap', 'circle-alert', 'unsure'))) : h('p', {}, 'No result depends on these events.')),
        part('Next', h('p', {}, 'Recover the missing records from the source. If they are lost for good, a new change and review start a clean cycle.')))
    }
    const e = chosen.event
    if (result.error) {
      const twice = conflicts()
      if (!twice.length) return shell(nameOf(e), null, part('What happened', h('p', {}, explainError(result.error).text)))
      const [first, second] = twice
      return shell('The same event ID, twice', null,
        part('What happened', h('p', {}, `The later ${second.step} carries the ID of the earlier one. It may be a copy that was delivered again after the edit. If it counted, an old approval would clear new text.`)),
        part('Evidence', h('ul', {class: 'evidence'}, witness(first, `First use of ID “${first.id}”`, 'circle-check'), witness(second, `Same ID, another position`, 'circle-x', 'bad')),
          forgetful()),
        part('Next', h('p', {}, `Check the source. If ${second.actor ?? 'someone'} really did it again, record it as a new event.`),
          h('div', {class: 'actions'}, button('Record it as a new event', 'check', () => {
            remember()
            second.id = nextId()
            state.inserted = new Set([second.id])
            state.selected = keyOf([...state.events].reverse().find(x => isTrigger(x.step)) ?? second)
            evaluate()
            render()
            document.querySelector('#view-timeline [aria-pressed="true"]')?.focus()
            say('Recorded as a new event.')
          }))))
    }
    if (checks.length) {
      const status = worst(checks)
      const check = checks.find(c => c.status === status)
      const rule = ruleOf(check)
      const reset = check.reset === null ? null : byId(check.reset)
      const evidence = [...checks.flatMap(c => c.evidence).map(x => witness(byId(x.id), status === 'unknown' ? 'Would count, if nothing missing came after it' : 'Counts: it came after the latest change', 'circle-check', status === 'unknown' ? 'none' : 'good')),
        ...ended.map(x => witness(x.event, `Stopped counting at ${timeOf(x.reset)}, when the ${x.reset.step} started over`, 'circle-x', 'bad')),
        ...(reset ? [witness(reset, `Latest ${reset.step} before this ${e.step}`, 'rotate-ccw')] : [])]
      const never = check.missing.filter(step => !ended.some(x => x.event.step === step))
      const why = {
        observed: `${capital(list(rule.require))} came first, and nothing changed in between.`,
        gap: ended.length ? `The ${list(ended.map(x => x.event.step))} came before the ${ended[0].reset.step} at ${timeOf(ended[0].reset)}. It approved an older version, so it no longer counts for this ${e.step}.`
          : `No ${list(never)} came before this ${e.step}.`,
        unknown: check.hidden ? `Events are missing between ${reset ? timeOf(reset) : 'the start'} and ${timeOf(e)}. One of them could be ${resetsOf(rule).length ? `${either(resetsOf(rule).map(withArticle))} that started over` : withArticle(list(rule.require))}, so this result stays open.` : 'The history is marked as incomplete, so this result stays open.',
      }[status]
      const after = {
        observed: resetsOf(rule).length ? `Nothing to do. To see what a late change does, simulate ${withArticle(resetsOf(rule)[0])}.` : 'Nothing to do.',
        gap: `Do the ${list(check.missing)} now, then ${e.step} again. A late ${list(check.missing)} does not repair this ${e.step}.`,
        unknown: 'Recover the missing records, or start a new cycle that is known in full.',
      }[status]
      return shell(nameOf(e), status, part('What happened', h('p', {}, why)),
        part('Evidence', evidence.length ? h('ul', {class: 'evidence'}, evidence) : h('p', {class: 'muted'}, 'There is none.')),
        part('Next', h('p', {}, after), h('div', {class: 'actions'}, status === 'observed' ? null
          : button(status === 'gap' ? `Add ${list(check.missing)} and ${e.step}` : 'Add a clean cycle', 'check', () => repeatSteps(e), {id: 'repair'}))))
    }
    const later = state.events.filter(x => x.seq > e.seq && checksOf(x).some(c => c.evidence.some(w => w.id === e.id) || c.reset === e.id))
    const reset = isReset(e.step)
    const required = state.policy.rules.some(rule => rule.require.includes(e.step))
    const lastReset = [...state.events].reverse().find(x => isReset(x.step))
    return shell(nameOf(e), null,
      part('What happened', h('p', {}, reset ? `This ${e.step} changed the content. Every earlier ${list([...new Set(state.policy.rules.filter(r => resetsOf(r).includes(e.step)).flatMap(r => r.require))])} stops counting from here on.`
        : required ? (later.length ? 'It counts until the next change.' : lastReset && lastReset.seq > e.seq ? `It stopped counting at ${timeOf(lastReset)}, before anything used it.` : 'It counts for whatever comes next, until the next change.')
          : 'No rule uses this event.')),
      part('Used by', later.length ? h('ul', {class: 'evidence'}, later.map(x => witness(x, STATUS[worst(checksOf(x))].word, STATUS[worst(checksOf(x))].icon, STATUS[worst(checksOf(x))].tone))) : h('p', {class: 'muted'}, 'Nothing so far.')),
      part('Next', h('p', {}, reset && lastReset === e && !later.length ? `Get a new ${list([...new Set(state.policy.rules.filter(r => resetsOf(r).includes(e.step)).flatMap(r => r.require))])} before the next ${state.policy.rules.find(r => resetsOf(r).includes(e.step)).before}.` : 'Nothing to do here.')))
  }

  // The same history in two deliveries, when the saved state has no room to remember event IDs.
  function forgetful() {
    try {
      const [, second] = conflicts()
      const cut = state.events.indexOf(second)
      const first = flow.resumeInspect(flow.createSnapshot(state.policy, {maxIdentityEntries: 0}), state.events.slice(0, cut), state.policy)
      const {report} = flow.resumeInspect(first.snapshot, state.events.slice(cut), state.policy)
      if (!report.checks.length || report.checks.some(c => c.status === 'observed')) return null
      return h('p', {class: 'hint'}, 'If the ID had already been forgotten, the result would be “Cannot tell”. It is never “Covered”.')
    } catch {
      return h('p', {class: 'hint'}, 'It is found even when the later part arrives in a separate delivery.')
    }
  }

  function raw(chosen, checks) {
    const data = result.error ? {error: result.error.code} : chosen.event ? {event: chosen.event, checks} : {missing: chosen.range}
    return h('details', {}, h('summary', {}, 'Show the data'), h('pre', {tabindex: '0', role: 'region', 'aria-label': 'Raw event data'}, flow.encodeReport(data, {space: 2, maxOutputBytes: 65536})))
  }

  // ---- Rule change ----------------------------------------------------------------------------

  function proposals() {
    const base = state.policy
    const edit = change => ({...base, version: typeof base.version === 'number' ? base.version + 1 : 'proposed', rules: base.rules.map(change)})
    const known = new Set(base.rules.flatMap(rule => [...rule.require, rule.before, ...resetsOf(rule)]))
    let extra = ['legal check', 'second review', 'audit check'].find(name => !known.has(name))
    if (extra === undefined) {
      let n = 1
      while (known.has(`extra check ${n}`)) n++
      extra = `extra check ${n}`
    }
    return [
      {name: `Also require a ${extra}`, policy: edit(rule => ({...rule, require: [...rule.require, extra]}))},
      base.rules.some(r => resetsOf(r).length) && {name: 'Do not start over after a change', policy: edit(({reset, ...rule}) => rule)},
    ].filter(Boolean)
  }

  function drawRules() {
    const view = $('view-rules')
    if (state.phase !== 'ready' || !result.report || !state.events.length) return view.replaceChildren(unavailable('A rule change can be tried when there is a history without errors.'))
    const options = proposals()
    if (!options.length) return view.replaceChildren(unavailable('No rule change can be proposed for this history.'))
    const proposal = options[Math.min(state.proposal, options.length - 1)]
    const diff = flow.comparePolicies(state.events, state.policy, proposal.policy, {missing: state.missing})
    const lines = (rule, other, tag) => {
      const describe = r => [...r.require.map(step => `needs ${step} before ${r.before}`), resetsOf(r).length ? `starts over after each ${either(resetsOf(r))}` : 'never starts over']
      const others = describe(other)
      return describe(rule).map(line => others.includes(line) ? h('span', {}, capital(line)) : h(tag, {}, `${tag === 'ins' ? 'New: ' : 'Gone: '}${line}`))
    }
    const card = (title, policy, other, tag, used) => h('div', {class: `rule ${used ? 'used' : ''}`}, h('div', {class: 'actions'}, h('strong', {}, title), used ? h('span', {class: 'tag'}, 'In use') : null),
      policy.rules.flatMap((rule, i) => lines(rule, other.rules[i], tag)))
    const reworded = {observed: 'now covered', gap: 'now not covered', unknown: 'now open'}
    const rows = diff.checks.changed.map(c => h('tr', {}, h('td', {}, h('button', {type: 'button', class: 'link', onclick: () => { state.selected = keyOf(byId(c.trigger)); show('timeline', true) }}, nameOf(byId(c.trigger)))),
      h('td', {}, badge(c.before.status)), h('td', {}, badge(c.after.status)), h('td', {}, c.statusChanged ? capital(reworded[c.after.status]) : 'Same result, other evidence')))
    const changed = diff.checks.changed.filter(c => c.statusChanged).length
    view.replaceChildren(
      h('div', {class: 'panel'},
        h('div', {class: 'panel-head'}, h('div', {}, h('h2', {}, 'What would another rule have said?'), h('p', {}, 'Both versions are applied to the same events. Nothing is changed until you use one.')),
          h('div', {class: 'actions'}, h('label', {class: 'visually-hidden', for: 'proposal'}, 'Proposed change'),
            h('select', {id: 'proposal', onchange: changeEvent => { state.proposal = Number(changeEvent.target.value); drawRules(); $('proposal').focus(); say(`${$('diff-title').textContent}.`) }},
              options.map((option, i) => h('option', {value: i, selected: i === state.proposal}, option.name))))),
        h('div', {class: 'grid'}, card(`Version ${state.policy.version ?? 1}`, state.policy, proposal.policy, 'del', true), card(`Version ${proposal.policy.version}`, proposal.policy, state.policy, 'ins', false))),
      h('div', {class: 'panel'},
        h('div', {class: 'panel-head'}, h('div', {}, h('h2', {id: 'diff-title'}, changed ? `${plural(changed, 'result')} would change` : 'No result would change'),
          h('p', {}, diff.checks.unchanged ? `${plural(diff.checks.unchanged, 'result')} stay${diff.checks.unchanged === 1 ? 's' : ''} exactly the same.` : changed ? 'Every result is affected.' : 'Only the evidence differs.')),
        h('div', {class: 'actions'}, button('Use the proposed rule', 'check', () => {
          state.retired = {policy: state.policy, version: state.policy.version ?? 1}
          state.policy = proposal.policy
          state.proposal = 0
          state.rollback = null
          state.recovery = null
          evaluate()
          render()
          say(`Version ${proposal.policy.version} is in use.`)
          $('back')?.focus()
        }, {quiet: true, id: 'use'}),
        state.retired ? button(`Return to version ${state.retired.version}`, 'history', goBack, {id: 'back'}) : null)),
        rows.length ? h('div', {class: 'table-wrap', tabindex: '0', role: 'region', 'aria-labelledby': 'diff-title'}, h('table', {'aria-labelledby': 'diff-title'}, h('thead', {}, h('tr', {}, ['Event', 'Now', 'Proposed', 'Difference'].map(t => h('th', {scope: 'col'}, t)))), h('tbody', {}, rows))) : null,
        state.rollback ? h('ul', {class: 'findings'}, state.rollback.map(text => h('li', {}, icon('history'), h('span', {}, text)))) : null))
  }

  // Saved states belong to one version of the rules. Going back uses the old version's own state and
  // replays the rest; the state of the newer version is refused.
  function goBack() {
    const {policy, version} = state.retired
    const missing = state.missing
    const half = Math.ceil(state.events.length / 2)
    const until = state.events[half - 1].seq
    const early = flow.resumeInspect(flow.createSnapshot(policy), state.events.slice(0, half), policy, {missing: missing.filter(([start]) => start < until)}).snapshot
    const newer = flow.resumeInspect(flow.createSnapshot(state.policy), state.events, state.policy, {missing}).snapshot
    const back = flow.rollbackTo(policy, [early, newer])
    const from = back.replayFrom ?? Infinity
    const rest = state.events.filter(e => e.seq >= from)
    flow.resumeInspect(back.snapshot, rest, policy, {missing: missing.filter(([start]) => start >= from)})
    state.rollback = [`Continued from the state that version ${version} had saved after ${nameOf(state.events[half - 1])}, and replayed the ${plural(rest.length, 'event')} after it.`,
      `${plural(back.refused.length, 'saved state')} of version ${state.policy.version} was refused: its results follow other rules.`]
    state.policy = policy
    state.retired = null
    state.recovery = null
    evaluate()
    render()
    say(state.rollback.join(' '))
    $('use')?.focus()
  }

  const unavailable = text => h('div', {class: 'panel state'}, icon('minus', 'large'), h('p', {}, text),
    h('div', {class: 'actions'}, button('Show the sample', 'play', () => choose('approved', {focus: true}), {quiet: true})))

  // ---- Waiting and rework ---------------------------------------------------------------------

  const duration = ms => {
    const minutes = Math.round(ms / MINUTE)
    return ms > 0 && ms < MINUTE ? `${ms} ms` : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
  }

  function drawTime() {
    const view = $('view-time')
    if (state.phase !== 'ready' || !result.report || !state.events.length) return view.replaceChildren(unavailable('Time and rework can be shown when there is a history without errors.'))
    const events = state.events.map(e => {
      const {startedAt, endedAt, ...rest} = e
      return state.pointsOnly && endedAt !== undefined ? {...rest, at: endedAt} : e
    })
    let analysis
    try {
      analysis = flow.analyzeFlow(events, {scope: state.policy.scope, complete: state.policy.complete, missing: state.missing,
        ...(state.sample ? {expected: ['edit', 'review', 'publish']} : {})})
    } catch {
      return view.replaceChildren(unavailable('The times in this history are not valid, so nothing is measured.'))
    }
    const {time, handoffs, rework, skipped, hypotheses, abstained, transitions} = analysis
    const jump = (ref, text) => h('button', {type: 'button', class: 'link', onclick: () => { state.selected = String(ref.seq); show('timeline', true) }}, text ?? nameOf(byId(ref.id)))
    const figure = (term, value, note) => h('div', {}, h('dt', {}, term), h('dd', {}, value ?? 'Unknown', h('small', {}, note)))
    const known = time.status !== 'abstained'
    const found = []
    for (const p of handoffs.repeated) found.push(h('li', {}, icon('users'), h('span', {}, `${p.from} handed over to ${p.to} ${p.count} times, first at `, jump(p.witnesses[0].to), '.')))
    for (const s of rework.steps) found.push(h('li', {}, icon('refresh-cw'), h('span', {}, `${capital(s.step)} was done again ${s.count === 1 ? 'once' : `${s.count} times`}: `, jump(s.witnesses[0].again), `, after ${list([...s.witnesses[0].between])}.`)))
    for (const s of skipped.steps) found.push(h('li', {}, icon('triangle-alert'), h('span', {}, `${capital(s.step)} was passed over ${s.count === 1 ? 'once' : `${s.count} times`}, before `, jump(s.witnesses[0].before),
      s.uncertain ? '. A missing event could be that step.' : s.doneEarlier ? '. It had been done before the flow went back.' : '.')))
    view.replaceChildren(
      h('div', {class: 'panel'},
        h('div', {class: 'panel-head'}, h('div', {}, h('h2', {}, known ? 'Work and waiting' : 'Waiting cannot be measured here'),
          h('p', {}, known ? `${time.of.timed} of ${plural(time.of.activities, 'activity', 'activities')} have a start and an end.` : time.reason)),
        h('div', {class: 'actions'}, button(state.pointsOnly ? 'Use start and end times' : 'Use single timestamps', 'clock', () => { state.pointsOnly = !state.pointsOnly; drawTime(); $('points').focus(); say(`${view.querySelector('h2').textContent}.`) }, {quiet: true, id: 'points'}))),
        h('dl', {class: 'figures'}, figure('Active', known ? duration(time.active) : null, known ? 'Someone was working' : 'Needs a start and an end'),
          figure('Waiting', time.waiting === null ? null : duration(time.waiting), time.waiting === null ? time.waitingReason : 'Nobody was working, and nothing is missing'),
          figure('Cannot tell', known ? duration(time.unattributed) : null, known ? 'Idle time that missing or untimed work could fill' : 'No part of the time can be explained')),
        known ? lanes(events, time) : null),
      h('div', {class: 'grid'},
        h('div', {class: 'panel'}, h('h2', {}, 'Handoffs, rework and skipped steps'),
          found.length ? h('ul', {class: 'findings'}, found) : h('p', {class: 'muted'}, 'None found.'),
          h('p', {class: 'hint'}, `Looked at ${plural(transitions.total, 'step from one activity to the next', 'steps from one activity to the next')}: ${rework.total} rework, ${handoffs.total === null ? 'handoffs unknown because nobody is named' : `${handoffs.total} of ${handoffs.of} handoffs between people`}${transitions.uncertain ? `, ${transitions.uncertain} next to missing events` : ''}.`)),
        h('div', {class: 'panel'}, h('h2', {}, 'Worth a look'),
          h('ul', {class: 'findings'}, hypotheses.map(x => h('li', {}, icon('lightbulb'), h('span', {}, h('span', {class: 'tag'}, 'Hypothesis'), ` ${x.statement}`))),
            abstained.map(x => h('li', {}, icon('minus'), h('span', {}, `${x.kind === 'handoff-rework' ? 'Handoffs and rework' : 'Handoffs and waiting'}: not enough cases to compare (${x.withHandoff.of} with a handoff, ${x.without.of} without). At least 3 of each are needed.`))),
            !hypotheses.length && !abstained.length ? h('li', {}, icon('check'), h('span', {}, 'Handoffs show no more rework or waiting than other steps.')) : null))))
  }

  function lanes(events, time) {
    const timed = []
    const open = new Map()
    for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
      if (e.startedAt !== undefined && e.endedAt !== undefined) {
        timed.push({event: e, actor: e.actor ?? 'Unnamed', start: e.startedAt, end: e.endedAt})
      } else if (e.phase === 'start' && e.at !== undefined && e.work !== undefined) {
        open.set(JSON.stringify([e.step, e.work]), e)
      } else if (e.phase === 'end' && e.at !== undefined && e.work !== undefined) {
        const key = JSON.stringify([e.step, e.work])
        const started = open.get(key)
        if (started !== undefined) {
          open.delete(key)
          timed.push({event: started, actor: started.actor ?? e.actor ?? 'Unnamed', start: started.at, end: e.at})
        }
      }
    }
    if (!timed.length || !time.elapsed) return null
    const from = Math.min(...timed.map(t => t.start))
    const place = (start, end) => ({left: `${(start - from) / time.elapsed * 100}%`, width: `${(end - start) / time.elapsed * 100}%`})
    const actors = [...new Set(timed.map(t => t.actor))].slice(0, 12)
    const first = timed.reduce((a, b) => (b.start < a.start ? b : a))
    const last = timed.reduce((a, b) => (b.end > a.end ? b : a))
    const endOf = ref => { const e = byId(ref.id); return e?.endedAt ?? e?.at }
    const startOf = ref => { const e = byId(ref.id); return e?.startedAt ?? e?.at }
    return h('div', {class: 'lanes', role: 'img', 'aria-label': `Work by ${list(actors)} from ${timeOf({startedAt: first.start})}. ${duration(time.active)} active, ${time.waiting === null ? 'waiting unknown' : `${duration(time.waiting)} waiting`}.`},
      actors.flatMap(actor => [h('span', {}, actor), h('div', {class: 'lane'}, timed.filter(t => t.actor === actor).map(t => h('span', {class: 'bar', title: nameOf(t.event), style: place(t.start, t.end)})))]),
      h('span', {}, 'Nobody'), h('div', {class: 'lane'}, time.idle.map(({after, before, ms}) => {
        const a = endOf(after), b = startOf(before)
        return a === undefined || b === undefined ? null : h('span', {class: 'idle', title: `${duration(ms)}, ${time.waiting === null ? 'cannot tell' : 'waiting'}`,
          style: place(a, b)}, ms / time.elapsed > 0.11 ? h('span', {}, `${duration(ms)}${time.waiting === null ? '?' : ''}`) : null)
      })),
      h('span'), h('div', {class: 'axis'}, h('span', {}, timeOf({startedAt: first.start})), h('span', {}, timeOf({startedAt: last.end}))))
  }

  // ---- Recovery -------------------------------------------------------------------------------

  // A disk that survives, and a power switch. The package does the rest.
  function newRecovery() {
    const disk = {checkpoint: null, journal: []}
    const batches = []
    for (let i = 0; i < state.events.length; i += 2) {
      const events = state.events.slice(i, i + 2)
      const from = i === 0 ? -1 : state.events[i - 1].seq
      batches.push([events, {missing: state.missing.filter(([start]) => start > from && start < events[events.length - 1].seq)}])
    }
    const r = {disk, batches, next: 0, flow: null, power: null, down: false, busy: false, log: [], delivered: new Map()}
    const write = async run => {
      if (r.power === 'before') throw new Error('power')
      run()
      if (r.power === 'after') throw new Error('power')
    }
    r.store = {
      load: async () => ({checkpoint: disk.checkpoint, journal: [...disk.journal]}),
      append: (stream, record) => write(() => disk.journal.push(record)),
      checkpoint: (stream, text) => write(() => { disk.checkpoint = text; disk.journal = [] }),
    }
    return r
  }

  async function recoveryStep(r, action) {
    if (r.busy) return
    r.busy = true
    const note = (name, tone, text) => r.log.push({name, tone, text})
    try {
      if (action === 'restart') {
        r.power = null
        r.flow = await flow.openFlow({policy: state.policy, store: r.store, checkpointEvery: 2})
        r.down = false
        const {last} = r.flow
        const lost = last && !r.delivered.has(last.batch)
        if (last) r.delivered.set(last.batch, last.report)
        r.next = r.flow.batch
        note('power', 'good', `Restarted from what was saved: ${plural(r.flow.batch, 'part')}.${lost ? ` The result of part ${last.batch} had not arrived before the crash. It is here now.` : ''}`)
      } else {
        r.flow ??= await flow.openFlow({policy: state.policy, store: r.store, checkpointEvery: 2})
        r.power = action
        const part = r.next + 1
        try {
          const saved = await r.flow.append(...r.batches[r.next])
          r.delivered.set(saved.batch, saved.report)
          r.next++
          note('save', '', `Part ${part} saved, then its result was given.`)
        } catch {
          r.down = true
          note('circle-x', 'bad', action === 'before' ? `Power lost before part ${part} was saved. Nothing of it is on disk.` : `Power lost after part ${part} was saved, before its result was given.`)
        }
      }
    } finally {
      r.busy = false
    }
    if (state.recovery !== r) return
    drawRecovery()
    say(r.log[r.log.length - 1].text)
    const order = r.down ? ['restart'] : ['save', 'again']
    order.map(id => $(id)).find(Boolean)?.focus()
  }

  function drawRecovery() {
    const view = $('view-recovery')
    if (state.phase !== 'ready' || !result.report || !state.events.length || state.events.length > MAX_SHOWN) return view.replaceChildren(unavailable('Recovery can be tried with a short history without errors.'))
    const r = state.recovery ??= newRecovery()
    const done = !r.down && r.next === r.batches.length
    const checks = [...r.delivered.keys()].sort((a, b) => a - b).flatMap(n => r.delivered.get(n).checks)
    const same = done && JSON.stringify(checks) === JSON.stringify(result.report.checks)
    const saved = r.disk.checkpoint ? Number(r.disk.checkpoint.split(' ')[1]) : 0
    view.replaceChildren(
      h('div', {class: 'panel'},
        h('div', {class: 'panel-head'}, h('div', {}, h('h2', {}, r.down ? 'The power is off' : done ? (same ? 'Recovered: the same result as without a crash' : 'The result differs') : 'What if the power fails?'),
          h('p', {}, r.down ? 'Only what is on disk is left. Restart to continue from there.' : done ? `${plural(checks.length, 'result')} compared with an uninterrupted run.` : 'The history is saved in parts of two events. Cut the power at the worst moment, then restart.')),
        h('div', {class: 'actions'}, r.down ? button('Restart', 'power', () => recoveryStep(r, 'restart'), {id: 'restart'})
          : done ? button('Start again', 'rotate-ccw', () => { state.recovery = null; drawRecovery(); $('save').focus(); say('Started again. Nothing is saved yet.') }, {id: 'again'})
            : [button('Save the next part', 'save', () => recoveryStep(r, 'none'), {id: 'save'}), button('Crash before saving', 'power', () => recoveryStep(r, 'before'), {quiet: true, id: 'crash-before'}),
              button('Crash after saving', 'power', () => recoveryStep(r, 'after'), {quiet: true, id: 'crash-after'})])),
        r.log.length ? h('ol', {class: 'log', 'aria-label': 'What happened'}, r.log.map(({name, tone, text}) => h('li', {}, icon(name, tone), h('span', {}, text)))) : null),
      h('div', {class: 'grid'},
        h('div', {class: 'panel'}, h('h2', {}, 'On disk'), h('ul', {class: 'disk'},
          saved ? h('li', {}, h('span', {}, 'Saved state'), h('span', {class: 'muted'}, `parts 1 to ${saved}`)) : null,
          r.disk.journal.map(line => h('li', {}, h('span', {}, `Journal entry, part ${line.split(' ')[1]}`), h('span', {class: 'muted'}, plural(line.length, 'byte')))),
          !saved && !r.disk.journal.length ? h('li', {class: 'empty'}, 'Empty') : null)),
        h('div', {class: 'panel'}, h('h2', {}, 'Results given'), h('ul', {class: 'disk'},
          checks.length ? checks.map(c => h('li', {}, h('span', {}, nameOf(byId(c.trigger))), badge(c.status))) : h('li', {class: 'empty'}, r.delivered.size ? `${plural(r.delivered.size, 'part')} saved, no publish in them` : 'None yet')))))
  }

  // ---- Tabs, sources, start -------------------------------------------------------------------

  const DRAW = {timeline: drawTimeline, rules: drawRules, time: drawTime, recovery: drawRecovery}
  const VIEWS = Object.keys(DRAW)

  function show(view, focusEvent = false) {
    state.view = view
    for (const name of VIEWS) {
      const tab = $(`tab-${name}`)
      tab.setAttribute('aria-selected', String(name === view))
      tab.tabIndex = name === view ? 0 : -1
      $(`view-${name}`).hidden = name !== view
    }
    DRAW[view]()
    if (focusEvent) document.querySelector('#view-timeline [aria-pressed="true"]')?.focus()
  }

  function render() {
    $('summary').replaceChildren(...summary())
    if ($('sample').value !== (state.sample ?? 'file')) $('sample').value = state.sample ?? 'file'
    show(state.view)
  }

  for (const [i, name] of VIEWS.entries()) {
    $(`tab-${name}`).addEventListener('click', () => show(name))
    $(`tab-${name}`).addEventListener('keydown', keyEvent => {
      const to = {ArrowRight: (i + 1) % VIEWS.length, ArrowLeft: (i + VIEWS.length - 1) % VIEWS.length, Home: 0, End: VIEWS.length - 1}[keyEvent.key]
      if (to === undefined) return
      keyEvent.preventDefault()
      show(VIEWS[to])
      $(`tab-${VIEWS[to]}`).focus()
    })
  }

  for (const [key, {name}] of Object.entries(SAMPLES)) $('sample').append(h('option', {value: key}, name))
  $('sample').addEventListener('change', changeEvent => { if (SAMPLES[changeEvent.target.value]) choose(changeEvent.target.value) })

  let fileOpener = null
  function promptFile(trigger) {
    fileOpener = trigger
    $('file').click()
  }

  const fields = ['case', 'activity', 'timestamp']
  const form = $('csv-form')
  const results = $('csv-result')
  let csvText = ''
  let loadId = 0
  for (const [value, rule] of Object.entries(flow.PRESETS))
    $('csv-preset').append(h('option', {value}, `${capital(rule.require[0])} before ${rule.before}`))

  const SEPARATORS = {comma: ',', semicolon: ';', tab: '\t', pipe: '|'}
  const HINTS = {
    ERR_INVALID_TIMESTAMP: 'The time is missing or not supported. Use a form such as 2026-03-02T09:00:00Z, and one kind of time in the whole file.',
    ERR_INVALID_RECORD: 'A case or activity is empty.',
    'stray-quote': 'A quote mark is in the wrong place. Put the whole cell in quotes, and write each quote mark inside it twice.',
    'open-quote': 'A quoted cell starts here and never ends.',
  }

  const startOf = bytes => String.fromCharCode(...bytes.slice(0, 200)).replace(/^\u00ef\u00bb\u00bf/, '').trimStart()

  // Files that are not text or not a list of rows, by their first bytes.
  function otherKind(bytes) {
    const starts = (...values) => values.every((value, i) => bytes[i] === value)
    if (starts(0x50, 0x4b, 3, 4)) return 'It is a workbook or ZIP file. Export it as CSV, then open the CSV.'
    if (starts(0x1f, 0x8b)) return 'It is a gzip file. Unpack it first.'
    if (starts(0xff, 0xfe) || starts(0xfe, 0xff)) return 'It is UTF-16 text. Save it as UTF-8.'
    if (startOf(bytes).startsWith('<')) return 'It is an XML file. This page does not read XES logs. Use flow-check --format xes.'
    return null
  }

  function csvError(error) {
    const where = error.line ? `Line ${error.line}. ` : ''
    results.textContent = where + (error.code ? HINTS[error.reason] ?? HINTS[error.code] ?? error.message : 'Choose a UTF-8 CSV file.')
    results.focus()
  }

  // Fill the column choices from the header. False when the header cannot be used.
  function readColumns(separator) {
    const {headers, columns, delimiter, line} = globalThis.csvMapping(csvText, separator)
    $('csv-delimiter').value = Object.keys(SEPARATORS).find(name => SEPARATORS[name] === delimiter)
    const usable = headers.length >= 3 && headers.length <= 1000 && !headers.includes('') && new Set(headers).size === headers.length
    for (const field of fields) {
      const select = $('csv-' + field)
      select.replaceChildren(...(usable ? headers : []).map(name => h('option', {value: name}, name)))
      select.value = usable ? columns[field] ?? '' : ''
    }
    form.hidden = false
    results.textContent = usable ? 'Confirm the separator, columns and preset, then check the rows.'
      : `Line ${line}. Use 3 to 1,000 distinct, named columns, or choose another separator.`
    return usable
  }

  async function openCsv(file, id) {
    $('csv').hidden = false
    $('replay').hidden = true
    form.hidden = true
    results.textContent = 'Reading the file…'
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (id !== loadId) return
      const kind = otherKind(bytes)
      if (kind) {
        results.textContent = kind
        results.focus()
        return
      }
      const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
      csvText = text
      if (readColumns()) $('csv-case').focus()
      else results.focus()
    } catch (error) {
      if (id === loadId) csvError(error)
    }
  }

  $('csv-delimiter').addEventListener('change', changeEvent => {
    changeEvent.stopPropagation() // the message below stays
    readColumns(SEPARATORS[$('csv-delimiter').value])
  })
  form.addEventListener('change', () => { results.textContent = 'Check the rows again to update the results.' })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const columns = Object.fromEntries(fields.map(key => [key, $('csv-' + key).value]))
    if (new Set(Object.values(columns)).size !== fields.length) {
      results.textContent = 'Choose a different column for each field.'
      results.focus()
      return
    }
    try {
      const delimiter = {semicolon: ';', tab: '\t', pipe: '|'}[$('csv-delimiter').value]
      const log = flow.parseCsv(csvText, {columns, delimiter})
      const policy = {rules: [flow.presetRule($('csv-preset').value)]}
      const report = flow.inspectLog(log, policy)
      const explained = flow.explainLog(report, log, policy)
      const rows = []
      let total = 0
      let checks = 0
      for (const [index, entry] of explained.cases.entries()) {
        for (const item of [...entry.checks, ...entry.rules]) {
          total++
          if (item.kind !== 'rule' && checks++ >= MAX_SHOWN) continue
          const events = log.cases[index].events
          const line = item.kind === 'rule' ? item.reset?.line : item.trigger?.line
          const resets = new Set(item.causes.flatMap(cause =>
            cause.tied?.filter(tie => tie.role === 'reset').flatMap(tie => tie.ids) ?? []))
          const lines = line ? [line] : resets.size ? events.filter(e => resets.has(e.id)).map(e => e.line)
            : [item.trigger?.line ?? events.at(-1)?.line]
          const location = lines[0] ? ` · ${lines.length > 1 ? 'Lines' : 'Line'} ${lines.join(', ')}` : ''
          rows.push(h('li', {}, h('strong', {}, entry.stream, location), h('p', {}, item.sentence)))
        }
      }
      results.replaceChildren(h('h2', {}, total ? `${plural(report.totals.cases, 'case')} · Completeness unknown` : 'No events to check'),
        ...(explained.warnings ?? []).map(warning => h('p', {class: 'warning'}, h('strong', {}, 'Check the file: '), warning.sentence)),
        ...(total > rows.length ? [h('p', {}, `Showing ${rows.length} of ${total} results, including all pending findings.`)] : []), h('ul', {}, rows))
      results.focus()
    } catch (error) { csvError(error) }
  })
  document.addEventListener('dragover', event => event.preventDefault())
  document.addEventListener('drop', event => {
    event.preventDefault()
    const file = event.dataTransfer.files[0]
    if (file) openFile(file)
  })

  async function openFile(file) {
    const id = ++loadId
    csvText = ''
    $('csv').hidden = true
    $('replay').hidden = false
    const opener = fileOpener ?? document.activeElement
    fileOpener = null
    Object.assign(state, {phase: 'loading', sample: null, undo: [], recovery: null, retired: null, rollback: null, inserted: new Set()})
    if (!$('sample').querySelector('[value="file"]')) $('sample').append(h('option', {value: 'file'}, 'Your file'))
    $('sample').value = 'file'
    render()
    const refuse = text => {
      state.phase = 'failed'
      state.failure = text
    }
    try {
      if (file.size > flow.LIMITS.maxInputBytes) return refuse('It is larger than 1 MB. Take a shorter part of the history.')
      if (/\.(?:csv|tsv)$/i.test(file.name) || /^text\/(?:csv|tab-separated-values)$/.test(file.type)) return openCsv(file, id)
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (id !== loadId) return
      const kind = otherKind(bytes)
      if (kind) return refuse(kind)
      if (/\.txt$/i.test(file.name) && !startOf(bytes).startsWith('{')) return openCsv(file, id)
      let text
      try {
        text = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
      } catch {
        return refuse('It is not UTF-8 text.')
      }
      await new Promise(done => setTimeout(done, 250))
      if (id !== loadId) return
      const data = globalThis.parseStrictJson(text)
      if (!Array.isArray(data?.events) || data.policy === null || typeof data.policy !== 'object') return refuse('It has no list of “events” or no “policy”.')
      flow.policyDigest(data.policy)
      const missing = flow.normalizeRanges(data.missing ?? [])
      Object.assign(state, {phase: 'ready', events: data.events.map(e => ({...e})), missing, policy: data.policy, proposal: 0, selected: null})
      evaluate()
      if (result.error && !state.events.every(e => typeof e.step === 'string' && Number.isSafeInteger(e.seq))) refuse('Some events have no step or no position in the order.')
    } catch (error) {
      refuse(error instanceof SyntaxError ? 'It is not valid JSON.' : error?.reason === 'duplicate-key' ? 'It repeats a key in one JSON object.' : (error?.code === 'ERR_INVALID_RANGE' || error?.code === 'ERR_RANGE_LIMIT') ? 'The list of missing ranges is not valid.' : 'Its rules are not valid.')
    } finally {
      if (id !== loadId || !$('csv').hidden) return
      render()
      const lost = opener && opener !== document.body && !opener.isConnected
      if (lost && (!document.activeElement || document.activeElement === document.body)) {
        const target = state.phase === 'failed'
          ? document.querySelector('#view-timeline .panel.state .actions button')
          : document.querySelector('#view-timeline [aria-pressed="true"]')
            ?? document.querySelector('#view-timeline .panel.state .actions button')
            ?? $('open-file')
        target?.focus()
      }
    }
  }
  $('open-file').addEventListener('click', () => promptFile($('open-file')))
  $('file').addEventListener('change', changeEvent => {
    const [file] = changeEvent.target.files
    changeEvent.target.value = ''
    if (file) openFile(file)
  })

  const applyTheme = dark => {
    document.documentElement.classList.toggle('dark', dark)
    $('theme').querySelector('span').textContent = dark ? 'Light appearance' : 'Dark appearance'
  }
  $('theme').addEventListener('click', () => applyTheme(!document.documentElement.classList.contains('dark')))
  applyTheme(globalThis.matchMedia('(prefers-color-scheme: dark)').matches)

  let resized
  addEventListener('resize', () => {
    clearTimeout(resized)
    resized = setTimeout(() => { if (state.view === 'timeline') fit?.() }, 120)
  })

  const asked = location.hash.slice(1).split('/') // for example #lost/time
  if (VIEWS.includes(asked[1])) state.view = asked[1]
  choose(SAMPLES[asked[0]] ? asked[0] : 'approved')
})()
