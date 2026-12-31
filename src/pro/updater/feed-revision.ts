/**
 * Persistent anti-replay revision floor for signed enterprise desktop update feeds.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicFile } from '../atomic-file.ts'

export function readPersistedFeedRevision(downloadDir: string, scopeKey: string): number {
  const revisionFile = join(downloadDir, 'feed-revision.json')
  let raw: string | undefined
  try {
    raw = readFileSync(revisionFile, 'utf8')
  } catch (_missingRevFile) {
    // First check or unreadable cache falls back to in-memory and desired-state floor.
  }
  let parsed: { scope?: unknown; revision?: unknown } | undefined
  if (raw !== undefined) {
    try {
      parsed = JSON.parse(raw) as { scope?: unknown; revision?: unknown }
    } catch (_badRevJson) {
      // Corrupt cache falls back to in-memory and desired-state floor.
    }
  }
  return parsed?.scope === scopeKey
    && typeof parsed.revision === 'number'
    && Number.isSafeInteger(parsed.revision)
    && parsed.revision >= 0
    ? parsed.revision
    : 0
}

export function writePersistedFeedRevision(downloadDir: string, scopeKey: string, revision: number): void {
  const revisionFile = join(downloadDir, 'feed-revision.json')
  try {
    writeAtomicFile(revisionFile, JSON.stringify({ scope: scopeKey, revision }))
  } catch (_persistRevErr) {
    // In-memory floor remains active if download directory is transiently unwritable.
  }
}

export function enforceFeedRevisionFloor(options: {
  downloadDir: string
  scopeKey: string
  revision: number
  trustMinRevision?: number
  inMemoryMinRevision?: number
  chinese: boolean
}): number {
  const persisted = readPersistedFeedRevision(options.downloadDir, options.scopeKey)
  const minRev = Math.max(options.trustMinRevision ?? 0, options.inMemoryMinRevision ?? 0, persisted)
  if (options.revision < minRev) {
    throw new Error(options.chinese
      ? `检测到旧版本更新清单重放（revision ${String(options.revision)} < ${String(minRev)}），已拒绝应用。`
      : `Rejected replayed enterprise update feed (revision ${String(options.revision)} < ${String(minRev)}).`)
  }
  if (options.revision > persisted) writePersistedFeedRevision(options.downloadDir, options.scopeKey, options.revision)
  return options.revision
}
