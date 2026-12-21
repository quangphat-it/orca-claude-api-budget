// Text, tone, icon and tooltip for the two status bar items.
import type { BudgetSnapshot, ScopeExclusions } from '../budget/snapshot.ts'
import type { BudgetSettings } from '../settings.ts'
import { budgetUsd, countdown, estimate, localDateTime, percent } from './display.ts'

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type ItemIcon = 'gauge' | 'bar-chart-3' | 'warning' | 'error'

export type StatusItemView = { text: string; tone: Tone; icon: ItemIcon; tooltip: string }

export type TrackerHealth = {
  lastUpdateAt: number | null
  /** Short, sanitized; shown in the tooltip when the data source is failing. */
  problem: string | null
  pricingLabel: string
}

export type StatusBarView = { fiveHour: StatusItemView; weekly: StatusItemView }

const TONE_RANK: Record<Tone, number> = { neutral: 0, accent: 0, success: 0, warning: 1, danger: 2 }

export function toneForPercent(value: number): Tone {
  if (value >= 90) return 'danger'
  if (value >= 70) return 'warning'
  return 'success'
}

function iconFor(value: number, fallback: ItemIcon, flagged: boolean): ItemIcon {
  if (value >= 100) return 'error'
  if (value >= 80 || flagged) return 'warning'
  return fallback
}

function atLeastWarning(tone: Tone, flagged: boolean): Tone {
  return flagged && TONE_RANK[tone] < TONE_RANK.warning ? 'warning' : tone
}

function hasExclusions(scope: ScopeExclusions): boolean {
  return scope.excluded + scope.incomplete > 0
}

export function fiveHourText(snapshot: BudgetSnapshot, settings: BudgetSettings): string {
  const window = snapshot.window
  const label = `${settings.sessionHours}h`
  if (!window.active) {
    return settings.statusBarMode === 'compact' ? `${label}: idle` : `${label}: ~$0.00/${budgetUsd(window.budgetNano)} · waiting`
  }
  const reset = window.kind === 'session' && window.nextChangeAt !== null ? ` · ${countdown(window.nextChangeAt - snapshot.generatedAt)}` : ''
  const left = window.overNano > 0 ? `${estimate(window.overNano)} over` : `${estimate(window.remainingNano)} left`
  switch (settings.statusBarMode) {
    case 'compact':
      return `${label}: ${percent(window.percent)}`
    case 'remaining':
      return `${label}: ${left}${reset}`
    case 'detailed':
      return `${label}: ${estimate(window.spentNano)}/${budgetUsd(window.budgetNano)} · ${percent(window.percent)}${reset}`
  }
}

export function weeklyText(snapshot: BudgetSnapshot): string {
  const budget = snapshot.week.budget
  const spent = estimate(snapshot.week.costNano)
  return budget ? `7d: ${spent}/${budgetUsd(budget.budgetNano)} · ${percent(budget.percent)}` : `7d: ${spent}`
}

export function statusBarView(snapshot: BudgetSnapshot, settings: BudgetSettings, health: TrackerHealth): StatusBarView {
  const tooltip = tooltipText(snapshot, settings, health)
  const windowFlagged = hasExclusions(snapshot.exclusions.window) || health.problem !== null
  const weekFlagged = hasExclusions(snapshot.exclusions.week) || health.problem !== null
  const windowPercent = snapshot.window.active ? snapshot.window.percent : 0
  const weekPercent = snapshot.week.budget?.percent ?? 0
  return {
    fiveHour: {
      text: fitText(fiveHourText(snapshot, settings), MAX_TEXT_LENGTH),
      tone: atLeastWarning(toneForPercent(windowPercent), windowFlagged),
      icon: iconFor(windowPercent, 'gauge', windowFlagged),
      tooltip
    },
    weekly: {
      text: fitText(weeklyText(snapshot), MAX_TEXT_LENGTH),
      tone: atLeastWarning(snapshot.week.budget ? toneForPercent(weekPercent) : 'neutral', weekFlagged),
      icon: iconFor(weekPercent, 'bar-chart-3', weekFlagged),
      tooltip
    }
  }
}

/** Orca refuses longer values (`statusBar.update` params). */
export const MAX_TEXT_LENGTH = 64
export const MAX_TOOLTIP_LENGTH = 256

export function tooltipText(snapshot: BudgetSnapshot, settings: BudgetSettings, health: TrackerHealth): string {
  const window = snapshot.window
  const zone = settings.timeZone
  const lines: string[] = []
  const name = `${settings.sessionHours}h ${window.kind}`
  if (window.active) {
    lines.push(`${name}: ${estimate(window.spentNano)} of ${budgetUsd(window.budgetNano)} (${percent(window.percent, 1)}), ${window.overNano > 0 ? `${estimate(window.overNano)} over` : `${estimate(window.remainingNano)} left`}`)
    if (window.nextChangeAt !== null) {
      const verb = window.kind === 'session' ? 'Resets' : 'Oldest ages out'
      lines.push(`${verb} in ${countdown(window.nextChangeAt - snapshot.generatedAt)}, ${localDateTime(window.nextChangeAt, zone)}`)
    }
  } else {
    lines.push(`${name}: ${budgetUsd(window.budgetNano)}, waiting for the next request`)
  }
  lines.push(`Today ${estimate(snapshot.today.costNano)} · 7d (168h) ${estimate(snapshot.week.costNano)}`)
  const flagged = snapshot.exclusions.week
  if (hasExclusions(flagged)) lines.push(`Not counted (7d): ${flagged.excluded} unknown-model, ${flagged.incomplete} incomplete`)
  lines.push(`${health.pricingLabel}, estimate`)
  lines.push(`Updated ${health.lastUpdateAt === null ? 'never' : localDateTime(health.lastUpdateAt, zone, true)}`)
  if (health.problem) {
    // The problem gets whatever room is left, so the required lines always fit.
    const room = MAX_TOOLTIP_LENGTH - lines.join('\n').length - 3
    if (room > 8) lines.splice(1, 0, fitText(`! ${health.problem}`, room))
  }
  return fitText(lines.join('\n'), MAX_TOOLTIP_LENGTH)
}

export function fitText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
