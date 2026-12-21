// Dashboard answers built from the real core functions, shared by the panel tests and checks.
import { buildLedger } from '../src/core/budget/ledger.ts'
import { computeSnapshot } from '../src/core/budget/snapshot.ts'
import { extendAnchors } from '../src/core/budget/windows.ts'
import { DEFAULT_PRICING_CONTEXT } from '../src/core/pricing/pricing-engine.ts'
import { DEFAULT_CONFIG, DEFAULT_SETTINGS, type BudgetSettings } from '../src/core/settings.ts'
import type { RequestRecord } from '../src/core/usage/request.ts'
import type { DashboardData } from '../src/protocol.ts'
import { buildDiagnostics } from '../src/worker/diagnostics.ts'
import { HOUR, T0, makeRequest } from './helpers.ts'

export const FIXTURE_NOW = T0 + HOUR

type FixtureOptions = { records?: RequestRecord[]; settings?: Partial<BudgetSettings>; now?: number }

/** Two sonnet requests worth about $6 each: $12 on a $15 budget unless the options change it. */
export function sampleRecords(): RequestRecord[] {
  return [
    makeRequest({ key: 'p:1', ts: T0, usage: { input: 1_000_000, output: 200_000, cacheRead: 500_000, cacheWrite: 0 } }),
    makeRequest({ key: 'p:2', ts: T0 + 1000, sessionId: 'session-b', project: 'project-b', usage: { input: 1_000_000, output: 200_000, cacheRead: 0, cacheWrite: 0 } })
  ]
}

export function buildDashboard(options: FixtureOptions = {}): DashboardData {
  const settings = { ...DEFAULT_SETTINGS, ...options.settings }
  const now = options.now ?? FIXTURE_NOW
  const records = options.records ?? sampleRecords()
  const ledger = buildLedger(records, DEFAULT_PRICING_CONTEXT, [])
  const durationMs = settings.sessionHours * HOUR
  const anchors = extendAnchors([], ledger.tracked.map((request) => request.ts), durationMs)
  const diagnostics = buildDiagnostics({
    projectsDir: '/home/user/.claude/projects',
    scan: { report: { status: 'ok', filesSeen: 2, filesRead: 2, filesRestarted: 0, linesRead: 10, errors: [] }, at: now, ms: 12, paused: false },
    iterationRequests: records.filter((record) => record.flags.iterations).length,
    storedRecords: records.length,
    ledger,
    skips: { malformed: 1 },
    differingCopies: 0,
    pricingMode: settings.pricingMode,
    pricingLabel: 'Official list prices',
    lastUpdateAt: now,
    problems: []
  })
  return { snapshot: computeSnapshot(ledger, anchors, settings, now), settings, config: DEFAULT_CONFIG, diagnostics }
}
