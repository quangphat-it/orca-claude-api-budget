// Text bar chart for the daily totals. Orca's Image only draws plugin files, not data: URLs,
// so bars are block characters in a Table. No 5-hour budget line is drawn because that
// budget does not apply to a calendar day.
import type { DailyPoint } from '../core/budget/aggregates.ts'
import { estimate, tokens } from '../core/format/display.ts'

export type ChartUnit = 'usd' | 'tokens'
export type ChartRow = { day: string; amount: string; bar: string }

const BAR_WIDTH = 30

function chartValue(point: DailyPoint, unit: ChartUnit): number {
  return unit === 'usd' ? point.costNano : point.processedTokens
}

function formatAmount(value: number, unit: ChartUnit): string {
  return unit === 'usd' ? estimate(value) : `${(value / 1_000_000).toFixed(2)}M`
}

export function chartRows(daily: readonly DailyPoint[], unit: ChartUnit): ChartRow[] {
  const peak = Math.max(0, ...daily.map((point) => chartValue(point, unit)))
  return daily.map((point) => {
    const value = chartValue(point, unit)
    const length = peak > 0 ? Math.max(value > 0 ? 1 : 0, Math.round((value / peak) * BAR_WIDTH)) : 0
    return { day: point.day, amount: formatAmount(value, unit), bar: '█'.repeat(length) }
  })
}

export function peakLabel(daily: readonly DailyPoint[], unit: ChartUnit): string {
  const peak = Math.max(0, ...daily.map((point) => chartValue(point, unit)))
  return unit === 'usd' ? `Peak day ${estimate(peak)}` : `Peak day ${tokens(peak)} tokens`
}
