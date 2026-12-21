// What the dashboard's Diagnostics tab shows. Counts and error codes only: no prompts, no
// transcript text, no credentials.
import type { Ledger } from '../core/budget/ledger.ts'
import type { SkipReason } from '../core/usage/transcript-record.ts'
import { OFFICIAL_PRICING } from '../core/pricing/rates.ts'
import type { ScanReport } from './collector/transcript-scanner.ts'

export const PLUGIN_VERSION = '0.1.0'
export const MIN_ORCA_VERSION = '1.4.248'
const DETECTED_MODELS_LIMIT = 50

export type Diagnostics = {
  pluginVersion: string
  minOrcaVersion: string
  source: {
    projectsDir: string
    status: ScanReport['status'] | 'not-scanned' | 'paused'
    filesSeen: number
    lastScanAt: number | null
    lastScanMs: number | null
    errors: string[]
  }
  records: { stored: number; tracked: number; excluded: number; incomplete: number }
  skippedLines: Partial<Record<SkipReason, number>>
  /** Request ids whose copies reported different usage; merged by taking the largest value. */
  differingCopies: number
  iterationRequests: number
  pricing: { mode: string; label: string; officialVersion: string; verifiedOn: string; source: string }
  detectedModels: { model: string; requests: number; tracked: boolean }[]
  detectedModelsOmitted: number
  lastUpdateAt: number | null
  problems: string[]
}

export type DiagnosticsInput = {
  projectsDir: string
  scan: { report: ScanReport | null; at: number | null; ms: number | null; paused: boolean }
  storedRecords: number
  ledger: Ledger
  skips: Partial<Record<SkipReason, number>>
  differingCopies: number
  iterationRequests: number
  pricingMode: string
  pricingLabel: string
  lastUpdateAt: number | null
  problems: string[]
}

export function buildDiagnostics(input: DiagnosticsInput): Diagnostics {
  const report = input.scan.report
  const status = input.scan.paused ? 'paused' : (report?.status ?? 'not-scanned')
  const detected = detectedModels(input.ledger)
  return {
    pluginVersion: PLUGIN_VERSION,
    minOrcaVersion: MIN_ORCA_VERSION,
    source: {
      projectsDir: input.projectsDir,
      status,
      filesSeen: report?.filesSeen ?? 0,
      lastScanAt: input.scan.at,
      lastScanMs: input.scan.ms,
      errors: report?.errors.slice(0, 20) ?? []
    },
    records: {
      stored: input.storedRecords,
      tracked: input.ledger.tracked.length,
      excluded: input.ledger.excluded.length,
      incomplete: input.ledger.incomplete.length
    },
    skippedLines: input.skips,
    differingCopies: input.differingCopies,
    iterationRequests: input.iterationRequests,
    pricing: {
      mode: input.pricingMode,
      label: input.pricingLabel,
      officialVersion: OFFICIAL_PRICING.version,
      verifiedOn: OFFICIAL_PRICING.verifiedOn,
      source: OFFICIAL_PRICING.source
    },
    detectedModels: detected.models,
    detectedModelsOmitted: detected.omitted,
    lastUpdateAt: input.lastUpdateAt,
    problems: input.problems
  }
}

function detectedModels(ledger: Ledger): { models: Diagnostics['detectedModels']; omitted: number } {
  const counts = new Map<string, { requests: number; tracked: boolean }>()
  const add = (model: string, tracked: boolean): void => {
    const entry = counts.get(model) ?? { requests: 0, tracked }
    entry.requests += 1
    counts.set(model, entry)
  }
  for (const request of ledger.tracked) add(request.model, true)
  for (const request of ledger.incomplete) add(request.model, true)
  for (const request of ledger.excluded) add(request.model || '(none)', false)
  const all = [...counts.entries()]
    .map(([model, entry]) => ({ model, ...entry }))
    .sort((first, second) => second.requests - first.requests || (first.model < second.model ? -1 : first.model > second.model ? 1 : 0))
  return {
    models: all.slice(0, DETECTED_MODELS_LIMIT),
    omitted: Math.max(0, all.length - DETECTED_MODELS_LIMIT)
  }
}
