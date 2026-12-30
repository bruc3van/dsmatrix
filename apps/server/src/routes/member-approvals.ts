import type { AppContext } from '../app-context.ts'
import { decodeTsIdCursor, encodeTsIdCursor, MAX_APPROVAL_SCREENSHOT_BYTES, parseBoundedInt, PNG_MAGIC } from '../app-helpers.ts'
import { openArtifactStream, putArtifactBlobFromBuffer } from '../artifacts.ts'
import { bearer, cookies, HttpError, readBuffer, readJsonObject, type Router, sendJson } from '../http.ts'
import type { User } from '../store.ts'
import { signVncLaunchTicket, verifyVncLaunchTicket, VNC_SESSION_COOKIE, vncSessionCookieName, WEB_COOKIE } from '../web-proxy.ts'
import { API, APPROVAL_REQUEST_STATUSES, type ApprovalRequestKind, type ApprovalRequestStatus, type CreateApprovalRequestInput, type DecideApprovalRequestInput, DEVICE_ID_HEADER } from '@dsmatrix/protocol'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'

export function registerMemberApprovalsRoutes(router: Router, app: AppContext): void {
  const { config, db, store, auth, webWorkspaceStore, approvalStore, automationStore, imOutbound, resolvePersonApprovalActor } = app
  const { isJsonContentType, device, deviceStream } = app.guards

  const screenshotUploadWindows = new Map<string, { windowStart: number; count: number }>()

  const checkScreenshotRateLimit = (actorKey: string): void => {
    const now = Date.now()
    const entry = screenshotUploadWindows.get(actorKey)
    if (entry === undefined || now - entry.windowStart >= 60_000) {
      if (screenshotUploadWindows.size > 4096) screenshotUploadWindows.clear()
      screenshotUploadWindows.set(actorKey, { windowStart: now, count: 1 })
      return
    }
    entry.count += 1
    if (entry.count > 60) {
      throw new HttpError(429, 'too_many_requests', 'approval screenshot upload rate limit exceeded')
    }
  }

  router.get(API.approvals, async (ctx) => {
    const { person } = await device(ctx)
    const rawStatus = ctx.url.searchParams.get('status') ?? undefined
    const status = rawStatus !== undefined && (APPROVAL_REQUEST_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus as ApprovalRequestStatus
      : undefined
    const runId = ctx.url.searchParams.get('runId') ?? undefined
    const rawSort = ctx.url.searchParams.get('sort')
    const sort: 'expires_asc' | 'created_desc' = rawSort === 'expires_asc' || rawSort === 'created_desc'
      ? rawSort
      : (status === 'pending' ? 'expires_asc' : 'created_desc')
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const cursor = decodeTsIdCursor(ctx.url.searchParams.get('cursor'))
    const actor = await resolvePersonApprovalActor(person)
    const rawApprovals = await approvalStore.listApprovals({
      userId: person.id,
      approverUserId: person.id,
      ownedServiceAccountIds: actor.ownedServiceAccountIds,
      ...(status !== undefined ? { status } : {}),
      ...(runId !== undefined ? { runId } : {}),
      sort,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: limit + 1,
    })
    const hasMore = rawApprovals.length > limit
    const pageRows = rawApprovals.slice(0, limit)
    const approvals = await approvalStore.attachActorCapabilities(pageRows, actor)
    const last = approvals.length > 0 ? approvals[approvals.length - 1] : undefined
    const nextCursor = hasMore && last !== undefined
      ? encodeTsIdCursor(
          sort === 'expires_asc' ? Date.parse(last.expiresAt) : Date.parse(last.createdAt),
          last.id,
        )
      : null
    sendJson(ctx.res, 200, { approvals, hasMore, nextCursor })
  })

  router.post(API.approvals + '/screenshot', async (ctx) => {
    const expectedSha256 = typeof ctx.req.headers['x-dsmatrix-content-sha256'] === 'string'
      ? ctx.req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
      : ''
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      ctx.req.resume()
      throw new HttpError(400, 'invalid_content_sha256', 'valid x-dsmatrix-content-sha256 header required')
    }
    let uploaderPerson: User
    try {
      const verified = await deviceStream(ctx, expectedSha256, { touchActivity: true })
      uploaderPerson = verified.person
      checkScreenshotRateLimit(uploaderPerson.id)
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const rawBuf = await readBuffer(ctx.req, MAX_APPROVAL_SCREENSHOT_BYTES)
    if (rawBuf.byteLength < 8 || !rawBuf.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new HttpError(400, 'invalid_screenshot_format', 'approval screenshot must be a valid PNG image')
    }
    const actualSha256 = createHash('sha256').update(rawBuf).digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new HttpError(400, 'checksum_mismatch', 'screenshot sha256 mismatch')
    }
    const blob = await putArtifactBlobFromBuffer(db, store.tenantId, config.artifactsDir, rawBuf)
    await approvalStore.recordScreenshotUpload(blob.sha256, uploaderPerson.id)
    sendJson(ctx.res, 201, { sha256: blob.sha256, sizeBytes: blob.sizeBytes })
  })

  router.post(API.approvals, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const rec = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    // Force deviceId to the authenticated device; reject cross-device spoofing.
    if (typeof rec['deviceId'] === 'string' && rec['deviceId'].trim() !== '' && rec['deviceId'].trim() !== deviceId) {
      throw new HttpError(403, 'forbidden', 'cannot create approval for another device')
    }
    const runId = typeof rec['runId'] === 'string' && rec['runId'].trim() !== '' ? rec['runId'].trim() : null
    if (runId !== null) {
      const runRow = await automationStore.getRun(runId)
      if (runRow === undefined) throw new HttpError(404, 'run_not_found')
      if (runRow.user_id !== person.id) throw new HttpError(403, 'forbidden', 'run belongs to another user')
      if (runRow.device_id !== null && runRow.device_id !== deviceId) {
        throw new HttpError(403, 'forbidden', 'run is bound to a different device')
      }
      if (runRow.status !== 'leased' && runRow.status !== 'running' && runRow.status !== 'awaiting_approval' && runRow.status !== 'awaiting_takeover') {
        throw new HttpError(409, 'run_not_active', 'cannot create approval for inactive run')
      }
    }
    const requestedApprover = typeof rec['approverUserId'] === 'string' && rec['approverUserId'].trim() !== ''
      ? rec['approverUserId'].trim()
      : null
    if (requestedApprover !== null && requestedApprover !== person.id) {
      throw new HttpError(403, 'forbidden', 'member devices cannot assign arbitrary approvers')
    }
    const input: CreateApprovalRequestInput = {
      runId,
      approverUserId: requestedApprover,
      deviceId,
      runnerId: null,
      kind: String(rec['kind'] ?? '') as ApprovalRequestKind,
      toolName: typeof rec['toolName'] === 'string' ? rec['toolName'] : null,
      reason: typeof rec['reason'] === 'string' ? rec['reason'] : '',
      payload: rec['payload'] !== null && typeof rec['payload'] === 'object' && !Array.isArray(rec['payload'])
        ? rec['payload'] as Record<string, unknown>
        : {},
      screenshotSha256: typeof rec['screenshotSha256'] === 'string' ? rec['screenshotSha256'] : null,
      ...(typeof rec['timeoutSeconds'] === 'number' ? { timeoutSeconds: rec['timeoutSeconds'] } : {}),
    }
    const created = await approvalStore.createApproval(person.id, input, Date.now(), {
      uploadedBy: person.id,
      requireActiveExecution: true,
    })
    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: created.kind === 'desktop_takeover' ? 'takeover.requested' : 'approval.requested',
      target: created.id,
      detail: {
        kind: created.kind,
        toolName: created.toolName ?? '',
        runId: created.runId ?? '',
        deviceId: created.deviceId ?? '',
      },
    })
    // Push async IM card uniformly through imOutbound (full DLP + persistent Outbox).
    const linkedRun = created.runId !== null ? await automationStore.getRun(created.runId) : undefined
    void imOutbound.notifyApprovalCreated(created, linkedRun).catch(() => undefined)
    sendJson(ctx.res, 201, created)
  })

  router.post(API.approvals + '/:id/vnc-ticket', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    if (row.device_id === null || row.kind !== 'desktop_takeover' || row.status !== 'pending' || Number(row.expires_at) <= Date.now()) {
      throw new HttpError(403, 'vnc_unavailable', 'no active desktop takeover for this approval')
    }
    const workspace = await webWorkspaceStore.getWorkspaceByDevice(row.device_id)
    if (
      workspace === undefined
      || workspace.workspace_kind !== 'virtual_desktop'
      || workspace.status !== 'running'
      || workspace.user_id !== row.user_id
      || workspace.vnc_internal_endpoint === null
      || workspace.vnc_internal_endpoint === ''
    ) {
      throw new HttpError(403, 'vnc_unavailable', 'virtual desktop is not running')
    }
    const actor = await resolvePersonApprovalActor(person)
    const runTriggeredBy = row.run_id !== null ? (await automationStore.getRun(row.run_id))?.triggered_by ?? null : null
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.canAccessTakeoverVnc(row, subjectAccountKind, runTriggeredBy, actor)) {
      throw new HttpError(403, 'forbidden')
    }
    const now = Date.now()
    const exp = Math.min(Number(row.expires_at), now + 120_000)
    const ticket = signVncLaunchTicket(config.secret, {
      v: 1,
      tenantId: store.tenantId,
      userId: person.id,
      deviceId: row.device_id,
      approvalId: row.id,
      iat: now,
      exp,
    })
    const url = `${config.publicUrl.replace(/\/+$/u, '')}/v1/computer-nodes/${encodeURIComponent(row.device_id)}/vnc?approvalId=${encodeURIComponent(row.id)}&ticket=${encodeURIComponent(ticket)}`
    sendJson(ctx.res, 200, { ticket, url, expiresAt: new Date(exp).toISOString() })
  })

  router.get(API.approvals + '/:id', async (ctx) => {
    const { person } = await device(ctx)
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor = await resolvePersonApprovalActor(person)
    const isOwnedSvcApproval = actor.ownedServiceAccountIds?.includes(row.user_id) === true
      && (row.approver_user_id === null || row.approver_user_id === person.id)
    if (row.user_id !== person.id && row.approver_user_id !== person.id && !isOwnedSvcApproval) {
      throw new HttpError(403, 'forbidden')
    }
    const waitMs = parseBoundedInt(ctx.url.searchParams.get('waitMs'), 0, 0, 25_000)
    if (waitMs > 0 && row.status === 'pending') {
      const ac = new AbortController()
      const onClose = (): void => ac.abort()
      ctx.req.once('close', onClose)
      try {
        const waited = await approvalStore.waitForDecision(id, waitMs, ac.signal)
        if (waited === undefined) throw new HttpError(404, 'approval_not_found')
        sendJson(ctx.res, 200, waited)
        return
      } finally {
        ctx.req.off('close', onClose)
      }
    }
    const hydrated = await approvalStore.getApproval(id)
    if (hydrated === undefined) throw new HttpError(404, 'approval_not_found')
    sendJson(ctx.res, 200, hydrated)
  })

  router.post(API.approvals + '/:id/decision', async (ctx) => {
    const id = ctx.params['id'] ?? ''
    let person: User | undefined
    let bodyObj: Record<string, unknown> = {}
    const hasDeviceHeaders = bearer(ctx.req) !== undefined && typeof ctx.req.headers[DEVICE_ID_HEADER] === 'string'
    if (hasDeviceHeaders) {
      const devCtx = await device(ctx, { touchActivity: true })
      person = devCtx.person
      bodyObj = (devCtx.body !== null && typeof devCtx.body === 'object' ? devCtx.body : {}) as Record<string, unknown>
    } else {
      if (!isJsonContentType(ctx.req.headers)) {
        throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json.')
      }
      const reqCookies = cookies(ctx.req)
      const scopedVncCookie = id !== '' ? (reqCookies[vncSessionCookieName(id)] ?? '') : ''
      const ticketCandidates = [
        ctx.url.searchParams.get('ticket') ?? '',
        scopedVncCookie,
        reqCookies[VNC_SESSION_COOKIE] ?? '',
      ]
      for (const candidate of ticketCandidates) {
        if (candidate === '' || person !== undefined) continue
        const verified = verifyVncLaunchTicket(config.secret, candidate)
        if (verified !== undefined && verified.tenantId === store.tenantId && verified.approvalId === id) {
          const ticketUser = await store.user(verified.userId)
          if (ticketUser !== undefined && ticketUser.status === 'active') person = ticketUser
        }
      }
      if (person === undefined) {
        const webToken = reqCookies[WEB_COOKIE]
        if (webToken !== undefined && webToken !== '') {
          const check = await auth.authenticateWeb(webToken, { touch: true })
          if (check.status === 'ok') person = check.person
        }
      }
      if (person === undefined) throw new HttpError(401, 'unauthorized')
      bodyObj = await readJsonObject(ctx.req)
    }
    const input: DecideApprovalRequestInput = {
      action: String(bodyObj['action'] ?? '') as DecideApprovalRequestInput['action'],
      ...(typeof bodyObj['note'] === 'string' ? { note: bodyObj['note'] } : {}),
      ...(Array.isArray(bodyObj['answers']) ? { answers: bodyObj['answers'] as DecideApprovalRequestInput['answers'] } : {}),
    }
    const actor = await resolvePersonApprovalActor(person)
    const decided = await approvalStore.decideApproval(id, actor, input)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: decided.kind === 'desktop_takeover' ? 'takeover.resumed' : 'approval.decided',
      target: decided.id,
      detail: { action: input.action, status: decided.status, runId: decided.runId ?? '' },
    })
    if ((input.action === 'approve' || input.action === 'resume' || input.action === 'answer') && decided.runId !== null && decided.runId !== '') {
      const linkedRun = await automationStore.getRun(decided.runId)
      if (linkedRun !== undefined) {
        void imOutbound.notifyRunResumed(linkedRun).catch(() => undefined)
      }
    }
    sendJson(ctx.res, 200, decided)
  })

  router.get(API.approvals + '/:id/screenshot', async (ctx) => {
    const { person } = await device(ctx)
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor = await resolvePersonApprovalActor(person)
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.canViewApprovalScreenshot(row, subjectAccountKind, actor)) {
      throw new HttpError(403, 'forbidden')
    }
    if (row.screenshot_sha256 === null) throw new HttpError(404, 'screenshot_not_found')
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, row.screenshot_sha256)
    if (opened === undefined) throw new HttpError(404, 'screenshot_blob_not_found')
    ctx.res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(opened.sizeBytes),
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
    })
    await pipeline(opened.stream, ctx.res)
  })
}
