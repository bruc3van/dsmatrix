import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, rename, rm, stat, statfs } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Db } from '../db.ts'
import { HttpError, parseSingleRange } from '../http.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import {
  isIgnorableStreamError,
  isStorageWriteError,
  lockQuota,
  matchesIfNoneMatch,
  normalizeRelPath,
} from './path-mime.ts'
import {
  CHUNKED_RESERVE_MAX_STEP_BYTES,
  CHUNKED_RESERVE_MIN_STEP_BYTES,
  MIN_VOLUME_FREE_BYTES,
  SHA256_RE,
  SUBMISSION_TENANT_PENDING_MAX,
  SUBMISSION_USER_PENDING_MAX,
  effectiveSubmissionUserPendingBytesMax,
  type BlobStorage,
  type KbQuotaInfo,
  type KbStorageVolumeInfo,
  type KnowledgeBaseContext,
  type StagedBlob,
} from './types.ts'

export function createLocalBlobStorage(rootBase: string, tenantRoot: string): BlobStorage {
  function blobPath(digest: string): string {
    if (!SHA256_RE.test(digest)) throw new HttpError(400, 'invalid_sha256', 'invalid blob sha256')
    return join(tenantRoot, digest.slice(0, 2), digest + '.bin')
  }

  async function ensureRoot(): Promise<void> {
    try {
      await mkdir(tenantRoot, { recursive: true, mode: 0o700 })
    } catch (error) {
      if (isStorageWriteError(error)) {
        console.error('[kb] knowledge storage directory is not writable (' + tenantRoot + '): ' + (error.code ?? error.message) + '; verify DSMATRIX_KNOWLEDGE_DIR and directory permissions')
        throw new HttpError(500, 'kb_storage_unwritable', 'knowledge storage directory is not writable')
      }
      throw error
    }
  }

  async function statVolume(): Promise<KbStorageVolumeInfo | undefined> {
    const candidates = [tenantRoot, rootBase]
    for (const target of candidates) {
      try {
        const fsInfo = await statfs(target)
        const bsize = Number(fsInfo.bsize)
        const totalBytes = Math.max(0, Math.floor(Number(fsInfo.blocks) * bsize))
        const freeBytes = Math.max(0, Math.floor(Number(fsInfo.bavail) * bsize))
        const usedBytes = Math.max(0, totalBytes - freeBytes)
        const threshold = Math.max(1024 ** 3, Math.floor(totalBytes * 0.1))
        return {
          path: target,
          totalBytes,
          freeBytes,
          usedBytes,
          warning: totalBytes > 0 && freeBytes < threshold,
        }
      } catch {
        continue
      }
    }
    return undefined
  }

  return { ensureRoot, blobPath, statVolume }
}

export function createKnowledgeBlobOps(base: KnowledgeBaseContext, core: KnowledgeCoreHelpers) {
  const {
    db,
    tenantId,
    store,
    config,
    tenantRoot,
    storage,
    blobPath,
    storageUnwritableError,
    ensureTenantRoot,
    tenantLimits,
    withReserveLock,
    reserveState,
  } = base
  const { assertSpaceActiveForWrite } = core

  const {
    inFlightSpaceBytes,
    inFlightDocKeys,
    inFlightUserSubmissionCount,
    inFlightUserSubmissionBytes,
  } = reserveState

  async function physicalUsedBytes(conn: Db = db): Promise<{ used: number; count: number }> {
    const row = await conn.get<{ used: number; cnt: number }>(
      'SELECT COALESCE(SUM(size_bytes), 0) AS used, COUNT(*) AS cnt FROM kb_blobs WHERE tenant_id = $1',
      [tenantId],
    )
    return { used: Number(row?.used ?? 0), count: Number(row?.cnt ?? 0) }
  }

  async function quotaInfo(): Promise<KbQuotaInfo> {
    const [limits, physical, logicalRow, storageVolume] = await Promise.all([
      tenantLimits(),
      physicalUsedBytes(),
      db.get<{ total: number }>(
        `SELECT COALESCE(SUM(d.size_bytes), 0) AS total
         FROM kb_documents d
         JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
         WHERE d.tenant_id = $1 AND d.deleted_at IS NULL AND s.archived_at IS NULL`,
        [tenantId],
      ),
      storage.statVolume(),
    ])
    return {
      physicalUsedBytes: physical.used,
      logicalActiveBytes: Number(logicalRow?.total ?? 0),
      quotaBytes: limits.quotaBytes,
      maxFileBytes: limits.maxFileBytes,
      autoSyncMaxFileBytes: limits.autoSyncMaxFileBytes,
      defaultQuotaBytes: config.knowledgeDefaultQuotaBytes,
      defaultMaxFileBytes: config.knowledgeMaxFileBytes,
      defaultAutoSyncMaxFileBytes: config.knowledgeAutoSyncMaxFileBytes,
      blobCount: physical.count,
      ...(storageVolume !== undefined ? { storageVolume } : {}),
    }
  }

  async function updateQuota(patch: { quotaBytes?: number | null; maxFileBytes?: number | null; autoSyncMaxFileBytes?: number | null }): Promise<KbQuotaInfo> {
    const sets: string[] = []
    const params: Array<string | number | null> = []
    if (patch.quotaBytes !== undefined) {
      if (patch.quotaBytes !== null && (!Number.isSafeInteger(patch.quotaBytes) || patch.quotaBytes < 1024 * 1024 || patch.quotaBytes > 100 * 1024 * 1024 * 1024 * 1024)) {
        throw new HttpError(400, 'invalid_kb_quota', 'quotaBytes out of supported range')
      }
      params.push(patch.quotaBytes)
      sets.push('kb_storage_quota_bytes = $' + String(params.length))
    }
    if (patch.maxFileBytes !== undefined) {
      if (patch.maxFileBytes !== null && (!Number.isSafeInteger(patch.maxFileBytes) || patch.maxFileBytes < 1024 || patch.maxFileBytes > 500 * 1024 * 1024)) {
        throw new HttpError(400, 'invalid_kb_max_file', 'maxFileBytes must be between 1 KB and 500 MB')
      }
      params.push(patch.maxFileBytes)
      sets.push('kb_max_file_bytes = $' + String(params.length))
    }
    if (patch.autoSyncMaxFileBytes !== undefined) {
      if (patch.autoSyncMaxFileBytes !== null && (!Number.isSafeInteger(patch.autoSyncMaxFileBytes) || patch.autoSyncMaxFileBytes < 1024 || patch.autoSyncMaxFileBytes > 500 * 1024 * 1024)) {
        throw new HttpError(400, 'invalid_kb_auto_sync_max_file', 'autoSyncMaxFileBytes must be between 1 KB and 500 MB')
      }
      params.push(patch.autoSyncMaxFileBytes)
      sets.push('kb_auto_sync_max_file_bytes = $' + String(params.length))
    }
    if (sets.length > 0) {
      params.push(tenantId)
      await db.run('UPDATE tenants SET ' + sets.join(', ') + ' WHERE id = $' + String(params.length), params)
      await store.bumpConfigAndKbRevision()
    }
    return quotaInfo()
  }

  async function stageStreamToTemp(
    req: Readable & { headers?: IncomingMessage['headers']; complete?: boolean; aborted?: boolean },
    options?: { maxBytes?: number; errorCode?: string; spaceId?: string; relPath?: string; submissionUserId?: string },
  ): Promise<StagedBlob> {
    try {
      await ensureTenantRoot()
    } catch (error) {
      req.resume()
      throw error
    }
    const declaredHeader = req.headers?.['content-length']
    const declaredRaw = declaredHeader !== undefined ? Number(declaredHeader) : Number.NaN
    const declared = Number.isFinite(declaredRaw) && declaredRaw >= 0 ? declaredRaw : Number.NaN
    const hasDeclaredLength = Number.isFinite(declared)
    const defaultErrorCode = options?.errorCode ?? 'kb_file_too_large'
    const defaultStatus = defaultErrorCode === 'kb_submission_limit' ? 429 : 413
    const trackSpaceQuota = options?.spaceId !== undefined && options?.submissionUserId === undefined
    const reservedSpaceId = trackSpaceQuota ? options?.spaceId : undefined
    const subUserId = options?.submissionUserId

    let docKey: string | undefined
    let existingDocCreditBytes = 0
    let reservedTotal = 0
    let released = false
    let hardLimitStatus = defaultStatus
    let hardLimitCode = defaultErrorCode
    let hardLimitMessage = ''

    const computeRemainingChecks = async (isInitial: boolean): Promise<{
      effectiveFileMax: number
      checks: Array<{ remaining: number; status: number; code: string; message: string }>
    }> => {
      const limits = await tenantLimits()
      const now = Date.now()
      const effectiveFileMax = options?.maxBytes !== undefined ? Math.min(limits.maxFileBytes, options.maxBytes) : limits.maxFileBytes
      const [physical, activeChunkedTenantRow, volume] = await Promise.all([
        physicalUsedBytes(),
        db.get<{ total: number }>(
          "SELECT COALESCE(SUM(total_bytes), 0) AS total FROM kb_upload_sessions WHERE tenant_id = $1 AND status IN ('uploading', 'completing') AND expires_at > $2",
          [tenantId, now],
        ),
        storage.statVolume(),
      ])
      const activeChunkedTenantBytes = Number(activeChunkedTenantRow?.total ?? 0)
      const tenantRemaining = Math.max(0, limits.quotaBytes - physical.used - activeChunkedTenantBytes - reserveState.inFlightTenantBytes)
      let spaceRemaining: number | undefined
      if (reservedSpaceId !== undefined) {
        const space = await assertSpaceActiveForWrite(db, reservedSpaceId)
        if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
          const [usage, activeChunkedSpaceRow] = await Promise.all([
            db.get<{ total: number }>(
              'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
              [tenantId, reservedSpaceId],
            ),
            db.get<{ total: number }>(
              "SELECT COALESCE(SUM(total_bytes), 0) AS total FROM kb_upload_sessions WHERE tenant_id = $1 AND space_id = $2 AND target_kind = 'document' AND status IN ('uploading', 'completing') AND expires_at > $3",
              [tenantId, reservedSpaceId, now],
            ),
          ])
          let baseUsed = Number(usage?.total ?? 0)
          if (isInitial && options?.relPath !== undefined) {
            const normalized = normalizeRelPath(options.relPath)
            const candidateKey = reservedSpaceId + '\0' + normalized.relPathLower
            if (!inFlightDocKeys.has(candidateKey)) {
              const existing = await db.get<{ size_bytes: number }>(
                "SELECT size_bytes FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active'",
                [tenantId, reservedSpaceId, normalized.relPathLower],
              )
              if (existing !== undefined) {
                existingDocCreditBytes = Number(existing.size_bytes)
                docKey = candidateKey
              }
            }
          }
          baseUsed = Math.max(0, baseUsed - existingDocCreditBytes)
          const spaceInFlight = Number(activeChunkedSpaceRow?.total ?? 0) + (inFlightSpaceBytes.get(reservedSpaceId) ?? 0)
          spaceRemaining = Math.max(0, Number(space.quota_bytes) - baseUsed - spaceInFlight)
        }
      }
      let submissionUserRemaining: number | undefined
      if (subUserId !== undefined) {
        const [userStats, tenantStats, activeUserSubRow, activeTenantSubRow] = await Promise.all([
          db.get<{ cnt: number; total: number }>(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
            [tenantId, subUserId],
          ),
          db.get<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
            [tenantId],
          ),
          db.get<{ cnt: number; total: number }>(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(total_bytes), 0) AS total FROM kb_upload_sessions WHERE tenant_id = $1 AND user_id = $2 AND target_kind = 'submission' AND status IN ('uploading', 'completing') AND expires_at > $3",
            [tenantId, subUserId, now],
          ),
          db.get<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM kb_upload_sessions WHERE tenant_id = $1 AND target_kind = 'submission' AND status IN ('uploading', 'completing') AND expires_at > $2",
            [tenantId, now],
          ),
        ])
        const inflightUserCnt = (inFlightUserSubmissionCount.get(subUserId) ?? 0) + Number(activeUserSubRow?.cnt ?? 0)
        const inflightUserBytes = (inFlightUserSubmissionBytes.get(subUserId) ?? 0) + Number(activeUserSubRow?.total ?? 0)
        const totalUserCnt = Number(userStats?.cnt ?? 0) + inflightUserCnt
        const totalUserBytes = Number(userStats?.total ?? 0) + inflightUserBytes
        const totalTenantCnt = Number(tenantStats?.cnt ?? 0) + reserveState.inFlightSubmissionCount + Number(activeTenantSubRow?.cnt ?? 0)
        const maxPendingUserBytes = effectiveSubmissionUserPendingBytesMax(limits.maxFileBytes)
        if (isInitial) {
          if (totalUserCnt >= SUBMISSION_USER_PENDING_MAX || totalUserBytes >= maxPendingUserBytes) {
            throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
          }
          if (totalTenantCnt >= SUBMISSION_TENANT_PENDING_MAX) {
            throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
          }
        }
        submissionUserRemaining = Math.max(0, maxPendingUserBytes - totalUserBytes)
      }
      let volumeAvailable: number | undefined
      if (volume !== undefined && volume.totalBytes > 0) {
        const minFree = Math.min(MIN_VOLUME_FREE_BYTES, Math.floor(volume.totalBytes * 0.05))
        volumeAvailable = Math.max(0, volume.freeBytes - activeChunkedTenantBytes - reserveState.inFlightTenantBytes - minFree)
      }
      const fileRemaining = Math.max(0, effectiveFileMax - reservedTotal)
      const checks: Array<{ remaining: number; status: number; code: string; message: string }> = [
        { remaining: fileRemaining, status: defaultStatus, code: defaultErrorCode, message: `file exceeds limit of ${effectiveFileMax} bytes` },
        ...(submissionUserRemaining !== undefined ? [{ remaining: submissionUserRemaining, status: 429, code: 'kb_submission_limit', message: 'pending submission limit exceeded for user' }] : []),
        ...(spaceRemaining !== undefined ? [{ remaining: spaceRemaining, status: 413, code: 'kb_space_quota_exceeded', message: 'knowledge space storage quota exceeded' }] : []),
        { remaining: tenantRemaining, status: 413, code: 'kb_quota_exceeded', message: 'knowledge base storage quota exceeded' },
        ...(volumeAvailable !== undefined ? [{ remaining: volumeAvailable, status: 507, code: 'kb_storage_full', message: 'knowledge base storage volume has insufficient free space' }] : []),
      ]
      return { effectiveFileMax, checks }
    }

    const addReservedBytes = (delta: number): void => {
      if (delta <= 0) return
      reservedTotal += delta
      reserveState.inFlightTenantBytes += delta
      if (reservedSpaceId !== undefined) {
        inFlightSpaceBytes.set(reservedSpaceId, (inFlightSpaceBytes.get(reservedSpaceId) ?? 0) + delta)
      }
      if (subUserId !== undefined) {
        inFlightUserSubmissionBytes.set(subUserId, (inFlightUserSubmissionBytes.get(subUserId) ?? 0) + delta)
      }
    }

    const shrinkReservation = (actualBytes: number): void => {
      if (released || actualBytes >= reservedTotal) return
      const excess = reservedTotal - Math.max(0, actualBytes)
      if (excess <= 0) return
      reservedTotal -= excess
      reserveState.inFlightTenantBytes = Math.max(0, reserveState.inFlightTenantBytes - excess)
      if (reservedSpaceId !== undefined) {
        const left = (inFlightSpaceBytes.get(reservedSpaceId) ?? 0) - excess
        if (left <= 0) inFlightSpaceBytes.delete(reservedSpaceId)
        else inFlightSpaceBytes.set(reservedSpaceId, left)
      }
      if (subUserId !== undefined) {
        const leftBytes = (inFlightUserSubmissionBytes.get(subUserId) ?? 0) - excess
        if (leftBytes <= 0) inFlightUserSubmissionBytes.delete(subUserId)
        else inFlightUserSubmissionBytes.set(subUserId, leftBytes)
      }
    }

    const release = (): void => {
      if (released) return
      released = true
      reserveState.inFlightTenantBytes = Math.max(0, reserveState.inFlightTenantBytes - reservedTotal)
      if (reservedSpaceId !== undefined) {
        const left = (inFlightSpaceBytes.get(reservedSpaceId) ?? 0) - reservedTotal
        if (left <= 0) inFlightSpaceBytes.delete(reservedSpaceId)
        else inFlightSpaceBytes.set(reservedSpaceId, left)
      }
      if (docKey !== undefined) inFlightDocKeys.delete(docKey)
      if (subUserId !== undefined) {
        reserveState.inFlightSubmissionCount = Math.max(0, reserveState.inFlightSubmissionCount - 1)
        const leftCnt = (inFlightUserSubmissionCount.get(subUserId) ?? 0) - 1
        if (leftCnt <= 0) inFlightUserSubmissionCount.delete(subUserId)
        else inFlightUserSubmissionCount.set(subUserId, leftCnt)
        const leftBytes = (inFlightUserSubmissionBytes.get(subUserId) ?? 0) - reservedTotal
        if (leftBytes <= 0) inFlightUserSubmissionBytes.delete(subUserId)
        else inFlightUserSubmissionBytes.set(subUserId, leftBytes)
      }
    }

    try {
      await withReserveLock(async () => {
        const { effectiveFileMax, checks } = await computeRemainingChecks(true)
        if (hasDeclaredLength) {
          for (const check of checks) {
            if (declared > check.remaining) {
              throw new HttpError(check.status, check.code, check.message)
            }
          }
        }
        const tightest = checks.reduce((best, cur) => (cur.remaining < best.remaining ? cur : best))
        hardLimitStatus = tightest.status
        hardLimitCode = tightest.code
        hardLimitMessage = tightest.message
        if (effectiveFileMax > 0 && tightest.remaining <= 0 && (!hasDeclaredLength || declared > 0)) {
          throw new HttpError(tightest.status, tightest.code, tightest.message)
        }
        const initialBytes = hasDeclaredLength
          ? declared
          : Math.min(CHUNKED_RESERVE_MIN_STEP_BYTES, Math.max(0, tightest.remaining))
        if (docKey !== undefined) inFlightDocKeys.add(docKey)
        if (subUserId !== undefined) {
          reserveState.inFlightSubmissionCount += 1
          inFlightUserSubmissionCount.set(subUserId, (inFlightUserSubmissionCount.get(subUserId) ?? 0) + 1)
        }
        addReservedBytes(initialBytes)
      })
    } catch (error) {
      req.resume()
      throw error
    }

    let chunkedStepBytes = CHUNKED_RESERVE_MIN_STEP_BYTES
    const growReservation = async (neededBytes: number): Promise<void> => {
      if (hasDeclaredLength) {
        throw new HttpError(hardLimitStatus, hardLimitCode, hardLimitMessage)
      }
      await withReserveLock(async () => {
        if (released) throw new HttpError(500, 'kb_reservation_released', 'upload reservation already released')
        if (neededBytes <= reservedTotal) return
        const deltaNeeded = neededBytes - reservedTotal
        const { checks } = await computeRemainingChecks(false)
        for (const check of checks) {
          if (deltaNeeded > check.remaining) {
            throw new HttpError(check.status, check.code, check.message)
          }
        }
        const tightest = checks.reduce((best, cur) => (cur.remaining < best.remaining ? cur : best))
        const desiredStep = Math.max(deltaNeeded, chunkedStepBytes)
        const cappedStep = Math.max(deltaNeeded, Math.min(desiredStep, Math.floor(tightest.remaining / 2)))
        addReservedBytes(Math.min(cappedStep, tightest.remaining))
        chunkedStepBytes = Math.min(CHUNKED_RESERVE_MAX_STEP_BYTES, chunkedStepBytes * 2)
      })
    }

    const tmpName = '.tmp-' + randomBytes(12).toString('hex') + '.bin'
    const tmpPath = join(tenantRoot, tmpName)
    let sizeBytes = 0
    const hasher = createHash('sha256')
    const ws = createWriteStream(tmpPath, { mode: 0o600 })
    let wsError: unknown
    ws.on('error', (error) => { wsError ??= error })
    const waitForDrain = (): Promise<void> => new Promise<void>((resolve, reject) => {
      if (wsError !== undefined) { reject(wsError); return }
      const cleanup = (): void => {
        ws.off('drain', onDrain)
        ws.off('error', onError)
        ws.off('close', onClose)
      }
      const onDrain = (): void => { cleanup(); resolve() }
      const onError = (error: unknown): void => { cleanup(); reject(error) }
      const onClose = (): void => { cleanup(); reject(wsError ?? new Error('write stream closed')) }
      ws.once('drain', onDrain)
      ws.once('error', onError)
      ws.once('close', onClose)
    })
    const finishWriteStream = (): Promise<void> => new Promise<void>((resolve, reject) => {
      if (wsError !== undefined) { reject(wsError); return }
      const cleanup = (): void => {
        ws.off('finish', onFinish)
        ws.off('error', onError)
      }
      const onFinish = (): void => { cleanup(); resolve() }
      const onError = (error: unknown): void => { cleanup(); reject(error) }
      ws.once('finish', onFinish)
      ws.once('error', onError)
      ws.end()
    })
    const closeWriteStreamOnAbort = async (): Promise<void> => {
      if (ws.closed) return
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.destroy()
      })
    }
    const streamRequestToTemp = (): Promise<void> => new Promise<void>((resolve, reject) => {
      let settled = false
      let ended = false
      let chain: Promise<void> = Promise.resolve()
      const finish = (err?: unknown): void => {
        if (settled) return
        settled = true
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onReqError)
        req.off('aborted', onAborted)
        req.off('close', onClose)
        if (err !== undefined) {
          req.resume()
          reject(err)
        } else {
          resolve()
        }
      }
      const onData = (rawChunk: Buffer | string): void => {
        if (settled) return
        req.pause()
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        chain = chain.then(async () => {
          if (settled) return
          if (wsError !== undefined) throw wsError
          sizeBytes += chunk.length
          if (sizeBytes > reservedTotal) {
            await growReservation(sizeBytes)
          }
          hasher.update(chunk)
          if (!ws.write(chunk)) {
            await waitForDrain()
          }
          if (!settled) req.resume()
        }).catch((error: unknown) => {
          finish(error)
        })
      }
      const onEnd = (): void => {
        ended = true
        void chain.then(() => finish(), (error: unknown) => finish(error))
      }
      const onReqError = (error: unknown): void => { finish(error) }
      const onAborted = (): void => { finish(new Error('request aborted')) }
      const onClose = (): void => {
        if (!ended && (req.complete === false || (req.complete === undefined && !req.readableEnded))) {
          finish(new Error('request closed prematurely'))
        }
      }
      const isAborted = (): boolean => req.aborted === true || req.destroyed
      if (isAborted()) {
        finish(new Error('request aborted'))
        return
      }
      if (req.readableEnded) {
        onEnd()
        return
      }
      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onReqError)
      req.once('aborted', onAborted)
      req.once('close', onClose)
      req.resume()
      if (isAborted()) {
        finish(new Error('request aborted'))
      } else if (req.readableEnded) {
        onEnd()
      }
    })
    try {
      await streamRequestToTemp()
      await finishWriteStream()
      shrinkReservation(sizeBytes)
      return { tmpPath, sha256: hasher.digest('hex'), sizeBytes, moved: false, releaseReservation: release }
    } catch (error) {
      await closeWriteStreamOnAbort()
      await rm(tmpPath, { force: true }).catch(() => undefined)
      release()
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }
  }

  async function cleanupStagedBlob(staged: StagedBlob | undefined): Promise<void> {
    if (staged === undefined) return
    try {
      if (staged.committed) return
      if (staged.moved && staged.ownsFinalPath && staged.finalPath !== undefined) {
        const finalPath = staged.finalPath
        await db.transaction(async (tx) => {
          await lockQuota(tx, tenantId)
          const live = await tx.get<{ sha256: string }>(
            'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
            [tenantId, staged.sha256],
          )
          if (live !== undefined) return
          await rm(finalPath, { force: true }).catch(() => undefined)
        }, { isolation: 'read_committed' }).catch(() => undefined)
        return
      }
      await rm(staged.tmpPath, { force: true }).catch(() => undefined)
    } finally {
      staged.releaseReservation?.()
    }
  }

  const createdShards = new Set<string>()

  async function ensureShardDir(shard: string): Promise<void> {
    if (createdShards.has(shard)) return
    await mkdir(join(tenantRoot, shard), { recursive: true, mode: 0o700 })
    createdShards.add(shard)
  }

  async function commitStagedBlobInTx(tx: Db, staged: StagedBlob, quotaBytes: number, now: number): Promise<void> {
    await ensureShardDir(staged.sha256.slice(0, 2))
    await lockQuota(tx, tenantId)
    const existing = await tx.get<{ sha256: string }>(
      'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, staged.sha256],
    )
    if (existing === undefined) {
      const current = await physicalUsedBytes(tx)
      if (current.used + staged.sizeBytes > quotaBytes) {
        throw new HttpError(413, 'kb_quota_exceeded', 'knowledge base storage quota exceeded')
      }
      await tx.run(
        'INSERT INTO kb_blobs (tenant_id, sha256, size_bytes, created_at, last_referenced_at) VALUES ($1, $2, $3, $4, $4)',
        [tenantId, staged.sha256, staged.sizeBytes, now],
      )
    } else {
      await tx.run(
        'UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3',
        [now, tenantId, staged.sha256],
      )
    }
    const finalPath = blobPath(staged.sha256)
    staged.finalPath = finalPath
    try {
      let exists = false
      try {
        await stat(finalPath)
        exists = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (existing !== undefined && exists) {
        await rm(staged.tmpPath, { force: true })
        staged.moved = true
        staged.ownsFinalPath = false
      } else {
        if (exists) await rm(finalPath, { force: true }).catch(() => undefined)
        try {
          await rename(staged.tmpPath, finalPath)
        } catch (renameError) {
          if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') {
            const shard = staged.sha256.slice(0, 2)
            createdShards.delete(shard)
            await ensureShardDir(shard)
            await rename(staged.tmpPath, finalPath)
          } else {
            throw renameError
          }
        }
        staged.moved = true
        staged.ownsFinalPath = true
      }
    } catch (error) {
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }
  }

  async function ingestStreamToCas(req: IncomingMessage): Promise<{ sha256: string; sizeBytes: number }> {
    const staged = await stageStreamToTemp(req)
    const limits = await tenantLimits()
    try {
      await db.transaction(async (tx) => {
        await commitStagedBlobInTx(tx, staged, limits.quotaBytes, Date.now())
      }, { isolation: 'read_committed' })
      staged.committed = true
      staged.releaseReservation?.()
      return { sha256: staged.sha256, sizeBytes: staged.sizeBytes }
    } finally {
      await cleanupStagedBlob(staged)
    }
  }

  async function streamBlob(req: IncomingMessage, res: ServerResponse, digest: string, options: {
    contentType: string
    contentDisposition?: string
    frameOptions?: 'DENY' | 'SAMEORIGIN'
    csp?: string
    maxBytes?: number
    truncateAtBytes?: number
    etag?: string
  }): Promise<void> {
    const filePath = blobPath(digest)
    let fh
    try {
      fh = await open(filePath, 'r')
    } catch {
      throw new HttpError(404, 'kb_blob_not_found', 'blob not found')
    }
    let closedByStream = false
    try {
      const info = await fh.stat()
      const total = info.size
      if (options.maxBytes !== undefined && total > options.maxBytes) {
        throw new HttpError(413, 'kb_preview_too_large', 'file exceeds inline preview limit')
      }
      const truncateLimit = options.truncateAtBytes
      const truncated = truncateLimit !== undefined && total > truncateLimit
      let effectiveTotal = truncated ? truncateLimit : total
      if (truncated && effectiveTotal > 0) {
        const probeLen = Math.min(4, effectiveTotal)
        const probeStart = effectiveTotal - probeLen
        const probe = Buffer.alloc(probeLen)
        const { bytesRead } = await fh.read(probe, 0, probeLen, probeStart)
        let leadIdx = bytesRead
        let cont = 0
        while (leadIdx > 0 && cont < 3 && ((probe[leadIdx - 1] ?? 0) & 0xc0) === 0x80) {
          leadIdx -= 1
          cont += 1
        }
        let trimEnd = bytesRead
        if (leadIdx > 0) {
          const lead = probe[leadIdx - 1] ?? 0
          const expectedLen = (lead & 0x80) === 0 ? 1
            : (lead & 0xe0) === 0xc0 ? 2
              : (lead & 0xf0) === 0xe0 ? 3
                : (lead & 0xf8) === 0xf0 ? 4
                  : 0
          if (expectedLen > 1 && cont + 1 < expectedLen) {
            trimEnd = leadIdx - 1
          }
        }
        effectiveTotal = probeStart + trimEnd
      }
      const etag = options.etag ?? (truncated ? `"${digest}-t${String(effectiveTotal)}"` : `"${digest}"`)
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag) && req.headers.range === undefined) {
        res.writeHead(304, { etag, 'cache-control': 'no-store' })
        res.end()
        return
      }
      const parsedRange = truncated ? { kind: 'none' as const } : parseSingleRange(req.headers.range, total)
      if (parsedRange.kind === 'invalid') {
        res.writeHead(416, { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes', 'cache-control': 'no-store' })
        res.end()
        return
      }
      const headers: Record<string, string | number> = {
        'content-type': options.contentType,
        'x-content-type-options': 'nosniff',
        'accept-ranges': truncated ? 'none' : 'bytes',
        'cache-control': 'no-store',
        etag,
      }
      if (truncated) {
        headers['x-kb-preview-truncated'] = '1'
        headers['x-kb-total-bytes'] = String(total)
      }
      if (options.contentDisposition !== undefined) headers['content-disposition'] = options.contentDisposition
      if (options.frameOptions !== undefined) headers['x-frame-options'] = options.frameOptions
      if (options.csp !== undefined) headers['content-security-policy'] = options.csp
      if (parsedRange.kind === 'partial') {
        headers['content-range'] = `bytes ${parsedRange.start}-${parsedRange.end}/${total}`
        headers['content-length'] = parsedRange.end - parsedRange.start + 1
        res.writeHead(206, headers)
        if (req.method === 'HEAD') { res.end(); return }
        closedByStream = true
        await pipeline(fh.createReadStream({ start: parsedRange.start, end: parsedRange.end }), res)
      } else {
        headers['content-length'] = effectiveTotal
        res.writeHead(200, headers)
        if (req.method === 'HEAD') { res.end(); return }
        if (effectiveTotal === 0) { res.end(); return }
        closedByStream = true
        await pipeline(
          truncated
            ? fh.createReadStream({ start: 0, end: effectiveTotal - 1 })
            : fh.createReadStream(),
          res,
        )
      }
    } catch (error) {
      if (!isIgnorableStreamError(error)) {
        if (res.headersSent) res.destroy()
        else throw error
      }
    } finally {
      if (!closedByStream) await fh.close().catch(() => undefined)
    }
  }

  async function readBlobHead(digest: string, length = 32): Promise<{ head: Buffer; size: number }> {
    const filePath = blobPath(digest)
    let fh
    try {
      fh = await open(filePath, 'r')
    } catch {
      throw new HttpError(404, 'kb_blob_not_found', 'blob not found')
    }
    try {
      const info = await fh.stat()
      const buf = Buffer.alloc(Math.min(length, Math.max(0, info.size)))
      if (buf.length > 0) await fh.read(buf, 0, buf.length, 0)
      return { head: buf, size: info.size }
    } finally {
      await fh.close().catch(() => undefined)
    }
  }

  return {
    quotaInfo,
    updateQuota,
    stageStreamToTemp,
    cleanupStagedBlob,
    commitStagedBlobInTx,
    ingestStreamToCas,
    streamBlob,
    readBlobHead,
  }
}

export type KnowledgeBlobOps = ReturnType<typeof createKnowledgeBlobOps>
