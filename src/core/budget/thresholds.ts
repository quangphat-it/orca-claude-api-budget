// Budget alerts: each threshold fires once per window. Fixed windows (a session, a calendar
// day) are keyed by their start; rolling scopes have no identity, so a threshold re-arms once
// spend falls `REARM_MARGIN` points below it.

export type AlertScope = {
  /** `session:<start>`, `day:<YYYY-MM-DD>`, `rolling:window` or `rolling:7d`. */
  key: string
  label: string
  percent: number
  rolling: boolean
}

export type NotifyState = { fired: Record<string, number[]> }

export type Alert = { scope: AlertScope; threshold: number }

export const EMPTY_NOTIFY_STATE: NotifyState = { fired: {} }

const REARM_MARGIN = 5

export function evaluateThresholds(
  state: NotifyState,
  scopes: readonly AlertScope[],
  thresholds: readonly number[]
): { state: NotifyState; alerts: Alert[] } {
  const fired: Record<string, number[]> = { ...state.fired }
  const sorted = [...thresholds].sort((first, second) => first - second)
  const alerts: Alert[] = []
  for (const scope of scopes) {
    const previous = state.fired[scope.key] ?? []
    const kept = scope.rolling ? previous.filter((threshold) => scope.percent >= threshold - REARM_MARGIN) : previous
    const crossed = sorted.filter((threshold) => scope.percent >= threshold && !kept.includes(threshold))
    const highest = crossed[crossed.length - 1]
    // One alert per scope per pass: crossing 80 and 90 at once only reports 90.
    if (highest !== undefined) alerts.push({ scope, threshold: highest })
    fired[scope.key] = [...kept, ...crossed].sort((first, second) => first - second)
  }
  return { state: { fired }, alerts }
}

export function parseNotifyState(raw: unknown): NotifyState {
  if (typeof raw !== 'object' || raw === null || !('fired' in raw)) return EMPTY_NOTIFY_STATE
  const fired = (raw as { fired: unknown }).fired
  if (typeof fired !== 'object' || fired === null) return EMPTY_NOTIFY_STATE
  const valid = Object.entries(fired).filter(
    (entry): entry is [string, number[]] => Array.isArray(entry[1]) && entry[1].every((value) => typeof value === 'number')
  )
  return { fired: Object.fromEntries(valid) }
}
