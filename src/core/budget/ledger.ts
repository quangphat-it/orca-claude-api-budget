// Prices every merged request and splits them into tracked, excluded (unknown model) and
// incomplete (eligible model, unpriceable usage). Only tracked requests reach any total.
import { priceRequest, type CostBreakdown, type IncompleteReason, type PricingContext } from '../pricing/pricing-engine.ts'
import type { RequestRecord } from '../usage/request.ts'

export type TokenTotals = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type TrackedRequest = {
  key: string
  ts: number
  model: string
  sessionId: string
  project: string
  sidechain: boolean
  costNano: number
  breakdown: CostBreakdown
  tokens: TokenTotals
  pricingVersion: string
}

export type UntrackedRequest = { ts: number; model: string; reasons: IncompleteReason[] }

export type Ledger = {
  /** Sorted by timestamp. */
  tracked: TrackedRequest[]
  excluded: UntrackedRequest[]
  incomplete: UntrackedRequest[]
}

export function buildLedger(
  records: Iterable<RequestRecord>,
  context: PricingContext,
  excludedProjects: readonly string[]
): Ledger {
  const ledger: Ledger = { tracked: [], excluded: [], incomplete: [] }
  const skipProjects = new Set(excludedProjects.map((name) => name.toLowerCase()))
  for (const record of records) {
    if (skipProjects.has(record.project.toLowerCase())) continue
    const result = priceRequest(record, context)
    if (result.status === 'excluded') {
      ledger.excluded.push({ ts: record.ts, model: result.model, reasons: [] })
    } else if (result.status === 'incomplete') {
      ledger.incomplete.push({ ts: record.ts, model: result.model, reasons: result.reasons })
    } else {
      ledger.tracked.push({
        key: record.key,
        ts: record.ts,
        model: result.model,
        sessionId: record.sessionId,
        project: record.project,
        sidechain: record.flags.sidechain,
        costNano: result.costNano,
        breakdown: result.breakdown,
        tokens: {
          input: record.usage.input ?? 0,
          output: record.usage.output ?? 0,
          cacheRead: record.usage.cacheRead ?? 0,
          cacheWrite: record.usage.cacheWrite ?? (record.usage.cacheWrite5m ?? 0) + (record.usage.cacheWrite1h ?? 0)
        },
        pricingVersion: result.pricingVersion
      })
    }
  }
  ledger.tracked.sort((first, second) => first.ts - second.ts)
  return ledger
}
