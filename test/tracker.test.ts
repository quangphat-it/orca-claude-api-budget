import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetTracker, STATUS_ITEM_5H, STATUS_ITEM_7D, type StatusItemUpdate, type TrackerDeps } from '../src/worker/tracker.ts'
import { HOUR, T0, transcriptLine, usageBlock } from './helpers.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'budget-tracker-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

class MemoryStore {
  readonly data = new Map<string, unknown>()
  async get(key: string) {
    return (this.data.has(key) ? structuredClone(this.data.get(key)) : null) as never
  }
  async set(key: string, value: unknown) {
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string) {
    this.data.delete(key)
  }
  async keys() {
    return [...this.data.keys()]
  }
}

type Harness = { tracker: BudgetTracker; items: StatusItemUpdate[]; notes: { title: string; body: string }[]; clock: { now: number }; store: MemoryStore; transcript: string }

function harness(settings: Record<string, unknown> = {}, store = new MemoryStore()): Harness {
  const configDir = join(root, 'claude')
  const dir = join(configDir, 'projects', '-work-shop')
  mkdirSync(dir, { recursive: true })
  const transcript = join(dir, 'session-a.jsonl')
  const items: StatusItemUpdate[] = []
  const notes: { title: string; body: string }[] = []
  const clock = { now: T0 + 2 * HOUR + 26 * 60_000 }
  const deps: TrackerDeps = {
    storage: store,
    readSettings: async () => ({ claudeConfigDir: configDir, timeZone: 'UTC', ...settings }),
    updateStatusItem: async (update) => {
      items.push(update)
    },
    notify: async (title, body) => {
      notes.push({ title, body })
    },
    announce: () => {},
    log: () => {},
    now: () => clock.now,
    env: {}
  }
  return { tracker: new BudgetTracker(deps), items, notes, clock, store, transcript }
}

// $6.42 at Sonnet output pricing ($10/MTok) is 642,000 output tokens.
function spend(id: string, output: number, at = T0): string {
  return `${transcriptLine({ id, timestamp: new Date(at).toISOString(), usage: usageBlock({ input: 0, output }) })}\n`
}

function last(items: StatusItemUpdate[], id: string): StatusItemUpdate | undefined {
  return items.filter((item) => item.id === id).at(-1)
}

test('scans transcripts and shows the 5h and 7d items', async () => {
  const h = harness()
  writeFileSync(h.transcript, spend('msg_1', 600_000) + spend('msg_1', 642_000))
  await h.tracker.start()
  assert.equal(last(h.items, STATUS_ITEM_5H)?.text, '5h: ~$6.42/$15 · 43% · 2h34m')
  assert.equal(last(h.items, STATUS_ITEM_5H)?.tone, 'success')
  assert.equal(last(h.items, STATUS_ITEM_7D)?.text, '7d: ~$6.42')
})

test('new lines update the status bar; the countdown moves on tick without a scan', async () => {
  const h = harness()
  writeFileSync(h.transcript, spend('msg_1', 642_000))
  await h.tracker.start()
  appendFileSync(h.transcript, spend('msg_2', 858_000, T0 + HOUR))
  await h.tracker.scan()
  assert.equal(last(h.items, STATUS_ITEM_5H)?.text, '5h: ~$15.00/$15 · 100% · 2h34m')
  assert.equal(last(h.items, STATUS_ITEM_5H)?.tone, 'danger')
  h.clock.now += 60 * 60_000
  await h.tracker.tick()
  assert.match(last(h.items, STATUS_ITEM_5H)?.text ?? '', /· 1h34m$/)
})

test('threshold alerts fire once per window and survive a restart', async () => {
  const store = new MemoryStore()
  const h = harness({}, store)
  writeFileSync(h.transcript, spend('msg_1', 1_250_000))
  await h.tracker.start()
  assert.deepEqual(h.notes.map((note) => note.title), ['Claude API Budget: 80% of 5h session budget'])
  await h.tracker.scan()
  await h.tracker.tick()
  assert.equal(h.notes.length, 1)

  const restarted = harness({}, store)
  await restarted.tracker.start()
  assert.equal(restarted.notes.length, 0)
  assert.equal(last(restarted.items, STATUS_ITEM_5H)?.text, '5h: ~$12.50/$15 · 83% · 2h34m')
})

test('restart keeps the active window and does not double count replayed lines', async () => {
  const store = new MemoryStore()
  const first = harness({}, store)
  writeFileSync(first.transcript, spend('msg_1', 642_000))
  await first.tracker.start()
  store.data.delete('checkpoints')
  const second = harness({}, store)
  await second.tracker.start()
  assert.equal(last(second.items, STATUS_ITEM_5H)?.text, '5h: ~$6.42/$15 · 43% · 2h34m')
})

test('a corrupted shard is dropped and rebuilt from the transcripts', async () => {
  const store = new MemoryStore()
  const first = harness({}, store)
  writeFileSync(first.transcript, spend('msg_1', 642_000))
  await first.tracker.start()
  const shardKey = [...store.data.keys()].find((key) => key.startsWith('shard:'))
  assert.ok(shardKey)
  store.data.set(shardKey, { records: [{ broken: true }] })
  const second = harness({}, store)
  await second.tracker.start()
  assert.equal(last(second.items, STATUS_ITEM_5H)?.text, '5h: ~$6.42/$15 · 43% · 2h34m')
  const data = await second.tracker.dashboard()
  assert.ok(data.diagnostics.problems.some((problem) => problem.includes('unreadable')))
})

test('unknown models raise a warning and missing logs are reported', async () => {
  const h = harness()
  writeFileSync(h.transcript, transcriptLine({ id: 'msg_x', model: 'claude-mystery-1' }) + '\n')
  await h.tracker.start()
  assert.equal(last(h.items, STATUS_ITEM_5H)?.tone, 'warning')
  assert.match(last(h.items, STATUS_ITEM_5H)?.tooltip ?? '', /1 unknown-model/)

  const missing = harness({ claudeConfigDir: join(root, 'nowhere') })
  await missing.tracker.start()
  assert.match(last(missing.items, STATUS_ITEM_5H)?.tooltip ?? '', /Claude Code logs not found/)
})

test('align reset closes the local window; the next request opens a new one', async () => {
  const h = harness()
  writeFileSync(h.transcript, spend('msg_1', 642_000))
  await h.tracker.start()
  assert.match(await h.tracker.alignReset(), /Provider quotas are not affected/)
  assert.equal(last(h.items, STATUS_ITEM_5H)?.text, '5h: ~$0.00/$15 · waiting')
  appendFileSync(h.transcript, spend('msg_2', 100_000, h.clock.now))
  await h.tracker.scan()
  assert.equal(last(h.items, STATUS_ITEM_5H)?.text, '5h: ~$1.00/$15 · 7% · 5h00m')
})

test('custom pricing profile from the dashboard re-prices history', async () => {
  const h = harness({ pricingMode: 'custom' })
  writeFileSync(h.transcript, spend('msg_1', 1_000_000))
  await h.tracker.start()
  const problems = await h.tracker.saveConfig({
    thresholds: [80, 90, 100],
    aliases: {},
    excludedProjects: [],
    customProfile: { name: 'gateway', multiplier: 1, models: { 'claude-sonnet-5-5': { input: 1, output: 2, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 } } }
  })
  assert.deepEqual(problems, [])
  assert.equal(last(h.items, STATUS_ITEM_7D)?.text, '7d: ~$2.00')
})

test('export pages carry metadata only', async () => {
  const h = harness()
  writeFileSync(h.transcript, spend('msg_1', 10) + transcriptLine({ id: 'msg_u', model: 'claude-mystery-1' }) + '\n')
  await h.tracker.start()
  const page = await h.tracker.exportPage(0)
  assert.equal(page.total, 2)
  assert.equal(page.nextPage, null)
  assert.deepEqual(page.rows.map((row) => row.status).sort(), ['excluded', 'tracked'])
  assert.ok(!JSON.stringify(page).includes('SYNTHETIC CONTENT'))
})
