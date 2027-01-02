import type { AppContext } from '../app-context.ts'
import { decodeTsIdCursor, encodeTsIdCursor, overlayLiveRunUsage, parseBoundedInt, shouldFetchLiveRunUsage, str } from '../app-helpers.ts'
import type { ApprovalActor } from '../approval-store.ts'
import { openArtifactStream } from '../artifacts.ts'
import { isRunnerOnline, isSafeScheduleEpochMs, previewScheduleRunsDetailed, RUNNER_ONLINE_WINDOW_MS } from '../automation-store.ts'
import { DEFAULT_VD_IDLE_DEMOTE_MINUTES, DEFAULT_WEB_MAX_ACTIVE_PER_TENANT } from '../config.ts'
import { leaderLockId } from '../db.ts'
import { attachWorkspaceDeviceSync } from '../device-profiles.ts'
import { HttpError, readJsonObject, type Router, sendJson } from '../http.ts'
import { decodeRunEventCursor, DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES, DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES, DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES, projectRunEvent, projectRunEventsPage } from '../run-events-view.ts'
import { resolveWorkspaceTierSpec, type WebWorkspaceRow, type WebWorkspaceStore } from '../web-workspace-store.ts'
import { API, APPROVAL_REQUEST_KINDS, APPROVAL_REQUEST_STATUSES, type ApprovalRequestKind, type ApprovalRequestStatus, type DecideApprovalRequestInput, SCHEDULE_KINDS, type ScheduleKind, type WebWorkspaceKind, type WebWorkspaceStatus } from '@dsmatrix/protocol'
import { pipeline } from 'node:stream/promises'

export function registerAutomationAdminRoutes(router: Router, app: AppContext): void {
  const { config, db, revisionNotifier, store, knowledgeStore, webWorkspaceStore, orchestratorClient, composer, browserGateway, approvalStore, automationStore, imOutbound, webProxy } = app
  const { adminWithCaps, requireConsoleSession, requireFullRead, requireSystemWrite, assertServiceAccountEmailHeadersCompatible } = app.guards
  const { waitInFlightEscalation, cancelPendingEscalationForWorkspace, deleteWorkspaceCompletely } = app.workspace

  router.get('/admin/api/runners', async (ctx) => {
    await requireFullRead(ctx)
    const now = Date.now()
    const [runners, tokens, depts, activeByRunner] = await Promise.all([
      automationStore.listRunners(),
      automationStore.listRunnerTokens(),
      store.departments(),
      automationStore.listActiveRunCountsByRunner(),
    ])
    const deptById = new Map(depts.map(d => [d.id, d.name]))
    const enrichedRunners = runners.map(r => ({
      ...r,
      labels: JSON.parse(r.labels_json) as string[],
      departmentName: r.department_id !== null ? deptById.get(r.department_id) ?? null : null,
      departmentMissing: r.department_id !== null && r.department_id !== '' && !deptById.has(r.department_id),
      online: isRunnerOnline(r, now),
      activeRuns: activeByRunner.get(r.id) ?? 0,
    }))
    sendJson(ctx.res, 200, {
      publicUrl: config.publicUrl,
      onlineCount: enrichedRunners.filter((r) => r.online).length,
      onlineWindowMs: RUNNER_ONLINE_WINDOW_MS,
      runners: enrichedRunners,
      tokens: tokens.map(t => ({
        ...t,
        labels: JSON.parse(t.labels_json) as string[],
        departmentName: t.department_id !== null ? deptById.get(t.department_id) ?? null : null,
        departmentMissing: t.department_id !== null && t.department_id !== '' && !deptById.has(t.department_id),
      })),
    })
  })

  router.post('/admin/api/runners/tokens', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const created = await automationStore.createRunnerToken({
      name: str(body['name'], 'name'),
      departmentId: typeof body['departmentId'] === 'string' && body['departmentId'].trim() !== '' ? body['departmentId'].trim() : null,
      labels: body['labels'],
      maxUses: typeof body['maxUses'] === 'number' ? body['maxUses'] : null,
      expiresAt: typeof body['expiresAt'] === 'number' ? body['expiresAt'] : null,
      createdBy: me.id,
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'runner.token_created', target: created.record.id, detail: { name: created.record.name, departmentId: created.record.department_id } })
    sendJson(ctx.res, 201, {
      token: created.token,
      record: {
        ...created.record,
        labels: JSON.parse(created.record.labels_json) as string[],
      },
    })
  })

  router.delete('/admin/api/runners/tokens/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    await automationStore.revokeRunnerToken(id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'runner.token_revoked', target: id })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.patch('/admin/api/runners/:id', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const body = await readJsonObject(ctx.req)
    const hasStatus = body['status'] !== undefined
    const hasDepartmentId = Object.prototype.hasOwnProperty.call(body, 'departmentId')
    if (!hasStatus && !hasDepartmentId) {
      throw new HttpError(400, 'invalid_runner_patch', 'status or departmentId is required')
    }
    const runnerId = ctx.params['id'] ?? ''
    let nextDeptId: string | null | undefined
    if (hasDepartmentId) {
      if (!caps.canManageSystem) throw new HttpError(403, 'system_role_required')
      const rawDept = body['departmentId']
      if (rawDept !== null && typeof rawDept !== 'string') {
        throw new HttpError(400, 'invalid_department_id')
      }
      nextDeptId = typeof rawDept === 'string' && rawDept.trim() !== '' ? rawDept.trim() : null
    }
    let nextStatus: 'active' | 'disabled' | 'revoked' | undefined
    if (hasStatus) {
      const status = body['status']
      if (status !== 'active' && status !== 'disabled' && status !== 'revoked') throw new HttpError(400, 'invalid_status')
      if (status === 'revoked') {
        if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'security_role_required')
      } else if (!caps.canManageSystem) {
        throw new HttpError(403, 'system_role_required')
      }
      nextStatus = status
    }
    if (hasDepartmentId && nextStatus === 'revoked') {
      throw new HttpError(400, 'invalid_runner_patch', 'cannot reassign department while revoking runner')
    }
    let updated: Awaited<ReturnType<typeof automationStore.updateRunnerStatus>>
    if (hasDepartmentId && nextStatus !== undefined && nextStatus !== 'revoked') {
      updated = await automationStore.updateRunnerDepartmentAndStatus(runnerId, nextDeptId ?? null, nextStatus, me.id)
    } else if (hasDepartmentId) {
      updated = await automationStore.updateRunnerDepartment(runnerId, nextDeptId ?? null, me.id)
    } else if (nextStatus !== undefined) {
      updated = await automationStore.updateRunnerStatus(runnerId, nextStatus, me.id)
    } else {
      throw new HttpError(400, 'invalid_runner_patch', 'status or departmentId is required')
    }
    sendJson(ctx.res, 200, updated)
  })

  const formatAdminScheduleBase = (j: Awaited<ReturnType<typeof automationStore.listJobs>>[number]) => {
    const isPersonal = j.source_kind === 'personal_synced'
    const safeNextRunAt = j.next_run_at !== null && isSafeScheduleEpochMs(Number(j.next_run_at))
      ? Number(j.next_run_at)
      : null
    const safeLastRunAt = j.last_run_at !== null && isSafeScheduleEpochMs(Number(j.last_run_at))
      ? Number(j.last_run_at)
      : null
    const scheduleVersion = Number(j.schedule_version ?? 1)
    return {
      ...j,
      next_run_at: safeNextRunAt,
      last_run_at: safeLastRunAt,
      schedule_version: scheduleVersion,
      scheduleVersion,
      prompt: isPersonal ? '' : j.prompt,
      promptPrivate: isPersonal,
      enabled: j.enabled === 1,
    }
  }

  const formatAdminRunBase = (
    r: NonNullable<Awaited<ReturnType<typeof automationStore.getRun>>>,
    subjectAccountKind: 'human' | 'service',
  ) => {
    const contentPrivate = subjectAccountKind !== 'service'
    return {
      id: r.id,
      tenant_id: r.tenant_id,
      job_id: r.job_id,
      trigger_kind: r.trigger_kind,
      triggered_by: r.triggered_by,
      user_id: r.user_id,
      runner_id: r.runner_id,
      device_id: r.device_id,
      target_workspace_id: r.target_workspace_id ?? null,
      parent_run_id: r.parent_run_id ?? null,
      handed_off_to_run_id: r.handed_off_to_run_id ?? null,
      parentRunId: r.parent_run_id ?? null,
      handedOffToRunId: r.handed_off_to_run_id ?? null,
      security_profile: r.security_profile,
      permission_mode: r.permission_mode ?? null,
      timeout_seconds: r.timeout_seconds ?? null,
      kb_preload_files: r.kb_preload_files,
      dsh_session_id: r.dsh_session_id,
      status: r.status,
      attempt: r.attempt,
      max_attempts: r.max_attempts,
      exit_code: r.exit_code,
      exit_signal: r.exit_signal,
      timed_out: r.timed_out,
      timedOut: r.timed_out === 1,
      cancelled: r.cancelled === 1,
      final_reason: r.final_reason,
      queued_at: r.queued_at,
      started_at: r.started_at,
      finished_at: r.finished_at,
      input_tokens: r.input_tokens,
      cache_read_tokens: r.cache_read_tokens,
      output_tokens: r.output_tokens,
      cost_micros: r.cost_micros,
      mcp_calls: r.mcp_calls,
      denial_count: r.denial_count,
      prompt: contentPrivate ? null : r.prompt,
      error_summary: contentPrivate ? null : r.error_summary,
      final_reply_text: contentPrivate ? null : (r.final_reply_text ?? null),
      subjectAccountKind,
      contentPrivate,
    }
  }

  let cachedOrchestratorHealth: {
    expiresAt: number
    value: { capabilities?: { driver?: 'docker' | 'kubernetes'; diskQuotaEnforced?: boolean } } | null
  } | undefined

  const getCachedOrchestratorHealth = async () => {
    if (orchestratorClient?.health === undefined) return null
    const now = Date.now()
    if (cachedOrchestratorHealth !== undefined && cachedOrchestratorHealth.expiresAt > now) {
      return cachedOrchestratorHealth.value
    }
    const value = await orchestratorClient.health()
    cachedOrchestratorHealth = { expiresAt: now + 15_000, value }
    return value
  }

  const resolveScheduleTargetDeviceOwnerMismatch = async (
    jobs: ReadonlyArray<Awaited<ReturnType<typeof automationStore.listJobs>>[number]>,
  ): Promise<Map<string, boolean>> => {
    const out = new Map<string, boolean>()
    const deviceIds = [...new Set(jobs.map((j) => j.target_device_id).filter((id): id is string => id !== null && id !== ''))]
    if (deviceIds.length === 0) return out
    const placeholders = deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')
    const devRows = await db.all<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM devices WHERE tenant_id = $1 AND id IN (${placeholders})`,
      [store.tenantId, ...deviceIds],
    )
    const devOwnerById = new Map(devRows.map((d) => [d.id, d.user_id]))
    for (const j of jobs) {
      if (j.target_device_id === null || j.target_device_id === '') {
        out.set(j.id, false)
      } else {
        const ownerId = devOwnerById.get(j.target_device_id)
        out.set(j.id, ownerId === undefined || ownerId !== j.owner_user_id)
      }
    }
    return out
  }

  router.get('/admin/api/schedules', async (ctx) => {
    await requireFullRead(ctx)
    const [jobs, spaces] = await Promise.all([
      automationStore.listJobs(),
      knowledgeStore.listSpacesAdmin(false),
    ])
    const ownerIds = [...new Set(jobs.map(j => j.owner_user_id))]
    const [owners, mismatchByJob] = await Promise.all([
      ownerIds.length > 0 ? store.usersByIds(ownerIds) : Promise.resolve([]),
      resolveScheduleTargetDeviceOwnerMismatch(jobs),
    ])
    const ownerById = new Map(owners.map(u => [u.id, u]))
    const spaceById = new Map(spaces.map(s => [s.id, s]))
    sendJson(ctx.res, 200, jobs.map(j => ({
      ...formatAdminScheduleBase(j),
      targetDeviceOwnerMismatch: mismatchByJob.get(j.id) ?? false,
      ownerName: ownerById.get(j.owner_user_id)?.name ?? j.owner_user_id,
      archiveKbSpaceName: j.archive_kb_space_id !== null ? spaceById.get(j.archive_kb_space_id)?.name ?? null : null,
      runnerLabels: JSON.parse(j.runner_labels_json) as string[],
      allowedModels: j.allowed_models_json !== null ? JSON.parse(j.allowed_models_json) as string[] : null,
      allowedMcpIds: JSON.parse(j.allowed_mcp_ids_json) as string[],
      allowedSkillIds: j.allowed_skill_ids_json !== null ? JSON.parse(j.allowed_skill_ids_json) as string[] : null,
      allowedKbSpaceIds: JSON.parse(j.allowed_kb_space_ids_json) as string[],
      kbPreloadFiles: j.kb_preload_files === 1,
    })))
  })

  router.post('/admin/api/schedules', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const saved = await automationStore.saveJob(undefined, body, me.id, me.person, (owner, allowedMcps) => assertServiceAccountEmailHeadersCompatible(owner, allowedMcps))
    const mismatchByJob = await resolveScheduleTargetDeviceOwnerMismatch([saved])
    sendJson(ctx.res, 201, {
      ...formatAdminScheduleBase(saved),
      targetDeviceOwnerMismatch: mismatchByJob.get(saved.id) ?? false,
    })
  })

  router.put('/admin/api/schedules/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const saved = await automationStore.saveJob(ctx.params['id'] ?? '', body, me.id, me.person, (owner, allowedMcps) => assertServiceAccountEmailHeadersCompatible(owner, allowedMcps))
    const mismatchByJob = await resolveScheduleTargetDeviceOwnerMismatch([saved])
    sendJson(ctx.res, 200, {
      ...formatAdminScheduleBase(saved),
      targetDeviceOwnerMismatch: mismatchByJob.get(saved.id) ?? false,
    })
  })

  router.delete('/admin/api/schedules/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    await automationStore.deleteJob(ctx.params['id'] ?? '', me.id)
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/schedules/preview', async (ctx) => {
    await requireFullRead(ctx)
    const body = await readJsonObject(ctx.req)
    const scheduleKindRaw = typeof body['scheduleKind'] === 'string' ? body['scheduleKind'].trim() : 'cron'
    const scheduleExpr = typeof body['scheduleExpr'] === 'string' ? body['scheduleExpr'].trim() : ''
    const timeZone = typeof body['timeZone'] === 'string' && body['timeZone'].trim() !== '' ? body['timeZone'].trim() : 'Asia/Shanghai'
    const ownerUserId = typeof body['ownerUserId'] === 'string' && body['ownerUserId'].trim() !== '' ? body['ownerUserId'].trim() : null
    const runnerLabels = Array.isArray(body['runnerLabels'])
      ? body['runnerLabels'].filter((v): v is string => typeof v === 'string').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : []
    const archiveKbSpaceId = typeof body['archiveKbSpaceId'] === 'string' && body['archiveKbSpaceId'].trim() !== '' ? body['archiveKbSpaceId'].trim() : null
    const archiveKbPrefix = typeof body['archiveKbPrefix'] === 'string' && body['archiveKbPrefix'].trim() !== '' ? body['archiveKbPrefix'].trim() : null

    let valid = false
    let error: string | undefined
    let nextRuns: number[] = []
    let noFutureRunReason: string | undefined
    if ((SCHEDULE_KINDS as readonly string[]).includes(scheduleKindRaw) && scheduleExpr !== '') {
      try {
        const preview = previewScheduleRunsDetailed(scheduleKindRaw as ScheduleKind, scheduleExpr, timeZone, 3)
        nextRuns = preview.runs
        noFutureRunReason = preview.noFutureRunReason
        valid = true
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
    } else if (scheduleExpr !== '') {
      error = 'invalid_schedule_kind'
    }

    let dispatch = undefined
    let archivePermissionOk: boolean | undefined
    if (ownerUserId !== null) {
      const owner = await store.user(ownerUserId)
      if (owner !== undefined) {
        dispatch = await automationStore.diagnoseRunnerDispatch({
          ownerDeptId: owner.department_id,
          ownerStatus: owner.status,
          requiredLabels: runnerLabels,
        })
        if (archiveKbSpaceId !== null) {
          archivePermissionOk = await automationStore.checkArchiveMaintainPermission(owner, archiveKbSpaceId, archiveKbPrefix)
        }
      }
    }

    sendJson(ctx.res, 200, {
      valid,
      ...(error !== undefined ? { error } : {}),
      nextRuns,
      ...(noFutureRunReason !== undefined ? { noFutureRunReason } : {}),
      ...(dispatch !== undefined ? { dispatch } : {}),
      ...(archivePermissionOk !== undefined ? { archivePermissionOk } : {}),
    })
  })

  router.post('/admin/api/schedules/:id/trigger', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const job = await automationStore.getJob(ctx.params['id'] ?? '')
    if (job === undefined) throw new HttpError(404, 'schedule_not_found')
    if (job.source_kind === 'personal_synced') {
      throw new HttpError(400, 'personal_schedule_not_triggerable', 'personal_synced schedules run on the member device and cannot be manually triggered from the console')
    }
    const owner = await store.user(job.owner_user_id)
    if (owner === undefined || owner.status !== 'active') {
      throw new HttpError(400, 'service_account_disabled', 'owner account is disabled or missing')
    }
    const run = await automationStore.enqueueRunForJob(job, 'manual', me.id)
    const diagByRun = await automationStore.diagnoseQueuedRuns([run])
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'run.triggered', target: run.id, detail: { jobId: job.id } })
    sendJson(ctx.res, 201, {
      ...formatAdminRunBase(run, owner.account_kind === 'service' ? 'service' : 'human'),
      queueDiagnostic: diagByRun.get(run.id) ?? null,
    })
  })

  router.post('/admin/api/schedules/:id/disable-personal', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (!caps.canManageSystem && !caps.canManageSecurity) {
      throw new HttpError(403, 'forbidden')
    }
    const updated = await automationStore.requestDisablePersonalSchedule(ctx.params['id'] ?? '', me.id)
    sendJson(ctx.res, 200, formatAdminScheduleBase(updated))
  })

  router.get('/admin/api/workspaces', async (ctx) => {
    await requireFullRead(ctx)
    const rawStatus = ctx.url.searchParams.get('status') ?? undefined
    const status = rawStatus === 'starting' || rawStatus === 'running' || rawStatus === 'sleeping' || rawStatus === 'error'
      ? rawStatus as WebWorkspaceStatus
      : undefined
    const userId = ctx.url.searchParams.get('userId')?.trim() || undefined
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 500)
    const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 100_000)
    const [workspaces, total, orchestratorHealth, counts] = await Promise.all([
      webWorkspaceStore.listWorkspaces({
        ...(status !== undefined ? { status } : {}),
        ...(userId !== undefined ? { userId } : {}),
        limit,
        offset,
      }),
      webWorkspaceStore.countWorkspaces({
        ...(status !== undefined ? { status } : {}),
        ...(userId !== undefined ? { userId } : {}),
      }),
      getCachedOrchestratorHealth(),
      webWorkspaceStore.countActiveWorkspacesByKind(),
    ])
    const enrichedWorkspaces = await attachWorkspaceDeviceSync(db, store, composer, workspaces)
    sendJson(ctx.res, 200, {
      publicUrl: config.publicUrl,
      workspaces: enrichedWorkspaces,
      total,
      limit,
      offset,
      hasMore: offset + enrichedWorkspaces.length < total,
      orchestratorConfigured: orchestratorClient !== undefined,
      virtualDesktopConfigured: config.orchestrator?.virtualDesktopImage !== undefined,
      browserPoolConfigured: browserGateway.isConfigured(),
      orchestratorDriver: orchestratorHealth?.capabilities?.driver ?? null,
      diskQuotaEnforced: orchestratorHealth?.capabilities?.diskQuotaEnforced ?? null,
      vdIdleDemoteMinutes: config.orchestrator?.vdIdleDemoteMinutes ?? DEFAULT_VD_IDLE_DEMOTE_MINUTES,
      tierSummary: {
        webActive: counts.webActive,
        virtualDesktopActive: counts.virtualDesktopActive,
        virtualDesktopMaxActive: config.orchestrator?.virtualDesktopMaxActive ?? 5,
        totalActive: counts.totalActive,
        totalMaxActive: config.orchestrator?.maxActivePerTenant ?? DEFAULT_WEB_MAX_ACTIVE_PER_TENANT,
      },
    })
  })

  const mutateWorkspaceTierOrLock = async (
    wsId: string,
    opts: { nextKind?: WebWorkspaceKind; nextLock?: boolean },
  ): Promise<WebWorkspaceRow> => {
    const applyPatch = async (): Promise<WebWorkspaceRow> => webProxy.runSerializedForWorkspace(wsId, async () => {
      const latest = await webWorkspaceStore.getWorkspace(wsId)
      if (latest === undefined) throw new HttpError(404, 'workspace_not_found')
      if (latest.pending_workspace_kind !== null && (opts.nextLock === true || opts.nextKind !== undefined)) {
        await cancelPendingEscalationForWorkspace(latest.id, 'Cancelled by administrator workspace tier update')
      }
      if (opts.nextKind !== undefined && latest.workspace_kind !== opts.nextKind && latest.status !== 'sleeping') {
        await webProxy.sleepWorkspaceWithinLock(latest)
      }
      const patch: Parameters<WebWorkspaceStore['updateWorkspace']>[1] = {
        ...(opts.nextKind !== undefined
          ? {
              workspaceKind: opts.nextKind,
              memoryLimitBytes: resolveWorkspaceTierSpec(config, opts.nextKind).memoryLimitBytes,
              lastGuiActiveAt: null,
              vncInternalEndpoint: null,
            }
          : {}),
        ...(opts.nextLock !== undefined ? { kindLockedByAdmin: opts.nextLock } : {}),
      }
      return (await webWorkspaceStore.updateWorkspace(latest.id, patch)) ?? latest
    })
    let updated!: WebWorkspaceRow
    if (db.withBlockingLock !== undefined) {
      await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${wsId}`), async () => {
        updated = await applyPatch()
      })
    } else {
      await waitInFlightEscalation(wsId)
      updated = await applyPatch()
    }
    return updated
  }

  router.post('/admin/api/workspaces', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const userId = typeof body['userId'] === 'string' ? body['userId'].trim() : ''
    const kindRaw: WebWorkspaceKind = body['workspaceKind'] === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    if (userId === '') throw new HttpError(400, 'invalid_user_id')
    const targetUser = await store.user(userId)
    if (targetUser === undefined || targetUser.status !== 'active' || targetUser.account_kind !== 'human') {
      throw new HttpError(400, 'workspace_owner_inactive', 'workspace must bind to an active human member')
    }
    if (kindRaw === 'virtual_desktop' && config.orchestrator !== undefined && config.orchestrator.virtualDesktopImage === undefined) {
      throw new HttpError(400, 'virtual_desktop_image_not_configured', 'DSMATRIX_VIRTUAL_DESKTOP_IMAGE is not configured')
    }
    const tierSpec = resolveWorkspaceTierSpec(config, kindRaw)
    const existing = await webWorkspaceStore.getWorkspaceByUser(userId)
    let ws = existing
    if (ws === undefined) {
      ws = await webWorkspaceStore.getOrCreateWorkspace(userId, {
        diskQuotaBytes: tierSpec.diskQuotaBytes,
        memoryLimitBytes: tierSpec.memoryLimitBytes,
        workspaceKind: kindRaw,
      })
    } else if (ws.workspace_kind !== kindRaw || ws.pending_workspace_kind !== null) {
      ws = await mutateWorkspaceTierOrLock(ws.id, { nextKind: kindRaw })
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'workspace.configured',
      target: ws.id,
      detail: { userId, workspaceKind: kindRaw },
    })
    sendJson(ctx.res, existing === undefined ? 201 : 200, webWorkspaceStore.formatWorkspace(ws, { name: targetUser.name, email: targetUser.email }))
  })

  router.patch('/admin/api/workspaces/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const body = await readJsonObject(ctx.req)
    const hasKind = body['workspaceKind'] !== undefined
    const hasLock = body['kindLockedByAdmin'] !== undefined
    if (!hasKind && !hasLock) {
      throw new HttpError(400, 'invalid_workspace_patch', 'workspaceKind or kindLockedByAdmin is required')
    }
    let nextKind: WebWorkspaceKind | undefined
    if (hasKind) {
      if (body['workspaceKind'] !== 'web' && body['workspaceKind'] !== 'virtual_desktop') {
        throw new HttpError(400, 'invalid_workspace_kind', 'workspaceKind must be web or virtual_desktop')
      }
      nextKind = body['workspaceKind']
      if (nextKind === 'virtual_desktop' && config.orchestrator !== undefined && config.orchestrator.virtualDesktopImage === undefined) {
        throw new HttpError(400, 'virtual_desktop_image_not_configured', 'DSMATRIX_VIRTUAL_DESKTOP_IMAGE is not configured')
      }
    }
    let nextLock: boolean | undefined
    if (hasLock) {
      if (typeof body['kindLockedByAdmin'] !== 'boolean') {
        throw new HttpError(400, 'invalid_workspace_lock', 'kindLockedByAdmin must be a boolean')
      }
      nextLock = body['kindLockedByAdmin']
    }
    const updated = await mutateWorkspaceTierOrLock(ws.id, {
      ...(nextKind !== undefined ? { nextKind } : {}),
      ...(nextLock !== undefined ? { nextLock } : {}),
    })
    if (nextKind !== undefined) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'workspace.configured',
        target: ws.id,
        detail: { userId: ws.user_id, workspaceKind: nextKind },
      })
    }
    if (nextLock !== undefined) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'workspace.lock_updated',
        target: ws.id,
        detail: { userId: ws.user_id, kindLockedByAdmin: nextLock },
      })
      void revisionNotifier.notify('workspace_lock_updated')
    }
    sendJson(ctx.res, 200, webWorkspaceStore.formatWorkspace(updated))
  })

  router.post('/admin/api/workspaces/:id/wake', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    if (orchestratorClient === undefined) throw new HttpError(503, 'orchestrator_not_configured')
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const owner = await store.user(ws.user_id)
    if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
      throw new HttpError(400, 'workspace_owner_inactive')
    }
    const updated = await webProxy.ensureWorkspaceRunning(ws, { forceVerify: true })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'workspace.woken', target: ws.id, detail: { userId: ws.user_id } })
    sendJson(ctx.res, 200, updated !== undefined ? webWorkspaceStore.formatWorkspace(updated) : webWorkspaceStore.formatWorkspace(ws))
  })

  router.post('/admin/api/workspaces/:id/sleep', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (!caps.canManageSystem && !caps.canManageSecurity) {
      throw new HttpError(403, 'forbidden')
    }
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const runSleep = async (): Promise<WebWorkspaceRow | undefined> => webProxy.runSerializedForWorkspace(ws.id, async () => {
      const latest = await webWorkspaceStore.getWorkspace(ws.id)
      if (latest === undefined) throw new HttpError(404, 'workspace_not_found')
      if (latest.pending_workspace_kind !== null) {
        await cancelPendingEscalationForWorkspace(latest.id, 'Cancelled by administrator workspace sleep')
      }
      return webProxy.sleepWorkspaceWithinLock(latest)
    })
    let updated: WebWorkspaceRow | undefined
    if (db.withBlockingLock !== undefined) {
      await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${ws.id}`), async () => {
        updated = await runSleep()
      })
    } else {
      await waitInFlightEscalation(ws.id)
      updated = await runSleep()
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'workspace.slept', target: ws.id, detail: { userId: ws.user_id } })
    sendJson(ctx.res, 200, updated !== undefined ? webWorkspaceStore.formatWorkspace(updated) : webWorkspaceStore.formatWorkspace(ws))
  })

  router.delete('/admin/api/workspaces/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const removeVolume = ctx.url.searchParams.get('removeVolume') !== '0'
    await deleteWorkspaceCompletely(ws, {
      removeVolume,
      reason: 'workspace_removed',
      actorType: 'admin',
      actorId: me.id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/runs', async (ctx) => {
    await requireFullRead(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const rawCursor = ctx.url.searchParams.get('cursor')
    const cursor = decodeTsIdCursor(rawCursor)
    const paginated = ctx.url.searchParams.get('paginated') === '1' || (rawCursor !== null && rawCursor.trim() !== '')
    const rawRuns = await automationStore.listRuns({
      status: ctx.url.searchParams.get('status') ?? undefined,
      jobId: ctx.url.searchParams.get('jobId') ?? undefined,
      userId: ctx.url.searchParams.get('userId') ?? undefined,
      runnerId: ctx.url.searchParams.get('runnerId') ?? undefined,
      deniedOnly: ctx.url.searchParams.get('deniedOnly') === '1',
      ...(cursor !== undefined ? { cursor: { queuedAt: cursor.ts, id: cursor.id } } : {}),
      limit: limit + 1,
    })
    const hasMore = rawRuns.length > limit
    const runs = rawRuns.slice(0, limit)
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined
    const nextCursor = hasMore && last !== undefined
      ? encodeTsIdCursor(Number(last.queued_at), last.id)
      : null
    const deviceIds = [...new Set(runs.map((r) => r.device_id).filter((v): v is string => v !== null))]
    const [jobs, runners, accounts, deviceRows, queueDiagByRun] = await Promise.all([
      automationStore.listJobs(),
      automationStore.listRunners(),
      store.usersByIds([...new Set(runs.map(r => r.user_id))]),
      deviceIds.length > 0
        ? db.all<{ id: string; hostname: string | null }>(
            `SELECT id, hostname FROM devices WHERE tenant_id = $1 AND id IN (${deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [store.tenantId, ...deviceIds],
          )
        : Promise.resolve([]),
      automationStore.diagnoseQueuedRuns(runs),
    ])
    const jobById = new Map(jobs.map(j => [j.id, j.name]))
    const runnerById = new Map(runners.map(r => [r.id, r.name]))
    const userById = new Map(accounts.map(u => [u.id, u.name]))
    const accountKindById = new Map(accounts.map(u => [u.id, u.account_kind === 'service' ? 'service' as const : 'human' as const]))
    const deviceById = new Map(deviceRows.map(d => [d.id, d.hostname ?? d.id]))
    const mapped = runs.map(r => {
      const subjectAccountKind = accountKindById.get(r.user_id) ?? 'human'
      return {
        ...formatAdminRunBase(r, subjectAccountKind),
        jobName: r.job_id !== null ? jobById.get(r.job_id) ?? r.job_id : null,
        runnerName: r.runner_id !== null ? runnerById.get(r.runner_id) ?? r.runner_id : null,
        deviceName: r.device_id !== null ? deviceById.get(r.device_id) ?? r.device_id : null,
        userName: userById.get(r.user_id) ?? r.user_id,
        kbPreloadFiles: r.kb_preload_files === 1,
        queueDiagnostic: queueDiagByRun.get(r.id) ?? null,
      }
    })
    ctx.res.setHeader('x-has-more', hasMore ? '1' : '0')
    if (nextCursor !== null) ctx.res.setHeader('x-next-cursor', nextCursor)
    if (paginated) {
      sendJson(ctx.res, 200, { runs: mapped, hasMore, nextCursor })
      return
    }
    sendJson(ctx.res, 200, mapped)
  })

  router.get('/admin/api/runs/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(id)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const eventOrder: 'asc' | 'desc' = (ctx.url.searchParams.get('eventOrder') ?? ctx.url.searchParams.get('order')) === 'desc' ? 'desc' : 'asc'
    const eventLimit = parseBoundedInt(
      ctx.url.searchParams.get('eventLimit') ?? ctx.url.searchParams.get('limit'),
      200,
      1,
      500,
    )
    const eventCursor = decodeRunEventCursor(ctx.url.searchParams.get('eventCursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const [user, job, runner, devRow, queueDiagByRun] = await Promise.all([
      store.user(run.user_id),
      run.job_id !== null ? automationStore.getJob(run.job_id) : Promise.resolve(undefined),
      run.runner_id !== null ? automationStore.getRunner(run.runner_id) : Promise.resolve(undefined),
      run.device_id !== null
        ? db.get<{ hostname: string | null }>('SELECT hostname FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, run.device_id])
        : Promise.resolve(undefined),
      automationStore.diagnoseQueuedRuns([run]),
    ])
    const queueDiagnostic = queueDiagByRun.get(run.id) ?? null
    const subjectAccountKind: 'human' | 'service' = user?.account_kind === 'service' ? 'service' : 'human'
    const isPrivateMemberRun = subjectAccountKind !== 'service'
    const liveUsagePromise = shouldFetchLiveRunUsage(run)
      ? automationStore.summarizeRunUsage(run.id)
      : Promise.resolve(undefined)
    if (isPrivateMemberRun) {
      const [artifactCountRow, rawApprovals, liveUsage] = await Promise.all([
        db.get<{ n: number }>('SELECT COUNT(*) AS n FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2', [store.tenantId, id]),
        approvalStore.listApprovals({ runId: id, adminScopeForUserId: me.id, limit: 50 }),
        liveUsagePromise,
      ])
      const approvals = await approvalStore.attachActorCapabilities(rawApprovals, actor)
      sendJson(ctx.res, 200, {
        run: {
          ...overlayLiveRunUsage(formatAdminRunBase(run, subjectAccountKind), liveUsage),
          userName: user?.name ?? run.user_id,
          jobName: job?.name ?? null,
          runnerName: runner?.name ?? null,
          deviceName: run.device_id !== null ? (devRow?.hostname ?? run.device_id) : null,
          queueDiagnostic,
        },
        events: [],
        eventsMeta: {
          totalCount: 0,
          returnedCount: 0,
          truncatedCount: 0,
          hasMore: false,
          nextCursor: null,
          order: eventOrder,
          truncatedByBytes: false,
        },
        artifacts: [],
        artifactCount: Number(artifactCountRow?.n ?? 0),
        approvals,
      })
      return
    }
    const [rawEvents, totalEventCount, artifacts, rawApprovals, liveUsage] = await Promise.all([
      automationStore.listRunEvents(id, {
        ...(channel !== undefined ? { channel } : {}),
        order: eventOrder,
        ...(eventCursor !== undefined ? { cursor: eventCursor } : {}),
        limit: eventLimit + 1,
      }),
      automationStore.countRunEvents(id, channel),
      automationStore.listRunArtifacts(id),
      approvalStore.listApprovals({ runId: id, adminScopeForUserId: me.id, limit: 50 }),
      liveUsagePromise,
    ])
    const { events, eventsMeta } = projectRunEventsPage(rawEvents, {
      limit: eventLimit,
      totalCount: totalEventCount,
      order: eventOrder,
      maxBytes: DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    const approvals = await approvalStore.attachActorCapabilities(rawApprovals, actor)
    sendJson(ctx.res, 200, {
      run: {
        ...overlayLiveRunUsage(formatAdminRunBase(run, subjectAccountKind), liveUsage),
        userName: user?.name ?? run.user_id,
        jobName: job?.name ?? null,
        runnerName: runner?.name ?? null,
        deviceName: run.device_id !== null ? (devRow?.hostname ?? run.device_id) : null,
        queueDiagnostic,
      },
      events,
      eventsMeta,
      artifacts: artifacts.map(a => ({
        ...a,
        sizeBytes: Number(a.size_bytes),
        downloadUrl: API.artifacts + '/' + encodeURIComponent(a.id),
      })),
      artifactCount: artifacts.length,
      approvals,
    })
  })

  router.get('/admin/api/runs/:id/events', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(id)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const user = await store.user(run.user_id)
    const subjectAccountKind: 'human' | 'service' = user?.account_kind === 'service' ? 'service' : 'human'
    const order: 'asc' | 'desc' = ctx.url.searchParams.get('order') === 'desc' ? 'desc' : 'asc'
    if (subjectAccountKind !== 'service') {
      sendJson(ctx.res, 200, {
        events: [],
        eventsMeta: {
          totalCount: 0,
          returnedCount: 0,
          truncatedCount: 0,
          hasMore: false,
          nextCursor: null,
          order,
          truncatedByBytes: false,
        },
      })
      return
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 200, 1, 500)
    const cursor = decodeRunEventCursor(ctx.url.searchParams.get('cursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const [rawEvents, totalEventCount] = await Promise.all([
      automationStore.listRunEvents(id, {
        ...(channel !== undefined ? { channel } : {}),
        order,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: limit + 1,
      }),
      automationStore.countRunEvents(id, channel),
    ])
    const page = projectRunEventsPage(rawEvents, {
      limit,
      totalCount: totalEventCount,
      order,
      maxBytes: DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    sendJson(ctx.res, 200, page)
  })

  router.get('/admin/api/runs/:id/events/:eventId', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const eventId = ctx.params['eventId'] ?? ''
    const run = await automationStore.getRun(id)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const user = await store.user(run.user_id)
    const subjectAccountKind: 'human' | 'service' = user?.account_kind === 'service' ? 'service' : 'human'
    if (subjectAccountKind !== 'service') {
      throw new HttpError(403, 'member_content_private', 'member task events are private to the owning member')
    }
    const row = await automationStore.getRunEventById(id, eventId)
    if (row === undefined) throw new HttpError(404, 'event_not_found')
    sendJson(ctx.res, 200, { event: projectRunEvent(row, { includePayload: true }) })
  })

  router.post('/admin/api/runs/:id/cancel', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'security_role_required')
    const body = await readJsonObject(ctx.req).catch(() => ({} as Record<string, unknown>))
    const reason = typeof body['reason'] === 'string' && body['reason'].trim() !== '' ? body['reason'].trim().slice(0, 200) : 'admin_cancelled'
    const cancelled = await automationStore.cancelRun(ctx.params['id'] ?? '', me.id, reason)
    const owner = await store.user(cancelled.user_id)
    const subjectAccountKind: 'human' | 'service' = owner?.account_kind === 'service' ? 'service' : 'human'
    sendJson(ctx.res, 200, formatAdminRunBase(cancelled, subjectAccountKind))
  })

  router.get('/admin/api/approvals', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const rawStatus = ctx.url.searchParams.get('status') ?? undefined
    const status = rawStatus !== undefined && (APPROVAL_REQUEST_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus as ApprovalRequestStatus
      : undefined
    const rawKind = ctx.url.searchParams.get('kind') ?? undefined
    const kind = rawKind !== undefined && (APPROVAL_REQUEST_KINDS as readonly string[]).includes(rawKind)
      ? rawKind as ApprovalRequestKind
      : undefined
    const rawSort = ctx.url.searchParams.get('sort')
    const sort: 'expires_asc' | 'created_desc' = rawSort === 'expires_asc' || rawSort === 'created_desc'
      ? rawSort
      : (status === 'pending' ? 'expires_asc' : 'created_desc')
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const cursor = decodeTsIdCursor(ctx.url.searchParams.get('cursor'))
    const rawApprovals = await approvalStore.listApprovals({
      adminScopeForUserId: me.id,
      ...(status !== undefined ? { status } : {}),
      ...(kind !== undefined ? { kind } : {}),
      sort,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: limit + 1,
    })
    const hasMore = rawApprovals.length > limit
    const pageRows = rawApprovals.slice(0, limit)
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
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

  router.get('/admin/api/approvals/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.isApprovalVisibleToAdmin(row, subjectAccountKind, actor)) {
      throw new HttpError(403, 'member_content_private', 'member task approvals are private to the owning member')
    }
    const item = await approvalStore.getApproval(id)
    if (item === undefined) throw new HttpError(404, 'approval_not_found')
    const [enriched] = await approvalStore.attachActorCapabilities([item], actor)
    sendJson(ctx.res, 200, enriched)
  })

  router.get('/admin/api/approvals/:id/screenshot', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const row = await approvalStore.getApprovalRow(ctx.params['id'] ?? '')
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.canViewApprovalScreenshot(row, subjectAccountKind, actor)) {
      if (subjectAccountKind === 'human') {
        throw new HttpError(403, 'member_content_private', 'member desktop screenshots are private to the owning member')
      }
      throw new HttpError(403, 'kb_forbidden', 'security administrators cannot view desktop screenshots')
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

  router.post('/admin/api/approvals/:id/decision', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    if (me.role === 'auditor') throw new HttpError(403, 'auditor_readonly', 'auditor cannot decide approvals')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'forbidden')
    const body = await readJsonObject(ctx.req)
    const input: DecideApprovalRequestInput = {
      action: String(body['action'] ?? '') as DecideApprovalRequestInput['action'],
      ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
      ...(Array.isArray(body['answers']) ? { answers: body['answers'] as DecideApprovalRequestInput['answers'] } : {}),
    }
    const decided = await approvalStore.decideApproval(
      ctx.params['id'] ?? '',
      {
        userId: me.id,
        isAdmin: true,
        isAuditor: false,
        canManageSystem: caps.canManageSystem,
        canManageSecurity: caps.canManageSecurity,
      },
      input,
    )
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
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
}
