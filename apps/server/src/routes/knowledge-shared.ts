import type { AppContext } from '../app-context.ts'
import { parseJsonUnknown, truncateAuditTarget } from '../app-helpers.ts'
import { bearer, type Context, HttpError } from '../http.ts'
import { classifyPreview, collectDepartmentSubtreeIds, decodeKbHeader, KB_TOKEN_PREFIX } from '../knowledge-store.ts'
import type { TenantRecord, User } from '../store.ts'
import { KB_RUN_TOKEN_PREFIX } from '@dsmatrix/protocol'

export function createKnowledgeRouteHelpers(app: AppContext) {
  const { store, auth, knowledgeStore } = app

  async function authenticateKnowledgeToken(
    ctx: Context,
    touchActivity: boolean,
    options?: { write?: boolean; resumeOnReject?: boolean },
  ): Promise<{ deviceId: string | null; userId: string; person: User; runId?: string; allowedSpaceIds?: ReadonlySet<string> }> {
    const fail = (error: HttpError): HttpError => {
      if (options?.resumeOnReject === true) ctx.req.resume()
      return error
    }
    const raw = bearer(ctx.req)
    // Must check KB_RUN_TOKEN_PREFIX ('kb-dsmatrix-run-') before KB_TOKEN_PREFIX ('kb-dsmatrix-').
    if (raw !== undefined && raw.startsWith(KB_RUN_TOKEN_PREFIX)) {
      const runAuth = await knowledgeStore.authenticateRunToken(raw)
      if (runAuth === undefined) {
        throw fail(new HttpError(401, 'unauthorized', 'run knowledge token invalid or lease expired'))
      }
      if (options?.write === true) {
        await store.audit({
          actorType: 'user',
          actorId: runAuth.userId,
          action: 'kb.access.denied',
          target: truncateAuditTarget(ctx.url.pathname),
          detail: { reason: 'kb_run_read_only', runId: runAuth.runId },
        })
        throw fail(new HttpError(403, 'kb_run_read_only', 'run-scoped knowledge tokens are read-only'))
      }
      if (runAuth.person.role === 'secadmin') {
        throw fail(new HttpError(403, 'kb_forbidden', 'security administrators cannot access knowledge base content'))
      }
      return {
        deviceId: null,
        userId: runAuth.userId,
        person: runAuth.person,
        runId: runAuth.runId,
        allowedSpaceIds: runAuth.allowedSpaceIds,
      }
    }
    if (raw === undefined || !raw.startsWith(KB_TOKEN_PREFIX)) {
      throw fail(new HttpError(401, 'unauthorized', 'valid knowledge base token required'))
    }
    const authResult = await knowledgeStore.authenticateToken(raw)
    if (authResult === undefined) {
      throw fail(new HttpError(401, 'unauthorized', 'knowledge base token invalid or revoked'))
    }
    if (authResult.person.role === 'secadmin') {
      await store.audit({ actorType: 'user', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: 'secadmin_isolated' } })
      throw fail(new HttpError(403, 'kb_forbidden', 'security administrators cannot access knowledge base content'))
    }
    if (options?.write === true && authResult.person.role === 'auditor') {
      await store.audit({ actorType: 'user', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: 'auditor_read_only' } })
      throw fail(new HttpError(403, 'read_only', 'auditors have read-only access to the knowledge base'))
    }
    if (touchActivity) {
      const status = await auth.verifyAndTouchDeviceSession(authResult.deviceId, authResult.userId)
      if (status !== 'ok') {
        await store.audit({ actorType: 'device', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: status } })
        throw fail(new HttpError(401, status === 'idle_expired' ? 'session_idle_expired' : 'unauthorized'))
      }
    } else {
      const active = await auth.isDeviceSessionActive(authResult.deviceId, authResult.userId)
      if (!active) {
        await store.audit({ actorType: 'device', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: 'session_inactive' } })
        throw fail(new HttpError(401, 'unauthorized', 'device session expired or idle'))
      }
    }
    return authResult
  }

  function parseExpectedVersionHeader(ctx: Context): number | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-expected-version']) ?? ctx.url.searchParams.get('expectedVersion') ?? undefined
    if (raw === undefined || raw.trim() === '') return undefined
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) throw new HttpError(400, 'invalid_expected_version')
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new HttpError(400, 'invalid_expected_version')
    return parsed
  }

  function parseExpectedRevisionHeader(ctx: Context): number | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-expected-revision']) ?? ctx.url.searchParams.get('expectedRevision') ?? undefined
    if (raw === undefined || raw.trim() === '') return undefined
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) throw new HttpError(400, 'invalid_expected_revision')
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new HttpError(400, 'invalid_expected_revision')
    return parsed
  }

  function parseExpectedSpaceIdHeader(ctx: Context): string | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-expected-space-id']) ?? ctx.url.searchParams.get('expectedSpaceId') ?? undefined
    if (raw === undefined) return undefined
    const trimmed = raw.trim()
    return trimmed === '' ? undefined : trimmed
  }

  function parseOptionalSafeIntBody(value: unknown, code: string): number | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new HttpError(400, code)
    }
    return value
  }

  function parseOptionalNonEmptyStringBody(value: unknown, code: string): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.trim() === '') {
      throw new HttpError(400, code)
    }
    return value.trim()
  }

  function parseTagsHeader(ctx: Context): string[] | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-tags'])
    if (raw === undefined) return undefined
    let parsed: unknown
    let isJson = false
    try {
      parsed = parseJsonUnknown(raw)
      isJson = true
    } catch {
      parsed = undefined
    }
    if (isJson) return knowledgeStore.normalizeTags(parsed)
    return knowledgeStore.normalizeTags(raw.split(','))
  }

  async function serveDocumentPreview(ctx: Context, digest: string, relPath: string): Promise<void> {
    const { head, size } = await knowledgeStore.readBlobHead(digest, 32)
    const classified = classifyPreview(relPath, head, size)
    if (classified === undefined) {
      throw new HttpError(415, 'kb_preview_unsupported', 'inline preview is not supported for this file type or size')
    }
    if (classified.kind === 'too_large') {
      throw new HttpError(413, 'kb_preview_too_large', 'file exceeds inline preview limit')
    }
    await knowledgeStore.streamBlob(ctx.req, ctx.res, digest, {
      contentType: classified.contentType,
      frameOptions: classified.frameOptions,
      csp: classified.csp,
      ...(classified.maxBytes !== undefined ? { maxBytes: classified.maxBytes } : {}),
      ...(classified.truncateAtBytes !== undefined ? { truncateAtBytes: classified.truncateAtBytes } : {}),
    })
  }

  function formatDocAdmin(doc: {
    id: string; space_id: string; rel_path: string; title: string; mime_type: string; sha256: string;
    size_bytes: number; current_version: number; doc_revision?: number; tags: string; summary: string | null;
    created_by: string | null; updated_by: string | null; created_at: number; updated_at: number; deleted_at: number | null;
  }) {
    return {
      id: doc.id,
      spaceId: doc.space_id,
      relPath: doc.rel_path,
      title: doc.title,
      mimeType: doc.mime_type,
      sha256: doc.sha256,
      sizeBytes: Number(doc.size_bytes),
      currentVersion: Number(doc.current_version),
      docRevision: Number(doc.doc_revision ?? doc.current_version),
      tags: knowledgeStore.parseTags(doc.tags),
      summary: doc.summary,
      createdBy: doc.created_by,
      updatedBy: doc.updated_by,
      createdAt: Number(doc.created_at),
      updatedAt: Number(doc.updated_at),
      deletedAt: doc.deleted_at === null ? null : Number(doc.deleted_at),
    }
  }

  async function assertRunAllowedSpace(
    allowedSpaceIds: ReadonlySet<string> | undefined,
    spaceId: string,
    actorId: string,
    runId?: string,
  ): Promise<void> {
    if (allowedSpaceIds !== undefined && !allowedSpaceIds.has(spaceId)) {
      await store.audit({
        actorType: 'user',
        actorId,
        action: 'kb.access.denied',
        target: truncateAuditTarget(spaceId),
        detail: { reason: 'space_not_in_run_allowlist', ...(runId !== undefined ? { runId } : {}) },
      }).catch(() => undefined)
      throw new HttpError(403, 'kb_forbidden', `space "${spaceId}" is outside run ${runId ?? ''} allowlist`)
    }
  }

  function assertNotRunKnowledgeToken(runId: string | undefined): void {
    if (runId !== undefined) {
      throw new HttpError(403, 'kb_run_read_only', 'run-scoped knowledge tokens are read-only')
    }
  }

  function isClientGlobalKbAdmin(person: User, tenant: TenantRecord): boolean {
    return person.account_kind === 'human'
      && person.status === 'active'
      && person.role === 'admin'
      && tenant.three_admin_mode === 0
  }

  async function buildClientOrgPicker(person: User, tenant: TenantRecord) {
    const [allDepts, allUsers] = await Promise.all([store.departments(), store.users()])
    const eligibleUsers = allUsers.filter(u => u.status === 'active' && u.account_kind === 'human' && u.role !== 'secadmin')
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    if (crossDeptAllowed) {
      return {
        departments: allDepts.map(d => ({ id: d.id, name: d.name, parentId: d.parent_id })),
        users: eligibleUsers.map(u => ({
          id: u.id,
          name: u.name,
          ...(u.email !== null && u.email !== '' ? { email: u.email } : {}),
          departmentId: u.department_id,
        })),
        crossDeptAllowed: true,
        selfUserId: person.id,
      }
    }
    const actorDeptId = person.department_id ?? null
    if (actorDeptId === null) {
      return { departments: [], users: [], crossDeptAllowed: false, selfUserId: person.id }
    }
    const allowedDeptIds = collectDepartmentSubtreeIds(allDepts, actorDeptId)
    return {
      departments: allDepts
        .filter(d => allowedDeptIds.has(d.id))
        .map(d => ({ id: d.id, name: d.name, parentId: d.parent_id !== null && allowedDeptIds.has(d.parent_id) ? d.parent_id : null })),
      users: eligibleUsers
        .filter(u => u.department_id !== null && allowedDeptIds.has(u.department_id))
        .map(u => ({
          id: u.id,
          name: u.name,
          ...(u.email !== null && u.email !== '' ? { email: u.email } : {}),
          departmentId: u.department_id,
        })),
      crossDeptAllowed: false,
      selfUserId: person.id,
    }
  }

  return {
    authenticateKnowledgeToken,
    parseExpectedVersionHeader,
    parseExpectedRevisionHeader,
    parseExpectedSpaceIdHeader,
    parseOptionalSafeIntBody,
    parseOptionalNonEmptyStringBody,
    parseTagsHeader,
    serveDocumentPreview,
    formatDocAdmin,
    assertRunAllowedSpace,
    assertNotRunKnowledgeToken,
    isClientGlobalKbAdmin,
    buildClientOrgPicker,
  }
}

export type KnowledgeRouteHelpers = ReturnType<typeof createKnowledgeRouteHelpers>
