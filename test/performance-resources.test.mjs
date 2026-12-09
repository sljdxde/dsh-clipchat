/**
 * Performance and bounded-resource regression checks.
 *
 * Budgets are deliberately generous: CI runs files concurrently and coverage
 * instrumentation slows code down. They catch accidental quadratic work,
 * unbounded caches and runaway timer/material growth, not micro-regressions.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

import { loadBundle, makeReact } from './helpers/load-client.mjs'
import { createDsmlFilter } from '../lib/stream.js'
import { prefetchWebResults } from '../lib/capabilities.js'

const { definition } = await loadBundle()
const plugin = definition.factory(() => makeReact())
const t = plugin.__test

test('cumulative markdown rendering stays within its stream budget', () => {
  let text = ''
  const started = performance.now()
  for (let index = 0; index < 2000; index += 1) {
    text += `第${index}个词。`
    t.answerView(text)
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < 5000, `2,000 cumulative answers took ${elapsed.toFixed(1)}ms`)
})

test('DSML filtering stays linear across a long stream', () => {
  const filter = createDsmlFilter()
  const started = performance.now()
  let visible = ''
  for (let index = 0; index < 5000; index += 1) {
    visible += filter.push('token ')
  }
  visible += filter.push('<||DSML||calls><||DSML||invoke name="x"></||DSML||invoke></||DSML||calls>')
  visible += filter.push('done')
  visible += filter.flush()
  const elapsed = performance.now() - started
  assert.equal(filter.sawMarkup, true)
  assert.ok(visible.includes('done'))
  assert.ok(elapsed < 1000, `5,000 stream chunks took ${elapsed.toFixed(1)}ms`)
})

test('context scope calculation stays within its budget', () => {
  const recent = Array.from({ length: 50 }, (_, index) => ({
    turn: index + 1,
    user: 'u'.repeat(800),
    assistant: 'a'.repeat(1200),
  }))
  const pieces = {
    selection: 's'.repeat(1000),
    message: 'm'.repeat(5000),
    neighbors: { user: 'n'.repeat(1000), before: 'b'.repeat(1000), after: 'a'.repeat(1000) },
    recent,
  }
  const stats = {
    turns: 50,
    tools: 200,
    summaryChars: 8000,
    chars: 40000,
    tokens: 25000,
    turnNumbers: recent.map((turn) => turn.turn),
    firstTurn: 1,
    lastTurn: 50,
    omittedTurns: 0,
  }
  const started = performance.now()
  for (let index = 0; index < 10000; index += 1) {
    t.contextRowsOf({ ...pieces, stats })
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < 2000, `10,000 context calculations took ${elapsed.toFixed(1)}ms`)
})

test('web search and rendered-answer caches stay bounded', async () => {
  const cache = new Map()
  const web = {
    searchReady: async () => true,
    search: async ({ query }) => ({
      sources: [{ url: `https://example.com/${query}`, title: query, summary: 'kept' }],
    }),
  }
  const ctx = { get: (name) => (name === 'web' ? web : undefined) }
  for (let index = 0; index < 50; index += 1) {
    await prefetchWebResults(ctx, 'deepseek', `question-${index}`, undefined, { cache })
  }
  assert.ok(cache.size <= 40, `search cache kept ${cache.size} entries`)

  const started = performance.now()
  for (let index = 0; index < 20; index += 1) t.answerView(`answer ${index}`)
  const elapsed = performance.now() - started
  assert.ok(t.answerNodeCacheSize() <= 8, 'answer node cache stayed bounded')
  assert.ok(elapsed < 500, `20 answer trees took ${elapsed.toFixed(1)}ms`)
})
