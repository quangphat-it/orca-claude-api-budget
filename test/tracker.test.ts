import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetTracker, STATUS_ITEM_5H, STATUS_ITEM_7D, type StatusItemUpdate, type TrackerDeps } from '../src/worker/tracker.ts'
import { DEFAULT_CONFIG } from '../src/core/settings.ts'
import { Repository } from '../src/worker/store/repository.ts'
import { makeRequest, HOUR, T0, transcriptLine, usageBlock } from './helpers.ts'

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
  store.data.delete(storedKey(store, ':checkpoints'))
  const second = harness({}, store)
  await second.tracker.start()
  assert.equal(last(second.items, STATUS_ITEM_5H)?.text, '5h: ~$6.42/$15 · 43% · 2h34m')
})

test('a corrupted shard is dropped and rebuilt from the transcripts', async () => {
  const store = new MemoryStore()
  const first = harness({}, store)
  writeFileSync(first.transcript, spend('msg_1', 642_000))
  await first.tracker.start()
  const shardKey = [...store.data.keys()].find((key) => key.includes(':shard:'))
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
  appendFileSync(h.transcript, spend('msg_2', 100_000, h.clock.now + 1))
  h.clock.now += 1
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

function storedKey(store: MemoryStore, suffix: string): string {
  const key = [...store.data.keys()].find((item) => item.endsWith(suffix))
  assert.ok(key)
  return key
}

test('switching profiles isolates usage and drops legacy keys', async () => {
  const settings = { claudeConfigDir: join(root, 'claude') }
  const h = harness(settings)
  for (const key of ['anchors', 'notify', 'history', 'checkpoints', 'shard:old']) h.store.data.set(key, {})
  writeFileSync(h.transcript, spend('a', 100))
  await h.tracker.start()
  settings.claudeConfigDir = join(root, 'second')
  await h.tracker.reloadSettings()
  assert.equal((await h.tracker.exportPage(0)).total, 0)
  assert.ok([...h.store.data.keys()].every((key) => key === 'meta' || key.startsWith('p:')))
  settings.claudeConfigDir = join(root, 'claude')
  writeFileSync(h.transcript, '')
  await h.tracker.reloadSettings()
  assert.equal((await h.tracker.exportPage(0)).total, 1)
})

test('archive replay replaces totals and respects project exclusions and cache TTL', async () => {
  const h = harness({ retentionDays: 31 })
  const usage = usageBlock({ input: 1, output: 2, cache5m: 3, cache1h: 4 })
  Reflect.deleteProperty(usage, 'cache_creation_input_tokens')
  writeFileSync(h.transcript, transcriptLine({ id: 'a', usage }) + '\n' + spend('b', 20).replace('project-a', 'skip'))
  h.store.data.set('config', { ...DEFAULT_CONFIG, excludedProjects: ['SKIP'] })
  await h.tracker.start()
  const shard = storedKey(h.store, 'shard:2026-12-20')
  const records = h.store.data.get(shard)
  h.clock.now += 32 * 24 * HOUR
  await h.tracker.scan()
  const key = storedKey(h.store, 'history')
  const history = h.store.data.get(key) as { days: Record<string, { requests: number; processedTokens: number }> }
  h.store.data.set(shard, records)
  const restart = harness({ retentionDays: 31 }, h.store)
  restart.clock.now = h.clock.now
  await restart.tracker.start()
  assert.deepEqual(h.store.data.get(key), history)
  assert.equal(history.days['2026-12-20']?.requests, 1)
  assert.equal(history.days['2026-12-20']?.processedTokens, 10)
})

test('storage rejects malformed records checkpoints and anchors', async () => {
  const store = new MemoryStore()
  const bad = [{ ts: 9e15 }, { usage: { input: -1 } }, { flags: {} }, { geo: 1 }, { usage: { output: 1.2 } }]
  for (const [i, fields] of bad.entries()) {
    store.data.set('p:x:shard:' + i, { records: [{ ...makeRequest({}), ...fields }] })
  }
  store.data.set('p:x:anchors', { anchors: [{ start: 1, durationMs: 0 }] })
  store.data.set('p:x:checkpoints', { profileId: 'x', files: { broken: null } })
  const data = await new Repository(store, 'x').load()
  assert.equal(data.records.length, 0)
  assert.deepEqual(data.anchors, [])
  assert.ok(data.problems.length >= 7)
})

for (const action of ['saveConfig', 'reloadConfig', 'reloadSettings'] as const) {
  test(action + ' persists new or resized anchors', async () => {
    const settings = { sessionHours: 5 }
    const h = harness(settings)
    writeFileSync(h.transcript, spend('a', 20).replace('claude-sonnet-5-5', action === 'reloadSettings' ? 'claude-sonnet-5-5' : 'gateway'))
    await h.tracker.start()
    const config = { ...DEFAULT_CONFIG, aliases: { gateway: 'claude-sonnet-5-5' } }
    if (action === 'saveConfig') await h.tracker.saveConfig(config)
    else {
      h.store.data.set('config', config)
      settings.sessionHours = 6
      await h.tracker[action]()
    }
    const stored = h.store.data.get(storedKey(h.store, 'anchors')) as { anchors: { durationMs: number }[] }
    assert.equal(stored.anchors[0]?.durationMs, (action === 'reloadSettings' ? 6 : 5) * HOUR)
  })
}

test('exports omit excluded projects regardless of case', async () => {
  const h = harness()
  writeFileSync(h.transcript, spend('a', 1))
  await h.tracker.start()
  await h.tracker.saveConfig({ ...DEFAULT_CONFIG, excludedProjects: ['PROJECT-A'] })
  assert.equal((await h.tracker.exportPage(0)).total, 0)
})

test('retains the full horizon day on rebuild', async () => {
  const h = harness({ retentionDays: 31 })
  writeFileSync(h.transcript, spend('a', 1, T0 - 31 * 24 * HOUR))
  await h.tracker.start()
  assert.equal(await h.tracker.rebuild(), 1)
})

test('export pages fit byte limit and pin a stable snapshot until completion or expiry', async () => {
  const h = harness()
  writeFileSync(h.transcript, Array.from({ length: 1300 }, (_, i) =>
    spend(String(i), i).replace('project-a', '\u754c'.repeat(200))).join(''))
  await h.tracker.start()
  const first = await h.tracker.exportPage(0)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 900 * 1024)
  assert.equal(first.nextPage, 1)
  appendFileSync(h.transcript, spend('earlier', 0, T0 - HOUR))
  await h.tracker.scan()
  const last = await h.tracker.exportPage(1, first.exportId)
  assert.equal(last.total, 1300)
  assert.equal(last.rows[0]?.outputTokens, first.rows.length)
  await assert.rejects(h.tracker.exportPage(1, first.exportId), /invalid_params/)
  const next = await h.tracker.exportPage(0)
  h.clock.now += HOUR
  await assert.rejects(h.tracker.exportPage(1, next.exportId), /invalid_params/)
})

test('unknown export id is rejected', async () => {
  await assert.rejects(harness().tracker.exportPage(1, 'unknown'), /invalid_params/)
})

test('diagnostics counts iteration requests', async () => {
  const h = harness()
  writeFileSync(h.transcript, transcriptLine({ id: 'a', usage: { ...usageBlock({}), iterations: [{}] } }) + '\n')
  await h.tracker.start()
  assert.equal((await h.tracker.dashboard()).diagnostics.iterationRequests, 1)
})

test('rejects false closed flags on anchors', async () => {
  const store = new MemoryStore()
  store.data.set('p:x:anchors', { anchors: [{ start: T0, durationMs: 1, closed: false }] })
  const data = await new Repository(store, 'x').load()
  assert.ok(data.problems.length)
  assert.deepEqual(data.anchors, [])
})

test('oversized dashboard data never crosses the panel bridge', async () => {
  const h = harness()
  h.store.data.set('config', { ...DEFAULT_CONFIG, excludedProjects: ['a'.repeat(1024 * 1024)] })
  await h.tracker.start()
  await assert.rejects(h.tracker.dashboard(), /too large/)
})

test('oversized single export row fails instead of crossing the bridge', async () => {
  const h = harness()
  writeFileSync(h.transcript, spend('a', 1).replace('project-a', 'a'.repeat(921600)))
  await h.tracker.start()
  await assert.rejects(h.tracker.exportPage(0), /single usage row/)
})

test('corrupt anchors do not erase valid closed windows or healthy checkpoints', async () => {
  const store = new MemoryStore()
  const closed = { start: T0, durationMs: 1, closed: true }
  const checkpoint = { offset: 1, size: 1, mtimeMs: 1, headLength: 1, ino: '1', head: 'hash' }
  store.data.set('p:x:anchors', { anchors: [closed, { ...closed, closed: false }] })
  store.data.set('p:x:checkpoints', { profileId: 'x', files: { good: checkpoint, bad: null } })
  const result = await new Repository(store, 'x').load()
  assert.deepEqual(result.anchors, [closed])
  assert.deepEqual(result.checkpoints?.files, { good: checkpoint })
  assert.equal(result.problems.length, 2)
})

test('twenty thousand distinct models fit in a dashboard response', async () => {
  const h = harness()
  const line = spend('placeholder', 1)
  writeFileSync(h.transcript, Array.from({ length: 20_000 }, (_, i) =>
    line.replaceAll('placeholder', String(i)).replace('claude-sonnet-5-5', 'unknown-gateway-model-version-' + i)).join(''))
  await h.tracker.start()
  const data = await h.tracker.dashboard()
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 1024 * 1024)
  assert.equal(data.diagnostics.detectedModelsOmitted, 19_950)
  assert.equal(data.snapshot.exclusions.excludedModelsOmitted, 19_980)
})
