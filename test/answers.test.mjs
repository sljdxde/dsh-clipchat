import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { answerKeyOf, createAnswers } from '../lib/answers.js'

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
