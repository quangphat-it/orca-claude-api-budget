// The worker's state and its one update path: scan transcripts → merge → persist → price →
// show. Side effects (Orca calls, clock, environment) come in through `TrackerDeps`, so the
// whole flow runs in tests without Orca.
import { DAY_MS } from '../core/budget/aggregates.ts'
import { buildLedger, type Ledger } from '../core/budget/ledger.ts'
import { computeSnapshot, type BudgetSnapshot } from '../core/budget/snapshot.ts'
import { EMPTY_NOTIFY_STATE, type NotifyState } from '../core/budget/thresholds.ts'
import { closeActiveAnchor, extendAnchors, resizeActiveAnchor, type SessionAnchor } from '../core/budget/windows.ts'
import { exportRow } from '../core/export.ts'
import { statusBarView, type StatusItemView } from '../core/format/status-bar-view.ts'
import { DEFAULT_PRICING_CONTEXT, priceRequest, type PricingContext } from '../core/pricing/pricing-engine.ts'
import { OFFICIAL_PRICING } from '../core/pricing/rates.ts'
import { DEFAULT_CONFIG, DEFAULT_SETTINGS, parseConfig, parseSettings, toEngineProfile, type BudgetSettings, type StoredConfig } from '../core/settings.ts'
import { RequestIndex, usageDiffers } from '../core/usage/request-merge.ts'
import type { RequestRecord } from '../core/usage/request.ts'
import type { ParseOutcome, SkipReason } from '../core/usage/transcript-record.ts'
import type { DashboardData, ExportPage } from '../protocol.ts'
import type { FileCheckpoint } from './collector/tail-reader.ts'
import { resolveSource, scanTranscripts, type ScanReport, type TranscriptSource } from './collector/transcript-scanner.ts'
import { buildDiagnostics } from './diagnostics.ts'
import { alertScopes, alertText } from './alerts.ts'
import { Repository, shardDay, type ArchivedDay, type KeyValueStore } from './store/repository.ts'

export type StatusItemUpdate = StatusItemView & { id: string; visible: boolean }

export type TrackerDeps = {
  storage: KeyValueStore
  readSettings: () => Promise<Record<string, unknown>>
  updateStatusItem: (update: StatusItemUpdate) => Promise<void>
  notify: (title: string, body: string) => Promise<void>
  /** Tells open dashboards to refresh. */
  announce: (generatedAt: number) => void
  log: (message: string) => void
  now: () => number
  env: NodeJS.ProcessEnv
}

export const STATUS_ITEM_5H = 'budget-5h'
export const STATUS_ITEM_7D = 'budget-7d'
const EXPORT_PAGE_SIZE = 2000
const HOUR_MS = 3_600_000
const NEW_SESSION_NOTICE_MS = 10 * 60_000

type ScanState = { report: ScanReport | null; at: number | null; ms: number | null }

export class BudgetTracker {
  readonly #deps: TrackerDeps
  readonly #repository: Repository
  #settings: BudgetSettings = DEFAULT_SETTINGS
  #config: StoredConfig = DEFAULT_CONFIG
  #problems = { settings: [] as string[], config: [] as string[], store: [] as string[] }
  #source: TranscriptSource
  readonly #index = new RequestIndex()
  readonly #dayKeys = new Map<string, Set<string>>()
  #checkpoints = new Map<string, FileCheckpoint>()
  #anchors: SessionAnchor[] = []
  #notifyState: NotifyState = EMPTY_NOTIFY_STATE
  #history: Record<string, ArchivedDay> = {}
  #ledger: Ledger | null = null
  #skips: Partial<Record<SkipReason, number>> = {}
  #differingCopies = 0
  #scan: ScanState = { report: null, at: null, ms: null }
  #lastUpdateAt: number | null = null
  #queue: Promise<void> = Promise.resolve()
  #pushed = new Map<string, string>()

  constructor(deps: TrackerDeps) {
    this.#deps = deps
    this.#repository = new Repository(deps.storage)
    this.#source = resolveSource('', deps.env)
  }

  get settings(): BudgetSettings {
    return this.#settings
  }

  get projectsDir(): string {
    return this.#source.projectsDir
  }

  /** Loads persisted state, then scans. Rejects only when storage is from a newer plugin. */
  async start(): Promise<void> {
    await this.#loadSettings()
    await this.#loadConfig()
    const stored = await this.#repository.load()
    this.#problems.store = stored.problems
    for (const record of stored.records) this.#index.upsert(record)
    for (const record of this.#index.values()) this.#addDayKey(record)
    if (stored.checkpoints?.profileId === this.#source.profileId) {
      this.#checkpoints = new Map(Object.entries(stored.checkpoints.files))
    }
    this.#anchors = stored.anchors
    this.#notifyState = stored.notify
    this.#history = stored.history
    await this.scan()
  }

  /** Runs serialized with every other state change. */
  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work)
    this.#queue = run.then(
      () => undefined,
      (error: unknown) => this.#deps.log(`update failed: ${error instanceof Error ? error.message : String(error)}`)
    )
    return run
  }

  scan(): Promise<void> {
    return this.#enqueue(() => this.#scanNow())
  }

  /** Time passing changes countdowns and windows; no data is read. */
  tick(): Promise<void> {
    return this.#enqueue(() => this.#publish())
  }

  async #scanNow(): Promise<void> {
    if (!this.#settings.trackingEnabled) {
      await this.#publish()
      return
    }
    const started = this.#deps.now()
    const horizon = started - this.#settings.retentionDays * DAY_MS
    const dirtyDays = new Set<string>()
    const report = await scanTranscripts(this.#source, this.#checkpoints, (outcome) =>
      this.#ingest(outcome, horizon, dirtyDays)
    )
    this.#scan = { report, at: started, ms: this.#deps.now() - started }
    const pruned = this.#prune(horizon, dirtyDays)
    if (dirtyDays.size > 0) this.#ledger = null
    const previousLast = this.#anchors[this.#anchors.length - 1]
    this.#updateAnchors()
    await this.#persist(dirtyDays, pruned)
    if (report.status === 'ok') this.#lastUpdateAt = this.#deps.now()
    await this.#noticeNewSession(previousLast)
    await this.#publish()
  }

  #ingest(outcome: ParseOutcome, horizon: number, dirtyDays: Set<string>): void {
    if (outcome.kind === 'skip') {
      if (outcome.reason !== 'not-usage') this.#skips[outcome.reason] = (this.#skips[outcome.reason] ?? 0) + 1
      return
    }
    // Requests older than retention were already archived; reading them again would recount.
    if (outcome.record.ts < horizon) return
    const result = this.#index.upsert(outcome.record)
    if (result.outcome === 'unchanged') return
    if (result.previous) {
      if (usageDiffers(result.previous, outcome.record)) this.#differingCopies += 1
      this.#removeDayKey(result.previous, dirtyDays)
    }
    this.#addDayKey(result.current)
    dirtyDays.add(shardDay(result.current.ts))
  }

  #addDayKey(record: RequestRecord): void {
    const day = shardDay(record.ts)
    const keys = this.#dayKeys.get(day) ?? new Set<string>()
    keys.add(record.key)
    this.#dayKeys.set(day, keys)
  }

  #removeDayKey(record: RequestRecord, dirtyDays: Set<string>): void {
    const day = shardDay(record.ts)
    if (this.#dayKeys.get(day)?.delete(record.key)) dirtyDays.add(day)
  }

  /** Moves whole UTC days older than retention into daily totals. */
  #prune(horizon: number, dirtyDays: Set<string>): boolean {
    const horizonDay = shardDay(horizon)
    let pruned = false
    for (const [day, keys] of this.#dayKeys) {
      if (day >= horizonDay) continue
      const archived = this.#history[day] ?? { costNano: 0, requests: 0, processedTokens: 0 }
      for (const key of keys) {
        const record = this.#index.get(key)
        const priced = record && priceRequest(record, this.#pricingContext())
        if (record && priced?.status === 'priced') {
          archived.costNano += priced.costNano
          archived.requests += 1
          archived.processedTokens += (record.usage.input ?? 0) + (record.usage.output ?? 0) + (record.usage.cacheRead ?? 0) + (record.usage.cacheWrite ?? 0)
        }
        this.#index.delete(key)
      }
      this.#history[day] = archived
      this.#dayKeys.delete(day)
      dirtyDays.add(day)
      pruned = true
    }
    if (pruned) this.#ledger = null
    return pruned
  }

  #updateAnchors(): void {
    const durationMs = this.#settings.sessionHours * HOUR_MS
    const resized = resizeActiveAnchor(this.#anchors, durationMs, this.#deps.now())
    const timestamps = this.#getLedger().tracked.map((request) => request.ts)
    const horizon = this.#deps.now() - this.#settings.retentionDays * DAY_MS
    this.#anchors = extendAnchors(resized, timestamps, durationMs).filter((anchor) => anchor.start >= horizon)
  }

  async #persist(dirtyDays: ReadonlySet<string>, pruned: boolean): Promise<void> {
    const shards = new Map<string, RequestRecord[]>()
    for (const day of dirtyDays) {
      const keys = this.#dayKeys.get(day) ?? new Set<string>()
      shards.set(day, [...keys].map((key) => this.#index.get(key)).filter((record): record is RequestRecord => !!record))
    }
    if (pruned) await this.#repository.saveHistory(this.#history)
    await this.#repository.saveBatch({
      shards,
      anchors: this.#anchors,
      notify: this.#notifyState,
      checkpoints: { profileId: this.#source.profileId, files: Object.fromEntries(this.#checkpoints) }
    })
  }

  #pricingContext(): PricingContext {
    const profile = this.#config.customProfile
    return {
      ...DEFAULT_PRICING_CONTEXT,
      tables: [OFFICIAL_PRICING],
      mode: this.#settings.pricingMode,
      ...(profile ? { custom: toEngineProfile(profile) } : {}),
      aliases: this.#config.aliases
    }
  }

  #pricingLabel(): string {
    const profile = this.#config.customProfile
    if (this.#settings.pricingMode === 'custom' && profile) {
      return `Custom "${profile.name}" ×${profile.multiplier}, official list prices for unlisted models`
    }
    return `Official Anthropic list prices (verified ${OFFICIAL_PRICING.verifiedOn})`
  }

  #getLedger(): Ledger {
    this.#ledger ??= buildLedger(this.#index.values(), this.#pricingContext(), this.#config.excludedProjects)
    return this.#ledger
  }

  snapshot(): BudgetSnapshot {
    return computeSnapshot(this.#getLedger(), this.#anchors, this.#settings, this.#deps.now())
  }

  #problemsList(): string[] {
    const list = [...this.#problems.settings, ...this.#problems.config, ...this.#problems.store]
    const sourceProblem = this.#sourceProblem()
    if (sourceProblem) list.push(sourceProblem)
    if (this.#settings.pricingMode === 'custom' && !this.#config.customProfile) {
      list.push('Custom pricing is selected but no profile is saved; official prices are used')
    }
    return list
  }

  #sourceProblem(): string | null {
    if (!this.#settings.trackingEnabled) return 'Tracking is turned off in settings'
    const report = this.#scan.report
    if (!report || report.status === 'ok') return null
    if (report.status === 'not-found') return `Claude Code logs not found in ${this.#source.projectsDir}`
    if (report.status === 'permission-denied') return `No permission to read ${this.#source.projectsDir}`
    return `Reading Claude Code logs failed (${report.errors[0] ?? 'unknown error'})`
  }

  async #publish(): Promise<void> {
    const snapshot = this.snapshot()
    const view = statusBarView(snapshot, this.#settings, {
      lastUpdateAt: this.#lastUpdateAt,
      problem: this.#sourceProblem(),
      pricingLabel: this.#settings.pricingMode === 'custom' && this.#config.customProfile ? `Custom "${this.#config.customProfile.name}"` : 'Official list prices'
    })
    await this.#pushItem({ id: STATUS_ITEM_5H, visible: true, ...view.fiveHour })
    await this.#pushItem({ id: STATUS_ITEM_7D, visible: this.#settings.showWeeklyItem, ...view.weekly })
    await this.#checkThresholds(snapshot)
    this.#deps.announce(snapshot.generatedAt)
  }

  async #pushItem(update: StatusItemUpdate): Promise<void> {
    const serialized = JSON.stringify(update)
    if (this.#pushed.get(update.id) === serialized) return
    await this.#deps.updateStatusItem(update)
    this.#pushed.set(update.id, serialized)
  }

  async #checkThresholds(snapshot: BudgetSnapshot): Promise<void> {
    const { state, alerts } = alertScopes(snapshot, this.#settings, this.#notifyState, this.#config.thresholds)
    const changed = JSON.stringify(state) !== JSON.stringify(this.#notifyState)
    this.#notifyState = state
    if (changed) await this.#deps.storage.set('notify', state)
    if (!this.#settings.notificationsEnabled) return
    for (const alert of alerts) {
      const { title, body } = alertText(alert, snapshot, this.#settings)
      await this.#deps.notify(title, body)
    }
  }

  async #noticeNewSession(previousLast: SessionAnchor | undefined): Promise<void> {
    const last = this.#anchors[this.#anchors.length - 1]
    const isNew = last && (!previousLast || last.start > previousLast.start)
    if (!isNew || !this.#settings.notifyNewSession || !this.#settings.notificationsEnabled) return
    if (this.#settings.windowMode !== 'session' || this.#deps.now() - last.start > NEW_SESSION_NOTICE_MS) return
    await this.#deps.notify('Claude API Budget: new budget session', `A ${this.#settings.sessionHours}h local budget window started.`)
  }

  async #loadSettings(): Promise<void> {
    const parsed = parseSettings(await this.#deps.readSettings())
    this.#settings = parsed.settings
    this.#problems.settings = parsed.problems
    const source = resolveSource(parsed.settings.claudeConfigDir, this.#deps.env)
    if (source.projectsDir !== this.#source.projectsDir) this.#checkpoints = new Map()
    this.#source = source
  }

  async #loadConfig(): Promise<void> {
    const parsed = parseConfig(await this.#deps.storage.get('config'))
    this.#config = parsed.config
    this.#problems.config = parsed.problems
  }

  /** Settings changed in Orca: re-read them, re-price, and scan a new folder if it moved. */
  reloadSettings(): Promise<void> {
    return this.#enqueue(async () => {
      const before = this.#source.projectsDir
      await this.#loadSettings()
      this.#ledger = null
      if (before !== this.#source.projectsDir) await this.#scanNow()
      else {
        this.#updateAnchors()
        await this.#publish()
      }
    })
  }

  reloadConfig(): Promise<void> {
    return this.#enqueue(async () => {
      await this.#loadConfig()
      this.#ledger = null
      await this.#publish()
    })
  }

  saveConfig(config: StoredConfig): Promise<string[]> {
    return this.#enqueue(async () => {
      const parsed = parseConfig(config)
      if (parsed.problems.length > 0) return parsed.problems
      await this.#deps.storage.set('config', parsed.config)
      this.#config = parsed.config
      this.#problems.config = []
      this.#ledger = null
      await this.#publish()
      return []
    })
  }

  /** Reads every transcript again from the start; merging makes this safe to repeat. */
  rebuild(): Promise<number> {
    return this.#enqueue(async () => {
      this.#checkpoints = new Map()
      this.#problems.store = []
      await this.#repository.clearCheckpoints()
      await this.#scanNow()
      return this.#index.size
    })
  }

  /** Ends the running session window now. Local accounting only. */
  alignReset(): Promise<string> {
    return this.#enqueue(async () => {
      if (this.#settings.windowMode !== 'session') {
        return 'Rolling windows have no reset; nothing changed.'
      }
      const before = this.#anchors
      this.#anchors = closeActiveAnchor(this.#anchors, this.#deps.now())
      if (JSON.stringify(before) === JSON.stringify(this.#anchors)) {
        return 'No session is running; the next tracked request starts one.'
      }
      await this.#deps.storage.set('anchors', { v: 1, anchors: this.#anchors })
      await this.#publish()
      return 'Local budget window closed. The next tracked request starts a new one. Provider quotas are not affected.'
    })
  }

  dashboard(): Promise<DashboardData> {
    return this.#enqueue(async () => ({
      snapshot: this.snapshot(),
      settings: this.#settings,
      config: this.#config,
      diagnostics: buildDiagnostics({
        projectsDir: this.#source.projectsDir,
        scan: { ...this.#scan, paused: !this.#settings.trackingEnabled },
        storedRecords: this.#index.size,
        ledger: this.#getLedger(),
        skips: this.#skips,
        differingCopies: this.#differingCopies,
        pricingMode: this.#settings.pricingMode,
        pricingLabel: this.#pricingLabel(),
        lastUpdateAt: this.#lastUpdateAt,
        problems: this.#problemsList()
      })
    }))
  }

  exportPage(page: number): Promise<ExportPage> {
    return this.#enqueue(async () => {
      const records = [...this.#index.values()].sort((first, second) => first.ts - second.ts)
      const context = this.#pricingContext()
      const start = page * EXPORT_PAGE_SIZE
      const rows = records.slice(start, start + EXPORT_PAGE_SIZE).map((record) => exportRow(record, context))
      const nextPage = start + EXPORT_PAGE_SIZE < records.length ? page + 1 : null
      return { rows, total: records.length, nextPage }
    })
  }

  /** Lets `deactivate` wait for an in-flight update before the worker stops. */
  idle(): Promise<void> {
    return this.#queue
  }
}
