import assert from 'node:assert/strict'

export function verifyStreamRun(summary, flows, rssKiB) {
  assert.equal(summary.lines, 10000000)
  assert.equal(summary.streams, flows)
  assert.equal(summary.events, summary.lines)
  assert.equal(summary.complete, true)
  assert.equal(summary.untriggered, flows)
  for (const field of ['incomplete', 'undetermined', 'unverified', 'replayed'])
    assert.equal(summary[field], 0, field)
  const observed = flows * Math.floor((summary.lines / flows + 1) / 3)
  assert.deepEqual(summary.checks, {observed, gap: 0, unknown: 0}, 'unexpected stream checks')
  assert.ok(rssKiB > 0 && rssKiB <= 256 * 1024, `peak RSS ${rssKiB} KiB exceeds 256 MiB`)
}
