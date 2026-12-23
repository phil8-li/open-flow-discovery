// A deterministic history in 12 batches, with gaps, resets and replays, for the crash tests.
import {rng, pick, STEPS, POLICIES} from './random.js'

export const policy = {...POLICIES[2], version: 'r1'}

export function makeBatches(seed, count, {id = seq => seq + 1} = {}) {
  const random = rng(seed)
  const batches = []
  let seq = 0
  for (let b = 0; b < count; b++) {
    const events = []
    const missing = []
    for (let i = 0; i < 4; i++) {
      if (random() < 0.15) missing.push([seq, seq++])
      events.push({id: id(seq), stream: 's', step: pick(random, STEPS), seq: seq++})
    }
    if (random() < 0.3) events.push({...events[0], note: 'delivered twice'})
    batches.push([events, missing.length ? {missing} : undefined])
  }
  return batches
}

export const batches = makeBatches(99, 12)
