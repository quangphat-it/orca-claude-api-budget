// Reads one Claude Code transcript line into a request record. Only usage metadata is copied;
// message content is never read past JSON.parse.
import type { RequestRecord, UsageCounts } from './request.ts'

export type SkipReason = 'malformed' | 'not-usage' | 'missing-id' | 'synthetic' | 'api-error' | 'bad-timestamp'

export type ParseOutcome = { kind: 'request'; record: RequestRecord } | { kind: 'skip'; reason: SkipReason }

const SYNTHETIC_MODEL = '<synthetic>'

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function parseTranscriptLine(line: string, profileId: string): ParseOutcome {
  if (!line.includes('"usage"')) {
    return { kind: 'skip', reason: 'not-usage' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { kind: 'skip', reason: 'malformed' }
  }
  if (!isObject(parsed) || parsed.type !== 'assistant' || !isObject(parsed.message)) {
    return { kind: 'skip', reason: 'not-usage' }
  }
  return toRecord(parsed, parsed.message, profileId)
}

function toRecord(line: JsonObject, message: JsonObject, profileId: string): ParseOutcome {
  if (!isObject(message.usage)) return { kind: 'skip', reason: 'not-usage' }
  const id = text(message.id)
  if (!id) return { kind: 'skip', reason: 'missing-id' }
  const model = text(message.model) ?? ''
  if (model === SYNTHETIC_MODEL) return { kind: 'skip', reason: 'synthetic' }
  if (line.isApiErrorMessage === true) return { kind: 'skip', reason: 'api-error' }
  const ts = Date.parse(text(line.timestamp) ?? '')
  if (Number.isNaN(ts)) return { kind: 'skip', reason: 'bad-timestamp' }
  const usage = message.usage
  const hasIterations = Array.isArray(usage.iterations) && usage.iterations.length > 0
  return {
    kind: 'request',
    record: {
      key: `${profileId}:${id}`,
      ts,
      model,
      sessionId: text(line.sessionId) ?? '',
      project: projectLabel(text(line.cwd)),
      usage: usageCounts(usage),
      ...optionalText('serviceTier', usage.service_tier),
      ...optionalText('speed', usage.speed),
      ...optionalText('geo', usage.inference_geo),
      flags: {
        sidechain: line.isSidechain === true,
        fallbackCredit: usage.fallback_credit !== undefined && usage.fallback_credit !== null,
        ...(hasIterations ? { iterations: true } : {})
      }
    }
  }
}

function optionalText<K extends string>(key: K, value: unknown): Partial<Record<K, string>> {
  const found = text(value)
  return found === undefined ? {} : ({ [key]: found } as Record<K, string>)
}

function usageCounts(usage: JsonObject): UsageCounts {
  const cacheDetail = isObject(usage.cache_creation) ? usage.cache_creation : {}
  const outputDetail = isObject(usage.output_tokens_details) ? usage.output_tokens_details : {}
  const serverTools = isObject(usage.server_tool_use) ? usage.server_tool_use : {}
  const counts: UsageCounts = {}
  const assign = (key: keyof UsageCounts, value: unknown): void => {
    const found = count(value)
    if (found !== undefined) counts[key] = found
  }
  assign('input', usage.input_tokens)
  assign('output', usage.output_tokens)
  assign('cacheRead', usage.cache_read_input_tokens)
  assign('cacheWrite', usage.cache_creation_input_tokens)
  assign('cacheWrite5m', cacheDetail.ephemeral_5m_input_tokens)
  assign('cacheWrite1h', cacheDetail.ephemeral_1h_input_tokens)
  assign('thinking', outputDetail.thinking_tokens)
  assign('webSearch', serverTools.web_search_requests)
  assign('webFetch', serverTools.web_fetch_requests)
  return counts
}

/** The last path segment of `cwd`, so breakdowns name projects without storing full paths. */
export function projectLabel(cwd: string | undefined): string {
  if (!cwd) return ''
  const parts = cwd.split(/[\\/]+/).filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? ''
}
