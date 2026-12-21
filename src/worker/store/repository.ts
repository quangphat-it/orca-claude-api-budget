// Plugin storage layout (schema 1). Storage has no transactions, so writes go in an order that
// makes a crash harmless: request shards first, then windows and alert state, checkpoints
// last. A crash in between only replays lines, and replay is idempotent (see request-merge).
//
//   meta            { schemaVersion }
//   shard:<UTC day> { v, records: RequestRecord[] }   requests by the UTC day of their timestamp
//   checkpoints     { v, profileId, files: { <path>: FileCheckpoint } }
//   anchors         { v, anchors: SessionAnchor[] }
//   notify          NotifyState
//   history         { v, days: { <UTC day>: ArchivedDay } }  totals of pruned requests
//   config          StoredConfig (written by the dashboard)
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
    typeof value.ts === 'number' &&
    typeof value.model === 'string' &&
    typeof value.sessionId === 'string' &&
    typeof value.project === 'string' &&
    isObject(value.usage) &&
    isObject(value.flags)
  )
}

export class Repository {
  readonly #store: KeyValueStore

  constructor(store: KeyValueStore) {
    this.#store = store
  }

  async load(): Promise<StoredState> {
    await this.#checkSchema()
    const problems: string[] = []
    const keys = await this.#store.keys()
    const records: RequestRecord[] = []
    for (const key of keys.filter((name) => name.startsWith(SHARD_PREFIX))) {
      const shard = await this.#store.get(key)
      const list = isObject(shard) && Array.isArray(shard.records) ? shard.records : null
      if (!list || !list.every(isRecord)) {
        problems.push(`${key} was unreadable and was dropped`)
        await this.#store.delete(key)
        continue
      }
      records.push(...list)
    }
    const checkpoints = await this.#loadCheckpoints(problems)
    return {
      records,
      // A dropped shard means its requests must be read again from the transcripts.
      checkpoints: problems.length > 0 ? null : checkpoints,
      anchors: await this.#loadAnchors(problems),
      notify: parseNotifyState(await this.#store.get('notify')),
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
    const raw = await this.#store.get('checkpoints')
    if (raw === null || raw === undefined) return null
    if (!isObject(raw) || typeof raw.profileId !== 'string' || !isObject(raw.files)) {
      problems.push('checkpoints were unreadable; transcripts will be read again')
      return null
    }
    return { profileId: raw.profileId, files: raw.files as Record<string, FileCheckpoint> }
  }

  async #loadAnchors(problems: string[]): Promise<SessionAnchor[]> {
    const raw = await this.#store.get('anchors')
    if (raw === null || raw === undefined) return []
    const list = isObject(raw) && Array.isArray(raw.anchors) ? raw.anchors : null
    const valid = list?.every((item) => isObject(item) && typeof item.start === 'number' && typeof item.durationMs === 'number')
    if (!list || !valid) {
      problems.push('budget windows were unreadable and are rebuilt from requests')
      return []
    }
    return list as SessionAnchor[]
  }

  async #loadHistory(): Promise<Record<string, ArchivedDay>> {
    const raw = await this.#store.get('history')
    return isObject(raw) && isObject(raw.days) ? (raw.days as Record<string, ArchivedDay>) : {}
  }

  async saveBatch(batch: {
    shards: ReadonlyMap<string, readonly RequestRecord[]>
    anchors: readonly SessionAnchor[]
    notify: NotifyState
    checkpoints: { profileId: string; files: Record<string, FileCheckpoint> }
  }): Promise<void> {
    for (const [day, records] of batch.shards) {
      const key = `${SHARD_PREFIX}${day}`
      if (records.length === 0) await this.#store.delete(key)
      else await this.#store.set(key, json({ v: SCHEMA_VERSION, records }))
    }
    await this.#store.set('anchors', json({ v: SCHEMA_VERSION, anchors: batch.anchors }))
    await this.#store.set('notify', json(batch.notify))
    await this.#store.set('checkpoints', json({ v: SCHEMA_VERSION, ...batch.checkpoints }))
  }

  async saveAnchors(anchors: readonly SessionAnchor[]): Promise<void> {
    await this.#store.set('anchors', json({ v: SCHEMA_VERSION, anchors }))
  }

  async saveHistory(days: Record<string, ArchivedDay>): Promise<void> {
    await this.#store.set('history', json({ v: SCHEMA_VERSION, days }))
  }

  async clearCheckpoints(): Promise<void> {
    await this.#store.delete('checkpoints')
  }
}
