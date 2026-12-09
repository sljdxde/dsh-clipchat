import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ANSWER_MAX, ANSWER_TTL_MS, answerKeyOf, createAnswers,
} from '../lib/answers.js'

test('an answer slot streams, finishes and survives a store reload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  const answers = createAnswers({ root })
  const key = answers.begin({
    sessionId: 'session-1',
    highlightId: 'h1',
    selection: 'passage',
    question: 'q',
    provider: 'deepseek',
    model: 'chat',
  })
  assert.equal(key, answerKeyOf('session-1', 'h1'))
  answers.append(key, 'part one ')
  answers.append(key, 'part two')
  await answers.finish(key, { usage: { inputTokens: 3, outputTokens: 2 } })

  const memory = await answers.read('session-1', 'h1')
  assert.equal(memory.status, 'done')
  assert.equal(memory.answer, 'part one part two')

  // A new store instance (host restart) reads the persisted copy.
  const restarted = createAnswers({ root })
  const fromDisk = await restarted.read('session-1', 'h1')
  assert.equal(fromDisk.status, 'done')
  assert.equal(fromDisk.answer, 'part one part two')
})

test('failed slots and expired slots are not returned', async () => {
  let now = 1000
  const answers = createAnswers({ root: await mkdtemp(join(tmpdir(), 'clipchat-answers-')), now: () => now })
  const key = answers.begin({ sessionId: 's', highlightId: 'h', selection: 'p', question: 'q' })
  await answers.fail(key, 'model down')
  assert.equal((await answers.read('s', 'h')).status, 'error')

  now += 2 * 60 * 60 * 1000
  assert.equal(await answers.read('s', 'h'), null)
})

test('an unwritable answer directory keeps the in-memory slot', async () => {
  const root = join(await mkdtemp(join(tmpdir(), 'clipchat-answers-')), 'blocked')
  await writeFile(root, 'not a directory')
  const answers = createAnswers({ root })
  const key = answers.begin({ sessionId: 's', highlightId: 'h', selection: 'p', question: 'q' })
  answers.append(key, 'answer')
  await answers.finish(key)
  assert.equal((await answers.read('s', 'h')).answer, 'answer')
})

test('a stale persisted slot is removed when read from disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  let now = 1000
  const before = createAnswers({ root, now: () => now })
  const key = before.begin({ sessionId: 's', highlightId: 'h', selection: 'p', question: 'q' })
  await before.finish(key)

  now += 2 * 60 * 60 * 1000
  const after = createAnswers({ root, now: () => now })
  assert.equal(await after.read('s', 'h'), null)
})

test('sweep removes expired snapshots, stale temp files and the oldest excess', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  const now = Date.now()
  const old = new Date(now - ANSWER_TTL_MS - 60_000)
  for (let index = 0; index < ANSWER_MAX + 5; index += 1) {
    await writeFile(join(root, `recent-${index}.json`), '{}')
    await utimes(join(root, `recent-${index}.json`), old, new Date(now))
  }
  await writeFile(join(root, 'expired.json'), '{}')
  await utimes(join(root, 'expired.json'), old, old)
  await writeFile(join(root, 'stale.tmp'), '{}')
  await utimes(join(root, 'stale.tmp'), old, old)
  await writeFile(join(root, 'keep.txt'), 'not a snapshot')
  await utimes(join(root, 'keep.txt'), old, old)
  await mkdir(join(root, 'folder.json'))

  const answers = createAnswers({ root, now: () => now })
  const result = await answers.sweep()
  assert.equal(result.kept, ANSWER_MAX)
  assert.equal(result.removed, 1 + 1 + 5)
  const names = await readdir(root)
  assert.equal(await stat(join(root, 'keep.txt')).then(() => true), true, 'unrelated files stay')
  assert.equal(await stat(join(root, 'folder.json')).then((file) => file.isDirectory()), true)
  assert.equal((await readdir(root)).filter((name) => name === 'expired.json').length, 0)
  assert.equal(names.includes('stale.tmp'), false)
})

test('sweep tolerates missing roots, bad entries and a read-only directory', async () => {
  const missing = join(await mkdtemp(join(tmpdir(), 'clipchat-answers-')), 'missing')
  assert.deepEqual(await createAnswers({ root: missing }).sweep(), { removed: 0, kept: 0 })

  const badRoot = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  await symlink(join(badRoot, 'gone'), join(badRoot, 'dangling.json'))
  await mkdir(join(badRoot, 'folder.json'))
  const bad = createAnswers({ root: badRoot })
  assert.deepEqual(await bad.sweep(), { removed: 0, kept: 0 })

  const readOnlyRoot = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  const old = new Date(Date.now() - ANSWER_TTL_MS - 60_000)
  await writeFile(join(readOnlyRoot, 'expired.json'), '{}')
  await utimes(join(readOnlyRoot, 'expired.json'), old, old)
  await chmod(readOnlyRoot, 0o500)
  try {
    const readOnly = createAnswers({ root: readOnlyRoot })
    assert.deepEqual(await readOnly.sweep(), { removed: 0, kept: 0 })
  } finally {
    await chmod(readOnlyRoot, 0o700)
  }
})

test('concurrent and repeated sweeps coalesce or throttle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  const answers = createAnswers({ root })
  const first = answers.sweep()
  const second = answers.sweep()
  assert.equal(first, second, 'the second caller joins the running sweep')
  await first

  const key = answers.begin({ sessionId: 's', highlightId: 'h', selection: 'p', question: 'q' })
  assert.ok(key)
  // begin schedules a throttled sweep; the forced sweep above is still fresh.
  await new Promise((resolve) => setTimeout(resolve, 1))
})

test('the in-memory answer map keeps only the newest snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipchat-answers-'))
  const answers = createAnswers({ root, now: () => 1000 })
  for (let index = 0; index < ANSWER_MAX + 5; index += 1) {
    answers.begin({ sessionId: 's', highlightId: `h${index}`, selection: 'p', question: 'q' })
  }
  assert.equal(await answers.read('s', 'h0'), null, 'the oldest slot was evicted')
  const newest = await answers.read('s', `h${ANSWER_MAX + 4}`)
  assert.equal(newest.status, 'streaming', 'the newest slot remains available')
})
