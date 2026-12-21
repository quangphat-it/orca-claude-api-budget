// Budget windows. Timestamps are UTC epoch ms and every interval is half-open [start, end).
//
// Session mode: a window opens at the first tracked request after the previous one ended and
// lasts `durationMs`. Opened windows are persisted as anchors so a late record never moves an
// existing window; a late record that falls in a gap opens a window clipped to the next one.
// Rolling mode: the window is always (now - duration, now].

export type SessionAnchor = { start: number; durationMs: number; closed?: true }

export type WindowView = {
  kind: 'session' | 'rolling'
  /** False in session mode while waiting for the first request after a window ended. */
  active: boolean
  start: number | null
  end: number | null
  budgetNano: number
  spentNano: number
  remainingNano: number
  overNano: number
  /** Not clamped: 130 means 30 % over budget. */
  percent: number
  /** Session: when the window resets. Rolling: when the oldest spend ages out. */
  nextChangeAt: number | null
  /** When spend at the current rate would reach the budget, if it has not already. */
  projectedExhaustionAt: number | null
  requests: number
}

const MIN_PROJECTION_MS = 10 * 60_000

export function anchorEnd(anchor: SessionAnchor): number {
  return anchor.start + anchor.durationMs
}

/** Adds anchors for timestamps no window covers yet. `timestamps` must be sorted. */
export function extendAnchors(
  anchors: readonly SessionAnchor[],
  timestamps: readonly number[],
  durationMs: number
): SessionAnchor[] {
  const result = [...anchors].sort((first, second) => first.start - second.start)
  for (const ts of timestamps) {
    const nextIndex = result.findIndex((anchor) => anchor.start > ts)
    const previous = nextIndex === -1 ? result[result.length - 1] : result[nextIndex - 1]
    if (previous && ts < anchorEnd(previous)) continue
    const next = nextIndex === -1 ? undefined : result[nextIndex]
    const clipped = next ? Math.min(durationMs, next.start - ts) : durationMs
    result.splice(nextIndex === -1 ? result.length : nextIndex, 0, { start: ts, durationMs: clipped })
  }
  return result
}

function activeAnchorIndex(anchors: readonly SessionAnchor[], now: number): number {
  return anchors.findIndex((anchor) => now >= anchor.start && now < anchorEnd(anchor))
}

/** Applies a changed duration setting to the window still running, never to closed ones. */
export function resizeActiveAnchor(anchors: readonly SessionAnchor[], durationMs: number, now: number): SessionAnchor[] {
  const index = activeAnchorIndex(anchors, now)
  const active = index === -1 ? undefined : anchors[index]
  if (!active || active.closed || active.durationMs === durationMs) return [...anchors]
  const next = anchors[index + 1]
  const bounded = next ? Math.min(durationMs, next.start - active.start) : durationMs
  if (bounded === active.durationMs) return [...anchors]
  const copy = [...anchors]
  copy[index] = { start: active.start, durationMs: bounded }
  return copy
}

/** Ends the running window through `now` inclusive: a local accounting reset that never touches a provider quota. */
export function closeActiveAnchor(anchors: readonly SessionAnchor[], now: number): SessionAnchor[] {
  const index = activeAnchorIndex(anchors, now)
  const active = index === -1 ? undefined : anchors[index]
  if (!active || active.closed) return [...anchors]
  const copy = [...anchors]
  copy[index] = { start: active.start, durationMs: now - active.start + 1, closed: true }
  return copy
}

type Spend = { ts: number; costNano: number }

export function sessionView(
  anchors: readonly SessionAnchor[],
  spends: readonly Spend[],
  budgetNano: number,
  now: number
): WindowView {
  const index = activeAnchorIndex(anchors, now)
  const active = index === -1 ? undefined : anchors[index]
  if (!active || active.closed) {
    return view({ kind: 'session', active: false, start: null, end: null, budgetNano, now, inWindow: [] })
  }
  const end = anchorEnd(active)
  const inWindow = spends.filter((spend) => spend.ts >= active.start && spend.ts < end)
  return view({ kind: 'session', active: true, start: active.start, end, budgetNano, now, inWindow, nextChangeAt: end })
}

export function rollingView(spends: readonly Spend[], durationMs: number, budgetNano: number, now: number): WindowView {
  const start = now - durationMs
  const inWindow = spends.filter((spend) => spend.ts > start && spend.ts <= now)
  const oldest = inWindow[0]
  const nextChangeAt = oldest ? oldest.ts + durationMs : null
  return view({ kind: 'rolling', active: true, start, end: now, budgetNano, now, inWindow, nextChangeAt })
}

type ViewInput = {
  kind: WindowView['kind']
  active: boolean
  start: number | null
  end: number | null
  budgetNano: number
  now: number
  inWindow: readonly Spend[]
  nextChangeAt?: number | null
}

function view(input: ViewInput): WindowView {
  const spentNano = input.inWindow.reduce((sum, spend) => sum + spend.costNano, 0)
  const percent = input.budgetNano > 0 ? (spentNano / input.budgetNano) * 100 : 0
  return {
    kind: input.kind,
    active: input.active,
    start: input.start,
    end: input.end,
    budgetNano: input.budgetNano,
    spentNano,
    remainingNano: Math.max(0, input.budgetNano - spentNano),
    overNano: Math.max(0, spentNano - input.budgetNano),
    percent,
    nextChangeAt: input.nextChangeAt ?? null,
    projectedExhaustionAt: projectExhaustion(input, spentNano),
    requests: input.inWindow.length
  }
}

function projectExhaustion(input: ViewInput, spentNano: number): number | null {
  const firstSpend = input.inWindow[0]
  if (!firstSpend || spentNano <= 0 || spentNano >= input.budgetNano) return null
  const elapsed = input.now - (input.kind === 'session' ? (input.start ?? firstSpend.ts) : firstSpend.ts)
  if (elapsed < MIN_PROJECTION_MS) return null
  const at = input.now + ((input.budgetNano - spentNano) * elapsed) / spentNano
  return input.end !== null && input.kind === 'session' && at >= input.end ? null : Math.round(at)
}
