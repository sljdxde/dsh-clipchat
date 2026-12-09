import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createDsmlFilter, StreamIdleTimeoutError, withIdleTimeout } from '../lib/stream.js'

/** Drain one async iterable into an array. */
async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

test('idle wrapper passes every chunk through and stops at done', async () => {
  async function* stream() {
    yield { type: 'a' }
    yield { type: 'b' }
  }
  assert.deepEqual(await collect(withIdleTimeout(stream(), { idleMs: 100 })), [{ type: 'a' }, { type: 'b' }])
})

test('a silent provider raises the idle timeout and invokes the abort hook', async () => {
  let aborted = false
  const stuck = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise(() => {}),
      return: async () => ({ done: true }),
    }),
  }
  await assert.rejects(
    collect(withIdleTimeout(stuck, { idleMs: 10, onTimeout: () => { aborted = true } })),
    StreamIdleTimeoutError,
  )
  assert.equal(aborted, true)
})

test('a provider error propagates unchanged', async () => {
  const failing = {
    [Symbol.asyncIterator]: () => ({
      next: async () => { throw new Error('provider down') },
    }),
  }
  await assert.rejects(
    collect(withIdleTimeout(failing, { idleMs: 100 })),
    /provider down/,
  )
})

test('a provider whose close throws still times out cleanly', async () => {
  const stuck = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise(() => {}),
      return: () => { throw new Error('cannot close') },
    }),
  }
  await assert.rejects(
    collect(withIdleTimeout(stuck, { idleMs: 10 })),
    StreamIdleTimeoutError,
  )
})

/** Feed chunks through a filter and collect everything visible. */
function filtered(chunks) {
  const filter = createDsmlFilter()
  let out = ''
  for (const chunk of chunks) out += filter.push(chunk)
  out += filter.flush()
  return { out, sawMarkup: filter.sawMarkup }
}

test('DSML tool calls are removed across chunk boundaries', () => {
  const start = '<||DSML||calls>\n<||DSML||invoke name="web_search">\n'
  const middle = '<||DSML||parameter name="query" string="true">latest model</||DSML||parameter>\n'
  const end = '</||DSML||invoke>\n</||DSML||calls>\n'
  const result = filtered([
    `Before\n${start}`,
    middle,
    end,
    'The visible answer.',
  ])
  assert.equal(result.sawMarkup, true)
  assert.match(result.out, /Before/)
  assert.match(result.out, /The visible answer[.]/)
  assert.doesNotMatch(result.out, /DSML|web_search|latest model/)
})

test('DSML markers split mid-tag never leak partial text', () => {
  const result = filtered([
    'Hello <||DS',
    'ML||calls><||DSML||invoke name="web_search"></||DSML||invoke></||DSML||calls> World',
  ])
  assert.equal(result.out, 'Hello  World')
  assert.equal(result.sawMarkup, true)
})

test('a DSML-only answer is empty and an unterminated block is discarded', () => {
  const complete = filtered([
    '<||DSML||calls><||DSML||invoke name="web_search"></||DSML||invoke></||DSML||calls>',
  ])
  assert.equal(complete.out, '')
  assert.equal(complete.sawMarkup, true)

  const open = filtered(['<||DSML||calls><||DSML||invoke name="web_search">'])
  assert.equal(open.out, '')
  assert.equal(open.sawMarkup, true)
})

test('a final partial start marker is dropped, while ordinary tail text remains', () => {
  assert.equal(filtered(['ok <||DS']).out, 'ok ')
  assert.equal(filtered(['plain tail']).out, 'plain tail')
})

test('an unwrapped invoke block is also removed', () => {
  const result = filtered([
    '<||DSML||invoke name="web_search">',
    '<||DSML||parameter name="query">x</||DSML||parameter>',
    '</||DSML||invoke>',
    'visible',
  ])
  assert.equal(result.out, 'visible')
  assert.equal(result.sawMarkup, true)
})

test('an unknown DSML opener is discarded at flush', () => {
  const result = filtered(['<||DSML||unknown>hidden'])
  assert.equal(result.out, '')
  assert.equal(result.sawMarkup, true)
})
