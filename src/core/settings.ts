// Validated plugin settings. Scalar values come from Orca Settings (`contributes.settings`);
// lists and pricing profiles live in storage (`StoredConfig`) because settings are scalar-only.
import type { CustomPricingProfile } from './pricing/pricing-engine.ts'
import type { TokenRates } from './pricing/rates.ts'

export type WindowMode = 'session' | 'rolling'
export type StatusBarMode = 'detailed' | 'compact' | 'remaining'

export type BudgetSettings = {
  sessionBudgetUsd: number
  sessionHours: number
  windowMode: WindowMode
  /** 0 disables. */
  dailyBudgetUsd: number
  /** 0 disables. */
  weeklyBudgetUsd: number
  statusBarMode: StatusBarMode
  showWeeklyItem: boolean
  trackingEnabled: boolean
  notificationsEnabled: boolean
  notifyNewSession: boolean
  claudeConfigDir: string
  pollIntervalSeconds: number
  pricingMode: 'official' | 'custom'
  retentionDays: number
  /** IANA zone; empty means the system zone. */
  timeZone: string
}

export const DEFAULT_SETTINGS: BudgetSettings = {
  sessionBudgetUsd: 15,
  sessionHours: 5,
  windowMode: 'session',
  dailyBudgetUsd: 0,
  weeklyBudgetUsd: 0,
  statusBarMode: 'detailed',
  showWeeklyItem: true,
  trackingEnabled: true,
  notificationsEnabled: true,
  notifyNewSession: false,
  claudeConfigDir: '',
  pollIntervalSeconds: 10,
  pricingMode: 'official',
  retentionDays: 90,
  timeZone: ''
}

export type ParsedSettings = { settings: BudgetSettings; problems: string[] }

type NumberRule = { key: keyof BudgetSettings; min: number; max: number; integer?: boolean }

const NUMBER_RULES: readonly NumberRule[] = [
  { key: 'sessionBudgetUsd', min: 0.01, max: 100_000 },
  { key: 'sessionHours', min: 0.25, max: 168 },
  { key: 'dailyBudgetUsd', min: 0, max: 1_000_000 },
  { key: 'weeklyBudgetUsd', min: 0, max: 10_000_000 },
  { key: 'pollIntervalSeconds', min: 2, max: 3600, integer: true },
  { key: 'retentionDays', min: 31, max: 3650, integer: true }
]

const ENUM_RULES: Readonly<Partial<Record<keyof BudgetSettings, readonly string[]>>> = {
  windowMode: ['session', 'rolling'],
  statusBarMode: ['detailed', 'compact', 'remaining'],
  pricingMode: ['official', 'custom']
}

export function parseSettings(raw: Readonly<Record<string, unknown>>): ParsedSettings {
  const settings: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  const problems: string[] = []
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    const problem = checkValue(key as keyof BudgetSettings, value, fallback)
    if (problem) problems.push(problem)
    else settings[key] = value
  }
  const zone = settings.timeZone
  if (typeof zone === 'string' && zone !== '' && !isValidTimeZone(zone)) {
    problems.push(`timeZone: unknown zone "${zone}", using the system zone`)
    settings.timeZone = ''
  }
  return { settings: settings as BudgetSettings, problems }
}

function checkValue(key: keyof BudgetSettings, value: unknown, fallback: unknown): string | null {
  if (typeof value !== typeof fallback) return `${key}: expected ${typeof fallback}`
  const allowed = ENUM_RULES[key]
  if (allowed && !allowed.includes(value as string)) return `${key}: must be one of ${allowed.join(', ')}`
  const rule = NUMBER_RULES.find((candidate) => candidate.key === key)
  if (rule && typeof value === 'number') {
    const outOfRange = !Number.isFinite(value) || value < rule.min || value > rule.max
    if (outOfRange || (rule.integer && !Number.isInteger(value))) {
      return `${key}: must be ${rule.integer ? 'an integer ' : ''}between ${rule.min} and ${rule.max}`
    }
  }
  return null
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** Kept in storage under `config` and edited from the dashboard. Prices are USD per MTok. */
export type StoredConfig = {
  thresholds: number[]
  aliases: Record<string, string>
  excludedProjects: string[]
  customProfile: {
    name: string
    multiplier: number
    models: Record<string, { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }>
  } | null
}

export const DEFAULT_CONFIG: StoredConfig = {
  thresholds: [80, 90, 100],
  aliases: {},
  excludedProjects: [],
  customProfile: null
}

export type ParsedConfig = { config: StoredConfig; problems: string[] }

export function parseConfig(raw: unknown): ParsedConfig {
  if (raw === null || raw === undefined) return { config: DEFAULT_CONFIG, problems: [] }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { config: DEFAULT_CONFIG, problems: ['config: not an object'] }
  const input = raw as Record<string, unknown>
  const problems: string[] = []
  const config: StoredConfig = {
    thresholds: parseThresholds(input.thresholds, problems),
    aliases: parseStringMap(input.aliases, 'aliases', problems),
    excludedProjects: parseStringList(input.excludedProjects, 'excludedProjects', problems),
    customProfile: parseProfile(input.customProfile, problems)
  }
  return { config, problems }
}

function parseThresholds(value: unknown, problems: string[]): number[] {
  if (value === undefined) return DEFAULT_CONFIG.thresholds
  const valid =
    Array.isArray(value) && value.length <= 10 && value.every((item) => Number.isInteger(item) && item >= 1 && item <= 500)
  if (!valid) {
    problems.push('thresholds: up to 10 whole percentages between 1 and 500')
    return DEFAULT_CONFIG.thresholds
  }
  return [...new Set(value as number[])].sort((a, b) => a - b)
}

function parseStringMap(value: unknown, name: string, problems: string[]): Record<string, string> {
  if (value === undefined) return {}
  const entries = typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : null
  if (!entries || !entries.every(([key, target]) => key.length > 0 && typeof target === 'string' && target.length > 0)) {
    problems.push(`${name}: expected an object of non-empty strings`)
    return {}
  }
  return Object.fromEntries(entries) as Record<string, string>
}

function parseStringList(value: unknown, name: string, problems: string[]): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.length > 0)) {
    problems.push(`${name}: expected a list of non-empty strings`)
    return []
  }
  return value as string[]
}

const RATE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'] as const

/** Rates and multipliers are stored as thousandths, so finer values would be silently rounded. */
function hasMilliPrecision(value: number): boolean {
  return Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 10_000 && hasMilliPrecision(value)
}

function parseProfile(value: unknown, problems: string[]): StoredConfig['customProfile'] {
  if (value === undefined || value === null) return null
  const profile = value as Record<string, unknown>
  const models = profile.models
  const validModels =
    typeof models === 'object' && models !== null && !Array.isArray(models) &&
    Object.values(models).every((rates) => typeof rates === 'object' && rates !== null &&
      RATE_KEYS.every((key) => isRate((rates as Record<string, unknown>)[key])))
  const multiplier = profile.multiplier
  const validMultiplier =
    typeof multiplier === 'number' && multiplier > 0 && multiplier <= 100 && hasMilliPrecision(multiplier)
  if (typeof profile.name !== 'string' || profile.name.length === 0 || !validModels || !validMultiplier) {
    problems.push('customProfile: needs a name, a multiplier (0.001 precision) and per-model USD/MTok rates for input, output, cacheRead, cacheWrite5m and cacheWrite1h (0.001 precision)')
    return null
  }
  return { name: profile.name, multiplier, models: models as NonNullable<StoredConfig['customProfile']>['models'] }
}

/** Converts the stored USD-per-MTok profile to the engine's nano-USD-per-token units. */
export function toEngineProfile(profile: NonNullable<StoredConfig['customProfile']>): CustomPricingProfile {
  const models: Record<string, TokenRates> = {}
  for (const [model, rates] of Object.entries(profile.models)) {
    models[model] = {
      input: Math.round(rates.input * 1000),
      output: Math.round(rates.output * 1000),
      cacheRead: Math.round(rates.cacheRead * 1000),
      cacheWrite5m: Math.round(rates.cacheWrite5m * 1000),
      cacheWrite1h: Math.round(rates.cacheWrite1h * 1000)
    }
  }
  return { name: profile.name, multiplierPermille: Math.round(profile.multiplier * 1000), models }
}
