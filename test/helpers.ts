// Synthetic builders shared by tests. Never put real transcript content here.
import type { RequestRecord, UsageCounts } from '../src/core/usage/request.ts'

export const HOUR = 3_600_000
export const T0 = Date.UTC(2026, 11, 20, 8, 0, 0)

export const ORCA_VALUE_LIMIT = 262_144
export const ORCA_KEY_LIMIT = 1024
export const ORCA_FILE_LIMIT = 5_242_880

/**
 * Plugin storage with the limits Orca 1.4.316 enforces in its storage service. Orca's host
 * handler rethrows the service's `{ ok: false, error }` as `Error(error)`, so failures reject
 * the same way here and a rejected write leaves the stored data unchanged.
 */
export class OrcaLimitedStore {
  readonly data = new Map<string, unknown>()

  async get(key: string) {
    return (this.data.has(key) ? JSON.parse(JSON.stringify(this.data.get(key))) : null) as never
  }

  async set(key: string, value: unknown) {
    const serialized = JSON.stringify(value)
    if (Buffer.byteLength(serialized, 'utf8') > ORCA_VALUE_LIMIT) throw new Error(`value exceeds ${ORCA_VALUE_LIMIT} bytes`)
    if (!this.data.has(key) && this.data.size >= ORCA_KEY_LIMIT) throw new Error(`storage exceeds the ${ORCA_KEY_LIMIT}-key limit`)
    const next = new Map(this.data).set(key, JSON.parse(serialized))
    if (OrcaLimitedStore.fileBytes(next) > ORCA_FILE_LIMIT) throw new Error(`storage exceeds ${ORCA_FILE_LIMIT} bytes`)
    this.data.set(key, JSON.parse(serialized))
  }

  async delete(key: string) {
    this.data.delete(key)
  }

  async keys() {
    return [...this.data.keys()]
  }

  /** Orca measures the whole file pretty-printed with a two-space indent. */
  static fileBytes(data: ReadonlyMap<string, unknown>): number {
    return Buffer.byteLength(JSON.stringify(Object.fromEntries(data), null, 2), 'utf8')
  }

  get fileBytes(): number {
    return OrcaLimitedStore.fileBytes(this.data)
  }
}

export function makeRequest(overrides: Partial<RequestRecord> & { usage?: UsageCounts } = {}): RequestRecord {
  return {
    key: 'p:msg_test',
    ts: T0,
    model: 'claude-sonnet-5-5',
    sessionId: 'session-a',
    project: 'project-a',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
    serviceTier: 'standard',
    speed: 'standard',
    geo: 'global',
    flags: { sidechain: false, fallbackCredit: false },
    ...overrides
  }
}

export type TranscriptLineOptions = {
  id: string
  model?: string
  timestamp?: string
  sessionId?: string
  cwd?: string
  isSidechain?: boolean
  isApiErrorMessage?: boolean
  usage?: Record<string, unknown>
}

/** One assistant line shaped like Claude Code's transcript, with placeholder content. */
export function transcriptLine(options: TranscriptLineOptions): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: options.isSidechain ?? false,
    type: 'assistant',
    uuid: `uuid-${options.id}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: options.timestamp ?? new Date(T0).toISOString(),
    sessionId: options.sessionId ?? 'session-a',
    cwd: options.cwd ?? '/work/project-a',
    version: '2.1.306',
    ...(options.isApiErrorMessage ? { isApiErrorMessage: true } : {}),
    message: {
      id: options.id,
      type: 'message',
      role: 'assistant',
      model: options.model ?? 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'SYNTHETIC CONTENT' }],
      usage: options.usage ?? usageBlock({})
    }
  })
}

export function usageBlock(counts: {
  input?: number
  output?: number
  cacheRead?: number
  cache5m?: number
  cache1h?: number
  thinking?: number
  webSearch?: number
}): Record<string, unknown> {
  const cache5m = counts.cache5m ?? 0
  const cache1h = counts.cache1h ?? 0
  return {
    input_tokens: counts.input ?? 10,
    cache_creation_input_tokens: cache5m + cache1h,
    cache_read_input_tokens: counts.cacheRead ?? 0,
    cache_creation: { ephemeral_5m_input_tokens: cache5m, ephemeral_1h_input_tokens: cache1h },
    output_tokens: counts.output ?? 5,
    output_tokens_details: { thinking_tokens: counts.thinking ?? 0 },
    server_tool_use: { web_search_requests: counts.webSearch ?? 0, web_fetch_requests: 0 },
    service_tier: 'standard',
    inference_geo: 'global',
    speed: 'standard',
    iterations: [],
    fallback_credit: null
  }
}
