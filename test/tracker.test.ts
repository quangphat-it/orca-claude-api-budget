import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetTracker, STATUS_ITEM_5H, STATUS_ITEM_7D, type StatusItemUpdate, type TrackerDeps } from '../src/worker/tracker.ts'
import { DEFAULT_CONFIG } from '../src/core/settings.ts'
import { Repository, shardDay, StoreVersionError } from '../src/worker/store/repository.ts'
import { resolveSource } from '../src/worker/collector/transcript-scanner.ts'
import { makeRequest, HOUR, OrcaLimitedStore, ORCA_FILE_LIMIT, T0, transcriptLine, usageBlock } from './helpers.ts'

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

type TestStore = MemoryStore | OrcaLimitedStore
type Harness = { tracker: BudgetTracker; items: StatusItemUpdate[]; notes: { title: string; body: string }[]; clock: { now: number }; store: TestStore; transcript: string }

function harness(settings: Record<string, unknown> = {}, store: TestStore = new MemoryStore()): Harness {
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

function storedKey(store: TestStore, suffix: string): string {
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
  const history = h.store.data.get(key)
  h.store.data.set(shard, records)
  const restart = harness({ retentionDays: 31 }, h.store)
  restart.clock.now = h.clock.now
  await restart.tracker.start()
  assert.deepEqual(h.store.data.get(key), history)
  const days = (await loadStored(h.store)).history
  assert.equal(days['2026-12-20']?.requests, 1)
  assert.equal(days['2026-12-20']?.processedTokens, 10)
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
    const stored = await loadStored(h.store)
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

const DAY = 24 * HOUR

function profileIdOf(store: TestStore): string {
  const key = [...store.data.keys()].find((name) => /^p:.+:checkpoints$/.test(name))
  assert.ok(key)
  return key.slice(2, -':checkpoints'.length)
}

function loadStored(store: TestStore) {
  return new Repository(store, profileIdOf(store)).load()
}

function messageId(i: number): string {
  return 'msg_011Cha' + String(i).padStart(24, '0')
}

function storeProblems(problems: readonly string[]): string[] {
  return problems.filter((problem) => /storage|saving/i.test(problem))
}

/** Adds filler keys until the pretty-printed file is within `headroom` bytes of Orca's cap. */
function fillStore(store: OrcaLimitedStore, headroom: number): void {
  let index = 0
  while (store.fileBytes + 200_100 < ORCA_FILE_LIMIT - headroom) store.data.set(`filler-${index++}`, 'x'.repeat(200_000))
  store.data.set('filler-last', '')
  store.data.set('filler-last', 'x'.repeat(ORCA_FILE_LIMIT - headroom - store.fileBytes))
  assert.equal(store.fileBytes, ORCA_FILE_LIMIT - headroom)
}

test('a day larger than one Orca value is stored in chunks and survives a restart', async () => {
  const store = new OrcaLimitedStore()
  const h = harness({}, store)
  writeFileSync(h.transcript, Array.from({ length: 4000 }, (_, i) => spend(messageId(i), i + 1, T0 + i * 1000)).join(''))
  await h.tracker.start()
  assert.deepEqual((await h.tracker.dashboard()).diagnostics.problems, [])
  const dayKeys = [...store.data.keys()].filter((key) => key.includes(':shard:2026-12-20'))
  assert.ok(dayKeys.length > 1)
  for (const value of store.data.values()) assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 200 * 1024)
  const restarted = harness({}, store)
  await restarted.tracker.start()
  assert.equal((await restarted.tracker.exportPage(0)).total, 4000)
  assert.equal(last(restarted.items, STATUS_ITEM_7D)?.text, last(h.items, STATUS_ITEM_7D)?.text)
  restarted.clock.now += 92 * DAY
  await restarted.tracker.scan()
  assert.deepEqual([...store.data.keys()].filter((key) => key.includes(':shard:')), [])
})

test('usage beyond the storage budget folds the oldest days and never recounts them', async () => {
  const store = new OrcaLimitedStore()
  const h = harness({}, store)
  const lines: string[] = []
  for (let day = 0; day < 30; day++) {
    for (let i = 0; i < 150; i++) {
      const id = messageId(day * 1000 + i)
      lines.push(transcriptLine({ id, timestamp: new Date(T0 - day * DAY + i * 1000).toISOString(), sessionId: id + 's'.repeat(1000) }))
    }
  }
  writeFileSync(h.transcript, lines.join('\n') + '\n')
  await h.tracker.start()
  assert.deepEqual(storeProblems((await h.tracker.dashboard()).diagnostics.problems), [])
  assert.ok(store.fileBytes <= ORCA_FILE_LIMIT)
  const stored = await loadStored(store)
  const archived = Object.keys(stored.history)
  assert.ok(archived.length > 0)
  const liveFrom = new Date(h.clock.now - 7 * DAY).toISOString().slice(0, 10)
  assert.ok(archived.every((day) => day < liveFrom))
  const archivedRequests = Object.values(stored.history).reduce((sum, day) => sum + day.requests, 0)
  assert.equal(archivedRequests + stored.records.length, 4500)
  store.data.delete(storedKey(store, ':checkpoints'))
  const restarted = harness({}, store)
  await restarted.tracker.start()
  const again = await loadStored(store)
  assert.deepEqual(again.history, stored.history)
  assert.equal(again.records.length, stored.records.length)
})

test('a full storage does not stop tracking; the problem is shown and the write retried', async () => {
  const store = new OrcaLimitedStore()
  fillStore(store, 20)
  const h = harness({}, store)
  writeFileSync(h.transcript, spend('msg_1', 642_000))
  await h.tracker.start()
  assert.equal(last(h.items, STATUS_ITEM_5H)?.text, '5h: ~$6.42/$15 · 43% · 2h34m')
  assert.equal(storeProblems((await h.tracker.dashboard()).diagnostics.problems).length, 1)
  for (const key of [...store.data.keys()]) if (key.startsWith('filler-')) store.data.delete(key)
  await h.tracker.scan()
  assert.deepEqual(storeProblems((await h.tracker.dashboard()).diagnostics.problems), [])
  const restarted = harness({}, store)
  await restarted.tracker.start()
  assert.equal(last(restarted.items, STATUS_ITEM_5H)?.text, '5h: ~$6.42/$15 · 43% · 2h34m')
})

test('sparse usage over years stays under the storage key limit', async () => {
  const store = new OrcaLimitedStore()
  const h = harness({ retentionDays: 3650 }, store)
  writeFileSync(h.transcript, Array.from({ length: 1100 }, (_, i) => spend(messageId(i), 1, T0 - i * DAY)).join(''))
  await h.tracker.start()
  assert.deepEqual(storeProblems((await h.tracker.dashboard()).diagnostics.problems), [])
  assert.ok(store.data.size < 1024)
  const stored = await loadStored(store)
  assert.equal(Object.keys(stored.history).length + stored.records.length, 1100)
})

const ODD_RECORDS = [
  makeRequest({ key: 'x:msg_a', ts: T0 - 5 * HOUR }),
  makeRequest({ key: 'x:!msg', ts: T0 - 5 * HOUR, model: '', sessionId: '', project: 'a;b,c|d%e"f\\g\n\u754c~', usage: {} }),
  makeRequest({ key: 'other:msg_c', ts: T0 - 4 * HOUR, usage: { input: 0, webFetch: 7, thinking: 2 ** 60 } }),
  makeRequest({ key: 'x:msg_d', ts: T0 - 3 * HOUR, flags: { sidechain: true, fallbackCredit: true, iterations: false } }),
  makeRequest({ key: 'x:msg_e', ts: T0 - 2 * DAY, flags: { sidechain: false, fallbackCredit: false, iterations: true } }),
  ...[{ serviceTier: 'priority' }, { speed: '' }, { geo: 'eu,1' }].map((fields, i) => {
    const record = makeRequest({ key: `x:msg_f${i}`, ts: T0 - HOUR })
    Reflect.deleteProperty(record, 'serviceTier')
    Reflect.deleteProperty(record, 'speed')
    Reflect.deleteProperty(record, 'geo')
    return { ...record, ...fields }
  })
]

function byKey<T extends { key: string }>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => (a.key < b.key ? -1 : 1))
}

function seedVersion1(store: TestStore, prefix: string, records: readonly ReturnType<typeof makeRequest>[]): void {
  store.data.set('meta', { schemaVersion: 1 })
  for (const record of records) {
    const key = `${prefix}shard:${new Date(record.ts).toISOString().slice(0, 10)}`
    const shard = (store.data.get(key) ?? { v: 1, records: [] }) as { records: unknown[] }
    shard.records.push(record)
    store.data.set(key, shard)
  }
}

test('version 1 storage migrates losslessly to compact version 2', async () => {
  const store = new OrcaLimitedStore()
  seedVersion1(store, 'p:x:', ODD_RECORDS)
  const checkpoint = { offset: 10, size: 20, mtimeMs: 1766217600123.456, ino: '42', head: 'ab;c', headLength: 9 }
  const checkpoints = { profileId: 'x', files: { 'C:\\Users\\a;b\\s,1.jsonl': checkpoint } }
  const anchors = [{ start: T0, durationMs: 5 * HOUR }, { start: T0 + 6 * HOUR, durationMs: HOUR, closed: true as const }]
  const history = { '2026-01-01': { costNano: 1.5, requests: 2, processedTokens: 30 } }
  store.data.set('p:x:checkpoints', { v: 1, ...checkpoints })
  store.data.set('p:x:anchors', { v: 1, anchors })
  store.data.set('p:x:history', { v: 1, days: history })
  const repository = new Repository(store, 'x')
  const before = await repository.load()
  assert.deepEqual(before.problems, [])
  assert.ok(before.legacy.history)
  await repository.saveHistory(before.history)
  const shards = new Map(before.legacy.days.map((day) => [day, before.records.filter((record) => shardDay(record.ts) === day)]))
  await repository.saveBatch({ shards, anchors: before.anchors, notify: before.notify, checkpoints: before.checkpoints ?? checkpoints })
  assert.deepEqual(store.data.get('meta'), { schemaVersion: 2 })
  for (const [key, value] of store.data) if (!['meta', 'p:x:notify'].includes(key)) assert.equal(typeof value, 'string', key)
  const after = await new Repository(store, 'x').load()
  assert.deepEqual(byKey(after.records), byKey(ODD_RECORDS))
  assert.deepEqual(after.checkpoints, checkpoints)
  assert.deepEqual(after.anchors, anchors)
  assert.deepEqual(after.history, history)
  assert.deepEqual(after.problems, [])
})

test('a nearly full version 1 store migrates on start without a storage problem', async () => {
  const store = new OrcaLimitedStore()
  const probe = harness({}, store)
  const prefix = `p:${resolveSource(join(root, 'claude'), {}).profileId}:`
  const records = Array.from({ length: 6000 }, (_, i) =>
    makeRequest({ key: prefix.slice(2) + messageId(i), ts: probe.clock.now - Math.floor(i / 300) * DAY - i * 1000 }))
  seedVersion1(store, prefix, records)
  fillStore(store, 20)
  writeFileSync(probe.transcript, '')
  await probe.tracker.start()
  assert.deepEqual((await probe.tracker.dashboard()).diagnostics.problems, [])
  assert.ok(store.fileBytes < ORCA_FILE_LIMIT - 1_000_000)
  assert.ok([...store.data.values()].every((value) => typeof value === 'string' || !('records' in (value as object))))
  assert.equal((await probe.tracker.exportPage(0)).total, 6000)
})

test('storage written by a newer plugin is refused', async () => {
  const store = new MemoryStore()
  store.data.set('meta', { schemaVersion: 3 })
  await assert.rejects(new Repository(store, 'x').load(), StoreVersionError)
})
