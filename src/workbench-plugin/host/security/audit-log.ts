import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import type { SecurityEventRecord } from '@dsmatrix/security-policy'

export const SECURITY_AUDIT_DIRNAME = 'security-audit'
const MAX_DAILY_LOG_BYTES = 2 * 1024 * 1024
const RETENTION_DAYS = 30
const MAX_ENTERPRISE_QUEUE_LINES = 500
const KEEP_ENTERPRISE_QUEUE_LINES = 400
const QUEUE_LOCK_STALE_MS = 10_000
const QUEUE_LOCK_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4))
// Tag lock tokens with a host/container fingerprint so shared bind mounts never run local PID checks on remote locks.
const LOCK_HOST_ID = createHash('sha256').update(hostname(), 'utf8').digest('hex').slice(0, 8)

interface LockOwnerInfo {
  readonly pid: number
  readonly hostId?: string
}

function parseLockOwner(raw: string): LockOwnerInfo | undefined {
  const match = /^(\d+)(?::[0-9a-f]+(?::([0-9a-f]{8}))?)?$/u.exec(raw.trim())
  if (match === null || match[1] === undefined) return undefined
  const pid = Number(match[1])
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  return match[2] !== undefined ? { pid, hostId: match[2] } : { pid }
}

function isLockOwnerDefinitivelyDead(owner: LockOwnerInfo | undefined): boolean {
  if (owner === undefined) return false
  if (owner.hostId !== undefined && owner.hostId !== LOCK_HOST_ID) return false
  return !isLockOwnerPidAlive(owner.pid)
}

export function isLockOwnerPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

function safeLstat(targetPath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(targetPath)
  } catch (_lstatErr) {
    return undefined
  }
}

function safeReadLockContent(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, 'utf8').trim()
  } catch (_readLockErr) {
    return undefined
  }
}

function safeUnlinkLock(lockPath: string): boolean {
  try {
    unlinkSync(lockPath)
    return true
  } catch (_unlinkErr) {
    return false
  }
}

export function isFreshQueueFileLock(queueFilePath: string, maxAgeMs = QUEUE_LOCK_STALE_MS): boolean {
  const lockPath = `${queueFilePath}.lock`
  const st = safeLstat(lockPath)
  if (st === undefined || st.isSymbolicLink() || !st.isFile()) return false
  if (Date.now() - Number(st.mtimeMs) > maxAgeMs) return false
  const content = safeReadLockContent(lockPath)
  if (content !== undefined) {
    const owner = parseLockOwner(content)
    if (isLockOwnerDefinitivelyDead(owner)) return false
  }
  return true
}

export function withQueueFileLock<T>(queueFilePath: string, fn: () => T): T {
  mkdirSync(dirname(queueFilePath), { recursive: true })
  const lockPath = `${queueFilePath}.lock`
  const lockToken = `${String(process.pid)}:${randomBytes(6).toString('hex')}:${LOCK_HOST_ID}`
  const deadline = Date.now() + 2_000
  let acquired = false
  while (Date.now() < deadline) {
    try {
      writeFileSync(lockPath, lockToken, { flag: 'wx', mode: 0o600 })
      acquired = true
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw err
      const st = safeLstat(lockPath)
      if (st === undefined) continue
      if (st.isSymbolicLink()) {
        safeUnlinkLock(lockPath)
        continue
      }
      const existingContent = safeReadLockContent(lockPath)
      const owner = existingContent !== undefined ? parseLockOwner(existingContent) : undefined
      const isExpired = Date.now() - Number(st.mtimeMs) > QUEUE_LOCK_STALE_MS
      const isDeadOwner = isLockOwnerDefinitivelyDead(owner)
      if (isExpired || isDeadOwner) {
        // Re-verify lock content before unlinking so two concurrent waiters cannot delete a newly acquired fresh lock.
        const currentContent = safeReadLockContent(lockPath)
        const currentStat = safeLstat(lockPath)
        if (
          currentStat !== undefined
          && !currentStat.isSymbolicLink()
          && currentStat.ino === st.ino
          && currentStat.mtimeMs === st.mtimeMs
          && existingContent !== undefined
          && currentContent === existingContent
        ) {
          safeUnlinkLock(lockPath)
        }
        continue
      }
      Atomics.wait(QUEUE_LOCK_WAIT_ARRAY, 0, 0, 15)
    }
  }
  if (!acquired) {
    throw Object.assign(new Error(`Timed out acquiring queue file lock: ${lockPath}`), {
      code: 'ERR_QUEUE_LOCK_TIMEOUT',
    })
  }
  try {
    return fn()
  } finally {
    if (safeReadLockContent(lockPath) === lockToken) {
      safeUnlinkLock(lockPath)
    }
  }
}

function todayKey(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${String(y)}-${m}-${d}`
}

function safeReaddir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath)
  } catch (_readDirErr) {
    return []
  }
}

function safeStat(targetPath: string): ReturnType<typeof statSync> | undefined {
  try {
    return statSync(targetPath)
  } catch (_statErr) {
    return undefined
  }
}

function safeRemoveFile(targetPath: string): boolean {
  try {
    rmSync(targetPath, { force: true })
    return true
  } catch (_rmErr) {
    return false
  }
}

function pruneOldAuditFiles(auditDir: string, nowMs = Date.now()): void {
  const cutoff = nowMs - RETENTION_DAYS * 24 * 60 * 60 * 1000
  for (const entry of safeReaddir(auditDir)) {
    if (!entry.endsWith('.jsonl')) continue
    const full = join(auditDir, entry)
    const st = safeLstat(full)
    if (st === undefined) continue
    if (st.isSymbolicLink()) {
      safeUnlinkLock(full)
      continue
    }
    if (st.isFile() && st.mtimeMs < cutoff) {
      safeUnlinkLock(full)
    }
  }
}

function trimLocalDailyFileIfNeeded(filePath: string): void {
  const st = safeStat(filePath)
  if (st === undefined || st.size < MAX_DAILY_LOG_BYTES) return
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (_readErr) {
    return
  }
  const lines = raw.split('\n').filter(Boolean)
  const kept = lines.slice(-1_000).join('\n') + '\n'
  const tmp = `${filePath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, kept, { flag: 'wx', mode: 0o600 })
  } catch (_writeTmpErr) {
    return
  }
  try {
    renameSync(tmp, filePath)
  } catch (_renameErr) {
    // Clean up temp file if atomic rotation fails on a busy handle.
    safeRemoveFile(tmp)
  }
}

function writeEnterpriseQueueEntry(
  queueFilePath: string,
  entry: {
    at: string
    action: 'security.blocked' | 'security.redacted' | 'security.detected' | 'security.prompted'
    target: string
    detail: Record<string, string | number | boolean>
  },
): void {
  mkdirSync(dirname(queueFilePath), { recursive: true })
  withQueueFileLock(queueFilePath, () => {
    let lines: string[] = []
    if (existsSync(queueFilePath)) {
      lines = readFileSync(queueFilePath, 'utf8').split('\n').filter(Boolean)
    }
    if (lines.length >= MAX_ENTERPRISE_QUEUE_LINES) {
      const dropCount = lines.length - KEEP_ENTERPRISE_QUEUE_LINES + 1
      const dropped = lines.slice(0, dropCount)
      const kept = lines.slice(dropCount)
      let firstDroppedAt = entry.at
      let lastDroppedAt = entry.at
      let existingDroppedCount = 0
      const parsedKept: string[] = []

      for (const line of dropped) {
        try {
          const obj = JSON.parse(line) as { at?: unknown; action?: unknown; detail?: { droppedCount?: unknown; firstDroppedAt?: unknown } }
          if (obj.action === 'security.queue_dropped' && typeof obj.detail?.droppedCount === 'number') {
            existingDroppedCount += obj.detail.droppedCount
            if (typeof obj.detail.firstDroppedAt === 'string') firstDroppedAt = obj.detail.firstDroppedAt
          } else {
            existingDroppedCount += 1
            if (typeof obj.at === 'string') {
              if (firstDroppedAt === entry.at) firstDroppedAt = obj.at
              lastDroppedAt = obj.at
            }
          }
        } catch (_corruptLineErr) {
          existingDroppedCount += 1
        }
      }
      for (const line of kept) parsedKept.push(line)

      const summaryLine = JSON.stringify({
        at: new Date().toISOString(),
        action: 'security.queue_dropped',
        target: 'client-security-queue',
        detail: {
          droppedCount: existingDroppedCount,
          firstDroppedAt,
          lastDroppedAt,
        },
      })
      const nextContent = [summaryLine, ...parsedKept, JSON.stringify(entry)].join('\n') + '\n'
      const tmp = `${queueFilePath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
      writeFileSync(tmp, nextContent, { flag: 'wx', mode: 0o600 })
      try {
        renameSync(tmp, queueFilePath)
      } catch (renameErr) {
        safeRemoveFile(tmp)
        throw renameErr
      }
      return
    }
    appendFileSync(queueFilePath, JSON.stringify(entry) + '\n', { mode: 0o600 })
  })
}

export function appendEnterpriseQueueEvent(
  queueFilePath: string,
  entry: {
    at: string
    action: 'security.blocked' | 'security.redacted' | 'security.detected' | 'security.prompted'
    target: string
    detail: Record<string, string | number | boolean>
  },
): void {
  try {
    writeEnterpriseQueueEntry(queueFilePath, entry)
  } catch (queueWriteErr) {
    // Never fail tool guard if disk log is unavailable, but emit a single diagnostic warning.
    console.warn('[security-audit] failed to append enterprise queue event:', queueWriteErr instanceof Error ? queueWriteErr.message : String(queueWriteErr))
  }
}

export function readRecentLocalSecurityEvents(clientHome: string, limit = 50): SecurityEventRecord[] {
  const auditDir = join(clientHome, SECURITY_AUDIT_DIRNAME)
  if (!existsSync(auditDir)) return []
  try {
    const files = readdirSync(auditDir)
      .filter(f => f.endsWith('.jsonl'))
      .sort((a, b) => b.localeCompare(a))
    const out: SecurityEventRecord[] = []
    for (const file of files) {
      if (out.length >= limit) break
      const raw = readFileSync(join(auditDir, file), 'utf8')
      const lines = raw.split('\n').filter(Boolean).reverse()
      for (const line of lines) {
        if (out.length >= limit) break
        let parsed: SecurityEventRecord | undefined
        try {
          parsed = JSON.parse(line) as SecurityEventRecord
        } catch (_malformedAuditLine) {
          // Skip malformed JSONL line while preserving remaining audit entries.
        }
        if (parsed !== undefined && typeof parsed.eventId === 'string' && typeof parsed.ruleId === 'string') {
          out.push(parsed)
        }
      }
    }
    return out
  } catch {
    return []
  }
}

export function clearLocalSecurityAuditLogs(clientHome: string): number {
  const auditDir = join(clientHome, SECURITY_AUDIT_DIRNAME)
  if (!existsSync(auditDir)) return 0
  let removed = 0
  for (const entry of safeReaddir(auditDir)) {
    if (!entry.endsWith('.jsonl')) continue
    if (safeRemoveFile(join(auditDir, entry))) {
      removed += 1
    }
  }
  return removed
}

export interface LocalSecurityAuditLogger {
  record(event: SecurityEventRecord): void
  recent(limit?: number): SecurityEventRecord[]
}

export function createLocalSecurityAuditLogger(options: {
  clientHome: string
  enterpriseLogPath?: string
}): LocalSecurityAuditLogger {
  const auditDir = join(options.clientHome, SECURITY_AUDIT_DIRNAME)
  const ring: SecurityEventRecord[] = []
  let lastPruneDay = ''

  const persistLocalAuditEvent = (event: SecurityEventRecord): void => {
    mkdirSync(auditDir, { recursive: true })
    const day = todayKey()
    if (day !== lastPruneDay) {
      lastPruneDay = day
      pruneOldAuditFiles(auditDir)
    }
    const dailyFile = join(auditDir, `${day}.jsonl`)
    trimLocalDailyFileIfNeeded(dailyFile)
    appendFileSync(dailyFile, JSON.stringify(event) + '\n', { mode: 0o600 })
  }

  return {
    record(event: SecurityEventRecord): void {
      ring.unshift(event)
      if (ring.length > 100) ring.length = 100

      try {
        persistLocalAuditEvent(event)
      } catch (_localLogErr) {
        // Keep tool execution non-blocking on local log errors.
      }

      if (
        options.enterpriseLogPath !== undefined
        && options.enterpriseLogPath !== ''
        && (
          event.action === 'security.blocked'
          || event.action === 'security.redacted'
          || event.action === 'security.detected'
          || event.action === 'security.prompted'
        )
      ) {
        const detail: Record<string, string | number | boolean> = {
          eventId: event.eventId,
          ruleId: event.ruleId,
          category: event.category,
          source: event.source,
          ...(event.tool !== undefined ? { tool: event.tool.slice(0, 120) } : {}),
          ...(event.targetType !== undefined ? { targetType: event.targetType.slice(0, 80) } : {}),
          ...(event.matchCount !== undefined ? { matchCount: event.matchCount } : {}),
          ...(event.hmacFingerprint !== undefined ? { hmacFingerprint: event.hmacFingerprint } : {}),
        }
        appendEnterpriseQueueEvent(options.enterpriseLogPath, {
          at: event.at,
          action: event.action,
          target: (event.tool ?? event.ruleId).slice(0, 120),
          detail,
        })
      }
    },
    recent(limit = 50): SecurityEventRecord[] {
      return ring.slice(0, limit)
    },
  }
}
