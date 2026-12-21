import { test } from 'node:test'
import assert from 'node:assert/strict'
import { budgetUsd, countdown, usd } from '../src/core/format/display.ts'
import { MAX_TOOLTIP_LENGTH, statusBarView, toneForPercent, type TrackerHealth } from '../src/core/format/status-bar-view.ts'
import { evaluateThresholds, EMPTY_NOTIFY_STATE, type AlertScope } from '../src/core/budget/thresholds.ts'
import { alertScopes } from '../src/worker/alerts.ts'
import { buildLedger } from '../src/core/budget/ledger.ts'
import { computeSnapshot } from '../src/core/budget/snapshot.ts'
import { extendAnchors } from '../src/core/budget/windows.ts'
import { DEFAULT_PRICING_CONTEXT } from '../src/core/pricing/pricing-engine.ts'
import { DEFAULT_SETTINGS, type BudgetSettings } from '../src/core/settings.ts'
import { HOUR, T0, makeRequest } from './helpers.ts'

const HEALTH: TrackerHealth = { lastUpdateAt: T0, problem: null, pricingLabel: 'Official' }

test('money and countdown formatting', () => {
  assert.equal(usd(6_420_000_000), '$6.42')
  assert.equal(usd(67_400), '$0.0000674')
  assert.equal(usd(0), '$0.00')
  assert.equal(budgetUsd(15_000_000_000), '$15')
  assert.equal(budgetUsd(12_500_000_000), '$12.50')
  assert.equal(countdown(2 * HOUR + 34 * 60_000 + 59_000), '2h34m')
  assert.equal(countdown(5 * 60_000), '5m')
  assert.equal(countdown(30_000), '<1m')
})

test('tone thresholds: success, warning from 70, danger from 90', () => {
  assert.deepEqual([0, 69.9, 70, 89.9, 90, 150].map(toneForPercent), ['success', 'success', 'warning', 'warning', 'danger', 'danger'])
})

// $6.42 of Sonnet output at $10/MTok = 642,000 output tokens.
function snapshotWith(settings: Partial<BudgetSettings>, extra: Parameters<typeof makeRequest>[0][] = []) {
  const merged = { ...DEFAULT_SETTINGS, timeZone: 'UTC', ...settings }
  const records = [makeRequest({ key: 'p:1', usage: { input: 0, output: 642_000, cacheRead: 0, cacheWrite: 0 } }), ...extra.map(makeRequest)]
  const ledger = buildLedger(records, DEFAULT_PRICING_CONTEXT, [])
  const anchors = extendAnchors([], ledger.tracked.map((request) => request.ts), merged.sessionHours * HOUR)
  const now = T0 + 2 * HOUR + 26 * 60_000
  return { snapshot: computeSnapshot(ledger, anchors, merged, now), settings: merged }
}

test('status bar modes match the spec examples', () => {
  const detailed = snapshotWith({})
  assert.equal(statusBarView(detailed.snapshot, detailed.settings, HEALTH).fiveHour.text, '5h: ~$6.42/$15 · 43% · 2h34m')
  const compact = snapshotWith({ statusBarMode: 'compact' })
  assert.equal(statusBarView(compact.snapshot, compact.settings, HEALTH).fiveHour.text, '5h: 43%')
  const remaining = snapshotWith({ statusBarMode: 'remaining' })
  assert.equal(statusBarView(remaining.snapshot, remaining.settings, HEALTH).fiveHour.text, '5h: ~$8.58 left · 2h34m')
  assert.equal(statusBarView(detailed.snapshot, detailed.settings, HEALTH).weekly.text, '7d: ~$6.42')
  const weekly = snapshotWith({ weeklyBudgetUsd: 100 })
  assert.equal(statusBarView(weekly.snapshot, weekly.settings, HEALTH).weekly.text, '7d: ~$6.42/$100 · 6%')
})

test('rolling mode shows no reset countdown in the status bar', () => {
  const rolling = snapshotWith({ windowMode: 'rolling' })
  const view = statusBarView(rolling.snapshot, rolling.settings, HEALTH)
  assert.equal(view.fiveHour.text, '5h: ~$6.42/$15 · 43%')
  assert.match(view.fiveHour.tooltip, /Oldest ages out in/)
})

test('exclusions in scope raise the tone to warning and are named in the tooltip', () => {
  const flagged = snapshotWith({}, [{ key: 'p:2', model: 'claude-mystery-1' }])
  const view = statusBarView(flagged.snapshot, flagged.settings, HEALTH)
  assert.equal(view.fiveHour.tone, 'warning')
  assert.equal(view.weekly.tone, 'warning')
  assert.match(view.fiveHour.tooltip, /1 unknown-model, 0 incomplete/)
  const clean = snapshotWith({})
  assert.equal(statusBarView(clean.snapshot, clean.settings, HEALTH).fiveHour.tone, 'success')
})

test('tooltip lists budget, used, remaining, percent, reset time, today, 7 days, pricing and update time', () => {
  const { snapshot, settings } = snapshotWith({})
  const tooltip = statusBarView(snapshot, settings, HEALTH).fiveHour.tooltip
  for (const expected of ['5h session: ~$6.42 of $15 (42.8%), ~$8.58 left', 'Resets in 2h34m, 2026-12-20 13:00', 'Today ~$6.42 · 7d (168h) ~$6.42', 'Official', 'Updated 2026-12-20 08:00:00']) {
    assert.ok(tooltip.includes(expected), `${expected}\n---\n${tooltip}`)
  }
  assert.ok(tooltip.length <= MAX_TOOLTIP_LENGTH)
})

test('a long problem never pushes the tooltip past the 256-character limit Orca accepts', () => {
  const { snapshot, settings } = snapshotWith({}, [{ key: 'p:2', model: 'claude-mystery-1' }])
  const tooltip = statusBarView(snapshot, settings, { ...HEALTH, problem: `Claude Code logs not found in ${'C:\\very\\long'.repeat(40)}` }).fiveHour.tooltip
  assert.ok(tooltip.length <= MAX_TOOLTIP_LENGTH)
  assert.match(tooltip, /! Claude Code logs not found in .*…/)
  assert.match(tooltip, /Not counted \(7d\): 1 unknown-model/)
  assert.match(tooltip, /Updated 2026-12-20 08:00:00$/)
})

const session = (percent: number, start = 'session:1'): AlertScope => ({ key: start, label: '5h', percent, rolling: false })

test('each threshold fires once per window, reporting only the highest crossed', () => {
  const first = evaluateThresholds(EMPTY_NOTIFY_STATE, [session(85)], [80, 90, 100])
  assert.deepEqual(first.alerts.map((alert) => alert.threshold), [80])
  const jump = evaluateThresholds(first.state, [session(101)], [80, 90, 100])
  assert.deepEqual(jump.alerts.map((alert) => alert.threshold), [100])
  const again = evaluateThresholds(jump.state, [session(120)], [80, 90, 100])
  assert.deepEqual(again.alerts, [])
  const nextWindow = evaluateThresholds(again.state, [session(81, 'session:2')], [80, 90, 100])
  assert.deepEqual(nextWindow.alerts.map((alert) => alert.threshold), [80])
})

test('rolling thresholds re-arm only after dropping 5 points below', () => {
  const rolling = (percent: number): AlertScope => ({ key: 'rolling:5h', label: '5h', percent, rolling: true })
  const fired = evaluateThresholds(EMPTY_NOTIFY_STATE, [rolling(82)], [80])
  assert.equal(evaluateThresholds(fired.state, [rolling(79)], [80]).alerts.length, 0)
  const dropped = evaluateThresholds(fired.state, [rolling(74)], [80])
  assert.equal(evaluateThresholds(dropped.state, [rolling(80)], [80]).alerts.length, 1)
})

test('evaluateThresholds preserves inactive scope keys and sorts unsorted thresholds', () => {
  const first = evaluateThresholds(EMPTY_NOTIFY_STATE, [session(85, 'session:1')], [100, 80, 90])
  assert.deepEqual(first.alerts.map((alert) => alert.threshold), [80])
  const rollingOnly = evaluateThresholds(first.state, [{ key: 'rolling:window', label: '5h', percent: 20, rolling: true }], [80, 90, 100])
  assert.deepEqual(rollingOnly.state.fired['session:1'], [80])
  const backToSession = evaluateThresholds(rollingOnly.state, [session(85, 'session:1')], [80, 90, 100])
  assert.equal(backToSession.alerts.length, 0)

  const unsorted = evaluateThresholds(EMPTY_NOTIFY_STATE, [session(105, 'session:2')], [100, 80, 90])
  assert.deepEqual(unsorted.alerts.map((alert) => alert.threshold), [100])
})

test('alertScopes prunes session and day keys older than 8 days while keeping recent and rolling keys', () => {
  const { snapshot, settings } = snapshotWith({ dailyBudgetUsd: 100 })
  const dayMs = 86_400_000
  const oldSessionKey = `session:${snapshot.generatedAt - 8 * dayMs - 1}`
  const recentSessionKey = `session:${snapshot.generatedAt - 8 * dayMs + 1000}`
  const state = {
    fired: {
      [oldSessionKey]: [80],
      [recentSessionKey]: [80],
      'day:2026-12-11': [80],
      'day:2026-12-12': [80],
      'rolling:window': [80],
      'rolling:7d': [80]
    }
  }
  const result = alertScopes(snapshot, settings, state, [80, 90, 100])
  assert.equal(oldSessionKey in result.state.fired, false)
  assert.equal(recentSessionKey in result.state.fired, true)
  assert.equal('day:2026-12-11' in result.state.fired, false)
  assert.equal('day:2026-12-12' in result.state.fired, true)
  assert.deepEqual(result.state.fired['rolling:window'], [80])
  assert.deepEqual(result.state.fired['rolling:7d'], [80])
})
