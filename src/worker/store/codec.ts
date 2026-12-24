// Compact text encodings for stored values. Orca limits one storage value to 256 KiB and the
// whole storage file, pretty-printed, to 5 MiB; request records as JSON objects cost about four
// times what this text does. Every text field is escaped, so the separators never occur inside
// one and JSON never has to escape a quote or backslash in the stored string.
import type { RequestRecord, UsageCounts } from '../../core/usage/request.ts'
import type { SessionAnchor } from '../../core/budget/windows.ts'
import type { FileCheckpoint } from '../collector/tail-reader.ts'

export class CorruptValueError extends Error {
  constructor(detail: string) {
    super(`stored value is corrupt (${detail})`)
    this.name = 'CorruptValueError'
  }
}

export type ArchivedDay = { costNano: number; requests: number; processedTokens: number }
export type StoredCheckpoints = { profileId: string; files: Record<string, FileCheckpoint> }

const FIELD = ','
const ENTRY = ';'
const SECTION = '|'
const NEEDS_ESCAPE = /[%,;|"\\\u0000-\u001f\u007f]/g
/** Marks a record key that does not start with the profile prefix, so it is stored whole. */
const FULL_KEY = '!'
const LARGE_COUNT = '='

const USAGE_FIELDS = [
  'input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h', 'thinking', 'webSearch', 'webFetch'
] as const satisfies readonly (keyof UsageCounts)[]
const FLAG_SIDECHAIN = 1
const FLAG_FALLBACK_CREDIT = 2
const FLAG_ITERATIONS_FALSE = 4
const FLAG_ITERATIONS_TRUE = 8
const REQUIRED_ROW_FIELDS = 5

export function escapeText(text: string): string {
  return text.replace(NEEDS_ESCAPE, (char) => '%' + char.charCodeAt(0).toString(16).padStart(2, '0'))
}

export function unescapeText(text: string): string {
  if (/%(?![0-9a-f]{2})/.test(text)) throw new CorruptValueError('bad escape')
  return text.replace(/%([0-9a-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)))
}

/** Bytes `text` takes inside a JSON document, quotes included. */
export function jsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8')
}

function int36(value: number): string {
  return value.toString(36)
}

function parseInt36(text: string): number {
  const value = /^-?[0-9a-z]+$/.test(text) ? parseInt(text, 36) : NaN
  if (!Number.isSafeInteger(value)) throw new CorruptValueError('bad integer')
  return value
}

/** Token counts are integers but not always safe ones; those are kept in decimal so they round-trip exactly. */
function count36(value: number): string {
  return Number.isSafeInteger(value) ? int36(value) : LARGE_COUNT + String(value)
}

function parseCount(text: string): number {
  const value = text.startsWith(LARGE_COUNT) ? parseNumber(text.slice(1)) : parseInt36(text)
  if (!Number.isInteger(value) || value < 0) throw new CorruptValueError('bad count')
  return value
}

function parseNumber(text: string): number {
  const value = text === '' ? NaN : Number(text)
  if (!Number.isFinite(value)) throw new CorruptValueError('bad number')
  return value
}

/** Each item is terminated by `separator`, so an empty list and a list of one empty item differ. */
function splitTerminated(text: string, separator: string): string[] {
  const items = text.split(separator)
  if (items.pop() !== '') throw new CorruptValueError('unterminated list')
  return items
}

/** Groups `;`-terminated entries into pieces whose JSON string stays within `limit` bytes. */
export function packEntries(entries: readonly string[], limit: number): string[] {
  const pieces: string[] = []
  let current = ''
  let count = 0
  let bytes = 2
  for (const entry of entries) {
    const cost = jsonBytes(entry) - 1
    if (count > 0 && bytes + cost > limit) {
      pieces.push(current)
      current = ''
      count = 0
      bytes = 2
    }
    current += entry + ENTRY
    count += 1
    bytes += cost
  }
  pieces.push(current)
  return pieces
}

export function unpackEntries(text: string): string[] {
  return splitTerminated(text, ENTRY)
}

function encodeKey(key: string, keyPrefix: string): string {
  const own = key.startsWith(keyPrefix) && !key.startsWith(keyPrefix + FULL_KEY)
  return own ? escapeText(key.slice(keyPrefix.length)) : FULL_KEY + escapeText(key)
}

function decodeKey(field: string, keyPrefix: string): string {
  return field.startsWith(FULL_KEY) ? unescapeText(field.slice(1)) : keyPrefix + unescapeText(field)
}

function flagBits(flags: RequestRecord['flags']): number {
  const iterations = flags.iterations === undefined ? 0 : flags.iterations ? FLAG_ITERATIONS_TRUE : FLAG_ITERATIONS_FALSE
  return (flags.sidechain ? FLAG_SIDECHAIN : 0) | (flags.fallbackCredit ? FLAG_FALLBACK_CREDIT : 0) | iterations
}

function decodeFlags(field: string): RequestRecord['flags'] {
  const bits = field === '' ? 0 : parseInt36(field)
  const both = FLAG_ITERATIONS_FALSE | FLAG_ITERATIONS_TRUE
  if (bits < 0 || bits > 15 || (bits & both) === both) throw new CorruptValueError('bad flags')
  const flags: RequestRecord['flags'] = { sidechain: (bits & FLAG_SIDECHAIN) !== 0, fallbackCredit: (bits & FLAG_FALLBACK_CREDIT) !== 0 }
  if (bits & both) flags.iterations = (bits & FLAG_ITERATIONS_TRUE) !== 0
  return flags
}

type RowContext = { keyPrefix: string; previousTs: number; word: (text: string) => number }

/** Field order: key, ts delta, model, session, project, tier, speed, geo, flags, usage...; trailing blanks dropped. */
function encodeRow(record: RequestRecord, context: RowContext): string {
  const ref = (text: string | undefined): string => (text === undefined ? '' : int36(context.word(text)))
  const bits = flagBits(record.flags)
  const fields = [
    encodeKey(record.key, context.keyPrefix),
    int36(record.ts - context.previousTs),
    ref(record.model), ref(record.sessionId), ref(record.project),
    ref(record.serviceTier), ref(record.speed), ref(record.geo),
    bits === 0 ? '' : int36(bits),
    ...USAGE_FIELDS.map((name) => { const count = record.usage[name]; return count === undefined ? '' : count36(count) })
  ]
  while (fields[fields.length - 1] === '') fields.pop()
  return fields.join(FIELD)
}

function decodeRow(row: string, words: readonly string[], context: Omit<RowContext, 'word'>): RequestRecord {
  const fields = row.split(FIELD)
  if (fields.length < REQUIRED_ROW_FIELDS || fields.length > 9 + USAGE_FIELDS.length) throw new CorruptValueError('bad row')
  const field = (index: number): string => fields[index] ?? ''
  const word = (index: number): string => {
    const found = words[parseInt36(field(index))]
    if (found === undefined) throw new CorruptValueError('unknown word')
    return found
  }
  const optional = (index: number): string | undefined => (field(index) === '' ? undefined : word(index))
  const usage: UsageCounts = {}
  USAGE_FIELDS.forEach((name, offset) => {
    const text = field(9 + offset)
    if (text !== '') usage[name] = parseCount(text)
  })
  const record: RequestRecord = {
    key: decodeKey(field(0), context.keyPrefix),
    ts: context.previousTs + parseInt36(field(1)),
    model: word(2), sessionId: word(3), project: word(4), usage, flags: decodeFlags(field(8))
  }
  const [serviceTier, speed, geo] = [optional(5), optional(6), optional(7)]
  if (serviceTier !== undefined) record.serviceTier = serviceTier
  if (speed !== undefined) record.speed = speed
  if (geo !== undefined) record.geo = geo
  return record
}

/** One chunk: its own word list, then rows whose strings refer to words by index. */
class ChunkWriter {
  readonly #keyPrefix: string
  readonly #words = new Map<string, number>()
  #wordText = ''
  #rowText = ''
  #previousTs = 0
  #bytes = 3
  rows = 0

  constructor(keyPrefix: string) {
    this.#keyPrefix = keyPrefix
  }

  /** Adds the record unless the chunk already has rows and would grow past `limit`. */
  tryAdd(record: RequestRecord, limit: number): boolean {
    const added: string[] = []
    const word = (text: string): number => {
      const known = this.#words.get(text)
      if (known !== undefined) return known
      const pending = added.indexOf(text)
      return this.#words.size + (pending === -1 ? added.push(text) - 1 : pending)
    }
    const row = encodeRow(record, { keyPrefix: this.#keyPrefix, previousTs: this.#previousTs, word })
    const encodedWords = added.map(escapeText)
    const cost = encodedWords.reduce((sum, text) => sum + jsonBytes(text) - 1, jsonBytes(row) - 1)
    if (this.rows > 0 && this.#bytes + cost > limit) return false
    for (const text of added) this.#words.set(text, this.#words.size)
    this.#wordText += encodedWords.map((text) => text + FIELD).join('')
    this.#rowText += row + ENTRY
    this.#previousTs = record.ts
    this.#bytes += cost
    this.rows += 1
    return true
  }

  text(): string {
    return this.#wordText + SECTION + this.#rowText
  }
}

function compareRecords(first: RequestRecord, second: RequestRecord): number {
  if (first.ts !== second.ts) return first.ts - second.ts
  return first.key < second.key ? -1 : first.key > second.key ? 1 : 0
}

/** Splits one day's records into chunk strings of at most `limit` JSON bytes (a lone oversized record gets its own chunk). */
export function encodeRecordChunks(records: readonly RequestRecord[], keyPrefix: string, limit: number): string[] {
  const chunks: string[] = []
  let writer = new ChunkWriter(keyPrefix)
  for (const record of [...records].sort(compareRecords)) {
    if (writer.tryAdd(record, limit)) continue
    chunks.push(writer.text())
    writer = new ChunkWriter(keyPrefix)
    writer.tryAdd(record, limit)
  }
  if (writer.rows > 0) chunks.push(writer.text())
  return chunks
}

export function decodeRecordChunk(text: string, keyPrefix: string): RequestRecord[] {
  const split = text.indexOf(SECTION)
  if (split === -1) throw new CorruptValueError('missing section')
  const words = splitTerminated(text.slice(0, split), FIELD).map(unescapeText)
  let previousTs = 0
  return splitTerminated(text.slice(split + 1), ENTRY).map((row) => {
    const record = decodeRow(row, words, { keyPrefix, previousTs })
    previousTs = record.ts
    return record
  })
}

/** First entry is the profile id, then one entry per transcript file. */
export function encodeCheckpoints(checkpoints: StoredCheckpoints): string[] {
  const files = Object.entries(checkpoints.files).map(([path, point]) =>
    [escapeText(path), escapeText(point.ino), escapeText(point.head), point.offset, point.size, point.mtimeMs, point.headLength].join(FIELD))
  return [escapeText(checkpoints.profileId), ...files]
}

export function decodeCheckpoints(entries: readonly string[]): StoredCheckpoints {
  const [profileId, ...files] = entries
  if (profileId === undefined) throw new CorruptValueError('missing profile')
  const decoded = files.map((entry): [string, FileCheckpoint] => {
    const [path, ino, head, offset, size, mtimeMs, headLength, ...rest] = entry.split(FIELD)
    if (headLength === undefined || rest.length > 0) throw new CorruptValueError('bad checkpoint')
    const numbers = [offset, size, mtimeMs, headLength].map((text) => parseNumber(text ?? ''))
    if (numbers.some((value) => value < 0)) throw new CorruptValueError('negative checkpoint')
    const [o, s, m, h] = numbers as [number, number, number, number]
    return [unescapeText(path ?? ''), { offset: o, size: s, mtimeMs: m, ino: unescapeText(ino ?? ''), head: unescapeText(head ?? ''), headLength: h }]
  })
  return { profileId: unescapeText(profileId), files: Object.fromEntries(decoded) }
}

export function encodeAnchors(anchors: readonly SessionAnchor[]): string[] {
  return anchors.map((anchor) => [anchor.start, anchor.durationMs, ...(anchor.closed ? ['1'] : [])].join(FIELD))
}

export function decodeAnchors(entries: readonly string[]): SessionAnchor[] {
  return entries.map((entry) => {
    const [start, durationMs, closed, ...rest] = entry.split(FIELD)
    if (rest.length > 0 || (closed !== undefined && closed !== '1')) throw new CorruptValueError('bad anchor')
    const anchor: SessionAnchor = { start: parseNumber(start ?? ''), durationMs: parseNumber(durationMs ?? '') }
    if (anchor.durationMs <= 0) throw new CorruptValueError('bad anchor duration')
    if (closed) anchor.closed = true
    return anchor
  })
}

export function encodeHistory(days: Record<string, ArchivedDay>): string[] {
  return Object.entries(days).map(([day, total]) =>
    [escapeText(day), total.costNano, total.requests, total.processedTokens].join(FIELD))
}

export function decodeHistory(entries: readonly string[]): Record<string, ArchivedDay> {
  return Object.fromEntries(entries.map((entry) => {
    const [day, costNano, requests, processedTokens, ...rest] = entry.split(FIELD)
    if (processedTokens === undefined || rest.length > 0) throw new CorruptValueError('bad history day')
    const total = { costNano: parseNumber(costNano ?? ''), requests: parseNumber(requests ?? ''), processedTokens: parseNumber(processedTokens) }
    return [unescapeText(day ?? ''), total]
  }))
}
