/**
 * Housekeeping: what the server keeps, and for how long.
 *
 * - Sign-in leftovers (expired flows, codes, access tokens, ended sessions)
 *   go as soon as they can no longer be used.
 * - Per-request gateway records go after `DSMATRIX_REQUEST_RETENTION_DAYS`
 *   (400 by default: a year of month-over-month comparisons).
 * - The audit log is kept for good unless `DSMATRIX_AUDIT_RETENTION_DAYS` is set.
 *   Pruning keeps the chain checkable: the hash of the last removed event is
 *   written down as a checkpoint, and verification starts from it, so cutting
 *   events off the start without a checkpoint is still detected.
 * @module @dsmatrix/server/retention
 */

import { lstat, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { appendAudit, lockAuditChain } from './audit.ts'
import { leaderLockId, retryTransaction, type Db } from './db.ts'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const REQUEST_SELECT_BATCH = 1_000
const REQUEST_DELETE_CHUNK = 200
const STALE_TEMP_MAX_AGE_MS = HOUR_MS

/** Remove interrupted `.tmp-*` upload files older than `maxAgeMs` so active uploads on shared storage are preserved. */
export async function pruneStaleTempFiles(dir: string, maxAgeMs = STALE_TEMP_MAX_AGE_MS, now = Date.now()): Promise<number> {
  let removed = 0
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    // Directory may not exist yet before the first upload.
    return 0
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.startsWith('.tmp-')) continue
    const filePath = join(dir, entry.name)
    const info = await lstat(filePath).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isFile() || now - info.mtimeMs <= maxAgeMs) continue
    const deleted = await unlink(filePath).then(
      () => true,
      (unlinkErr: unknown) => {
        const code = typeof unlinkErr === 'object' && unlinkErr !== null && 'code' in unlinkErr ? unlinkErr.code : undefined
        if (code !== 'ENOENT') console.warn('[retention] failed to unlink stale temp file', filePath, unlinkErr)
        return false
      },
    )
    if (deleted) removed += 1
  }
  return removed
}

async function deleteRequestsInBatches(db: Db, tenantId: string, table: 'gateway_requests' | 'mcp_requests', cutoff: number): Promise<number> {
  let deleted = 0
  for (;;) {
    const rows = await db.all<{ id: string }>(
      `SELECT id FROM ${table} WHERE tenant_id = $1 AND started_at < $2 LIMIT ${String(REQUEST_SELECT_BATCH)}`,
      [tenantId, cutoff],
    )
    if (rows.length === 0) break
    for (let i = 0; i < rows.length; i += REQUEST_DELETE_CHUNK) {
      const slice = rows.slice(i, i + REQUEST_DELETE_CHUNK).map(row => row.id)
      const placeholders = slice.map((_, idx) => '$' + String(idx + 2)).join(', ')
      deleted += await db.run(
        `DELETE FROM ${table} WHERE tenant_id = $1 AND id IN (${placeholders})`,
        [tenantId, ...slice],
      )
    }
    if (rows.length < REQUEST_SELECT_BATCH) break
  }
  return deleted
}

async function deleteExpiredDeviceProofsInBatches(db: Db, tenantId: string, now: number): Promise<number> {
  let deleted = 0
  for (;;) {
    const rows = await db.all<{ proof_hash: string }>(
      `SELECT proof_hash FROM used_device_proofs WHERE tenant_id = $1 AND expires_at < $2 LIMIT ${String(REQUEST_SELECT_BATCH)}`,
      [tenantId, now],
    )
    if (rows.length === 0) break
    for (let i = 0; i < rows.length; i += REQUEST_DELETE_CHUNK) {
      const slice = rows.slice(i, i + REQUEST_DELETE_CHUNK).map(row => row.proof_hash)
      const placeholders = slice.map((_, idx) => '$' + String(idx + 2)).join(', ')
      deleted += await db.run(
        `DELETE FROM used_device_proofs WHERE tenant_id = $1 AND proof_hash IN (${placeholders})`,
        [tenantId, ...slice],
      )
    }
    if (rows.length < REQUEST_SELECT_BATCH) break
  }
  return deleted
}

export interface RetentionConfig {
  /** Days of per-request gateway records; 0 keeps them. */
  requestDays: number
  /** Days of audit events; 0 keeps them. */
  auditDays: number
  /** Directories containing shared-volume `.tmp-*` upload artifacts to prune once stale. */
  tempDirs?: readonly string[]
  /** Optional enterprise knowledge base housekeeping hook (soft-deleted docs, orphan tmp files, delayed CAS GC). */
  runKnowledgeRetention?: (now: number) => Promise<void>
  /** Optional incremental search index backfill hook for upgraded knowledge base documents. */
  backfillKnowledgeSearch?: () => Promise<void>
  /** Optional automation run / event / orphan artifact blob retention hook. */
  runAutomationRetention?: (now: number) => Promise<void>
  /** Optional workspace retention hook (offboarded workspace & orphan volume/PVC purge). */
  runWorkspaceRetention?: (now: number) => Promise<void>
  /** Optional IM gateway housekeeping hook (expired dedup keys, bind codes, terminal outbox rows). */
  runImRetention?: (now: number) => Promise<void>
}

export interface RetentionResult {
  signIn: number
  requests: number
  audit: number
  deviceProofs: number
  staleTempFiles: number
}

export async function runRetention(db: Db, tenantId: string, config: RetentionConfig, now = Date.now()): Promise<RetentionResult> {
  let signIn = 0
  signIn += await db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND expires_at < $2', [tenantId, now])
  signIn += await db.run('DELETE FROM auth_codes WHERE tenant_id = $1 AND expires_at < $2', [tenantId, now])
  signIn += await db.run('DELETE FROM device_auth_codes WHERE tenant_id = $1 AND expires_at < $2', [tenantId, now])
  signIn += await db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND expires_at < $2', [tenantId, now])
  // Ended sessions stay a while so a reused refresh token is still recognised.
  signIn += await db.run('DELETE FROM sessions WHERE tenant_id = $1 AND (expires_at < $2 OR revoked = 1) AND created_at < $3', [tenantId, now, now - 30 * DAY_MS])
  const deviceProofs = await deleteExpiredDeviceProofsInBatches(db, tenantId, now)

  let requests = 0
  if (config.requestDays > 0) {
    const cutoff = now - config.requestDays * DAY_MS
    requests += await deleteRequestsInBatches(db, tenantId, 'gateway_requests', cutoff)
    requests += await deleteRequestsInBatches(db, tenantId, 'mcp_requests', cutoff)
  }

  let audit = 0
  if (config.auditDays > 0) {
    audit = await retryTransaction(db, async (tx) => {
      await lockAuditChain(tx, tenantId)
      // Never remove the newest event: the chain needs a tip to append to.
      const tip = await tx.get<{ seq: number }>('SELECT seq FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1', [tenantId])
      if (tip === undefined) return 0
      const firstRetained = await tx.get<{ seq: number }>(
        'SELECT seq FROM audit_events WHERE tenant_id = $1 AND (received_at >= $2 OR received_at IS NULL) ORDER BY seq LIMIT 1',
        [tenantId, now - config.auditDays * DAY_MS])
      const last = await tx.get<{ seq: number; hash: string }>(
        'SELECT seq, hash FROM audit_events WHERE tenant_id = $1 AND seq < $2 ORDER BY seq DESC LIMIT 1',
        [tenantId, Math.min(firstRetained?.seq ?? tip.seq, tip.seq)])
      if (last === undefined) return 0
      await tx.run('DELETE FROM audit_checkpoints WHERE tenant_id = $1', [tenantId])
      await tx.run('INSERT INTO audit_checkpoints (tenant_id, seq, hash, pruned_at) VALUES ($1, $2, $3, $4)', [tenantId, last.seq, last.hash, now])
      return tx.run('DELETE FROM audit_events WHERE tenant_id = $1 AND seq <= $2', [tenantId, last.seq])
    }, { isolation: 'read_committed' })
    if (audit > 0) await appendAudit(db, tenantId, { actorType: 'system', action: 'audit.pruned', detail: { events: audit, olderThanDays: config.auditDays } })
  }
  let staleTempFiles = 0
  for (const dir of config.tempDirs ?? []) {
    staleTempFiles += await pruneStaleTempFiles(dir, STALE_TEMP_MAX_AGE_MS, now)
  }
  if (config.runKnowledgeRetention !== undefined) {
    await config.runKnowledgeRetention(now)
  }
  if (config.backfillKnowledgeSearch !== undefined) {
    await config.backfillKnowledgeSearch()
  }
  if (config.runAutomationRetention !== undefined) {
    await config.runAutomationRetention(now)
  }
  if (config.runWorkspaceRetention !== undefined) {
    await config.runWorkspaceRetention(now)
  }
  if (config.runImRetention !== undefined) {
    await config.runImRetention(now)
  }
  return { signIn, requests, audit, deviceProofs, staleTempFiles }
}

/** Run now and then every hour after the previous pass finishes until stopped. */
export function startRetention(db: Db, tenantId: string, config: RetentionConfig): () => Promise<void> {
  const lockId = leaderLockId(tenantId, 'retention')
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<unknown> = Promise.resolve()
  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(run, HOUR_MS)
    timer.unref()
  }
  const executePass = async (): Promise<void> => {
    if (db.withLeaderLock !== undefined) {
      await db.withLeaderLock(lockId, async () => {
        await runRetention(db, tenantId, config)
      })
      return
    }
    await runRetention(db, tenantId, config)
  }
  const run = (): void => {
    if (stopped) return
    running = executePass()
      .catch((error: unknown) => { console.error('[retention]', error) })
      .finally(() => { schedule() })
  }
  run()
  return async () => {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    await running
  }
}
