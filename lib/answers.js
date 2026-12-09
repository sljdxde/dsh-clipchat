/**
 * Durable per-highlight answer snapshots.
 *
 * An ask can outlive the card that started it (window switch, page reload).
 * The ask route keeps consuming the model stream after the client disconnects,
 * writes the final answer here, and the client fetches it on reopen.
 *
 * @module dsh-clipchat/lib/answers
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultStoreRoot } from './store.js'

/** Answers older than this are ignored and swept. */
export const ANSWER_TTL_MS = 60 * 60 * 1000
/** Hard cap on in-memory entries. */
export const ANSWER_MAX = 200
/** Minimum gap between best-effort disk sweeps. */
export const ANSWER_SWEEP_INTERVAL_MS = 10 * 60 * 1000

/** Stable key for one round, or the legacy slot for an older client. */
export function answerKeyOf(sessionId, highlightId, startedAt) {
  const key = `${sessionId}\u0000${highlightId}`
  return startedAt === undefined ? key : `${key}\u0000${startedAt}`
}

/** Safe file name for a key. */
function fileNameOf(key) {
  return `${createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`
}

/**
 * Create the in-memory + on-disk answer store.
 * @param {{ root?: string, now?: () => number }} [options] - test seams.
 */
export function createAnswers(options = {}) {
  const root = options.root ?? join(defaultStoreRoot(), 'answers')
  const now = options.now ?? Date.now
  const entries = new Map()
  let lastSweepAt = 0
  let sweepPromise = null

  const isStale = (entry) => now() - entry.updatedAt > ANSWER_TTL_MS

  /** Drop expired entries and enforce the cap. */
  function prune() {
    for (const [key, entry] of entries) if (isStale(entry)) entries.delete(key)
    while (entries.size > ANSWER_MAX) entries.delete(entries.keys().next().value)
  }

  /** Persist one entry atomically; failures only lose the durable copy. */
  async function persist(entry) {
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      const path = join(root, fileNameOf(entry.key))
      const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
      await writeFile(tmp, JSON.stringify(entry), { mode: 0o600 })
      await rename(tmp, path)
    } catch {
      /* The in-memory copy still serves the running host. */
    }
  }

  /**
   * Remove expired snapshots and cap the directory, including files no client
   * ever read again. Sweep failures are ignored: they cost disk, never answers.
   * @returns {Promise<{ removed: number, kept: number }>} sweep counts.
   */
  async function sweepNow() {
    let names
    try {
      names = await readdir(root)
    } catch {
      return { removed: 0, kept: 0 }
    }
    const cutoff = now() - ANSWER_TTL_MS
    const keep = []
    let removed = 0
    const removeFile = async (path) => {
      try {
        await rm(path, { force: true })
        return true
      } catch {
        /* A concurrent write or permission failure is retried next sweep. */
        return false
      }
    }
    for (const name of names) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue
      const path = join(root, name)
      let file
      try {
        file = await stat(path)
      } catch {
        continue
      }
      if (!file.isFile()) continue
      if (file.mtimeMs < cutoff) {
        if (await removeFile(path)) removed += 1
        continue
      }
      if (name.endsWith('.json')) keep.push({ path, mtime: file.mtimeMs })
    }
    keep.sort((left, right) => right.mtime - left.mtime)
    while (keep.length > ANSWER_MAX) {
      const oldest = keep.pop()
      if (await removeFile(oldest.path)) removed += 1
    }
    return { removed, kept: keep.length }
  }

  /** Run at most once per interval, coalescing concurrent callers. */
  function sweep(force = false) {
    if (sweepPromise !== null) return sweepPromise
    if (!force && now() - lastSweepAt < ANSWER_SWEEP_INTERVAL_MS) {
      return Promise.resolve({ removed: 0, kept: 0 })
    }
    lastSweepAt = now()
    sweepPromise = sweepNow().finally(() => { sweepPromise = null })
    return sweepPromise
  }

  return {
    /**
     * Start one answer slot.
     * @param {{ sessionId: string, highlightId: string, startedAt?: number, selection: string, question: string, provider?: string, model?: string }} meta - identity.
     * @returns {string} the storage key.
     */
    begin(meta) {
      prune()
      void sweep()
      const key = answerKeyOf(meta.sessionId, meta.highlightId, meta.startedAt)
      entries.set(key, {
        key,
        ...meta,
        status: 'streaming',
        answer: '',
        createdAt: now(),
        updatedAt: now(),
      })
      return key
    },

    /** Append streamed text. */
    append(key, text) {
      const entry = entries.get(key)
      if (entry === undefined || entry.status !== 'streaming') return
      entry.answer += text
      entry.updatedAt = now()
    },

    /** Close one slot successfully. */
    finish(key, extra = {}) {
      const entry = entries.get(key)
      if (entry === undefined) return
      entry.status = 'done'
      entry.updatedAt = now()
      if (extra.usage !== undefined) entry.usage = extra.usage
      if (extra.provider !== undefined) entry.provider = extra.provider
      if (extra.model !== undefined) entry.model = extra.model
      return persist(entry)
    },

    /** Close one slot with a readable failure. */
    fail(key, message) {
      const entry = entries.get(key)
      if (entry === undefined) return
      entry.status = 'error'
      entry.error = typeof message === 'string' ? message : String(message)
      entry.updatedAt = now()
      return persist(entry)
    },

    /**
     * Read one slot, loading it from disk after a host restart.
     * @param {string} sessionId - conversation id.
     * @param {string} highlightId - highlight id.
     * @param {number} [startedAt] - round timestamp provided by the client.
     * @returns {Promise<object | null>} the entry.
     */
    async read(sessionId, highlightId, startedAt) {
      const key = answerKeyOf(sessionId, highlightId, startedAt)
      const cached = entries.get(key)
      if (cached !== undefined) {
        if (isStale(cached)) {
          entries.delete(key)
          return null
        }
        return { ...cached }
      }
      try {
        const raw = await readFile(join(root, fileNameOf(key)), 'utf8')
        const entry = JSON.parse(raw)
        if (entry === null || typeof entry !== 'object' || entry.key !== key) return null
        if (isStale(entry)) {
          await rm(join(root, fileNameOf(key)), { force: true })
          return null
        }
        entries.set(key, entry)
        return { ...entry }
      } catch {
        return null
      }
    },
    /** Force an expiration/cap sweep, used at startup and by tests. */
    sweep() {
      return sweep(true)
    },
  }
}
