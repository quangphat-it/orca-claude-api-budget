import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAppendedLines, type FileCheckpoint } from '../src/worker/collector/tail-reader.ts'
import { resolveSource, scanTranscripts, type TranscriptSource } from '../src/worker/collector/transcript-scanner.ts'
import { RequestIndex } from '../src/core/usage/request-merge.ts'
import type { ParseOutcome } from '../src/core/usage/transcript-record.ts'
import { DEFAULT_PRICING_CONTEXT, priceRequest } from '../src/core/pricing/pricing-engine.ts'
import { transcriptLine, usageBlock } from './helpers.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'budget-collector-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

async function tail(path: string, previous?: FileCheckpoint): Promise<{ lines: string[]; checkpoint: FileCheckpoint; restarted: boolean }> {
  const lines: string[] = []
  const result = await readAppendedLines(path, previous, (line) => lines.push(line))
  return { lines, checkpoint: result.checkpoint, restarted: result.restarted }
}

test('reads only complete lines and resumes after a partial write', async () => {
  const path = join(root, 'a.jsonl')
  writeFileSync(path, 'one\ntwo\nthr')
  const first = await tail(path)
  assert.deepEqual(first.lines, ['one', 'two'])
  appendFileSync(path, 'ee\r\nfour\n')
  const second = await tail(path, first.checkpoint)
  assert.deepEqual(second.lines, ['three', 'four'])
  const third = await tail(path, second.checkpoint)
  assert.deepEqual(third.lines, [])
})

test('re-reads from the start after truncation', async () => {
  const path = join(root, 'a.jsonl')
  writeFileSync(path, 'one\ntwo\n')
  const first = await tail(path)
  truncateSync(path, 0)
  appendFileSync(path, 'new\n')
  const second = await tail(path, first.checkpoint)
  assert.equal(second.restarted, true)
  assert.deepEqual(second.lines, ['new'])
})

test('re-reads from the start when the file is replaced by rotation', async () => {
  const path = join(root, 'a.jsonl')
  writeFileSync(path, 'old-1\nold-2\n')
  const first = await tail(path)
  renameSync(path, join(root, 'a.jsonl.1'))
  writeFileSync(path, 'fresh-1\nfresh-2\nfresh-3\n')
  const second = await tail(path, first.checkpoint)
  assert.equal(second.restarted, true)
  assert.deepEqual(second.lines, ['fresh-1', 'fresh-2', 'fresh-3'])
})

test('handles lines larger than one read chunk', async () => {
  const path = join(root, 'big.jsonl')
  const big = 'x'.repeat(1024 * 1024 + 17)
  writeFileSync(path, `${big}\nsmall\n`)
  const result = await tail(path)
  assert.deepEqual(result.lines.map((line) => line.length), [big.length, 5])
})

function writeProfile(): TranscriptSource {
  const projects = join(root, 'claude', 'projects')
  const parent = join(projects, '-work-project-a')
  const fork = join(projects, '-work-project-b')
  mkdirSync(join(parent, 'session-a', 'subagents'), { recursive: true })
  mkdirSync(fork, { recursive: true })
  const stream = (id: string, outputs: number[], extra: Partial<Parameters<typeof transcriptLine>[0]> = {}) =>
    outputs.map((output) => transcriptLine({ id, usage: usageBlock({ input: 100, output, cache5m: 50 }), ...extra }))
  writeFileSync(
    join(parent, 'session-a.jsonl'),
    [
      ...stream('msg_A', [1, 1, 40]),
      ...stream('msg_B', [10, 10]),
      transcriptLine({ id: 'msg_E', model: '<synthetic>' }),
      transcriptLine({ id: 'msg_U', model: 'claude-unknown-9' }),
      '{"type":"assistant","usage":{broken',
      ''
    ].join('\n')
  )
  writeFileSync(
    join(fork, 'session-b.jsonl'),
    [...stream('msg_A', [40], { sessionId: 'session-b' }), ...stream('msg_C', [20], { sessionId: 'session-b' }), ''].join('\n')
  )
  writeFileSync(
    join(parent, 'session-a', 'subagents', 'agent-1.jsonl'),
    [...stream('msg_S', [5, 7], { isSidechain: true }), ''].join('\n')
  )
  return resolveSource(join(root, 'claude'), {})
}

test('global dedup across repeated lines, forks and subagents', async () => {
  const source = writeProfile()
  const index = new RequestIndex()
  const skips: string[] = []
  const onOutcome = (outcome: ParseOutcome) => {
    if (outcome.kind === 'request') index.upsert(outcome.record)
    else if (outcome.reason !== 'not-usage') skips.push(outcome.reason)
  }
  const checkpoints = new Map<string, FileCheckpoint>()
  const report = await scanTranscripts(source, checkpoints, onOutcome)
  assert.equal(report.status, 'ok')
  assert.equal(report.filesSeen, 3)
  assert.deepEqual(skips.sort(), ['malformed', 'synthetic'])
  const keys = [...index.values()].map((record) => record.key.split(':')[1]).sort()
  assert.deepEqual(keys, ['msg_A', 'msg_B', 'msg_C', 'msg_S', 'msg_U'])
  assert.equal(index.get(`${source.profileId}:msg_A`)?.usage.output, 40)
  assert.equal(index.get(`${source.profileId}:msg_S`)?.flags.sidechain, true)

  let total = 0
  for (const record of index.values()) {
    const priced = priceRequest(record, DEFAULT_PRICING_CONTEXT)
    if (priced.status === 'priced') total += priced.costNano
  }
  // Four sonnet requests, each 100 input + 50 cache write; outputs 40 + 10 + 20 + 7.
  assert.equal(total, 4 * (100 * 2000 + 50 * 2500) + (40 + 10 + 20 + 7) * 10_000)

  const again = await scanTranscripts(source, checkpoints, onOutcome)
  assert.equal(again.linesRead, 0)
  assert.equal(index.size, 5)
})

test('replaying every line after a lost checkpoint changes nothing', async () => {
  const source = writeProfile()
  const index = new RequestIndex()
  const upsert = (outcome: ParseOutcome) => {
    if (outcome.kind === 'request') index.upsert(outcome.record)
  }
  await scanTranscripts(source, new Map(), upsert)
  const before = JSON.stringify([...index.values()])
  await scanTranscripts(source, new Map(), upsert)
  assert.equal(JSON.stringify([...index.values()]), before)
})

test('reports a missing projects folder and forgets deleted files', async () => {
  const missing = await scanTranscripts(resolveSource(join(root, 'nope'), {}), new Map(), () => {})
  assert.equal(missing.status, 'not-found')
  const source = writeProfile()
  const checkpoints = new Map<string, FileCheckpoint>()
  await scanTranscripts(source, checkpoints, () => {})
  const removed = [...checkpoints.keys()].find((path) => path.endsWith('session-b.jsonl'))
  assert.ok(removed)
  unlinkSync(removed)
  await scanTranscripts(source, checkpoints, () => {})
  assert.equal(checkpoints.has(removed), false)
})

test('resolveSource prefers the setting, then CLAUDE_CONFIG_DIR', () => {
  assert.equal(resolveSource(join(root, 'x'), { CLAUDE_CONFIG_DIR: join(root, 'y') }).projectsDir, join(root, 'x', 'projects'))
  assert.equal(resolveSource('  ', { CLAUDE_CONFIG_DIR: join(root, 'y') }).projectsDir, join(root, 'y', 'projects'))
})

test('resolveSource expands leading tilde in setting and CLAUDE_CONFIG_DIR', () => {
  const home = homedir()
  assert.equal(resolveSource('~', {}).projectsDir, join(home, 'projects'))
  assert.equal(resolveSource('~/.claude', {}).projectsDir, join(home, '.claude', 'projects'))
  assert.equal(resolveSource('~\\.claude-alt', {}).projectsDir, join(home, '.claude-alt', 'projects'))
  assert.equal(resolveSource('', { CLAUDE_CONFIG_DIR: '~/.claude-env' }).projectsDir, join(home, '.claude-env', 'projects'))
})

test('scanTranscripts continues past unreadable subdirectories while keeping root errors fatal', async () => {
  const projects = join(root, 'claude-sub', 'projects')
  const blocked = join(projects, 'a-blocked')
  const readable = join(projects, 'z-readable')
  mkdirSync(blocked, { recursive: true })
  mkdirSync(readable, { recursive: true })
  writeFileSync(join(readable, 'session.jsonl'), `${transcriptLine({ id: 'msg_ok' })}\n`)
  const user = process.env.USERNAME
  if (process.platform === 'win32' && user) {
    execFileSync('icacls', [blocked, '/deny', `${user}:(R)`])
  } else {
    chmodSync(blocked, 0o000)
  }
  try {
    const seen: string[] = []
    const report = await scanTranscripts(resolveSource(join(root, 'claude-sub'), {}), new Map(), (outcome) => {
      if (outcome.kind === 'request') seen.push(outcome.record.key)
    })
    assert.equal(report.status, 'ok')
    assert.equal(report.filesSeen, 1)
    assert.equal(seen.length, 1)
    assert.equal(report.errors.length, 1)
    assert.match(report.errors[0] ?? '', /EACCES|EPERM/)
  } finally {
    if (process.platform === 'win32' && user) {
      execFileSync('icacls', [blocked, '/remove:d', user])
    } else {
      chmodSync(blocked, 0o755)
    }
  }
})
