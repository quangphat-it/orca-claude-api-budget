// Runs the real worker entry over Orca's mock host: registration, status bar calls, commands
// and panel handlers. Mocked host; not a live Orca installation.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import * as main from '../src/worker/main.ts'
import { transcriptLine, usageBlock } from './helpers.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'budget-worker-'))
  const dir = join(root, 'claude', 'projects', '-work-shop')
  mkdirSync(dir, { recursive: true })
  const recent = new Date(Date.now() - 60_000).toISOString()
  writeFileSync(join(dir, 's.jsonl'), `${transcriptLine({ id: 'msg_1', timestamp: recent, usage: usageBlock({ input: 0, output: 642_000 }) })}\n`)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const COMMANDS = ['openDashboard', 'refresh', 'openSettings', 'cycleStatusBarMode', 'rebuildHistory', 'exportUsage', 'alignReset']

async function withWorker(run: (mountedWorker: Awaited<ReturnType<typeof mounted>>) => Promise<void>): Promise<void> {
  const mountedWorker = await mounted()
  try {
    await run(mountedWorker)
  } finally {
    await mountedWorker.worker.deactivate()
  }
}

async function mounted() {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'notifications:show'],
    settings: { claudeConfigDir: join(root, 'claude'), timeZone: 'UTC' }
  })
  const worker = await mountWorker(main, { host, commands: COMMANDS })
  return { host, worker }
}

test('activate scans and updates both status bar items without a panel', () =>
  withWorker(async ({ host, worker }) => {
  const updates = host.callsOf('statusBar.update') as { id: string; text: string }[]
  assert.match(updates.find((update) => update.id === 'budget-5h')?.text ?? '', /^5h: ~\$6\.42\/\$15 · 43% · 4h5\dm$/)
  assert.equal(updates.find((update) => update.id === 'budget-7d')?.text, '7d: ~$6.42')
  assert.deepEqual(worker.refusals, [])
  }))

test('status bar command shows a summary; mode command cycles the setting', () =>
  withWorker(async ({ host, worker }) => {
  const summary = await worker.command('openDashboard')
  assert.match(String(summary), /5h: ~\$6\.42\/\$15 · 43%/)
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.equal(await worker.command('cycleStatusBarMode'), 'Status bar mode: compact')
  assert.equal(host.data().settings.statusBarMode, 'compact')
  assert.deepEqual(worker.refusals, [])
  }))

test('panel handlers answer the dashboard, export and config requests', () =>
  withWorker(async ({ worker }) => {
  const data = await worker.request('budget.dashboard', {})
  assert.equal(data.snapshot.window.requests, 1)
  assert.equal(data.diagnostics.source.status, 'ok')
  const page = await worker.request('budget.export.page', { page: 0 })
  assert.equal(page.total, 1)
  const saved = await worker.request('budget.config.save', {
    config: { thresholds: [50], aliases: {}, excludedProjects: [], customProfile: null }
  })
  assert.deepEqual(saved.problems, [])
  const bad = await worker.request('budget.config.save', {
    config: { thresholds: [0], aliases: {}, excludedProjects: [], customProfile: null }
  })
  assert.equal(bad.problems.length, 1)
  assert.deepEqual(worker.refusals, [])
  }))
