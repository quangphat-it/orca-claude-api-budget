// Merges copies of the same `message.id`. Claude Code writes one line per content block and
// forked sessions copy their parent's lines, so one request can appear many times with
// growing usage snapshots. The merge is commutative, associative and idempotent: reading
// files in any order, or replaying lines after a crash, gives the same record.
import type { RequestRecord, UsageCounts } from './request.ts'

const USAGE_KEYS: readonly (keyof UsageCounts)[] = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'cacheWrite5m',
  'cacheWrite1h',
  'thinking',
  'webSearch',
  'webFetch'
]

function maxDefined(first: number | undefined, second: number | undefined): number | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return Math.max(first, second)
}

/** The copy whose attribution (session, project, model) wins: earliest, then deterministic tie-breakers. */
function primaryOf(first: RequestRecord, second: RequestRecord): RequestRecord {
  if (first.ts !== second.ts) return first.ts < second.ts ? first : second
  if (first.sessionId !== second.sessionId) return first.sessionId < second.sessionId ? first : second
  if (first.project !== second.project) return first.project < second.project ? first : second
  return first.model <= second.model ? first : second
}

function minDefined(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return first <= second ? first : second
}

export function mergeRequests(first: RequestRecord, second: RequestRecord): RequestRecord {
  const primary = primaryOf(first, second)
  const usage: UsageCounts = {}
  for (const key of USAGE_KEYS) {
    const value = maxDefined(first.usage[key], second.usage[key])
    if (value !== undefined) usage[key] = value
  }
  const iterations = first.flags.iterations === true || second.flags.iterations === true
  const merged: RequestRecord = {
    key: primary.key,
    ts: primary.ts,
    model: primary.model || minDefined(first.model || undefined, second.model || undefined) || '',
    sessionId: primary.sessionId,
    project: primary.project,
    usage,
    flags: {
      sidechain: first.flags.sidechain && second.flags.sidechain,
      fallbackCredit: first.flags.fallbackCredit || second.flags.fallbackCredit,
      ...(iterations ? { iterations: true } : {})
    }
  }
  const serviceTier = minDefined(first.serviceTier, second.serviceTier)
  const speed = minDefined(first.speed, second.speed)
  const geo = minDefined(first.geo, second.geo)
  if (serviceTier !== undefined) merged.serviceTier = serviceTier
  if (speed !== undefined) merged.speed = speed
  if (geo !== undefined) merged.geo = geo
  return merged
}

/** Copies that disagree on any usage field; reported in diagnostics. */
export function usageDiffers(first: RequestRecord, second: RequestRecord): boolean {
  return USAGE_KEYS.some((key) => first.usage[key] !== second.usage[key])
}

export type MergeOutcome = 'added' | 'updated' | 'unchanged'

/** Global index of requests by key. */
export class RequestIndex {
  readonly #records = new Map<string, RequestRecord>()

  get size(): number {
    return this.#records.size
  }

  get(key: string): RequestRecord | undefined {
    return this.#records.get(key)
  }

  values(): IterableIterator<RequestRecord> {
    return this.#records.values()
  }

  upsert(record: RequestRecord): { outcome: MergeOutcome; previous?: RequestRecord; current: RequestRecord } {
    const previous = this.#records.get(record.key)
    if (!previous) {
      // Merging with itself gives the canonical field order the unchanged check relies on.
      const canonical = mergeRequests(record, record)
      this.#records.set(record.key, canonical)
      return { outcome: 'added', current: canonical }
    }
    const current = mergeRequests(previous, record)
    if (JSON.stringify(current) === JSON.stringify(previous)) {
      return { outcome: 'unchanged', previous, current: previous }
    }
    this.#records.set(record.key, current)
    return { outcome: 'updated', previous, current }
  }

  delete(key: string): void {
    this.#records.delete(key)
  }
}
