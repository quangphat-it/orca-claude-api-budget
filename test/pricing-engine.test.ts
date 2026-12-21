import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PRICING_CONTEXT,
  priceRequest,
  processedTokens,
  promptTokens,
  type PricingContext,
  type PricingResult
} from '../src/core/pricing/pricing-engine.ts'
import { OFFICIAL_PRICING } from '../src/core/pricing/rates.ts'
import { makeRequest } from './helpers.ts'

function costOf(result: PricingResult): number {
  assert.equal(result.status, 'priced', JSON.stringify(result))
  return result.status === 'priced' ? result.costNano : Number.NaN
}

test('gateway fixture: 524 prompt, 528 processed, $0.0000674', () => {
  const usage = { input: 4, cacheWrite: 520, cacheRead: 0, cacheWrite5m: 520, cacheWrite1h: 0, output: 4, thinking: 0 }
  const request = makeRequest({ model: 'claude-haiku-5-5', usage })
  assert.equal(promptTokens(usage), 524)
  assert.equal(processedTokens(usage), 528)
  assert.equal(costOf(priceRequest(request, DEFAULT_PRICING_CONTEXT)), 67_400)
})

test('prices each token category at its own rate', () => {
  const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }
  const input = priceRequest(makeRequest({ usage }), DEFAULT_PRICING_CONTEXT)
  assert.equal(costOf(input), 2_000_000_000)
  const mixed = priceRequest(
    makeRequest({
      model: 'claude-opus-5-5',
      usage: { input: 1000, output: 2000, cacheRead: 3000, cacheWrite: 4000, cacheWrite5m: 1000, cacheWrite1h: 3000 }
    }),
    DEFAULT_PRICING_CONTEXT
  )
  assert.equal(mixed.status, 'priced')
  if (mixed.status !== 'priced') return
  assert.deepEqual(mixed.breakdown, {
    input: 4_000_000,
    output: 40_000_000,
    cacheRead: 600_000,
    cacheWrite: 5_000_000 + 24_000_000,
    webSearch: 0
  })
  assert.equal(mixed.costNano, 73_600_000)
})

test('thinking tokens are a subset of output and never charged twice', () => {
  const request = makeRequest({ usage: { input: 0, output: 348, thinking: 312, cacheRead: 0, cacheWrite: 0 } })
  assert.equal(costOf(priceRequest(request, DEFAULT_PRICING_CONTEXT)), 348 * 10_000)
})

test('Haiku tier switches above 100,000 prompt tokens, cache included, for the whole request', () => {
  const at = (cacheRead: number) =>
    priceRequest(
      makeRequest({ model: 'claude-haiku-5-5', usage: { input: 50_000, cacheRead, cacheWrite: 0, output: 10 } }),
      DEFAULT_PRICING_CONTEXT
    )
  assert.equal(costOf(at(50_000)), 50_000 * 100 + 50_000 * 10 + 10 * 500)
  assert.equal(costOf(at(50_001)), 50_000 * 500 + 50_001 * 50 + 10 * 2500)
})

test('cache aggregate without TTL detail is incomplete, never zero', () => {
  const result = priceRequest(makeRequest({ usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 100 } }), DEFAULT_PRICING_CONTEXT)
  assert.deepEqual(result, { status: 'incomplete', model: 'claude-sonnet-5-5', reasons: ['cache-ttl-unknown'] })
})

test('cache detail that disagrees with the aggregate is incomplete', () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 100, cacheWrite5m: 60, cacheWrite1h: 0 }
  const result = priceRequest(makeRequest({ usage }), DEFAULT_PRICING_CONTEXT)
  assert.equal(result.status, 'incomplete')
})

test('missing core usage fields are incomplete, not zero', () => {
  const result = priceRequest(makeRequest({ usage: { input: 5 } }), DEFAULT_PRICING_CONTEXT)
  assert.deepEqual(result, { status: 'incomplete', model: 'claude-sonnet-5-5', reasons: ['missing-usage'] })
})

test('unknown and look-alike models are excluded', () => {
  for (const model of ['claude-sonnet-9-9', 'claude-sonnet-5-5-preview', 'gpt-5', '<synthetic>']) {
    assert.deepEqual(priceRequest(makeRequest({ model }), DEFAULT_PRICING_CONTEXT), { status: 'excluded', model })
  }
})

test('an explicit alias makes a gateway model id eligible', () => {
  const context: PricingContext = { ...DEFAULT_PRICING_CONTEXT, aliases: { 'gw/sonnet': 'claude-sonnet-5-5' } }
  const result = priceRequest(makeRequest({ model: 'gw/sonnet', usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } }), context)
  assert.equal(result.status === 'priced' && result.model, 'claude-sonnet-5-5')
})

test('US-only inference costs 1.1x on tokens; unknown geo is incomplete', () => {
  const usage = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }
  assert.equal(costOf(priceRequest(makeRequest({ usage, geo: 'us' }), DEFAULT_PRICING_CONTEXT)), 2_200_000)
  assert.equal(priceRequest(makeRequest({ usage, geo: 'eu' }), DEFAULT_PRICING_CONTEXT).status, 'incomplete')
})

test('fast mode uses verified fast rates and flags what is not verified', () => {
  const usage = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }
  assert.equal(
    costOf(priceRequest(makeRequest({ model: 'claude-opus-5-5', usage, speed: 'fast' }), DEFAULT_PRICING_CONTEXT)),
    8_000_000 + 40_000_000
  )
  assert.equal(priceRequest(makeRequest({ model: 'claude-sonnet-5-5', usage, speed: 'fast' }), DEFAULT_PRICING_CONTEXT).status, 'incomplete')
  const cached = { ...usage, cacheRead: 10 }
  assert.equal(priceRequest(makeRequest({ model: 'claude-opus-5-5', usage: cached, speed: 'fast' }), DEFAULT_PRICING_CONTEXT).status, 'incomplete')
})

test('non-standard service tier and fallback credit are incomplete', () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
  assert.equal(priceRequest(makeRequest({ usage, serviceTier: 'priority' }), DEFAULT_PRICING_CONTEXT).status, 'incomplete')
  const flagged = makeRequest({ usage, flags: { sidechain: false, fallbackCredit: true } })
  assert.equal(priceRequest(flagged, DEFAULT_PRICING_CONTEXT).status, 'incomplete')
})

test('web search costs $10 per 1,000 searches', () => {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 3 }
  assert.equal(costOf(priceRequest(makeRequest({ usage }), DEFAULT_PRICING_CONTEXT)), 30_000_000)
})

test('custom profile overrides listed models and applies its multiplier', () => {
  const context: PricingContext = {
    ...DEFAULT_PRICING_CONTEXT,
    mode: 'custom',
    custom: {
      name: 'gateway',
      multiplierPermille: 1500,
      models: { 'claude-sonnet-5-5': { input: 1000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 } }
    }
  }
  const usage = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }
  const custom = priceRequest(makeRequest({ usage }), context)
  assert.equal(costOf(custom), 1_500_000)
  assert.equal(custom.status === 'priced' && custom.pricingVersion, 'custom:gateway')
  assert.equal(costOf(priceRequest(makeRequest({ model: 'claude-opus-5-5', usage }), context)), 6_000_000)
})

test('historical pricing: a request uses the table in force at its timestamp', () => {
  const later = { ...OFFICIAL_PRICING, version: 'later', effectiveFrom: 1000, models: { 'claude-sonnet-5-5': { standard: { input: 9000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 } } } }
  const context: PricingContext = { ...DEFAULT_PRICING_CONTEXT, tables: [OFFICIAL_PRICING, later] }
  const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }
  const before = priceRequest(makeRequest({ usage, ts: 999 }), context)
  const after = priceRequest(makeRequest({ usage, ts: 1000 }), context)
  assert.equal(before.status === 'priced' && before.pricingVersion, OFFICIAL_PRICING.version)
  assert.equal(costOf(after), 9000)
})

test('prototype-property model names never bypass the allowlist or produce NaN', () => {
  const usage = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 }
  const direct = priceRequest(makeRequest({ model: 'toString', usage }), DEFAULT_PRICING_CONTEXT)
  assert.deepEqual(direct, { status: 'excluded', model: 'toString' })
  const aliased = priceRequest(makeRequest({ model: 'gw/bad', usage }), {
    ...DEFAULT_PRICING_CONTEXT,
    aliases: { 'gw/bad': 'toString' }
  })
  assert.deepEqual(aliased, { status: 'excluded', model: 'toString' })
  const customAliased = priceRequest(makeRequest({ model: 'gw/bad', usage }), {
    ...DEFAULT_PRICING_CONTEXT,
    mode: 'custom',
    aliases: { 'gw/bad': 'toString' },
    custom: { name: 'gw', multiplierPermille: 1000, models: {} }
  })
  assert.deepEqual(customAliased, { status: 'excluded', model: 'toString' })
})

test('missing cacheWrite or single detail without aggregate is incomplete; single detail with aggregate infers the other', () => {
  const noCacheWrite = priceRequest(makeRequest({ usage: { input: 100, output: 50, cacheRead: 0 } }), DEFAULT_PRICING_CONTEXT)
  assert.deepEqual(noCacheWrite, { status: 'incomplete', model: 'claude-sonnet-5-5', reasons: ['missing-usage'] })

  const only5mNoAgg = priceRequest(makeRequest({ usage: { input: 100, output: 50, cacheRead: 0, cacheWrite5m: 50 } }), DEFAULT_PRICING_CONTEXT)
  assert.deepEqual(only5mNoAgg, { status: 'incomplete', model: 'claude-sonnet-5-5', reasons: ['missing-usage'] })

  const bothDetailsNoAgg = priceRequest(
    makeRequest({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 60, cacheWrite1h: 40 } }),
    DEFAULT_PRICING_CONTEXT
  )
  assert.equal(costOf(bothDetailsNoAgg), 60 * 2500 + 40 * 4000)

  const aggAnd5m = priceRequest(
    makeRequest({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 100, cacheWrite5m: 60 } }),
    DEFAULT_PRICING_CONTEXT
  )
  assert.equal(costOf(aggAnd5m), 60 * 2500 + 40 * 4000)

  const aggAnd1h = priceRequest(
    makeRequest({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 100, cacheWrite1h: 40 } }),
    DEFAULT_PRICING_CONTEXT
  )
  assert.equal(costOf(aggAnd1h), 60 * 2500 + 40 * 4000)

  const detailExceedsAgg = priceRequest(
    makeRequest({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 100, cacheWrite5m: 120 } }),
    DEFAULT_PRICING_CONTEXT
  )
  assert.deepEqual(detailExceedsAgg, { status: 'incomplete', model: 'claude-sonnet-5-5', reasons: ['cache-detail-mismatch'] })
})

test('US geo plus custom multiplier scales once with BigInt and stamps custom pricingVersion', () => {
  const context: PricingContext = {
    ...DEFAULT_PRICING_CONTEXT,
    mode: 'custom',
    custom: { name: 'gw', multiplierPermille: 1005, models: {} }
  }
  const result = priceRequest(
    makeRequest({
      model: 'claude-opus-5-5',
      geo: 'us',
      usage: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 }
    }),
    context
  )
  assert.equal(result.status, 'priced')
  if (result.status !== 'priced') return
  assert.equal(result.costNano, 22_110_000_000)
  assert.equal(result.pricingVersion, `${OFFICIAL_PRICING.version}+custom:gw`)
})
