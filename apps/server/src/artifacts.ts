/**
 * Content-addressed storage pool for headless task run artifacts (`artifact_blobs`
 * and `task_run_artifacts`), physically separated from the enterprise knowledge base.
 * @module @dsmatrix/server/artifacts
 */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, lstat, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { newId, randomToken } from './crypto.ts'
import { retryTransaction, type Db } from './db.ts'
import { HttpError } from './http.ts'

export const MAX_ARTIFACT_FILE_BYTES = 100 * 1024 * 1024
export const MAX_ARTIFACTS_PER_RUN = 100
export const ARTIFACT_GC_GRACE_MS = 3_600_000

const SHA256_RE = /^[0-9a-f]{64}$/
const DAY_MS = 86_400_000
const DELETE_BATCH_SIZE = 500
const DELETE_CHUNK_SIZE = 100

// Per-storageKey mutex serializes physical blob placement/DB registration against retention unlink.
const artifactBlobLocks = new Map<string, Promise<void>>()

async function withArtifactBlobLock<T>(storageKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = artifactBlobLocks.get(storageKey) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolveLock) => { release = resolveLock })
  const tail = prev.then(() => next)
  artifactBlobLocks.set(storageKey, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (artifactBlobLocks.get(storageKey) === tail) artifactBlobLocks.delete(storageKey)
  }
}

export interface StoredArtifactBlob {
  sha256: string
  sizeBytes: number
  storageKey: string
  deduplicated: boolean
}

export interface TaskRunArtifactRecord {
  id: string
  tenant_id: string
  run_id: string
  rel_path: string
  sha256: string
  size_bytes: number
  mime_type: string | null
  kb_space_id: string | null
  kb_document_id: string | null
  created_at: number
}

function hasInvalidArtifactPartChar(part: string): boolean {
  for (let i = 0; i < part.length; i += 1) {
    const code = part.charCodeAt(i)
    const ch = part[i]
    if (code <= 0x1f || code === 0x7f || ch === '<' || ch === '>' || ch === ':' || ch === '"' || ch === '|' || ch === '?' || ch === '*') {
      return true
    }
  }
  return false
}

export function normalizeArtifactRelPath(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/^\/+/u, '')
  if (trimmed === '' || trimmed.length > 512) {
    throw new HttpError(400, 'invalid_artifact_path', 'artifact relPath must be 1-512 characters')
  }
  const parts = trimmed.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..' || hasInvalidArtifactPartChar(part)) {
      throw new HttpError(400, 'invalid_artifact_path', 'artifact relPath contains invalid segments or characters')
    }
  }
  return parts.join('/')
}

export function inferArtifactMimeType(relPath: string, provided?: string): string {
  if (provided !== undefined && provided.trim() !== '' && provided.length <= 128 && !/[\r\n]/u.test(provided)) {
    const trimmed = provided.trim()
    const baseMime = (trimmed.split(';')[0] ?? '').trim().toLowerCase()
    if (baseMime !== '' && baseMime !== 'application/octet-stream') {
      return trimmed
    }
  }
  const ext = extname(relPath).toLowerCase()
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.csv': 'text/csv; charset=utf-8',
    '.tsv': 'text/tab-separated-values; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.yaml': 'application/yaml; charset=utf-8',
    '.yml': 'application/yaml; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.zip': 'application/zip',
    '.html': 'text/html; charset=utf-8',
  }
  return map[ext] ?? 'application/octet-stream'
}

function blobStorageKey(sha256: string): string {
  return sha256.slice(0, 2) + '/' + sha256
}

function isPathInsideDir(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function resolveBlobPath(artifactsDir: string, storageKey: string): string {
  const root = resolve(artifactsDir)
  const full = resolve(root, storageKey)
  if (!isPathInsideDir(full, root)) {
    throw new HttpError(400, 'invalid_storage_key')
  }
  return full
}

async function assertShardDirFenced(artifactsDir: string, finalPath: string): Promise<string> {
  await mkdir(artifactsDir, { recursive: true })
  const realRoot = await realpath(artifactsDir)
  const shardDir = dirname(finalPath)
  if (!isPathInsideDir(shardDir, resolve(artifactsDir))) {
    throw new HttpError(400, 'invalid_storage_key')
  }
  try {
    const st = await lstat(shardDir)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new HttpError(400, 'invalid_storage_key', 'artifact shard directory is not a regular directory')
    }
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
    if (code !== 'ENOENT') throw err
    await mkdir(shardDir, { recursive: true })
  }
  const realShard = await realpath(shardDir)
  if (!isPathInsideDir(realShard, realRoot)) {
    throw new HttpError(400, 'invalid_storage_key', 'artifact shard directory escapes artifacts root')
  }
  return realRoot
}

async function unlinkIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
    if (code !== 'ENOENT') throw err
  }
}

async function upsertArtifactBlobRow(
  db: Db,
  tenantId: string,
  sha256: string,
  sizeBytes: number,
  storageKey: string,
  now: number,
): Promise<boolean> {
  return retryTransaction(db, async (tx) => {
    const existing = await tx.get<{ sha256: string }>(
      'SELECT sha256 FROM artifact_blobs WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, sha256],
    )
    await tx.run(
      `INSERT INTO artifact_blobs (tenant_id, sha256, size_bytes, storage_key, created_at, last_referenced_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (tenant_id, sha256) DO UPDATE SET
         last_referenced_at = CASE
           WHEN excluded.last_referenced_at > artifact_blobs.last_referenced_at
           THEN excluded.last_referenced_at
           ELSE artifact_blobs.last_referenced_at
         END`,
      [tenantId, sha256, sizeBytes, storageKey, now],
    )
    return existing !== undefined
  }, { isolation: 'read_committed' })
}

async function placeTempBlobAtFinal(
  artifactsDir: string,
  tmpPath: string,
  finalPath: string,
  expectedSize: number,
): Promise<void> {
  await assertShardDirFenced(artifactsDir, finalPath)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await link(tmpPath, finalPath)
      return
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
      if (code === 'EEXIST') {
        try {
          const info = await lstat(finalPath)
          if (info.isSymbolicLink()) {
            throw new HttpError(409, 'artifact_blob_symlink_rejected', 'artifact blob target cannot be a symlink')
          }
          if (info.isFile() && info.size === expectedSize) return
        } catch (statErr) {
          const statCode = typeof statErr === 'object' && statErr !== null && 'code' in statErr ? statErr.code : undefined
          if (statCode === 'ENOENT' && attempt === 0) continue
          throw statErr
        }
        await unlinkIfExists(finalPath).catch(() => undefined)
        continue
      }
      await rename(tmpPath, finalPath)
      return
    }
  }
  throw new HttpError(409, 'artifact_blob_write_conflict', 'failed to place artifact blob atomically after retries')
}

export async function putArtifactBlobFromBuffer(
  db: Db,
  tenantId: string,
  artifactsDir: string,
  data: Buffer,
  now = Date.now(),
): Promise<StoredArtifactBlob> {
  if (data.byteLength > MAX_ARTIFACT_FILE_BYTES) {
    throw new HttpError(413, 'artifact_too_large', 'artifact exceeds maximum allowed size')
  }
  const sha256 = createHash('sha256').update(data).digest('hex')
  const storageKey = blobStorageKey(sha256)
  const finalPath = resolveBlobPath(artifactsDir, storageKey)
  await mkdir(artifactsDir, { recursive: true })
  const tmpPath = join(artifactsDir, `.tmp-${randomToken(12)}`)
  try {
    await writeFile(tmpPath, data, { flag: 'wx', mode: 0o600 })
    const deduplicated = await withArtifactBlobLock(storageKey, async () => {
      await placeTempBlobAtFinal(artifactsDir, tmpPath, finalPath, data.byteLength)
      return upsertArtifactBlobRow(db, tenantId, sha256, data.byteLength, storageKey, now)
    })
    return { sha256, sizeBytes: data.byteLength, storageKey, deduplicated }
  } finally {
    await unlinkIfExists(tmpPath).catch(() => undefined)
  }
}

export async function putArtifactBlobFromStream(
  db: Db,
  tenantId: string,
  artifactsDir: string,
  source: Readable,
  expectedSha256: string,
  maxBytes = MAX_ARTIFACT_FILE_BYTES,
  now = Date.now(),
): Promise<StoredArtifactBlob> {
  const normalizedExpected = expectedSha256.trim().toLowerCase()
  if (!SHA256_RE.test(normalizedExpected)) {
    source.resume()
    throw new HttpError(400, 'invalid_content_sha256', 'x-dsmatrix-content-sha256 must be a 64-char hex digest')
  }
  await mkdir(artifactsDir, { recursive: true })
  const tmpPath = join(artifactsDir, `.tmp-${randomToken(12)}`)
  const hasher = createHash('sha256')
  let totalBytes = 0
  try {
    const writer = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 })
    const meterHash = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.byteLength
        if (totalBytes > maxBytes) {
          callback(new HttpError(413, 'artifact_too_large', 'artifact exceeds maximum allowed size'))
          return
        }
        hasher.update(buf)
        callback(null, buf)
      },
    })
    await pipeline(source, meterHash, writer)
    const sha256 = hasher.digest('hex')
    if (sha256 !== normalizedExpected) {
      throw new HttpError(400, 'sha256_mismatch', 'uploaded artifact content SHA-256 does not match header')
    }
    const storageKey = blobStorageKey(sha256)
    const finalPath = resolveBlobPath(artifactsDir, storageKey)
    const deduplicated = await withArtifactBlobLock(storageKey, async () => {
      await placeTempBlobAtFinal(artifactsDir, tmpPath, finalPath, totalBytes)
      return upsertArtifactBlobRow(db, tenantId, sha256, totalBytes, storageKey, now)
    })
    return { sha256, sizeBytes: totalBytes, storageKey, deduplicated }
  } finally {
    await unlinkIfExists(tmpPath).catch(() => undefined)
  }
}

export async function recordRunArtifact(
  db: Db,
  tenantId: string,
  input: {
    runId: string
    relPath: string
    blob: StoredArtifactBlob
    mimeType?: string
    now?: number
    beforeRecordInTx?: (tx: Db, now: number) => Promise<void>
  },
): Promise<TaskRunArtifactRecord> {
  const relPath = normalizeArtifactRelPath(input.relPath)
  const mimeType = inferArtifactMimeType(relPath, input.mimeType)
  const now = input.now ?? Date.now()
  return retryTransaction(db, async (tx) => {
    if (input.beforeRecordInTx !== undefined) {
      await input.beforeRecordInTx(tx, now)
    }
    const existing = await tx.get<TaskRunArtifactRecord>(
      'SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2 AND rel_path = $3',
      [tenantId, input.runId, relPath],
    )
    if (existing !== undefined) {
      await tx.run(
        'UPDATE task_run_artifacts SET sha256 = $1, size_bytes = $2, mime_type = $3, created_at = $4 WHERE tenant_id = $5 AND id = $6',
        [input.blob.sha256, input.blob.sizeBytes, mimeType, now, tenantId, existing.id],
      )
      return {
        ...existing,
        sha256: input.blob.sha256,
        size_bytes: input.blob.sizeBytes,
        mime_type: mimeType,
        created_at: now,
      }
    }
    const countRow = await tx.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2',
      [tenantId, input.runId],
    )
    if (Number(countRow?.n ?? 0) >= MAX_ARTIFACTS_PER_RUN) {
      throw new HttpError(400, 'artifact_limit_exceeded', 'too many artifacts uploaded for this run')
    }
    const id = newId('art')
    await tx.run(
      `INSERT INTO task_run_artifacts (id, tenant_id, run_id, rel_path, sha256, size_bytes, mime_type, kb_space_id, kb_document_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, $8)
       ON CONFLICT (tenant_id, run_id, rel_path) DO UPDATE SET
         sha256 = excluded.sha256,
         size_bytes = excluded.size_bytes,
         mime_type = excluded.mime_type,
         created_at = excluded.created_at`,
      [id, tenantId, input.runId, relPath, input.blob.sha256, input.blob.sizeBytes, mimeType, now],
    )
    const saved = await tx.get<TaskRunArtifactRecord>(
      'SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2 AND rel_path = $3',
      [tenantId, input.runId, relPath],
    )
    if (saved !== undefined) return saved
    return {
      id,
      tenant_id: tenantId,
      run_id: input.runId,
      rel_path: relPath,
      sha256: input.blob.sha256,
      size_bytes: input.blob.sizeBytes,
      mime_type: mimeType,
      kb_space_id: null,
      kb_document_id: null,
      created_at: now,
    }
  }, { isolation: 'read_committed' })
}

export async function openArtifactStream(
  db: Db,
  tenantId: string,
  artifactsDir: string,
  sha256: string,
): Promise<{ stream: Readable; sizeBytes: number; storageKey: string } | undefined> {
  if (!SHA256_RE.test(sha256)) return undefined
  const row = await db.get<{ storage_key: string; size_bytes: number }>(
    'SELECT storage_key, size_bytes FROM artifact_blobs WHERE tenant_id = $1 AND sha256 = $2',
    [tenantId, sha256],
  )
  if (row === undefined) return undefined
  const fullPath = resolveBlobPath(artifactsDir, row.storage_key)
  try {
    const realRoot = await realpath(artifactsDir)
    const shardInfo = await lstat(dirname(fullPath))
    if (shardInfo.isSymbolicLink() || !shardInfo.isDirectory()) return undefined
    const info = await lstat(fullPath)
    if (info.isSymbolicLink() || !info.isFile()) return undefined
    const realFile = await realpath(fullPath)
    if (!isPathInsideDir(realFile, realRoot)) return undefined
    return { stream: createReadStream(realFile), sizeBytes: info.size, storageKey: row.storage_key }
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
    if (code === 'ENOENT') return undefined
    throw err
  }
}

export async function runAutomationRetention(
  db: Db,
  tenantId: string,
  artifactsDir: string,
  runRetentionDays: number,
  now = Date.now(),
): Promise<{ deletedRuns: number; deletedBlobs: number }> {
  let deletedRuns = 0
  if (runRetentionDays > 0) {
    const cutoff = now - runRetentionDays * DAY_MS
    for (;;) {
      const rows = await db.all<{ id: string }>(
        `SELECT id FROM task_runs
         WHERE tenant_id = $1
           AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'handed_off')
           AND finished_at IS NOT NULL
           AND finished_at < $2
           AND NOT EXISTS (
             SELECT 1 FROM task_run_post_actions pa
             WHERE pa.tenant_id = task_runs.tenant_id
               AND pa.run_id = task_runs.id
               AND pa.status = 'pending'
           )
         LIMIT ${String(DELETE_BATCH_SIZE)}`,
        [tenantId, cutoff],
      )
      if (rows.length === 0) break
      for (let i = 0; i < rows.length; i += DELETE_CHUNK_SIZE) {
        const slice = rows.slice(i, i + DELETE_CHUNK_SIZE).map(r => r.id)
        const placeholders = slice.map((_, idx) => '$' + String(idx + 2)).join(', ')
        await db.run(`DELETE FROM task_run_events WHERE tenant_id = $1 AND run_id IN (${placeholders})`, [tenantId, ...slice])
        await db.run(`DELETE FROM task_run_artifacts WHERE tenant_id = $1 AND run_id IN (${placeholders})`, [tenantId, ...slice])
        await db.run(`DELETE FROM run_input_attachments WHERE tenant_id = $1 AND run_id IN (${placeholders})`, [tenantId, ...slice])
        await db.run(`DELETE FROM kb_run_tokens WHERE tenant_id = $1 AND run_id IN (${placeholders})`, [tenantId, ...slice])
        await db.run(`DELETE FROM proxy_keys WHERE tenant_id = $1 AND run_id IN (${placeholders})`, [tenantId, ...slice])
        await db.run(`DELETE FROM task_run_post_actions WHERE tenant_id = $1 AND run_id IN (${placeholders})`, [tenantId, ...slice])
        deletedRuns += await db.run(`DELETE FROM task_runs WHERE tenant_id = $1 AND id IN (${placeholders})`, [tenantId, ...slice])
      }
      if (rows.length < DELETE_BATCH_SIZE) break
    }
    await db.run(
      `DELETE FROM task_run_post_actions
       WHERE tenant_id = $1
         AND status IN ('done', 'failed')
         AND NOT EXISTS (
           SELECT 1 FROM task_runs r
           WHERE r.tenant_id = task_run_post_actions.tenant_id
             AND r.id = task_run_post_actions.run_id
         )`,
      [tenantId],
    )
    for (;;) {
      const oldApprovals = await db.all<{ id: string }>(
        `SELECT id FROM approval_requests
         WHERE tenant_id = $1
           AND status IN ('approved', 'denied', 'answered', 'expired', 'cancelled')
           AND COALESCE(decided_at, expires_at, created_at) < $2
         LIMIT ${String(DELETE_BATCH_SIZE)}`,
        [tenantId, cutoff],
      )
      if (oldApprovals.length === 0) break
      for (let i = 0; i < oldApprovals.length; i += DELETE_CHUNK_SIZE) {
        const slice = oldApprovals.slice(i, i + DELETE_CHUNK_SIZE).map(r => r.id)
        const placeholders = slice.map((_, idx) => '$' + String(idx + 2)).join(', ')
        await db.run(`DELETE FROM approval_requests WHERE tenant_id = $1 AND id IN (${placeholders})`, [tenantId, ...slice])
      }
      if (oldApprovals.length < DELETE_BATCH_SIZE) break
    }
    await db.run(
      'DELETE FROM approval_screenshot_uploads WHERE tenant_id = $1 AND created_at < $2',
      [tenantId, cutoff],
    )
    await db.run(
      'DELETE FROM im_webhook_dedup WHERE tenant_id = $1 AND expires_at < $2',
      [tenantId, now],
    )
    await db.run(
      `DELETE FROM run_input_attachments
       WHERE tenant_id = $1 AND run_id IS NULL AND queue_item_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM im_session_queue q
           WHERE q.tenant_id = run_input_attachments.tenant_id
             AND q.id = run_input_attachments.queue_item_id
         )`,
      [tenantId],
    )
  }

  let deletedBlobs = 0
  const orphanCutoff = now - ARTIFACT_GC_GRACE_MS
  for (;;) {
    const orphans = await db.all<{ sha256: string; storage_key: string }>(
      `SELECT b.sha256, b.storage_key
       FROM artifact_blobs b
       WHERE b.tenant_id = $1
         AND b.last_referenced_at < $2
         AND NOT EXISTS (
           SELECT 1 FROM task_run_artifacts a WHERE a.tenant_id = b.tenant_id AND a.sha256 = b.sha256
         )
         AND NOT EXISTS (
           SELECT 1 FROM run_input_attachments ria WHERE ria.tenant_id = b.tenant_id AND ria.sha256 = b.sha256
         )
         AND NOT EXISTS (
           SELECT 1 FROM approval_requests ar WHERE ar.tenant_id = b.tenant_id AND ar.screenshot_sha256 = b.sha256
         )
       LIMIT ${String(DELETE_BATCH_SIZE)}`,
      [tenantId, orphanCutoff],
    )
    if (orphans.length === 0) break
    for (const orphan of orphans) {
      await withArtifactBlobLock(orphan.storage_key, async () => {
        const removed = await db.run(
          `DELETE FROM artifact_blobs
           WHERE tenant_id = $1 AND sha256 = $2 AND last_referenced_at < $3
             AND NOT EXISTS (
               SELECT 1 FROM task_run_artifacts a WHERE a.tenant_id = $1 AND a.sha256 = $2
             )
             AND NOT EXISTS (
               SELECT 1 FROM run_input_attachments ria WHERE ria.tenant_id = $1 AND ria.sha256 = $2
             )
             AND NOT EXISTS (
               SELECT 1 FROM approval_requests ar WHERE ar.tenant_id = $1 AND ar.screenshot_sha256 = $2
             )`,
          [tenantId, orphan.sha256, orphanCutoff],
        )
        if (removed === 1) {
          const stillAnyTenant = await db.get<{ found: number }>(
            'SELECT 1 AS found FROM artifact_blobs WHERE storage_key = $1 LIMIT 1',
            [orphan.storage_key],
          )
          if (stillAnyTenant === undefined) {
            const orphanPath = resolveBlobPath(artifactsDir, orphan.storage_key)
            await assertShardDirFenced(artifactsDir, orphanPath)
              .then(async () => {
                await unlinkIfExists(orphanPath)
              })
              .catch((err: unknown) => {
                const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
                if (code !== 'ENOENT') {
                  console.warn('[artifacts] failed to unlink orphan blob', orphan.storage_key, err)
                }
              })
          }
          deletedBlobs += 1
        }
      })
    }
    if (orphans.length < DELETE_BATCH_SIZE) break
  }

  return { deletedRuns, deletedBlobs }
}
