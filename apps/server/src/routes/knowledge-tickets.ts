import { createHmac } from 'node:crypto'
import { API } from '@dsmatrix/protocol'
import type { AppContext } from '../app-context.ts'
import { truncateAuditTarget } from '../app-helpers.ts'
import { safeEqual } from '../crypto.ts'
import { HttpError, readJsonObject, type Router, sendJson } from '../http.ts'
import { formatRfc5987Attachment } from '../knowledge-store.ts'
import type { KnowledgeRouteHelpers } from './knowledge-shared.ts'

const KB_TICKET_TTL_MS = 120_000
const KB_TICKET_DOMAIN = 'dsmatrix:kb-access-ticket'

interface KbTicketPayload {
  v: 1
  kind: 'doc' | 'sub'
  mode: 'download' | 'preview'
  authKind: 'device' | 'run'
  deviceId?: string
  runId?: string
  tenantId: string
  userId: string
  spaceId: string
  targetId: string
  version?: number
  sha256: string
  relPath: string
  mimeType: string
  sizeBytes: number
  exp: number
}

function ticketSecret(rootSecret: string): string {
  return createHmac('sha256', rootSecret).update(KB_TICKET_DOMAIN).digest('hex')
}

function signKbTicket(rootSecret: string, payload: KbTicketPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', ticketSecret(rootSecret)).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

function verifyKbTicket(rootSecret: string, expectedTenantId: string, token: string, now = Date.now()): KbTicketPayload | undefined {
  const dot = token.indexOf('.')
  if (dot <= 0 || dot >= token.length - 1) return undefined
  const encoded = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = createHmac('sha256', ticketSecret(rootSecret)).update(encoded).digest('base64url')
  if (!safeEqual(sig, expected)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  const authKind = rec['authKind']
  const kind = rec['kind']
  const versionRaw = rec['version']
  if (
    rec['v'] !== 1
    || (kind !== 'doc' && kind !== 'sub')
    || (rec['mode'] !== 'download' && rec['mode'] !== 'preview')
    || (authKind !== 'device' && authKind !== 'run')
    || rec['tenantId'] !== expectedTenantId
    || typeof rec['userId'] !== 'string' || rec['userId'] === ''
    || typeof rec['spaceId'] !== 'string' || rec['spaceId'] === ''
    || typeof rec['targetId'] !== 'string' || rec['targetId'] === ''
    || typeof rec['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(rec['sha256'])
    || typeof rec['relPath'] !== 'string' || rec['relPath'] === ''
    || typeof rec['mimeType'] !== 'string'
    || typeof rec['sizeBytes'] !== 'number' || !Number.isSafeInteger(rec['sizeBytes']) || rec['sizeBytes'] < 0
    || typeof rec['exp'] !== 'number' || !Number.isSafeInteger(rec['exp']) || rec['exp'] <= now
  ) {
    return undefined
  }
  if (kind === 'doc') {
    if (typeof versionRaw !== 'number' || !Number.isSafeInteger(versionRaw) || versionRaw < 1) {
      return undefined
    }
  } else if (versionRaw !== undefined) {
    return undefined
  }
  const versionField = kind === 'doc' ? { version: versionRaw as number } : {}
  if (authKind === 'device') {
    if (typeof rec['deviceId'] !== 'string' || rec['deviceId'] === '' || rec['runId'] !== undefined) {
      return undefined
    }
    return {
      v: 1,
      kind,
      mode: rec['mode'],
      authKind: 'device',
      deviceId: rec['deviceId'],
      tenantId: expectedTenantId,
      userId: rec['userId'],
      spaceId: rec['spaceId'],
      targetId: rec['targetId'],
      ...versionField,
      sha256: rec['sha256'],
      relPath: rec['relPath'],
      mimeType: rec['mimeType'],
      sizeBytes: rec['sizeBytes'],
      exp: rec['exp'],
    }
  }
  if (typeof rec['runId'] !== 'string' || rec['runId'] === '' || rec['deviceId'] !== undefined) {
    return undefined
  }
  return {
    v: 1,
    kind,
    mode: rec['mode'],
    authKind: 'run',
    runId: rec['runId'],
    tenantId: expectedTenantId,
    userId: rec['userId'],
    spaceId: rec['spaceId'],
    targetId: rec['targetId'],
    ...versionField,
    sha256: rec['sha256'],
    relPath: rec['relPath'],
    mimeType: rec['mimeType'],
    sizeBytes: rec['sizeBytes'],
    exp: rec['exp'],
  }
}

export function registerKnowledgeTicketRoutes(router: Router, app: AppContext, kbHelpers: KnowledgeRouteHelpers): void {
  const { config, db, store, auth, knowledgeStore } = app
  const { authenticateKnowledgeToken, assertRunAllowedSpace, assertNotRunKnowledgeToken, serveDocumentPreview } = kbHelpers

  router.post(API.knowledgeDocuments + '/:docId/ticket', async (ctx) => {
    const { deviceId, person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, true)
    const authContext = runId !== undefined
      ? { authKind: 'run' as const, runId }
      : deviceId !== null && deviceId !== ''
        ? { authKind: 'device' as const, deviceId }
        : undefined
    if (authContext === undefined) {
      throw new HttpError(401, 'unauthorized', 'valid knowledge base token required')
    }
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined || found.document.deleted_at !== null) {
      throw new HttpError(404, 'kb_document_not_found', 'document not found')
    }
    await assertRunAllowedSpace(allowedSpaceIds, found.document.space_id, person.id, runId)
    try {
      await knowledgeStore.assertPathPermission(person, found.document.space_id, found.document.rel_path, 'read')
    } catch (error) {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'kb.access.denied',
        target: truncateAuditTarget(docId),
        detail: { reason: 'ticket_forbidden', ...(runId !== undefined ? { runId } : {}) },
      })
      throw error
    }
    const body = await readJsonObject(ctx.req).catch(() => ({} as Record<string, unknown>))
    const mode: 'download' | 'preview' = body['mode'] === 'preview' ? 'preview' : 'download'
    const exp = Date.now() + KB_TICKET_TTL_MS
    const sizeBytes = Number(found.document.size_bytes)
    const mimeType = found.document.mime_type || 'application/octet-stream'
    const fileName = found.document.rel_path.split('/').at(-1) ?? found.document.title
    const ticket = signKbTicket(config.secret, {
      v: 1,
      kind: 'doc',
      mode,
      ...authContext,
      tenantId: store.tenantId,
      userId: person.id,
      spaceId: found.document.space_id,
      targetId: found.document.id,
      version: Number(found.document.current_version),
      sha256: found.document.sha256,
      relPath: found.document.rel_path,
      mimeType,
      sizeBytes,
      exp,
    })
    sendJson(ctx.res, 200, {
      ticket,
      url: `${API.knowledgeTickets}/${ticket}`,
      expiresAt: new Date(exp).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      fileName,
      sizeBytes,
      mimeType,
      mode,
    })
  })

  router.post(API.knowledgeSubmissions + '/:id/ticket', async (ctx) => {
    const { deviceId, person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    if (deviceId === null || deviceId === '') {
      throw new HttpError(401, 'unauthorized', 'valid knowledge base token required')
    }
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) {
      throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    }
    if (!await knowledgeStore.canAccessSubmission(person, sub)) {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'kb.access.denied',
        target: truncateAuditTarget(id),
        detail: { reason: 'submission_ticket_forbidden' },
      })
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    const body = await readJsonObject(ctx.req).catch(() => ({} as Record<string, unknown>))
    const mode: 'download' | 'preview' = body['mode'] === 'preview' ? 'preview' : 'download'
    const exp = Date.now() + KB_TICKET_TTL_MS
    const sizeBytes = Number(sub.size_bytes)
    const mimeType = sub.mime_type || 'application/octet-stream'
    const fileName = sub.rel_path.split('/').at(-1) ?? sub.title
    const ticket = signKbTicket(config.secret, {
      v: 1,
      kind: 'sub',
      mode,
      authKind: 'device',
      deviceId,
      tenantId: store.tenantId,
      userId: person.id,
      spaceId: sub.space_id,
      targetId: sub.id,
      sha256: sub.sha256,
      relPath: sub.rel_path,
      mimeType,
      sizeBytes,
      exp,
    })
    sendJson(ctx.res, 200, {
      ticket,
      url: `${API.knowledgeTickets}/${ticket}`,
      expiresAt: new Date(exp).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      fileName,
      sizeBytes,
      mimeType,
      mode,
    })
  })

  router.get(API.knowledgeTickets + '/:token', async (ctx) => {
    const token = ctx.params['token'] ?? ''
    const payload = verifyKbTicket(config.secret, store.tenantId, token)
    if (payload === undefined) {
      throw new HttpError(401, 'invalid_ticket', 'knowledge access ticket is invalid or expired')
    }
    const person = await store.user(payload.userId)
    if (person === undefined || person.status !== 'active' || person.role === 'secadmin') {
      throw new HttpError(403, 'kb_forbidden', 'user is not permitted to access knowledge base')
    }

    const now = Date.now()
    let runAllowedSpaceIds: ReadonlySet<string> | undefined
    if (payload.authKind === 'device') {
      const deviceId = payload.deviceId
      if (deviceId === undefined || deviceId === '') {
        throw new HttpError(401, 'invalid_ticket', 'knowledge access ticket is invalid or expired')
      }
      const tokenRow = await db.get<{ device_status: string | null; user_id: string; expires_at: number | null }>(
        `SELECT d.status AS device_status, t.user_id, t.expires_at
         FROM kb_device_tokens t
         LEFT JOIN devices d ON d.tenant_id = t.tenant_id AND d.id = t.device_id
         WHERE t.tenant_id = $1 AND t.device_id = $2`,
        [store.tenantId, deviceId],
      )
      if (
        tokenRow === undefined
        || tokenRow.user_id !== payload.userId
        || tokenRow.device_status !== 'active'
        || (tokenRow.expires_at !== null && Number(tokenRow.expires_at) < now)
      ) {
        throw new HttpError(401, 'unauthorized', 'device token is revoked or expired')
      }
      const sessionActive = await auth.isDeviceSessionActive(deviceId, payload.userId, now)
      if (!sessionActive) {
        throw new HttpError(401, 'unauthorized', 'device session expired or idle')
      }
    } else {
      const runId = payload.runId
      if (runId === undefined || runId === '') {
        throw new HttpError(401, 'invalid_ticket', 'knowledge access ticket is invalid or expired')
      }
      if (payload.kind !== 'doc') {
        throw new HttpError(403, 'kb_run_read_only', 'run-scoped knowledge tokens are read-only')
      }
      const runRow = await db.get<{
        user_id: string
        allowed_space_ids_json: string
        expires_at: number
        run_status: string | null
        run_lease_expires_at: number | null
        run_cancelled: number | null
        run_user_id: string | null
      }>(
        `SELECT t.user_id, t.allowed_space_ids_json, t.expires_at,
                r.status AS run_status, r.lease_expires_at AS run_lease_expires_at,
                r.cancelled AS run_cancelled, r.user_id AS run_user_id
         FROM kb_run_tokens t
         LEFT JOIN task_runs r ON r.tenant_id = t.tenant_id AND r.id = t.run_id
         WHERE t.tenant_id = $1 AND t.run_id = $2`,
        [store.tenantId, runId],
      )
      if (
        runRow === undefined
        || runRow.user_id !== payload.userId
        || Number(runRow.expires_at) <= now
        || runRow.run_status === null
        || !['leased', 'running', 'awaiting_approval', 'awaiting_takeover'].includes(runRow.run_status)
        || Number(runRow.run_cancelled ?? 0) !== 0
        || runRow.run_user_id !== runRow.user_id
        || runRow.run_lease_expires_at === null
        || Number(runRow.run_lease_expires_at) <= now
      ) {
        throw new HttpError(401, 'unauthorized', 'run knowledge token invalid or lease expired')
      }
      let parsedSpaces: unknown
      try {
        parsedSpaces = JSON.parse(runRow.allowed_space_ids_json)
      } catch (_parseErr) {
        throw new HttpError(401, 'unauthorized', 'run knowledge token invalid or lease expired')
      }
      if (!Array.isArray(parsedSpaces)) {
        throw new HttpError(401, 'unauthorized', 'run knowledge token invalid or lease expired')
      }
      runAllowedSpaceIds = new Set(parsedSpaces.filter((item): item is string => typeof item === 'string'))
    }

    let liveRelPath = payload.relPath
    let liveMimeType = payload.mimeType
    let liveSizeBytes = payload.sizeBytes
    if (payload.kind === 'doc') {
      const found = await knowledgeStore.getDocument(payload.targetId)
      if (found === undefined || found.document.deleted_at !== null) {
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      if (
        found.document.space_id !== payload.spaceId
        || Number(found.document.current_version) !== payload.version
        || found.document.sha256 !== payload.sha256
      ) {
        throw new HttpError(409, 'kb_ticket_stale', 'document changed since ticket was issued')
      }
      await assertRunAllowedSpace(runAllowedSpaceIds, found.document.space_id, person.id, payload.runId)
      await knowledgeStore.assertPathPermission(person, found.document.space_id, found.document.rel_path, 'read')
      liveRelPath = found.document.rel_path
      liveMimeType = found.document.mime_type || 'application/octet-stream'
      liveSizeBytes = Number(found.document.size_bytes)
    } else {
      const sub = await knowledgeStore.getSubmission(payload.targetId)
      if (sub === undefined) {
        throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      }
      if (sub.space_id !== payload.spaceId || sub.sha256 !== payload.sha256) {
        throw new HttpError(409, 'kb_ticket_stale', 'submission changed since ticket was issued')
      }
      if (!await knowledgeStore.canAccessSubmission(person, sub)) {
        throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
      }
      liveRelPath = sub.rel_path
      liveMimeType = sub.mime_type || 'application/octet-stream'
      liveSizeBytes = Number(sub.size_bytes)
    }

    ctx.res.setHeader('x-kb-rel-path', encodeURIComponent(liveRelPath))
    ctx.res.setHeader('x-kb-size-bytes', String(liveSizeBytes))
    ctx.res.setHeader('x-kb-mime-type', liveMimeType)
    if (payload.mode === 'preview') {
      await serveDocumentPreview(ctx, payload.sha256, liveRelPath)
      return
    }
    const fileName = liveRelPath.split('/').at(-1) ?? 'download'
    await knowledgeStore.streamBlob(ctx.req, ctx.res, payload.sha256, {
      contentType: liveMimeType,
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })
}
