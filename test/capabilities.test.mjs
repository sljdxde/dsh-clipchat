import { test } from 'node:test'
import assert from 'node:assert/strict'

import { collectToolSchemas, executeToolRound, prefetchWebResults } from '../lib/capabilities.js'

/** Context exposing the services a test declares. */
function contextOf({ tools, web } = {}) {
  return { get: (name) => ({ tools, web })[name] }
}

/** One tool call. */
function callOf({ id = 'call-1', name = 'web_search', args = {} } = {}) {
  return { type: 'tool-call', id, name, arguments: JSON.stringify(args) }
}

test('no services means no tools', async () => {
  assert.deepEqual(await collectToolSchemas(contextOf(), 'deepseek'), [])
})

test('web tools appear only when their providers are ready', async () => {
  const web = {
    search: async () => ({ sources: [] }),
    fetch: async () => ({ body: { kind: 'text', content: '' } }),
    searchReady: async () => true,
    fetchReady: async () => false,
  }
  const schemas = await collectToolSchemas(contextOf({ web }), 'deepseek')
  assert.deepEqual(schemas.map((schema) => schema.name), ['web_search'])

  const unready = {
    search: async () => ({ sources: [] }),
    searchReady: async () => { throw new Error('no search key') },
  }
  assert.deepEqual(await collectToolSchemas(contextOf({ web: unready }), 'deepseek'), [])
})

test('host tools are advertised except the web pair clipchat implements', async () => {
  const tools = {
    getAll: () => [
      { name: 'web_search', description: 'host copy', parameters: { type: 'object' } },
      { name: 'lookup', description: 'Look up a fact', parameters: { type: 'object' } },
    ],
  }
  const schemas = await collectToolSchemas(contextOf({ tools }), 'deepseek')
  assert.deepEqual(schemas.map((schema) => schema.name), ['lookup'])
  assert.equal(schemas[0].description, 'Look up a fact')
})

test('host tool declarations are deduped, name-checked and capped', async () => {
  const definitions = [
    { name: 'dup', description: 'first', parameters: { type: 'object' } },
    { name: 'dup', description: 'second', parameters: { type: 'object' } },
    { name: 'bad.name', description: 'dots are not provider-safe', parameters: { type: 'object' } },
    { name: 'x'.repeat(65), description: 'too long', parameters: { type: 'object' } },
    ...Array.from({ length: 20 }, (_, index) => ({
      name: `tool-${index}`,
      description: 'one tool',
      parameters: { type: 'object' },
    })),
  ]
  const schemas = await collectToolSchemas(contextOf({ tools: { getAll: () => definitions } }), 'deepseek')
  const hosts = schemas.map((schema) => schema.name)

  assert.equal(hosts.length, 12, 'the host catalog is capped')
  assert.equal(new Set(hosts).size, hosts.length, 'names are unique')
  assert.equal(hosts.includes('dup'), true)
  assert.equal(hosts.includes('bad.name'), false)
  assert.equal(hosts.includes('x'.repeat(65)), false)
})

test('an oversized host schema is left out of the budget', async () => {
  const huge = {
    name: 'huge',
    description: 'd'.repeat(50000),
    parameters: { type: 'object' },
  }
  const schemas = await collectToolSchemas(contextOf({ tools: { getAll: () => [huge] } }), 'deepseek')
  assert.deepEqual(schemas, [])
})

test('an unreadable host registry leaves the web tools intact', async () => {
  const tools = { getAll: () => { throw new Error('no root') } }
  const web = {
    search: async () => ({ sources: [] }),
    searchReady: async () => true,
  }
  const schemas = await collectToolSchemas(contextOf({ tools, web }), 'deepseek')
  assert.deepEqual(schemas.map((schema) => schema.name), ['web_search'])
})

test('a throwing fetch readiness check only drops web_fetch', async () => {
  const web = {
    search: async () => ({ sources: [] }),
    fetch: async () => ({ body: { kind: 'text', content: '' } }),
    searchReady: async () => true,
    fetchReady: async () => { throw new Error('no fetch key') },
  }
  const schemas = await collectToolSchemas(contextOf({ web }), 'deepseek')
  assert.deepEqual(schemas.map((schema) => schema.name), ['web_search'])
})

test('web_search merges queries and keeps one entry per URL', async () => {
  const requests = []
  const web = {
    search: async (request) => {
      requests.push(request)
      return {
        content: `summary for ${request.query}`,
        sources: [
          { url: 'https://example.com/a', title: 'A', summary: 'first source' },
          { url: 'https://example.com/a', title: 'A again', snippet: 'duplicate' },
        ],
      }
    },
  }
  const outcomes = await executeToolRound(
    [callOf({ args: { queries: ['q1', 'q2'] } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )

  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].isError, false)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests.map((request) => request.llmProvider), ['deepseek', 'deepseek'])
  const text = outcomes[0].content[0].text
  assert.match(text, /summary for q1/)
  assert.match(text, /summary for q2/)
  assert.equal(text.match(/example\.com\/a/gu).length, 1, 'the duplicate URL appears once')
})

test('web_search rejects an empty query list', async () => {
  const web = { search: async () => ({ sources: [] }) }
  const outcomes = await executeToolRound(
    [callOf({ args: { queries: [] } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(outcomes[0].isError, true)
  assert.match(outcomes[0].content[0].text, /queries/)
})

test('web_search reports invalid arguments as JSON and a missing seam', async () => {
  const web = { search: async () => ({ sources: [] }) }
  const invalid = await executeToolRound(
    [callOf({ args: {} })],
    {
      ctx: contextOf({ web }),
      provider: 'deepseek',
      signal: new AbortController().signal,
    },
  )
  assert.equal(invalid[0].isError, true)

  const broken = {
    ...callOf({ args: {} }),
    arguments: '{not json',
  }
  const brokenArgs = await executeToolRound(
    [broken],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(brokenArgs[0].isError, true)

  const missing = await executeToolRound(
    [callOf({ args: { queries: ['q'] } })],
    { ctx: contextOf(), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.match(missing[0].content[0].text, /联网搜索不可用/)
})

test('a failed search becomes an error result the model can read', async () => {
  const web = { search: async () => { throw new Error('search backend down') } }
  const outcomes = await executeToolRound(
    [callOf({ args: { queries: ['q'] } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(outcomes[0].isError, true)
  assert.match(outcomes[0].content[0].text, /搜索失败/)
  assert.match(outcomes[0].content[0].text, /search backend down/)
})

test('multiple search queries run in parallel', async () => {
  let started = 0
  const both = Promise.withResolvers()
  const web = {
    search: async () => {
      started += 1
      if (started === 2) both.resolve()
      await both.promise
      return { sources: [] }
    },
  }
  const work = executeToolRound(
    [callOf({ args: { queries: ['q1', 'q2'] } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  const raced = await Promise.race([
    work.then(() => 'done'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 300)),
  ])
  // Unblock a serial implementation before asserting, so a failure leaves no
  // pending work behind.
  both.resolve()
  await work
  assert.equal(raced, 'done', 'a serial implementation would never start the second query')
  assert.equal(started, 2)
})

test('web_fetch returns readable text for html and text bodies', async () => {
  const web = {
    fetch: async ({ url }) => ({
      url,
      statusCode: 200,
      body: { kind: 'html', content: '<h1>Title</h1><script>bad()</script><p>Body &amp; more</p>' },
    }),
  }
  const outcomes = await executeToolRound(
    [callOf({ name: 'web_fetch', args: { url: 'https://example.com/page' } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  const text = outcomes[0].content[0].text
  assert.equal(outcomes[0].isError, false)
  assert.match(text, /HTTP 200 https:\/\/example\.com\/page/)
  assert.match(text, /Title/)
  assert.match(text, /Body & more/)
  assert.doesNotMatch(text, /bad\(\)/)
})

test('web_fetch rejects bad URLs, a missing seam and a failed fetch', async () => {
  const web = {
    fetch: async ({ url }) => {
      if (url.includes('boom')) throw new Error('network down')
      return { url, statusCode: 200, body: { kind: 'text', content: 'ok' } }
    },
  }
  const invalid = await executeToolRound(
    [callOf({ name: 'web_fetch', args: { url: 'ftp://example.com' } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(invalid[0].isError, true)
  assert.match(invalid[0].content[0].text, /http\(s\)/)

  const missing = await executeToolRound(
    [callOf({ name: 'web_fetch', args: { url: 'https://example.com' } })],
    { ctx: contextOf(), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.match(missing[0].content[0].text, /网页抓取不可用/)

  const failed = await executeToolRound(
    [callOf({ name: 'web_fetch', args: { url: 'https://example.com/boom' } })],
    { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(failed[0].isError, true)
  assert.match(failed[0].content[0].text, /抓取失败/)
})

test('host calls run in one batch and return per-call outcomes', async () => {
  const batches = []
  const tools = {
    execute: async (input) => {
      batches.push(input)
      return {
        results: input.calls.map((call) => ({
          callId: call.id,
          result: { isError: false, content: [{ type: 'text', text: `ran ${call.name}` }] },
        })),
      }
    },
  }
  const calls = [
    callOf({ id: 'call-a', name: 'lookup', args: { q: 1 } }),
    callOf({ id: 'call-b', name: 'read', args: {} }),
  ]
  const outcomes = await executeToolRound(calls, {
    ctx: contextOf({ tools }),
    provider: 'deepseek',
    signal: new AbortController().signal,
  })

  assert.equal(batches.length, 1)
  assert.deepEqual(batches[0].calls.map((call) => call.name), ['lookup', 'read'])
  assert.deepEqual(outcomes.map((outcome) => outcome.callId), ['call-a', 'call-b'])
  assert.match(outcomes[1].content[0].text, /ran read/)
})

test('a missing host tool service becomes a readable per-call error', async () => {
  const outcomes = await executeToolRound(
    [callOf({ id: 'call-x', name: 'lookup', args: {} })],
    { ctx: contextOf(), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(outcomes[0].isError, true)
  assert.match(outcomes[0].content[0].text, /工具 lookup 无法执行/)
})

test('a host batch that omits a result gets a per-call error', async () => {
  const tools = {
    execute: async (input) => ({
      results: [{
        callId: input.calls[0].id,
        result: { isError: false, content: [{ type: 'text', text: 'only the first' }] },
      }],
    }),
  }
  const outcomes = await executeToolRound(
    [callOf({ id: 'call-a', name: 'lookup' }), callOf({ id: 'call-b', name: 'read' })],
    { ctx: contextOf({ tools }), provider: 'deepseek', signal: new AbortController().signal },
  )
  assert.equal(outcomes[0].isError, false)
  assert.equal(outcomes[1].isError, true)
  assert.match(outcomes[1].content[0].text, /没有返回结果/)
})

test('a large host catalog is collected in one pass', async () => {
  const definitions = Array.from({ length: 800 }, (_, index) => ({
    name: `tool-${index}`,
    description: 'one tool',
    parameters: { type: 'object' },
  }))
  let calls = 0
  const tools = {
    getAll: () => {
      calls += 1
      return definitions
    },
  }
  const started = performance.now()
  const schemas = await collectToolSchemas(contextOf({ tools }), 'deepseek')
  const elapsed = performance.now() - started

  assert.equal(calls, 1, 'the catalog is read once per ask')
  assert.equal(schemas.length, 12, 'the declaration stays small even for a huge catalog')
  assert.ok(elapsed < 500, `collecting 800 tools took ${elapsed.toFixed(1)}ms`)
})

test('tool results stay inside their cost budgets', async () => {
  const web = {
    search: async () => ({
      sources: [{ url: 'https://example.com', title: 'Long', summary: 'x'.repeat(5000) }],
    }),
    fetch: async ({ url }) => ({
      url,
      statusCode: 200,
      body: { kind: 'text', content: 'y'.repeat(200000) },
    }),
  }
  const outcomes = await executeToolRound([
    callOf({ id: 'search', args: { queries: ['q'] } }),
    callOf({ id: 'fetch', name: 'web_fetch', args: { url: 'https://example.com/long' } }),
  ], { ctx: contextOf({ web }), provider: 'deepseek', signal: new AbortController().signal })

  const searchText = outcomes[0].content[0].text
  const excerptLine = searchText.split('\n').find((line) => line.startsWith('  '))
  assert.ok(excerptLine.trim().length <= 600, 'one source excerpt is clipped to 600 characters')
  assert.ok(outcomes[1].content[0].text.length <= 12000, 'one fetched page is clipped to 12000 characters')
})

test('a hanging readiness check only drops the web tools', async () => {
  const web = {
    search: async () => ({ sources: [] }),
    searchReady: () => new Promise(() => {}),
  }
  const schemas = await collectToolSchemas(contextOf({ web }), 'deepseek', { timeouts: { schema: 10 } })
  assert.deepEqual(schemas, [])
})

test('a hanging search becomes a timeout result', async () => {
  const web = { search: () => new Promise(() => {}) }
  const outcomes = await executeToolRound(
    [callOf({ args: { queries: ['q'] } })],
    {
      ctx: contextOf({ web }),
      provider: 'deepseek',
      signal: new AbortController().signal,
      timeouts: { search: 10 },
    },
  )
  assert.equal(outcomes[0].isError, true)
  assert.match(outcomes[0].content[0].text, /联网搜索超时/)
})

test('a hanging fetch becomes a timeout result', async () => {
  const web = { fetch: () => new Promise(() => {}) }
  const outcomes = await executeToolRound(
    [callOf({ name: 'web_fetch', args: { url: 'https://example.com' } })],
    {
      ctx: contextOf({ web }),
      provider: 'deepseek',
      signal: new AbortController().signal,
      timeouts: { fetch: 10 },
    },
  )
  assert.equal(outcomes[0].isError, true)
  assert.match(outcomes[0].content[0].text, /网页抓取超时/)
})

test('a hanging host batch becomes a timeout result', async () => {
  const tools = { execute: () => new Promise(() => {}) }
  const outcomes = await executeToolRound(
    [callOf({ id: 'call-x', name: 'lookup', args: {} })],
    {
      ctx: contextOf({ tools }),
      provider: 'deepseek',
      signal: new AbortController().signal,
      timeouts: { host: 10 },
    },
  )
  assert.equal(outcomes[0].isError, true)
  assert.match(outcomes[0].content[0].text, /工具执行超时/)
})

test('prefetch returns rendered sources and null on failure', async () => {
  const web = {
    search: async () => ({
      sources: [{ url: 'https://example.com/latest', title: 'Latest', summary: 'the newest model' }],
    }),
  }
  const text = await prefetchWebResults(contextOf({ web }), 'deepseek', '谷歌最新模型')
  assert.match(text, /example\.com\/latest/)
  assert.match(text, /the newest model/)

  const broken = { search: async () => { throw new Error('down') } }
  assert.equal(await prefetchWebResults(contextOf({ web: broken }), 'deepseek', 'q'), null)
})

test('prefetch reuses a recent search result', async () => {
  let calls = 0
  const web = {
    search: async () => {
      calls += 1
      return { sources: [{ url: 'https://example.com/cached', title: 'Cached', summary: 'kept' }] }
    },
  }
  const cache = new Map()
  const first = await prefetchWebResults(contextOf({ web }), 'deepseek', 'same question', undefined, { cache })
  const second = await prefetchWebResults(contextOf({ web }), 'deepseek', 'same question', undefined, { cache })
  assert.equal(calls, 1)
  assert.equal(first, second)
})

test('a failed search is remembered briefly instead of retried', async () => {
  let calls = 0
  const web = {
    search: async () => {
      calls += 1
      throw new Error('search down')
    },
  }
  const cache = new Map()
  assert.equal(await prefetchWebResults(contextOf({ web }), 'deepseek', 'q', undefined, { cache }), null)
  assert.equal(await prefetchWebResults(contextOf({ web }), 'deepseek', 'q', undefined, { cache }), null)
  assert.equal(calls, 1, 'the failure is cached for the negative TTL')
})

test('an unready provider is skipped before any search call', async () => {
  let searches = 0
  const web = {
    searchReady: async () => false,
    search: async () => {
      searches += 1
      return { sources: [] }
    },
  }
  const cache = new Map()
  const started = performance.now()
  const text = await prefetchWebResults(contextOf({ web }), 'deepseek', 'q', undefined, {
    cache,
    readyTimeoutMs: 10,
  })
  const elapsed = performance.now() - started
  assert.equal(text, null)
  assert.equal(searches, 0)
  assert.ok(elapsed < 100, `readiness skip took ${elapsed.toFixed(1)}ms`)
})

test('a readiness check that throws skips the search without surfacing an error', async () => {
  let searches = 0
  const web = {
    searchReady: async () => { throw new Error('no search key') },
    search: async () => {
      searches += 1
      return { sources: [] }
    },
  }
  assert.equal(await prefetchWebResults(contextOf({ web }), 'deepseek', 'q', undefined, {
    readyTimeoutMs: 10,
  }), null)
  assert.equal(searches, 0)
})

test('injected web context is clipped to its budget', async () => {
  const web = {
    search: async () => ({
      content: 'summary '.repeat(3000),
      sources: [{ url: 'https://example.com', title: 'Long', summary: 'x'.repeat(5000) }],
    }),
  }
  const text = await prefetchWebResults(contextOf({ web }), 'deepseek', 'q')
  assert.ok(text.length <= 6000, `web context kept ${text.length} characters`)
})

test('cached searches stay fast across repeats', async () => {
  const web = {
    search: async () => ({ sources: [{ url: 'https://example.com', title: 'T', summary: 'kept' }] }),
  }
  const cache = new Map()
  await prefetchWebResults(contextOf({ web }), 'deepseek', 'q', undefined, { cache })
  const started = performance.now()
  for (let index = 0; index < 100; index += 1) {
    await prefetchWebResults(contextOf({ web }), 'deepseek', 'q', undefined, { cache })
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < 100, `100 cached lookups took ${elapsed.toFixed(1)}ms`)
})
