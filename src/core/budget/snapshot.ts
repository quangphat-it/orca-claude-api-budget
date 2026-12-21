// Everything the status bar, notifications and dashboard show, computed in one pure pass.
import type { BudgetSettings } from '../settings.ts'
import {
  WEEK_MS,
  breakdownBy,
  countByModel,
  dailySeries,
  dayKey,
  onDay,
  summarize,
  type BreakdownRow,
  type DailyPoint,
  type Summary
} from './aggregates.ts'
import type { Ledger, UntrackedRequest } from './ledger.ts'
import { rollingView, sessionView, type SessionAnchor, type WindowView } from './windows.ts'

export const NANO_PER_USD = 1_000_000_000
const HOUR_MS = 3_600_000
const BREAKDOWN_ROWS = 25
const EXCLUSION_MODELS_LIMIT = 20
const CHART_DAYS = 30

export type ScopeExclusions = { excluded: number; incomplete: number }

export type PeriodBudget = { budgetNano: number; percent: number; remainingNano: number; overNano: number } | null

export type BudgetSnapshot = {
  generatedAt: number
  window: WindowView
  today: Summary & { day: string; budget: PeriodBudget }
  week: Summary & { budget: PeriodBudget; averageDailyNano: number }
  daily: DailyPoint[]
  models: BreakdownRow[]
  sessions: BreakdownRow[]
  projects: BreakdownRow[]
  exclusions: {
    window: ScopeExclusions
    today: ScopeExclusions
    week: ScopeExclusions
    excludedModels: { model: string; count: number }[]
    excludedModelsOmitted: number
    incompleteModels: { model: string; count: number }[]
    incompleteModelsOmitted: number
  }
}

export function usdToNano(usd: number): number {
  return Math.round(usd * NANO_PER_USD)
}

export function computeSnapshot(ledger: Ledger, anchors: readonly SessionAnchor[], settings: BudgetSettings, now: number): BudgetSnapshot {
  const durationMs = settings.sessionHours * HOUR_MS
  const budgetNano = usdToNano(settings.sessionBudgetUsd)
  const window =
    settings.windowMode === 'rolling'
      ? rollingView(ledger.tracked, durationMs, budgetNano, now)
      : sessionView(anchors, ledger.tracked, budgetNano, now)
  const today = dayKey(now, settings.timeZone)
  const weekStart = now - WEEK_MS
  const inWeek = (item: { ts: number }): boolean => item.ts > weekStart && item.ts <= now
  const todaySummary = summarize(onDay(ledger.tracked, today, settings.timeZone))
  const weekRequests = ledger.tracked.filter(inWeek)
  const weekSummary = summarize(weekRequests)
  return {
    generatedAt: now,
    window,
    today: { ...todaySummary, day: today, budget: periodBudget(todaySummary.costNano, settings.dailyBudgetUsd) },
    week: {
      ...weekSummary,
      budget: periodBudget(weekSummary.costNano, settings.weeklyBudgetUsd),
      averageDailyNano: Math.round(weekSummary.costNano / 7)
    },
    daily: dailySeries(ledger.tracked, CHART_DAYS, now, settings.timeZone),
    models: breakdownBy(weekRequests, (request) => request.model, BREAKDOWN_ROWS),
    sessions: breakdownBy(weekRequests, (request) => request.sessionId, BREAKDOWN_ROWS),
    projects: breakdownBy(weekRequests, (request) => request.project, BREAKDOWN_ROWS),
    exclusions: buildExclusions(ledger, { window, durationMs, now, today, timeZone: settings.timeZone, inWeek })
  }
}

type ExclusionScopeInput = {
  window: WindowView
  durationMs: number
  now: number
  today: string
  timeZone: string
  inWeek: (item: { ts: number }) => boolean
}

function buildExclusions(ledger: Ledger, scope: ExclusionScopeInput): BudgetSnapshot['exclusions'] {
  const inWindow = windowScopeMatcher(scope.window, scope.durationMs, scope.now)
  const excludedModels = capModels(countByModel(ledger.excluded.filter(scope.inWeek)), EXCLUSION_MODELS_LIMIT)
  const incompleteModels = capModels(countByModel(ledger.incomplete.filter(scope.inWeek)), EXCLUSION_MODELS_LIMIT)
  return {
    window: scopeExclusions(ledger, inWindow),
    today: scopeExclusions(ledger, (item) => dayKey(item.ts, scope.timeZone) === scope.today),
    week: scopeExclusions(ledger, scope.inWeek),
    excludedModels: excludedModels.items,
    excludedModelsOmitted: excludedModels.omitted,
    incompleteModels: incompleteModels.items,
    incompleteModelsOmitted: incompleteModels.omitted
  }
}

function windowScopeMatcher(window: WindowView, durationMs: number, now: number): (item: UntrackedRequest) => boolean {
  if (window.kind === 'session' && window.start !== null) {
    const start = window.start
    const end = window.end ?? now
    return (item) => item.ts >= start && item.ts < end
  }
  const start = now - durationMs
  return (item) => item.ts > start && item.ts <= now
}

function capModels(
  rows: readonly { model: string; count: number }[],
  limit: number
): { items: { model: string; count: number }[]; omitted: number } {
  return { items: rows.slice(0, limit), omitted: Math.max(0, rows.length - limit) }
}

function periodBudget(spentNano: number, budgetUsd: number): PeriodBudget {
  if (budgetUsd <= 0) return null
  const budgetNano = usdToNano(budgetUsd)
  return {
    budgetNano,
    percent: (spentNano / budgetNano) * 100,
    remainingNano: Math.max(0, budgetNano - spentNano),
    overNano: Math.max(0, spentNano - budgetNano)
  }
}

function scopeExclusions(ledger: Ledger, inScope: (item: UntrackedRequest) => boolean): ScopeExclusions {
  return { excluded: ledger.excluded.filter(inScope).length, incomplete: ledger.incomplete.filter(inScope).length }
}
