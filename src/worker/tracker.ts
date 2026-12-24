// The worker's state and its one update path: scan transcripts → merge → persist → price →
// show. Side effects (Orca calls, clock, environment) come in through `TrackerDeps`, so the
// whole flow runs in tests without Orca.
import { randomUUID } from 'node:crypto'
import { DAY_MS, summarize } from '../core/budget/aggregates.ts'
import { buildLedger, type Ledger } from '../core/budget/ledger.ts'
import { computeSnapshot, type BudgetSnapshot } from '../core/budget/snapshot.ts'
import { EMPTY_NOTIFY_STATE, type NotifyState } from '../core/budget/thresholds.ts'
import { closeActiveAnchor, extendAnchors, resizeActiveAnchor, type SessionAnchor } from '../core/budget/windows.ts'
import { exportRow } from '../core/export.ts'
import { statusBarView, type StatusItemView } from '../core/format/status-bar-view.ts'
import { DEFAULT_PRICING_CONTEXT, type PricingContext } from '../core/pricing/pricing-engine.ts'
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
import { Repository, shardDay, type ArchivedDay, type DayFootprint, type KeyValueStore } from './store/repository.ts'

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
const EXPORT_LIMIT = 900 * 1024
const EXPORT_TTL = 10 * 60_000
type PinnedExport = {
  id: string
  records: RequestRecord[]
  context: PricingContext
  expires: number
  offsets: number[]
  timer: NodeJS.Timeout
}
const HOUR_MS = 3_600_000
/** Raw requests may fill this much of Orca's 5 MiB storage file (measured pretty-printed, as Orca
 *  does); the rest is headroom for checkpoints, history, windows, notify state and config. */
const RAW_BUDGET_BYTES = 4 * 1024 * 1024
/** Keeps most of Orca's 1024-key limit free for chunked checkpoints, history and other profiles. */
const RAW_BUDGET_KEYS = 600
/** Today and the 7 days before stay raw: the 5h and 7d windows need individual requests. */
const LIVE_RAW_DAYS = 8
const NEW_SESSION_NOTICE_MS = 10 * 60_000

type ScanState = { report: ScanReport | null; at: number | null; ms: number | null }

/** Storage errors carry no usage data, but a disk error could name a path; keep one short line. */
function sanitizeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const line = message.split('\n')[0] ?? ''
  return line.replace(/(?:[A-Za-z]:)?[\\/][^\s'"]*/g, '<path>').slice(0, 120) || 'unknown error'
}

export class BudgetTracker {
  readonly #deps: TrackerDeps
  #repository: Repository
  #pinned: PinnedExport | null = null
  #settings: BudgetSettings = DEFAULT_SETTINGS
  #config: StoredConfig = DEFAULT_CONFIG
  #problems = { settings: [] as string[], config: [] as string[], store: [] as string[], write: [] as string[] }
  #source: TranscriptSource
  #index = new RequestIndex()
  readonly #dayKeys = new Map<string, Set<string>>()
  readonly #footprints = new Map<string, DayFootprint>()
  /** Days and history whose last write failed or is still due; the next persist writes them. */
  #unsaved = new Set<string>()
  #historyUnsaved = false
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
    this.#source = resolveSource('', deps.env)
    this.#repository = new Repository(deps.storage, this.#source.profileId)
  }

  get settings(): BudgetSettings {
    return this.#settings
  }

  get projectsDir(): string {
    return this.#source.projectsDir
  }

  /** Loads persisted state, then scans. Rejects only when storage is from a newer plugin. */
  async start(): Promise<void> {
    await this.#enqueue(async () => {
      await this.#loadConfig()
      await this.#loadSettings(true)
      await this.#scanNow()
    })
  }

  async #loadProfile(source: TranscriptSource): Promise<void> {
    const repository = new Repository(this.#deps.storage, source.profileId)
    const stored = await repository.load()
    this.#source = source
    this.#repository = repository
    this.clearExport()
    this.#index = new RequestIndex()
    this.#dayKeys.clear()
    this.#ledger = null
    this.#skips = {}
    this.#differingCopies = 0
    this.#lastUpdateAt = null
    this.#scan = { report: null, at: null, ms: null }
    this.#checkpoints.clear()
    this.#problems.store = stored.problems
    this.#problems.write = []
    for (const record of stored.records) this.#index.upsert(record)
    for (const record of this.#index.values()) this.#addDayKey(record)
    this.#footprints.clear()
    for (const day of this.#dayKeys.keys()) this.#measureDay(day)
    this.#unsaved = new Set(stored.legacy.days)
    this.#historyUnsaved = stored.legacy.history
    if (stored.checkpoints?.profileId === this.#source.profileId) {
      this.#checkpoints = new Map(Object.entries(stored.checkpoints.files))
    }
    this.#anchors = stored.anchors
    this.#notifyState = stored.notify
    this.#history = stored.history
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
    // Archived days (past retention, or folded to fit storage) are already in history; reading
    // their requests again would recount them.
    const day = shardDay(outcome.record.ts)
    if (day < shardDay(horizon) || Object.hasOwn(this.#history, day)) return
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

  #dayRecords(day: string): RequestRecord[] {
    const keys = this.#dayKeys.get(day) ?? new Set<string>()
    return [...keys].map((key) => this.#index.get(key)).filter((record): record is RequestRecord => !!record)
  }

  #measureDay(day: string): void {
    const records = this.#dayRecords(day)
    if (records.length === 0) this.#footprints.delete(day)
    else this.#footprints.set(day, this.#repository.measureDay(day, records))
  }

  /** Moves whole UTC days into daily totals: those older than retention, then the oldest while raw requests exceed the storage budget. */
  #prune(horizon: number, dirtyDays: Set<string>): boolean {
    for (const day of dirtyDays) this.#measureDay(day)
    const days = this.#daysToFold(horizon)
    for (const day of days) this.#fold(day, dirtyDays)
    if (days.length > 0) this.#ledger = null
    return days.length > 0
  }

  #daysToFold(horizon: number): string[] {
    const horizonDay = shardDay(horizon)
    const liveFrom = shardDay(this.#deps.now() - (LIVE_RAW_DAYS - 1) * DAY_MS)
    const days = [...this.#footprints.keys()].sort()
    const folded = days.filter((day) => day < horizonDay || Object.hasOwn(this.#history, day))
    const kept = days.filter((day) => !folded.includes(day))
    let bytes = 0
    let keys = 0
    for (const day of kept) {
      bytes += this.#footprints.get(day)?.bytes ?? 0
      keys += this.#footprints.get(day)?.keys ?? 0
    }
    for (const day of kept) {
      if ((bytes <= RAW_BUDGET_BYTES && keys <= RAW_BUDGET_KEYS) || day >= liveFrom) break
      bytes -= this.#footprints.get(day)?.bytes ?? 0
      keys -= this.#footprints.get(day)?.keys ?? 0
      folded.push(day)
    }
    return folded
  }

  #fold(day: string, dirtyDays: Set<string>): void {
    // History is written before raw requests are deleted, so a day found in both is the
    // remainder of an interrupted fold: its history total is complete and is kept.
    if (!Object.hasOwn(this.#history, day)) {
      const ledger = buildLedger(this.#dayRecords(day), this.#pricingContext(), this.#config.excludedProjects)
      const { costNano, requests, processedTokens } = summarize(ledger.tracked)
      this.#history[day] = { costNano, requests, processedTokens }
    }
    for (const key of this.#dayKeys.get(day) ?? []) this.#index.delete(key)
    this.#dayKeys.delete(day)
    this.#footprints.delete(day)
    dirtyDays.add(day)
  }

  #updateAnchors(): void {
    const durationMs = this.#settings.sessionHours * HOUR_MS
    const resized = resizeActiveAnchor(this.#anchors, durationMs, this.#deps.now())
    const timestamps = this.#getLedger().tracked.map((request) => request.ts)
    const horizon = this.#deps.now() - this.#settings.retentionDays * DAY_MS
    this.#anchors = extendAnchors(resized, timestamps, durationMs).filter((anchor) => anchor.start >= horizon)
  }

  async #persist(dirtyDays: ReadonlySet<string>, pruned: boolean): Promise<void> {
    for (const day of dirtyDays) this.#unsaved.add(day)
    if (pruned) this.#historyUnsaved = true
    const saved = await this.#tryWrite(async () => {
      if (this.#historyUnsaved) await this.#repository.saveHistory(this.#history)
      this.#historyUnsaved = false
      const shards = new Map([...this.#unsaved].map((day) => [day, this.#dayRecords(day)]))
      await this.#repository.saveBatch({
        shards,
        anchors: this.#anchors,
        notify: this.#notifyState,
        checkpoints: { profileId: this.#source.profileId, files: Object.fromEntries(this.#checkpoints) }
      })
    })
    if (!saved) return
    this.#unsaved.clear()
    this.#problems.write = []
  }

  /** A failed write (Orca's size limits, disk errors) leaves memory authoritative: tracking goes
   *  on, the problem is shown, and the next persist writes the unsaved state again. */
  async #tryWrite(work: () => Promise<void>): Promise<boolean> {
    try {
      await work()
      return true
    } catch (error) {
      const reason = sanitizeReason(error)
      this.#problems.write = [`Saving usage data failed (${reason}); tracking continues from memory and saving is retried on the next update`]
      this.#deps.log(`storage write failed: ${reason}`)
      return false
    }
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
    const list = [...this.#problems.settings, ...this.#problems.config, ...this.#problems.store, ...this.#problems.write]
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
      problem: this.#sourceProblem() ?? this.#problems.write[0] ?? null,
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
    if (changed) await this.#tryWrite(() => this.#repository.saveNotify(state))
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

  async #loadSettings(initial = false): Promise<void> {
    const parsed = parseSettings(await this.#deps.readSettings())
    const source = resolveSource(parsed.settings.claudeConfigDir, this.#deps.env)
    if (initial || source.profileId !== this.#source.profileId) await this.#loadProfile(source)
    this.#source = source
    this.#settings = parsed.settings
    this.#problems.settings = parsed.problems
  }

  async #refreshAnchors(): Promise<void> {
    this.#ledger = null
    const before = JSON.stringify(this.#anchors)
    this.#updateAnchors()
    if (before !== JSON.stringify(this.#anchors)) await this.#tryWrite(() => this.#repository.saveAnchors(this.#anchors))
    await this.#publish()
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
      if (before !== this.#source.projectsDir && this.#settings.trackingEnabled) await this.#scanNow()
      else await this.#refreshAnchors()
    })
  }

  reloadConfig(): Promise<void> {
    return this.#enqueue(async () => {
      await this.#loadConfig()
      await this.#refreshAnchors()
    })
  }

  saveConfig(config: StoredConfig): Promise<string[]> {
    return this.#enqueue(async () => {
      const parsed = parseConfig(config)
      if (parsed.problems.length > 0) return parsed.problems
      await this.#deps.storage.set('config', parsed.config)
      this.#config = parsed.config
      this.#problems.config = []
      await this.#refreshAnchors()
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
      await this.#tryWrite(() => this.#repository.saveAnchors(this.#anchors))
      await this.#publish()
      return 'Local budget window closed. The next tracked request starts a new one. Provider quotas are not affected.'
    })
  }

  dashboard(): Promise<DashboardData> {
    return this.#enqueue(async () => {
      const data = this.#dashboardData()
      if (Buffer.byteLength(JSON.stringify(data)) > 1024 * 1024) {
        throw new Error('Dashboard data too large for Orca. Check stored configuration and identifiers.')
      }
      return data
    })
  }

  #dashboardData(): DashboardData {
    return {
      snapshot: this.snapshot(),
      settings: this.#settings,
      config: this.#config,
      diagnostics: buildDiagnostics({
        projectsDir: this.#source.projectsDir,
        scan: { ...this.#scan, paused: !this.#settings.trackingEnabled },
        storedRecords: this.#index.size,
        iterationRequests: [...this.#index.values()].filter((record) => record.flags.iterations).length,
        ledger: this.#getLedger(),
        skips: this.#skips,
        differingCopies: this.#differingCopies,
        pricingMode: this.#settings.pricingMode,
        pricingLabel: this.#pricingLabel(),
        lastUpdateAt: this.#lastUpdateAt,
        problems: this.#problemsList()
      })
    }
  }

  clearExport(): void {
    if (this.#pinned) clearTimeout(this.#pinned.timer)
    this.#pinned = null
  }

  #pinExport(): PinnedExport {
    this.clearExport()
    const excluded = new Set(this.#config.excludedProjects.map((name) => name.toLowerCase()))
    const records = [...this.#index.values()].filter((record) => !excluded.has(record.project.toLowerCase()))
    this.#pinned = {
      id: randomUUID(),
      records: records.sort((a, b) => a.ts - b.ts),
      context: this.#pricingContext(),
      expires: this.#deps.now() + EXPORT_TTL,
      offsets: [0],
      timer: setTimeout(() => this.clearExport(), EXPORT_TTL).unref()
    }
    return this.#pinned
  }

  exportPage(page: number, exportId?: string): Promise<ExportPage> {
    return this.#enqueue(async () => {
      const pin = page === 0 ? this.#pinExport() : this.#pinned
      if (pin && pin.expires <= this.#deps.now()) this.clearExport()
      if (!pin || !this.#pinned || (page !== 0 && pin.id !== exportId) || !Number.isSafeInteger(page)) {
        throw new Error('invalid_params: Export expired or replaced. Prepare the export again.')
      }
      const start = pin.offsets[page]
      if (start === undefined) throw new Error('invalid_params: Unknown export page.')
      const answer: ExportPage = { exportId: pin.id, rows: [], total: pin.records.length, nextPage: page + 1 }
      let bytes = Buffer.byteLength(JSON.stringify(answer)) + 4
      for (let i = start; i < pin.records.length; i++) {
        const row = exportRow(pin.records[i]!, pin.context)
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1
        if (bytes > EXPORT_LIMIT) break
        answer.rows.push(row)
      }
      const end = start + answer.rows.length
      if (end === pin.records.length) {
        answer.nextPage = null
        this.clearExport()
      } else if (end === start) {
        this.clearExport()
        throw new Error('invalid_params: A single usage row exceeds the export page limit.')
      } else pin.offsets[page + 1] = end
      return answer
    })
  }

  /** Lets `deactivate` wait for an in-flight update before the worker stops. */
  idle(): Promise<void> {
    return this.#queue
  }
}
