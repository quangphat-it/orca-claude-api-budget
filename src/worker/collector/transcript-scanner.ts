// Finds Claude Code transcripts under each profile's `projects` folder (subagent `subagents/`
// folders included) and feeds their new lines to the parser.
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseTranscriptLine, type ParseOutcome } from '../../core/usage/transcript-record.ts'
import { readAppendedLines, type FileCheckpoint } from './tail-reader.ts'

export type SourceStatus = 'ok' | 'not-found' | 'permission-denied' | 'error'

export type ScanReport = {
  status: SourceStatus
  filesSeen: number
  filesRead: number
  filesRestarted: number
  linesRead: number
  /** Sanitized: error codes and file counts only, never contents. */
  errors: string[]
}

export type TranscriptSource = { profileId: string; projectsDir: string }

/** The Claude config folder: the setting, else `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function resolveSource(configuredDir: string, env: NodeJS.ProcessEnv): TranscriptSource {
  const root = resolve(configuredDir.trim() || env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'))
  const profileId = createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 8)
  return { profileId, projectsDir: join(root, 'projects') }
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN'
}

async function listTranscripts(directory: string, found: string[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await listTranscripts(path, found)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      found.push(path)
    }
  }
}

export async function scanTranscripts(
  source: TranscriptSource,
  checkpoints: Map<string, FileCheckpoint>,
  onOutcome: (outcome: ParseOutcome) => void
): Promise<ScanReport> {
  const report: ScanReport = { status: 'ok', filesSeen: 0, filesRead: 0, filesRestarted: 0, linesRead: 0, errors: [] }
  const files: string[] = []
  try {
    await listTranscripts(source.projectsDir, files)
  } catch (error) {
    const code = errorCode(error)
    report.status = code === 'ENOENT' ? 'not-found' : code === 'EACCES' || code === 'EPERM' ? 'permission-denied' : 'error'
    report.errors.push(`list projects: ${code}`)
    return report
  }
  report.filesSeen = files.length
  for (const path of files) {
    await scanFile(source, path, checkpoints, onOutcome, report)
  }
  forgetDeletedFiles(checkpoints, new Set(files))
  return report
}

async function scanFile(
  source: TranscriptSource,
  path: string,
  checkpoints: Map<string, FileCheckpoint>,
  onOutcome: (outcome: ParseOutcome) => void,
  report: ScanReport
): Promise<void> {
  try {
    const result = await readAppendedLines(path, checkpoints.get(path), (line) =>
      onOutcome(parseTranscriptLine(line, source.profileId))
    )
    checkpoints.set(path, result.checkpoint)
    if (result.linesRead > 0) report.filesRead += 1
    if (result.restarted) report.filesRestarted += 1
    report.linesRead += result.linesRead
  } catch (error) {
    // A file removed between listing and reading is normal; anything else is reported.
    const code = errorCode(error)
    if (code !== 'ENOENT') report.errors.push(`read transcript: ${code}`)
  }
}

function forgetDeletedFiles(checkpoints: Map<string, FileCheckpoint>, present: Set<string>): void {
  for (const path of checkpoints.keys()) {
    if (!present.has(path)) checkpoints.delete(path)
  }
}
