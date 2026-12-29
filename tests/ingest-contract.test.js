import test from 'node:test'
import assert from 'node:assert/strict'
import {FlowError, LIMITS} from '../index.js'
import {fail} from '../src/errors.js'

test('log and history errors: fixed code, optional one-based line, never caller text', () => {
  for (const [message, code] of [
    ['malformed log', 'ERR_MALFORMED_LOG'], ['invalid record', 'ERR_INVALID_RECORD'],
    ['invalid timestamp', 'ERR_INVALID_TIMESTAMP'], ['unknown column', 'ERR_UNKNOWN_COLUMN'],
    ['object type required', 'ERR_OBJECT_TYPE'], ['lifecycle required', 'ERR_LIFECYCLE'],
    ['conflicting order', 'ERR_CONFLICTING_ORDER'], ['unknown preset', 'ERR_UNKNOWN_PRESET'],
    ['log limit', 'ERR_LOG_LIMIT'], ['history limit', 'ERR_HISTORY_LIMIT'],
    ['line limit', 'ERR_LINE_LIMIT'], ['checkpoint mismatch', 'ERR_CHECKPOINT_MISMATCH'],
    ['invalid stream', 'ERR_INVALID_STREAM'],
  ]) {
    for (const line of [1, 42, Number.MAX_SAFE_INTEGER]) {
      const error = new FlowError(message, line)
      assert.equal(error.message, message)
      assert.equal(error.cause, undefined)
      assert.deepEqual({...error}, {line, code})
      assert.throws(() => fail(message, line), {name: 'FlowError', code, line, message})
    }
    for (const line of [undefined, null, -1, -0, 0, 1.2, 2 ** 53, NaN, Infinity, 'SECRET', {text: 'SECRET'}]) {
      const error = new FlowError(message, line)
      assert.equal(Object.hasOwn(error, 'line'), false)
      assert.deepEqual({...error}, {code})
      assert.equal(error.message, message)
      assert(!String(error.stack).includes('SECRET'))
    }
  }
  assert.throws(() => new FlowError('malformed log at SECRET', 7), TypeError)
})

test('ingestion, history and streaming ceilings do not raise the original JSON CLI budget', () => {
  assert(Object.isFrozen(LIMITS))
  const expected = {maxInputBytes: 1048576, maxLogBytes: 67108864, maxLogEvents: 1000000,
    maxHistoryEvents: 1000000, maxRevisions: 100000, maxLineBytes: 65536, maxStreams: 10000, maxStreamStateBytes: 67108864}
  for (const [name, value] of Object.entries(expected)) assert.equal(LIMITS[name], value, name)
})
