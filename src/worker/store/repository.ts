// Profile data is isolated so changing Claude folders cannot mix spend or alerts.
// Commit checkpoints last so an interrupted write replays the missing lines.
import type { JsonValue, StorageApi } from 'orca'
import type { RequestRecord } from '../../core/usage/request.ts'
import type { SessionAnchor } from '../../core/budget/windows.ts'
import { parseNotifyState, type NotifyState } from '../../core/budget/thresholds.ts'
import type { FileCheckpoint } from '../collector/tail-reader.ts'

export const SCHEMA_VERSION = 1
const SHARD_PREFIX = 'shard:'

export type KeyValueStore = Pick<StorageApi, 'get' | 'set' | 'delete' | 'keys'>

// Stored shapes are plain JSON by construction; this is the one place they are widened.
function json(value: unknown): JsonValue {
  return value as JsonValue
}

export type ArchivedDay = { costNano: number; requests: number; processedTokens: number }

export type StoredState = {
  records: RequestRecord[]
  checkpoints: { profileId: string; files: Record<string, FileCheckpoint> } | null
  anchors: SessionAnchor[]
  notify: NotifyState
  history: Record<string, ArchivedDay>
  /** Sanitized notes about data that had to be dropped. */
  problems: string[]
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
    typeof value.ts === 'number' && Math.abs(value.ts) <= 8.64e15 &&
    typeof value.model === 'string' &&
    typeof value.sessionId === 'string' &&
    typeof value.project === 'string' &&
    isObject(value.usage) &&
    Object.values(value.usage).every((count) => typeof count === 'number' && Number.isInteger(count) && count >= 0) &&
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

export class Repository {
  readonly #prefix: string
  readonly #store: KeyValueStore

  constructor(store: KeyValueStore, profileId: string) {
    this.#prefix = 'p:' + profileId + ':'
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
    const records: RequestRecord[] = []
    for (const key of keys.filter((name) => name.startsWith(this.#prefix + SHARD_PREFIX))) {
      const shard = await this.#store.get(key)
      const list = isObject(shard) && Array.isArray(shard.records) ? shard.records : null
      if (!list || !list.every(isRecord)) {
        problems.push(`${key} was unreadable and was dropped`)
        await this.#store.delete(key)
        continue
      }
      for (const record of list) records.push(record)
    }
    const droppedShard = problems.length > 0
    const checkpoints = await this.#loadCheckpoints(problems)
    return {
      records,
      // A dropped shard means its requests must be read again from the transcripts.
      checkpoints: droppedShard ? null : checkpoints,
      anchors: await this.#loadAnchors(problems),
      notify: parseNotifyState(await this.#store.get(this.#prefix + 'notify')),
      history: await this.#loadHistory(),
      problems
    }
  }

  async #checkSchema(): Promise<void> {
    const meta = await this.#store.get('meta')
    const version = isObject(meta) && typeof meta.schemaVersion === 'number' ? meta.schemaVersion : null
    if (version !== null && version > SCHEMA_VERSION) throw new StoreVersionError(version)
    if (version === null) await this.#store.set('meta', json({ schemaVersion: SCHEMA_VERSION }))
  }

  async #loadCheckpoints(problems: string[]): Promise<StoredState['checkpoints']> {
    const raw = await this.#store.get(this.#prefix + 'checkpoints')
    if (raw === null || raw === undefined) return null
    if (!isObject(raw) || typeof raw.profileId !== 'string' || !isObject(raw.files)) {
      problems.push('checkpoints were unreadable; transcripts will be read again')
      return null
    }
    const files = Object.entries(raw.files).filter((entry): entry is [string, FileCheckpoint] => isCheckpoint(entry[1]))
    if (files.length !== Object.keys(raw.files).length) problems.push('Invalid file checkpoints were dropped')
    return { profileId: raw.profileId, files: Object.fromEntries(files) }
  }

  async #loadAnchors(problems: string[]): Promise<SessionAnchor[]> {
    const raw = await this.#store.get(this.#prefix + 'anchors')
    if (raw === null || raw === undefined) return []
    const list = isObject(raw) && Array.isArray(raw.anchors) ? raw.anchors : null
    const valid = list?.filter((item): item is SessionAnchor => isObject(item) && Number.isFinite(item.start) &&
      typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs > 0 &&
      (item.closed === undefined || item.closed === true))
    if (!list || list.length !== valid?.length) problems.push('Invalid budget windows were dropped')
    return valid ?? []
  }

  async #loadHistory(): Promise<Record<string, ArchivedDay>> {
    const raw = await this.#store.get(this.#prefix + 'history')
    return isObject(raw) && isObject(raw.days) ? (raw.days as Record<string, ArchivedDay>) : {}
  }

  async saveBatch(batch: {
    shards: ReadonlyMap<string, readonly RequestRecord[]>
    anchors: readonly SessionAnchor[]
    notify: NotifyState
    checkpoints: { profileId: string; files: Record<string, FileCheckpoint> }
  }): Promise<void> {
    for (const [day, records] of batch.shards) {
      const key = this.#prefix + `${SHARD_PREFIX}${day}`
      if (records.length === 0) await this.#store.delete(key)
      else await this.#store.set(key, json({ v: SCHEMA_VERSION, records }))
    }
    await this.#store.set(this.#prefix + 'anchors', json({ v: SCHEMA_VERSION, anchors: batch.anchors }))
    await this.#store.set(this.#prefix + 'notify', json(batch.notify))
    await this.#store.set(this.#prefix + 'checkpoints', json({ v: SCHEMA_VERSION, ...batch.checkpoints }))
  }

  async saveNotify(state: NotifyState): Promise<void> {
    await this.#store.set(this.#prefix + 'notify', json(state))
  }

  async saveAnchors(anchors: readonly SessionAnchor[]): Promise<void> {
    await this.#store.set(this.#prefix + 'anchors', json({ v: SCHEMA_VERSION, anchors }))
  }

  async saveHistory(days: Record<string, ArchivedDay>): Promise<void> {
    await this.#store.set(this.#prefix + 'history', json({ v: SCHEMA_VERSION, days }))
  }

  async clearCheckpoints(): Promise<void> {
    await this.#store.delete(this.#prefix + 'checkpoints')
  }
}
