// Turns one merged request into a cost. Pure: no clock, no I/O. Money is integer nano-USD so
// sums are exact; rounding happens only when a multiplier is applied and when displaying.
import type { RequestRecord, UsageCounts } from '../usage/request.ts'
import {
  OFFICIAL_PRICING,
  US_GEO_PERMILLE,
  WEB_SEARCH_NANO_USD,
  type ModelPricing,
  type PricingTable,
  type TokenRates
} from './rates.ts'

export type CustomPricingProfile = {
  name: string
  /** Applied to the token cost of every request, as permille (1000 = ×1). */
  multiplierPermille: number
  /** Rates override the official ones for these models and make them eligible. */
  models: Readonly<Record<string, TokenRates>>
}

export type PricingContext = {
  mode: 'official' | 'custom'
  /** Oldest first; the newest table whose `effectiveFrom` is not after the request applies. */
  tables: readonly PricingTable[]
  custom?: CustomPricingProfile
  /** Extra names for eligible models, such as a gateway's own id; never guessed. */
  aliases: Readonly<Record<string, string>>
}

export type CostBreakdown = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  webSearch: number
}

export type IncompleteReason =
  | 'missing-usage'
  | 'cache-detail-mismatch'
  | 'cache-ttl-unknown'
  | 'fallback-credit'
  | 'unsupported-speed'
  | 'unsupported-geo'
  | 'unsupported-tier'
  | 'fast-cache-unpriced'

export type PricingResult =
  | { status: 'priced'; model: string; costNano: number; breakdown: CostBreakdown; pricingVersion: string }
  | { status: 'excluded'; model: string }
  | { status: 'incomplete'; model: string; reasons: IncompleteReason[] }

export const DEFAULT_PRICING_CONTEXT: PricingContext = {
  mode: 'official',
  tables: [OFFICIAL_PRICING],
  aliases: {}
}

type CompleteUsage = Required<Pick<UsageCounts, 'input' | 'output' | 'cacheRead'>> & {
  cacheWrite5m: number
  cacheWrite1h: number
  webSearch: number
}

export function promptTokens(usage: UsageCounts): number {
  return (usage.input ?? 0) + (usage.cacheWrite ?? 0) + (usage.cacheRead ?? 0)
}

export function processedTokens(usage: UsageCounts): number {
  return promptTokens(usage) + (usage.output ?? 0)
}

const SCALE_DENOM = 1_000_000n
const SCALE_HALF = 500_000n

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined
}

export function priceRequest(request: RequestRecord, context: PricingContext): PricingResult {
  const model = own(context.aliases, request.model) ?? request.model
  const resolved = resolveRates(model, request.ts, context)
  if (!resolved) {
    return { status: 'excluded', model }
  }
  const reasons: IncompleteReason[] = []
  const usage = completeUsage(request.usage, reasons)
  if (request.flags.fallbackCredit) reasons.push('fallback-credit')
  const geoPermille = geoMultiplier(request.geo, reasons)
  if (request.serviceTier !== undefined && request.serviceTier !== 'standard') {
    reasons.push('unsupported-tier')
  }
  const tokenRates = usage && selectRates(resolved.pricing, request, usage, reasons)
  if (!usage || !tokenRates || reasons.length > 0) {
    return { status: 'incomplete', model, reasons: reasons.length > 0 ? reasons : ['missing-usage'] }
  }
  const factor = BigInt(geoPermille) * BigInt(resolved.multiplierPermille)
  const breakdown = tokenBreakdown(usage, tokenRates, factor)
  const costNano =
    breakdown.input + breakdown.output + breakdown.cacheRead + breakdown.cacheWrite + breakdown.webSearch
  return { status: 'priced', model, costNano, breakdown, pricingVersion: resolved.version }
}

type ResolvedPricing = { pricing: ModelPricing; version: string; multiplierPermille: number }

function resolveRates(model: string, ts: number, context: PricingContext): ResolvedPricing | null {
  const custom = context.mode === 'custom' ? context.custom : undefined
  const customRates = own(custom?.models, model)
  if (custom && customRates) {
    return {
      pricing: { standard: customRates },
      version: `custom:${custom.name}`,
      multiplierPermille: custom.multiplierPermille
    }
  }
  const table = [...context.tables].reverse().find((candidate) => candidate.effectiveFrom <= ts)
  const pricing = own(table?.models, model)
  if (!table || !pricing) {
    return null
  }
  const version = custom ? `${table.version}+custom:${custom.name}` : table.version
  return { pricing, version, multiplierPermille: custom?.multiplierPermille ?? 1000 }
}

function completeUsage(usage: UsageCounts, reasons: IncompleteReason[]): CompleteUsage | null {
  const { input, output, cacheRead } = usage
  if (input === undefined || output === undefined || cacheRead === undefined) {
    reasons.push('missing-usage')
    return null
  }
  const cache = resolveCacheWrite(usage, reasons)
  if (!cache) return null
  return { input, output, cacheRead, ...cache, webSearch: usage.webSearch ?? 0 }
}

function resolveCacheWrite(
  usage: UsageCounts,
  reasons: IncompleteReason[]
): { cacheWrite5m: number; cacheWrite1h: number } | null {
  const { cacheWrite, cacheWrite5m, cacheWrite1h } = usage
  if (cacheWrite5m !== undefined && cacheWrite1h !== undefined) {
    if (cacheWrite !== undefined && cacheWrite !== cacheWrite5m + cacheWrite1h) {
      reasons.push('cache-detail-mismatch')
      return null
    }
    return { cacheWrite5m, cacheWrite1h }
  }
  if (cacheWrite === undefined) {
    reasons.push('missing-usage')
    return null
  }
  if (cacheWrite5m === undefined && cacheWrite1h === undefined) {
    if (cacheWrite === 0) return { cacheWrite5m: 0, cacheWrite1h: 0 }
    reasons.push('cache-ttl-unknown')
    return null
  }
  const present = cacheWrite5m ?? cacheWrite1h ?? 0
  const inferred = cacheWrite - present
  if (inferred < 0) {
    reasons.push('cache-detail-mismatch')
    return null
  }
  return { cacheWrite5m: cacheWrite5m ?? inferred, cacheWrite1h: cacheWrite1h ?? inferred }
}

function geoMultiplier(geo: string | undefined, reasons: IncompleteReason[]): number {
  if (geo === undefined || geo === 'global') return 1000
  if (geo === 'us') return US_GEO_PERMILLE
  reasons.push('unsupported-geo')
  return 1000
}

function selectRates(
  pricing: ModelPricing,
  request: RequestRecord,
  usage: CompleteUsage,
  reasons: IncompleteReason[]
): TokenRates | null {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h
  const base =
    pricing.longPrompt && prompt > pricing.longPrompt.threshold ? pricing.longPrompt.rates : pricing.standard
  if (request.speed === undefined || request.speed === 'standard') {
    return base
  }
  if (request.speed !== 'fast' || !pricing.fast) {
    reasons.push('unsupported-speed')
    return null
  }
  if (usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h > 0) {
    reasons.push('fast-cache-unpriced')
    return null
  }
  return { ...base, input: pricing.fast.input, output: pricing.fast.output }
}

function scaleNano(nano: bigint, factor: bigint): number {
  if (nano === 0n) return 0
  if (factor === SCALE_DENOM) return Number(nano)
  return Number((nano * factor + SCALE_HALF) / SCALE_DENOM)
}

function tokenBreakdown(usage: CompleteUsage, rates: TokenRates, factor: bigint): CostBreakdown {
  return {
    input: scaleNano(BigInt(usage.input) * BigInt(rates.input), factor),
    output: scaleNano(BigInt(usage.output) * BigInt(rates.output), factor),
    cacheRead: scaleNano(BigInt(usage.cacheRead) * BigInt(rates.cacheRead), factor),
    cacheWrite: scaleNano(
      BigInt(usage.cacheWrite5m) * BigInt(rates.cacheWrite5m) + BigInt(usage.cacheWrite1h) * BigInt(rates.cacheWrite1h),
      factor
    ),
    webSearch: usage.webSearch * WEB_SEARCH_NANO_USD
  }
}
