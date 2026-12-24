// Profile data is isolated so changing Claude folders cannot mix spend or alerts.
// Commit checkpoints last so an interrupted write replays the missing lines.
// Orca caps one value at 256 KiB and the pretty-printed file at 5 MiB, so values are compact
// text (see codec.ts) split into chunks that stay well under the per-value cap.
import type { JsonValue, StorageApi } from 'orca'
import type { RequestRecord } from '../../core/usage/request.ts'
import type { SessionAnchor } from '../../core/budget/windows.ts'
import { parseNotifyState, type NotifyState } from '../../core/budget/thresholds.ts'
import type { FileCheckpoint } from '../collector/tail-reader.ts'
import {
  CorruptValueError, decodeAnchors, decodeCheckpoints, decodeHistory, decodeRecordChunk, encodeAnchors, encodeCheckpoints,
  encodeHistory, encodeRecordChunks, jsonBytes, packEntries, unpackEntries, type ArchivedDay, type StoredCheckpoints
} from './codec.ts'

export type { ArchivedDay } from './codec.ts'

export const SCHEMA_VERSION = 2
const SHARD_PREFIX = 'shard:'
/** Room under Orca's 262 144-byte value limit, so a chunk never fails on its own size. */
const CHUNK_LIMIT = 200 * 1024
const DAY_KEY = /^shard:(\d{4}-\d{2}-\d{2})(?::([1-9]\d*))?$/
const BLOB_HEADER = /^([0-9a-z]+)\.([0-9a-z]+)\|/
const USAGE_KEYS = new Set(['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h', 'thinking', 'webSearch', 'webFetch'])

export type KeyValueStore = Pick<StorageApi, 'get' | 'set' | 'delete' | 'keys'>

// Stored shapes are plain JSON by construction; this is the one place they are widened.
function json(value: unknown): JsonValue {
  return value as JsonValue
}

/** What one day of raw records costs in Orca's pretty-printed storage file. */
export type DayFootprint = { bytes: number; keys: number }

export type StoredState = {
  records: RequestRecord[]
  checkpoints: StoredCheckpoints | null
  anchors: SessionAnchor[]
  notify: NotifyState
  history: Record<string, ArchivedDay>
  /** Sanitized notes about data that had to be dropped. */
  problems: string[]
  /** Data still in schema 1; the caller rewrites it with its next batch. */
  legacy: { days: string[]; history: boolean }
}

export class StoreVersionError extends Error {
  constructor(found: number) {
    super(`storage schema ${found} is newer than this plugin supports (${SCHEMA_VERSION}); update the plugin`)
    this.name = 'StoreVersionError'
  }
}

export function shardDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRecord(value: unknown): value is RequestRecord {
  return (
    isObject(value) &&
    typeof value.key === 'string' &&
    Number.isSafeInteger(value.ts) && Math.abs(value.ts as number) <= 8.64e15 &&
    typeof value.model === 'string' &&
    typeof value.sessionId === 'string' &&
    typeof value.project === 'string' &&
    isObject(value.usage) &&
    Object.entries(value.usage).every(([name, count]) => USAGE_KEYS.has(name) && Number.isInteger(count) && (count as number) >= 0) &&
    [value.geo, value.speed, value.serviceTier].every((field) => field === undefined || typeof field === 'string') &&
    isObject(value.flags) &&
    typeof value.flags.sidechain === 'boolean' &&
    typeof value.flags.fallbackCredit === 'boolean' &&
    (value.flags.iterations === undefined || typeof value.flags.iterations === 'boolean')
  )
}

function isCheckpoint(value: unknown): value is FileCheckpoint {
  if (!isObject(value) || typeof value.ino !== 'string' || typeof value.head !== 'string') return false
  return [value.offset, value.size, value.mtimeMs, value.headLength].every(
    (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0
  )
}

function isArchivedDay(value: unknown): value is ArchivedDay {
  return isObject(value) && [value.costNano, value.requests, value.processedTokens].every((n) => typeof n === 'number' && Number.isFinite(n))
}

function prettyEntryBytes(key: string, value: string): number {
  // `  "key": "value",\n` in the file Orca writes with JSON.stringify(all, null, 2).
  return jsonBytes(key) + jsonBytes(value) + 6
}

/** A schema-1 value (a JSON object), or the entries of a schema-2 text value. */
type Blob = { kind: 'missing' } | { kind: 'legacy'; value: JsonValue } | { kind: 'entries'; entries: string[] }

export class Repository {
  readonly #prefix: string
  readonly #recordKeyPrefix: string
  readonly #store: KeyValueStore
  #metaCurrent = false
  /** Keys still holding schema-1 shards, with the days of their records not yet rewritten. */
  readonly #legacyKeys = new Map<string, Set<string>>()

  constructor(store: KeyValueStore, profileId: string) {
    this.#prefix = 'p:' + profileId + ':'
    this.#recordKeyPrefix = profileId + ':'
    this.#store = store
  }

  async load(): Promise<StoredState> {
    await this.#checkSchema()
    const problems: string[] = []
    const keys = await this.#store.keys()
    for (const key of keys) {
      if (key.startsWith(SHARD_PREFIX) || ['anchors', 'notify', 'history', 'checkpoints'].includes(key)) {
        await this.#store.delete(key)
      }
    }
    const { records, legacyDays } = await this.#loadShards(keys, problems)
    const droppedShard = problems.length > 0
    const checkpoints = await this.#loadCheckpoints(problems)
    const history = await this.#loadHistory(problems)
    return {
      records,
      // A dropped shard means its requests must be read again from the transcripts.
      checkpoints: droppedShard ? null : checkpoints,
      anchors: await this.#loadAnchors(problems),
      notify: parseNotifyState(await this.#store.get(this.#prefix + 'notify')),
      history: history.days,
      problems,
      legacy: { days: [...legacyDays], history: history.legacy }
    }
  }

  async #checkSchema(): Promise<void> {
    const meta = await this.#store.get('meta')
    const version = isObject(meta) && typeof meta.schemaVersion === 'number' ? meta.schemaVersion : null
    if (version !== null && version > SCHEMA_VERSION) throw new StoreVersionError(version)
    this.#metaCurrent = version === SCHEMA_VERSION
  }

  /** Written before any schema-2 value, so an older plugin refuses the data instead of dropping it. */
  async #ensureMeta(): Promise<void> {
    if (this.#metaCurrent) return
    await this.#store.set('meta', json({ schemaVersion: SCHEMA_VERSION }))
    this.#metaCurrent = true
  }

  async #loadShards(keys: readonly string[], problems: string[]): Promise<{ records: RequestRecord[]; legacyDays: Set<string> }> {
    const records: RequestRecord[] = []
    const legacyDays = new Set<string>()
    for (const key of keys.filter((name) => name.startsWith(this.#prefix + SHARD_PREFIX))) {
      const shard = await this.#store.get(key)
      const list = this.#readShard(key, shard)
      if (!list) {
        problems.push(`${key} was unreadable and was dropped`)
        await this.#store.delete(key)
        continue
      }
      if (typeof shard !== 'string') {
        const days = new Set(list.map((record) => shardDay(record.ts)))
        this.#legacyKeys.set(key, days)
        for (const day of days) legacyDays.add(day)
      }
      for (const record of list) records.push(record)
    }
    return { records, legacyDays }
  }

  #readShard(key: string, shard: JsonValue | null): RequestRecord[] | null {
    if (typeof shard === 'string') {
      if (!DAY_KEY.test(key.slice(this.#prefix.length))) return null
      try {
        return decodeRecordChunk(shard, this.#recordKeyPrefix)
      } catch (error) {
        if (error instanceof CorruptValueError) return null
        throw error
      }
    }
    const list = isObject(shard) && Array.isArray(shard.records) ? shard.records : null
    return list && list.every(isRecord) ? list : null
  }

  async #loadBlob(name: string): Promise<Blob> {
    const key = this.#prefix + name
    const raw = await this.#store.get(key)
    if (raw === null || raw === undefined) return { kind: 'missing' }
    if (typeof raw !== 'string') return { kind: 'legacy', value: raw }
    const header = BLOB_HEADER.exec(raw)
    if (!header) throw new CorruptValueError(`${name} header`)
    const count = parseInt(header[1] ?? '', 36)
    let text = raw.slice(header[0].length)
    for (let index = 1; index < count; index++) {
      const piece = await this.#store.get(`${key}:${header[2]}:${index}`)
      if (typeof piece !== 'string') throw new CorruptValueError(`${name} piece missing`)
      text += piece
    }
    return { kind: 'entries', entries: unpackEntries(text) }
  }

  /** Reads a blob, turning corruption into a reported problem and `null`. */
  async #readBlob<T>(name: string, problems: string[], decode: (blob: Blob) => T): Promise<T | null> {
    try {
      return decode(await this.#loadBlob(name))
    } catch (error) {
      if (!(error instanceof CorruptValueError)) throw error
      problems.push(name === 'checkpoints' ? 'checkpoints were unreadable; transcripts will be read again' : `stored ${name} were unreadable and were dropped`)
      return null
    }
  }

  async #loadCheckpoints(problems: string[]): Promise<StoredState['checkpoints']> {
    return this.#readBlob('checkpoints', problems, (blob) => {
      if (blob.kind === 'missing') return null
      if (blob.kind === 'entries') return decodeCheckpoints(blob.entries)
      const raw = blob.value
      if (!isObject(raw) || typeof raw.profileId !== 'string' || !isObject(raw.files)) throw new CorruptValueError('checkpoints')
      const files = Object.entries(raw.files).filter((entry): entry is [string, FileCheckpoint] => isCheckpoint(entry[1]))
      if (files.length !== Object.keys(raw.files).length) problems.push('Invalid file checkpoints were dropped')
      return { profileId: raw.profileId, files: Object.fromEntries(files) }
    })
  }

  async #loadAnchors(problems: string[]): Promise<SessionAnchor[]> {
    const loaded = await this.#readBlob('anchors', problems, (blob) => {
      if (blob.kind === 'missing') return []
      if (blob.kind === 'entries') return decodeAnchors(blob.entries)
      const raw = blob.value
      const list = isObject(raw) && Array.isArray(raw.anchors) ? raw.anchors : null
      const valid = list?.filter((item): item is SessionAnchor => isObject(item) && Number.isFinite(item.start) &&
        typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs > 0 &&
        (item.closed === undefined || item.closed === true))
      if (!list || list.length !== valid?.length) problems.push('Invalid budget windows were dropped')
      return valid ?? []
    })
    return loaded ?? []
  }

  async #loadHistory(problems: string[]): Promise<{ days: Record<string, ArchivedDay>; legacy: boolean }> {
    const loaded = await this.#readBlob('history', problems, (blob) => {
      if (blob.kind === 'missing') return { days: {}, legacy: false }
      if (blob.kind === 'entries') return { days: decodeHistory(blob.entries), legacy: false }
      const raw = blob.value
      const days = isObject(raw) && isObject(raw.days) ? Object.entries(raw.days) : []
      const valid = days.filter((entry): entry is [string, ArchivedDay] => isArchivedDay(entry[1]))
      if (valid.length !== days.length) problems.push('Invalid archived days were dropped')
      return { days: Object.fromEntries(valid), legacy: true }
    })
    return loaded ?? { days: {}, legacy: false }
  }

  /** Writes continuation pieces first and the head key last, so readers see the old or the new value whole. */
  async #saveBlob(name: string, entries: readonly string[], keys: readonly string[]): Promise<void> {
    const key = this.#prefix + name
    const pieces = packEntries(entries, CHUNK_LIMIT)
    const continuations = keys.filter((item) => item.startsWith(key + ':'))
    const generations = continuations.map((item) => parseInt(item.slice(key.length + 1).split(':')[0] ?? '', 36))
    const generation = (Math.max(-1, ...generations.filter(Number.isSafeInteger)) + 1).toString(36)
    for (let index = 1; index < pieces.length; index++) {
      await this.#store.set(`${key}:${generation}:${index}`, pieces[index] ?? '')
    }
    await this.#store.set(key, `${pieces.length.toString(36)}.${generation}|${pieces[0] ?? ''}`)
    for (const stale of continuations) await this.#store.delete(stale)
  }

  #dayKey(day: string, index: number): string {
    return this.#prefix + SHARD_PREFIX + day + (index === 0 ? '' : `:${index}`)
  }

  measureDay(day: string, records: readonly RequestRecord[]): DayFootprint {
    const chunks = encodeRecordChunks(records, this.#recordKeyPrefix, CHUNK_LIMIT)
    const bytes = chunks.reduce((sum, chunk, index) => sum + prettyEntryBytes(this.#dayKey(day, index), chunk), 0)
    return { bytes, keys: chunks.length }
  }

  async #saveDay(day: string, records: readonly RequestRecord[], keys: readonly string[]): Promise<void> {
    const chunks = encodeRecordChunks(records, this.#recordKeyPrefix, CHUNK_LIMIT)
    for (const [index, chunk] of chunks.entries()) {
      const key = this.#dayKey(day, index)
      await this.#store.set(key, chunk)
      this.#legacyKeys.delete(key)
    }
    const dayPrefix = this.#dayKey(day, 0)
    for (const key of keys) {
      const index = key === dayPrefix ? 0 : key.startsWith(dayPrefix + ':') ? Number(key.slice(dayPrefix.length + 1)) : -1
      if (index >= chunks.length) await this.#store.delete(key)
    }
    await this.#retireLegacy(day)
  }

  /** A schema-1 shard is deleted only after every day it held has been rewritten. */
  async #retireLegacy(day: string): Promise<void> {
    for (const [key, days] of [...this.#legacyKeys]) {
      days.delete(day)
      if (days.size > 0) continue
      await this.#store.delete(key)
      this.#legacyKeys.delete(key)
    }
  }

  /** Deletions and in-place schema-1 rewrites shrink the file, so they go before writes that grow it. */
  #shardOrder(shards: ReadonlyMap<string, readonly RequestRecord[]>): [string, readonly RequestRecord[]][] {
    const rank = ([day, records]: [string, readonly RequestRecord[]]): number =>
      records.length === 0 ? 0 : this.#legacyKeys.has(this.#dayKey(day, 0)) ? 1 : 2
    return [...shards].sort((first, second) => rank(first) - rank(second))
  }

  async saveBatch(batch: {
    shards: ReadonlyMap<string, readonly RequestRecord[]>
    anchors: readonly SessionAnchor[]
    notify: NotifyState
    checkpoints: StoredCheckpoints
  }): Promise<void> {
    await this.#ensureMeta()
    const keys = await this.#store.keys()
    for (const [day, records] of this.#shardOrder(batch.shards)) await this.#saveDay(day, records, keys)
    await this.#saveBlob('anchors', encodeAnchors(batch.anchors), keys)
    await this.#store.set(this.#prefix + 'notify', json(batch.notify))
    await this.#saveBlob('checkpoints', encodeCheckpoints(batch.checkpoints), keys)
  }

  async saveNotify(state: NotifyState): Promise<void> {
    await this.#store.set(this.#prefix + 'notify', json(state))
  }

  async saveAnchors(anchors: readonly SessionAnchor[]): Promise<void> {
    await this.#ensureMeta()
    await this.#saveBlob('anchors', encodeAnchors(anchors), await this.#store.keys())
  }

  async saveHistory(days: Record<string, ArchivedDay>): Promise<void> {
    await this.#ensureMeta()
    await this.#saveBlob('history', encodeHistory(days), await this.#store.keys())
  }

  async clearCheckpoints(): Promise<void> {
    await this.#store.delete(this.#prefix + 'checkpoints')
  }
}
