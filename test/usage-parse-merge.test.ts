import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTranscriptLine, projectLabel } from '../src/core/usage/transcript-record.ts'
import { mergeRequests, RequestIndex } from '../src/core/usage/request-merge.ts'
import type { RequestRecord } from '../src/core/usage/request.ts'
import { T0, makeRequest, transcriptLine, usageBlock } from './helpers.ts'

function parsed(line: string): RequestRecord {
  const outcome = parseTranscriptLine(line, 'p')
  assert.equal(outcome.kind, 'request', JSON.stringify(outcome))
  if (outcome.kind !== 'request') throw new Error('unreachable')
  return outcome.record
}

test('parses usage metadata and drops content', () => {
  const record = parsed(
    transcriptLine({ id: 'msg_1', cwd: 'C:\\work\\shop-api', usage: usageBlock({ input: 7, output: 9, cache5m: 20, cacheRead: 3, thinking: 4, webSearch: 1 }) })
  )
  assert.deepEqual(record, {
    key: 'p:msg_1',
    ts: T0,
    model: 'claude-sonnet-5-5',
    sessionId: 'session-a',
    project: 'shop-api',
    usage: { input: 7, output: 9, cacheRead: 3, cacheWrite: 20, cacheWrite5m: 20, cacheWrite1h: 0, thinking: 4, webSearch: 1, webFetch: 0 },
    serviceTier: 'standard',
    speed: 'standard',
    geo: 'global',
    flags: { sidechain: false, fallbackCredit: false }
  })
  assert.ok(!JSON.stringify(record).includes('SYNTHETIC CONTENT'))
})

test('skips malformed, partial, synthetic, API-error and non-usage lines', () => {
  const full = transcriptLine({ id: 'msg_1' })
  assert.deepEqual(parseTranscriptLine(full.slice(0, full.length - 10), 'p'), { kind: 'skip', reason: 'malformed' })
  assert.deepEqual(parseTranscriptLine('{"type":"user","message":{"content":"x"}}', 'p'), { kind: 'skip', reason: 'not-usage' })
  assert.deepEqual(parseTranscriptLine(transcriptLine({ id: 'msg_2', model: '<synthetic>' }), 'p'), { kind: 'skip', reason: 'synthetic' })
  assert.deepEqual(parseTranscriptLine(transcriptLine({ id: 'msg_3', isApiErrorMessage: true }), 'p'), { kind: 'skip', reason: 'api-error' })
  assert.deepEqual(parseTranscriptLine(transcriptLine({ id: '' }), 'p'), { kind: 'skip', reason: 'missing-id' })
})

test('accepts non-msg ids and keeps negative or fractional counts out', () => {
  const record = parsed(transcriptLine({ id: 'synthetic-7f3', usage: { input_tokens: -1, output_tokens: 2.5, cache_read_input_tokens: 0 } }))
  assert.equal(record.key, 'p:synthetic-7f3')
  assert.deepEqual(record.usage, { cacheRead: 0 })
})

test('records fallback_credit when present', () => {
  const usage = { ...usageBlock({}), fallback_credit: { amount: 1 } }
  assert.equal(parsed(transcriptLine({ id: 'msg_f', usage })).flags.fallbackCredit, true)
})

test('projectLabel keeps only the last path segment', () => {
  assert.equal(projectLabel('/home/u/work/repo/'), 'repo')
  assert.equal(projectLabel('D:\\project\\x'), 'x')
  assert.equal(projectLabel(undefined), '')
})

test('merge keeps the largest value per field and never sums copies', () => {
  const early = makeRequest({ usage: { input: 10, output: 1, cacheRead: 100, cacheWrite: 0 } })
  const late = makeRequest({ ts: T0 + 500, usage: { input: 10, output: 250, cacheRead: 100, cacheWrite: 0, thinking: 40 } })
  const merged = mergeRequests(early, late)
  assert.deepEqual(merged.usage, { input: 10, output: 250, cacheRead: 100, cacheWrite: 0, thinking: 40 })
  assert.equal(merged.ts, T0)
})

test('merge is order independent and idempotent', () => {
  const copies = [
    makeRequest({ sessionId: 'fork-b', usage: { input: 3, output: 7 } }),
    makeRequest({ sessionId: 'parent-a', usage: { input: 3, output: 9, cacheRead: 1 } }),
    makeRequest({ ts: T0 + 10, sessionId: 'aaa', usage: { input: 4, output: 2 } })
  ]
  const forward = copies.reduce(mergeRequests)
  const backward = [...copies].reverse().reduce(mergeRequests)
  assert.deepEqual(forward, backward)
  assert.deepEqual(mergeRequests(forward, forward), forward)
  assert.equal(forward.sessionId, 'fork-b')
  assert.deepEqual(forward.usage, { input: 4, output: 9, cacheRead: 1 })
})

test('RequestIndex reports added, updated and unchanged', () => {
  const index = new RequestIndex()
  const first = makeRequest({ usage: { input: 1, output: 1 } })
  assert.equal(index.upsert(first).outcome, 'added')
  assert.equal(index.upsert(first).outcome, 'unchanged')
  assert.equal(index.upsert(makeRequest({ usage: { input: 1, output: 5 } })).outcome, 'updated')
  assert.equal(index.size, 1)
  assert.equal(index.get(first.key)?.usage.output, 5)
})

test('mergeRequests is commutative when ts, sessionId and project tie on different models', () => {
  const opus = makeRequest({ model: 'claude-opus-5-5' })
  const sonnet = makeRequest({ model: 'claude-sonnet-5-5' })
  assert.deepEqual(mergeRequests(opus, sonnet), mergeRequests(sonnet, opus))
  assert.equal(mergeRequests(sonnet, opus).model, 'claude-opus-5-5')
})

test('parseTranscriptLine records non-empty usage.iterations as a boolean flag without storing contents and merges with OR', () => {
  const empty = parsed(transcriptLine({ id: 'msg_iter_0', usage: { ...usageBlock({}), iterations: [] } }))
  assert.equal(empty.flags.iterations, undefined)

  const withIter = parsed(
    transcriptLine({ id: 'msg_iter_1', usage: { ...usageBlock({}), iterations: [{ type: 'compaction', text: 'SECRET_ITER' }] } })
  )
  assert.equal(withIter.flags.iterations, true)
  assert.ok(!JSON.stringify(withIter).includes('SECRET_ITER'))

  const withoutIter = makeRequest({ key: withIter.key })
  assert.equal(mergeRequests(withoutIter, withIter).flags.iterations, true)
  assert.equal(mergeRequests(withIter, withoutIter).flags.iterations, true)
})
