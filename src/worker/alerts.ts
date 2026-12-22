// Which budgets can alert right now, and the words for an alert.
import { DAY_MS, dayKey } from '../core/budget/aggregates.ts'
import type { BudgetSnapshot } from '../core/budget/snapshot.ts'
import { evaluateThresholds, type Alert, type AlertScope, type NotifyState } from '../core/budget/thresholds.ts'
import { budgetUsd, countdown, estimate } from '../core/format/display.ts'
import type { BudgetSettings } from '../core/settings.ts'

const PRUNE_AGE_MS = 8 * DAY_MS

export function alertScopes(
  snapshot: BudgetSnapshot,
  settings: BudgetSettings,
  state: NotifyState,
  thresholds: readonly number[]
): { state: NotifyState; alerts: Alert[] } {
  const scopes: AlertScope[] = []
  const window = snapshot.window
  if (window.active && window.start !== null) {
    const rolling = window.kind === 'rolling'
    scopes.push({
      key: rolling ? 'rolling:window' : `session:${window.start}`,
      label: `${settings.sessionHours}h ${rolling ? 'rolling' : 'session'} budget`,
      percent: window.percent,
      rolling
    })
  }
  if (snapshot.today.budget) {
    scopes.push({ key: `day:${snapshot.today.day}`, label: 'daily budget', percent: snapshot.today.budget.percent, rolling: false })
  }
  if (snapshot.week.budget) {
    scopes.push({ key: 'rolling:7d', label: '7-day budget', percent: snapshot.week.budget.percent, rolling: true })
  }
  const evaluated = evaluateThresholds(state, scopes, thresholds)
  return { state: pruneNotifyState(evaluated.state, snapshot.generatedAt, settings.timeZone), alerts: evaluated.alerts }
}

function pruneNotifyState(state: NotifyState, now: number, timeZone: string): NotifyState {
  const cutoff = now - PRUNE_AGE_MS
  const cutoffDay = dayKey(cutoff, timeZone)
  const fired: Record<string, number[]> = {}
  for (const [key, list] of Object.entries(state.fired)) {
    if (key.startsWith('session:')) {
      const start = Number(key.slice('session:'.length))
      if (Number.isFinite(start) && start < cutoff) continue
    } else if (key.startsWith('day:')) {
      if (key.slice('day:'.length) < cutoffDay) continue
    }
    fired[key] = list
  }
  return { fired }
}

export function alertText(alert: Alert, snapshot: BudgetSnapshot, settings: BudgetSettings): { title: string; body: string } {
  const { scope, threshold } = alert
  const title =
    threshold >= 100
      ? `Claude API Budget: ${scope.label} used up (${Math.round(scope.percent)}%)`
      : `Claude API Budget: ${threshold}% of ${scope.label}`
  const detail = alertDetail(scope, snapshot, settings)
  return { title, body: `${detail} Local estimate; provider quotas are not affected.` }
}

function alertDetail(scope: AlertScope, snapshot: BudgetSnapshot, settings: BudgetSettings): string {
  if (scope.key.startsWith('day:') && snapshot.today.budget) {
    return `${estimate(snapshot.today.costNano)} of ${budgetUsd(snapshot.today.budget.budgetNano)} today.`
  }
  if (scope.key === 'rolling:7d' && snapshot.week.budget) {
    return `${estimate(snapshot.week.costNano)} of ${budgetUsd(snapshot.week.budget.budgetNano)} in the last 7 days.`
  }
  const window = snapshot.window
  const spent = `${estimate(window.spentNano)} of ${budgetUsd(window.budgetNano)} used`
  if (window.kind === 'session' && window.nextChangeAt !== null) {
    return `${spent}; resets in ${countdown(window.nextChangeAt - snapshot.generatedAt)}.`
  }
  return `${spent} in the last ${settings.sessionHours}h.`
}
