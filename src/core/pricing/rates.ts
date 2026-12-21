// Official Anthropic list prices, verified against
// https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-21.
// Every rate is nano-USD per token, which equals USD per million tokens × 1000, so all list
// prices stay exact integers.

export type TokenRates = {
  input: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
  output: number
}

export type ModelPricing = {
  standard: TokenRates
  /** Haiku-style tier applied to the whole request once prompt tokens exceed `threshold`. */
  longPrompt?: { threshold: number; rates: TokenRates }
  /** Fast-mode input/output only; cache rates for fast mode are not verified. */
  fast?: { input: number; output: number }
}

export type PricingTable = {
  version: string
  source: string
  verifiedOn: string
  /** Epoch ms from which this table applies; requests before it use the previous table. */
  effectiveFrom: number
  models: Readonly<Record<string, ModelPricing>>
}

const rates = (
  input: number,
  cacheWrite5m: number,
  cacheWrite1h: number,
  cacheRead: number,
  output: number
): TokenRates => ({ input, cacheWrite5m, cacheWrite1h, cacheRead, output })

export const OFFICIAL_PRICING: PricingTable = {
  version: 'anthropic-2026-12-21',
  source: 'https://platform.claude.com/docs/en/about-claude/pricing',
  verifiedOn: '2026-12-21',
  effectiveFrom: 0,
  models: {
    'claude-fable-5-2': {
      standard: rates(8000, 10000, 16000, 200, 40000),
      fast: { input: 16000, output: 80000 }
    },
    'claude-fable-5-1': { standard: rates(10000, 12500, 20000, 250, 50000) },
    'claude-opus-5-5': {
      standard: rates(4000, 5000, 8000, 200, 20000),
      fast: { input: 8000, output: 40000 }
    },
    'claude-sonnet-5-5': { standard: rates(2000, 2500, 4000, 100, 10000) },
    'claude-haiku-5-5': {
      standard: rates(100, 125, 200, 10, 500),
      longPrompt: { threshold: 100_000, rates: rates(500, 625, 1000, 50, 2500) }
    }
  }
}

/** USD 10 per 1,000 web searches, in nano-USD per search. */
export const WEB_SEARCH_NANO_USD = 10_000_000

/** US-only inference multiplier, as permille. */
export const US_GEO_PERMILLE = 1100
