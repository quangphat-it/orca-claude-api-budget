// Usage export: metadata, token counts, cost and identifiers only. No prompt or response text
// exists in a request record, so none can leak here.
import { priceRequest, type PricingContext } from './pricing/pricing-engine.ts'
import type { RequestRecord } from './usage/request.ts'

export type ExportRow = {
  timestamp: string
  status: 'tracked' | 'excluded' | 'incomplete'
  model: string
  sessionId: string
  project: string
  sidechain: boolean
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWrite5mTokens: number | null
  cacheWrite1hTokens: number | null
  thinkingTokens: number | null
  webSearchRequests: number | null
  estimatedCostUsd: number | null
  pricingVersion: string
  notes: string
}

export const EXPORT_COLUMNS: readonly (keyof ExportRow)[] = [
  'timestamp',
  'status',
  'model',
  'sessionId',
  'project',
  'sidechain',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWrite5mTokens',
  'cacheWrite1hTokens',
  'thinkingTokens',
  'webSearchRequests',
  'estimatedCostUsd',
  'pricingVersion',
  'notes'
]

export function exportRow(record: RequestRecord, context: PricingContext): ExportRow {
  const priced = priceRequest(record, context)
  return {
    timestamp: new Date(record.ts).toISOString(),
    status: priced.status === 'priced' ? 'tracked' : priced.status,
    model: priced.model,
    sessionId: record.sessionId,
    project: record.project,
    sidechain: record.flags.sidechain,
    inputTokens: record.usage.input ?? null,
    outputTokens: record.usage.output ?? null,
    cacheReadTokens: record.usage.cacheRead ?? null,
    cacheWrite5mTokens: record.usage.cacheWrite5m ?? null,
    cacheWrite1hTokens: record.usage.cacheWrite1h ?? null,
    thinkingTokens: record.usage.thinking ?? null,
    webSearchRequests: record.usage.webSearch ?? null,
    estimatedCostUsd: priced.status === 'priced' ? priced.costNano / 1_000_000_000 : null,
    pricingVersion: priced.status === 'priced' ? priced.pricingVersion : '',
    notes: priced.status === 'incomplete' ? priced.reasons.join(' ') : priced.status === 'excluded' ? 'unknown model' : ''
  }
}

function csvCell(value: ExportRow[keyof ExportRow]): string {
  if (value === null) return ''
  const text = String(value)
  // Leading = + - @ would run as a formula in spreadsheet apps.
  const safe = /^[=+\-@]/.test(text) && typeof value === 'string' ? `'${text}` : text
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function toCsv(rows: readonly ExportRow[]): string {
  const lines = [EXPORT_COLUMNS.join(',')]
  for (const row of rows) lines.push(EXPORT_COLUMNS.map((column) => csvCell(row[column])).join(','))
  return `${lines.join('\r\n')}\r\n`
}
