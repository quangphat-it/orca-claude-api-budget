// Display formatting. Money is rounded here and nowhere else.
import { NANO_PER_USD } from '../budget/snapshot.ts'

/** `$6.42`; sub-cent amounts keep enough digits to stay non-zero, `$0.0000674`. */
export function usd(nano: number): string {
  const value = nano / NANO_PER_USD
  if (value !== 0 && Math.abs(value) < 0.01) {
    return `$${value.toPrecision(3).replace(/0+$/, '').replace(/\.$/, '')}`
  }
  return `$${value.toFixed(2)}`
}

/** A configured budget: `$15`, `$12.50`. */
export function budgetUsd(nano: number): string {
  const value = nano / NANO_PER_USD
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`
}

/** Estimated money always carries `~`. */
export function estimate(nano: number): string {
  return `~${usd(nano)}`
}

export function percent(value: number, digits = 0): string {
  return `${value.toFixed(digits)}%`
}

/** Minute-granular countdown: `2h34m`, `34m`, `<1m`. */
export function countdown(ms: number): string {
  if (ms < 60_000) return '<1m'
  const totalMinutes = Math.floor(ms / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24}h`
  return hours > 0 ? `${hours}h${String(minutes).padStart(2, '0')}m` : `${minutes}m`
}

export function tokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`
  return String(count)
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>()

/** `2026-12-21 15:04` in the configured zone (empty = system). */
export function localDateTime(ts: number, timeZone: string, withSeconds = false): string {
  const cacheKey = `${timeZone}|${withSeconds}`
  let formatter = dateTimeFormatters.get(cacheKey)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {}),
      hourCycle: 'h23',
      ...(timeZone ? { timeZone } : {})
    })
    dateTimeFormatters.set(cacheKey, formatter)
  }
  return formatter.format(ts)
}
