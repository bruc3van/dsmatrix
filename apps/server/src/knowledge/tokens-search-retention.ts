import { randomBytes } from 'node:crypto'
import { lstat, readdir, rename, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  KB_RUN_TOKEN_PREFIX,
  type KnowledgeSearchHit,
  type KnowledgeSearchResponse,
} from '@dsmatrix/protocol'
import { randomToken, sha256 } from '../crypto.ts'
import { deleteKbDocumentSearch, searchKbDocuments, upsertKbDocumentSearch } from '../db.ts'
import { HttpError } from '../http.ts'
import { extractSearchableTextDetailed } from '../kb-text-extract.ts'
import type { User } from '../store.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import { isIsoDate, lockQuota, lockSpace, matchPathPrefix, parseTags } from './path-mime.ts'
import type { KnowledgePermissionOps } from './permissions.ts'
import {
  BLOB_GC_GRACE_MS,
  DAY_MS,
  KB_DEVICE_TOKEN_RENEW_BEFORE_MS,
  KB_DEVICE_TOKEN_TTL_MS,
  KB_TOKEN_PREFIX,
  SHA256_RE,
  TMP_ORPHAN_AGE_MS,
  type KbDocumentRow,
  type KbTokenAuth,
  type KnowledgeBaseContext,
} from './types.ts'

async function readDirEntriesIfExists(
  dirPath: string,
  options?: { readonly allowNotDir?: boolean },
): Promise<string[]> {
  try {
    return await readdir(dirPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || (options?.allowNotDir === true && code === 'ENOTDIR')) {
      return []
    }
    if (code === 'EACCES' || code === 'EPERM') {
      console.warn(
        '[kb-retention] failed to read directory (if upgraded from <= 2.3.0-rc.7, run: chown -R -P -h 10001:10001 /data):',
        dirPath,
        err,
      )
      return []
    }
    console.warn('[kb-retention] failed to read directory:', dirPath, err)
    return []
  }
}

export function createKnowledgeTokenSearchRetentionOps(
  base: KnowledgeBaseContext,
  core: KnowledgeCoreHelpers,
  perms: KnowledgePermissionOps,
  hooks?: {
    cleanupExpiredChunkedUploads?: (now: number, options?: { tmpMaxAgeMs?: number }) => Promise<{ removedSessions: number; removedDirs: number }>
  },
) {
  const { db, tenantId, store, config, sealer, tenantRoot, blobPath } = base
  const { nextSpaceRevision, recomputeSpaceManifest } = core
  const { resolveUserSpaces } = perms

  const inflightTokens = new Map<string, Promise<{ token: string; tokenHash: string; createdAt: number }>>()

  async function ensureDeviceToken(deviceId: string, userId: string): Promise<{ token: string; tokenHash: string; createdAt: number }> {
    const inflightKey = deviceId + '\0' + userId
    const pending = inflightTokens.get(inflightKey)
    if (pending !== undefined) return pending
    const task = (async () => {
      const existing = await db.get<{ token_sealed: string; token_hash: string; created_at: number; user_id: string; expires_at: number | null }>(
        'SELECT token_sealed, token_hash, created_at, user_id, expires_at FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      const now = Date.now()
      if (existing !== undefined && existing.user_id === userId && existing.expires_at !== null && Number(existing.expires_at) - now > KB_DEVICE_TOKEN_RENEW_BEFORE_MS) {
        return { token: sealer.open(existing.token_sealed), tokenHash: existing.token_hash, createdAt: Number(existing.created_at) }
      }
      const token = KB_TOKEN_PREFIX + randomToken(32)
      const tokenHash = sha256(token)
      await db.run(
        `INSERT INTO kb_device_tokens (tenant_id, device_id, user_id, token_hash, token_sealed, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           token_hash = EXCLUDED.token_hash,
           token_sealed = EXCLUDED.token_sealed,
           created_at = EXCLUDED.created_at,
           expires_at = EXCLUDED.expires_at`,
        [tenantId, deviceId, userId, tokenHash, sealer.seal(token), now, now + KB_DEVICE_TOKEN_TTL_MS],
      )
      const winner = await db.get<{ token_sealed: string; token_hash: string; created_at: number }>(
        'SELECT token_sealed, token_hash, created_at FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      if (winner === undefined) return { token, tokenHash, createdAt: now }
      return { token: sealer.open(winner.token_sealed), tokenHash: winner.token_hash, createdAt: Number(winner.created_at) }
    })()
    inflightTokens.set(inflightKey, task)
    try {
      return await task
    } finally {
      inflightTokens.delete(inflightKey)
    }
  }

  async function authenticateToken(rawToken: string | undefined): Promise<KbTokenAuth | undefined> {
    if (rawToken === undefined || !rawToken.startsWith(KB_TOKEN_PREFIX)) return undefined
    const row = await db.get<{ device_id: string; user_id: string; expires_at: number | null; device_status: string | null }>(
      `SELECT t.device_id, t.user_id, t.expires_at, d.status AS device_status
       FROM kb_device_tokens t
       LEFT JOIN devices d ON d.tenant_id = t.tenant_id AND d.id = t.device_id
       WHERE t.tenant_id = $1 AND t.token_hash = $2`,
      [tenantId, sha256(rawToken)],
    )
    if (row === undefined || row.device_status !== 'active') return undefined
    if (row.expires_at !== null && Number(row.expires_at) < Date.now()) return undefined
    const person = await store.user(row.user_id)
    if (person?.status !== 'active') return undefined
    return { deviceId: row.device_id, userId: row.user_id, person }
  }

  async function issueRunToken(
    runId: string,
    userId: string,
    allowedSpaceIds: readonly string[],
    expiresAt: number,
  ): Promise<{ token: string; tokenHash: string }> {
    const token = KB_RUN_TOKEN_PREFIX + randomToken(32)
    const tokenHash = sha256(token)
    const now = Date.now()
    const spaceJson = JSON.stringify([...new Set(allowedSpaceIds)])
    const changed = await db.run(
      `INSERT INTO kb_run_tokens (run_id, tenant_id, user_id, token_hash, allowed_space_ids_json, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (run_id) DO UPDATE SET
         user_id = $3, token_hash = $4, allowed_space_ids_json = $5, created_at = $6, expires_at = $7
       WHERE kb_run_tokens.tenant_id = $2`,
      [runId, tenantId, userId, tokenHash, spaceJson, now, expiresAt],
    )
    if (changed === 0) {
      throw new HttpError(409, 'kb_run_token_tenant_conflict', 'run token conflicts with another tenant')
    }
    return { token, tokenHash }
  }

  async function revokeRunToken(runId: string): Promise<void> {
    await db.run('DELETE FROM kb_run_tokens WHERE tenant_id = $1 AND run_id = $2', [tenantId, runId])
  }

  async function authenticateRunToken(rawToken: string | undefined): Promise<{
    runId: string
    userId: string
    person: User
    allowedSpaceIds: ReadonlySet<string>
  } | undefined> {
    if (rawToken === undefined || !rawToken.startsWith(KB_RUN_TOKEN_PREFIX)) return undefined
    const row = await db.get<{
      run_id: string
      user_id: string
      allowed_space_ids_json: string
      expires_at: number
      run_status: string | null
      run_lease_expires_at: number | null
      run_cancelled: number | null
      run_user_id: string | null
    }>(
      `SELECT t.run_id, t.user_id, t.allowed_space_ids_json, t.expires_at,
              r.status AS run_status, r.lease_expires_at AS run_lease_expires_at,
              r.cancelled AS run_cancelled, r.user_id AS run_user_id
       FROM kb_run_tokens t
       LEFT JOIN task_runs r ON r.tenant_id = t.tenant_id AND r.id = t.run_id
       WHERE t.tenant_id = $1 AND t.token_hash = $2`,
      [tenantId, sha256(rawToken)],
    )
    const now = Date.now()
    if (row === undefined || Number(row.expires_at) <= now) return undefined
    if (
      row.run_status === null
      || !['leased', 'running', 'awaiting_approval', 'awaiting_takeover'].includes(row.run_status)
      || Number(row.run_cancelled ?? 0) !== 0
      || row.run_user_id !== row.user_id
      || row.run_lease_expires_at === null
      || Number(row.run_lease_expires_at) <= now
    ) {
      return undefined
    }
    const person = await store.user(row.user_id)
    if (person?.status !== 'active') return undefined
    let parsedSpaces: unknown
    try {
      parsedSpaces = JSON.parse(row.allowed_space_ids_json)
    } catch {
      return undefined
    }
    if (!Array.isArray(parsedSpaces)) return undefined
    const allowedSpaceIds = new Set(parsedSpaces.filter((item): item is string => typeof item === 'string'))
    return { runId: row.run_id, userId: row.user_id, person, allowedSpaceIds }
  }

  async function revokeDeviceToken(deviceId: string): Promise<void> {
    await db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2', [tenantId, deviceId])
  }

  async function revokeUserTokens(userId: string): Promise<void> {
    await db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  async function revokeOtherUserTokens(userId: string, keepDeviceId: string): Promise<void> {
    await db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND user_id = $2 AND device_id <> $3', [tenantId, userId, keepDeviceId])
  }

  async function runRetention(now = Date.now(), options?: { blobGraceMs?: number; tmpMaxAgeMs?: number }): Promise<{ expiredDocs: number; trashedDocs: number; removedTmp: number; removedBlobs: number }> {
    const chunkItems = <T>(items: readonly T[], size = 200): T[][] => {
      const out: T[][] = []
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
      return out
    }
    const EXPIRE_BATCH = 500
    const TRASH_BATCH = 500
    const BLOB_GC_BATCH = 200

    let expiredDocs = 0
    const expiringSpaces = await db.all<{ id: string; retention_days: number }>(
      'SELECT id, retention_days FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL AND retention_days IS NOT NULL AND retention_days > 0',
      [tenantId],
    )
    for (const space of expiringSpaces) {
      const retentionDays = Number(space.retention_days)
      const expireCutoff = now - retentionDays * DAY_MS
      let spaceRemoved = 0
      let spaceRemovedPerms = 0
      for (;;) {
        const batch = await db.transaction(async (tx) => {
          await lockSpace(tx, tenantId, space.id)
          const expiring = await tx.all<{ id: string; rel_path_lower: string }>(
            `SELECT id, rel_path_lower FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND updated_at < $3 ORDER BY id ASC LIMIT ${String(EXPIRE_BATCH)}`,
            [tenantId, space.id, expireCutoff],
          )
          if (expiring.length === 0) return { removed: 0, removedPerms: 0 }
          const nextRev = await nextSpaceRevision(tx, space.id)
          let removed = 0
          for (const idChunk of chunkItems(expiring.map(doc => doc.id))) {
            const placeholders = idChunk.map((_, i) => '$' + String(i + 5)).join(', ')
            removed += await tx.run(
              `UPDATE kb_documents SET deleted_at = $1, deleted_flag_key = id, updated_at = $1, change_revision = $2, doc_revision = doc_revision + 1 WHERE tenant_id = $3 AND space_id = $4 AND deleted_at IS NULL AND id IN (${placeholders})`,
              [now, nextRev, tenantId, space.id, ...idChunk],
            )
            for (const docId of idChunk) {
              await deleteKbDocumentSearch(tx, tenantId, docId)
            }
          }
          let removedPerms = 0
          const expiredPaths = [...new Set(expiring.map(doc => doc.rel_path_lower))]
          for (const pathChunk of chunkItems(expiredPaths)) {
            const placeholders = pathChunk.map((_, i) => '$' + String(i + 3)).join(', ')
            removedPerms += await tx.run(
              `DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower IN (${placeholders})`,
              [tenantId, space.id, ...pathChunk],
            )
          }
          if (removed > 0) {
            await recomputeSpaceManifest(tx, space.id, now, nextRev)
            if (removedPerms > 0) await store.bumpConfigAndKbRevision(tx)
            else await store.bumpKbRevision(tx)
          }
          return { removed, removedPerms }
        }, { isolation: 'read_committed' })
        spaceRemoved += batch.removed
        spaceRemovedPerms += batch.removedPerms
        if (batch.removed === 0) break
      }
      if (spaceRemoved > 0) {
        expiredDocs += spaceRemoved
        if (spaceRemovedPerms > 0) store.invalidateCache()
        else store.invalidateTenantCache()
        await store.audit({
          actorType: 'system',
          action: 'kb.document.expired',
          target: space.id,
          detail: { spaceId: space.id, count: spaceRemoved, retentionDays },
        })
      }
    }

    let trashedDocs = 0
    if (config.knowledgeTrashRetentionDays > 0) {
      const cutoff = now - config.knowledgeTrashRetentionDays * DAY_MS
      for (;;) {
        const removed = await db.transaction(async (tx) => {
          const expired = await tx.all<{ id: string; space_id: string }>(
            `SELECT id, space_id FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NOT NULL AND deleted_at < $2 ORDER BY id ASC LIMIT ${String(TRASH_BATCH)}`,
            [tenantId, cutoff],
          )
          if (expired.length === 0) return 0
          const affectedSpaceIds = [...new Set(expired.map(doc => doc.space_id))].sort()
          for (const spaceId of affectedSpaceIds) {
            await lockSpace(tx, tenantId, spaceId)
          }
          for (const idChunk of chunkItems(expired.map(doc => doc.id))) {
            const placeholders = idChunk.map((_, i) => '$' + String(i + 2)).join(', ')
            await tx.run(
              `DELETE FROM kb_document_versions WHERE tenant_id = $1 AND document_id IN (${placeholders})`,
              [tenantId, ...idChunk],
            )
            await tx.run(
              `DELETE FROM kb_documents WHERE tenant_id = $1 AND id IN (${placeholders})`,
              [tenantId, ...idChunk],
            )
          }
          // Once tombstones are physically purged, older revisions can no longer produce complete incremental deltas.
          for (const spaceId of affectedSpaceIds) {
            await tx.run(
              'UPDATE kb_spaces SET min_incremental_revision = manifest_revision WHERE tenant_id = $1 AND id = $2 AND min_incremental_revision < manifest_revision',
              [tenantId, spaceId],
            )
          }
          return expired.length
        }, { isolation: 'read_committed' })
        trashedDocs += removed
        if (removed < TRASH_BATCH) break
      }
      for (;;) {
        const removedFolders = await db.transaction(async (tx) => {
          const expiredFolders = await tx.all<{ space_id: string; path_lower: string }>(
            `SELECT space_id, path_lower FROM kb_folders WHERE tenant_id = $1 AND deleted_at IS NOT NULL AND deleted_at < $2 ORDER BY space_id ASC, path_lower ASC LIMIT ${String(TRASH_BATCH)}`,
            [tenantId, cutoff],
          )
          if (expiredFolders.length === 0) return 0
          const affectedSpaceIds = [...new Set(expiredFolders.map(folder => folder.space_id))].sort()
          for (const spaceId of affectedSpaceIds) {
            await lockSpace(tx, tenantId, spaceId)
          }
          for (const folder of expiredFolders) {
            await tx.run(
              'DELETE FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = $3 AND deleted_at IS NOT NULL AND deleted_at < $4',
              [tenantId, folder.space_id, folder.path_lower, cutoff],
            )
          }
          for (const spaceId of affectedSpaceIds) {
            await tx.run(
              'UPDATE kb_spaces SET min_incremental_revision = manifest_revision WHERE tenant_id = $1 AND id = $2 AND min_incremental_revision < manifest_revision',
              [tenantId, spaceId],
            )
          }
          return expiredFolders.length
        }, { isolation: 'read_committed' })
        if (removedFolders < TRASH_BATCH) break
      }
    }

    let removedTmp = 0
    const tmpMaxAge = options?.tmpMaxAgeMs ?? TMP_ORPHAN_AGE_MS
    const rootEntries = await readDirEntriesIfExists(tenantRoot)
    for (const name of rootEntries) {
      if (!name.startsWith('.tmp-')) continue
      const full = join(tenantRoot, name)
      const info = await lstat(full).catch(() => undefined)
      if (info === undefined || !info.isFile() || now - info.mtimeMs <= tmpMaxAge) continue
      try {
        await rm(full, { force: true })
        removedTmp += 1
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          console.warn('[kb-retention] failed to remove stale temp file:', full, err)
        }
      }
    }

    if (hooks?.cleanupExpiredChunkedUploads !== undefined) {
      const cleaned = await hooks.cleanupExpiredChunkedUploads(now, { tmpMaxAgeMs: tmpMaxAge })
      removedTmp += cleaned.removedDirs
    }

    const graceMs = options?.blobGraceMs ?? BLOB_GC_GRACE_MS
    const refCutoff = now - graceMs
    const gcDigests: string[] = []
    let lastSha = ''
    for (;;) {
      const candidates = await db.all<{ sha256: string }>(
        `SELECT b.sha256 FROM kb_blobs b
         WHERE b.tenant_id = $1 AND b.last_referenced_at < $2 AND b.sha256 > $3
           AND NOT EXISTS (SELECT 1 FROM kb_documents d WHERE d.tenant_id = b.tenant_id AND d.sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM kb_document_versions v WHERE v.tenant_id = b.tenant_id AND v.sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM kb_submissions s WHERE s.tenant_id = b.tenant_id AND s.sha256 = b.sha256 AND s.status = 'pending')
         ORDER BY b.sha256 ASC
         LIMIT ${String(BLOB_GC_BATCH)}`,
        [tenantId, refCutoff, lastSha],
      )
      if (candidates.length === 0) break
      for (const row of candidates) {
        lastSha = row.sha256
        const originalPath = blobPath(row.sha256)
        const tombstonePath = join(tenantRoot, '.tmp-gc-' + randomBytes(6).toString('hex'))
        let movedInTx = false
        let result: { deleted: boolean; moved: boolean }
        try {
          result = await db.transaction(async (tx) => {
            await lockQuota(tx, tenantId)
            const stillEligible = await tx.get<{ sha256: string }>(
              `SELECT b.sha256 FROM kb_blobs b
               WHERE b.tenant_id = $1 AND b.sha256 = $2 AND b.last_referenced_at < $3
                 AND NOT EXISTS (SELECT 1 FROM kb_documents d WHERE d.tenant_id = b.tenant_id AND d.sha256 = b.sha256)
                 AND NOT EXISTS (SELECT 1 FROM kb_document_versions v WHERE v.tenant_id = b.tenant_id AND v.sha256 = b.sha256)
                 AND NOT EXISTS (SELECT 1 FROM kb_submissions s WHERE s.tenant_id = b.tenant_id AND s.sha256 = b.sha256 AND s.status = 'pending')`,
              [tenantId, row.sha256, refCutoff],
            )
            if (stillEligible === undefined) return { deleted: false, moved: false }
            await tx.run('DELETE FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2', [tenantId, row.sha256])
            let moved = false
            try {
              await rename(originalPath, tombstonePath)
              moved = true
              movedInTx = true
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
            }
            return { deleted: true, moved }
          }, { isolation: 'read_committed' })
        } catch (err) {
          if (movedInTx) {
            try {
              await stat(originalPath)
              await rm(tombstonePath, { force: true }).catch(() => undefined)
            } catch {
              await rename(tombstonePath, originalPath).catch(() => undefined)
            }
          }
          throw err
        }
        if (result.moved) {
          await rm(tombstonePath, { force: true }).catch(() => undefined)
        }
        if (result.deleted) {
          gcDigests.push(row.sha256)
        }
      }
      if (candidates.length < BLOB_GC_BATCH) break
    }
    let removedOrphans = 0
    const shardNames = await readDirEntriesIfExists(tenantRoot)
    for (const shard of shardNames) {
      if (!/^[0-9a-f]{2}$/i.test(shard)) continue
      const shardPath = join(tenantRoot, shard)
      const names = await readDirEntriesIfExists(shardPath, { allowNotDir: true })
      if (names.length === 0) continue
      const shardKnown = new Set(
        (await db.all<{ sha256: string }>(
          'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 LIKE $2',
          [tenantId, shard.toLowerCase() + '%'],
        )).map(row => row.sha256),
      )
      for (const name of names) {
        const digest = name.endsWith('.bin') ? name.slice(0, -4).toLowerCase() : ''
        if (!SHA256_RE.test(digest) || shardKnown.has(digest)) continue
        const full = join(shardPath, name)
        const info = await stat(full).catch(() => undefined)
        if (info === undefined || !info.isFile() || now - info.mtimeMs <= graceMs) continue
        const tombstonePath = join(tenantRoot, '.tmp-gc-' + randomBytes(6).toString('hex'))
        const moved = await db.transaction(async (tx) => {
          await lockQuota(tx, tenantId)
          const live = await tx.get<{ sha256: string }>(
            'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
            [tenantId, digest],
          )
          if (live !== undefined) return false
          const fresh = await stat(full).catch(() => undefined)
          if (fresh === undefined || !fresh.isFile() || Date.now() - fresh.mtimeMs <= graceMs) return false
          try {
            await rename(full, tombstonePath)
            return true
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code
            if (code === 'ENOENT') return false
            if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EISDIR') {
              console.warn('[kb-retention] failed to quarantine orphan blob:', full, err)
              return false
            }
            throw err
          }
        }, { isolation: 'read_committed' })
        if (!moved) continue
        await rm(tombstonePath, { force: true }).catch(() => undefined)
        removedOrphans += 1
      }
    }
    return { expiredDocs, trashedDocs, removedTmp, removedBlobs: gcDigests.length + removedOrphans }
  }

  async function searchDocuments(
    person: User,
    options: { query: string; spaceId?: string; pathPrefix?: string; limit?: number; allowedSpaceIds?: ReadonlySet<string> },
  ): Promise<KnowledgeSearchResponse> {
    const query = options.query.trim()
    if (query === '' || person.status !== 'active' || person.role === 'secadmin') return { query, results: [] }
    const allSpaces = await resolveUserSpaces(person, undefined, { includeDocuments: false, includeStats: false })
    const spaces = options.allowedSpaceIds !== undefined
      ? allSpaces.filter(s => options.allowedSpaceIds?.has(s.id))
      : allSpaces
    if (spaces.length === 0) return { query, results: [] }
    const spaceById = new Map(spaces.map(s => [s.id, s]))
    const scopes = spaces.map(s => ({
      spaceId: s.id,
      prefixes: s.readPrefixes ?? [''],
    }))
    const rawHits = await searchKbDocuments(db, {
      tenantId,
      query,
      scopes,
      ...(options.spaceId !== undefined && options.spaceId.trim() !== '' ? { spaceId: options.spaceId.trim() } : {}),
      ...(options.pathPrefix !== undefined && options.pathPrefix.trim() !== '' ? { pathPrefix: options.pathPrefix.trim() } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })
    if (rawHits.length === 0) return { query, results: [] }
    const docIds = [...new Set(rawHits.map(hit => hit.documentId))]
    const placeholders = docIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
    const docRows = await db.all<KbDocumentRow>(
      `SELECT * FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND id IN (${placeholders})`,
      [tenantId, ...docIds],
    )
    const docById = new Map(docRows.map(row => [row.id, row]))
    const results: KnowledgeSearchHit[] = []
    for (const hit of rawHits) {
      const doc = docById.get(hit.documentId)
      const space = spaceById.get(hit.spaceId)
      if (doc === undefined || space === undefined || doc.space_id !== space.id) continue
      const prefixes = space.readPrefixes ?? ['']
      const allowed = prefixes.includes('') || prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase()))
      if (!allowed) continue
      results.push({
        documentId: doc.id,
        spaceId: space.id,
        spaceSlug: space.slug,
        spaceName: space.name,
        relPath: doc.rel_path,
        title: doc.title,
        snippet: hit.snippet,
        sha256: doc.sha256,
        sizeBytes: Number(doc.size_bytes),
        version: Number(doc.current_version),
        docRevision: Number(doc.doc_revision ?? 1),
        mimeType: doc.mime_type,
        synced: space.subscribed || space.effectiveSyncMode === 'auto',
        updatedAt: isIsoDate(Number(doc.updated_at)),
      })
    }
    return { query, results }
  }

  const backfillReadCooldown = new Map<string, number>()

  async function backfillSearchIndexBatch(limit = 50): Promise<number> {
    const batchSize = Math.max(1, Math.min(200, Math.floor(limit)))
    const now = Date.now()
    for (const [docId, retryAfter] of backfillReadCooldown) {
      if (retryAfter <= now) backfillReadCooldown.delete(docId)
    }
    const fetchLimit = Math.min(400, batchSize + backfillReadCooldown.size)
    const pending = await db.all<Pick<KbDocumentRow, 'id' | 'space_id' | 'rel_path' | 'title' | 'tags' | 'summary' | 'sha256' | 'updated_at'>>(
      `SELECT d.id, d.space_id, d.rel_path, d.title, d.tags, d.summary, d.sha256, d.updated_at
       FROM kb_documents d
       LEFT JOIN kb_document_search s ON s.tenant_id = d.tenant_id AND s.document_id = d.id
       WHERE d.tenant_id = $1 AND d.deleted_at IS NULL
         AND (s.document_id IS NULL OR s.indexed_sha256 = '' OR s.indexed_sha256 <> d.sha256)
       ORDER BY d.updated_at DESC, d.id ASC
       LIMIT ${String(fetchLimit)}`,
      [tenantId],
    )
    const freshPending: typeof pending = []
    const deferredPending: typeof pending = []
    for (const doc of pending) {
      const cooldownUntil = backfillReadCooldown.get(doc.id)
      if (cooldownUntil !== undefined && cooldownUntil > now) deferredPending.push(doc)
      else freshPending.push(doc)
    }
    const ordered = [...freshPending, ...deferredPending].slice(0, batchSize)
    let updated = 0
    for (const doc of ordered) {
      const extracted = SHA256_RE.test(doc.sha256)
        ? await extractSearchableTextDetailed(blobPath(doc.sha256), doc.rel_path)
        : ({ status: 'unsupported' } as const)
      if (extracted.status === 'read_error') {
        backfillReadCooldown.delete(doc.id)
        backfillReadCooldown.set(doc.id, now + 300_000)
        if (backfillReadCooldown.size > 2_000) {
          const oldest = backfillReadCooldown.keys().next().value
          if (oldest !== undefined) backfillReadCooldown.delete(oldest)
        }
        continue
      }
      backfillReadCooldown.delete(doc.id)
      const bodyText = extracted.status === 'ok' ? extracted.text : ''
      const didUpdate = await db.transaction(async (tx) => {
        await lockSpace(tx, tenantId, doc.space_id)
        const live = await tx.get<Pick<KbDocumentRow, 'id' | 'space_id' | 'rel_path' | 'title' | 'tags' | 'summary' | 'sha256' | 'updated_at'>>(
          'SELECT id, space_id, rel_path, title, tags, summary, sha256, updated_at FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL',
          [tenantId, doc.id],
        )
        if (live === undefined || live.sha256 !== doc.sha256) return false
        if (extname(live.rel_path).toLowerCase() !== extname(doc.rel_path).toLowerCase()) return false
        await upsertKbDocumentSearch(tx, {
          tenantId,
          documentId: live.id,
          spaceId: live.space_id,
          relPath: live.rel_path,
          title: live.title,
          tagsText: parseTags(live.tags).join(' '),
          summaryText: live.summary ?? '',
          bodyText,
          indexedSha256: live.sha256,
          updatedAt: Number(live.updated_at),
        })
        return true
      }, { isolation: 'read_committed' })
      if (didUpdate) updated += 1
    }
    return updated
  }

  return {
    ensureDeviceToken,
    authenticateToken,
    issueRunToken,
    revokeRunToken,
    authenticateRunToken,
    revokeDeviceToken,
    revokeUserTokens,
    revokeOtherUserTokens,
    runRetention,
    searchDocuments,
    backfillSearchIndexBatch,
  }
}
