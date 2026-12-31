import type { KnowledgeSubmissionItem } from '@dsmatrix/protocol'
import { newId } from '../crypto.ts'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import { extractSearchableTextDetailed } from '../kb-text-extract.ts'
import type { User } from '../store.ts'
import type { KnowledgeBlobOps } from './blob-storage.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import type { KnowledgeDocumentOps } from './documents.ts'
import {
  assertNoNul,
  inferMimeType,
  isIsoDate,
  lockQuota,
  lockSpace,
  normalizeFolderPrefix,
  normalizeRelPath,
  reducePrefixes,
} from './path-mime.ts'
import type { KnowledgePermissionOps } from './permissions.ts'
import {
  SHA256_RE,
  SUBMISSION_TENANT_PENDING_MAX,
  SUBMISSION_USER_PENDING_MAX,
  effectiveSubmissionUserPendingBytesMax,
  type KbDocumentRow,
  type KbSubmissionRow,
  type KnowledgeBaseContext,
  type StagedBlob,
} from './types.ts'

export function createKnowledgeSubmissionOps(
  base: KnowledgeBaseContext,
  core: KnowledgeCoreHelpers,
  blobs: KnowledgeBlobOps,
  perms: KnowledgePermissionOps,
  docs: KnowledgeDocumentOps,
) {
  const { db, tenantId, store, blobPath, tenantLimits } = base
  const { assertSpaceActiveForWrite } = core
  const { commitStagedBlobInTx } = blobs
  const { assertPathPermission } = perms
  const { upsertDocumentInTx } = docs

  async function precheckSubmission(person: User, spaceId: string, relPath: string): Promise<{ remainingUserBytes: number }> {
    const access = await assertPathPermission(person, spaceId, relPath, 'read')
    if (!access.allowContributions) {
      throw new HttpError(403, 'kb_contributions_disabled', 'contributions are disabled for this space')
    }
    const [limits, userStats, tenantStats] = await Promise.all([
      tenantLimits(),
      db.get<{ cnt: number; total: number }>(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
        [tenantId, person.id],
      ),
      db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
        [tenantId],
      ),
    ])
    const maxPendingUserBytes = effectiveSubmissionUserPendingBytesMax(limits.maxFileBytes)
    const userCount = Number(userStats?.cnt ?? 0)
    const userBytes = Number(userStats?.total ?? 0)
    const tenantCount = Number(tenantStats?.cnt ?? 0)
    if (userCount >= SUBMISSION_USER_PENDING_MAX || userBytes >= maxPendingUserBytes) {
      throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
    }
    if (tenantCount >= SUBMISSION_TENANT_PENDING_MAX) {
      throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
    }
    return { remainingUserBytes: Math.max(0, maxPendingUserBytes - userBytes) }
  }

  async function createSubmission(input: {
    person: User
    spaceId: string
    relPath: string
    title?: string
    note?: string
    mimeHint?: string
    digest?: string
    sizeBytes?: number
    staged?: StagedBlob
    beforeCommitInTx?: (tx: Db, now: number) => Promise<void>
    afterCommitInTx?: (tx: Db, submission: KbSubmissionRow, now: number) => Promise<void>
  }): Promise<KbSubmissionRow> {
    const access = await assertPathPermission(input.person, input.spaceId, input.relPath, 'read')
    if (!access.allowContributions) {
      throw new HttpError(403, 'kb_contributions_disabled', 'contributions are disabled for this space')
    }
    const normalized = normalizeRelPath(input.relPath)
    assertNoNul(input.title, 'invalid_kb_title')
    assertNoNul(input.note, 'invalid_kb_note')
    const fallbackTitle = normalized.relPath.split('/').at(-1) ?? normalized.relPath
    const title = (input.title?.trim() || fallbackTitle).slice(0, 200)
    const note = input.note !== undefined && input.note.trim() !== '' ? input.note.trim().slice(0, 1000) : null
    const mimeType = inferMimeType(normalized.relPath, input.mimeHint)
    const digest = input.staged !== undefined ? input.staged.sha256 : (input.digest ?? '')
    const sizeBytes = input.staged !== undefined ? input.staged.sizeBytes : (input.sizeBytes ?? 0)
    const limits = await tenantLimits()
    const maxPendingUserBytes = effectiveSubmissionUserPendingBytesMax(limits.maxFileBytes)
    const id = newId('kbsm')
    const now = Date.now()
    const created = await db.transaction(async (tx) => {
      await lockQuota(tx, tenantId)
      if (input.beforeCommitInTx !== undefined) await input.beforeCommitInTx(tx, now)
      const userStats = await tx.get<{ cnt: number; total: number }>(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
        [tenantId, input.person.id],
      )
      if (Number(userStats?.cnt ?? 0) >= SUBMISSION_USER_PENDING_MAX || Number(userStats?.total ?? 0) + sizeBytes > maxPendingUserBytes) {
        throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
      }
      const tenantStats = await tx.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
        [tenantId],
      )
      if (Number(tenantStats?.cnt ?? 0) >= SUBMISSION_TENANT_PENDING_MAX) {
        throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
      }
      if (input.staged !== undefined) {
        await commitStagedBlobInTx(tx, input.staged, limits.quotaBytes, now)
      }
      await tx.run(
        `INSERT INTO kb_submissions (id, tenant_id, user_id, space_id, rel_path, rel_path_lower, title, mime_type, sha256, size_bytes, note, status, review_note, reviewed_by, created_at, reviewed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', NULL, NULL, $12, NULL)`,
        [id, tenantId, input.person.id, input.spaceId, normalized.relPath, normalized.relPathLower, title, mimeType, digest, sizeBytes, note, now],
      )
      const row = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (row === undefined) throw new Error('failed to load submission')
      if (input.afterCommitInTx !== undefined) await input.afterCommitInTx(tx, row, now)
      return row
    }, { isolation: 'read_committed' })
    if (input.staged !== undefined) {
      input.staged.committed = true
      input.staged.releaseReservation?.()
    }
    return created
  }

  async function toSubmissionItems(rows: ReadonlyArray<KbSubmissionRow>): Promise<KnowledgeSubmissionItem[]> {
    const userIds = [...new Set(rows.map(r => r.user_id))]
    const users = userIds.length === 0 ? [] : await store.usersByIds(userIds)
    const userNames = new Map(users.map(u => [u.id, u.name]))
    const spaces = await db.all<{ id: string; name: string }>('SELECT id, name FROM kb_spaces WHERE tenant_id = $1', [tenantId])
    const spaceNames = new Map(spaces.map(s => [s.id, s.name]))
    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      ...(userNames.get(row.user_id) !== undefined ? { userName: userNames.get(row.user_id) } : {}),
      spaceId: row.space_id,
      ...(spaceNames.get(row.space_id) !== undefined ? { spaceName: spaceNames.get(row.space_id) } : {}),
      relPath: row.rel_path,
      title: row.title,
      mimeType: row.mime_type,
      sha256: row.sha256,
      sizeBytes: Number(row.size_bytes),
      ...(row.note !== null && row.note !== '' ? { note: row.note } : {}),
      status: row.status,
      ...(row.review_note !== null && row.review_note !== '' ? { reviewNote: row.review_note } : {}),
      ...(row.reviewed_by !== null ? { reviewedBy: row.reviewed_by } : {}),
      createdAt: isIsoDate(Number(row.created_at)),
      ...(row.reviewed_at !== null ? { reviewedAt: isIsoDate(Number(row.reviewed_at)) } : {}),
    }))
  }

  async function listSubmissions(filter: { userId?: string; spaceId?: string; spaceIds?: readonly string[]; status?: string; pathPrefixes?: string[] }): Promise<KnowledgeSubmissionItem[]> {
    const clauses = ['tenant_id = $1']
    const params: Array<string | number> = [tenantId]
    if (filter.userId !== undefined) {
      params.push(filter.userId)
      clauses.push('user_id = $' + String(params.length))
    }
    if (filter.spaceId !== undefined) {
      params.push(filter.spaceId)
      clauses.push('space_id = $' + String(params.length))
    }
    if (filter.spaceIds !== undefined) {
      if (filter.spaceIds.length === 0) return []
      const placeholders = filter.spaceIds.map((id) => {
        params.push(id)
        return '$' + String(params.length)
      })
      clauses.push(`space_id IN (${placeholders.join(', ')})`)
    }
    if (filter.status === 'pending' || filter.status === 'approved' || filter.status === 'rejected') {
      params.push(filter.status)
      clauses.push('status = $' + String(params.length))
    }
    if (filter.pathPrefixes !== undefined) {
      const prefixes = reducePrefixes(filter.pathPrefixes.map(prefix => normalizeFolderPrefix(prefix)))
      if (prefixes.length === 0) return []
      if (!prefixes.includes('')) {
        const pathClauses: string[] = []
        for (const prefix of prefixes) {
          const exactParam = prefix.toLowerCase()
          const likeParam = exactParam.replace(/[!%_]/g, '!$&') + '/%'
          params.push(exactParam)
          const exactIndex = params.length
          params.push(likeParam)
          const likeIndex = params.length
          pathClauses.push(`(rel_path_lower = $${String(exactIndex)} OR rel_path_lower LIKE $${String(likeIndex)} ESCAPE '!')`)
        }
        clauses.push('(' + pathClauses.join(' OR ') + ')')
      }
    }
    const rows = await db.all<KbSubmissionRow>(
      'SELECT * FROM kb_submissions WHERE ' + clauses.join(' AND ') + ' ORDER BY created_at DESC LIMIT 200',
      params,
    )
    return toSubmissionItems(rows)
  }

  async function pendingSubmissionCount(spaceIds?: readonly string[]): Promise<number> {
    if (spaceIds !== undefined) {
      if (spaceIds.length === 0) return 0
      const placeholders = spaceIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const row = await db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending' AND space_id IN (${placeholders})`,
        [tenantId, ...spaceIds],
      )
      return Number(row?.cnt ?? 0)
    }
    const row = await db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
      [tenantId],
    )
    return Number(row?.cnt ?? 0)
  }

  async function getSubmission(id: string): Promise<KbSubmissionRow | undefined> {
    return db.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function canAccessSubmission(person: User, sub: KbSubmissionRow): Promise<boolean> {
    if (person.status !== 'active') return false
    if (sub.user_id === person.id) return true
    try {
      await assertPathPermission(person, sub.space_id, sub.rel_path, 'maintain')
      return true
    } catch (_denied) {
      return false
    }
  }

  async function withdrawSubmission(submissionId: string, userId: string): Promise<KbSubmissionRow> {
    return db.transaction(async (tx) => {
      const target = await tx.get<KbSubmissionRow>(
        'SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2',
        [tenantId, submissionId],
      )
      if (target === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      if (target.user_id !== userId) throw new HttpError(403, 'kb_forbidden', 'only the submitter can withdraw this submission')
      if (target.status !== 'pending') {
        throw new HttpError(409, 'kb_submission_already_reviewed', 'only pending submissions can be withdrawn')
      }
      const deleted = await tx.run(
        "DELETE FROM kb_submissions WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'pending'",
        [tenantId, submissionId, userId],
      )
      if (deleted === 0) {
        throw new HttpError(409, 'kb_submission_already_reviewed', 'only pending submissions can be withdrawn')
      }
      return target
    }, { isolation: 'read_committed' })
  }

  async function reviewSubmission(input: {
    submissionId: string
    decision: 'approve' | 'reject'
    reviewNote?: string
    reviewerId: string
    expectedSpaceId?: string
  }): Promise<{ submission: KbSubmissionRow; document?: KbDocumentRow }> {
    const now = Date.now()
    assertNoNul(input.reviewNote, 'invalid_kb_note')
    const reviewNote = input.reviewNote !== undefined && input.reviewNote.trim() !== '' ? input.reviewNote.trim().slice(0, 1000) : null
    let bodyText = ''
    let bodyReadFailed = false
    if (input.decision === 'approve') {
      const preSub = await db.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, input.submissionId])
      if (preSub !== undefined && SHA256_RE.test(preSub.sha256)) {
        const extracted = await extractSearchableTextDetailed(blobPath(preSub.sha256), preSub.rel_path)
        if (extracted.status === 'ok') bodyText = extracted.text
        else if (extracted.status === 'read_error') bodyReadFailed = true
      }
    }
    const result = await db.transaction(async (tx) => {
      const target = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, input.submissionId])
      if (target === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      if (input.expectedSpaceId !== undefined && target.space_id !== input.expectedSpaceId) {
        throw new HttpError(404, 'kb_submission_not_found', 'submission does not belong to specified space')
      }
      await lockSpace(tx, tenantId, target.space_id)
      const sub = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, input.submissionId])
      if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      if (sub.status !== 'pending') {
        throw new HttpError(409, 'kb_submission_already_reviewed', 'submission has already been reviewed')
      }
      if (input.decision === 'reject') {
        await tx.run(
          "UPDATE kb_submissions SET status = 'rejected', review_note = $1, reviewed_by = $2, reviewed_at = $3 WHERE tenant_id = $4 AND id = $5",
          [reviewNote, input.reviewerId, now, tenantId, sub.id],
        )
        const updated = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, sub.id])
        if (updated === undefined) throw new Error('failed to load submission')
        return { submission: updated }
      }
      await assertSpaceActiveForWrite(tx, sub.space_id)
      const normalized = normalizeRelPath(sub.rel_path)
      const saved = await upsertDocumentInTx(tx, {
        spaceId: sub.space_id,
        relPath: normalized.relPath,
        relPathLower: normalized.relPathLower,
        title: sub.title,
        mimeType: sub.mime_type,
        digest: sub.sha256,
        sizeBytes: Number(sub.size_bytes),
        changeNote: sub.note ?? 'approved submission',
        bodyText,
        ...(bodyReadFailed ? { indexedSha256: '' } : {}),
        actorId: input.reviewerId,
        now,
      })
      await tx.run('UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3', [now, tenantId, sub.sha256])
      await tx.run(
        "UPDATE kb_submissions SET status = 'approved', review_note = $1, reviewed_by = $2, reviewed_at = $3 WHERE tenant_id = $4 AND id = $5",
        [reviewNote, input.reviewerId, now, tenantId, sub.id],
      )
      await store.bumpKbRevision(tx)
      const updated = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, sub.id])
      if (updated === undefined) throw new Error('failed to load submission')
      return { submission: updated, document: saved.document }
    }, { isolation: 'read_committed' })
    if (input.decision === 'approve') store.invalidateTenantCache()
    return result
  }

  return {
    precheckSubmission,
    createSubmission,
    listSubmissions,
    pendingSubmissionCount,
    getSubmission,
    canAccessSubmission,
    withdrawSubmission,
    reviewSubmission,
  }
}

export type KnowledgeSubmissionOps = ReturnType<typeof createKnowledgeSubmissionOps>
