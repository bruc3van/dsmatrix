import { API } from '@dsmatrix/protocol'
import type { Admin, AdminCapabilities } from '../app-auth-guards.ts'
import type { AppContext } from '../app-context.ts'
import { truncateAuditTarget } from '../app-helpers.ts'
import { HttpError, readJsonObject, sendJson, type Context, type Router } from '../http.ts'
import { decodeKbHeader, isIsoDate, normalizeRelPath } from '../knowledge-store.ts'
import type { KnowledgeRouteHelpers } from './knowledge-shared.ts'

function parsePositiveIntOptional(value: unknown, code: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, code)
  }
  return value
}

function parseOptionalString(value: unknown, code: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new HttpError(400, code)
  return value
}

function parseOptionalTags(value: unknown, normalize: (raw: unknown) => string[]): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new HttpError(400, 'invalid_kb_tags')
  return normalize(value)
}

function parseOptionalBodySha256(body: Record<string, unknown>): string | undefined {
  const sha = parseOptionalString(body['sha256'], 'invalid_sha256')?.trim().toLowerCase()
  const expectedSha = parseOptionalString(body['expectedSha256'], 'invalid_sha256')?.trim().toLowerCase()
  if (sha !== undefined && sha !== '' && expectedSha !== undefined && expectedSha !== '' && sha !== expectedSha) {
    throw new HttpError(400, 'kb_checksum_mismatch', 'sha256 and expectedSha256 do not match')
  }
  return sha !== undefined && sha !== '' ? sha : (expectedSha !== undefined && expectedSha !== '' ? expectedSha : undefined)
}

async function readOptionalCompleteSha256(req: Context['req']): Promise<string | undefined> {
  const body = await readJsonObject(req, 64_000)
  return parseOptionalBodySha256(body)
}

function canManageKbSpaceContent(me: Admin, caps: AdminCapabilities, spaceId: string): boolean {
  return me.role !== 'auditor' && me.role !== 'secadmin' && (caps.canManageKbGlobal || caps.managedSpaceIds.includes(spaceId))
}

function parsePartIndexParam(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new HttpError(400, 'invalid_part_index', 'partIndex must be a non-negative integer')
  }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(400, 'invalid_part_index', 'partIndex must be a non-negative integer')
  }
  return parsed
}

function formatSubmissionCreated(sub: {
  id: string
  user_id: string
  space_id: string
  rel_path: string
  title: string
  mime_type: string
  sha256: string
  size_bytes: number
  note: string | null
  status: string
  created_at: number
}) {
  return {
    id: sub.id,
    userId: sub.user_id,
    spaceId: sub.space_id,
    relPath: sub.rel_path,
    title: sub.title,
    mimeType: sub.mime_type,
    sha256: sub.sha256,
    sizeBytes: Number(sub.size_bytes),
    ...(sub.note !== null && sub.note !== '' ? { note: sub.note } : {}),
    status: sub.status,
    createdAt: isIsoDate(Number(sub.created_at)),
  }
}

export function registerKnowledgeUploadRoutes(
  router: Router,
  app: AppContext,
  kbHelpers: KnowledgeRouteHelpers,
): void {
  const { store, knowledgeStore, guards } = app
  const { requireConsoleSession } = guards
  const {
    authenticateKnowledgeToken,
    assertNotRunKnowledgeToken,
    formatDocAdmin,
  } = kbHelpers

  // ── Client KB token routes (/v1/knowledge/uploads) ─────────────────────

  router.post(API.knowledgeUploads, async (ctx: Context) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const body = await readJsonObject(ctx.req)
    const rawTargetKind = body['targetKind']
    const targetKind = rawTargetKind === 'submission' ? 'submission' : 'document'
    if (rawTargetKind !== undefined && rawTargetKind !== 'document' && rawTargetKind !== 'submission') {
      throw new HttpError(400, 'invalid_target_kind', 'targetKind must be document or submission')
    }
    const spaceId = typeof body['spaceId'] === 'string' ? body['spaceId'].trim() : ''
    const relPath = typeof body['relPath'] === 'string' ? body['relPath'] : ''
    if (spaceId === '' || relPath.trim() === '') {
      throw new HttpError(400, 'invalid_kb_path', 'spaceId and relPath are required')
    }
    normalizeRelPath(relPath)
    if (targetKind === 'document') {
      try {
        await knowledgeStore.assertPathPermission(person, spaceId, relPath, 'maintain')
      } catch (error) {
        await store.audit({
          actorType: 'user',
          actorId: person.id,
          action: 'kb.access.denied',
          target: truncateAuditTarget(spaceId),
          detail: { reason: 'maintain_required' },
        })
        throw error
      }
    } else {
      try {
        await knowledgeStore.precheckSubmission(person, spaceId, relPath)
      } catch (error) {
        if (error instanceof HttpError && error.status === 403) {
          await store.audit({
            actorType: 'user',
            actorId: person.id,
            action: 'kb.access.denied',
            target: truncateAuditTarget(spaceId),
            detail: { reason: error.code },
          })
        }
        throw error
      }
    }

    const totalBytes = parsePositiveIntOptional(body['totalBytes'], 'invalid_total_bytes')
    if (totalBytes === undefined) {
      throw new HttpError(400, 'invalid_total_bytes', 'totalBytes is required')
    }
    const partSizeBytes = parsePositiveIntOptional(body['partSizeBytes'], 'invalid_part_size')
    const expectedSha256 = parseOptionalBodySha256(body)
    const title = parseOptionalString(body['title'], 'invalid_kb_title')
    const note = parseOptionalString(body['note'], 'invalid_kb_note')
    const summary = parseOptionalString(body['summary'], 'invalid_kb_summary')
    const tags = parseOptionalTags(body['tags'], knowledgeStore.normalizeTags)
    const expectedVersion = parsePositiveIntOptional(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parsePositiveIntOptional(body['expectedRevision'], 'invalid_expected_revision')
    // Client API has no deferred /commit endpoint; always bump kb_revision on completion.
    const batchCommit = true

    const result = await knowledgeStore.initChunkedUpload({
      actor: { actorType: 'user', userId: person.id },
      person,
      targetKind,
      spaceId,
      relPath,
      totalBytes,
      ...(partSizeBytes !== undefined ? { partSizeBytes } : {}),
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      batchCommit,
    })

    if (result.instant) {
      if (result.targetKind === 'submission') {
        await store.audit({
          actorType: 'user',
          actorId: person.id,
          action: 'kb.submission.created',
          target: result.submission.id,
          detail: { spaceId, relPath: result.submission.rel_path, sizeBytes: result.sizeBytes, instant: true },
        })
        sendJson(ctx.res, 201, { instant: true, submission: formatSubmissionCreated(result.submission) })
        return
      }
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: result.created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: result.document.id,
        detail: { spaceId, relPath: result.document.rel_path, version: Number(result.document.current_version), sizeBytes: result.sizeBytes, instant: true },
      })
      sendJson(ctx.res, result.created ? 201 : 200, { instant: true, document: formatDocAdmin(result.document) })
      return
    }
    sendJson(ctx.res, 201, result)
  })

  router.get(API.knowledgeUploads + '/:uploadId', async (ctx: Context) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const uploadId = ctx.params['uploadId'] ?? ''
    sendJson(ctx.res, 200, await knowledgeStore.getChunkedUploadStatus(uploadId, { actorType: 'user', userId: person.id }))
  })

  router.put(API.knowledgeUploads + '/:uploadId/parts/:partIndex', async (ctx: Context) => {
    let userId: string
    let uploadId: string
    let partIndex: number
    let partSha256: string | undefined
    try {
      const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true, resumeOnReject: true })
      assertNotRunKnowledgeToken(runId)
      userId = person.id
      uploadId = ctx.params['uploadId'] ?? ''
      partIndex = parsePartIndexParam(ctx.params['partIndex'])
      partSha256 = decodeKbHeader(ctx.req.headers['x-kb-part-sha256'])
    } catch (error) {
      ctx.req.resume()
      throw error
    }
    const result = await knowledgeStore.uploadChunkedPart(
      uploadId,
      { actorType: 'user', userId },
      partIndex,
      ctx.req,
      partSha256,
    )
    sendJson(ctx.res, 200, result)
  })

  router.post(API.knowledgeUploads + '/:uploadId/complete', async (ctx: Context) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const uploadId = ctx.params['uploadId'] ?? ''
    const completeSha256 = await readOptionalCompleteSha256(ctx.req)
    const result = await knowledgeStore.completeChunkedUpload(
      uploadId,
      { actorType: 'user', userId: person.id },
      person,
      async (session) => {
        const { person: latestPerson, runId: latestRunId } = await authenticateKnowledgeToken(ctx, false, { write: true })
        assertNotRunKnowledgeToken(latestRunId)
        if (latestPerson.id !== person.id) {
          throw new HttpError(403, 'kb_forbidden', 'upload session belongs to another actor')
        }
        if (session.targetKind === 'document') {
          try {
            await knowledgeStore.assertPathPermission(latestPerson, session.spaceId, session.relPath, 'maintain')
          } catch (error) {
            await store.audit({
              actorType: 'user',
              actorId: latestPerson.id,
              action: 'kb.access.denied',
              target: truncateAuditTarget(session.spaceId),
              detail: { reason: 'maintain_required' },
            })
            throw error
          }
          return
        }
        try {
          if (session.replayed) {
            const access = await knowledgeStore.assertPathPermission(latestPerson, session.spaceId, session.relPath, 'read')
            if (!access.allowContributions) {
              throw new HttpError(403, 'kb_contributions_disabled', 'contributions are disabled for this space')
            }
          } else {
            await knowledgeStore.precheckSubmission(latestPerson, session.spaceId, session.relPath)
          }
        } catch (error) {
          if (error instanceof HttpError && error.status === 403) {
            await store.audit({
              actorType: 'user',
              actorId: latestPerson.id,
              action: 'kb.access.denied',
              target: truncateAuditTarget(session.spaceId),
              detail: { reason: error.code },
            })
          }
          throw error
        }
      },
      completeSha256,
    )
    if (result.targetKind === 'submission') {
      if (result.replayed !== true) {
        await store.audit({
          actorType: 'user',
          actorId: person.id,
          action: 'kb.submission.created',
          target: result.submission.id,
          detail: { spaceId: result.submission.space_id, relPath: result.submission.rel_path, sizeBytes: result.sizeBytes, chunked: true },
        })
      }
      sendJson(ctx.res, 201, formatSubmissionCreated(result.submission))
      return
    }
    if (result.replayed !== true) {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: result.created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: result.document.id,
        detail: {
          spaceId: result.document.space_id,
          relPath: result.document.rel_path,
          version: Number(result.document.current_version),
          sizeBytes: result.sizeBytes,
          chunked: true,
        },
      })
    }
    sendJson(ctx.res, result.created ? 201 : 200, formatDocAdmin(result.document))
  })

  router.delete(API.knowledgeUploads + '/:uploadId', async (ctx: Context) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const uploadId = ctx.params['uploadId'] ?? ''
    sendJson(ctx.res, 200, await knowledgeStore.abortChunkedUpload(uploadId, { actorType: 'user', userId: person.id }))
  })

  // ── Admin Console session routes (/admin/api/kb/uploads) ───────────────

  router.post('/admin/api/kb/uploads', async (ctx: Context) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const body = await readJsonObject(ctx.req)
    const spaceId = typeof body['spaceId'] === 'string' ? body['spaceId'].trim() : ''
    const relPath = typeof body['relPath'] === 'string' ? body['relPath'] : ''
    if (spaceId === '' || relPath.trim() === '') {
      throw new HttpError(400, 'invalid_kb_path', 'spaceId and relPath are required')
    }
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    normalizeRelPath(relPath)
    const totalBytes = parsePositiveIntOptional(body['totalBytes'], 'invalid_total_bytes')
    if (totalBytes === undefined) {
      throw new HttpError(400, 'invalid_total_bytes', 'totalBytes is required')
    }
    const partSizeBytes = parsePositiveIntOptional(body['partSizeBytes'], 'invalid_part_size')
    const expectedSha256 = parseOptionalBodySha256(body)
    const title = parseOptionalString(body['title'], 'invalid_kb_title')
    const note = parseOptionalString(body['note'], 'invalid_kb_note')
    const summary = parseOptionalString(body['summary'], 'invalid_kb_summary')
    const tags = parseOptionalTags(body['tags'], knowledgeStore.normalizeTags)
    const expectedVersion = parsePositiveIntOptional(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parsePositiveIntOptional(body['expectedRevision'], 'invalid_expected_revision')
    const batchCommit = body['batchCommit'] === false ? false : true

    const result = await knowledgeStore.initChunkedUpload({
      actor: { actorType: 'admin', userId: me.id },
      ...(caps.canManageKbGlobal
        ? { allowTenantCasInstant: true }
        : (me.person !== undefined ? { person: me.person } : {})),
      targetKind: 'document',
      spaceId,
      relPath,
      totalBytes,
      ...(partSizeBytes !== undefined ? { partSizeBytes } : {}),
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      batchCommit,
    })

    if (result.instant && result.targetKind === 'document') {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: result.created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: result.document.id,
        detail: { spaceId, relPath: result.document.rel_path, version: Number(result.document.current_version), sizeBytes: result.sizeBytes, instant: true },
      })
      sendJson(ctx.res, result.created ? 201 : 200, { instant: true, document: formatDocAdmin(result.document) })
      return
    }
    sendJson(ctx.res, 201, result)
  })

  router.get('/admin/api/kb/uploads/:uploadId', async (ctx: Context) => {
    const { me } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const uploadId = ctx.params['uploadId'] ?? ''
    sendJson(ctx.res, 200, await knowledgeStore.getChunkedUploadStatus(uploadId, { actorType: 'admin', userId: me.id }))
  })

  router.put('/admin/api/kb/uploads/:uploadId/parts/:partIndex', async (ctx: Context) => {
    let adminId: string
    let uploadId: string
    let partIndex: number
    let partSha256: string | undefined
    try {
      const { me } = await requireConsoleSession(ctx)
      if (me.role === 'auditor') throw new HttpError(403, 'read_only')
      adminId = me.id
      uploadId = ctx.params['uploadId'] ?? ''
      partIndex = parsePartIndexParam(ctx.params['partIndex'])
      partSha256 = decodeKbHeader(ctx.req.headers['x-kb-part-sha256'])
    } catch (error) {
      ctx.req.resume()
      throw error
    }
    const result = await knowledgeStore.uploadChunkedPart(
      uploadId,
      { actorType: 'admin', userId: adminId },
      partIndex,
      ctx.req,
      partSha256,
    )
    sendJson(ctx.res, 200, result)
  })

  router.post('/admin/api/kb/uploads/:uploadId/complete', async (ctx: Context) => {
    const { me } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const uploadId = ctx.params['uploadId'] ?? ''
    const completeSha256 = await readOptionalCompleteSha256(ctx.req)
    const result = await knowledgeStore.completeChunkedUpload(
      uploadId,
      { actorType: 'admin', userId: me.id },
      undefined,
      async (session) => {
        const { me: latestMe, caps: latestCaps } = await requireConsoleSession(ctx)
        if (!canManageKbSpaceContent(latestMe, latestCaps, session.spaceId)) {
          throw new HttpError(403, 'kb_forbidden', 'manage permission required')
        }
      },
      completeSha256,
    )
    if (result.targetKind === 'document') {
      if (result.replayed !== true) {
        await store.audit({
          actorType: 'admin',
          actorId: me.id,
          action: result.created ? 'kb.document.uploaded' : 'kb.document.updated',
          target: result.document.id,
          detail: {
            spaceId: result.document.space_id,
            relPath: result.document.rel_path,
            version: Number(result.document.current_version),
            sizeBytes: result.sizeBytes,
            chunked: true,
          },
        })
      }
      sendJson(ctx.res, result.created ? 201 : 200, formatDocAdmin(result.document))
      return
    }
    sendJson(ctx.res, 201, result)
  })

  router.delete('/admin/api/kb/uploads/:uploadId', async (ctx: Context) => {
    const { me } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const uploadId = ctx.params['uploadId'] ?? ''
    sendJson(ctx.res, 200, await knowledgeStore.abortChunkedUpload(uploadId, { actorType: 'admin', userId: me.id }))
  })
}
