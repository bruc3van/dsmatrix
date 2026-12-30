import type { AppContext } from '../app-context.ts'
import { overlayLiveRunUsage, parseBoundedInt, shouldFetchLiveRunUsage } from '../app-helpers.ts'
import { openArtifactStream, putArtifactBlobFromStream } from '../artifacts.ts'
import { getRunInputAttachment } from '../im/inbound-attachments.ts'
import { pipeline } from 'node:stream/promises'
import { DEFAULT_WEB_MAX_ACTIVE_PER_TENANT } from '../config.ts'
import { bearer, cookies, HttpError, type Router, sendJson } from '../http.ts'
import { decodeRunEventCursor, DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES, DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES, DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES, projectRunEvent, projectRunEventsPage } from '../run-events-view.ts'
import type { User } from '../store.ts'
import { WEB_COOKIE } from '../web-proxy.ts'
import { resolveWorkspaceTierSpec } from '../web-workspace-store.ts'
import { API, DEVICE_ID_HEADER, type MemberWorkspaceSummary, ON_DEMAND_CLOUD_WORKSPACE_NODE_ID, PROTOCOL_VERSION, RUNNER_LEASE_HEADER, type RunnerCompleteRequest, type RunnerEventInput, type TaskRunPermissionMode, type WebWorkspaceKind } from '@dsmatrix/protocol'

export function registerMemberRunsRoutes(router: Router, app: AppContext): void {
  const { config, db, store, auth, webWorkspaceStore, orchestratorClient, composer, browserGateway, approvalStore, automationStore, webProxy, resolvePersonApprovalActor } = app
  const { device, deviceStream } = app.guards
  const { clearEscalationTimer, executeEscalationSwap } = app.workspace

  const formatMemberRunBase = (
    r: NonNullable<Awaited<ReturnType<typeof automationStore.getRun>>>,
    protocol = PROTOCOL_VERSION,
  ) => {
    const legacy = protocol < 18
    const mappedStatus = legacy && r.status === 'handed_off' ? 'cancelled' : r.status
    const mappedTrigger = legacy && r.trigger_kind === 'escalation_resume' ? 'remote' : r.trigger_kind
    const mappedError = legacy && r.status === 'handed_off' && (r.error_summary === null || r.error_summary === '')
      ? 'handed_off_to_virtual_desktop'
      : r.error_summary
    return {
      ...r,
      status: mappedStatus,
      trigger_kind: mappedTrigger,
      error_summary: mappedError,
      parentRunId: r.parent_run_id ?? null,
      handedOffToRunId: r.handed_off_to_run_id ?? null,
      gateway_key_sealed: undefined,
      gateway_key_hash: undefined,
      lease_token: undefined,
    }
  }

  const MAX_MEMBER_RUN_LIST_PROMPT_CHARS = 512

  const MAX_MEMBER_RUN_LIST_ERROR_CHARS = 512

  const MAX_MEMBER_RUNS_LIST_BYTES = 768 * 1024

  const parseRunListCursor = (raw: string | null): { queuedAt: number; id: string } | undefined => {
    if (raw === null || raw.trim() === '') return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8'))
    } catch (_badCursor) {
      // Malformed cursor query parameter is rejected cleanly.
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor')
    }
    const rec = parsed as Record<string, unknown>
    if (typeof rec['q'] !== 'number' || !Number.isSafeInteger(rec['q']) || rec['q'] < 0 || typeof rec['i'] !== 'string' || rec['i'].trim() === '') {
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor')
    }
    return { queuedAt: rec['q'], id: rec['i'].trim() }
  }

  const encodeRunListCursor = (row: { queued_at: number; id: string }): string =>
    Buffer.from(JSON.stringify({ q: Number(row.queued_at), i: row.id }), 'utf8').toString('base64url')

  const formatMemberRunListItem = (
    r: NonNullable<Awaited<ReturnType<typeof automationStore.getRun>>>,
    protocol = PROTOCOL_VERSION,
  ) => {
    const legacy = protocol < 18
    const mappedStatus = legacy && r.status === 'handed_off' ? 'cancelled' : r.status
    const mappedTrigger = legacy && r.trigger_kind === 'escalation_resume' ? 'remote' : r.trigger_kind
    const rawError = legacy && r.status === 'handed_off' && (r.error_summary === null || r.error_summary === '')
      ? 'handed_off_to_virtual_desktop'
      : r.error_summary
    const promptTruncated = r.prompt.length > MAX_MEMBER_RUN_LIST_PROMPT_CHARS
    const promptPreview = promptTruncated ? r.prompt.slice(0, MAX_MEMBER_RUN_LIST_PROMPT_CHARS) : r.prompt
    const errorPreview = rawError !== null && rawError.length > MAX_MEMBER_RUN_LIST_ERROR_CHARS
      ? rawError.slice(0, MAX_MEMBER_RUN_LIST_ERROR_CHARS)
      : rawError
    return {
      id: r.id,
      tenant_id: r.tenant_id,
      job_id: r.job_id,
      trigger_kind: mappedTrigger,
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
      dsh_session_id: r.dsh_session_id,
      dshSessionId: r.dsh_session_id ?? null,
      im_provider: r.im_provider ?? null,
      imProvider: r.im_provider ?? null,
      im_session_id: r.im_session_id ?? null,
      imSessionId: r.im_session_id ?? null,
      prompt: promptPreview,
      promptTruncated,
      final_reply_text: null,
      hasFinalReply: typeof r.final_reply_text === 'string' && r.final_reply_text.trim() !== '',
      status: mappedStatus,
      attempt: r.attempt,
      max_attempts: r.max_attempts,
      exit_code: r.exit_code,
      exit_signal: r.exit_signal,
      timed_out: r.timed_out,
      cancelled: r.cancelled,
      final_reason: r.final_reason,
      error_summary: errorPreview,
      queued_at: r.queued_at,
      started_at: r.started_at,
      finished_at: r.finished_at,
      input_tokens: r.input_tokens,
      cache_read_tokens: r.cache_read_tokens,
      output_tokens: r.output_tokens,
      cost_micros: r.cost_micros,
      mcp_calls: r.mcp_calls,
      denial_count: r.denial_count,
    }
  }

  router.get(API.runs, async (ctx) => {
    const { person, protocol } = await device(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 200)
    const statusFilter = ctx.url.searchParams.get('status') ?? undefined
    const deviceIdFilter = ctx.url.searchParams.get('deviceId')?.trim() || undefined
    const cursor = parseRunListCursor(ctx.url.searchParams.get('cursor'))
    const ownedCursor = parseRunListCursor(ctx.url.searchParams.get('ownedCursor'))
    const ownedServiceAccounts = await automationStore.listOwnedServiceAccounts(person.id)
    const ownedServiceIds = ownedServiceAccounts.map((s) => s.id)
    const [rawRuns, ownedSvcResult] = await Promise.all([
      automationStore.listRuns({
        userId: person.id,
        includeTriggeredBy: true,
        excludeUserIds: ownedServiceIds.length > 0 ? ownedServiceIds : undefined,
        status: statusFilter,
        deviceId: deviceIdFilter,
        cursor,
        limit: limit + 1,
      }),
      ownedServiceIds.length > 0
        ? automationStore.listRunsForOwnedServiceAccounts(person.id, {
            status: statusFilter,
            deviceId: deviceIdFilter,
            cursor: ownedCursor,
            limit: limit + 1,
          })
        : Promise.resolve({ runs: [], serviceNameById: new Map<string, string>() }),
    ])
    let hasMore = rawRuns.length > limit
    const runs = hasMore ? rawRuns.slice(0, limit) : rawRuns
    let ownedServiceHasMore = ownedSvcResult.runs.length > limit
    const ownedServiceRuns = ownedServiceHasMore ? ownedSvcResult.runs.slice(0, limit) : ownedSvcResult.runs
    const ownedSvcRunIds = new Set(ownedServiceRuns.map((r) => r.id))
    const personalRuns = runs.filter((r) => !ownedSvcRunIds.has(r.id))
    const allRuns = [...personalRuns, ...ownedServiceRuns]
    const deviceIds = [...new Set(allRuns.map((r) => r.device_id).filter((v): v is string => v !== null))]
    const ownedJobIds = [...new Set(ownedServiceRuns.map((r) => r.job_id).filter((v): v is string => v !== null))]
    const [deviceRows, ownedJobs, queueDiagByRun] = await Promise.all([
      deviceIds.length > 0
        ? db.all<{ id: string; hostname: string | null }>(
            `SELECT id, hostname FROM devices WHERE tenant_id = $1 AND id IN (${deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [store.tenantId, ...deviceIds],
          )
        : Promise.resolve([] as Array<{ id: string; hostname: string | null }>),
      ownedJobIds.length > 0
        ? db.all<{ id: string; name: string }>(
            `SELECT id, name FROM scheduled_jobs WHERE tenant_id = $1 AND id IN (${ownedJobIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [store.tenantId, ...ownedJobIds],
          )
        : Promise.resolve([] as Array<{ id: string; name: string }>),
      automationStore.diagnoseQueuedRuns(allRuns),
    ])
    const deviceById = new Map(deviceRows.map((d) => [d.id, d.hostname ?? d.id]))
    const jobNameById = new Map(ownedJobs.map((j) => [j.id, j.name]))
    const runIds = [...new Set(allRuns.map((r) => r.id))]
    const artRows = runIds.length > 0
      ? await db.all<{ id: string; run_id: string; rel_path: string; size_bytes: number; mime_type: string | null }>(
          `SELECT id, run_id, rel_path, size_bytes, mime_type FROM task_run_artifacts WHERE tenant_id = $1 AND run_id IN (${runIds.map((_, i) => '$' + String(i + 2)).join(', ')}) ORDER BY created_at ASC`,
          [store.tenantId, ...runIds],
        )
      : []
    const artsByRun = new Map<string, Array<{ id: string; relPath: string; sizeBytes: number; mimeType: string | null; downloadUrl: string }>>()
    for (const a of artRows) {
      const list = artsByRun.get(a.run_id) ?? []
      list.push({
        id: a.id,
        relPath: a.rel_path,
        sizeBytes: Number(a.size_bytes),
        mimeType: a.mime_type,
        downloadUrl: `${API.artifacts}/${encodeURIComponent(a.id)}`,
      })
      artsByRun.set(a.run_id, list)
    }
    const formatItem = (r: typeof allRuns[number], extra?: { serviceAccountId: string; serviceAccountName: string; jobName: string | null }) => {
      const base = formatMemberRunListItem(r, protocol)
      return {
        ...base,
        ...(extra ?? {}),
        deviceId: r.device_id,
        targetDeviceId: r.device_id,
        deviceName: r.device_id !== null ? (deviceById.get(r.device_id) ?? r.device_id) : null,
        triggerKind: base.trigger_kind,
        errorSummary: base.error_summary,
        queueDiagnostic: queueDiagByRun.get(r.id) ?? null,
        queuedAt: new Date(Number(r.queued_at)).toISOString(),
        startedAt: r.started_at !== null ? new Date(Number(r.started_at)).toISOString() : null,
        finishedAt: r.finished_at !== null ? new Date(Number(r.finished_at)).toISOString() : null,
        artifacts: artsByRun.get(r.id) ?? [],
        timedOut: r.timed_out === 1,
        cancelled: r.cancelled === 1,
      }
    }
    const formattedPersonal = personalRuns.map((r) => formatItem(r))
    const formattedOwned = ownedServiceRuns.map((r) => formatItem(r, {
      serviceAccountId: r.user_id,
      serviceAccountName: ownedSvcResult.serviceNameById.get(r.user_id) ?? r.user_id,
      jobName: r.job_id !== null ? (jobNameById.get(r.job_id) ?? r.job_id) : null,
    }))
    // Enforce server-side response byte budget so list responses never exceed the desktop 1 MiB cap.
    let usedBytes = 256
    let personalBudgetTruncated = false
    const keptPersonal: typeof formattedPersonal = []
    const keptOwned: typeof formattedOwned = []
    for (const item of formattedPersonal) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
      if (keptPersonal.length > 0 && usedBytes + itemBytes > MAX_MEMBER_RUNS_LIST_BYTES) {
        hasMore = true
        personalBudgetTruncated = true
        break
      }
      keptPersonal.push(item)
      usedBytes += itemBytes
    }
    for (const item of formattedOwned) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
      if (keptOwned.length > 0 && usedBytes + itemBytes > MAX_MEMBER_RUNS_LIST_BYTES) {
        ownedServiceHasMore = true
        break
      }
      keptOwned.push(item)
      usedBytes += itemBytes
    }
    // Use the raw pre-filter tail row when no byte truncation occurred so pages filtered completely into ownedSvcRunIds still advance.
    const personalCursorAnchor = personalBudgetTruncated && keptPersonal.length > 0
      ? keptPersonal[keptPersonal.length - 1]
      : (runs.length > 0 ? runs[runs.length - 1] : undefined)
    const lastOwned = keptOwned.length > 0 ? keptOwned[keptOwned.length - 1] : undefined
    sendJson(ctx.res, 200, {
      runs: keptPersonal,
      ownedServiceRuns: keptOwned,
      hasMore,
      nextCursor: hasMore && personalCursorAnchor !== undefined ? encodeRunListCursor(personalCursorAnchor) : null,
      ownedServiceHasMore,
      ownedServiceNextCursor: ownedServiceHasMore && lastOwned !== undefined ? encodeRunListCursor(lastOwned) : null,
    })
  })

  router.post(API.runs, async (ctx) => {
    const { person, body, protocol } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const targetCloudWorkspace = payload['targetCloudWorkspace'] === true
    const rawTargetDeviceId = typeof payload['targetDeviceId'] === 'string' ? payload['targetDeviceId'].trim() : ''
    const isOnDemandCloud = targetCloudWorkspace || rawTargetDeviceId === ON_DEMAND_CLOUD_WORKSPACE_NODE_ID
    const prompt = typeof payload['prompt'] === 'string' ? payload['prompt'] : ''
    const dshSessionId = typeof payload['dshSessionId'] === 'string' ? payload['dshSessionId'].trim() : undefined
    const permissionMode = typeof payload['permissionMode'] === 'string' ? payload['permissionMode'] as TaskRunPermissionMode : undefined
    const timeoutSeconds = typeof payload['timeoutSeconds'] === 'number' && Number.isFinite(payload['timeoutSeconds'])
      ? payload['timeoutSeconds']
      : undefined

    const wakeWorkspaceWithCompensation = (
      ws: NonNullable<Awaited<ReturnType<typeof webWorkspaceStore.getWorkspace>>>,
      runId: string,
    ): void => {
      if (orchestratorClient === undefined) return
      const needsWake = ws.status === 'sleeping'
        || ws.status === 'error'
        || ws.status === 'starting'
        || ws.device_id === null
        || (ws.status === 'running' && (ws.internal_endpoint === null || ws.internal_endpoint === ''))
      if (!needsWake) return
      void webProxy.ensureWorkspaceRunning(ws, ws.device_id === null ? { forceVerify: true } : undefined)
        .catch(async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          await automationStore.markQueuedRunFailed(
            runId,
            'workspace_wake_failed',
            `Cloud workspace failed to start: ${message}`,
          ).catch(() => undefined)
        })
    }

    if (isOnDemandCloud) {
      const wsPolicy = await composer.effectiveWorkspacePolicy(person)
      if (!wsPolicy.cloudExecutionEnabled) {
        throw new HttpError(403, 'cloud_execution_disabled', 'Hosted cloud workspace execution is disabled by your organisation policy')
      }
      if (orchestratorClient === undefined) {
        throw new HttpError(503, 'orchestrator_not_configured', 'Hosted workspace orchestrator is not configured')
      }
      let ws = await webWorkspaceStore.getWorkspaceByUser(person.id)
      if (ws === undefined) {
        const tierSpec = resolveWorkspaceTierSpec(config, wsPolicy.defaultKind)
        ws = await webWorkspaceStore.getOrCreateWorkspace(person.id, {
          diskQuotaBytes: tierSpec.diskQuotaBytes,
          memoryLimitBytes: tierSpec.memoryLimitBytes,
          workspaceKind: wsPolicy.defaultKind,
        })
      }
      if (ws.device_id === null && dshSessionId !== undefined && dshSessionId !== '') {
        throw new HttpError(400, 'session_requires_enrolled_device', 'cannot attach session before cloud workspace completes initial bootstrap')
      }
      const run = await automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        ...(ws.device_id !== null ? { targetDeviceId: ws.device_id } : {}),
        targetWorkspaceId: ws.id,
        prompt,
        triggerKind: 'remote',
        ...(dshSessionId !== undefined && dshSessionId !== '' ? { dshSessionId } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      })
      wakeWorkspaceWithCompensation(ws, run.id)
      sendJson(ctx.res, 201, formatMemberRunBase(run, protocol))
      return
    }

    const wsByDevice = rawTargetDeviceId !== '' ? await webWorkspaceStore.getWorkspaceByDevice(rawTargetDeviceId) : undefined
    if (wsByDevice !== undefined) {
      const wsPolicy = await composer.effectiveWorkspacePolicy(person)
      if (!wsPolicy.cloudExecutionEnabled) {
        throw new HttpError(403, 'cloud_execution_disabled', 'Hosted cloud workspace execution is disabled by your organisation policy')
      }
    }
    const run = await automationStore.createMemberRun({
      userId: person.id,
      triggeredBy: person.id,
      targetDeviceId: rawTargetDeviceId,
      ...(wsByDevice !== undefined ? { targetWorkspaceId: wsByDevice.id } : {}),
      prompt,
      triggerKind: 'remote',
      ...(dshSessionId !== undefined && dshSessionId !== '' ? { dshSessionId } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    })
    if (wsByDevice !== undefined) {
      wakeWorkspaceWithCompensation(wsByDevice, run.id)
    }
    sendJson(ctx.res, 201, formatMemberRunBase(run, protocol))
  })

  router.get(API.runs + '/:id', async (ctx) => {
    const { person, protocol } = await device(ctx)
    const runId = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const isOwnedService = run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedService) {
      throw new HttpError(403, 'forbidden')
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
    const actor = await resolvePersonApprovalActor(person)
    const [rawEvents, totalEventCount, artifacts, approvals, queueDiagByRun, liveUsage] = await Promise.all([
      automationStore.listRunEvents(runId, {
        ...(channel !== undefined ? { channel } : {}),
        order: eventOrder,
        ...(eventCursor !== undefined ? { cursor: eventCursor } : {}),
        limit: eventLimit + 1,
      }),
      automationStore.countRunEvents(runId, channel),
      automationStore.listRunArtifacts(runId),
      approvalStore.listApprovals({
        runId,
        userId: person.id,
        approverUserId: person.id,
        ownedServiceAccountIds: actor.ownedServiceAccountIds,
        limit: 50,
      }),
      automationStore.diagnoseQueuedRuns([run]),
      shouldFetchLiveRunUsage(run) ? automationStore.summarizeRunUsage(run.id) : Promise.resolve(undefined),
    ])
    const { events, eventsMeta } = projectRunEventsPage(rawEvents, {
      limit: eventLimit,
      totalCount: totalEventCount,
      order: eventOrder,
      maxBytes: DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    sendJson(ctx.res, 200, {
      run: {
        ...overlayLiveRunUsage(formatMemberRunBase(run, protocol), liveUsage),
        queueDiagnostic: queueDiagByRun.get(run.id) ?? null,
        timedOut: run.timed_out === 1,
        cancelled: run.cancelled === 1,
      },
      events,
      eventsMeta,
      artifacts: artifacts.map((a) => ({
        ...a,
        sizeBytes: Number(a.size_bytes),
        downloadUrl: API.artifacts + '/' + encodeURIComponent(a.id),
      })),
      approvals,
    })
  })

  router.get(API.runs + '/:id/events', async (ctx) => {
    const { person } = await device(ctx)
    const runId = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const isOwnedService = run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedService) {
      throw new HttpError(403, 'forbidden')
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const order: 'asc' | 'desc' = ctx.url.searchParams.get('order') === 'desc' ? 'desc' : 'asc'
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 200, 1, 500)
    const cursor = decodeRunEventCursor(ctx.url.searchParams.get('cursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const [rawEvents, totalEventCount] = await Promise.all([
      automationStore.listRunEvents(runId, {
        ...(channel !== undefined ? { channel } : {}),
        order,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: limit + 1,
      }),
      automationStore.countRunEvents(runId, channel),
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

  router.get(API.runs + '/:id/events/:eventId', async (ctx) => {
    const { person } = await device(ctx)
    const runId = ctx.params['id'] ?? ''
    const eventId = ctx.params['eventId'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const isOwnedService = run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedService) {
      throw new HttpError(403, 'forbidden')
    }
    const row = await automationStore.getRunEventById(runId, eventId)
    if (row === undefined) throw new HttpError(404, 'event_not_found')
    sendJson(ctx.res, 200, { event: projectRunEvent(row, { includePayload: true }) })
  })

  router.post(API.runs + '/:id/cancel', async (ctx) => {
    const { person, body, protocol } = await device(ctx, { touchActivity: true })
    const runId = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const canCancelOwnedSvc = person.role !== 'auditor' && person.role !== 'secadmin'
      && run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !canCancelOwnedSvc) {
      throw new HttpError(403, 'forbidden')
    }
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const reason = typeof payload['reason'] === 'string' && payload['reason'].trim() !== ''
      ? payload['reason'].trim().slice(0, 200)
      : 'user_cancelled'
    const cancelled = await automationStore.cancelRun(runId, person.id, reason, 'user')
    sendJson(ctx.res, 200, formatMemberRunBase(cancelled, protocol))
  })

  router.post(API.deviceRunsEmergencyStop, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const reason = typeof payload['reason'] === 'string' && payload['reason'].trim() !== ''
      ? payload['reason'].trim().slice(0, 128)
      : 'emergency_stop'
    const result = await automationStore.emergencyStopDeviceRuns(deviceId, person.id, reason)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'device.emergency_stop',
      target: deviceId,
      detail: {
        reason,
        cancelled: result.cancelled,
        remainingActive: result.remainingActive,
        failedCount: result.failedRunIds.length,
      },
    })
    sendJson(ctx.res, 200, {
      ok: result.failedRunIds.length === 0 && result.remainingActive === 0,
      cancelled: result.cancelled,
      remainingActive: result.remainingActive,
      failedRunIds: result.failedRunIds,
    })
  })

  router.get(API.workspace, async (ctx) => {
    let person: User | undefined
    const hasDeviceHeaders = bearer(ctx.req) !== undefined && typeof ctx.req.headers[DEVICE_ID_HEADER] === 'string'
    if (hasDeviceHeaders) {
      person = (await device(ctx)).person
    } else {
      const webToken = cookies(ctx.req)[WEB_COOKIE]
      if (webToken !== undefined && webToken !== '') {
        const check = await auth.authenticateWeb(webToken, { touch: true })
        if (check.status === 'ok') person = check.person
      }
    }
    if (person === undefined) throw new HttpError(401, 'unauthorized')
    const [ws, policy, counts] = await Promise.all([
      webWorkspaceStore.getWorkspaceByUser(person.id),
      composer.effectiveWorkspacePolicy(person),
      webWorkspaceStore.countActiveWorkspacesByKind(),
    ])
    const wsKind: WebWorkspaceKind = ws !== undefined
      ? (ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
      : policy.defaultKind
    const pendingKind: WebWorkspaceKind | null = ws?.pending_workspace_kind === 'virtual_desktop' || ws?.pending_workspace_kind === 'web'
      ? ws.pending_workspace_kind
      : null
    const summary: MemberWorkspaceSummary = {
      workspaceId: ws?.id ?? null,
      workspaceKind: wsKind,
      pendingWorkspaceKind: pendingKind,
      status: ws?.status ?? null,
      provisioned: ws !== undefined && ws.device_id !== null,
      cloudExecutionEnabled: policy.cloudExecutionEnabled,
      allowedKinds: [...policy.allowedKinds],
      autoEscalate: policy.autoEscalate,
      browserPoolEnabled: policy.browserPoolEnabled && browserGateway.isConfigured(),
      lockedByAdmin: Number(ws?.kind_locked_by_admin ?? 0) === 1,
      virtualDesktopAvailable: config.orchestrator?.virtualDesktopImage !== undefined && policy.allowedKinds.includes('virtual_desktop'),
      quota: {
        webActive: counts.webActive,
        virtualDesktopActive: counts.virtualDesktopActive,
        virtualDesktopMaxActive: config.orchestrator?.virtualDesktopMaxActive ?? 5,
        totalActive: counts.totalActive,
        totalMaxActive: config.orchestrator?.maxActivePerTenant ?? DEFAULT_WEB_MAX_ACTIVE_PER_TENANT,
      },
    }
    sendJson(ctx.res, 200, summary)
  })

  router.post(API.workspaceEscalateAck, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const resumeRunId = typeof payload['resumeRunId'] === 'string' ? payload['resumeRunId'].trim() : ''
    if (resumeRunId === '') throw new HttpError(400, 'invalid_resume_run_id', 'resumeRunId is required')
    const ws = await webWorkspaceStore.getWorkspaceByDevice(deviceId)
    if (ws === undefined || ws.user_id !== person.id) {
      throw new HttpError(403, 'workspace_forbidden')
    }
    if (ws.pending_workspace_kind !== 'virtual_desktop') {
      sendJson(ctx.res, 200, { ok: true, alreadyHandled: true })
      return
    }
    const resumeRun = await automationStore.getRun(resumeRunId)
    if (
      resumeRun === undefined
      || resumeRun.user_id !== person.id
      || resumeRun.target_workspace_id !== ws.id
      || resumeRun.trigger_kind !== 'escalation_resume'
      || resumeRun.status !== 'queued'
    ) {
      throw new HttpError(403, 'forbidden', 'resumeRunId is not a pending escalation_resume run for this workspace')
    }
    clearEscalationTimer(ws.id)
    void executeEscalationSwap(ws.id, resumeRunId)
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post(API.workspaceGuiActivity, async (ctx) => {
    const { person, deviceId } = await device(ctx)
    const ws = await webWorkspaceStore.getWorkspaceByDevice(deviceId)
    if (ws === undefined || ws.user_id !== person.id) {
      throw new HttpError(403, 'workspace_forbidden')
    }
    await webWorkspaceStore.touchGuiActivity(ws.id)
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post(API.deviceRunsPoll, async (ctx) => {
    const { person, deviceId, body, protocol } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const run = await automationStore.pollNextDeviceRun(deviceId, person.id, {
      skillBlobs: payload['skillBlobs'] !== false,
      protocol,
    })
    sendJson(ctx.res, 200, { run, pollIntervalMs: 3000 })
  })

  router.post(API.deviceRuns + '/:id/heartbeat', async (ctx) => {
    const { deviceId, body } = await device(ctx, { touchActivity: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const statusRaw = payload['status']
    const status = statusRaw === 'running' || statusRaw === 'awaiting_approval' || statusRaw === 'awaiting_takeover'
      ? statusRaw
      : undefined
    const dshSessionId = typeof payload['dshSessionId'] === 'string' && payload['dshSessionId'].trim() !== ''
      ? payload['dshSessionId'].trim()
      : undefined
    const out = await automationStore.heartbeatRun(
      ctx.params['id'] ?? '',
      { kind: 'device', id: deviceId },
      leaseToken,
      { ...(status !== undefined ? { status } : {}), ...(dshSessionId !== undefined ? { dshSessionId } : {}) },
    )
    sendJson(ctx.res, 200, out)
  })

  router.post(API.deviceRuns + '/:id/events', async (ctx) => {
    const { deviceId, body } = await device(ctx, { touchActivity: true, maxBodyBytes: 2 * 1024 * 1024 })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    if (!Array.isArray(payload['events'])) throw new HttpError(400, 'invalid_events')
    const out = await automationStore.ingestRunEvents(
      ctx.params['id'] ?? '',
      { kind: 'device', id: deviceId },
      leaseToken,
      payload['events'] as RunnerEventInput[],
    )
    sendJson(ctx.res, 200, out)
  })

  router.post(API.deviceRuns + '/:id/artifacts', async (ctx) => {
    const relPath = ctx.url.searchParams.get('relPath') ?? ''
    const expectedSha256 = typeof ctx.req.headers['x-dsmatrix-content-sha256'] === 'string'
      ? ctx.req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
      : ''
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      ctx.req.resume()
      throw new HttpError(400, 'invalid_content_sha256', 'valid x-dsmatrix-content-sha256 header required')
    }
    let verifiedDeviceId: string
    try {
      const verified = await deviceStream(ctx, expectedSha256, { touchActivity: true })
      verifiedDeviceId = verified.deviceId
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const runId = ctx.params['id'] ?? ''
    let normalizedRelPath: string
    try {
      normalizedRelPath = await automationStore.verifyActiveLeaseForArtifact(runId, { kind: 'device', id: verifiedDeviceId }, leaseToken, relPath)
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const mimeType = typeof ctx.req.headers['content-type'] === 'string' ? ctx.req.headers['content-type'] : undefined
    const blob = await putArtifactBlobFromStream(db, store.tenantId, config.artifactsDir, ctx.req, expectedSha256)
    const artifact = await automationStore.attachRunArtifact(runId, { kind: 'device', id: verifiedDeviceId }, leaseToken, normalizedRelPath, blob, mimeType)
    sendJson(ctx.res, 201, {
      id: artifact.id,
      runId: artifact.run_id,
      relPath: artifact.rel_path,
      sha256: artifact.sha256,
      sizeBytes: Number(artifact.size_bytes),
      mimeType: artifact.mime_type,
      createdAt: Number(artifact.created_at),
    })
  })

  router.get(API.deviceRuns + '/:id/input-attachments/:attachmentId', async (ctx) => {
    const { deviceId } = await device(ctx, { touchActivity: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const runId = ctx.params['id'] ?? ''
    const attachmentId = ctx.params['attachmentId'] ?? ''
    await automationStore.requireActiveLease(runId, { kind: 'device', id: deviceId }, leaseToken)
    const att = await getRunInputAttachment(db, store.tenantId, runId, attachmentId)
    if (att === undefined) throw new HttpError(404, 'input_attachment_not_found')
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, att.sha256)
    if (opened === undefined) throw new HttpError(404, 'input_attachment_blob_not_found')
    ctx.res.writeHead(200, {
      'content-type': att.mime_type,
      'content-length': String(opened.sizeBytes),
      'x-dsmatrix-content-sha256': att.sha256,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    })
    try {
      await pipeline(opened.stream, ctx.res)
    } catch (streamErr) {
      const code = typeof streamErr === 'object' && streamErr !== null && 'code' in streamErr ? streamErr.code : undefined
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'EPIPE' && code !== 'ECONNRESET') {
        throw streamErr
      }
    }
  })

  router.post(API.deviceRuns + '/:id/complete', async (ctx) => {
    const { deviceId, body } = await device(ctx, { touchActivity: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const rec = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const payload: RunnerCompleteRequest = {
      ...(typeof rec['dshSessionId'] === 'string' ? { dshSessionId: rec['dshSessionId'] } : {}),
      exitCode: typeof rec['exitCode'] === 'number' && Number.isSafeInteger(rec['exitCode']) ? rec['exitCode'] : null,
      exitSignal: typeof rec['exitSignal'] === 'string' ? rec['exitSignal'] : null,
      timedOut: rec['timedOut'] === true,
      cancelled: rec['cancelled'] === true,
      ...(typeof rec['finalReason'] === 'string' ? { finalReason: rec['finalReason'] } : {}),
      ...(typeof rec['errorSummary'] === 'string' ? { errorSummary: rec['errorSummary'] } : {}),
      ...(typeof rec['assistantReplyText'] === 'string' ? { assistantReplyText: rec['assistantReplyText'] } : {}),
    }
    const out = await automationStore.completeRun(ctx.params['id'] ?? '', { kind: 'device', id: deviceId }, leaseToken, payload)
    sendJson(ctx.res, 200, out)
  })
}
