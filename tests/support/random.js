// Seeded generators for property tests. Deterministic: the same seed gives the same cases.
export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const pick = (random, list) => list[Math.floor(random() * list.length)]

export const STEPS = ['test', 'review', 'change', 'deploy']

export const POLICIES = [
  {scope: 's', complete: true, rules: [{id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'}]},
  {scope: 's', complete: true, rules: [{id: 'release', before: 'deploy', require: ['test', 'review']}]},
  {scope: 's', complete: true, rules: [
    {id: 'release', before: 'deploy', require: ['test', 'review'], reset: 'change'},
    {id: 'once', before: 'deploy', require: ['review']}]},
  {scope: 's', complete: true, rules: [
    {id: 'ship', before: 'deploy', require: ['test'], reset: 'change'},
    {id: 'approve', before: 'change', require: ['review'], reset: 'deploy'}]},
]

// A random window: each position is empty, observed or lost. At most `maxHidden` lost positions.
// Ranges are emitted split, duplicated and overlapping on purpose, to exercise normalization.
export function randomWindow(random, {length = 8, maxHidden = 3} = {}) {
  const size = 1 + Math.floor(random() * length)
  const events = []
  const lost = []
  for (let seq = 0; seq < size; seq++) {
    const roll = random()
    if (roll < 0.2) continue
    if (roll < 0.4 && lost.length < maxHidden) lost.push(seq)
    else events.push({id: seq + 1, stream: 's', step: pick(random, STEPS), seq})
  }
  const missing = []
  for (const seq of lost) {
    const roll = random()
    if (roll < 0.3 && missing.length && missing[missing.length - 1][1] === seq - 1) missing[missing.length - 1][1] = seq
    else missing.push([seq, seq])
    if (roll > 0.85) missing.push([seq, seq])
  }
  const policy = {...pick(random, POLICIES), complete: random() > 0.15}
  return {events, policy, missing: missing.reverse()}
}

// Insert exact replays (with unrelated metadata) at random positions.
export function withReplays(random, events) {
  const out = [...events]
  for (const event of events) if (random() < 0.3) out.push({...event, replay: true})
  return out
}
