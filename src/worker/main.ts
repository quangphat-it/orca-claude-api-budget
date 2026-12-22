// Worker entry. Orca starts it when the plugin is enabled (it has status bar items) and keeps
// it running, so tracking continues with the dashboard closed. Reads Claude Code transcripts
// with node:fs; this is why the plugin needs the trusted-worker profile.
import { watch, type FSWatcher } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import '../protocol.ts'
import { fiveHourText, weeklyText } from '../core/format/status-bar-view.ts'
import type { StatusBarMode } from '../core/settings.ts'
import { BudgetTracker, type StatusItemUpdate } from './tracker.ts'

const TICK_MS = 30_000
const WATCH_DEBOUNCE_MS = 1_000
const MODES: readonly StatusBarMode[] = ['detailed', 'compact', 'remaining']

type Disposable = { dispose(): void }

class Runtime {
  readonly tracker: BudgetTracker
  readonly #orca: OrcaWorkerApi
  readonly #disposables: Disposable[] = []
  #pollTimer: ReturnType<typeof setInterval> | null = null
  #tickTimer: ReturnType<typeof setInterval> | null = null
  #watcher: FSWatcher | null = null
  #watchedDir = ''
  #debounce: ReturnType<typeof setTimeout> | null = null
  #stopped = false

  constructor(orca: OrcaWorkerApi) {
    this.#orca = orca
    this.tracker = new BudgetTracker({
      storage: orca.storage,
      readSettings: () => orca.settings.get(),
      updateStatusItem: (update) => this.#updateStatusItem(update),
      notify: async (title, body) => {
        await orca.host.call('notifications.show', { title, body })
      },
      announce: (generatedAt) => orca.panels.post('budget.changed', { generatedAt }),
      log: (message) => orca.log(message),
      now: () => Date.now(),
      env: process.env
    })
  }

  async #updateStatusItem(update: StatusItemUpdate): Promise<void> {
    const { id, text, tone, icon, tooltip, visible } = update
    await this.#orca.host.call('statusBar.update', { id, text, tone, icon, tooltip, visible })
  }

  async start(): Promise<void> {
    this.#registerHandlers()
    await this.tracker.start()
    this.#schedule()
    this.#tickTimer = setInterval(() => void this.tracker.tick(), TICK_MS)
  }

  #registerHandlers(): void {
    const orca = this.#orca
    const tracker = this.tracker
    this.#disposables.push(
      orca.settings.onDidChange(() => {
        void tracker.reloadSettings().then(() => this.#schedule())
      }),
      orca.storage.onDidChange(({ key }) => {
        if (key === 'config') void tracker.reloadConfig()
      }),
      orca.panels.handle('budget.dashboard', () => tracker.dashboard()),
      orca.panels.handle('budget.refresh', async () => {
        await tracker.scan()
        return { ok: true as const }
      }),
      orca.panels.handle('budget.rebuild', async () => ({ ok: true as const, records: await tracker.rebuild() })),
      orca.panels.handle('budget.alignReset', async () => ({ message: await tracker.alignReset() })),
      orca.panels.handle('budget.config.save', async ({ config }) => ({ problems: await tracker.saveConfig(config) })),
      orca.panels.handle('budget.export.page', ({ page, exportId }) => tracker.exportPage(page, exportId))
    )
    this.#registerCommands()
  }

  #registerCommands(): void {
    const orca = this.#orca
    const tracker = this.tracker
    const register = (id: string, handler: () => Promise<string>): void => {
      this.#disposables.push(orca.commands.register(id, handler))
    }
    register('openDashboard', async () => {
      const summary = this.#summary()
      await orca.host.call('notifications.show', { title: 'Claude API Budget', body: `${summary}\nOpen the dashboard from the Orca sidebar.` })
      return summary
    })
    register('refresh', async () => {
      await tracker.scan()
      return `Usage refreshed. ${this.#summary()}`
    })
    register('openSettings', async () =>
      'Settings → Plugins → Claude API Budget for budgets and display; the dashboard Settings tab for thresholds, aliases and custom pricing.'
    )
    register('cycleStatusBarMode', async () => {
      const next = MODES[(MODES.indexOf(tracker.settings.statusBarMode) + 1) % MODES.length] ?? 'detailed'
      await orca.settings.set('statusBarMode', next)
      return `Status bar mode: ${next}`
    })
    register('rebuildHistory', async () => `Rebuilt from the transcripts still on disk: ${await tracker.rebuild()} requests.`)
    register('exportUsage', async () => 'Open the dashboard from the Orca sidebar, then Export → Prepare → Save (Orca only saves files from a panel button).')
    register('alignReset', () => tracker.alignReset())
  }

  #summary(): string {
    const snapshot = this.tracker.snapshot()
    return `${fiveHourText(snapshot, this.tracker.settings)} | ${weeklyText(snapshot)}`
  }

  /** (Re)starts polling and the file watcher after start or a settings change. */
  #schedule(): void {
    // A settings reload that finishes after stop() must not start timers again.
    if (this.#stopped) return
    if (this.#pollTimer) clearInterval(this.#pollTimer)
    this.#pollTimer = setInterval(() => {
      this.#ensureWatcher()
      void this.tracker.scan()
    }, this.tracker.settings.pollIntervalSeconds * 1000)
    this.#ensureWatcher()
  }

  #ensureWatcher(): void {
    const directory = this.tracker.projectsDir
    if (this.#watcher && this.#watchedDir === directory) return
    this.#closeWatcher()
    if (!this.tracker.settings.trackingEnabled) return
    try {
      this.#watcher = watch(directory, { recursive: true, persistent: false }, (_event, name) => {
        if (name === null || String(name).endsWith('.jsonl')) this.#scanSoon()
      })
      this.#watchedDir = directory
      // Some file systems cannot be watched; polling keeps working without it.
      this.#watcher.on('error', () => this.#closeWatcher())
    } catch {
      this.#watcher = null
    }
  }

  #scanSoon(): void {
    if (this.#stopped) return
    if (this.#debounce) clearTimeout(this.#debounce)
    this.#debounce = setTimeout(() => void this.tracker.scan(), WATCH_DEBOUNCE_MS)
  }

  #closeWatcher(): void {
    this.#watcher?.close()
    this.#watcher = null
    this.#watchedDir = ''
  }

  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#pollTimer) clearInterval(this.#pollTimer)
    if (this.#tickTimer) clearInterval(this.#tickTimer)
    if (this.#debounce) clearTimeout(this.#debounce)
    this.#closeWatcher()
    for (const disposable of this.#disposables.splice(0)) disposable.dispose()
    await this.tracker.idle()
    this.tracker.clearExport()
    // Work queued before stop may have re-armed the poll timer; clear it once it has settled.
    if (this.#pollTimer) clearInterval(this.#pollTimer)
  }
}

let runtime: Runtime | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  runtime = new Runtime(orca)
  await runtime.start()
}

export async function deactivate(): Promise<void> {
  await runtime?.stop()
  runtime = null
}
