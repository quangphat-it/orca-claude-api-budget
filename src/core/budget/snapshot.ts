// Everything the status bar, notifications and dashboard show, computed in one pure pass.
import type { BudgetSettings } from '../settings.ts'
import {
  WEEK_MS,
  breakdownBy,
  countByModel,
  dailySeries,
  dayKey,
  inRange,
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
    incompleteModels: { model: string; count: number }[]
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
  const todayRequests = onDay(ledger.tracked, today, settings.timeZone)
  const weekRequests = inRange(ledger.tracked, weekStart, now + 1)
  const todaySummary = summarize(todayRequests)
  const weekSummary = summarize(weekRequests)
  // With no window running, the last window-length of time is the scope for exclusions.
  const windowRange = window.start === null ? { start: now - durationMs, end: now + 1 } : { start: window.start, end: window.end ?? now }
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
    exclusions: {
      window: scopeExclusions(ledger, (item) => item.ts >= windowRange.start && item.ts < windowRange.end),
      today: scopeExclusions(ledger, (item) => dayKey(item.ts, settings.timeZone) === today),
      week: scopeExclusions(ledger, (item) => item.ts >= weekStart),
      excludedModels: countByModel(ledger.excluded.filter((item) => item.ts >= weekStart)),
      incompleteModels: countByModel(ledger.incomplete.filter((item) => item.ts >= weekStart))
    }
  }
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
