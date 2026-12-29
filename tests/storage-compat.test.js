import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import * as current from '../index.js'

// Optional module entry points exercise both directions against earlier readers and writers.
// Golden hashes pin the same bytes in a standalone checkout.
const previous = process.env.FLOW_PREVIOUS ? await import(process.env.FLOW_PREVIOUS) : current
const rollback = process.env.FLOW_ROLLBACK ? await import(process.env.FLOW_ROLLBACK) : previous
const policy = {scope: 's', complete: true, rules: [{id: 'release', before: 'publish', require: ['review'], reset: 'edit'}]}
const event = (step, seq) => ({stream: 's', step, seq, id: seq + 1})
const inputs = Array.from({length: 12}, (_, i) => Array.from({length: i + 1}, (_, seq) =>
  event(['review', 'edit', 'publish', 'note'][seq % 4], seq)))

test('journal replay preserves the previous write digest', async () => {
  const hash = createHash('sha256')
  for (const events of inputs) {
    const base = previous.createMemoryStore()
    const store = {...base, append(stream, text, context) {
      hash.update(JSON.stringify(context))
      return base.append(stream, text, context)
    }}
    await (await previous.openFlow({store, policy})).append(events)
    const reopened = await current.openFlow({store, policy})
    assert.equal((await reopened.append([event('publish', events.length)])).batch, 2)
    await reopened.checkpoint()
    const checkpointStore = previous.createMemoryStore()
    await (await previous.openFlow({store: checkpointStore, policy})).append(events)
    await (await current.openFlow({store: checkpointStore, policy})).checkpoint()
    assert.equal((await checkpointStore.load('s')).journal.length, 0)
  }
  assert.equal(hash.digest('hex'), 'b2a8c17122d49d68da3e293ceea57573073563574bc8a3375897fe78d3603804')
})

test('checkpoint bytes remain readable on rollback', async () => {
  const hash = createHash('sha256')
  for (const events of inputs) {
    const store = current.createMemoryStore()
    const writer = await current.openFlow({store, policy})
    await writer.append(events)
    hash.update(JSON.stringify(await store.load('s')))
    await writer.checkpoint()
    for (const version of new Set([previous, rollback])) {
      const reader = await version.openFlow({store, policy})
      assert.deepEqual(reader.snapshot, writer.snapshot)
    }
    hash.update(JSON.stringify(await store.load('s')))
  }
  assert.equal(hash.digest('hex'), '4e4cdaf417d469a8226c34a9039adbfea7d0050c18a6d0ccaa79da54477b5c5f')
})

test('explanations without comparable fingerprints preserve legacy results', () => {
  const hash = createHash('sha256')
  for (const events of inputs) {
    const {snapshot} = previous.resumeInspect(previous.createSnapshot(policy, {maxIdentityEntries: 0}), events, policy)
    const report = previous.inspectWindow(events, policy)
    for (const context of [{events}, {snapshot}, {events, snapshot}, {events: events.slice(1)}]) {
      const {historyFingerprint, ...legacy} = report
      const actual = current.explainReport(legacy, policy, context)
      assert.deepEqual(actual, previous.explainReport(legacy, policy, context))
      hash.update(JSON.stringify(actual))
    }
  }
  assert.equal(hash.digest('hex'), '3486b327e0ce2fcc6cf0b8715099d284dd8c6cc9aacc65d6d9202dad06cb2ee9')
})
