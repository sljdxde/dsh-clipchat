/**
 * Optional capability surface for one clipchat ask.
 *
 * Two sources feed it:
 *
 * - `ctx.web` backs the local `web_search` and `web_fetch` tools. The host's
 *   own web tools require a calling Agent for route readiness, and clipchat has
 *   none; the seam itself is agent-free.
 * - `ctx.tools` supplies every host tool the deployment registers. Calls run
 *   unscoped: tools that need an Agent or an interactive approval fail closed
 *   with a readable error the model can use, so the host's safety policy still
 *   owns the decision.
 *
 * @module dsh-clipchat/lib/capabilities
 */

/** Tool-call rounds one ask may take before it is stopped. */
export const MAX_TOOL_ROUNDS = 4

/** Default budgets for each capability phase. */
const DEFAULT_TIMEOUTS = Object.freeze({
  schema: 5000,
  search: 8000,
  fetch: 25000,
  host: 45000,
})

/** Host tools a quote card will declare, beyond its own web pair. */
const MAX_HOST_TOOLS = 12
/** Combined schema budget for all declared tools. */
const MAX_TOOL_SCHEMA_CHARS = 40000
/** Provider-safe tool name shape (OpenAI-compatible function names). */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u

/** Sources requested per search query. */
const SEARCH_RESULTS = 4
/** Repeat questions reuse their sources for this long. */
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000
/** A failed search is not retried for this long. */
const SEARCH_FAILURE_TTL_MS = 30 * 1000
/** Bounded cache entries (one per provider + query). */
const SEARCH_CACHE_MAX = 40
/** Characters of search output injected into one model request. */
const WEB_CONTEXT_CHARS = 6000
/** Characters kept from each source summary. */
const SUMMARY_CHARS = 600
/** Characters kept from one fetched page. */
const FETCH_CHARS = 12000
/** Characters kept from one complete tool result. */
const RESULT_CHARS = 24000

/** Names this module implements itself; host duplicates are skipped. */
const WEB_TOOL_NAMES = new Set(['web_search', 'web_fetch'])

/**
 * Settle `work` within `ms`, even when the underlying service ignores its
 * signal. A timed-out phase becomes a readable tool error, never a stuck card.
 * @param {Promise<unknown>} work - pending operation.
 * @param {number} ms - budget.
 * @param {string} label - phase name for the error text.
 * @returns {Promise<unknown>} the operation result.
 */
export async function withTimeout(work, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`)), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Combine a caller signal with a phase deadline, tolerating older runtimes. */
function deadlineOf(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (signal === undefined) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

/** Schema advertised for the local web search tool. */
export const WEB_SEARCH_SCHEMA = {
  name: 'web_search',
  description: 'Search the web for current information. Returns merged sources: title, URL and a short excerpt.',
  parameters: {
    type: 'object',
    properties: {
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: '1–4 search queries; their results are merged.',
      },
    },
    required: ['queries'],
    additionalProperties: false,
  },
}

/** Schema advertised for the local web fetch tool. */
export const WEB_FETCH_SCHEMA = {
  name: 'web_fetch',
  description: 'Fetch one URL and return its readable text for reading or citation.',
  parameters: {
    type: 'object',
    properties: { url: { type: 'string', description: 'Absolute http(s) URL.' } },
    required: ['url'],
    additionalProperties: false,
  },
}

/** Clip text to a character budget. */
function clip(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/** Parse one tool call's raw JSON arguments without throwing. */
function argumentsOf(call) {
  try {
    const parsed = JSON.parse(call.arguments)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Render an error as the text the model reads. */
function errorText(prefix, error) {
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : String(error)
  return `${prefix}：${message}`
}

/** Strip the least useful HTML before handing a page to the model. */
function readableHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/gu, ' ')
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Tools visible to one ask: the local web pair plus every host definition.
 *
 * A missing or unreadable host registry only drops host tools; the web pair
 * survives, and an unavailable web backend drops its own tool alone.
 *
 * @param {object} ctx - plugin context.
 * @param {string} provider - model route the ask uses.
 * @param {{ timeouts?: Partial<typeof DEFAULT_TIMEOUTS> }} [options] - test seams.
 * @returns {Promise<Array<Record<string, unknown>>>} schemas for `llm.stream`.
 */
export async function collectToolSchemas(ctx, provider, options = {}) {
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts ?? {}) }
  const schemas = []
  const web = ctx.get?.('web')
  if (typeof web?.search === 'function') {
    let ready = false
    try {
      ready = typeof web.searchReady !== 'function'
        || await withTimeout(web.searchReady(provider), timeouts.schema, '联网就绪检查')
    } catch {
      ready = false
    }
    if (ready) schemas.push(WEB_SEARCH_SCHEMA)
  }
  if (typeof web?.fetch === 'function') {
    let ready = false
    try {
      ready = typeof web.fetchReady !== 'function'
        || await withTimeout(web.fetchReady(provider), timeouts.schema, '联网就绪检查')
    } catch {
      ready = false
    }
    if (ready) schemas.push(WEB_FETCH_SCHEMA)
  }

  const tools = ctx.get?.('tools')
  if (typeof tools?.getAll === 'function') {
    try {
      const seen = new Set(schemas.map((schema) => schema.name))
      let budget = JSON.stringify(schemas).length
      let hostCount = 0
      for (const definition of tools.getAll()) {
        if (definition === null || typeof definition !== 'object') continue
        const { name, description, parameters } = definition
        if (typeof name !== 'string' || name.length === 0 || WEB_TOOL_NAMES.has(name)) continue
        if (!TOOL_NAME.test(name) || seen.has(name)) continue
        const schema = {
          name,
          description: typeof description === 'string' ? description : '',
          parameters: parameters ?? { type: 'object' },
        }
        const size = JSON.stringify(schema).length
        if (hostCount >= MAX_HOST_TOOLS) break
        if (budget + size > MAX_TOOL_SCHEMA_CHARS) continue
        seen.add(name)
        hostCount += 1
        budget += size
        schemas.push(schema)
      }
    } catch {
      /* No usable root registry: the web pair above is still offered. */
    }
  }
  return schemas
}

/**
 * Search on behalf of the user when model-side tool calling is unavailable.
 *
 * This is the fallback path: the card still gives the model current sources,
 * it just cannot ask for more of them.
 *
 * @param {object} ctx - plugin context.
 * @param {string} provider - model route.
 * @param {string} question - user question.
 * @param {AbortSignal} signal - cancellation.
 * @param {{ cache?: Map<string, { text: string | null, at: number }>, readyTimeoutMs?: number }} [options] - optional result cache and readiness budget.
 * @returns {Promise<string | null>} rendered results, or null when nothing usable arrived.
 */
export async function prefetchWebResults(ctx, provider, question, signal, options = {}) {
  const query = String(question).trim().slice(0, 400)
  if (query.length === 0) return null
  const cache = options.cache instanceof Map ? options.cache : null
  const cacheKey = `${provider}\u0000${query}`
  if (cache !== null) {
    const hit = cache.get(cacheKey)
    const ttl = hit?.text === null ? SEARCH_FAILURE_TTL_MS : SEARCH_CACHE_TTL_MS
    if (hit !== undefined && Date.now() - hit.at <= ttl) return hit.text
    if (hit !== undefined) cache.delete(cacheKey)
  }
  const web = ctx.get?.('web')
  if (typeof web?.searchReady === 'function') {
    let ready = false
    try {
      ready = await withTimeout(
        web.searchReady(provider),
        Number.isFinite(options.readyTimeoutMs) ? options.readyTimeoutMs : 1000,
        '联网就绪检查',
      )
    } catch {
      ready = false
    }
    if (!ready) {
      if (cache !== null) {
        cache.set(cacheKey, { text: null, at: Date.now() })
        while (cache.size > SEARCH_CACHE_MAX) cache.delete(cache.keys().next().value)
      }
      return null
    }
  }
  const outcome = await searchCall({
    id: 'clipchat-prefetch',
    name: 'web_search',
    arguments: JSON.stringify({ queries: [query] }),
  }, ctx, provider, signal, DEFAULT_TIMEOUTS)
  const raw = outcome.isError ? null : outcome.content?.find?.((block) => block?.type === 'text')?.text
  const text = typeof raw === 'string' && raw.length > 0 ? clip(raw, WEB_CONTEXT_CHARS) : null
  if (cache !== null) {
    cache.set(cacheKey, { text, at: Date.now() })
    while (cache.size > SEARCH_CACHE_MAX) cache.delete(cache.keys().next().value)
  }
  return text
}

/** Run the local `web_search` tool over `ctx.web`. */
async function searchCall(call, ctx, provider, signal, timeouts) {
  const web = ctx.get?.('web')
  if (typeof web?.search !== 'function') {
    return { content: [{ type: 'text', text: 'web_search：联网搜索不可用' }], isError: true }
  }
  const args = argumentsOf(call)
  const queries = (Array.isArray(args.queries) ? args.queries : [])
    .filter((query) => typeof query === 'string' && query.trim().length > 0)
    .slice(0, 4)
  if (queries.length === 0) {
    return { content: [{ type: 'text', text: 'web_search：queries 必须是 1–4 个非空字符串' }], isError: true }
  }

  // Queries run together, matching the host's own web_search: N queries cost
  // the slowest one, not their sum.
  const settled = await Promise.all(queries.map(async (query) => {
    try {
      return {
        query,
        result: await withTimeout(web.search({
          query,
          maxResults: SEARCH_RESULTS,
          llmProvider: provider,
        }, deadlineOf(signal, timeouts.search)), timeouts.search, '联网搜索'),
      }
    } catch (error) {
      return { query, error }
    }
  }))

  const lines = []
  const seen = new Set()
  for (const { query, result, error } of settled) {
    if (error !== undefined) {
      lines.push(`### ${query}`, errorText('搜索失败', error))
      continue
    }
    if (typeof result?.content === 'string' && result.content.length > 0) {
      lines.push(`### ${query}`, clip(result.content, SUMMARY_CHARS * 3))
    }
    for (const source of Array.isArray(result?.sources) ? result.sources : []) {
      const url = typeof source?.url === 'string' ? source.url : ''
      if (url.length === 0 || seen.has(url)) continue
      seen.add(url)
      const title = typeof source.title === 'string' && source.title.length > 0 ? source.title : url
      lines.push(`- ${title} — ${url}`)
      const excerpt = typeof source.summary === 'string' && source.summary.length > 0
        ? source.summary
        : typeof source.snippet === 'string' ? source.snippet : ''
      if (excerpt.length > 0) lines.push(`  ${clip(excerpt, SUMMARY_CHARS)}`)
    }
  }
  const text = lines.length > 0 ? lines.join('\n') : '没有找到结果。'
  return {
    content: [{ type: 'text', text: clip(text, RESULT_CHARS) }],
    isError: seen.size === 0 && settled.every((entry) => entry.error !== undefined),
  }
}

/** Run the local `web_fetch` tool over `ctx.web`. */
async function fetchCall(call, ctx, signal, timeouts) {
  const web = ctx.get?.('web')
  if (typeof web?.fetch !== 'function') {
    return { content: [{ type: 'text', text: 'web_fetch：网页抓取不可用' }], isError: true }
  }
  const url = argumentsOf(call).url
  if (typeof url !== 'string' || !/^https?:\/\//iu.test(url)) {
    return { content: [{ type: 'text', text: 'web_fetch：url 必须是 http(s) 地址' }], isError: true }
  }
  try {
    const result = await withTimeout(
      web.fetch({ url }, deadlineOf(signal, timeouts.fetch)),
      timeouts.fetch,
      '网页抓取',
    )
    const body = result?.body
    const text = body?.kind === 'html'
      ? readableHtml(String(body.content ?? ''))
      : typeof body?.content === 'string' ? body.content : ''
    const heading = `HTTP ${result?.statusCode ?? '—'} ${result?.url ?? url}`
    return {
      content: [{ type: 'text', text: clip(`${heading}\n\n${text || '(empty body)'}`, FETCH_CHARS) }],
      isError: false,
    }
  } catch (error) {
    return { content: [{ type: 'text', text: errorText('抓取失败', error) }], isError: true }
  }
}

/**
 * Execute every call of one model round.
 *
 * Web calls run here one by one; the remaining calls go through one
 * `ctx.tools.execute` batch. Every call receives an outcome, so the next round
 * always sees a complete tool-result set — including the host's refusals.
 *
 * @param {Array<{ id: string, name: string, arguments: string }>} calls - model tool calls.
 * @param {{ ctx: object, provider: string, signal: AbortSignal, timeouts?: Partial<typeof DEFAULT_TIMEOUTS> }} options - execution context.
 * @returns {Promise<Array<{ callId: string, content: Array<Record<string, unknown>>, isError: boolean }>>} outcomes in call order.
 */
export async function executeToolRound(calls, { ctx, provider, signal, timeouts: overrides }) {
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(overrides ?? {}) }
  const outcomes = new Map()
  const hostCalls = []
  for (const call of calls) {
    if (call.name === 'web_search') {
      outcomes.set(call.id, await searchCall(call, ctx, provider, signal, timeouts))
    } else if (call.name === 'web_fetch') {
      outcomes.set(call.id, await fetchCall(call, ctx, signal, timeouts))
    } else {
      hostCalls.push(call)
    }
  }

  if (hostCalls.length > 0) {
    const tools = ctx.get?.('tools')
    let batch = null
    try {
      if (typeof tools?.execute !== 'function') throw new Error('宿主工具服务不可用')
      batch = await withTimeout(
        tools.execute({ calls: hostCalls, signal: deadlineOf(signal, timeouts.host) }),
        timeouts.host,
        '工具执行',
      )
    } catch (error) {
      batch = error?.partial ?? null
      if (batch === null) {
        for (const call of hostCalls) {
          outcomes.set(call.id, {
            content: [{ type: 'text', text: errorText(`工具 ${call.name} 无法执行`, error) }],
            isError: true,
          })
        }
      }
    }
    for (const entry of Array.isArray(batch?.results) ? batch.results : []) {
      outcomes.set(entry.callId, {
        content: Array.isArray(entry.result?.content) ? entry.result.content : [],
        isError: entry.result?.isError === true,
      })
    }
    for (const call of hostCalls) {
      if (!outcomes.has(call.id)) {
        outcomes.set(call.id, {
          content: [{ type: 'text', text: `工具 ${call.name} 没有返回结果` }],
          isError: true,
        })
      }
    }
  }

  return calls.map((call) => ({ callId: call.id, ...outcomes.get(call.id) }))
}
