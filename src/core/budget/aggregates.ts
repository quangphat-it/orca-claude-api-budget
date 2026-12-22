// Totals over tracked requests. Calendar days follow the configured time zone; the 7-day
// total is a rolling 168 hours, which the UI labels as such.
import type { CostBreakdown } from '../pricing/pricing-engine.ts'
import type { TokenTotals, TrackedRequest, UntrackedRequest } from './ledger.ts'

export const DAY_MS = 86_400_000
export const WEEK_MS = 7 * DAY_MS

export type Summary = {
  costNano: number
  requests: number
  sessions: number
  tokens: TokenTotals
  /** input + cache read + cache write + output; thinking and cache detail are already inside. */
  processedTokens: number
  breakdown: CostBreakdown
  /** cache read / (input + cache read + cache write); null when nothing was read or written. */
  cacheHitRate: number | null
}

export type BreakdownRow = {
  label: string
  requests: number
  costNano: number
  tokens: TokenTotals
  /** Share of the total cost in this scope, 0–100. */
  share: number
}

export type DailyPoint = { day: string; costNano: number; processedTokens: number; requests: number }

const formatters = new Map<string, Intl.DateTimeFormat>()

/** `YYYY-MM-DD` of `ts` in `timeZone` (empty = system zone). */
export function dayKey(ts: number, timeZone: string): string {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(timeZone ? { timeZone } : {})
    })
    formatters.set(timeZone, formatter)
  }
  return formatter.format(ts)
}

function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

function addTokens(target: TokenTotals, source: TokenTotals): void {
  target.input += source.input
  target.output += source.output
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
}

export function processed(tokens: TokenTotals): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite
}

export function summarize(requests: readonly TrackedRequest[]): Summary {
  const tokens = emptyTokens()
  const breakdown: CostBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0 }
  const sessions = new Set<string>()
  let costNano = 0
  for (const request of requests) {
    costNano += request.costNano
    addTokens(tokens, request.tokens)
    for (const key of Object.keys(breakdown) as (keyof CostBreakdown)[]) breakdown[key] += request.breakdown[key]
    sessions.add(request.sessionId)
  }
  const cacheBase = tokens.input + tokens.cacheRead + tokens.cacheWrite
  return {
    costNano,
    requests: requests.length,
    sessions: sessions.size,
    tokens,
    processedTokens: processed(tokens),
    breakdown,
    cacheHitRate: cacheBase > 0 && tokens.cacheRead + tokens.cacheWrite > 0 ? tokens.cacheRead / cacheBase : null
  }
}

export function breakdownBy(
  requests: readonly TrackedRequest[],
  labelOf: (request: TrackedRequest) => string,
  limit: number
): BreakdownRow[] {
  const rows = new Map<string, BreakdownRow>()
  let total = 0
  for (const request of requests) {
    const label = labelOf(request) || '(unknown)'
    const row = rows.get(label) ?? { label, requests: 0, costNano: 0, tokens: emptyTokens(), share: 0 }
    row.requests += 1
    row.costNano += request.costNano
    addTokens(row.tokens, request.tokens)
    rows.set(label, row)
    total += request.costNano
  }
  const sorted = [...rows.values()].sort((first, second) => second.costNano - first.costNano)
  for (const row of sorted) row.share = total > 0 ? (row.costNano / total) * 100 : 0
  return sorted.slice(0, limit)
}

/** The last `days` calendar days ending today, oldest first, with empty days filled in. */
export function dailySeries(requests: readonly TrackedRequest[], days: number, now: number, timeZone: string): DailyPoint[] {
  // Half-day steps never skip a calendar day, even across a 23- or 25-hour DST day.
  const dayKeys: string[] = []
  for (let ts = now; dayKeys.length < days; ts -= DAY_MS / 2) {
    const day = dayKey(ts, timeZone)
    if (dayKeys[dayKeys.length - 1] !== day) dayKeys.push(day)
  }
  const points = new Map<string, DailyPoint>()
  for (const day of dayKeys.reverse()) points.set(day, { day, costNano: 0, processedTokens: 0, requests: 0 })
  for (const request of requests) {
    const point = points.get(dayKey(request.ts, timeZone))
    if (!point) continue
    point.costNano += request.costNano
    point.processedTokens += processed(request.tokens)
    point.requests += 1
  }
  return [...points.values()]
}

export function inRange<T extends { ts: number }>(items: readonly T[], start: number, end: number): T[] {
  return items.filter((item) => item.ts >= start && item.ts < end)
}

export function onDay<T extends { ts: number }>(items: readonly T[], day: string, timeZone: string): T[] {
  return items.filter((item) => dayKey(item.ts, timeZone) === day)
}

export function countByModel(items: readonly UntrackedRequest[]): { model: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.model || '(none)', (counts.get(item.model || '(none)') ?? 0) + 1)
  return [...counts.entries()]
    .map(([model, count]) => ({ model, count }))
    .sort((a, b) => b.count - a.count || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
}
