/**
 * Interaction tests for the card's secondary surfaces: the detailed-mode strip,
 * the model menu, the records panel and the per-turn copy button.
 *
 * These are the parts a reader touches after the answer arrives, and each one
 * has its own failure mode — a menu that will not close, a panel that renders
 * with nothing in it, a toggle whose state never reaches the request.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'

import { installDom, click } from './helpers/dom.mjs'
import { mountComponent } from './helpers/mount.mjs'

const { act } = React
const NODE_KEY = '1:assistant-step1:1'

/** The anchor a real card captures from the live selection. */
const ANCHOR = {
  nodeKey: NODE_KEY,
  sourceIndex: 0,
  spans: [{ blockIndex: 0, start: 0, end: 16 }],
  text: 'selected passage',
}

/** A chat snapshot with one assistant node holding the passage. */
function chatOf() {
  const node = {
    kind: 'assistant-step',
    data: { status: 'settled', turn: 1, blocks: [{ kind: 'text', text: 'the whole assistant message' }] },
  }
  return (selector) => selector({
    nodes: { get: (key) => (key === NODE_KEY ? node : undefined) },
    timeline: { turnOrder: [1], turns: new Map() },
    locations: { getTurn: () => [] },
  })
}

/** Card props with sensible defaults. */
function cardProps(overrides = {}) {
  return {
    selection: 'selected passage',
    nodeKey: NODE_KEY,
    anchor: ANCHOR,
    dismiss() {},
    translate: (key) => key,
    sessionId: 'session-test',
    useChat: chatOf(),
    initialHighlightId: undefined,
    ...overrides,
  }
}

/** Install a DOM, mount a card, run one body, always unmount and restore. */
async function withCard(body, options = {}) {
  const env = installDom('', options.viewport)
  const originalFetch = globalThis.fetch
  const mounted = await mountComponent((plugin) => (options.build ? options.build(plugin) : cardProps(options.props)))
  try {
    return await body(mounted, env)
  } finally {
    globalThis.fetch = originalFetch
    await mounted.unmount()
    env.restore()
  }
}

/** Wait for pending promises and effects. */
async function flush(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

/** One SSE answer, so a test can reach the "answered" state. */
function answerFetch({ digest = null } = {}) {
  const body = [
    { type: 'meta', provider: 'deepseek', model: 'deepseek-chat' },
    { type: 'delta', text: 'the answer' },
    { type: 'done' },
  ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
  return async (url) => {
    const target = String(url)
    if (target.includes('/dsh-clipchat/context')) {
      return digest === null
        ? { ok: false, status: 404, json: async () => ({ error: 'context-unavailable' }) }
        : { ok: true, json: async () => digest }
    }
    if (target.includes('/models')) {
      return {
        ok: true,
        json: async () => ({
          models: [
            { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' },
            { provider: 'bangsun', model: 'deepseek-v4-flash', name: 'Flash' },
          ],
        }),
      }
    }
    const bytes = new TextEncoder().encode(body)
    let sent = false
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { value: undefined, done: true }
            sent = true
            return { value: bytes, done: false }
          },
        }),
      },
    }
  }
}

/** One SSE answer per ask, numbered so two rounds stay distinguishable. */
function numberedAnswerFetch() {
  let asked = 0
  return async (url, init) => {
    if (!String(url).includes('/dsh-clipchat/ask')) return answerFetch()(url, init)
    asked += 1
    const answer = `第 ${asked} 轮回答`
    const body = [
      { type: 'meta', provider: 'deepseek', model: 'deepseek-chat' },
      { type: 'delta', text: answer },
      { type: 'done' },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
    const bytes = new TextEncoder().encode(body)
    let sent = false
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { value: undefined, done: true }
            sent = true
            return { value: bytes, done: false }
          },
        }),
      },
    }
  }
}

/** An ask that can emit one delta, then stays open until the card is closed. */
function pendingAskFetch(delta = null) {
  return async (url, init) => {
    const target = String(url)
    if (target.includes('/models')) return { ok: true, json: async () => ({ models: [] }) }
    if (target.includes('/dsh-clipchat/ask')) {
      const encoder = new TextEncoder()
      const first = delta === null
        ? null
        : encoder.encode(`data: ${JSON.stringify({ type: 'delta', text: delta })}\n\n`)
      let step = 0
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: () => new Promise((resolve, reject) => {
              if (first !== null && step === 0) {
                step = 1
                resolve({ value: first, done: false })
                return
              }
              const signal = init?.signal
              const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
              if (signal?.aborted) abort()
              else signal?.addEventListener('abort', abort, { once: true })
            }),
          }),
        },
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
}

/** An ask that reports a tool round first, then waits for the test to release the answer. */
function toolThenAnswerFetch() {
  const gate = Promise.withResolvers()
  const reads = { count: 0 }
  return {
    release: gate.resolve,
    reads,
    fetch: async (url) => {
      const target = String(url)
      if (target.includes('/models')) return { ok: true, json: async () => ({ models: [] }) }
      const encoder = new TextEncoder()
      const toolFrame = encoder.encode([
        `data: ${JSON.stringify({ type: 'tool', phase: 'start', names: ['web_search'] })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool', phase: 'done' })}\n\n`,
      ].join(''))
      const answer = encoder.encode([
        `data: ${JSON.stringify({ type: 'delta', text: 'the answer' })}\n\n`,
        `data: ${JSON.stringify({ type: 'done' })}\n\n`,
      ].join(''))
      let step = 0
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              reads.count += 1
              if (step === 0) {
                step = 1
                return { value: toolFrame, done: false }
              }
              if (step === 1) {
                await gate.promise
                step = 2
                return { value: answer, done: false }
              }
              return { value: undefined, done: true }
            },
          }),
        },
      }
    },
  }
}

/** An ask that streams search progress, then answer progress, then the text. */
function progressThenAnswerFetch() {
  const searchGate = Promise.withResolvers()
  const answerGate = Promise.withResolvers()
  const slowGate = Promise.withResolvers()
  return {
    releaseSearch: searchGate.resolve,
    releaseAnswer: answerGate.resolve,
    releaseSlow: slowGate.resolve,
    fetch: async (url) => {
      if (String(url).includes('/models')) return { ok: true, json: async () => ({ models: [] }) }
      const encode = (frames) => new TextEncoder().encode(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
      )
      const search = encode([
        { type: 'tool', phase: 'start', names: ['web_search'] },
        { type: 'progress', phase: 'search', elapsedMs: 1000 },
      ])
      const answer = encode([
        { type: 'tool', phase: 'done' },
        { type: 'progress', phase: 'answer', elapsedMs: 15000 },
      ])
      const slow = encode([
        { type: 'progress', phase: 'answer', elapsedMs: 16000 },
      ])
      const text = encode([
        { type: 'delta', text: 'the answer' },
        { type: 'done' },
      ])
      let step = 0
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (step === 0) {
                step = 1
                return { value: search, done: false }
              }
              if (step === 1) {
                await searchGate.promise
                step = 2
                return { value: answer, done: false }
              }
              if (step === 2) {
                await answerGate.promise
                step = 3
                return { value: slow, done: false }
              }
              if (step === 3) {
                await slowGate.promise
                step = 4
                return { value: text, done: false }
              }
              return { value: undefined, done: true }
            },
          }),
        },
      }
    },
  }
}

/** An ask that streams one delta and then reports an error. */
function deltaThenErrorFetch() {
  return async (url) => {
    const target = String(url)
    if (target.includes('/models')) return { ok: true, json: async () => ({ models: [] }) }
    const body = [
      { type: 'delta', text: 'partial answer' },
      { type: 'error', code: 'timeout', message: '模型响应超时，请重试' },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
    const bytes = new TextEncoder().encode(body)
    let sent = false
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { value: undefined, done: true }
            sent = true
            return { value: bytes, done: false }
          },
        }),
      },
    }
  }
}

/** An ask that only finishes after the test releases it. */
function delayedAnswerFetch() {
  const gate = Promise.withResolvers()
  return {
    release: gate.resolve,
    fetch: async (url) => {
      const target = String(url)
      if (target.includes('/models')) return { ok: true, json: async () => ({ models: [] }) }
      if (target.includes('/dsh-clipchat/record')) return { ok: true, json: async () => ({ records: [] }) }
      if (target.includes('/dsh-clipchat/ask')) {
        const body = [
          { type: 'meta', provider: 'deepseek', model: 'deepseek-chat' },
          { type: 'delta', text: 'background answer' },
          { type: 'done' },
        ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
        const bytes = new TextEncoder().encode(body)
        let sent = false
        return {
          ok: true,
          body: {
            getReader: () => ({
              read: async () => {
                if (sent) return { value: undefined, done: true }
                sent = true
                await gate.promise
                return { value: bytes, done: false }
              },
            }),
          },
        }
      }
      return { ok: true, json: async () => ({}) }
    },
  }
}

/** Type a question into the composer and press Enter. */
async function askQuestion(container, question) {
  const textarea = container.querySelector('.clipchat-card__ta')
  const setter = Object.getOwnPropertyDescriptor(globalThis.window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(textarea, question)
    textarea.dispatchEvent(new globalThis.window.Event('input', { bubbles: true }))
  })
  await act(async () => {
    textarea.dispatchEvent(new globalThis.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
}

/** Put text in the composer without sending it. */
async function typeText(container, text) {
  const textarea = container.querySelector('.clipchat-card__ta')
  const setter = Object.getOwnPropertyDescriptor(globalThis.window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(textarea, text)
    textarea.dispatchEvent(new globalThis.window.Event('input', { bubbles: true }))
  })
}

/** One Enter keydown with browser-specific IME flags. */
function enterEvent({ isComposing, keyCode } = {}) {
  const event = new globalThis.window.KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  })
  if (isComposing !== undefined) Object.defineProperty(event, 'isComposing', { value: isComposing })
  if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: keyCode })
  return event
}

test('Chinese IME Enter confirms candidates before it can send', async () => {
  const asks = []
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks.push(JSON.parse(init.body))
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    await typeText(container, '你好')
    const textarea = container.querySelector('.clipchat-card__ta')
    await act(async () => {
      textarea.dispatchEvent(new globalThis.window.Event('compositionstart', { bubbles: true }))
      textarea.dispatchEvent(enterEvent({ isComposing: true }))
    })
    assert.equal(asks.length, 0, 'Enter during composition is for candidate selection')

    await act(async () => {
      textarea.dispatchEvent(new globalThis.window.Event('compositionend', { bubbles: true }))
      textarea.dispatchEvent(enterEvent({ isComposing: false }))
    })
    assert.equal(asks.length, 0, 'the candidate-confirming Enter cannot send')

    await act(async () => {
      textarea.dispatchEvent(enterEvent())
    })
    await flush(40)
    assert.equal(asks.length, 1, 'the next Enter sends normally')
  })
})

test('an IME keyCode 229 Enter never sends', async () => {
  let asks = 0
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks += 1
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    await typeText(container, '你好')
    const textarea = container.querySelector('.clipchat-card__ta')
    await act(async () => {
      textarea.dispatchEvent(enterEvent({ keyCode: 229 }))
    })
    assert.equal(asks, 0, 'a 229 Enter is still the IME, not a send')
    await act(async () => {
      textarea.dispatchEvent(enterEvent())
    })
    await flush(40)
    assert.equal(asks, 1)
  })
})

test('the IME guard expires so a later Enter sends normally', async () => {
  let asks = 0
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks += 1
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    await typeText(container, '你好')
    const textarea = container.querySelector('.clipchat-card__ta')
    await act(async () => {
      textarea.dispatchEvent(new globalThis.window.Event('compositionstart', { bubbles: true }))
    })
    await act(async () => {
      textarea.dispatchEvent(new globalThis.window.Event('compositionend', { bubbles: true }))
    })
    await flush(200)
    await act(async () => {
      textarea.dispatchEvent(enterEvent())
    })
    await flush(40)
    assert.equal(asks, 1)
  })
})

test('a new composition cancels the previous IME grace timer', async () => {
  let asks = 0
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks += 1
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    await typeText(container, '你好')
    const textarea = container.querySelector('.clipchat-card__ta')
    await act(async () => {
      textarea.dispatchEvent(new globalThis.window.Event('compositionstart', { bubbles: true }))
      textarea.dispatchEvent(new globalThis.window.Event('compositionend', { bubbles: true }))
      textarea.dispatchEvent(new globalThis.window.Event('compositionstart', { bubbles: true }))
      textarea.dispatchEvent(new globalThis.window.Event('compositionend', { bubbles: true }))
    })
    await flush(200)
    await act(async () => {
      textarea.dispatchEvent(enterEvent())
    })
    await flush(40)
    assert.equal(asks, 1)
  })
})

test('closing the card clears a pending IME grace timer', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await typeText(container, '你好')
    const textarea = container.querySelector('.clipchat-card__ta')
    await act(async () => {
      textarea.dispatchEvent(new globalThis.window.Event('compositionstart', { bubbles: true }))
      textarea.dispatchEvent(new globalThis.window.Event('compositionend', { bubbles: true }))
    })
  })
})

/** The footer button whose label matches. */
function footerButton(container, label) {
  return [...container.querySelectorAll('.clipchat-actions__btn')]
    .find((button) => button.textContent === label)
}

/* --- detailed mode --- */

test('the detail strip starts off and shows the recent-turn readout', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    const strip = container.querySelector('.clipchat-strip')
    assert.ok(strip, 'the strip rendered')
    assert.equal(strip.className.includes('is-on'), false, 'detailed mode is off')
    assert.equal(strip.querySelector('.clipchat-strip__readout').textContent, 'detailOff')
    assert.equal(strip.querySelector('.clipchat-strip__switch').getAttribute('aria-checked'), 'false')
  })
})

test('the capability switch is off by default and travels with the ask', async () => {
  const asks = []
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks.push(JSON.parse(init.body))
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    const switches = container.querySelectorAll('.clipchat-strip__switch')
    assert.equal(switches.length, 2, 'detail and capability switches are separate')
    assert.equal(switches[1].getAttribute('aria-checked'), 'false', 'capabilities start off')

    await act(async () => {
      click(switches[1])
    })
    await askQuestion(container, 'my question')
    await flush(40)

    assert.equal(asks.length, 1)
    assert.equal(asks[0].capabilities, true, 'the switch reached the request')
  })
})

test('a tool round names what the card is doing', async () => {
  const scripted = toolThenAnswerFetch()
  globalThis.fetch = scripted.fetch
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(200)
    assert.ok(scripted.reads.count >= 1, 'the ask response was read')
    assert.match(container.textContent, /thinking/, 'search completion moves the card to answering')
    await flush(200)
    assert.match(container.textContent, /thinking/, 'the status stays during the model wait')

    await act(async () => {
      scripted.release()
    })
    await flush(80)
    assert.match(container.textContent, /the answer/)
  })
})

test('a waiting answer shows a live activity row instead of a static cursor', async () => {
  globalThis.fetch = pendingAskFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    const activity = container.querySelector('.clipchat-card__activity')
    assert.ok(activity, 'the waiting turn has an activity row')
    assert.equal(activity.getAttribute('role'), 'status')
    assert.equal(activity.getAttribute('aria-live'), 'polite')
    assert.equal(activity.querySelector('.clipchat-card__activity-text').textContent, 'thinking')
    assert.equal(activity.querySelectorAll('.clipchat-card__activity-dot').length, 3)
    assert.equal(container.querySelector('.clipchat-card__cursor'), null)
  })
})

test('the web search status has no icon and uses the animated activity row', async () => {
  globalThis.fetch = pendingAskFetch()
  const labels = { searching: '联网搜索中', thinking: '正在回答' }
  await withCard(async ({ container }) => {
    const switches = container.querySelectorAll('.clipchat-strip__switch')
    await act(async () => {
      click(switches[1])
    })
    await askQuestion(container, 'my question')
    const activity = container.querySelector('.clipchat-card__activity')
    assert.equal(activity.querySelector('.clipchat-card__activity-text').textContent, '联网搜索中')
    assert.doesNotMatch(activity.textContent, /🔍/u)
  }, { props: { translate: (key) => labels[key] ?? key } })
})

test('search and answer phases count every second and turn slow after fifteen', async () => {
  const scripted = progressThenAnswerFetch()
  globalThis.fetch = scripted.fetch
  const labels = {
    searching: '联网搜索中',
    thinking: '正在回答',
    searchElapsed: '联网搜索中 · {seconds}s',
    answerElapsed: '正在回答 · {seconds}s',
    answerSlow: '模型响应较慢，仍在等待 · {seconds}s',
  }
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    assert.match(container.textContent, /联网搜索中 · 1s/)

    await act(async () => {
      scripted.releaseSearch()
    })
    await flush(60)
    assert.match(container.textContent, /正在回答 · 15s/)

    await act(async () => {
      scripted.releaseAnswer()
    })
    await flush(60)
    assert.match(container.textContent, /模型响应较慢，仍在等待 · 16s/)

    await act(async () => {
      scripted.releaseSlow()
    })
    await flush(60)
    assert.match(container.textContent, /the answer/)
    assert.equal(container.querySelector('.clipchat-card__activity'), null)
  }, { props: { translate: (key) => labels[key] ?? key } })
})

test('a fast fallback route is visible in the model footer', async () => {
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('/models')) {
      return {
        ok: true,
        json: async () => ({
          models: [{ provider: 'deepseek-account', model: 'deepseek-flash', name: 'DeepSeek Flash' }],
        }),
      }
    }
    const body = [
      { type: 'meta', provider: 'deepseek-account', model: 'deepseek-flash', fallback: true },
      { type: 'delta', text: 'fast answer' },
      { type: 'done' },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
    let sent = false
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { value: undefined, done: true }
            sent = true
            return { value: new TextEncoder().encode(body), done: false }
          },
        }),
      },
    }
  }
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(80)
    const label = container.querySelector('.clipchat-card__modelbtn').textContent
    assert.match(label, /DeepSeek Flash/)
    assert.match(label, /fastRoute/)
  })
})

test('an interrupted question survives closing and reopening the card', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  globalThis.fetch = pendingAskFetch('partial answer')
  try {
    const first = await mountComponent(() => cardProps())
    await askQuestion(first.container, 'my question')
    await flush()
    assert.match(first.container.textContent, /my question/)
    await first.unmount()

    globalThis.fetch = async (url) => {
      if (String(url).startsWith('/dsh-clipchat/answer?')) {
        return {
          ok: true,
          json: async () => ({
            available: true,
            status: 'error',
            question: 'my question',
            answer: 'partial answer',
          }),
        }
      }
      return answerFetch()(url)
    }
    const second = await mountComponent(() => cardProps())
    try {
      assert.match(second.container.textContent, /my question/)
      assert.match(second.container.textContent, /partial answer/)
      assert.match(second.container.textContent, /threadRestored/)
    } finally {
      await second.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('a streamed partial answer is written to the draft while it waits', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  globalThis.fetch = pendingAskFetch('partial answer')
  try {
    const mounted = await mountComponent(() => cardProps())
    try {
      await askQuestion(mounted.container, 'my question')
      await flush(600)
      const key = mounted.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
      const draft = mounted.plugin.__test.readThreadDraft(key)
      assert.equal(draft?.question, 'my question')
      assert.equal(draft?.answer, 'partial answer')
    } finally {
      await mounted.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('an error after a delta keeps the partial answer', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  globalThis.fetch = deltaThenErrorFetch()
  try {
    const mounted = await mountComponent(() => cardProps())
    try {
      await askQuestion(mounted.container, 'my question')
      await flush(60)
      const key = mounted.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
      const draft = mounted.plugin.__test.readThreadDraft(key)
      assert.equal(draft?.question, 'my question')
      assert.equal(draft?.answer, 'partial answer')
      assert.match(mounted.container.textContent, /partial answer/)
    } finally {
      await mounted.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('leaving the card does not abort the ask; the finished answer reappears on reopen', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  const scripted = delayedAnswerFetch()
  const aborted = []
  globalThis.fetch = async (url, init) => {
    init?.signal?.addEventListener('abort', () => aborted.push(String(url)))
    return scripted.fetch(url, init)
  }
  try {
    const first = await mountComponent(() => cardProps())
    await askQuestion(first.container, 'background question')
    await flush(40)
    assert.match(first.container.textContent, /background question/)
    await first.unmount()

    const highlightId = first.plugin.__test.highlightIdFor(NODE_KEY, 'selected passage', ANCHOR)
    assert.ok(highlightId, 'the ask created a highlight')
    const second = await mountComponent(() => cardProps({ initialHighlightId: highlightId }), {
      plugin: first.plugin,
    })
    try {
      await act(async () => {
        scripted.release()
      })
      await flush(1200)
      assert.match(second.container.textContent, /background answer/)
      assert.doesNotMatch(second.container.textContent, /threadRestored/)
    } finally {
      await second.unmount()
    }
    assert.equal(aborted.some((url) => url.includes('/ask')), false, 'unmount never aborts the ask')

    const record = first.plugin.__test.recordForHighlight(highlightId, 'selected passage')
    assert.ok(record, 'the background ask wrote a record')
    assert.equal(record.turns.at(-1).answer, 'background answer')
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('a follow-up on an existing highlight is recoverable after the page loses its stream', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  const base = answerFetch()
  let submitted
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/ask')) {
      const request = JSON.parse(init.body)
      if (request.question === 'follow-up after reload') {
        submitted = request
        throw new TypeError('page lost its stream')
      }
    }
    return base(url, init)
  }
  try {
    const first = await mountComponent(() => cardProps())
    await askQuestion(first.container, 'my question')
    const highlightId = first.plugin.__test.highlightIdFor(NODE_KEY, 'selected passage', ANCHOR)
    assert.ok(highlightId)
    await askQuestion(first.container, 'follow-up after reload')
    await first.unmount()

    const recovered = 'the background follow-up finished'
    let reads = 0
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('/dsh-clipchat/answer?')) {
        const query = new URL(url, 'http://localhost').searchParams
        const available = query.get('highlightId') === submitted?.highlightId
          && query.get('startedAt') === String(submitted?.startedAt)
        return {
          ok: true,
          json: async () => ({
            available,
            status: reads++ === 0 ? 'streaming' : 'done',
            question: submitted.question,
            answer: reads === 1 ? 'working on it' : recovered,
            provider: 'deepseek',
            model: 'deepseek-chat',
            updatedAt: Date.now(),
          }),
        }
      }
      return base(url, init)
    }
    const reopened = await mountComponent(() => cardProps({ initialHighlightId: highlightId }), {
      plugin: first.plugin,
    })
    try {
      assert.match(reopened.container.textContent, /working on it/)
      assert.doesNotMatch(reopened.container.textContent, /threadRestored/)
      await flush(1100)
      assert.match(reopened.container.textContent, new RegExp(recovered))
      assert.doesNotMatch(reopened.container.textContent, /threadRestored/)
    } finally {
      await reopened.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('a stale draft that matches an existing record is discarded', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  globalThis.fetch = answerFetch()
  try {
    const first = await mountComponent(() => cardProps())
    await askQuestion(first.container, 'my question')
    await flush(80)
    const highlightId = first.plugin.__test.highlightIdFor(NODE_KEY, 'selected passage', ANCHOR)
    assert.ok(highlightId)
    const key = first.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
    globalThis.window.localStorage.setItem(key, JSON.stringify({
      question: 'my question',
      answer: '',
      updatedAt: Date.now(),
    }))
    await first.unmount()

    const second = await mountComponent(() => cardProps({ initialHighlightId: highlightId }), {
      plugin: first.plugin,
    })
    try {
      assert.doesNotMatch(second.container.textContent, /threadRestored/)
      assert.match(second.container.textContent, /the answer/)
    } finally {
      await second.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('a page reload recovers the answer the host finished in the background', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  const base = answerFetch()
  globalThis.fetch = base
  try {
    const first = await mountComponent(() => cardProps())
    await askQuestion(first.container, 'first question')
    await flush(80)
    const highlightId = first.plugin.__test.highlightIdFor(NODE_KEY, 'selected passage', ANCHOR)
    assert.ok(highlightId)
    const key = first.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
    globalThis.window.localStorage.setItem(key, JSON.stringify({
      question: 'server question',
      answer: '',
      updatedAt: Date.now(),
    }))
    await first.unmount()

    delete globalThis.__answerPollCount
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/dsh-clipchat/answer')) {
        if (globalThis.__answerPollCount === undefined) globalThis.__answerPollCount = 0
        globalThis.__answerPollCount += 1
        if (globalThis.__answerPollCount === 1) return { ok: false, status: 404, json: async () => ({}) }
        return {
          ok: true,
          json: async () => ({
            available: true,
            status: 'done',
            question: 'server question',
            answer: 'server answer',
            usage: { inputTokens: 5, outputTokens: 3 },
            provider: 'deepseek',
            model: 'deepseek-chat',
          }),
        }
      }
      return base(url, init)
    }

    const second = await mountComponent(() => cardProps({ initialHighlightId: highlightId }), {
      plugin: first.plugin,
    })
    try {
      await flush(1200)
      await flush(1200)
      assert.match(second.container.textContent, /server answer/)
    } finally {
      await second.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('recovery preserves the question when no server task is found', async (t) => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  const base = answerFetch()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('/dsh-clipchat/answer?')) return base(url, init)
    reads += 1
    return { ok: true, json: async () => ({ available: false }) }
  }
  try {
    const seed = await mountComponent(() => cardProps())
    const key = seed.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
    seed.plugin.__test.writeThreadDraft(key, {
      question: 'question to keep', answer: '', highlightId: 'h1', startedAt: 1, status: 'streaming',
    })
    await seed.unmount()
    const reopened = await mountComponent(() => cardProps(), { plugin: seed.plugin })
    try {
      for (let tick = 1; tick < 120; tick += 1) {
        await act(async () => t.mock.timers.tick(1000))
      }
      assert.equal(reads, 120)
      assert.match(reopened.container.textContent, /question to keep/)
      assert.match(reopened.container.textContent, /threadRestored/)
      assert.equal(seed.plugin.__test.readThreadDraft(key).question, 'question to keep')
    } finally {
      await reopened.unmount()
    }
  } finally {
    t.mock.timers.reset()
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('a recovered host failure shows the reason instead of the generic notice', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  const base = answerFetch()
  try {
    const seed = await mountComponent(() => cardProps())
    const key = seed.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
    seed.plugin.__test.writeThreadDraft(key, {
      question: 'slow question',
      requestQuestion: 'slow question',
      answer: '',
      highlightId: 'h-slow',
      startedAt: 1,
      status: 'streaming',
    })
    await seed.unmount()

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('/dsh-clipchat/answer?')) {
        return {
          ok: true,
          json: async () => ({
            available: true,
            status: 'error',
            question: 'slow question',
            answer: '',
            error: '模型 180 秒没有返回任何内容',
          }),
        }
      }
      return base(url, init)
    }
    const reopened = await mountComponent(() => cardProps(), { plugin: seed.plugin })
    try {
      await flush(60)
      assert.match(reopened.container.textContent, /模型 180 秒没有返回任何内容/)
      assert.doesNotMatch(reopened.container.textContent, /threadRestored/)
    } finally {
      await reopened.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('recovery keeps the answer in the draft if it cannot become a record', async () => {
  const env = installDom('')
  const originalFetch = globalThis.fetch
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('/dsh-clipchat/answer?')) return base(url, init)
    return {
      ok: true,
      json: async () => ({
        available: true, status: 'done', question: 'the recovered question', answer: 'answer without route metadata',
      }),
    }
  }
  try {
    const seed = await mountComponent(() => cardProps())
    const key = seed.plugin.__test.threadDraftKeyOf('session-test', NODE_KEY, 'selected passage')
    seed.plugin.__test.writeThreadDraft(key, {
      question: 'the recovered question', answer: '', highlightId: 'h1', startedAt: 1,
    })
    await seed.unmount()
    const reopened = await mountComponent(() => cardProps(), { plugin: seed.plugin })
    try {
      assert.match(reopened.container.textContent, /answer without route metadata/)
      assert.equal(seed.plugin.__test.readThreadDraft(key).answer, 'answer without route metadata')
    } finally {
      await reopened.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    env.restore()
  }
})

test('the injected-now popover opens above the composer, not over it', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    const block = container.querySelector('.clipchat-card__bottom')
    const popover = container.querySelector('.clipchat-strip__detail')
    assert.ok(block, 'the composer block exists')
    assert.ok(popover, 'the popover rendered')
    // A popover nested in the strip opened upward over the composer row and
    // swallowed the click meant for the textarea. Anchored to the block, it
    // opens over the thread above the input instead.
    assert.equal(popover.parentElement, block, 'the popover is a sibling of the strip')
    assert.equal(container.querySelector('.clipchat-strip .clipchat-strip__detail'), null)
    assert.ok(block.contains(container.querySelector('.clipchat-card__composer')), 'the input shares the block')
    assert.equal(popover.getAttribute('role'), 'tooltip')
  })
})

test('turning detailed mode on reads the digest and shows the full history', async () => {
  globalThis.fetch = answerFetch({
    digest: {
      available: true,
      digest: '<summary>earlier</summary><history><turn n="1"/></history>',
      stats: {
        turns: 3, tools: 40, summaryChars: 800, chars: 9000, tokens: 5600,
        firstTurn: 3, lastTurn: 5, turnNumbers: [3, 4, 5], omittedTurns: 2,
      },
    },
  })
  await withCard(async ({ container }) => {
    const toggle = container.querySelector('.clipchat-strip__switch')
    await act(async () => {
      click(toggle)
    })
    await flush()

    const strip = container.querySelector('.clipchat-strip')
    assert.ok(strip.className.includes('is-on'), 'detailed mode is on')
    assert.equal(strip.querySelector('.clipchat-strip__switch').getAttribute('aria-checked'), 'true')
    assert.equal(
      strip.querySelector('.clipchat-strip__readout').textContent,
      'detailOn',
      'the readout switched to the detailed label',
    )
    assert.ok(strip.querySelector('.clipchat-strip__readout').textContent.length > 0)
  })
})

test('a missing digest leaves detailed mode degraded instead of failing the ask', async () => {
  globalThis.fetch = answerFetch({ digest: null })
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()

    const strip = container.querySelector('.clipchat-strip')
    assert.ok(strip.className.includes('is-degraded'), 'the strip reports the fallback')
    assert.equal(strip.querySelector('.clipchat-strip__readout').textContent, 'detailDegraded')
  })
})

test('a degraded detailed mode still asks, without a digest', async () => {
  const asks = []
  const base = answerFetch({ digest: null })
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks.push(JSON.parse(init.body))
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    await askQuestion(container, 'my question')
    await flush(40)

    assert.equal(asks.length, 1)
    assert.equal(asks[0].detail, undefined, 'no digest means no detailed request')
  })
})

test('a ready digest is sent with the next ask', async () => {
  const asks = []
  const base = answerFetch({
    digest: {
      available: true,
      digest: '<summary>earlier</summary>',
      stats: {
        turns: 3, tools: 40, summaryChars: 800, chars: 9000, tokens: 5600,
        firstTurn: 3, lastTurn: 5, turnNumbers: [3, 4, 5], omittedTurns: 2,
      },
    },
  })
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/ask')) asks.push(JSON.parse(init.body))
    return base(url, init)
  }
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    await askQuestion(container, 'my question')
    await flush(40)

    assert.equal(asks.length, 1)
    assert.equal(asks[0].detail, true, 'detailed mode raised the request')
    assert.equal(asks[0].digest, '<summary>earlier</summary>')
  })
})

test('the detail popup lists every context row and can be pinned open', async () => {
  globalThis.fetch = answerFetch({
    digest: {
      available: true,
      digest: '<summary>earlier</summary>',
      stats: {
        turns: 3, tools: 40, summaryChars: 800, chars: 9000, tokens: 5600,
        firstTurn: 3, lastTurn: 5, turnNumbers: [3, 4, 5], omittedTurns: 2,
      },
    },
  })
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()

    const more = container.querySelector('.clipchat-strip__more')
    await act(async () => {
      click(more)
    })
    const sections = container.querySelectorAll('.clipchat-strip__section')
    assert.equal(sections.length, 2, 'base context and history scope are separate')
    assert.equal(container.querySelectorAll('.clipchat-strip__row').length, 3, 'base rows stay visible')
    assert.match(container.querySelector('.clipchat-strip__history-range').textContent, /turnRange/)
    assert.match(container.querySelector('.clipchat-strip__history-meta').textContent, /charsValue/)
    assert.match(container.querySelector('.clipchat-strip__history-meta').textContent, /historyTools/)
    assert.match(container.querySelector('.clipchat-strip__history-note').textContent, /historyNoteOn/)
    assert.ok(container.querySelector('.clipchat-strip__foot').textContent.length > 0, 'the total is shown')
  })
})

test('the context popup explains the turn scope in plain Chinese', async () => {
  globalThis.fetch = answerFetch({
    digest: {
      available: true,
      digest: '<history><turn n="3"/></history>',
      stats: {
        turns: 3, tools: 40, summaryChars: 800, chars: 9000, tokens: 5600,
        firstTurn: 3, lastTurn: 5, turnNumbers: [3, 4, 5], omittedTurns: 2,
      },
    },
  })
  await withCard(async ({ container }) => {
    assert.equal(
      container.querySelector('.clipchat-card__composerhint').textContent,
      'Enter 发送 · Shift+Enter 换行',
    )
    const more = container.querySelector('.clipchat-strip__more')
    await act(async () => {
      click(more)
    })
    assert.match(container.querySelector('.clipchat-strip__lead').textContent, /只替换会话轮次/)
    assert.match(container.querySelector('.clipchat-strip__history-range').textContent, /暂无更早轮次/)
    assert.match(container.querySelector('.clipchat-strip__history-note').textContent, /替换为全量历史/)

    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    assert.equal(container.querySelector('.clipchat-strip__mode').textContent, '全量历史')
    assert.equal(container.querySelector('.clipchat-strip__history-range').textContent, '第 3–5 轮')
    assert.equal(container.querySelector('.clipchat-strip__history-count').textContent, '共 3 轮')
    assert.match(container.querySelector('.clipchat-strip__history-meta').textContent, /工具记录 40 次/)
    assert.match(container.querySelector('.clipchat-strip__history-meta').textContent, /压缩摘要 800 字/)
    assert.match(container.querySelector('.clipchat-strip__history-meta').textContent, /更早 2 轮已压缩/)
    assert.equal(container.querySelector('.clipchat-strip__history-note').textContent, '已替换关闭时的近 3 轮问答')
    assert.match(container.querySelector('.clipchat-strip__foot').textContent, /合计/)
  }, {
    build: (plugin) => cardProps({
      translate: (key) => plugin.__test.dictionaries.zh[key] ?? key,
    }),
  })
})

test('a single recent turn is named explicitly', async () => {
  globalThis.fetch = answerFetch()
  const oneEarlierTurn = (selector) => selector({
    nodes: {
      get: (key) => {
        if (key === 'u1') return { kind: 'user', content: [{ type: 'text', text: 'earlier question' }] }
        if (key === 'a1') {
          return {
            kind: 'assistant-step',
            data: { status: 'settled', turn: 1, blocks: [{ kind: 'text', text: 'earlier answer' }] },
          }
        }
        if (key === NODE_KEY) return { kind: 'assistant-step', data: { status: 'settled', turn: 2, blocks: [] } }
        return undefined
      },
    },
    timeline: { turnOrder: [1, 2], turns: new Map([[1, { status: 'settled' }]]) },
    locations: { getTurn: (turn) => (turn === 1 ? ['u1', 'a1'] : []) },
  })
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__more'))
    })
    assert.equal(container.querySelector('.clipchat-strip__history-range').textContent, '第 1 轮')
    assert.equal(container.querySelector('.clipchat-strip__history-count').textContent, '共 1 轮')
  }, {
    build: (plugin) => cardProps({
      useChat: oneEarlierTurn,
      translate: (key) => plugin.__test.dictionaries.zh[key] ?? key,
    }),
  })
})

test('the highlight action and records list have distinct visible labels', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    const labels = () => [...container.querySelectorAll('.clipchat-actions__btn')]
      .map((button) => button.textContent)
    assert.ok(labels().includes('高亮'), 'the passage starts unhighlighted')
    await askQuestion(container, 'my question')
    await flush(80)
    assert.ok(labels().includes('取消高亮'), 'the passage is highlighted by the ask')
    assert.ok(labels().includes('查看记录 1'), 'the records list entry is visibly different')
    assert.equal(labels().includes('保存本轮'), false, 'there is no per-answer save action')
    assert.equal(labels().includes('取消保存'), false, 'there is no per-answer unsave action')

    const cancel = footerButton(container, '取消高亮')
    await act(async () => {
      click(cancel)
    })
    await flush(30)
    assert.ok(labels().includes('高亮'), 'one cancel removes the highlight')
    assert.ok(labels().includes('查看记录 0'), 'the records list count updates separately')
    assert.equal(plugin.__test.recordCount(), 0, 'the record is gone too')
    assert.doesNotMatch(container.textContent, /my question/, 'the visible thread is forgotten')
  }, {
    build: (plugin) => cardProps({
      translate: (key) => plugin.__test.dictionaries.zh[key] ?? key,
    }),
  })
})

/* --- model menu --- */

test('the model menu opens, lists choices and closes on Escape', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await flush()
    const button = container.querySelector('.clipchat-card__modelbtn')
    await act(async () => {
      click(button)
    })

    const items = container.querySelectorAll('.clipchat-card__modelitem')
    assert.ok(items.length >= 2, 'the catalog plus follow-model are listed')

    await act(async () => {
      globalThis.document.dispatchEvent(new globalThis.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(container.querySelectorAll('.clipchat-card__modelitem').length, 0, 'Escape closed the menu')
  })
})

test('the model menu closes on an outside click but not an inside one', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await flush()
    await act(async () => {
      click(container.querySelector('.clipchat-card__modelbtn'))
    })
    assert.ok(container.querySelector('.clipchat-card__modelitem'), 'the menu opened')

    // A pointerdown inside the menu wrapper keeps it open.
    await act(async () => {
      const inside = container.querySelector('.clipchat-card__modelwrap')
      inside.dispatchEvent(new globalThis.window.Event('pointerdown', { bubbles: true }))
    })
    assert.ok(container.querySelector('.clipchat-card__modelitem'), 'an inside click kept it open')

    // One outside the wrapper closes it.
    await act(async () => {
      container.querySelector('.clipchat-card__bar').dispatchEvent(new globalThis.window.Event('pointerdown', { bubbles: true }))
    })
    assert.equal(container.querySelectorAll('.clipchat-card__modelitem').length, 0, 'an outside click closed it')
  })
})

test('choosing a model records it on the highlight', async () => {
  const posts = []
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/highlight')) posts.push(JSON.parse(init.body))
    return base(url, init)
  }
  await withCard(async ({ container, plugin }) => {
    // Ask once so the passage has a highlight to carry the choice.
    await askQuestion(container, 'my question')
    await flush(40)
    assert.ok(plugin.__test.highlightIdOf(NODE_KEY, 'selected passage'), 'the ask committed a highlight')

    await act(async () => {
      click(container.querySelector('.clipchat-card__modelbtn'))
    })
    const flash = [...container.querySelectorAll('.clipchat-card__modelitem')]
      .find((item) => item.textContent.includes('Flash'))
    assert.ok(flash, 'the catalog entry is listed')
    await act(async () => {
      click(flash)
    })
    await flush()

    const stored = posts.filter((post) => post.op === 'add' && post.highlight?.model !== undefined)
    assert.ok(stored.length > 0, 'the choice was persisted on the highlight')
    assert.equal(stored.at(-1).highlight.model.model, 'deepseek-v4-flash')
  })
})

/* --- records panel --- */

test('the records panel stays closed until the footer button opens it', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)

    assert.equal(container.querySelector('.clipchat-card__records'), null, 'the panel is closed by default')
    const button = footerButton(container, 'records 1')
    assert.ok(button, 'the footer counts the records')
    await act(async () => {
      click(button)
    })
    assert.ok(container.querySelector('.clipchat-card__records'), 'the panel opened')
  })
})

test('the records panel lists the session records and expands a multi-turn one', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'first question')
    await flush(40)
    await askQuestion(container, 'second question')
    await flush(40)

    await act(async () => {
      click(footerButton(container, 'records 1'))
    })
    const rows = container.querySelectorAll('.clipchat-card__record')
    assert.equal(rows.length, 1, 'one record for the passage')
    assert.equal(rows[0].querySelector('.clipchat-card__tag').textContent, '2 问', 'the badge counts the turns')
    assert.equal(rows[0].querySelectorAll('.clipchat-card__record-turn').length, 1, 'collapsed shows the newest turn')

    await act(async () => {
      click(rows[0].querySelector('.clipchat-card__record-body'))
    })
    assert.equal(
      container.querySelectorAll('.clipchat-card__record-turn').length,
      2,
      'expanded shows every turn',
    )
  })
})

test('the records panel says so when the session has none', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await act(async () => {
      click(footerButton(container, 'records 0'))
    })
    assert.equal(container.querySelector('.clipchat-card__records-empty').textContent, 'noRecords')
  })
})

test('deleting a record from the panel drops it', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'records 1'))
    })

    await act(async () => {
      click(container.querySelector('.clipchat-card__record-del'))
    })
    await flush()

    assert.equal(plugin.__test.recordCount(), 0)
    assert.equal(container.querySelector('.clipchat-card__records-empty').textContent, 'noRecords')
  })
})

test('the records panel switches to the cross-session search', async () => {
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/search')) {
      return {
        ok: true,
        json: async () => ({
          items: [{
            sessionId: 'other-session',
            recordId: 'r-other',
            selection: 'a passage from elsewhere',
            question: 'a question',
            answer: 'an answer',
            provider: 'deepseek',
            model: 'deepseek-chat',
            createdAt: 1_700_000_000_000,
          }],
          total: 1,
          truncated: false,
        }),
      }
    }
    return base(url, init)
  }

  await withCard(async ({ container }) => {
    await act(async () => {
      click(footerButton(container, 'records 0'))
    })
    const tabs = container.querySelectorAll('.clipchat-records__tab')
    assert.equal(tabs.length, 2, 'both tabs are present')
    await act(async () => {
      click(tabs[1])
    })
    // The search debounces before asking.
    await flush(320)

    assert.ok(container.querySelector('.clipchat-search__input'), 'the search box rendered')
    assert.ok(container.textContent.includes('a passage from elsewhere'), 'the result is listed')
  })
})

/* --- copy --- */

test('copying a turn writes the plain answer and shows a confirmation', async () => {
  const written = []
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async (text) => { written.push(text) } } },
    configurable: true,
  })
  globalThis.fetch = answerFetch()

  try {
    await withCard(async ({ container }) => {
      await askQuestion(container, 'my question')
      await flush(40)

      const copy = [...container.querySelectorAll('button')]
        .find((button) => button.className.includes('clipchat-card__copy'))
      assert.ok(copy, 'the copy button rendered')
      await act(async () => {
        click(copy)
      })
      await flush()

      assert.deepEqual(written, ['the answer'], 'the answer was copied')
      assert.ok(copy.textContent.includes('copied'), 'the button confirms the copy')
    })
  } finally {
    delete globalThis.navigator
  }
})

/* --- bringing the answer back to the main composer --- */

test('bringing the answer back rides one host quote', async () => {
  const calls = []
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)

    const button = footerButton(container, 'backToMain')
    assert.ok(button, 'the button rendered')
    await act(async () => {
      click(button)
    })
    await flush()

    assert.equal(calls.length, 1, 'the quote action is the only one used')
  }, {
    props: {
      inputActions: {
        insertQuote: (text, summary) => { calls.push(['insertQuote', text, summary]); return true },
        captureInsertion: () => { calls.push(['captureInsertion']); return { start: 0, end: 10 } },
        insertText: (text) => { calls.push(['insertText', text]); return true },
      },
    },
  })
  assert.deepEqual(calls.map((call) => call[0]), ['insertQuote'])
  const [text, summary] = [calls[0][1], calls[0][2]]
  assert.ok(text.startsWith('selected passage'), 'the quote starts with the passage')
  assert.ok(text.includes('the answer'), 'the quote carries the answer')
  assert.equal(summary.label, '〔滑词〕问答', 'the composer shows a compact label')
  assert.ok(summary.body.length < 60, 'the chip body is short')
})

test('a refused insertion is reported instead of claimed', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'backToMain'))
    })
    await flush()

    assert.ok(container.textContent.includes('insertFailed'), 'the failure is shown')
  }, {
    props: {
      inputActions: {
        insertQuote: () => false,
        captureInsertion: () => ({ start: 0, end: 10 }),
        insertText: () => false,
      },
    },
  })
})

test('a refused quote falls back to pre-quoted text', async () => {
  const inserted = []
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'backToMain'))
    })
    await flush()

    assert.equal(inserted.length, 1, 'the text fallback ran once')
    assert.ok(inserted[0].startsWith('> selected passage'), 'the fallback is blockquoted')
    assert.ok(inserted[0].includes('the answer'), 'the fallback still carries the answer')
    assert.ok(container.textContent.includes('inserted'), 'the card confirms the insertion')
  }, {
    props: {
      inputActions: {
        insertQuote: () => false,
        captureInsertion: () => ({ start: 0, end: 10 }),
        insertText: (text) => { inserted.push(text); return true },
      },
    },
  })
})

test('a throwing insertion is reported, not propagated', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'backToMain'))
    })
    await flush()

    assert.ok(container.textContent.includes('insertFailed'))
  }, {
    props: {
      inputActions: {
        insertQuote: () => { throw new Error('host refused') },
        captureInsertion: () => ({ start: 0, end: 10 }),
        insertText: () => true,
      },
    },
  })
})

test('without host input actions the answer is copied instead', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'backToMain'))
    })
    await flush()

    // No inputActions: the card reports failure rather than pretending.
    assert.ok(container.textContent.includes('insertFailed'))
  })
})

test('back to main carries every round of the thread, not only the newest', async () => {
  const calls = []
  globalThis.fetch = numberedAnswerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'first question')
    await flush(40)
    await askQuestion(container, 'second question')
    await flush(40)
    assert.equal(container.querySelectorAll('.clipchat-card__turn').length, 2, 'two rounds are on the card')

    await act(async () => {
      click(footerButton(container, 'backToMain'))
    })
    await flush()

    assert.equal(calls.length, 1, 'one quote carries the whole thread')
    const [text, summary] = [calls[0][1], calls[0][2]]
    assert.ok(text.includes('问：first question'), 'the first question is carried')
    assert.ok(text.includes('第 1 轮回答'), 'the first answer is carried')
    assert.ok(text.includes('问：second question'), 'the newest question is carried')
    assert.ok(text.includes('第 2 轮回答'), 'the newest answer is carried')
    assert.ok(
      text.indexOf('第 1 轮回答') < text.indexOf('第 2 轮回答'),
      'rounds stay in order',
    )
    assert.equal(summary.label, '〔滑词〕2 轮问答', 'the composer chip counts both rounds')
    assert.equal(summary.body, 'second question', 'the chip names the newest question')
    assert.equal(text.length > summary.body.length * 4, true, 'the quote is much larger than the chip')
  }, {
    props: {
      inputActions: {
        insertQuote: (text, summary) => { calls.push(['insertQuote', text, summary]); return true },
        captureInsertion: () => { calls.push(['captureInsertion']); return { start: 0, end: 10 } },
        insertText: (text) => { calls.push(['insertText', text]); return true },
      },
    },
  })
})

test('back to main on a reopened record carries every stored turn', async () => {
  const calls = []
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    const button = footerButton(container, 'backToMain')
    assert.ok(button, 'the button rendered for a recalled record')
    await act(async () => {
      click(button)
    })
    await flush()

    assert.equal(calls.length, 1, 'one quote carries the stored thread')
    const text = calls[0][1]
    assert.ok(text.includes('问：older question'), 'the stored older question is carried')
    assert.ok(text.includes('older answer'), 'the stored older answer is carried')
    assert.ok(text.includes('问：newer question'), 'the stored newest question is carried')
    assert.ok(text.includes('newer answer'), 'the stored newest answer is carried')
    assert.equal(calls[0][2].label, '〔滑词〕2 轮问答')
  }, {
    build: (plugin) => {
      plugin.__test.addRecord({
        id: 'r-two',
        highlightId: 'h-two',
        selection: 'selected passage',
        turns: [
          { question: 'older question', answer: 'older answer', provider: 'p', model: 'm', createdAt: 1000 },
          { question: 'newer question', answer: 'newer answer', provider: 'p', model: 'm', createdAt: 2000 },
        ],
        createdAt: 1000,
        updatedAt: 2000,
      }, 'session-test')
      return cardProps({
        initialHighlightId: 'h-two',
        inputActions: {
          insertQuote: (text, summary) => { calls.push(['insertQuote', text, summary]); return true },
          captureInsertion: () => { calls.push(['captureInsertion']); return { start: 0, end: 10 } },
          insertText: (text) => { calls.push(['insertText', text]); return true },
        },
      })
    },
  })
})

test('a host without quoting inserts the same blockquote as fallback', async () => {
  const inserted = []
  globalThis.fetch = numberedAnswerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'first question')
    await flush(40)
    await askQuestion(container, 'second question')
    await flush(40)

    await act(async () => {
      click(footerButton(container, 'backToMain'))
    })
    await flush()

    assert.equal(inserted.length, 1, 'the text fallback ran once')
    assert.ok(inserted[0].startsWith('> selected passage'), 'the selection is the first quoted line')
    assert.ok(inserted[0].includes('第 1 轮回答') && inserted[0].includes('第 2 轮回答'), 'both rounds ride the blockquote')
    assert.ok(
      inserted[0].split('\n').every((line) => line.startsWith('> ')),
      'the fallback quotes every line, so the mainline still collapses it',
    )
    assert.ok(container.textContent.includes('inserted'), 'the card confirms the insertion')
  }, {
    props: {
      // No insertQuote: only raw text insertion is available.
      inputActions: {
        captureInsertion: () => ({ start: 0, end: 10 }),
        insertText: (text) => { inserted.push(text); return true },
      },
    },
  })
})

/* --- locating a record --- */

test('locating a record whose highlight is gone reports it', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    // A record that no highlight points at: nothing to jump to.
    plugin.__test.addRecord({
      id: 'r-orphan',
      selection: 'a passage with no highlight',
      turns: [{ question: 'q', answer: 'a', provider: 'p', model: 'm', createdAt: 1000 }],
      createdAt: 1000,
      updatedAt: 1000,
    }, 'session-test')

    // No ask here, so the footer label carries the record count it knows about.
    const panel = [...container.querySelectorAll('.clipchat-actions__btn')]
      .find((button) => button.textContent.startsWith('records'))
    assert.ok(panel, 'the records button rendered')
    await act(async () => {
      click(panel)
    })
    const locate = container.querySelector('.clipchat-card__record-locate')
    assert.ok(locate, 'the locate button rendered')
    await act(async () => {
      click(locate)
    })

    assert.ok(container.textContent.includes('locateFailed'), 'the failure is reported')
  })
})

test('locating a record closes the card and starts the jump', async () => {
  globalThis.fetch = answerFetch()
  let dismissed = 0
  await withCard(async ({ container, plugin }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'records 1'))
    })
    const locate = container.querySelector('.clipchat-card__record-locate')
    await act(async () => {
      click(locate)
    })
    await flush()

    assert.equal(dismissed, 1, 'the card closed before the jump')
  }, {
    props: {
      dismiss: () => { dismissed += 1 },
    },
  })
})

/* --- the highlight toggle in the footer --- */

test('the highlight button marks the passage and unmarking drops its records', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    assert.equal(plugin.__test.recordCount(), 1, 'the answer was recorded')
    assert.ok(footerButton(container, 'unhighlight'), 'the passage is marked')

    // Unmarking must take the record with it: an unmarked passage keeps nothing.
    await act(async () => {
      click(footerButton(container, 'unhighlight'))
    })
    await flush()

    assert.equal(plugin.__test.recordCount(), 0, 'the record went with the highlight')
    assert.ok(footerButton(container, 'highlight'), 'the button now offers to mark it')
    assert.doesNotMatch(container.textContent, /my question/, 'the thread is forgotten in one click')
    assert.equal(container.querySelector('.clipchat-card__ta').value, '', 'the draft is cleared too')
  })
})

test('cancelling a highlight during an ask cannot recreate a record from the late answer', async () => {
  const scripted = delayedAnswerFetch()
  globalThis.fetch = scripted.fetch
  await withCard(async ({ container, plugin }) => {
    await askQuestion(container, 'late question')
    await flush(40)
    await act(async () => {
      click(footerButton(container, 'unhighlight'))
    })
    await act(async () => {
      scripted.release()
    })
    await flush(140)

    assert.equal(plugin.__test.recordCount(), 0, 'the late answer could not recreate the record')
    assert.equal(plugin.__test.hasHighlight(NODE_KEY, 'selected passage'), false)
    assert.doesNotMatch(container.textContent, /late question/, 'the thread was discarded')
  })
})

test('marking a passage without asking still highlights it', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    const button = footerButton(container, 'highlight')
    assert.ok(button, 'the mark button rendered')
    await act(async () => {
      click(button)
    })
    await flush()

    assert.ok(plugin.__test.hasHighlight(NODE_KEY, 'selected passage'), 'the passage was highlighted')
    assert.ok(footerButton(container, 'unhighlight'), 'the button flipped')
  })
})

/* --- failed background reads --- */

test('a failed model catalog leaves the card usable', async () => {
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  globalThis.fetch = async (url) => {
    if (String(url).includes('/models')) throw new Error('catalog down')
    return answerFetch()(url)
  }
  try {
    await withCard(async ({ container }) => {
      await flush()
      assert.ok(container.querySelector('.clipchat-card__modelbtn'), 'the menu still renders')
      assert.ok(warnings.some((line) => line.includes('model list was not loaded')), 'the failure was logged')
    })
  } finally {
    console.warn = originalWarn
  }
})

test('detailed mode reports a session it cannot read', async () => {
  globalThis.fetch = answerFetch({ digest: null })
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    assert.ok(container.querySelector('.clipchat-strip').className.includes('is-degraded'))
  }, {
    props: { sessionId: '' },
  })
})

test('detailed mode reports a digest request that throws', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('/context')) throw new Error('context route down')
    return answerFetch()(url)
  }
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    assert.ok(container.querySelector('.clipchat-strip').className.includes('is-degraded'))
  })
})

test('a failed cross-session search reports the error', async () => {
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/search')) throw new Error('search down')
    return base(url, init)
  }

  await withCard(async ({ container }) => {
    await act(async () => {
      click(footerButton(container, 'records 0'))
    })
    await act(async () => {
      click(container.querySelectorAll('.clipchat-records__tab')[1])
    })
    await flush(320)

    assert.ok(container.querySelector('.clipchat-card__error'), 'the failure is shown')
    assert.ok(container.textContent.includes('searchFailed'))
  })
})

test('a failed clipboard write leaves the answer alone', async () => {
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => { throw new Error('denied') } } },
    configurable: true,
  })
  globalThis.fetch = answerFetch()

  try {
    await withCard(async ({ container }) => {
      await askQuestion(container, 'my question')
      await flush(40)
      const copy = [...container.querySelectorAll('button')]
        .find((button) => button.className.includes('clipchat-card__copy'))
      await act(async () => {
        click(copy)
      })
      await flush()

      assert.ok(container.querySelector('.clipchat-card__a'), 'the answer is still there')
      assert.equal(copy.textContent.includes('copied'), false, 'no false confirmation')
    })
  } finally {
    delete globalThis.navigator
  }
})

test('a digest with no usable content is reported as degraded', async () => {
  globalThis.fetch = answerFetch({ digest: { available: true, digest: '', stats: {} } })
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    assert.ok(container.querySelector('.clipchat-strip').className.includes('is-degraded'),
      'an empty digest counts as unavailable')
  })
})

test('a digest marked unavailable is reported as degraded', async () => {
  globalThis.fetch = answerFetch({ digest: { available: false } })
  await withCard(async ({ container }) => {
    await act(async () => {
      click(container.querySelector('.clipchat-strip__switch'))
    })
    await flush()
    assert.ok(container.querySelector('.clipchat-strip').className.includes('is-degraded'))
  })
})

test('the search copy button copies a result and confirms it', async () => {
  const written = []
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async (text) => { written.push(text) } } },
    configurable: true,
  })
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/search')) {
      return {
        ok: true,
        json: async () => ({
          items: [{
            sessionId: 'other-session',
            recordId: 'r-other',
            selection: 'a passage from elsewhere',
            question: 'a question',
            answer: 'an answer',
            provider: 'deepseek',
            model: 'deepseek-chat',
            createdAt: 1_700_000_000_000,
          }],
          total: 1,
          truncated: false,
        }),
      }
    }
    return base(url, init)
  }

  try {
    await withCard(async ({ container }) => {
      await act(async () => {
        click(footerButton(container, 'records 0'))
      })
      await act(async () => {
        click(container.querySelectorAll('.clipchat-records__tab')[1])
      })
      await flush(320)

      const copy = [...container.querySelectorAll('.clipchat-search__actions button')][0]
      assert.ok(copy, 'the copy button rendered')
      await act(async () => {
        click(copy)
      })
      await flush()

      assert.deepEqual(written, ['a question\n\nan answer'], 'the Q&A was copied')
      assert.ok(copy.textContent.includes('copied'), 'the button confirms')
    })
  } finally {
    delete globalThis.navigator
  }
})

test('a search result can be inserted back into the main composer', async () => {
  const calls = []
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/search')) {
      return {
        ok: true,
        json: async () => ({
          items: [{
            sessionId: 'other-session',
            recordId: 'r-other',
            selection: 'a passage from elsewhere',
            question: 'a newer question',
            answer: 'a newer answer',
            turns: [
              { question: 'an earlier question', answer: 'an earlier answer' },
              { question: 'a newer question', answer: 'a newer answer' },
            ],
            provider: 'deepseek',
            model: 'deepseek-chat',
            createdAt: 1_700_000_000_000,
          }],
          total: 1,
          truncated: false,
        }),
      }
    }
    return base(url, init)
  }

  await withCard(async ({ container }) => {
    await act(async () => {
      click(footerButton(container, 'records 0'))
    })
    await act(async () => {
      click(container.querySelectorAll('.clipchat-records__tab')[1])
    })
    await flush(320)

    const insert = [...container.querySelectorAll('.clipchat-search__actions button')][1]
    await act(async () => {
      click(insert)
    })
    await flush()
    assert.equal(calls.length, 1, 'one quote carries the result')
    const text = calls[0][1]
    assert.ok(text.includes('an earlier answer'), 'the earlier turn is carried')
    assert.ok(text.includes('a newer answer'), 'the newest turn is carried')
    assert.equal(calls[0][2].label, '〔滑词〕2 轮问答', 'the chip counts the stored rounds')
  }, {
    props: {
      inputActions: {
        insertQuote: (text, summary) => { calls.push(['insertQuote', text, summary]); return true },
        captureInsertion: () => { calls.push(['captureInsertion']); return { start: 0, end: 4 } },
        insertText: (text) => { calls.push(['insertText', text]); return true },
      },
    },
  })
})

test('a clipboard that does not exist is handled quietly', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    const copy = [...container.querySelectorAll('button')]
      .find((button) => button.className.includes('clipchat-card__copy'))
    // No navigator at all in this run: the handler must return, not throw.
    await act(async () => {
      click(copy)
    })
    await flush()
    assert.ok(container.querySelector('.clipchat-card__a'), 'the answer is untouched')
  })
})

test('a card mousedown focuses the card but leaves controls alone', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container }) => {
    const card = container.querySelector('.clipchat-card')
    let focused = 0
    card.focus = () => { focused += 1 }

    // A mousedown on a control keeps that control's focus.
    const button = container.querySelector('.clipchat-card__close')
    await act(async () => {
      button.dispatchEvent(new globalThis.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
    assert.equal(focused, 0, 'a control did not steal focus for the card')

    // A mousedown on plain card chrome focuses the card, keeping the surface open.
    const bar = container.querySelector('.clipchat-card__bar')
    await act(async () => {
      bar.dispatchEvent(new globalThis.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
    assert.equal(focused, 1, 'plain chrome focused the card')
  })
})

test('re-marking a passage whose highlight id is gone clears the flag', async () => {
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    // Drop the highlight behind the card's back, then press the button.
    const id = plugin.__test.highlightIdOf(NODE_KEY, 'selected passage')
    plugin.__test.removeHighlight(id)

    await act(async () => {
      click(footerButton(container, 'unhighlight'))
    })
    await flush()
    assert.ok(footerButton(container, 'highlight'), 'the flag cleared without a highlight to remove')
  })
})

test('a denied search clipboard write is swallowed', async () => {
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => { throw new Error('denied') } } },
    configurable: true,
  })
  const base = answerFetch()
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/dsh-clipchat/search')) {
      return {
        ok: true,
        json: async () => ({
          items: [{
            sessionId: 'other-session',
            recordId: 'r-other',
            selection: 'a passage',
            question: 'a question',
            answer: 'an answer',
            provider: 'deepseek',
            model: 'deepseek-chat',
            createdAt: 1_700_000_000_000,
          }],
          total: 1,
          truncated: false,
        }),
      }
    }
    return base(url, init)
  }

  try {
    await withCard(async ({ container }) => {
      await act(async () => {
        click(footerButton(container, 'records 0'))
      })
      await act(async () => {
        click(container.querySelectorAll('.clipchat-records__tab')[1])
      })
      await flush(320)

      const copy = [...container.querySelectorAll('.clipchat-search__actions button')][0]
      await act(async () => {
        click(copy)
      })
      await flush()

      assert.ok(container.querySelector('.clipchat-search__row'), 'the result survived')
      assert.equal(copy.textContent.includes('copied'), false, 'no false confirmation')
    })
  } finally {
    delete globalThis.navigator
  }
})

test('selecting the same words twice keeps one highlight and one record', async () => {
  // The bug the reader reported: asking twice about what looked like one
  // passage left two underlines and two records, because the second selection
  // ended two characters earlier and was treated as a different passage.
  globalThis.fetch = answerFetch()
  await withCard(async ({ container, plugin }) => {
    await askQuestion(container, 'my question')
    await flush(40)
    assert.equal(plugin.__test.recordCount(), 1, 'the first ask recorded once')

    const id = plugin.__test.highlightIdFor(NODE_KEY, 'selected passage', ANCHOR)
    assert.ok(id, 'the passage has a highlight')

    // The same words, one character shorter.
    const shorter = {
      nodeKey: NODE_KEY,
      sourceIndex: 0,
      spans: [{ blockIndex: 0, start: 0, end: 15 }],
      text: 'selected passag',
    }
    assert.equal(
      plugin.__test.highlightIdFor(NODE_KEY, shorter.text, shorter),
      id,
      'a shorter selection of the same words resolves to the same highlight',
    )
    assert.equal(
      plugin.__test.addHighlight(shorter, null),
      null,
      'and asking about it does not create a second highlight',
    )
  })
})
