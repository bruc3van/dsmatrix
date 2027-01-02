import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join, resolve, sep } from 'node:path'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import type { User } from '../store.ts'
import type { KnowledgeBlobOps } from './blob-storage.ts'
import {
  concatPartsToTempFile,
  expectedPartSize,
  parseCompletedUploadResult,
  parsePartsJson,
  parseStoredTags,
  streamReadableToFileCapped,
} from './chunked-upload-helpers.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import type { KnowledgeDocumentOps } from './documents.ts'
import { assertNoNul, isStorageWriteError, lockQuota, lockSpace, normalizeRelPath, normalizeTags } from './path-mime.ts'
import type { KnowledgePermissionOps } from './permissions.ts'
import type { KnowledgeSubmissionOps } from './submissions.ts'
import {
  effectiveSubmissionUserPendingBytesMax,
  MIN_VOLUME_FREE_BYTES,
  SHA256_RE,
  SUBMISSION_TENANT_PENDING_MAX,
  SUBMISSION_USER_PENDING_MAX,
  TMP_ORPHAN_AGE_MS,
  type KbDocumentRow,
  type KbSubmissionRow,
  type KnowledgeBaseContext,
  type StagedBlob,
} from './types.ts'

export const DEFAULT_UPLOAD_PART_BYTES = 8 * 1024 * 1024
export const MIN_UPLOAD_PART_BYTES = 256 * 1024
export const MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_ACTIVE_UPLOAD_SESSIONS_PER_ACTOR = 16

const UPLOAD_ID_RE = /^kbu_[A-Za-z0-9_-]{8,64}$/
const CLOSED_ROW_RETENTION_MS = 60 * 60 * 1000

export interface ChunkedUploadActor {
  readonly actorType: 'admin' | 'user'
  readonly userId: string
}

export interface ChunkedUploadSessionRow {
  id: string
  tenant_id: string
  user_id: string
  actor_type: 'admin' | 'user'
  target_kind: 'document' | 'submission'
  space_id: string
  rel_path: string
  title: string | null
  note: string | null
  summary: string | null
  tags_json: string | null
  expected_version: number | null
  expected_revision: number | null
  batch_commit: number
  total_bytes: number
  part_size_bytes: number
  total_parts: number
  expected_sha256: string | null
  parts_json: string
  status: 'uploading' | 'completing' | 'completed' | 'aborted'
  result_json: string | null
  created_at: number
  updated_at: number
  expires_at: number
}

export interface ChunkedUploadInitInput {
  actor: ChunkedUploadActor
  person?: User
  allowTenantCasInstant?: boolean
  targetKind: 'document' | 'submission'
  spaceId: string
  relPath: string
  totalBytes: number
  partSizeBytes?: number
  expectedSha256?: string
  title?: string
  note?: string
  summary?: string
  tags?: string[]
  expectedVersion?: number
  expectedRevision?: number
  batchCommit?: boolean
}

export type ChunkedUploadInitResult =
  | {
      instant: true
      targetKind: 'document'
      created: boolean
      document: KbDocumentRow
      sizeBytes: number
    }
  | {
      instant: true
      targetKind: 'submission'
      submission: KbSubmissionRow
      sizeBytes: number
    }
  | {
      instant: false
      uploadId: string
      partSizeBytes: number
      totalParts: number
      expiresAt: number
      uploadedParts: number[]
    }

export type ChunkedUploadCompleteResult =
  | {
      targetKind: 'document'
      created: boolean
      document: KbDocumentRow
      sizeBytes: number
      replayed?: boolean
    }
  | {
      targetKind: 'submission'
      submission: KbSubmissionRow
      sizeBytes: number
      replayed?: boolean
    }

export function createKnowledgeChunkedUploadOps(
  base: KnowledgeBaseContext,
  core: KnowledgeCoreHelpers,
  blobs: KnowledgeBlobOps,
  perms: KnowledgePermissionOps,
  docs: KnowledgeDocumentOps,
  submissions: KnowledgeSubmissionOps,
) {
  const {
    db,
    tenantId,
    tenantRoot,
    storage,
    blobPath,
    ensureTenantRoot,
    storageUnwritableError,
    tenantLimits,
    withReserveLock,
    reserveState,
  } = base
  const { assertSpaceActiveForWrite } = core
  const { cleanupStagedBlob } = blobs
  const uploadsRoot = resolve(tenantRoot, '.uploads')

  async function assertVolumeSpaceAvailable(requiredBytes: number, extraReservedBytes = 0): Promise<void> {
    const volume = await storage.statVolume()
    if (volume === undefined || volume.totalBytes <= 0) return
    const minFree = Math.min(MIN_VOLUME_FREE_BYTES, Math.floor(volume.totalBytes * 0.05))
    const available = Math.max(0, volume.freeBytes - reserveState.inFlightTenantBytes - extraReservedBytes - minFree)
    if (requiredBytes > available) {
      throw new HttpError(507, 'kb_storage_full', 'knowledge base storage volume has insufficient free space')
    }
  }

  function assertValidUploadId(uploadId: string): void {
    if (!UPLOAD_ID_RE.test(uploadId)) {
      throw new HttpError(400, 'invalid_upload_id', 'invalid upload session id')
    }
  }

  function sessionDir(uploadId: string): string {
    assertValidUploadId(uploadId)
    const dir = resolve(uploadsRoot, uploadId)
    if (!dir.startsWith(uploadsRoot + sep)) {
      throw new HttpError(400, 'invalid_upload_id', 'upload session path escapes root')
    }
    return dir
  }

  async function loadOwnedSession(uploadId: string, actor: ChunkedUploadActor): Promise<ChunkedUploadSessionRow> {
    assertValidUploadId(uploadId)
    const row = await db.get<ChunkedUploadSessionRow>(
      'SELECT * FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2',
      [tenantId, uploadId],
    )
    if (row === undefined) {
      throw new HttpError(404, 'kb_upload_not_found', 'upload session not found')
    }
    if (row.user_id !== actor.userId || row.actor_type !== actor.actorType) {
      throw new HttpError(403, 'kb_forbidden', 'upload session belongs to another actor')
    }
    return row
  }

  async function tryInstantCasHit(
    expectedSha256: string,
    totalBytes: number,
    now: number,
    authCheck: { allowTenantCasInstant?: boolean; person?: User },
  ): Promise<boolean> {
    if (authCheck.allowTenantCasInstant !== true) {
      if (authCheck.person === undefined) return false
      const readable = await perms.canReadBlob(authCheck.person, expectedSha256)
      if (!readable) return false
    }
    const blob = await db.get<{ sha256: string; size_bytes: number }>(
      'SELECT sha256, size_bytes FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, expectedSha256],
    )
    if (blob === undefined || Number(blob.size_bytes) !== totalBytes) return false
    const onDisk = await stat(blobPath(expectedSha256)).catch(() => undefined)
    if (onDisk === undefined || !onDisk.isFile() || onDisk.size !== totalBytes) return false
    const touched = await db.run(
      'UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3',
      [now, tenantId, expectedSha256],
    )
    return touched > 0
  }

  async function initChunkedUpload(input: ChunkedUploadInitInput): Promise<ChunkedUploadInitResult> {
    await ensureTenantRoot()
    const normalized = normalizeRelPath(input.relPath)
    assertNoNul(input.title, 'invalid_kb_title')
    assertNoNul(input.note, 'invalid_kb_note')
    assertNoNul(input.summary, 'invalid_kb_summary')
    if (!Number.isSafeInteger(input.totalBytes) || input.totalBytes < 0) {
      throw new HttpError(400, 'invalid_total_bytes', 'totalBytes must be a non-negative integer')
    }
    const normalizedSha = input.expectedSha256 !== undefined && input.expectedSha256.trim() !== ''
      ? input.expectedSha256.trim().toLowerCase()
      : undefined
    if (normalizedSha !== undefined && !SHA256_RE.test(normalizedSha)) {
      throw new HttpError(400, 'invalid_sha256', 'expectedSha256 must be a 64-character hex digest')
    }

    const limits = await tenantLimits()
    if (input.totalBytes > limits.maxFileBytes) {
      throw new HttpError(413, 'kb_file_too_large', `file exceeds limit of ${limits.maxFileBytes} bytes`)
    }

    const now = Date.now()
    const space = await assertSpaceActiveForWrite(db, input.spaceId)

    if (input.targetKind === 'submission') {
      if (input.person === undefined) {
        throw new HttpError(400, 'invalid_actor', 'submission requires a user actor')
      }
      const access = await perms.assertPathPermission(input.person, input.spaceId, normalized.relPath, 'read')
      if (!access.allowContributions) {
        throw new HttpError(403, 'kb_contributions_disabled', 'contributions are disabled for this space')
      }
    }

    const checkSpaceOrSubmissionQuota = async (conn: Db): Promise<void> => {
      if (input.targetKind === 'submission') {
        if (input.person === undefined) {
          throw new HttpError(400, 'invalid_actor', 'submission requires a user actor')
        }
        const userStats = await conn.get<{ cnt: number; total: number }>(
          "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
          [tenantId, input.person.id],
        )
        const tenantStats = await conn.get<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
          [tenantId],
        )
        const activeUserSubRow = await conn.get<{ cnt: number; total: number }>(
          "SELECT COUNT(*) AS cnt, COALESCE(SUM(total_bytes), 0) AS total FROM kb_upload_sessions WHERE tenant_id = $1 AND user_id = $2 AND target_kind = 'submission' AND status IN ('uploading', 'completing') AND expires_at > $3",
          [tenantId, input.person.id, now],
        )
        const activeTenantSubRow = await conn.get<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM kb_upload_sessions WHERE tenant_id = $1 AND target_kind = 'submission' AND status IN ('uploading', 'completing') AND expires_at > $2",
          [tenantId, now],
        )
        const maxPendingUserBytes = effectiveSubmissionUserPendingBytesMax(limits.maxFileBytes)
        const userCount = Number(userStats?.cnt ?? 0) + Number(activeUserSubRow?.cnt ?? 0) + (reserveState.inFlightUserSubmissionCount.get(input.person.id) ?? 0)
        const userBytes = Number(userStats?.total ?? 0)
        const tenantCount = Number(tenantStats?.cnt ?? 0) + Number(activeTenantSubRow?.cnt ?? 0) + reserveState.inFlightSubmissionCount
        if (userCount >= SUBMISSION_USER_PENDING_MAX || userBytes >= maxPendingUserBytes) {
          throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
        }
        if (tenantCount >= SUBMISSION_TENANT_PENDING_MAX) {
          throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
        }
        const remainingUserBytes = Math.max(0, maxPendingUserBytes - userBytes)
        const inFlightSubBytes = Number(activeUserSubRow?.total ?? 0) + (reserveState.inFlightUserSubmissionBytes.get(input.person.id) ?? 0)
        if (input.totalBytes > Math.max(0, remainingUserBytes - inFlightSubBytes)) {
          throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
        }
      } else if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
        const usage = await conn.get<{ total: number }>(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, input.spaceId],
        )
        const existing = await conn.get<{ size_bytes: number }>(
          "SELECT size_bytes FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active'",
          [tenantId, input.spaceId, normalized.relPathLower],
        )
        const activeSpaceRow = await conn.get<{ total: number }>(
          "SELECT COALESCE(SUM(total_bytes), 0) AS total FROM kb_upload_sessions WHERE tenant_id = $1 AND space_id = $2 AND target_kind = 'document' AND status IN ('uploading', 'completing') AND expires_at > $3",
          [tenantId, input.spaceId, now],
        )
        const inFlightSpaceBytes = Number(activeSpaceRow?.total ?? 0) + (reserveState.inFlightSpaceBytes.get(input.spaceId) ?? 0)
        const projected = Math.max(0, Number(usage?.total ?? 0) - Number(existing?.size_bytes ?? 0)) + inFlightSpaceBytes + input.totalBytes
        if (projected > Number(space.quota_bytes)) {
          throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
        }
      }
    }

    // CAS instant-upload shortcut: when an identical verified blob already exists, commit without re-transferring bytes.
    if (normalizedSha !== undefined && await tryInstantCasHit(normalizedSha, input.totalBytes, now, {
      ...(input.allowTenantCasInstant === true ? { allowTenantCasInstant: true } : {}),
      ...(input.person !== undefined ? { person: input.person } : {}),
    })) {
      const instantReadCtx = input.allowTenantCasInstant !== true && input.person !== undefined
        ? await perms.preloadBlobReadContext(input.person)
        : undefined
      const verifyInstantBlobInTx = async (tx: Db, txNow: number, acquireQuotaLock: boolean): Promise<void> => {
        if (acquireQuotaLock) await lockQuota(tx, tenantId)
        if (input.allowTenantCasInstant !== true && input.person !== undefined) {
          const readable = await perms.canReadBlob(input.person, normalizedSha, undefined, {
            queryDb: tx,
            ...(instantReadCtx !== undefined ? instantReadCtx : {}),
          })
          if (!readable) {
            throw new HttpError(403, 'kb_forbidden', 'read permission revoked before instant commit')
          }
        }
        const touched = await tx.run(
          'UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3 AND size_bytes = $4',
          [txNow, tenantId, normalizedSha, input.totalBytes],
        )
        if (touched !== 1) {
          throw new HttpError(409, 'kb_instant_blob_missing', 'instant blob no longer available')
        }
      }
      await checkSpaceOrSubmissionQuota(db)
      try {
        if (input.targetKind === 'submission') {
          if (input.person === undefined) {
            throw new HttpError(400, 'invalid_actor', 'submission requires a user actor')
          }
          const submission = await submissions.createSubmission({
            person: input.person,
            spaceId: input.spaceId,
            relPath: normalized.relPath,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
            digest: normalizedSha,
            sizeBytes: input.totalBytes,
            beforeCommitInTx: (tx, txNow) => verifyInstantBlobInTx(tx, txNow, false),
          })
          return { instant: true, targetKind: 'submission', submission, sizeBytes: input.totalBytes }
        }
        const { document, created } = await docs.saveUploadedDocument({
          spaceId: input.spaceId,
          relPath: normalized.relPath,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.note !== undefined ? { changeNote: input.note } : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
          digest: normalizedSha,
          sizeBytes: input.totalBytes,
          actorId: input.actor.userId,
          bumpRevision: input.batchCommit !== false,
          beforeCommitInTx: (tx, txNow) => verifyInstantBlobInTx(tx, txNow, true),
        })
        return { instant: true, targetKind: 'document', created, document, sizeBytes: input.totalBytes }
      } catch (err) {
        if (!(err instanceof HttpError && err.code === 'kb_instant_blob_missing')) throw err
      }
    }

    const requestedPartSize = input.partSizeBytes !== undefined && Number.isSafeInteger(input.partSizeBytes)
      ? Math.max(MIN_UPLOAD_PART_BYTES, Math.min(MAX_UPLOAD_PART_BYTES, input.partSizeBytes))
      : DEFAULT_UPLOAD_PART_BYTES
    const totalParts = input.totalBytes === 0 ? 0 : Math.ceil(input.totalBytes / requestedPartSize)
    const uploadId = 'kbu_' + randomBytes(12).toString('base64url')
    const expiresAt = now + UPLOAD_SESSION_TTL_MS
    const tagsJson = input.tags !== undefined ? JSON.stringify(normalizeTags(input.tags)) : null

    await withReserveLock(async () => {
      let dirCreated = false
      try {
        await db.transaction(async (tx) => {
          if (input.targetKind === 'document') {
            await lockSpace(tx, tenantId, input.spaceId)
          }
          await lockQuota(tx, tenantId)
          await checkSpaceOrSubmissionQuota(tx)
          const physicalRow = await tx.get<{ used: number }>(
            'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM kb_blobs WHERE tenant_id = $1',
            [tenantId],
          )
          const activeTenantRow = await tx.get<{ total: number }>(
            "SELECT COALESCE(SUM(total_bytes), 0) AS total FROM kb_upload_sessions WHERE tenant_id = $1 AND status IN ('uploading', 'completing') AND expires_at > $2",
            [tenantId, now],
          )
          const activeCountRow = await tx.get<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM kb_upload_sessions WHERE tenant_id = $1 AND user_id = $2 AND actor_type = $3 AND status IN ('uploading', 'completing') AND expires_at > $4",
            [tenantId, input.actor.userId, input.actor.actorType, now],
          )
          const activeTenantBytes = Number(activeTenantRow?.total ?? 0)
          if (Number(physicalRow?.used ?? 0) + activeTenantBytes + reserveState.inFlightTenantBytes + input.totalBytes > limits.quotaBytes) {
            throw new HttpError(413, 'kb_quota_exceeded', 'knowledge base storage quota exceeded')
          }
          await assertVolumeSpaceAvailable(input.totalBytes, activeTenantBytes)
          if (Number(activeCountRow?.cnt ?? 0) >= MAX_ACTIVE_UPLOAD_SESSIONS_PER_ACTOR) {
            throw new HttpError(429, 'kb_upload_session_limit', 'too many active chunked upload sessions')
          }

          try {
            await mkdir(sessionDir(uploadId), { recursive: true, mode: 0o700 })
            dirCreated = true
          } catch (error) {
            if (isStorageWriteError(error)) throw storageUnwritableError(error)
            throw error
          }

          await tx.run(
            `INSERT INTO kb_upload_sessions (
              id, tenant_id, user_id, actor_type, target_kind, space_id, rel_path,
              title, note, summary, tags_json, expected_version, expected_revision,
              batch_commit, total_bytes, part_size_bytes, total_parts, expected_sha256,
              parts_json, status, result_json, created_at, updated_at, expires_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, '[]', 'uploading', NULL, $19, $19, $20)`,
            [
              uploadId,
              tenantId,
              input.actor.userId,
              input.actor.actorType,
              input.targetKind,
              input.spaceId,
              normalized.relPath,
              input.title ?? null,
              input.note ?? null,
              input.summary ?? null,
              tagsJson,
              input.expectedVersion ?? null,
              input.expectedRevision ?? null,
              input.batchCommit === false ? 0 : 1,
              input.totalBytes,
              requestedPartSize,
              totalParts,
              normalizedSha ?? null,
              now,
              expiresAt,
            ],
          )
        }, { isolation: 'read_committed' })
      } catch (error) {
        if (dirCreated) {
          await rm(sessionDir(uploadId), { recursive: true, force: true }).catch(() => undefined)
        }
        throw error
      }
    })

    return {
      instant: false,
      uploadId,
      partSizeBytes: requestedPartSize,
      totalParts,
      expiresAt,
      uploadedParts: [],
    }
  }

  async function getChunkedUploadStatus(uploadId: string, actor: ChunkedUploadActor) {
    const row = await loadOwnedSession(uploadId, actor)
    if (row.status === 'uploading' && Number(row.expires_at) <= Date.now()) {
      throw new HttpError(410, 'kb_upload_expired', 'upload session expired')
    }
    return {
      uploadId: row.id,
      status: row.status,
      targetKind: row.target_kind,
      spaceId: row.space_id,
      relPath: row.rel_path,
      totalBytes: Number(row.total_bytes),
      partSizeBytes: Number(row.part_size_bytes),
      totalParts: Number(row.total_parts),
      uploadedParts: parsePartsJson(row.parts_json),
      expiresAt: Number(row.expires_at),
    }
  }

  async function uploadChunkedPart(
    uploadId: string,
    actor: ChunkedUploadActor,
    partIndex: number,
    req: IncomingMessage,
    declaredPartSha256?: string,
  ): Promise<{ uploadId: string; partIndex: number; sizeBytes: number; sha256: string }> {
    if (!Number.isInteger(partIndex) || partIndex < 0) {
      req.resume()
      throw new HttpError(400, 'invalid_part_index', 'partIndex must be a non-negative integer')
    }
    const normalizedSha = declaredPartSha256 !== undefined && declaredPartSha256.trim() !== ''
      ? declaredPartSha256.trim().toLowerCase()
      : undefined
    if (normalizedSha !== undefined && !SHA256_RE.test(normalizedSha)) {
      req.resume()
      throw new HttpError(400, 'invalid_sha256', 'part sha256 header is invalid')
    }

    const row = await loadOwnedSession(uploadId, actor).catch((err: unknown) => {
      req.resume()
      throw err
    })
    if (row.status !== 'uploading') {
      req.resume()
      throw new HttpError(409, 'kb_upload_closed', 'upload session is no longer accepting parts')
    }
    if (Number(row.expires_at) <= Date.now()) {
      req.resume()
      throw new HttpError(410, 'kb_upload_expired', 'upload session expired')
    }
    const totalParts = Number(row.total_parts)
    if (partIndex >= totalParts) {
      req.resume()
      throw new HttpError(400, 'invalid_part_index', `partIndex ${partIndex} exceeds totalParts ${totalParts}`)
    }
    const expectedSize = expectedPartSize(Number(row.total_bytes), Number(row.part_size_bytes), totalParts, partIndex)
    const declaredLengthRaw = req.headers['content-length']
    if (declaredLengthRaw !== undefined && /^\d+$/.test(declaredLengthRaw.trim())) {
      const declaredLength = Number(declaredLengthRaw.trim())
      if (declaredLength !== expectedSize) {
        req.resume()
        throw new HttpError(400, 'kb_part_size_mismatch', `expected ${expectedSize} bytes for part ${partIndex}, got ${declaredLength}`)
      }
    }

    try {
      await assertVolumeSpaceAvailable(expectedSize)
    } catch (error) {
      req.resume()
      throw error
    }

    const dir = sessionDir(uploadId)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
    } catch (error) {
      req.resume()
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }

    const tmpPartPath = join(dir, `part-${partIndex}.${randomBytes(6).toString('hex')}.tmp`)
    const finalPartPath = join(dir, `part-${partIndex}.bin`)
    let written: { sizeBytes: number; sha256: string }
    try {
      written = await streamReadableToFileCapped(req, tmpPartPath, expectedSize)
    } catch (error) {
      let latest: { status: string } | null | undefined = undefined
      try {
        latest = (await db.get<{ status: string }>(
          'SELECT status FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2',
          [tenantId, uploadId],
        )) ?? null
      } catch (_statusLookupErr) {
        // Preserve session directory on transient DB failure; retention cleans orphans.
      }
      if (latest === null || latest?.status === 'aborted' || latest?.status === 'completed') {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }

    if (written.sizeBytes !== expectedSize) {
      await rm(tmpPartPath, { force: true }).catch(() => undefined)
      throw new HttpError(400, 'kb_part_size_mismatch', `expected ${expectedSize} bytes for part ${partIndex}, got ${written.sizeBytes}`)
    }
    if (normalizedSha !== undefined && written.sha256 !== normalizedSha) {
      await rm(tmpPartPath, { force: true }).catch(() => undefined)
      throw new HttpError(400, 'kb_checksum_mismatch', `part ${partIndex} sha256 mismatch`)
    }

    const now = Date.now()
    let outcome: 'ok' | 'completing' | 'terminated' | 'expired' = 'completing'
    try {
      outcome = await db.transaction(async (tx) => {
        const lockSuffix = tx.engine === 'postgres' ? ' FOR UPDATE' : ''
        const current = await tx.get<Pick<ChunkedUploadSessionRow, 'status' | 'parts_json' | 'expires_at'>>(
          `SELECT status, parts_json, expires_at FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2${lockSuffix}`,
          [tenantId, uploadId],
        )
        if (current === undefined || current.status === 'aborted' || current.status === 'completed') {
          return 'terminated'
        }
        if (current.status !== 'uploading') {
          return 'completing'
        }
        if (Number(current.expires_at) <= now) {
          return 'expired'
        }
        const nextParts = new Set(parsePartsJson(current.parts_json))
        nextParts.add(partIndex)
        const sorted = [...nextParts].sort((a, b) => a - b)
        const updated = await tx.run(
          "UPDATE kb_upload_sessions SET parts_json = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'uploading'",
          [JSON.stringify(sorted), now, tenantId, uploadId],
        )
        if (updated === 0) return 'completing'
        await rename(tmpPartPath, finalPartPath)
        return 'ok'
      }, { isolation: 'read_committed' })
    } catch (error) {
      await rm(tmpPartPath, { force: true }).catch(() => undefined)
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }

    if (outcome !== 'ok') {
      await rm(tmpPartPath, { force: true }).catch(() => undefined)
      if (outcome === 'terminated') {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (outcome === 'expired') {
        throw new HttpError(410, 'kb_upload_expired', 'upload session expired')
      }
      throw new HttpError(409, 'kb_upload_closed', 'upload session is no longer accepting parts')
    }

    return {
      uploadId,
      partIndex,
      sizeBytes: written.sizeBytes,
      sha256: written.sha256,
    }
  }

  async function completeChunkedUpload(
    uploadId: string,
    actor: ChunkedUploadActor,
    person?: User,
    authorizeCommit?: (session: { spaceId: string; relPath: string; targetKind: 'document' | 'submission'; replayed: boolean }) => Promise<void>,
    declaredSha256?: string,
  ): Promise<ChunkedUploadCompleteResult> {
    assertValidUploadId(uploadId)
    const completeSha = declaredSha256 !== undefined && declaredSha256.trim() !== ''
      ? declaredSha256.trim().toLowerCase()
      : undefined
    if (completeSha !== undefined && !SHA256_RE.test(completeSha)) {
      throw new HttpError(400, 'invalid_sha256', 'sha256 must be a 64-character hex digest')
    }
    const now = Date.now()
    const claimOutcome = await db.transaction(async (tx) => {
      const lockSuffix = tx.engine === 'postgres' ? ' FOR UPDATE' : ''
      const current = await tx.get<ChunkedUploadSessionRow>(
        `SELECT * FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2${lockSuffix}`,
        [tenantId, uploadId],
      )
      if (current === undefined) {
        throw new HttpError(404, 'kb_upload_not_found', 'upload session not found')
      }
      if (current.user_id !== actor.userId || current.actor_type !== actor.actorType) {
        throw new HttpError(403, 'kb_forbidden', 'upload session belongs to another actor')
      }
      if (current.status === 'completed') {
        const cached = parseCompletedUploadResult(current.result_json)
        if (cached !== undefined) {
          return { kind: 'idempotent' as const, row: current, result: cached }
        }
        throw new HttpError(409, 'kb_upload_closed', 'upload session is already completed')
      }
      if (current.status !== 'uploading') {
        throw new HttpError(409, 'kb_upload_closed', 'upload session is already completed, completing, or aborted')
      }
      if (Number(current.expires_at) <= now) {
        throw new HttpError(410, 'kb_upload_expired', 'upload session expired')
      }
      const claimed = await tx.run(
        "UPDATE kb_upload_sessions SET status = 'completing', updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'uploading'",
        [now, tenantId, uploadId],
      )
      if (claimed === 0) {
        throw new HttpError(409, 'kb_upload_closed', 'upload session is already being completed')
      }
      return { kind: 'claimed' as const, row: current }
    }, { isolation: 'read_committed' })

    if (claimOutcome.kind === 'idempotent') {
      if (authorizeCommit !== undefined) {
        await authorizeCommit({ spaceId: claimOutcome.row.space_id, relPath: claimOutcome.row.rel_path, targetKind: claimOutcome.row.target_kind, replayed: true })
      }
      if (completeSha !== undefined) {
        const persistedSha = claimOutcome.result.targetKind === 'document'
          ? claimOutcome.result.document.sha256
          : claimOutcome.result.submission.sha256
        if (persistedSha.toLowerCase() !== completeSha) {
          throw new HttpError(400, 'kb_checksum_mismatch', 'assembled file sha256 does not match sha256')
        }
      }
      return { ...claimOutcome.result, replayed: true }
    }
    const row = claimOutcome.row

    const revertToUploading = async (): Promise<void> => {
      await db.run(
        "UPDATE kb_upload_sessions SET status = 'uploading', updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'completing'",
        [Date.now(), tenantId, uploadId],
      ).catch(() => undefined)
    }

    const dir = sessionDir(uploadId)
    const totalBytes = Number(row.total_bytes)
    const partSizeBytes = Number(row.part_size_bytes)
    const totalParts = Number(row.total_parts)
    const partPaths: string[] = []

    try {
      if (authorizeCommit !== undefined) {
        await authorizeCommit({ spaceId: row.space_id, relPath: row.rel_path, targetKind: row.target_kind, replayed: false })
      }
      for (let i = 0; i < totalParts; i += 1) {
        const partPath = join(dir, `part-${i}.bin`)
        const info = await stat(partPath).catch(() => undefined)
        const expected = expectedPartSize(totalBytes, partSizeBytes, totalParts, i)
        if (info === undefined || !info.isFile() || info.size !== expected) {
          throw new HttpError(400, 'kb_upload_incomplete', `missing or incomplete upload part ${i}`)
        }
        partPaths.push(partPath)
      }

      const limits = await tenantLimits()
      if (totalBytes > limits.maxFileBytes) {
        throw new HttpError(413, 'kb_file_too_large', `file exceeds limit of ${limits.maxFileBytes} bytes`)
      }

      const tmpPath = join(tenantRoot, '.tmp-' + randomBytes(12).toString('hex') + '.bin')
      let assembled: { sizeBytes: number; sha256: string }
      try {
        assembled = await concatPartsToTempFile(partPaths, tmpPath)
      } catch (error) {
        if (isStorageWriteError(error)) throw storageUnwritableError(error)
        throw error
      }

      const staged: StagedBlob = {
        tmpPath,
        sha256: assembled.sha256,
        sizeBytes: assembled.sizeBytes,
        moved: false,
      }

      try {
        if (assembled.sizeBytes !== totalBytes) {
          throw new HttpError(400, 'kb_upload_incomplete', `assembled size ${assembled.sizeBytes} does not match expected ${totalBytes}`)
        }
        if (row.expected_sha256 !== null && row.expected_sha256 !== '' && assembled.sha256 !== row.expected_sha256.toLowerCase()) {
          throw new HttpError(400, 'kb_checksum_mismatch', 'assembled file sha256 does not match expectedSha256')
        }
        if (completeSha !== undefined && assembled.sha256 !== completeSha) {
          throw new HttpError(400, 'kb_checksum_mismatch', 'assembled file sha256 does not match sha256')
        }
        // Re-verify caller permission after potentially long part assembly before final DB commit.
        if (authorizeCommit !== undefined) {
          await authorizeCommit({ spaceId: row.space_id, relPath: row.rel_path, targetKind: row.target_kind, replayed: false })
        }

        const claimCompletingInTx = async (tx: Db, txNow: number): Promise<void> => {
          const lockSuffix = tx.engine === 'postgres' ? ' FOR UPDATE' : ''
          const locked = await tx.get<{ status: string }>(
            `SELECT status FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2${lockSuffix}`,
            [tenantId, uploadId],
          )
          if (locked?.status !== 'completing') {
            throw new HttpError(409, 'kb_upload_closed', 'upload session was aborted before commit')
          }
          const updated = await tx.run(
            "UPDATE kb_upload_sessions SET status = 'completed', updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'completing'",
            [txNow, tenantId, uploadId],
          )
          if (updated !== 1) {
            throw new HttpError(409, 'kb_upload_closed', 'upload session was aborted before commit')
          }
        }

        let result: ChunkedUploadCompleteResult
        if (row.target_kind === 'submission') {
          if (person === undefined) {
            throw new HttpError(400, 'invalid_actor', 'submission requires a user actor')
          }
          const submission = await submissions.createSubmission({
            person,
            spaceId: row.space_id,
            relPath: row.rel_path,
            ...(row.title !== null ? { title: row.title } : {}),
            ...(row.note !== null ? { note: row.note } : {}),
            staged,
            beforeCommitInTx: claimCompletingInTx,
            afterCommitInTx: async (tx, savedSub, txNow) => {
              const payload: ChunkedUploadCompleteResult = { targetKind: 'submission', submission: savedSub, sizeBytes: assembled.sizeBytes }
              await tx.run(
                "UPDATE kb_upload_sessions SET result_json = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'completed'",
                [JSON.stringify(payload), txNow, tenantId, uploadId],
              )
            },
          })
          result = { targetKind: 'submission', submission, sizeBytes: assembled.sizeBytes }
        } else {
          const tags = parseStoredTags(row.tags_json)
          const { document, created } = await docs.saveUploadedDocument({
            spaceId: row.space_id,
            relPath: row.rel_path,
            ...(row.title !== null ? { title: row.title } : {}),
            ...(row.note !== null ? { changeNote: row.note } : {}),
            ...(row.summary !== null ? { summary: row.summary } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(row.expected_version !== null ? { expectedVersion: Number(row.expected_version) } : {}),
            ...(row.expected_revision !== null ? { expectedRevision: Number(row.expected_revision) } : {}),
            staged,
            actorId: actor.userId,
            bumpRevision: Number(row.batch_commit) !== 0,
            beforeCommitInTx: claimCompletingInTx,
            afterCommitInTx: async (tx, savedDoc, txNow) => {
              const payload: ChunkedUploadCompleteResult = {
                targetKind: 'document',
                created: savedDoc.created,
                document: savedDoc.document,
                sizeBytes: assembled.sizeBytes,
              }
              await tx.run(
                "UPDATE kb_upload_sessions SET result_json = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'completed'",
                [JSON.stringify(payload), txNow, tenantId, uploadId],
              )
            },
          })
          result = { targetKind: 'document', created, document, sizeBytes: assembled.sizeBytes }
        }

        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        return result
      } finally {
        await cleanupStagedBlob(staged)
      }
    } catch (error) {
      await revertToUploading()
      throw error
    }
  }

  async function abortChunkedUpload(uploadId: string, actor: ChunkedUploadActor): Promise<{ ok: boolean }> {
    assertValidUploadId(uploadId)
    const now = Date.now()
    const outcome = await db.transaction(async (tx) => {
      const lockSuffix = tx.engine === 'postgres' ? ' FOR UPDATE' : ''
      const current = await tx.get<ChunkedUploadSessionRow>(
        `SELECT * FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2${lockSuffix}`,
        [tenantId, uploadId],
      )
      if (current === undefined) {
        throw new HttpError(404, 'kb_upload_not_found', 'upload session not found')
      }
      if (current.user_id !== actor.userId || current.actor_type !== actor.actorType) {
        throw new HttpError(403, 'kb_forbidden', 'upload session belongs to another actor')
      }
      if (current.status === 'aborted') return 'aborted' as const
      if (current.status === 'completed') return 'completed' as const
      const updated = await tx.run(
        "UPDATE kb_upload_sessions SET status = 'aborted', updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('uploading', 'completing')",
        [now, tenantId, uploadId],
      )
      if (updated === 1) return 'aborted' as const
      const latest = await tx.get<{ status: string }>(
        'SELECT status FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, uploadId],
      )
      return latest?.status === 'completed' ? ('completed' as const) : ('aborted' as const)
    }, { isolation: 'read_committed' })
    if (outcome === 'completed') {
      throw new HttpError(409, 'kb_upload_already_completed', 'upload session has already completed')
    }
    await rm(sessionDir(uploadId), { recursive: true, force: true }).catch(() => undefined)
    return { ok: true }
  }

  async function cleanupExpiredChunkedUploads(
    now = Date.now(),
    options?: { tmpMaxAgeMs?: number },
  ): Promise<{ removedSessions: number; removedDirs: number }> {
    const staleClosedCutoff = now - CLOSED_ROW_RETENTION_MS
    const staleRows = await db.all<{ id: string }>(
      `SELECT id FROM kb_upload_sessions
       WHERE tenant_id = $1
         AND (
           (status = 'uploading' AND expires_at <= $2)
           OR (status <> 'uploading' AND updated_at <= $3)
         )`,
      [tenantId, now, staleClosedCutoff],
    )
    let removedDirs = 0
    for (const row of staleRows) {
      if (UPLOAD_ID_RE.test(row.id)) {
        const dir = sessionDir(row.id)
        const exists = await lstat(dir).catch(() => undefined)
        if (exists !== undefined) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
          removedDirs += 1
        }
      }
      await db.run('DELETE FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, row.id])
    }

    const activeRows = await db.all<{ id: string }>(
      "SELECT id FROM kb_upload_sessions WHERE tenant_id = $1 AND status IN ('uploading', 'completing') AND expires_at > $2",
      [tenantId, now],
    )
    const activeIds = new Set(activeRows.map(r => r.id))
    const tmpMaxAge = options?.tmpMaxAgeMs ?? TMP_ORPHAN_AGE_MS
    let entries: string[] = []
    try {
      entries = await readdir(uploadsRoot)
    } catch {
      entries = []
    }
    for (const name of entries) {
      if (activeIds.has(name)) continue
      const full = resolve(uploadsRoot, name)
      if (!full.startsWith(uploadsRoot + sep)) continue
      const info = await lstat(full).catch(() => undefined)
      if (info === undefined) continue
      if (UPLOAD_ID_RE.test(name)) {
        const existsInDb = await db.get<{ status: string }>(
          'SELECT status FROM kb_upload_sessions WHERE tenant_id = $1 AND id = $2',
          [tenantId, name],
        )
        if (existsInDb === undefined || existsInDb.status === 'completed' || existsInDb.status === 'aborted' || now - info.mtimeMs > tmpMaxAge) {
          await rm(full, { recursive: true, force: true }).catch(() => undefined)
          removedDirs += 1
        }
      } else if (now - info.mtimeMs > tmpMaxAge) {
        await rm(full, { recursive: true, force: true }).catch(() => undefined)
        removedDirs += 1
      }
    }

    return { removedSessions: staleRows.length, removedDirs }
  }

  return {
    initChunkedUpload,
    getChunkedUploadStatus,
    uploadChunkedPart,
    completeChunkedUpload,
    abortChunkedUpload,
    cleanupExpiredChunkedUploads,
  }
}

export type KnowledgeChunkedUploadOps = ReturnType<typeof createKnowledgeChunkedUploadOps>
