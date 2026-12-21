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
  assert.equal(closed[1]?.durationMs, HOUR + 1)
  assert.equal(closed[1]?.closed, true)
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

test('rolling window and 7-day scope use (now - duration, now] everywhere', () => {
  const now = T0 + FIVE_HOURS
  const spends = [
    { ts: T0, costNano: 2 * USD },
    { ts: T0 + 1, costNano: 3 * USD },
    { ts: now, costNano: 5 * USD }
  ]
  const rv = rollingView(spends, FIVE_HOURS, usdToNano(15), now)
  assert.equal(rv.spentNano, 8 * USD)
  assert.equal(rv.requests, 2)
  assert.equal(rv.nextChangeAt, T0 + 1 + FIVE_HOURS)
  const afterExpiry = rollingView(spends, FIVE_HOURS, usdToNano(15), rv.nextChangeAt!)
  assert.equal(afterExpiry.spentNano, 5 * USD)

  const weekNow = T0 + 7 * 24 * HOUR
  const ledger = buildLedger(
    [
      makeRequest({ key: 'p:old', ts: weekNow - 7 * 24 * HOUR, usage: { input: 0, output: 100_000, cacheRead: 0, cacheWrite: 0 } }),
      makeRequest({ key: 'p:now', ts: weekNow, usage: { input: 0, output: 500_000, cacheRead: 0, cacheWrite: 0 } }),
      makeRequest({ key: 'p:ex-old', ts: weekNow - 7 * 24 * HOUR, model: 'claude-mystery-old' }),
      makeRequest({ key: 'p:ex-now', ts: weekNow, model: 'claude-mystery-now' })
    ],
    DEFAULT_PRICING_CONTEXT,
    []
  )
  const snap = computeSnapshot(ledger, [], { ...DEFAULT_SETTINGS, windowMode: 'rolling', timeZone: 'UTC' }, weekNow)
  assert.equal(snap.window.spentNano, 5 * USD)
  assert.equal(snap.week.costNano, 5 * USD)
  assert.equal(snap.week.requests, 1)
  assert.deepEqual(snap.exclusions.window, { excluded: 1, incomplete: 0 })
  assert.deepEqual(snap.exclusions.week, { excluded: 1, incomplete: 0 })
  assert.deepEqual(snap.exclusions.excludedModels, [{ model: 'claude-mystery-now', count: 1 }])
})

test('closeActiveAnchor closes through now inclusive with closed flag and blocks resize', () => {
  const closedAtStart = closeActiveAnchor([{ start: T0, durationMs: FIVE_HOURS }], T0)
  assert.deepEqual(closedAtStart, [{ start: T0, durationMs: 1, closed: true }])
  assert.equal(sessionView(closedAtStart, [{ ts: T0, costNano: USD }], usdToNano(15), T0).active, false)
  assert.deepEqual(extendAnchors(closedAtStart, [T0], FIVE_HOURS), closedAtStart)

  const closed = closeActiveAnchor([{ start: T0, durationMs: FIVE_HOURS }], T0 + HOUR)
  assert.deepEqual(closed, [{ start: T0, durationMs: HOUR + 1, closed: true }])
  assert.equal(sessionView(closed, [{ ts: T0, costNano: USD }, { ts: T0 + HOUR, costNano: USD }], usdToNano(15), T0 + HOUR).active, false)
  assert.deepEqual(resizeActiveAnchor(closed, 2 * HOUR, T0 + HOUR), closed)
  assert.deepEqual(extendAnchors(closed, [T0, T0 + HOUR], FIVE_HOURS), closed)
  const reopened = extendAnchors(closed, [T0, T0 + HOUR, T0 + HOUR + 1], FIVE_HOURS)
  assert.equal(reopened.length, 2)
  assert.deepEqual(reopened[1], { start: T0 + HOUR + 1, durationMs: FIVE_HOURS })
})

test('sessionView, resizeActiveAnchor and closeActiveAnchor find the anchor covering now even with future anchors', () => {
  const anchors: SessionAnchor[] = [
    { start: T0, durationMs: FIVE_HOURS },
    { start: T0 + 6 * HOUR, durationMs: FIVE_HOURS }
  ]
  const now = T0 + 2 * HOUR
  const view = sessionView(anchors, [{ ts: T0, costNano: 5 * USD }], usdToNano(15), now)
  assert.equal(view.active, true)
  assert.equal(view.start, T0)
  assert.equal(view.spentNano, 5 * USD)

  const resized = resizeActiveAnchor(anchors, 3 * HOUR, now)
  assert.deepEqual(resized, [
    { start: T0, durationMs: 3 * HOUR },
    { start: T0 + 6 * HOUR, durationMs: FIVE_HOURS }
  ])

  const closed = closeActiveAnchor(anchors, now)
  assert.deepEqual(closed, [
    { start: T0, durationMs: 2 * HOUR + 1, closed: true },
    { start: T0 + 6 * HOUR, durationMs: FIVE_HOURS }
  ])
})

test('snapshot caps excludedModels and incompleteModels at 20 sorted by count desc then name', () => {
  const records = []
  for (let i = 0; i < 25; i++) {
    const name = `unknown-${String(i).padStart(2, '0')}`
    const copies = i === 24 ? 3 : i === 23 ? 2 : 1
    for (let c = 0; c < copies; c++) {
      records.push(makeRequest({ key: `p:ex-${i}-${c}`, model: name }))
    }
  }
  for (let i = 0; i < 23; i++) {
    const alias = `claude-sonnet-5-5`
    records.push(makeRequest({ key: `p:inc-${i}`, model: alias, usage: { input: 1 } }))
  }
  const extraModels: Record<string, { standard: { input: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number; output: number } }> = {}
  const incRecords = []
  for (let i = 0; i < 23; i++) {
    const name = `inc-model-${String(i).padStart(2, '0')}`
    extraModels[name] = { standard: { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 1 } }
    incRecords.push(makeRequest({ key: `p:inc-m-${i}`, model: name, usage: { input: 1 } }))
  }
  const context = {
    ...DEFAULT_PRICING_CONTEXT,
    tables: [{ ...DEFAULT_PRICING_CONTEXT.tables[0]!, models: { ...DEFAULT_PRICING_CONTEXT.tables[0]!.models, ...extraModels } }]
  }
  const ledger = buildLedger([...records, ...incRecords], context, [])
  const snap = computeSnapshot(ledger, [], { ...DEFAULT_SETTINGS, timeZone: 'UTC' }, T0 + HOUR)
  assert.equal(snap.exclusions.excludedModels.length, 20)
  assert.equal(snap.exclusions.excludedModelsOmitted, 5)
  assert.deepEqual(snap.exclusions.excludedModels.slice(0, 4), [
    { model: 'unknown-24', count: 3 },
    { model: 'unknown-23', count: 2 },
    { model: 'unknown-00', count: 1 },
    { model: 'unknown-01', count: 1 }
  ])
  assert.equal(snap.exclusions.incompleteModels.length, 20)
  assert.equal(snap.exclusions.incompleteModelsOmitted, 4)
})
