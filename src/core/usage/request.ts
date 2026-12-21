// Shapes shared by the collector, pricing and aggregation. A request record keeps only usage
// metadata; prompt and response content never leave the transcript line.

/** Token counts as reported in `message.usage`; undefined means the field was absent. */
export type UsageCounts = {
  input?: number
  output?: number
  cacheRead?: number
  /** `cache_creation_input_tokens`, the aggregate of every cache write. */
  cacheWrite?: number
  cacheWrite5m?: number
  cacheWrite1h?: number
  /** Subset of `output`; observability only, never charged on top. */
  thinking?: number
  webSearch?: number
  webFetch?: number
}

export type RequestFlags = {
  sidechain: boolean
  /** `fallback_credit` was non-null on some copy; its billing meaning is unknown. */
  fallbackCredit: boolean
  /** `usage.iterations` was a non-empty array on some copy; contents are never stored. */
  iterations?: boolean
}

/** One billable request after every copy of its `message.id` has been merged. */
export type RequestRecord = {
  /** `<profileId>:<message.id>`, unique across files and forks. */
  key: string
  /** Epoch ms of the earliest copy. */
  ts: number
  model: string
  sessionId: string
  /** Basename of `cwd`; full paths are not kept. */
  project: string
  usage: UsageCounts
  serviceTier?: string
  speed?: string
  geo?: string
  flags: RequestFlags
}
