import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel/dashboard.tsx'
import type { DashboardData, ExportPage } from '../src/protocol.ts'
import type { ExportRow } from '../src/core/export.ts'
import { HOUR, T0, makeRequest } from './helpers.ts'
import { FIXTURE_NOW, buildDashboard } from './panel-fixtures.ts'

const CAPABILITIES = ['storage:own', 'settings:own', 'notifications:show']

function hostFor(data: DashboardData, extra: Record<string, unknown> = {}) {
  return mockHost({ capabilities: CAPABILITIES, requests: { 'budget.dashboard': data, ...extra } })
}

type View = Awaited<ReturnType<typeof mount>>

function textOf(view: View): string {
  return JSON.stringify(view.tree())
}

// Asserting on a boolean keeps a failure short: the drawn tree is large.
function assertText(text: string, pattern: RegExp): void {
  assert.ok(pattern.test(text), `expected the panel to show ${pattern}`)
}

function assertShows(view: View, pattern: RegExp): void {
  assertText(textOf(view), pattern)
}

test('overview shows estimated amounts, an unclamped percentage and the over-budget callout', async () => {
  const view = await mount(panel, { host: hostFor(buildDashboard({ settings: { sessionBudgetUsd: 5 } })) })
  const text = textOf(view)
  assertText(text, /~\$\d/)
  assertText(text, /\(1[5-9]\d%\)/)
  assertText(view.summary().join("\n"), /Over budget/)
  assertText(text, /tracked Claude models only/)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('progress value is clamped even when the percentage is not', async () => {
  const view = await mount(panel, { host: hostFor(buildDashboard({ settings: { sessionBudgetUsd: 5 } })) })
  assert.ok(/"Progress","props":\{"label":"Budget used","value":100\}/.test(textOf(view)))
})

test('waiting session shows the empty state', async () => {
  const data = buildDashboard({ now: FIXTURE_NOW + 6 * HOUR })
  const view = await mount(panel, { host: hostFor(data) })
  assertText(view.summary().join("\n"), /No active session: the next tracked request starts one/)
})

test('unknown and incomplete requests produce a warning naming the models', async () => {
  const records = [
    makeRequest({ key: 'p:1', ts: T0, usage: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 } }),
    makeRequest({ key: 'p:2', ts: T0, model: 'claude-mystery-1', usage: { input: 5, output: 5 } }),
    makeRequest({ key: 'p:3', ts: T0, usage: { input: 1 } })
  ]
  const view = await mount(panel, { host: hostFor(buildDashboard({ records })) })
  const text = textOf(view)
  assertText(text, /NOT in these totals/)
  assertText(text, /claude-mystery-1 \(1\)/)
})

test('saving the config shows the problems the worker returns', async () => {
  const host = hostFor(buildDashboard(), { 'budget.config.save': () => ({ problems: ['thresholds: up to 10 whole percentages'] }) })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'settings')
  await view.press({ text: 'Save' })
  assertShows(view, /thresholds: up to 10 whole percentages/)
  assertText(view.summary().join("\n"), /Not saved/)
})

test('invalid JSON in the settings is reported and nothing is sent', async () => {
  const host = hostFor(buildDashboard(), { 'budget.config.save': () => ({ problems: [] }) })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'settings')
  await view.type({ label: 'Model aliases (JSON object, alias to model id)' }, '{ nope')
  await view.press({ text: 'Save' })
  assertShows(view, /aliases: invalid JSON/)
  assert.equal(host.callsOf('plugin.request').filter((call) => JSON.stringify(call).includes('config.save')).length, 0)
})

test('a valid config is saved and confirmed', async () => {
  const host = hostFor(buildDashboard(), { 'budget.config.save': () => ({ problems: [] }) })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'settings')
  await view.press({ text: 'Save' })
  assertShows(view, /Saved\./)
})

test('export prepares every page, then Save CSV calls files.saveAs on a fresh press', async () => {
  const row = { timestamp: '2026-12-20T08:00:00.000Z', status: 'tracked', model: 'claude-sonnet-5-5' } as ExportRow
  const pages: ExportPage[] = [
    { exportId: 'fixed', rows: [row], total: 2, nextPage: 1 },
    { exportId: 'fixed', rows: [row], total: 2, nextPage: null }
  ]
  const host = hostFor(buildDashboard(), { 'budget.export.page': ({ page, exportId }: { page: number; exportId?: string }) => {
    assert.equal(exportId, page ? 'fixed' : undefined)
    return pages[page]
  } })
  host.respond('files.saveAs', { status: 'saved' })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'export')
  await view.press({ text: 'Prepare export' })
  assertShows(view, /2 rows ready/)
  await view.press({ text: 'Save CSV' })
  const calls = host.callsOf('files.saveAs') as { params: unknown }[]
  assert.equal(calls.length, 1)
  assert.match(JSON.stringify(calls[0]), /claude-api-usage-\d{4}-\d{2}-\d{2}\.csv/)
  assertShows(view, /Save CSV: saved/)
  assert.deepEqual(view.refusals, [])
})

test('a failed dashboard request shows the error code and message', async () => {
  const host = mockHost({
    capabilities: CAPABILITIES,
    requests: { 'budget.dashboard': () => { throw hostError('timeout', 'worker did not answer') } }
  })
  const view = await mount(panel, { host })
  assertShows(view, /timeout: worker did not answer/)
})

test('the daily chart tab lists the last 30 days and switches unit', async () => {
  const view = await mount(panel, { host: hostFor(buildDashboard()) })
  await view.select({ role: 'tablist' }, 'daily')
  assertShows(view, /█/)
  await view.select({ label: 'Unit' }, 'tokens')
  assertShows(view, /\d\.\d\dM/)
  assert.deepEqual(view.warnings, [])
})

test('panel displays omitted models and iteration counts', async () => {
  const data = buildDashboard({ records: [makeRequest({ model: 'unknown' })] })
  Object.assign(data.snapshot.exclusions, { excludedModelsOmitted: 12 })
  Object.assign(data.diagnostics, { detectedModelsOmitted: 13, iterationRequests: 7 })
  const view = await mount(panel, { host: hostFor(data) })
  assertShows(view, /\+12 more/)
  await view.select({ role: 'tablist' }, 'diagnostics')
  assertShows(view, /\+13 more/)
  assertShows(view, /iteration/i)
})

test('configuration too large for a panel request stays local', async () => {
  const data = buildDashboard()
  data.config = { ...data.config, aliases: { key: '\u754c'.repeat(23000) } }
  const host = hostFor(data, { 'budget.config.save': () => ({ problems: [] }) })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'settings')
  await view.press({ text: 'Save' })
  assertShows(view, /64 KiB/)
  assert.equal(host.callsOf('plugin.request').filter((call) => JSON.stringify(call).includes('config.save')).length, 0)
})

test('preparing an expired export displays the worker error', async () => {
  const host = hostFor(buildDashboard(), { 'budget.export.page': () => { throw hostError('invalid_params', 'Export expired') } })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'export')
  await view.press({ text: 'Prepare export' })
  assertShows(view, /Export expired/)
})
