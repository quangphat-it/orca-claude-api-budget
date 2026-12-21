import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  closeActiveAnchor,
  extendAnchors,
  resizeActiveAnchor,
  rollingView,
  sessionView,
  type SessionAnchor
} from '../src/core/budget/windows.ts'
import { dailySeries, dayKey, summarize } from '../src/core/budget/aggregates.ts'
import { buildLedger } from '../src/core/budget/ledger.ts'
import { computeSnapshot, usdToNano } from '../src/core/budget/snapshot.ts'
import { DEFAULT_PRICING_CONTEXT } from '../src/core/pricing/pricing-engine.ts'
import { DEFAULT_SETTINGS } from '../src/core/settings.ts'
import { HOUR, T0, makeRequest } from './helpers.ts'

const FIVE_HOURS = 5 * HOUR
const USD = 1_000_000_000

test('first request opens a 5-hour session; requests inside it join it', () => {
  const anchors = extendAnchors([], [T0, T0 + HOUR, T0 + FIVE_HOURS - 1], FIVE_HOURS)
  assert.deepEqual(anchors, [{ start: T0, durationMs: FIVE_HOURS }])
})

test('a session expires at start + 5h and the next request opens a new one', () => {
  const anchors = extendAnchors([], [T0, T0 + FIVE_HOURS, T0 + 9 * HOUR], FIVE_HOURS)
  assert.deepEqual(anchors.map((anchor) => anchor.start), [T0, T0 + FIVE_HOURS])
  const waiting = sessionView(anchors, [], usdToNano(15), T0 + 11 * HOUR)
  assert.equal(waiting.active, false)
})

test('a late record never moves an existing window; it opens a clipped one in the gap', () => {
  const anchors: SessionAnchor[] = [{ start: T0, durationMs: FIVE_HOURS }, { start: T0 + 8 * HOUR, durationMs: FIVE_HOURS }]
  const extended = extendAnchors(anchors, [T0 + 6 * HOUR], FIVE_HOURS)
  assert.deepEqual(extended, [
    { start: T0, durationMs: FIVE_HOURS },
    { start: T0 + 6 * HOUR, durationMs: 2 * HOUR },
    { start: T0 + 8 * HOUR, durationMs: FIVE_HOURS }
  ])
})

test('session view: consumed, remaining, unclamped percent, over-budget and reset time', () => {
  const anchors = [{ start: T0, durationMs: FIVE_HOURS }]
  const spends = [{ ts: T0, costNano: 10 * USD }, { ts: T0 + HOUR, costNano: 9.5 * USD }, { ts: T0 + FIVE_HOURS, costNano: 99 * USD }]
  const view = sessionView(anchors, spends, usdToNano(15), T0 + 2 * HOUR)
  assert.equal(view.spentNano, 19.5 * USD)
  assert.equal(view.remainingNano, 0)
  assert.equal(view.overNano, 4.5 * USD)
  assert.equal(view.percent, 130)
  assert.equal(view.nextChangeAt, T0 + FIVE_HOURS)
  assert.equal(view.projectedExhaustionAt, null)
})

test('session view projects exhaustion from the current rate', () => {
  const view = sessionView([{ start: T0, durationMs: FIVE_HOURS }], [{ ts: T0, costNano: 5 * USD }], usdToNano(15), T0 + HOUR)
  assert.equal(view.remainingNano, 10 * USD)
  assert.equal(view.projectedExhaustionAt, T0 + 3 * HOUR)
})

test('rolling view sums the last 5 hours and reports when spend ages out', () => {
  const spends = [{ ts: T0, costNano: 1 * USD }, { ts: T0 + 2 * HOUR, costNano: 2 * USD }, { ts: T0 + 6 * HOUR, costNano: 4 * USD }]
  const view = rollingView(spends, FIVE_HOURS, usdToNano(15), T0 + 6 * HOUR + 1)
  assert.equal(view.spentNano, 6 * USD)
  assert.equal(view.nextChangeAt, T0 + 7 * HOUR)
})

test('duration changes affect only the running window; manual reset closes it locally', () => {
  const anchors = [{ start: T0, durationMs: FIVE_HOURS }, { start: T0 + 10 * HOUR, durationMs: FIVE_HOURS }]
  const resized = resizeActiveAnchor(anchors, 3 * HOUR, T0 + 11 * HOUR)
  assert.deepEqual(resized[0], anchors[0])
  assert.equal(resized[1]?.durationMs, 3 * HOUR)
  const closed = closeActiveAnchor(resized, T0 + 11 * HOUR)
  assert.equal(closed[1]?.durationMs, HOUR)
  assert.equal(sessionView(closed, [], usdToNano(15), T0 + 11 * HOUR).active, false)
})

test('restart: persisted anchors restore the same active window', () => {
  const persisted = JSON.parse(JSON.stringify(extendAnchors([], [T0], FIVE_HOURS))) as SessionAnchor[]
  const restored = extendAnchors(persisted, [T0, T0 + HOUR], FIVE_HOURS)
  assert.deepEqual(restored, [{ start: T0, durationMs: FIVE_HOURS }])
  assert.equal(sessionView(restored, [], usdToNano(15), T0 + 2 * HOUR).start, T0)
})

test('calendar days follow the configured time zone', () => {
  const lateUtc = Date.UTC(2026, 11, 20, 23, 30)
  assert.equal(dayKey(lateUtc, 'UTC'), '2026-12-20')
  assert.equal(dayKey(lateUtc, 'Asia/Ho_Chi_Minh'), '2026-12-21')
  assert.equal(dayKey(lateUtc, 'America/Los_Angeles'), '2026-12-20')
})

test('daily series has one point per calendar day across DST changes', () => {
  const afterDst = Date.UTC(2026, 2, 10, 12)
  const series = dailySeries([], 7, afterDst, 'America/New_York')
  assert.deepEqual(series.map((point) => point.day), ['2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'])
})

test('summaries count processed tokens once and compute the cache hit rate', () => {
  const ledger = buildLedger(
    [
      makeRequest({ key: 'p:1', usage: { input: 100, output: 50, cacheRead: 300, cacheWrite: 100, cacheWrite5m: 100, cacheWrite1h: 0, thinking: 40 } }),
      makeRequest({ key: 'p:2', sessionId: 'session-b', usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 0 } })
    ],
    DEFAULT_PRICING_CONTEXT,
    []
  )
  const summary = summarize(ledger.tracked)
  assert.equal(summary.processedTokens, 560)
  assert.equal(summary.sessions, 2)
  assert.equal(summary.cacheHitRate, 300 / 500)
})

test('snapshot: unknown models and incomplete usage stay out of totals but are counted', () => {
  const now = T0 + HOUR
  const ledger = buildLedger(
    [
      makeRequest({ key: 'p:1', usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      makeRequest({ key: 'p:2', model: 'claude-mystery-1', usage: { input: 9_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      makeRequest({ key: 'p:3', usage: { input: 1 } }),
      makeRequest({ key: 'p:4', project: 'secret-client', usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } })
    ],
    DEFAULT_PRICING_CONTEXT,
    ['Secret-Client']
  )
  const anchors = extendAnchors([], ledger.tracked.map((request) => request.ts), FIVE_HOURS)
  const snapshot = computeSnapshot(ledger, anchors, { ...DEFAULT_SETTINGS, timeZone: 'UTC', weeklyBudgetUsd: 100 }, now)
  assert.equal(snapshot.window.spentNano, 2 * USD)
  assert.equal(snapshot.today.costNano, 2 * USD)
  assert.equal(snapshot.week.costNano, 2 * USD)
  assert.equal(snapshot.week.budget?.percent, 2)
  assert.equal(snapshot.today.budget, null)
  assert.deepEqual(snapshot.exclusions.window, { excluded: 1, incomplete: 1 })
  assert.deepEqual(snapshot.exclusions.excludedModels, [{ model: 'claude-mystery-1', count: 1 }])
  assert.equal(snapshot.models[0]?.share, 100)
})
