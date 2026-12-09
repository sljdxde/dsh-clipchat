/**
 * Idle guard for one model stream.
 *
 * The host's own idle timeout is measured in minutes; a quote card that shows
 * "answering" for that long reads as broken. This wrapper yields chunks
 * unchanged and aborts the call after `idleMs` without one, even when the
 * provider ignores the abort signal.
 *
 * @module dsh-clipchat/lib/stream
 */

/** How long a stream may stay silent before the card gives up. */
export const STREAM_IDLE_TIMEOUT_MS = 180000

/** DeepSeek's native tool-call block delimiters. */
const DSML_START = '<||DSML||'
const DSML_CALLS_END = '</||DSML||calls>'
const DSML_INVOKE_END = '</||DSML||invoke>'

/**
 * Remove DeepSeek DSML tool-call blocks from streamed answer text.
 *
 * A provider can emit its native tool format as ordinary text when no tools
 * were declared. Those blocks are protocol, not prose, so they must never
 * reach the card. The filter holds a short tail so a marker split across
 * chunks cannot leak, and an unterminated block is discarded at flush.
 *
 * @returns {{ push: (text: string) => string, flush: () => string, readonly sawMarkup: boolean }} stateful filter.
 */
export function createDsmlFilter() {
  let buffer = ''
  let endMarker = null
  let sawMarkup = false

  /** Choose the closing delimiter from the opening tag. */
  const markerFor = (text) => {
    if (text.includes('calls>')) return DSML_CALLS_END
    if (text.includes('invoke')) return DSML_INVOKE_END
    return null
  }

  /** Drop a final fragment that may be the beginning of a marker. */
  const flushTail = (text) => {
    const start = text.lastIndexOf('<')
    if (start >= 0 && DSML_START.startsWith(text.slice(start))) return text.slice(0, start)
    return text
  }

  /** Length of a suffix that could still become the opening marker. */
  const partialStartLength = (text) => {
    for (let length = Math.min(text.length, DSML_START.length - 1); length > 0; length -= 1) {
      if (DSML_START.startsWith(text.slice(-length))) return length
    }
    return 0
  }

  const drain = (final) => {
    let out = ''
    for (;;) {
      if (endMarker !== null) {
        const end = buffer.indexOf(endMarker)
        if (end < 0) {
          if (final) {
            buffer = ''
            endMarker = null
          }
          break
        }
        buffer = buffer.slice(end + endMarker.length)
        endMarker = null
        continue
      }

      const start = buffer.indexOf(DSML_START)
      if (start < 0) {
        const safe = buffer.length - partialStartLength(buffer)
        out += buffer.slice(0, safe)
        buffer = buffer.slice(safe)
        if (final) {
          out += flushTail(buffer)
          buffer = ''
        }
        break
      }

      out += buffer.slice(0, start)
      buffer = buffer.slice(start)
      sawMarkup = true
      const marker = markerFor(buffer)
      if (marker === null) {
        if (final) {
          buffer = ''
          endMarker = null
        }
        break
      }
      endMarker = marker
    }
    return out
  }

  return {
    push(text) {
      if (typeof text !== 'string' || text.length === 0) return ''
      buffer += text
      return drain(false)
    },
    flush() {
      return drain(true)
    },
    get sawMarkup() {
      return sawMarkup
    },
  }
}

/** Raised by {@link withIdleTimeout} when the provider goes quiet. */
export class StreamIdleTimeoutError extends Error {
  /** @param {number} idleMs - the budget that elapsed. */
  constructor(idleMs) {
    super(`模型 ${Math.round(idleMs / 1000)} 秒没有返回任何内容`)
    this.name = 'StreamIdleTimeoutError'
  }
}

/**
 * Yield every chunk of `stream`, failing after an idle gap.
 *
 * @param {AsyncIterable<unknown>} stream - provider stream.
 * @param {{ idleMs?: number, onTimeout?: () => void }} [options] - idle budget and abort hook.
 * @returns {AsyncGenerator<unknown>} the same chunks.
 */
export async function* withIdleTimeout(stream, options = {}) {
  const idleMs = options.idleMs ?? STREAM_IDLE_TIMEOUT_MS
  const iterator = stream[Symbol.asyncIterator]()
  for (;;) {
    let timer
    const outcome = await Promise.race([
      iterator.next().then(
        (result) => ({ kind: 'value', result }),
        (error) => ({ kind: 'error', error }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), idleMs)
        timer.unref?.()
      }),
    ])
    clearTimeout(timer)
    if (outcome.kind === 'timeout') {
      options.onTimeout?.()
      try {
        const closing = iterator.return?.()
        if (closing !== undefined && typeof closing.catch === 'function') closing.catch(() => {})
      } catch {
        /* A provider that refuses to close must not block the error path. */
      }
      throw new StreamIdleTimeoutError(idleMs)
    }
    if (outcome.kind === 'error') throw outcome.error
    if (outcome.result.done === true) return
    yield outcome.result.value
  }
}
