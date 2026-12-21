// Reads only the complete lines appended to a JSONL file since its checkpoint. A trailing line
// without a newline is left for the next read, since Claude Code may still be writing it.
// Never writes to the file.
import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'

export type FileCheckpoint = {
  offset: number
  size: number
  mtimeMs: number
  ino: string
  /** Hash of the first `headLength` bytes, to notice a file replaced under the same name. */
  head: string
  headLength: number
}

export type TailResult = {
  checkpoint: FileCheckpoint
  /** True when the file was read again from the start (truncated, rotated or replaced). */
  restarted: boolean
  linesRead: number
}

const HEAD_BYTES = 1024
const CHUNK_BYTES = 1024 * 1024
const NEWLINE = 0x0a

export async function readAppendedLines(
  path: string,
  previous: FileCheckpoint | undefined,
  onLine: (line: string) => void
): Promise<TailResult> {
  const info = await stat(path, { bigint: true })
  const size = Number(info.size)
  const ino = info.ino.toString()
  const mtimeMs = Number(info.mtimeMs)
  const handle = await open(path, 'r')
  try {
    const headLength = Math.min(size, HEAD_BYTES)
    const head = await hashHead(handle, headLength)
    const restarted = previous !== undefined && !(await continuesFrom(handle, previous, { size, ino, headLength }))
    if (previous && !restarted && previous.size === size && previous.mtimeMs === mtimeMs) {
      return { checkpoint: previous, restarted: false, linesRead: 0 }
    }
    const start = previous && !restarted ? previous.offset : 0
    const { offset, linesRead } = await readLines(handle, start, size, onLine)
    return { checkpoint: { offset, size, mtimeMs, ino, head, headLength }, restarted, linesRead }
  } finally {
    await handle.close()
  }
}

type FileHandle = Awaited<ReturnType<typeof open>>

async function continuesFrom(
  handle: FileHandle,
  previous: FileCheckpoint,
  current: { size: number; ino: string; headLength: number }
): Promise<boolean> {
  if (current.size < previous.offset || current.ino !== previous.ino || current.headLength < previous.headLength) {
    return false
  }
  return (await hashHead(handle, previous.headLength)) === previous.head
}

async function hashHead(handle: FileHandle, length: number): Promise<string> {
  const buffer = Buffer.alloc(length)
  if (length > 0) await handle.read(buffer, 0, length, 0)
  return createHash('sha1').update(buffer).digest('hex')
}

async function readLines(
  handle: FileHandle,
  start: number,
  end: number,
  onLine: (line: string) => void
): Promise<{ offset: number; linesRead: number }> {
  let consumed = start
  let position = start
  let carry: Buffer = Buffer.alloc(0)
  let linesRead = 0
  while (position < end) {
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, end - position))
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) break
    position += bytesRead
    const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
    let lineStart = 0
    for (let index = data.indexOf(NEWLINE); index !== -1; index = data.indexOf(NEWLINE, lineStart)) {
      const line = data.toString('utf8', lineStart, index).replace(/\r$/, '')
      if (line.length > 0) onLine(line)
      linesRead += 1
      lineStart = index + 1
    }
    carry = Buffer.from(data.subarray(lineStart))
    consumed = position - carry.length
  }
  return { offset: consumed, linesRead }
}
