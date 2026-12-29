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

// Start collision tests with a checkpoint whose forgotten prefix cannot be reconstructed.
export async function legacyCheckpoint(policy, first) {
  const {createMemoryStore, openFlow} = await import('../../index.js')
  const base = createMemoryStore()
  let digest
  const store = {...base, checkpoint(stream, text, context) {
    digest = context.digest
    return base.checkpoint(stream, text, context)
  }}
  const flow = await openFlow({policy, store, maxIdentityEntries: 0})
  await flow.append([{...first, id: 'older', step: 'note'}, {...first, seq: 1}])
  await flow.checkpoint()
  const {checkpoint} = await store.load(policy.scope)
  return {checkpoint, batch: 1, rows: [], digest}
}
