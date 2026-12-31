import type { AppContext } from '../app-context.ts'
import { copyRunInputAttachments } from '../im/inbound-attachments.ts'
import { acceptsHtml, decodeTsIdCursor, encodeTsIdCursor, LANG_COOKIE, parseBoundedInt, safeAppReturnTo } from '../app-helpers.ts'
import type { ApprovalActor } from '../approval-store.ts'
import { toSafeIsoString } from '../automation-store.ts'
import { newId } from '../crypto.ts'
import { retryTransaction } from '../db.ts'
import { cookies, HttpError, redirect, type Router, sendHtml, sendJson, setCookie } from '../http.ts'
import { AUTH_PAGES_CSS, messagePage, pageLanguage } from '../pages.ts'
import { buildVncViewerCsp, renderVncTakeoverPage, VNC_VIEWER_CSS, VNC_VIEWER_JS } from '../vnc-page.ts'
import { signVncLaunchTicket, verifyVncLaunchTicket, VNC_SESSION_COOKIE, type VncLaunchTicketPayload, vncSessionCookieName, WEB_COOKIE } from '../web-proxy.ts'
import { API, type ComputerNodeRecord, type DeviceKind, ON_DEMAND_CLOUD_WORKSPACE_NODE_ID, type PersonalScheduleSyncChunkRequest, type PersonalScheduleSyncRequest, type ScheduleKind, type WebWorkspaceKind } from '@dsmatrix/protocol'

export function registerMemberWorkspaceNodesRoutes(router: Router, app: AppContext): void {
  const { config, db, revisionNotifier, store, auth, webWorkspaceStore, orchestratorClient, composer, approvalStore, automationStore, imOutbound, webProxy, resolvePersonApprovalActor, resolveAdminSessionActor, runWithWorkspaceQuotaLock, host, secureCookies } = app
  const { device } = app.guards
  const { scheduleEscalationFallback } = app.workspace

  router.put(API.schedulesSync, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = body as Partial<PersonalScheduleSyncRequest>
    const sourceDeviceId = typeof payload.sourceDeviceId === 'string' && payload.sourceDeviceId.trim() !== ''
      ? payload.sourceDeviceId.trim()
      : deviceId
    if (sourceDeviceId !== deviceId) {
      throw new HttpError(403, 'device_forbidden', 'sourceDeviceId must match the authenticated device')
    }
    if (!Array.isArray(payload.entries)) throw new HttpError(400, 'invalid_personal_schedules')
    const result = await automationStore.syncPersonalSchedules(
      person.id,
      deviceId,
      payload.entries,
      Array.isArray(payload.disableResults) ? payload.disableResults : undefined,
    )
    sendJson(ctx.res, 200, { ok: true, ...result })
  })

  router.put(API.schedulesSyncChunks, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = body as Partial<PersonalScheduleSyncChunkRequest>
    const sourceDeviceId = typeof payload.sourceDeviceId === 'string' && payload.sourceDeviceId.trim() !== ''
      ? payload.sourceDeviceId.trim()
      : deviceId
    if (sourceDeviceId !== deviceId) {
      throw new HttpError(403, 'device_forbidden', 'sourceDeviceId must match the authenticated device')
    }
    if (
      typeof payload.syncId !== 'string'
      || typeof payload.chunkIndex !== 'number'
      || typeof payload.totalChunks !== 'number'
      || !Array.isArray(payload.entries)
    ) {
      throw new HttpError(400, 'invalid_personal_schedules')
    }
    const result = await automationStore.syncPersonalScheduleChunk(person.id, deviceId, {
      syncId: payload.syncId,
      chunkIndex: payload.chunkIndex,
      totalChunks: payload.totalChunks,
      entries: payload.entries,
      ...(Array.isArray(payload.disableResults) ? { disableResults: payload.disableResults } : {}),
    })
    sendJson(ctx.res, 200, { ok: true, ...result })
  })

  router.get(API.computerNodes, async (ctx) => {
    const { person } = await device(ctx)
    const now = Date.now()
    const [devRows, ws, wsPolicy] = await Promise.all([
      db.all<{
        id: string
        hostname: string | null
        platform: string
        arch: string
        device_kind: string | null
        remote_dispatch_enabled: number | null
        last_seen_at: number
      }>(
        "SELECT id, hostname, platform, arch, device_kind, remote_dispatch_enabled, last_seen_at FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY last_seen_at DESC",
        [store.tenantId, person.id],
      ),
      webWorkspaceStore.getWorkspaceByUser(person.id),
      composer.effectiveWorkspacePolicy(person),
    ])
    const nodes: ComputerNodeRecord[] = devRows.map((d) => {
      const kind = (d.device_kind ?? 'desktop') as DeviceKind
      const isWsDevice = ws !== undefined && ws.device_id === d.id
      const wsKind = isWsDevice ? (ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web') : null
      const vncAvailable = isWsDevice && wsKind === 'virtual_desktop' && ws.status === 'running' && typeof ws.vnc_internal_endpoint === 'string' && ws.vnc_internal_endpoint !== ''
      const online = isWsDevice
        ? ws.status === 'running'
        : (now - Number(d.last_seen_at) <= 5 * 60_000)
      const remoteDispatchEnabled = kind === 'web_managed'
        ? wsPolicy.cloudExecutionEnabled
        : (kind === 'computer_node' || Number(d.remote_dispatch_enabled ?? 0) === 1)
      return {
        deviceId: d.id,
        hostname: d.hostname ?? d.id,
        platform: d.platform,
        arch: d.arch,
        deviceKind: kind,
        workspaceId: isWsDevice ? ws.id : null,
        workspaceKind: wsKind,
        workspaceStatus: isWsDevice ? ws.status : null,
        ...(isWsDevice ? { workspaceProvisioning: 'provisioned' as const } : {}),
        vncAvailable,
        remoteDispatchEnabled,
        online,
        lastSeenAt: new Date(Number(d.last_seen_at)).toISOString(),
      }
    })
    const hasEnrolledWorkspace = ws !== undefined && ws.device_id !== null && nodes.some((n) => n.deviceId === ws.device_id)
    if (wsPolicy.cloudExecutionEnabled && orchestratorClient !== undefined && !hasEnrolledWorkspace) {
      const kind: WebWorkspaceKind = ws !== undefined
        ? (ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
        : wsPolicy.defaultKind
      nodes.unshift({
        deviceId: ON_DEMAND_CLOUD_WORKSPACE_NODE_ID,
        hostname: 'cloud-workspace',
        platform: 'linux',
        arch: 'x64',
        deviceKind: 'web_managed',
        workspaceId: ws?.id ?? null,
        workspaceKind: kind,
        workspaceStatus: ws?.status ?? 'sleeping',
        workspaceProvisioning: 'on_demand',
        vncAvailable: false,
        remoteDispatchEnabled: true,
        online: true,
        lastSeenAt: new Date(ws !== undefined ? Number(ws.updated_at) : now).toISOString(),
      })
    }
    sendJson(ctx.res, 200, { nodes })
  })

  router.patch(API.computerNodes + '/:id', async (ctx) => {
    const { person, body } = await device(ctx, { touchActivity: true })
    const targetId = ctx.params['id'] ?? ''
    const existing = await db.get<{ id: string; user_id: string; status: string; device_kind: string | null; remote_dispatch_enabled: number | null }>(
      'SELECT id, user_id, status, device_kind, remote_dispatch_enabled FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, targetId],
    )
    if (existing === undefined || existing.status !== 'active') throw new HttpError(404, 'device_not_found')
    if (existing.user_id !== person.id) throw new HttpError(403, 'forbidden')
    const curKind = (existing.device_kind ?? 'desktop') as DeviceKind
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    let nextKind = curKind
    if (typeof payload['deviceKind'] === 'string') {
      if (curKind === 'web_managed' || payload['deviceKind'] === 'web_managed') {
        throw new HttpError(403, 'web_managed_locked', 'cannot change deviceKind to/from web_managed')
      }
      if (payload['deviceKind'] !== 'desktop' && payload['deviceKind'] !== 'computer_node') {
        throw new HttpError(400, 'invalid_device_kind')
      }
      nextKind = payload['deviceKind']
    }
    const nextRemote = typeof payload['remoteDispatchEnabled'] === 'boolean'
      ? (payload['remoteDispatchEnabled'] ? 1 : 0)
      : (nextKind === 'computer_node' ? 1 : Number(existing.remote_dispatch_enabled ?? 0))
    await retryTransaction(db, async (tx) => {
      if (nextKind === 'desktop' && curKind !== 'desktop') {
        const tenantRow = await tx.get<{ max_devices_per_user: number }>(
          'SELECT max_devices_per_user FROM tenants WHERE id = $1',
          [store.tenantId],
        )
        const maxDevices = Math.max(0, Number(tenantRow?.max_devices_per_user ?? 1))
        if (maxDevices > 0) {
          const activeCount = await tx.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' AND device_kind IN ('desktop', 'computer_node')",
            [store.tenantId, person.id],
          )
          if (Number(activeCount?.n ?? 0) > maxDevices) {
            throw new HttpError(403, 'device_limit_reached', 'active device quota exceeded')
          }
        }
      }
      await tx.run(
        'UPDATE devices SET device_kind = $1, remote_dispatch_enabled = $2 WHERE tenant_id = $3 AND id = $4',
        [nextKind, nextRemote, store.tenantId, targetId],
      )
    })
    revisionNotifier.notify('device_mode_updated')
    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: 'device.node_mode_updated',
      target: targetId,
      detail: { deviceKind: nextKind, remoteDispatchEnabled: nextRemote === 1 },
    })
    sendJson(ctx.res, 200, { ok: true, deviceId: targetId, deviceKind: nextKind, remoteDispatchEnabled: nextRemote === 1 })
  })

  router.get('/v1/assets/vnc-viewer.js', async (ctx) => {
    ctx.res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    ctx.res.end(VNC_VIEWER_JS)
  })

  router.get('/v1/assets/auth-pages.css', ({ res }) => {
    res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    res.end(AUTH_PAGES_CSS)
  })

  router.get('/v1/assets/vnc-viewer.css', async (ctx) => {
    ctx.res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    ctx.res.end(VNC_VIEWER_CSS)
  })

  router.get(API.computerNodes + '/:id/vnc', async (ctx) => {
    const nodeId = ctx.params['id'] ?? ''
    const requestedApprovalId = ctx.url.searchParams.get('approvalId') ?? undefined
    const ticketParam = ctx.url.searchParams.get('ticket') ?? ''
    const reqCookies = cookies(ctx.req)
    let actor: ApprovalActor | undefined
    let isConsoleAuth = false
    let verifiedTicket: VncLaunchTicketPayload | undefined
    let authViaQueryTicket = false
    const scopedVncCookie = requestedApprovalId !== undefined && requestedApprovalId !== ''
      ? (reqCookies[vncSessionCookieName(requestedApprovalId)] ?? '')
      : ''
    const ticketCandidates: Array<{ value: string; fromQuery: boolean }> = [
      { value: ticketParam, fromQuery: true },
      { value: scopedVncCookie, fromQuery: false },
      { value: reqCookies[VNC_SESSION_COOKIE] ?? '', fromQuery: false },
    ]
    for (const candidate of ticketCandidates) {
      if (candidate.value === '' || actor !== undefined) continue
      const parsedTicket = verifyVncLaunchTicket(config.secret, candidate.value)
      if (
        parsedTicket !== undefined
        && parsedTicket.tenantId === store.tenantId
        && (requestedApprovalId === undefined || parsedTicket.approvalId === requestedApprovalId)
      ) {
        const person = await store.user(parsedTicket.userId)
        if (person !== undefined && person.status === 'active') {
          actor = await resolvePersonApprovalActor(person)
          verifiedTicket = parsedTicket
          authViaQueryTicket = candidate.fromQuery
        }
      }
    }
    if (actor === undefined) {
      const webToken = reqCookies[WEB_COOKIE]
      if (webToken !== undefined && webToken !== '') {
        const sessionCheck = await auth.authenticateWeb(webToken, { touch: true })
        if (sessionCheck.status === 'ok') {
          actor = await resolvePersonApprovalActor(sessionCheck.person)
        }
      }
    }
    if (actor === undefined) {
      const adminResolved = await resolveAdminSessionActor(ctx.req)
      if (adminResolved !== undefined) {
        actor = adminResolved.actor
        isConsoleAuth = true
      }
    }
    if (actor === undefined) {
      if (ticketParam === '' && acceptsHtml(ctx.req)) {
        const returnTo = safeAppReturnTo(ctx.url.pathname + ctx.url.search)
        redirect(ctx.res, `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
        return
      }
      throw new HttpError(401, 'unauthorized')
    }
    const lang = pageLanguage(ctx.req.headers['accept-language'], ctx.url.searchParams.get('lang') ?? reqCookies[LANG_COOKIE])
    const zh = lang === 'zh'
    const denyVnc = (code: string, apiMsg: string, zhTitle: string, enTitle: string, zhMsg: string, enMsg: string): boolean => {
      if (acceptsHtml(ctx.req)) {
        sendHtml(ctx.res, 403, messagePage(lang, zh ? zhTitle : enTitle, zh ? zhMsg : enMsg, host()))
        return true
      }
      throw new HttpError(403, code, apiMsg)
    }
    if (actor.isAuditor === true) {
      denyVnc(
        'auditor_readonly',
        'auditor cannot access takeover VNC',
        '无权打开远程接管会话',
        'Remote takeover access denied',
        '安全审计员仅可只读查看记录，不能打开远程接管会话。',
        'Security auditors have read-only access and cannot open remote takeover sessions.',
      )
      return
    }
    const workspace = await webWorkspaceStore.getWorkspaceByDevice(nodeId) ?? await webWorkspaceStore.getWorkspace(nodeId)
    if (
      workspace === undefined
      || workspace.workspace_kind !== 'virtual_desktop'
      || workspace.status !== 'running'
      || workspace.device_id === null
      || workspace.vnc_internal_endpoint === null
      || workspace.vnc_internal_endpoint === ''
    ) {
      denyVnc(
        'vnc_unavailable',
        'virtual desktop VNC is not active',
        '远程接管暂不可用',
        'Remote takeover unavailable',
        '当前云端虚拟桌面未处于运行状态，暂时无法连接远程接管画面。',
        'This cloud virtual desktop is not running, so remote takeover is currently unavailable.',
      )
      return
    }
    if (verifiedTicket !== undefined && verifiedTicket.deviceId !== workspace.device_id) {
      denyVnc(
        'forbidden',
        'ticket does not match target virtual desktop',
        '无权访问该远程接管会话',
        'Remote takeover access denied',
        '该接管凭证与目标虚拟桌面不匹配，请从工作台重新打开。',
        'This takeover ticket does not match the target virtual desktop. Reopen it from the workbench.',
      )
      return
    }
    const effectiveApprovalId = requestedApprovalId ?? verifiedTicket?.approvalId
    const approval = await approvalStore.findActiveTakeoverForDevice(workspace.device_id, effectiveApprovalId)
    if (approval === undefined || approval.user_id !== workspace.user_id || approval.device_id !== workspace.device_id) {
      denyVnc(
        'forbidden',
        'no active takeover approval for this virtual desktop',
        '接管请求已结束或不存在',
        'Takeover request unavailable',
        '该远程接管请求已结束、超时或不存在，请返回工作台或控制台刷新查看。',
        'This remote takeover request has ended, expired, or does not exist. Return to your workbench or console to refresh.',
      )
      return
    }
    const runTriggeredBy = approval.run_id !== null ? (await automationStore.getRun(approval.run_id))?.triggered_by ?? null : null
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(approval.user_id)
    if (!approvalStore.canAccessTakeoverVnc(approval, subjectAccountKind, runTriggeredBy, actor)) {
      denyVnc(
        'forbidden',
        'not authorized to open takeover VNC',
        '无权访问该远程接管会话',
        'Remote takeover access denied',
        '当前账号无权打开该远程接管会话。',
        'Your account is not permitted to open this remote takeover session.',
      )
      return
    }
    const devRow = await db.get<{ hostname: string | null }>(
      'SELECT hostname FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, workspace.device_id],
    )
    const rawHost = devRow?.hostname ?? ''
    const deviceLabel = rawHost === '' || rawHost.startsWith('workspace-')
      ? (zh ? '云端虚拟桌面' : 'Cloud virtual desktop')
      : rawHost
    const canDecide = approvalStore.canDecideApproval(approval, subjectAccountKind, actor, 'resume')
    const decisionEndpoint = isConsoleAuth
      ? `/admin/api/approvals/${encodeURIComponent(approval.id)}/decision`
      : `/v1/approvals/${encodeURIComponent(approval.id)}/decision`
    if (authViaQueryTicket && verifiedTicket !== undefined) {
      const nowMs = Date.now()
      const expiresAtMs = Number(approval.expires_at)
      const maxAge = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000))
      const sessionCookieValue = signVncLaunchTicket(config.secret, {
        v: 1,
        tenantId: store.tenantId,
        userId: verifiedTicket.userId,
        deviceId: workspace.device_id,
        approvalId: approval.id,
        iat: nowMs,
        exp: expiresAtMs,
      })
      setCookie(ctx.res, vncSessionCookieName(approval.id), sessionCookieValue, {
        secure: secureCookies,
        maxAge,
        path: '/v1/',
        sameSite: 'Strict',
      })
    }
    const html = renderVncTakeoverPage({
      lang,
      deviceId: workspace.device_id,
      deviceLabel,
      approvalId: approval.id,
      reason: approval.reason,
      expiresAtMs: Number(approval.expires_at),
      decisionEndpoint,
      canDecide,
    })
    ctx.res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': buildVncViewerCsp(config.publicUrl),
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    })
    ctx.res.end(html)
  })

  const PERSONAL_SCHEDULES_RESPONSE_MAX_BYTES = 384 * 1024

  router.get(API.schedules, async (ctx) => {
    const { person } = await device(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 200, 1, 200)
    const cursor = decodeTsIdCursor(ctx.url.searchParams.get('cursor'))
    const sourceDeviceId = ctx.url.searchParams.get('sourceDeviceId')?.trim() || undefined
    const [ownRaw, ownedServiceJobs, summary] = await Promise.all([
      automationStore.listPersonalJobsByOwner(person.id, {
        ...(sourceDeviceId !== undefined ? { sourceDeviceId } : {}),
        ...(cursor !== undefined ? { cursor: { updatedAt: cursor.ts, id: cursor.id } } : {}),
        limit: limit + 1,
      }),
      automationStore.listManagedJobsByServiceOwner(person.id),
      automationStore.summarizePersonalJobDevices(person.id),
    ])
    const hasMoreFromDb = ownRaw.length > limit
    const candidateRows = ownRaw.slice(0, limit)
    const schedules: Array<{
      id: string
      name: string
      sourceDeviceId: string | null
      externalScheduleId: string | null
      scheduleKind: ScheduleKind
      scheduleExpr: string
      timeZone: string
      enabled: boolean
      nextRunAt: string | null
      lastRunStatus: string | null
    }> = []
    let usedBytes = 0
    let truncatedByBytes = false
    let lastIncludedRow: (typeof candidateRows)[number] | undefined
    for (const j of candidateRows) {
      const item = {
        id: j.id,
        name: j.name,
        sourceDeviceId: j.source_device_id,
        externalScheduleId: j.external_schedule_id,
        scheduleKind: j.schedule_kind,
        scheduleExpr: j.schedule_expr,
        timeZone: j.time_zone,
        enabled: j.enabled === 1,
        nextRunAt: toSafeIsoString(j.next_run_at),
        lastRunStatus: j.last_run_status,
      }
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
      if (schedules.length > 0 && usedBytes + itemBytes > PERSONAL_SCHEDULES_RESPONSE_MAX_BYTES) {
        truncatedByBytes = true
        break
      }
      schedules.push(item)
      usedBytes += itemBytes
      lastIncludedRow = j
    }
    const hasMore = hasMoreFromDb || truncatedByBytes || schedules.length < candidateRows.length
    const nextCursor = hasMore && lastIncludedRow !== undefined
      ? encodeTsIdCursor(Number(lastIncludedRow.updated_at), lastIncludedRow.id)
      : null
    sendJson(ctx.res, 200, {
      schedules,
      ownedServiceJobs: ownedServiceJobs.map((j) => ({
        id: j.id,
        name: j.name,
        serviceAccountId: j.owner_user_id,
        serviceAccountName: j.serviceAccountName,
        scheduleKind: j.schedule_kind,
        scheduleExpr: j.schedule_expr,
        timeZone: j.time_zone,
        enabled: j.enabled === 1,
        nextRunAt: toSafeIsoString(j.next_run_at),
        lastRunStatus: j.last_run_status,
      })),
      hasMore,
      nextCursor,
      totalCount: summary.totalCount,
      sourceDevices: summary.sourceDevices,
    })
  })

  router.post(API.workspaceEscalate, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    if (orchestratorClient === undefined) {
      throw new HttpError(503, 'orchestrator_not_configured', 'Hosted workspace orchestrator is not configured')
    }
    if (config.orchestrator?.virtualDesktopImage === undefined) {
      throw new HttpError(503, 'virtual_desktop_image_not_configured', 'Virtual desktop is not enabled on this server')
    }
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const targetKind = payload['targetKind'] === 'virtual_desktop' ? 'virtual_desktop' : undefined
    if (targetKind === undefined) {
      throw new HttpError(400, 'invalid_target_kind', 'targetKind must be virtual_desktop')
    }
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
    if (sessionId === '' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(sessionId)) {
      throw new HttpError(400, 'invalid_session_id', 'valid sessionId is required for escalation')
    }
    const reason = typeof payload['reason'] === 'string' ? payload['reason'].trim().slice(0, 1000) : ''
    if (reason === '') {
      throw new HttpError(400, 'invalid_reason', 'reason is required')
    }
    const currentRunId = typeof payload['currentRunId'] === 'string' && payload['currentRunId'].trim() !== ''
      ? payload['currentRunId'].trim()
      : null
    const customResumePrompt = typeof payload['resumePrompt'] === 'string' && payload['resumePrompt'].trim() !== ''
      ? payload['resumePrompt'].trim().slice(0, 3500)
      : ''
    const completionHeader = `The cloud workspace upgrade to the full virtual desktop (Xvfb + Linux GUI + CUA + timed noVNC takeover) is now COMPLETE and active (reason: ${reason}). Do NOT say that switching or upgrading is still in progress.`
    const resumePrompt = customResumePrompt !== ''
      ? `${completionHeader}\n\n${customResumePrompt}`
      : `${completionHeader} If the user requested a task requiring the virtual desktop, proceed directly with it; if the user only asked to start or open the virtual desktop, confirm that the virtual desktop is now ready and ask what they would like to do next.`

    const policy = await composer.effectiveWorkspacePolicy(person)
    if (!policy.autoEscalate || !policy.allowedKinds.includes('virtual_desktop')) {
      throw new HttpError(403, 'workspace_escalation_forbidden', 'Autonomous escalation to virtual desktop is disabled by policy')
    }

    const vdMaxActive = config.orchestrator.virtualDesktopMaxActive
    const now = Date.now()
    const outcome = await runWithWorkspaceQuotaLock(() =>
      retryTransaction(db, async (tx) => {
        const ws = await tx.get<{
          id: string
          user_id: string
          device_id: string | null
          workspace_kind: string
          kind_locked_by_admin: number
          pending_workspace_kind: string | null
          status: string
        }>(
          'SELECT id, user_id, device_id, workspace_kind, kind_locked_by_admin, pending_workspace_kind, status FROM web_workspaces WHERE tenant_id = $1 AND device_id = $2',
          [store.tenantId, deviceId],
        )
        if (ws === undefined || ws.user_id !== person.id) {
          throw new HttpError(403, 'workspace_forbidden', 'escalation must originate from your enrolled managed workspace')
        }
        if (ws.status !== 'running') {
          throw new HttpError(409, 'workspace_not_running', 'Workspace must be running to escalate')
        }
        if (Number(ws.kind_locked_by_admin ?? 0) === 1) {
          throw new HttpError(403, 'workspace_kind_locked', 'Workspace tier is locked by administrator')
        }
        if (ws.pending_workspace_kind !== null) {
          throw new HttpError(409, 'workspace_already_escalating', 'Workspace escalation is already in progress')
        }
        if (ws.workspace_kind === 'virtual_desktop') {
          throw new HttpError(409, 'workspace_already_virtual_desktop', 'Workspace is already running as virtual_desktop')
        }
        if (webProxy.hasActiveVncTunnel(ws.id)) {
          throw new HttpError(409, 'workspace_busy', 'Workspace has an active VNC tunnel')
        }

        let parentRun: {
          id: string
          job_id: string | null
          triggered_by: string | null
          user_id: string
          device_id: string | null
          parent_run_id: string | null
          status: string
          cancelled: number
          gateway_key_sealed: string | null
          im_provider: string | null
          im_chat_id: string | null
          im_account_id: string | null
          im_thread_id: string | null
          im_session_id: string | null
          im_session_version: number | null
          im_reply_handle_json: string | null
          required_labels_json: string
          allowed_models_json: string | null
          default_model: string | null
          allowed_mcp_ids_json: string | null
          allowed_skill_ids_json: string | null
          allowed_kb_space_ids_json: string | null
          kb_preload_files: number
          security_profile: string
          permission_mode: string
          timeout_seconds: number
          archive_kb_space_id: string | null
          archive_kb_prefix: string | null
        } | undefined
        if (currentRunId !== null) {
          parentRun = await tx.get(
            `SELECT id, job_id, triggered_by, user_id, device_id, parent_run_id, status, cancelled, gateway_key_sealed, im_provider, im_chat_id,
                    im_account_id, im_thread_id, im_session_id, im_session_version, im_reply_handle_json,
                    required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
                    allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
                    security_profile, permission_mode, timeout_seconds, archive_kb_space_id, archive_kb_prefix
             FROM task_runs WHERE tenant_id = $1 AND id = $2`,
            [store.tenantId, currentRunId],
          )
          if (parentRun === undefined || parentRun.user_id !== person.id || parentRun.device_id !== deviceId) {
            throw new HttpError(403, 'forbidden', 'currentRunId does not belong to this workspace')
          }
          if (Number(parentRun.cancelled) === 1) {
            throw new HttpError(409, 'run_cancelled', 'currentRunId has already been cancelled')
          }
          if (parentRun.parent_run_id !== null) {
            throw new HttpError(409, 'workspace_escalation_limit_reached', 'A single task chain may escalate at most once')
          }
          if (parentRun.status !== 'leased' && parentRun.status !== 'running') {
            throw new HttpError(409, 'run_not_active', 'currentRunId is not actively running')
          }
        }

        const otherRuns = currentRunId !== null
          ? await tx.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM task_runs
               WHERE tenant_id = $1
                 AND (device_id = $2 OR target_workspace_id = $3)
                 AND id <> $4
                 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
              [store.tenantId, deviceId, ws.id, currentRunId],
            )
          : await tx.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM task_runs
               WHERE tenant_id = $1
                 AND (device_id = $2 OR target_workspace_id = $3)
                 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
              [store.tenantId, deviceId, ws.id],
            )
        if (Number(otherRuns?.n ?? 0) > 0) {
          throw new HttpError(409, 'workspace_busy', 'Workspace has other queued or active runs')
        }

        const pendingApprovals = await tx.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM approval_requests WHERE tenant_id = $1 AND device_id = $2 AND status = 'pending' AND expires_at > $3",
          [store.tenantId, deviceId, now],
        )
        if (Number(pendingApprovals?.n ?? 0) > 0) {
          throw new HttpError(409, 'workspace_busy', 'Workspace has pending approval requests')
        }

        const counts = await webWorkspaceStore.countActiveWorkspacesByKind(tx)
        if (counts.virtualDesktopActive >= vdMaxActive) {
          throw new HttpError(429, 'workspace_tier_quota_exceeded', 'Virtual desktop active concurrency quota reached')
        }

        await tx.run(
          'UPDATE web_workspaces SET pending_workspace_kind = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4',
          ['virtual_desktop', now, store.tenantId, ws.id],
        )
        await tx.run(
          `INSERT INTO session_catalog (tenant_id, user_id, device_id, dsh_session_id, title, workspace_label, preset, turn_count, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL, 1, $6, NULL)
           ON CONFLICT (tenant_id, user_id, device_id, dsh_session_id) DO NOTHING`,
          [store.tenantId, person.id, deviceId, sessionId, 'Escalated session', now],
        )

        const resumeRunId = newId('run')
        await tx.run(
          `INSERT INTO task_runs (
             id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id, target_workspace_id,
             parent_run_id, handed_off_to_run_id, im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id, im_session_version, im_reply_handle_json,
             required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
             allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
             security_profile, permission_mode, timeout_seconds, archive_kb_space_id, archive_kb_prefix,
             gateway_key_sealed, gateway_key_hash, dsh_session_id,
             prompt, status, attempt, max_attempts, queued_at, queue_entered_at
           ) VALUES ($1, $2, $3, 'escalation_resume', $4, $5, NULL, $6, $7, $8, NULL, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, NULL, NULL, $28, $29, 'queued', 0, 1, $30, $30)`,
          [
            resumeRunId,
            store.tenantId,
            parentRun?.job_id ?? null,
            parentRun?.triggered_by ?? person.id,
            person.id,
            deviceId,
            ws.id,
            parentRun?.id ?? null,
            parentRun?.im_provider ?? null,
            parentRun?.im_chat_id ?? null,
            parentRun?.im_account_id ?? null,
            parentRun?.im_thread_id ?? null,
            parentRun?.im_session_id ?? null,
            parentRun?.im_session_version ?? null,
            parentRun?.im_reply_handle_json ?? null,
            parentRun?.required_labels_json ?? '[]',
            parentRun?.allowed_models_json ?? null,
            parentRun?.default_model ?? null,
            parentRun?.allowed_mcp_ids_json ?? null,
            parentRun?.allowed_skill_ids_json ?? null,
            parentRun?.allowed_kb_space_ids_json ?? null,
            parentRun?.kb_preload_files ?? 0,
            parentRun?.security_profile ?? 'strict',
            parentRun?.permission_mode ?? 'workspace-write',
            parentRun?.timeout_seconds ?? 1800,
            parentRun?.archive_kb_space_id ?? null,
            parentRun?.archive_kb_prefix ?? null,
            sessionId,
            resumePrompt,
            now,
          ],
        )

        if (parentRun?.im_session_id !== undefined && parentRun.im_session_id !== null && parentRun.im_session_id !== '') {
          await tx.run(
            'UPDATE im_chat_sessions SET active_run_id = $1, last_run_id = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND active_run_id = $5',
            [resumeRunId, now, store.tenantId, parentRun.im_session_id, parentRun.id],
          )
        }

        if (parentRun !== undefined) {
          const updatedParent = await tx.run(
            `UPDATE task_runs
             SET status = 'handed_off',
                 handed_off_to_run_id = $1,
                 final_reason = 'handed_off_to_virtual_desktop',
                 finished_at = $2,
                 lease_token = NULL,
                 lease_expires_at = NULL
             WHERE tenant_id = $3 AND id = $4 AND status IN ('leased', 'running') AND cancelled = 0`,
            [resumeRunId, now, store.tenantId, parentRun.id],
          )
          if (updatedParent !== 1) {
            throw new HttpError(409, 'run_not_active', 'currentRunId is no longer active for handoff')
          }
          await copyRunInputAttachments(tx, store.tenantId, parentRun.id, resumeRunId, now)
        }

        return {
          workspaceId: ws.id,
          resumeRunId,
          parentRunId: parentRun?.id ?? null,
          parentGatewayKeySealed: parentRun?.gateway_key_sealed ?? null,
          imProvider: parentRun?.im_provider ?? null,
          imChatId: parentRun?.im_chat_id ?? null,
          imAccountId: parentRun?.im_account_id ?? null,
          imThreadId: parentRun?.im_thread_id ?? null,
          imSessionId: parentRun?.im_session_id ?? null,
          imReplyHandleJson: parentRun?.im_reply_handle_json ?? null,
        }
      }),
    )

    if (outcome.parentRunId !== null) {
      await automationStore.finalizeHandedOffParentRun(outcome.parentRunId, outcome.parentGatewayKeySealed).catch(() => undefined)
    }

    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: 'workspace.agent_escalated',
      target: outcome.workspaceId,
      detail: {
        deviceId,
        sessionId,
        currentRunId: currentRunId ?? '',
        resumeRunId: outcome.resumeRunId,
        reason: reason.slice(0, 240),
      },
    })

    void imOutbound.notifyWorkspaceEscalating({
      imProvider: outcome.imProvider,
      imChatId: outcome.imChatId,
      imAccountId: outcome.imAccountId,
      imThreadId: outcome.imThreadId,
      imSessionId: outcome.imSessionId,
      replyHandleJson: outcome.imReplyHandleJson,
      streamKey: `run:${outcome.parentRunId ?? outcome.resumeRunId}`,
    }).catch(() => undefined)

    scheduleEscalationFallback(outcome.workspaceId, outcome.resumeRunId)

    sendJson(ctx.res, 202, {
      status: 'escalating',
      resumeRunId: outcome.resumeRunId,
    })
  })
}
