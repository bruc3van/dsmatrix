import { extname } from 'node:path'
import type {
  KnowledgeManifestEntry,
  KnowledgeManifestResponse,
  KnowledgeSpaceChangesResponse,
} from '@dsmatrix/protocol'
import { newId } from '../crypto.ts'
import { deleteKbDocumentSearch, upsertKbDocumentSearch, type Db, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import { extractSearchableTextDetailed } from '../kb-text-extract.ts'
import type { User } from '../store.ts'
import type { KnowledgeBlobOps } from './blob-storage.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import {
  assertNoNul,
  computeManifestHash,
  escapeLike,
  inferMimeType,
  isIsoDate,
  lockSpace,
  matchPathPrefix,
  normalizeRelPath,
  normalizeTags,
  parseTags,
  permRank,
} from './path-mime.ts'
import type { KnowledgePermissionOps } from './permissions.ts'
import {
  MAX_DOCUMENTS_PER_SPACE,
  SHA256_RE,
  type KbDocumentRow,
  type KbDocumentVersionRow,
  type KbPermissionRow,
  type KbSpaceRow,
  type KnowledgeBaseContext,
  type StagedBlob,
} from './types.ts'

export function createKnowledgeDocumentOps(
  base: KnowledgeBaseContext,
  core: KnowledgeCoreHelpers,
  blobs: KnowledgeBlobOps,
  perms: KnowledgePermissionOps,
) {
  const { db, tenantId, store, config, blobPath, tenantLimits } = base
  const {
    assertNoPathCollision,
    assertSpaceActiveForWrite,
    getSpaceRow,
    nextSpaceRevision,
    recomputeSpaceManifest,
  } = core
  const { commitStagedBlobInTx } = blobs
  const { requireSpaceAccess } = perms

  async function pruneVersions(tx: Db, docId: string): Promise<void> {
    const rows = await tx.all<{ version: number }>(
      'SELECT version FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 ORDER BY version DESC',
      [tenantId, docId],
    )
    if (rows.length <= config.knowledgeMaxVersions) return
    const cutoff = rows[config.knowledgeMaxVersions - 1]?.version
    if (cutoff === undefined) return
    await tx.run(
      'DELETE FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 AND version < $3',
      [tenantId, docId, cutoff],
    )
  }

  function buildDocumentWhere(spaceId: string, query?: { search?: string; prefix?: string }): { sql: string; params: Param[] } {
    const params: Param[] = [tenantId, spaceId]
    let sql = 'tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL'
    const prefix = query?.prefix?.trim().replace(/^\/+|\/+$/g, '').toLowerCase() ?? ''
    if (prefix !== '') {
      params.push(prefix)
      const exactParam = '$' + String(params.length)
      params.push(escapeLike(prefix) + '/%')
      const likeParam = '$' + String(params.length)
      sql += ` AND (rel_path_lower = ${exactParam} OR rel_path_lower LIKE ${likeParam} ESCAPE '!')`
    }
    const search = query?.search?.trim().toLowerCase() ?? ''
    if (search !== '') {
      params.push('%' + escapeLike(search) + '%')
      const p = '$' + String(params.length)
      sql += ` AND (rel_path_lower LIKE ${p} ESCAPE '!' OR LOWER(title) LIKE ${p} ESCAPE '!')`
    }
    return { sql, params }
  }

  async function listDocuments(spaceId: string, query?: { search?: string; prefix?: string; limit?: number; offset?: number }): Promise<KbDocumentRow[]> {
    const where = buildDocumentWhere(spaceId, query)
    let tail = ' ORDER BY rel_path_lower ASC'
    if (query?.limit !== undefined) {
      const lim = Number.isFinite(query.limit) ? Math.max(1, Math.min(Math.floor(query.limit), 500)) : 100
      const rawOff = query.offset ?? 0
      const off = Number.isFinite(rawOff) ? Math.max(0, Math.floor(rawOff)) : 0
      tail += ` LIMIT ${String(lim)} OFFSET ${String(off)}`
    }
    return db.all<KbDocumentRow>('SELECT * FROM kb_documents WHERE ' + where.sql + tail, where.params)
  }

  async function countDocuments(spaceId: string, query?: { search?: string; prefix?: string }): Promise<number> {
    const where = buildDocumentWhere(spaceId, query)
    const row = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM kb_documents WHERE ' + where.sql, where.params)
    return Number(row?.n ?? 0)
  }

  async function getDocument(docId: string): Promise<{ document: KbDocumentRow; versions: KbDocumentVersionRow[] } | undefined> {
    const document = await db.get<KbDocumentRow>(
      'SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2',
      [tenantId, docId],
    )
    if (document === undefined) return undefined
    const versions = await db.all<KbDocumentVersionRow>(
      'SELECT * FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 ORDER BY version DESC',
      [tenantId, docId],
    )
    return { document, versions }
  }

  function assertDocumentConcurrency(
    existing: KbDocumentRow,
    expected: { expectedSpaceId?: string; expectedRevision?: number; expectedVersion?: number },
  ): void {
    if (expected.expectedSpaceId !== undefined && existing.space_id !== expected.expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    const currentVersion = Number(existing.current_version)
    const currentRevision = Number(existing.doc_revision ?? existing.current_version)
    if (expected.expectedRevision !== undefined && currentRevision !== expected.expectedRevision) {
      throw new HttpError(409, 'kb_version_conflict', 'document revision conflict', { currentVersion, currentRevision })
    }
    if (expected.expectedVersion !== undefined && currentVersion !== expected.expectedVersion) {
      throw new HttpError(409, 'kb_version_conflict', 'document version conflict', { currentVersion, currentRevision })
    }
  }

  async function upsertDocumentInTx(
    tx: Db,
    input: {
      spaceId: string
      relPath: string
      relPathLower: string
      title: string
      mimeType: string
      digest: string
      sizeBytes: number
      tags?: string[]
      summary?: string | null
      changeNote?: string | null
      expectedVersion?: number
      expectedRevision?: number
      bodyText?: string
      indexedSha256?: string
      changeRevision?: number
      actorId: string
      now: number
    },
  ): Promise<{ document: KbDocumentRow; created: boolean }> {
    const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, input.spaceId])
    if (space === undefined || space.archived_at !== null) {
      throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found or archived')
    }
    const existing = await tx.get<KbDocumentRow>(
      "SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active'",
      [tenantId, input.spaceId, input.relPathLower],
    )
    const nextRev = input.changeRevision ?? await nextSpaceRevision(tx, input.spaceId)
    if (existing !== undefined) {
      assertDocumentConcurrency(existing, {
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      })
      if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
        const usage = await tx.get<{ total: number }>(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, input.spaceId],
        )
        const projected = Number(usage?.total ?? 0) - Number(existing.size_bytes) + input.sizeBytes
        if (projected > Number(space.quota_bytes)) {
          throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
        }
      }
      const nextVersion = Number(existing.current_version) + 1
      const tagsJson = input.tags !== undefined ? JSON.stringify(input.tags) : existing.tags
      const summary = input.summary !== undefined ? input.summary : existing.summary
      await tx.run(
        `UPDATE kb_documents
         SET rel_path = $1, title = $2, mime_type = $3, sha256 = $4, size_bytes = $5, current_version = $6, doc_revision = doc_revision + 1, tags = $7, summary = $8, updated_by = $9, updated_at = $10, change_revision = $11
         WHERE tenant_id = $12 AND id = $13`,
        [input.relPath, input.title, input.mimeType, input.digest, input.sizeBytes, nextVersion, tagsJson, summary, input.actorId, input.now, nextRev, tenantId, existing.id],
      )
      await tx.run(
        `INSERT INTO kb_document_versions (tenant_id, document_id, version, sha256, size_bytes, mime_type, change_note, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [tenantId, existing.id, nextVersion, input.digest, input.sizeBytes, input.mimeType, input.changeNote ?? null, input.actorId, input.now],
      )
      await upsertKbDocumentSearch(tx, {
        tenantId,
        documentId: existing.id,
        spaceId: input.spaceId,
        relPath: input.relPath,
        relPathLower: input.relPathLower,
        title: input.title,
        tagsText: parseTags(tagsJson).join(' '),
        summaryText: summary ?? '',
        bodyText: input.bodyText ?? '',
        indexedSha256: input.indexedSha256 ?? input.digest,
        updatedAt: input.now,
      })
      await pruneVersions(tx, existing.id)
      await recomputeSpaceManifest(tx, input.spaceId, input.now, nextRev)
      const doc = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, existing.id])
      if (doc === undefined) throw new Error('failed to load updated document')
      return { document: doc, created: false }
    }
    if ((input.expectedVersion !== undefined && input.expectedVersion !== 0)
      || (input.expectedRevision !== undefined && input.expectedRevision !== 0)) {
      throw new HttpError(409, 'kb_version_conflict', 'document does not exist at expected version or revision', { currentVersion: 0, currentRevision: 0 })
    }
    const countRow = await tx.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
      [tenantId, input.spaceId],
    )
    if (Number(countRow?.n ?? 0) >= MAX_DOCUMENTS_PER_SPACE) {
      throw new HttpError(400, 'kb_space_doc_limit', `knowledge space reached maximum document limit (${String(MAX_DOCUMENTS_PER_SPACE)})`)
    }
    if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
      const usage = await tx.get<{ total: number }>(
        'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [tenantId, input.spaceId],
      )
      if (Number(usage?.total ?? 0) + input.sizeBytes > Number(space.quota_bytes)) {
        throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
      }
    }
    await assertNoPathCollision(tx, input.spaceId, input.relPathLower)
    const id = newId('kbd')
    const tagsJson = JSON.stringify(input.tags ?? [])
    await tx.run(
      `INSERT INTO kb_documents (id, tenant_id, space_id, rel_path, rel_path_lower, title, mime_type, sha256, size_bytes, current_version, doc_revision, tags, summary, created_by, updated_by, created_at, updated_at, deleted_at, deleted_flag_key, change_revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 1, $10, $11, $12, $12, $13, $13, NULL, 'active', $14)`,
      [id, tenantId, input.spaceId, input.relPath, input.relPathLower, input.title, input.mimeType, input.digest, input.sizeBytes, tagsJson, input.summary ?? null, input.actorId, input.now, nextRev],
    )
    await tx.run(
      `INSERT INTO kb_document_versions (tenant_id, document_id, version, sha256, size_bytes, mime_type, change_note, created_by, created_at)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8)`,
      [tenantId, id, input.digest, input.sizeBytes, input.mimeType, input.changeNote ?? null, input.actorId, input.now],
    )
    await upsertKbDocumentSearch(tx, {
      tenantId,
      documentId: id,
      spaceId: input.spaceId,
      relPath: input.relPath,
      relPathLower: input.relPathLower,
      title: input.title,
      tagsText: (input.tags ?? []).join(' '),
      summaryText: input.summary ?? '',
      bodyText: input.bodyText ?? '',
      indexedSha256: input.indexedSha256 ?? input.digest,
      updatedAt: input.now,
    })
    await recomputeSpaceManifest(tx, input.spaceId, input.now, nextRev)
    const doc = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (doc === undefined) throw new Error('failed to load created document')
    return { document: doc, created: true }
  }

  async function saveUploadedDocument(input: {
    spaceId: string
    relPath: string
    title?: string
    tags?: string[]
    summary?: string | null
    changeNote?: string | null
    mimeHint?: string
    expectedVersion?: number
    expectedRevision?: number
    digest?: string
    sizeBytes?: number
    staged?: StagedBlob
    actorId: string
    bumpRevision?: boolean
    beforeCommitInTx?: (tx: Db, now: number) => Promise<void>
    afterCommitInTx?: (tx: Db, saved: { document: KbDocumentRow; created: boolean }, now: number) => Promise<void>
  }): Promise<{ document: KbDocumentRow; created: boolean }> {
    const normalized = normalizeRelPath(input.relPath)
    assertNoNul(input.title, 'invalid_kb_title')
    assertNoNul(input.summary, 'invalid_kb_summary')
    assertNoNul(input.changeNote, 'invalid_kb_note')
    const fallbackTitle = normalized.relPath.split('/').at(-1) ?? normalized.relPath
    const title = (input.title?.trim() || fallbackTitle).slice(0, 200)
    const summary = input.summary === undefined ? undefined : (input.summary !== null && input.summary.trim() !== '' ? input.summary.trim().slice(0, 1000) : null)
    const changeNote = input.changeNote !== undefined && input.changeNote !== null && input.changeNote.trim() !== '' ? input.changeNote.trim().slice(0, 1000) : null
    const mimeType = inferMimeType(normalized.relPath, input.mimeHint)
    const digest = input.staged !== undefined ? input.staged.sha256 : (input.digest ?? '')
    const sizeBytes = input.staged !== undefined ? input.staged.sizeBytes : (input.sizeBytes ?? 0)
    const extractSource = input.staged !== undefined ? input.staged.tmpPath : (SHA256_RE.test(digest) ? blobPath(digest) : '')
    // Extract text before entering the DB transaction so large/Office documents never hold row locks.
    const extracted = extractSource !== '' ? await extractSearchableTextDetailed(extractSource, normalized.relPath) : { status: 'ok' as const, text: '' }
    const bodyText = extracted.status === 'ok' ? extracted.text : ''
    const indexedSha256 = extracted.status === 'read_error' ? '' : digest
    const limits = input.staged !== undefined ? await tenantLimits() : undefined
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, input.spaceId)
      if (input.beforeCommitInTx !== undefined) await input.beforeCommitInTx(tx, now)
      await assertSpaceActiveForWrite(tx, input.spaceId)
      const saved = await upsertDocumentInTx(tx, {
        spaceId: input.spaceId,
        relPath: normalized.relPath,
        relPathLower: normalized.relPathLower,
        title,
        mimeType,
        digest,
        sizeBytes,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(summary !== undefined ? { summary } : {}),
        changeNote,
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        bodyText,
        indexedSha256,
        actorId: input.actorId,
        now,
      })
      if (input.staged !== undefined && limits !== undefined) {
        await commitStagedBlobInTx(tx, input.staged, limits.quotaBytes, now)
      }
      if (input.bumpRevision !== false) await store.bumpKbRevision(tx)
      if (input.afterCommitInTx !== undefined) await input.afterCommitInTx(tx, saved, now)
      return saved
    }, { isolation: 'read_committed' })
    if (input.staged !== undefined) {
      input.staged.committed = true
      input.staged.releaseReservation?.()
    }
    if (input.bumpRevision !== false) store.invalidateTenantCache()
    return result
  }

  async function updateDocument(input: {
    docId: string
    spaceId?: string
    expectedSpaceId?: string
    targetSpaceId?: string
    relPath?: unknown
    title?: unknown
    tags?: unknown
    summary?: unknown
    expectedVersion?: number
    expectedRevision?: number
    expectedRelPathLower?: string
    actorId: string
  }): Promise<{ document: KbDocumentRow; moved: boolean }> {
    const now = Date.now()
    let revisionBumped = false
    const result = await db.transaction(async (tx) => {
      const target = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, input.docId])
      if (target === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (input.spaceId !== undefined && target.space_id !== input.spaceId) {
        throw new HttpError(404, 'kb_document_not_found', 'document does not belong to specified space')
      }
      if (input.expectedSpaceId !== undefined && target.space_id !== input.expectedSpaceId) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
      }
      const sourceSpaceId = target.space_id
      const destSpaceId = typeof input.targetSpaceId === 'string' && input.targetSpaceId.trim() !== ''
        ? input.targetSpaceId.trim()
        : sourceSpaceId
      const crossSpace = destSpaceId !== sourceSpaceId
      const lockIds = crossSpace ? [sourceSpaceId, destSpaceId].sort() : [sourceSpaceId]
      for (const sid of lockIds) {
        await lockSpace(tx, tenantId, sid)
      }
      await assertSpaceActiveForWrite(tx, sourceSpaceId)
      const destSpace = crossSpace ? await assertSpaceActiveForWrite(tx, destSpaceId) : undefined
      const existing = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, input.docId])
      if (existing === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (existing.space_id !== sourceSpaceId) {
        if (input.expectedSpaceId !== undefined || input.expectedRevision !== undefined) {
          throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
        }
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      assertDocumentConcurrency(existing, {
        ...(input.expectedSpaceId !== undefined ? { expectedSpaceId: input.expectedSpaceId } : {}),
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      })
      if (input.expectedRelPathLower !== undefined && existing.rel_path_lower !== input.expectedRelPathLower) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or path changed')
      }
      const nextPath = input.relPath === undefined ? { relPath: existing.rel_path, relPathLower: existing.rel_path_lower } : normalizeRelPath(input.relPath)
      const pathMoved = nextPath.relPathLower !== existing.rel_path_lower
      const moved = crossSpace || pathMoved
      const pathCaseChanged = nextPath.relPath !== existing.rel_path
      if (crossSpace) {
        const countRow = await tx.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, destSpaceId],
        )
        if (Number(countRow?.n ?? 0) >= MAX_DOCUMENTS_PER_SPACE) {
          throw new HttpError(400, 'kb_space_doc_limit', `knowledge space reached maximum document limit (${String(MAX_DOCUMENTS_PER_SPACE)})`)
        }
        if (destSpace !== undefined && destSpace.quota_bytes !== null && destSpace.quota_bytes !== undefined) {
          const usage = await tx.get<{ total: number }>(
            'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, destSpaceId],
          )
          if (Number(usage?.total ?? 0) + Number(existing.size_bytes) > Number(destSpace.quota_bytes)) {
            throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
          }
        }
      }
      if (moved) {
        const dup = await tx.get<{ id: string }>(
          "SELECT id FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active' AND id <> $4",
          [tenantId, destSpaceId, nextPath.relPathLower, existing.id],
        )
        if (dup !== undefined) throw new HttpError(409, 'kb_path_conflict', `path "${nextPath.relPath}" already exists`)
        await assertNoPathCollision(tx, destSpaceId, nextPath.relPathLower, crossSpace ? undefined : existing.id)
      }
      const rawTitle = input.title === undefined ? existing.title : (typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim().slice(0, 200) : existing.title)
      assertNoNul(rawTitle, 'invalid_kb_title')
      const tags = input.tags === undefined ? existing.tags : JSON.stringify(normalizeTags(input.tags))
      const rawSummary = input.summary === undefined ? existing.summary : (typeof input.summary === 'string' && input.summary.trim() !== '' ? input.summary.trim().slice(0, 1000) : null)
      assertNoNul(rawSummary, 'invalid_kb_summary')
      const mimeType = moved || pathCaseChanged ? inferMimeType(nextPath.relPath, existing.mime_type) : existing.mime_type
      const metadataChanged = rawTitle !== existing.title || tags !== existing.tags || rawSummary !== existing.summary
      const docChanged = moved || pathCaseChanged || mimeType !== existing.mime_type || metadataChanged
      const sourceNextRev = docChanged ? await nextSpaceRevision(tx, sourceSpaceId) : undefined
      const destNextRev = docChanged ? (crossSpace ? await nextSpaceRevision(tx, destSpaceId) : sourceNextRev) : undefined
      if (destNextRev !== undefined) {
        await tx.run(
          `UPDATE kb_documents
           SET space_id = $1, rel_path = $2, rel_path_lower = $3, title = $4, mime_type = $5, tags = $6, summary = $7, updated_by = $8, updated_at = $9, change_revision = $10, doc_revision = doc_revision + 1
           WHERE tenant_id = $11 AND id = $12`,
          [destSpaceId, nextPath.relPath, nextPath.relPathLower, rawTitle, mimeType, tags, rawSummary, input.actorId, now, destNextRev, tenantId, existing.id],
        )
        const extChanged = extname(nextPath.relPath).toLowerCase() !== extname(existing.rel_path).toLowerCase()
        const prevSearch = extChanged
          ? undefined
          : await tx.get<{ body_text: string; indexed_sha256: string }>(
              'SELECT body_text, indexed_sha256 FROM kb_document_search WHERE tenant_id = $1 AND document_id = $2',
              [tenantId, existing.id],
            )
        await upsertKbDocumentSearch(tx, {
          tenantId,
          documentId: existing.id,
          spaceId: destSpaceId,
          relPath: nextPath.relPath,
          title: rawTitle,
          tagsText: parseTags(tags).join(' '),
          summaryText: rawSummary ?? '',
          bodyText: prevSearch?.body_text ?? '',
          indexedSha256: extChanged ? '' : (prevSearch?.indexed_sha256 ?? ''),
          updatedAt: now,
        })
      }
      let permMoved = false
      if (crossSpace) {
        const removed = await tx.run(
          'DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = $3',
          [tenantId, sourceSpaceId, existing.rel_path_lower],
        )
        if (removed > 0) permMoved = true
      } else if (pathMoved) {
        const filePerms = await tx.all<KbPermissionRow>(
          'SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower IN ($3, $4)',
          [tenantId, sourceSpaceId, existing.rel_path_lower, nextPath.relPathLower],
        )
        const sourceFilePerms = filePerms.filter(r => r.path_prefix_lower === existing.rel_path_lower)
        if (sourceFilePerms.length > 0) {
          permMoved = true
          const destFilePerms = filePerms.filter(r => r.path_prefix_lower === nextPath.relPathLower)
          const merged = new Map<string, KbPermissionRow>()
          for (const rule of [...destFilePerms, ...sourceFilePerms]) {
            const key = rule.target_type + ':' + rule.target_id
            const cur = merged.get(key)
            if (cur === undefined || permRank(rule.permission) > permRank(cur.permission)) merged.set(key, rule)
          }
          const keptIds = new Set([...merged.values()].map(r => r.id))
          for (const rule of filePerms) {
            if (!keptIds.has(rule.id)) {
              await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
            }
          }
          for (const rule of merged.values()) {
            await tx.run(
              'UPDATE kb_permissions SET permission = $1, path_prefix = $2, path_prefix_lower = $3 WHERE tenant_id = $4 AND id = $5',
              [rule.permission, nextPath.relPath, nextPath.relPathLower, tenantId, rule.id],
            )
          }
        }
      }
      if (docChanged || permMoved) {
        if (crossSpace) {
          const { revision: srcRev } = await recomputeSpaceManifest(tx, sourceSpaceId, now, sourceNextRev)
          await tx.run(
            'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
            [srcRev, tenantId, sourceSpaceId],
          )
          await recomputeSpaceManifest(tx, destSpaceId, now, destNextRev)
          await store.bumpConfigAndKbRevision(tx)
        } else {
          await recomputeSpaceManifest(tx, sourceSpaceId, now, sourceNextRev)
          if (permMoved) await store.bumpConfigAndKbRevision(tx)
          else await store.bumpKbRevision(tx)
        }
        revisionBumped = true
      }
      const updated = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, existing.id])
      if (updated === undefined) throw new Error('failed to load updated document')
      return { document: updated, moved, permMoved: permMoved || crossSpace }
    }, { isolation: 'read_committed' })
    if (result.permMoved) store.invalidateCache()
    else if (revisionBumped) store.invalidateTenantCache()
    return { document: result.document, moved: result.moved }
  }

  async function deleteDocument(
    docId: string,
    spaceId?: string,
    expectedVersion?: number,
    options?: { expectedSpaceId?: string; expectedRevision?: number; expectedRelPathLower?: string },
  ): Promise<KbDocumentRow> {
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      const target = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (target === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (spaceId !== undefined && target.space_id !== spaceId) {
        throw new HttpError(404, 'kb_document_not_found', 'document does not belong to specified space')
      }
      if (options?.expectedSpaceId !== undefined && target.space_id !== options.expectedSpaceId) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
      }
      await lockSpace(tx, tenantId, target.space_id)
      await assertSpaceActiveForWrite(tx, target.space_id)
      const existing = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (existing === undefined) {
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      if (existing.space_id !== target.space_id) {
        if (options?.expectedSpaceId !== undefined || options?.expectedRevision !== undefined) {
          throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
        }
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      assertDocumentConcurrency(existing, {
        ...(options?.expectedSpaceId !== undefined ? { expectedSpaceId: options.expectedSpaceId } : {}),
        ...(options?.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      })
      if (options?.expectedRelPathLower !== undefined && existing.rel_path_lower !== options.expectedRelPathLower) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or path changed')
      }
      const nextRev = await nextSpaceRevision(tx, existing.space_id)
      await tx.run(
        'UPDATE kb_documents SET deleted_at = $1, deleted_flag_key = id, updated_at = $1, change_revision = $2, doc_revision = doc_revision + 1 WHERE tenant_id = $3 AND id = $4',
        [now, nextRev, tenantId, docId],
      )
      await deleteKbDocumentSearch(tx, tenantId, docId)
      const removedPerms = await tx.run(
        'DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = $3',
        [tenantId, existing.space_id, existing.rel_path_lower],
      )
      await recomputeSpaceManifest(tx, existing.space_id, now, nextRev)
      if (removedPerms > 0) await store.bumpConfigAndKbRevision(tx)
      else await store.bumpKbRevision(tx)
      return { document: existing, removedPerms }
    }, { isolation: 'read_committed' })
    if (result.removedPerms > 0) store.invalidateCache()
    else store.invalidateTenantCache()
    return result.document
  }

  async function rollbackDocument(
    docId: string,
    targetVersion: number,
    expectedVersion: number | undefined,
    actorId: string,
    spaceId?: string,
    options?: { expectedSpaceId?: string; expectedRevision?: number; expectedRelPathLower?: string },
  ): Promise<KbDocumentRow> {
    const preDoc = await db.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
    const preSnapshot = preDoc === undefined
      ? undefined
      : await db.get<KbDocumentVersionRow>(
          'SELECT * FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 AND version = $3',
          [tenantId, docId, targetVersion],
        )
    const extracted = preDoc !== undefined && preSnapshot !== undefined && SHA256_RE.test(preSnapshot.sha256)
      ? await extractSearchableTextDetailed(blobPath(preSnapshot.sha256), preDoc.rel_path)
      : ({ status: 'ok' as const, text: '' })
    const bodyText = extracted.status === 'ok' ? extracted.text : ''
    const extractReadFailed = extracted.status === 'read_error'
    const now = Date.now()
    const updated = await db.transaction(async (tx) => {
      const target = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (target === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (spaceId !== undefined && target.space_id !== spaceId) {
        throw new HttpError(404, 'kb_document_not_found', 'document does not belong to specified space')
      }
      if (options?.expectedSpaceId !== undefined && target.space_id !== options.expectedSpaceId) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
      }
      await lockSpace(tx, tenantId, target.space_id)
      const space = await assertSpaceActiveForWrite(tx, target.space_id)
      const existing = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (existing === undefined) {
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      if (existing.space_id !== target.space_id) {
        if (options?.expectedSpaceId !== undefined || options?.expectedRevision !== undefined) {
          throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
        }
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      assertDocumentConcurrency(existing, {
        ...(options?.expectedSpaceId !== undefined ? { expectedSpaceId: options.expectedSpaceId } : {}),
        ...(options?.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      })
      if (options?.expectedRelPathLower !== undefined && existing.rel_path_lower !== options.expectedRelPathLower) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or path changed')
      }
      const snapshot = await tx.get<KbDocumentVersionRow>(
        'SELECT * FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 AND version = $3',
        [tenantId, docId, targetVersion],
      )
      if (snapshot === undefined) throw new HttpError(404, 'kb_version_not_found', 'target version not found')
      if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
        const usage = await tx.get<{ total: number }>(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, existing.space_id],
        )
        const projected = Number(usage?.total ?? 0) - Number(existing.size_bytes) + Number(snapshot.size_bytes)
        if (projected > Number(space.quota_bytes)) {
          throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
        }
      }
      const nextVersion = Number(existing.current_version) + 1
      const nextRev = await nextSpaceRevision(tx, existing.space_id)
      const fallbackMimeHint = existing.mime_type !== '' && existing.mime_type !== 'application/octet-stream'
        ? existing.mime_type
        : snapshot.mime_type
      const nextMimeType = inferMimeType(existing.rel_path, fallbackMimeHint)
      await tx.run(
        'UPDATE kb_documents SET sha256 = $1, size_bytes = $2, mime_type = $3, current_version = $4, doc_revision = doc_revision + 1, updated_by = $5, updated_at = $6, change_revision = $7 WHERE tenant_id = $8 AND id = $9',
        [snapshot.sha256, snapshot.size_bytes, nextMimeType, nextVersion, actorId, now, nextRev, tenantId, docId],
      )
      await tx.run(
        `INSERT INTO kb_document_versions (tenant_id, document_id, version, sha256, size_bytes, mime_type, change_note, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [tenantId, docId, nextVersion, snapshot.sha256, snapshot.size_bytes, nextMimeType, `rollback to v${targetVersion}`, actorId, now],
      )
      const preExtMatches = preDoc !== undefined
        && preSnapshot !== undefined
        && preSnapshot.sha256 === snapshot.sha256
        && extname(existing.rel_path).toLowerCase() === extname(preDoc.rel_path).toLowerCase()
      await upsertKbDocumentSearch(tx, {
        tenantId,
        documentId: docId,
        spaceId: existing.space_id,
        relPath: existing.rel_path,
        title: existing.title,
        tagsText: parseTags(existing.tags).join(' '),
        summaryText: existing.summary ?? '',
        bodyText: preExtMatches ? bodyText : '',
        indexedSha256: preExtMatches && !extractReadFailed ? snapshot.sha256 : '',
        updatedAt: now,
      })
      await tx.run('UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3', [now, tenantId, snapshot.sha256])
      await pruneVersions(tx, docId)
      await recomputeSpaceManifest(tx, existing.space_id, now, nextRev)
      await store.bumpKbRevision(tx)
      const doc = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, docId])
      if (doc === undefined) throw new Error('failed to load rolled back document')
      return doc
    }, { isolation: 'read_committed' })
    store.invalidateTenantCache()
    return updated
  }

  async function buildManifest(spaceId: string, person?: User): Promise<KnowledgeManifestResponse> {
    let space: KbSpaceRow | undefined
    let docs: KbDocumentRow[] = []
    let explicitFolders: string[] = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      space = await getSpaceRow(spaceId)
      if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      const [allDocs, folderRows] = await Promise.all([
        listDocuments(spaceId),
        db.all<{ path: string; path_lower: string }>(
          'SELECT path, path_lower FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL ORDER BY path_lower ASC',
          [tenantId, spaceId],
        ),
      ])
      docs = allDocs
      explicitFolders = folderRows.map(row => row.path)
      if (person !== undefined) {
        const access = await requireSpaceAccess(person, spaceId, 'read')
        const prefixes = access.readPrefixes ?? ['']
        docs = docs.filter(doc => prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase())))
        explicitFolders = folderRows
          .filter(row => prefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase())))
          .map(row => row.path)
      }
      if (person !== undefined || computeManifestHash(docs, explicitFolders) === space.manifest_hash) break
    }
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const entries: KnowledgeManifestEntry[] = docs.map(doc => ({
      id: doc.id,
      relPath: doc.rel_path,
      title: doc.title,
      mimeType: doc.mime_type,
      sha256: doc.sha256,
      sizeBytes: Number(doc.size_bytes),
      version: Number(doc.current_version),
      docRevision: Number(doc.doc_revision ?? doc.current_version),
      tags: parseTags(doc.tags),
      ...(doc.summary !== null && doc.summary !== '' ? { summary: doc.summary } : {}),
      updatedAt: isIsoDate(Number(doc.updated_at)),
    }))
    return {
      spaceId: space.id,
      slug: space.slug,
      manifestRevision: Number(space.manifest_revision),
      manifestHash: computeManifestHash(docs, explicitFolders),
      documents: entries,
      ...(explicitFolders.length > 0 ? { folders: explicitFolders } : {}),
    }
  }

  async function commitBatchRevision(): Promise<void> {
    await store.bumpKbRevision()
    store.invalidateTenantCache()
  }

  async function bumpMinIncrementalRevisions(spaceIds: readonly string[]): Promise<void> {
    const unique = [...new Set(spaceIds.filter(id => id.trim() !== ''))].sort()
    if (unique.length === 0) return
    const now = Date.now()
    await db.transaction(async (tx) => {
      for (const spaceId of unique) {
        await lockSpace(tx, tenantId, spaceId)
        const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
        if (space === undefined || space.archived_at !== null) continue
        const { revision } = await recomputeSpaceManifest(tx, spaceId, now)
        await tx.run(
          'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
          [revision, tenantId, spaceId],
        )
      }
      await store.bumpKbRevision(tx)
    }, { isolation: 'read_committed' })
    store.invalidateTenantCache()
  }

  async function getSpaceChanges(
    spaceId: string,
    options: { sinceRevision?: number; cursor?: string; limit?: number; person?: User },
  ): Promise<KnowledgeSpaceChangesResponse> {
    const sinceRevision = Number.isSafeInteger(options.sinceRevision) && (options.sinceRevision ?? 0) > 0
      ? Number(options.sinceRevision)
      : 0
    const rawCursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(1000, Math.floor(options.limit ?? 1000))) : 1000
    let parsedCursorUpper: number | undefined
    let lastId = ''
    if (rawCursor !== '') {
      const match = /^v1:(\d+):(.+)$/.exec(rawCursor)
      if (match === null || match[1] === undefined || match[2] === undefined) {
        throw new HttpError(400, 'invalid_cursor', 'invalid changes cursor')
      }
      const parsedUpper = Number.parseInt(match[1], 10)
      if (!Number.isSafeInteger(parsedUpper) || parsedUpper < 1) {
        throw new HttpError(400, 'invalid_cursor', 'changes cursor revision out of range')
      }
      parsedCursorUpper = parsedUpper
      lastId = match[2]
    }
    const preSpace = await getSpaceRow(spaceId)
    if (preSpace === undefined || preSpace.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const access = options.person === undefined ? undefined : await requireSpaceAccess(options.person, spaceId, 'read')
    const prefixes = access?.readPrefixes ?? ['']
    const fullAccess = prefixes.includes('')

    return db.transaction(async (tx) => {
      const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      const manifestRevision = Number(space.manifest_revision)
      const minIncrementalRevision = Math.max(1, Number(space.min_incremental_revision ?? 1))
      if (parsedCursorUpper !== undefined && parsedCursorUpper > manifestRevision) {
        throw new HttpError(400, 'invalid_cursor', 'changes cursor revision out of range')
      }
      // Always pin upperRevision to the snapshot's live manifest_revision so concurrent writes during
      // pagination surface a consistent revision/hash pair and trigger client drift restart cleanly.
      const upperRevision = manifestRevision
      const cursorDrifted = parsedCursorUpper !== undefined && parsedCursorUpper !== manifestRevision

      // Prefix-scoped users, revisions behind purged tombstones, or ahead-of-server revisions
      // fall back to full filtered pagination.
      const incremental = fullAccess && sinceRevision > 0 && sinceRevision >= minIncrementalRevision && sinceRevision <= upperRevision

      const computeFilteredManifestHash = async (): Promise<string> => {
        if (fullAccess) return space.manifest_hash
        const allDocs = await tx.all<KbDocumentRow>(
          'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL ORDER BY rel_path_lower ASC',
          [tenantId, spaceId],
        )
        const allFolders = await tx.all<{ path: string; path_lower: string }>(
          'SELECT path, path_lower FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL ORDER BY path_lower ASC',
          [tenantId, spaceId],
        )
        const visibleDocs = allDocs.filter(doc => prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase())))
        const visibleFolders = allFolders
          .filter(folder => prefixes.some(prefix => matchPathPrefix(folder.path_lower, prefix.toLowerCase())))
          .map(folder => folder.path)
        return computeManifestHash(visibleDocs, visibleFolders)
      }

      if (incremental && sinceRevision === upperRevision && !cursorDrifted) {
        return {
          spaceId: space.id,
          slug: space.slug,
          manifestRevision: upperRevision,
          manifestHash: space.manifest_hash,
          incremental: true,
          nextCursor: null,
          hasMore: false,
          documents: [],
          deletedDocumentIds: [],
        }
      }

      const effectiveManifestHash = await computeFilteredManifestHash()

      const toEntry = (doc: KbDocumentRow): KnowledgeManifestEntry => ({
        id: doc.id,
        relPath: doc.rel_path,
        title: doc.title,
        mimeType: doc.mime_type,
        sha256: doc.sha256,
        sizeBytes: Number(doc.size_bytes),
        version: Number(doc.current_version),
        docRevision: Number(doc.doc_revision ?? doc.current_version),
        tags: parseTags(doc.tags),
        ...(doc.summary !== null && doc.summary !== '' ? { summary: doc.summary } : {}),
        updatedAt: isIsoDate(Number(doc.updated_at)),
      })

      const params: Param[] = [tenantId, spaceId]
      const clauses = ['tenant_id = $1', 'space_id = $2']
      if (incremental) {
        params.push(sinceRevision)
        clauses.push('change_revision > $' + String(params.length))
        params.push(upperRevision)
        clauses.push('change_revision <= $' + String(params.length))
      } else {
        clauses.push('deleted_at IS NULL')
        params.push(upperRevision)
        clauses.push('change_revision <= $' + String(params.length))
        if (!fullAccess) {
          const prefixParts: string[] = []
          for (const rawPrefix of prefixes) {
            const cleanPrefix = rawPrefix.toLowerCase()
            if (cleanPrefix === '') continue
            params.push(cleanPrefix)
            const exactIdx = params.length
            params.push(escapeLike(cleanPrefix) + '/%')
            const likeIdx = params.length
            prefixParts.push(`(rel_path_lower = $${String(exactIdx)} OR rel_path_lower LIKE $${String(likeIdx)} ESCAPE '!')`)
          }
          if (prefixParts.length === 0) {
            return {
              spaceId: space.id,
              slug: space.slug,
              manifestRevision: upperRevision,
              manifestHash: effectiveManifestHash,
              incremental: false,
              nextCursor: null,
              hasMore: false,
              documents: [],
              deletedDocumentIds: [],
            }
          }
          clauses.push('(' + prefixParts.join(' OR ') + ')')
        }
      }
      if (lastId !== '') {
        params.push(lastId)
        clauses.push('id > $' + String(params.length))
      }

      const rows = await tx.all<KbDocumentRow>(
        `SELECT * FROM kb_documents WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ${String(limit + 1)}`,
        params,
      )
      const hasMore = rows.length > limit
      const pageRows = hasMore ? rows.slice(0, limit) : rows
      const nextLastId = pageRows.at(-1)?.id
      const nextCursor = hasMore && nextLastId !== undefined ? `v1:${String(upperRevision)}:${nextLastId}` : null

      const documents: KnowledgeManifestEntry[] = []
      const deletedDocumentIds: string[] = []
      for (const doc of pageRows) {
        const allowed = fullAccess || prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase()))
        if (!allowed) continue
        if (doc.deleted_at !== null) {
          if (incremental) deletedDocumentIds.push(doc.id)
        } else {
          documents.push(toEntry(doc))
        }
      }

      let folders: string[] | undefined
      let deletedFolders: string[] | undefined
      if (rawCursor === '') {
        if (incremental) {
          const folderRows = await tx.all<{ path: string; path_lower: string; deleted_at: number | null }>(
            'SELECT path, path_lower, deleted_at FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND change_revision > $3 AND change_revision <= $4 ORDER BY path_lower ASC',
            [tenantId, spaceId, sinceRevision, upperRevision],
          )
          const activeList: string[] = []
          const deletedList: string[] = []
          for (const row of folderRows) {
            const allowed = fullAccess || prefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase()))
            if (!allowed) continue
            if (row.deleted_at !== null) deletedList.push(row.path)
            else activeList.push(row.path)
          }
          if (activeList.length > 0) folders = activeList
          if (deletedList.length > 0) deletedFolders = deletedList
        } else {
          const folderRows = await tx.all<{ path: string; path_lower: string }>(
            'SELECT path, path_lower FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND change_revision <= $3 ORDER BY path_lower ASC',
            [tenantId, spaceId, upperRevision],
          )
          const activeList = folderRows
            .filter(row => fullAccess || prefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase())))
            .map(row => row.path)
          if (activeList.length > 0) folders = activeList
        }
      }

      return {
        spaceId: space.id,
        slug: space.slug,
        manifestRevision: upperRevision,
        manifestHash: effectiveManifestHash,
        incremental,
        nextCursor,
        hasMore,
        documents,
        deletedDocumentIds,
        ...(folders !== undefined ? { folders } : {}),
        ...(deletedFolders !== undefined ? { deletedFolders } : {}),
      }
    }, { isolation: 'repeatable_read_ro' })
  }

  return {
    listDocuments,
    countDocuments,
    getDocument,
    upsertDocumentInTx,
    saveUploadedDocument,
    updateDocument,
    deleteDocument,
    rollbackDocument,
    buildManifest,
    commitBatchRevision,
    bumpMinIncrementalRevisions,
    getSpaceChanges,
  }
}

export type KnowledgeDocumentOps = ReturnType<typeof createKnowledgeDocumentOps>
