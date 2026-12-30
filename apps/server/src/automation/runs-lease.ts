import {
  TASK_RUN_PERMISSION_MODES,
  type TaskRunPermissionMode,
} from '@dsmatrix/protocol'
import { MAX_ARTIFACTS_PER_RUN, normalizeArtifactRelPath } from '../artifacts.ts'
import { newId } from '../crypto.ts'
import { retryTransaction, type Db, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import type { AutomationSharedOps } from './shared.ts'
import {
  ACTIVE_STATUS_SET,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  SECURITY_PROFILE_VALUES,
  expandRunStatusFilter,
  normalizeLeaseHolder,
  type AutomationBaseContext,
  type LeaseHolder,
  type TaskRunRow,
} from './types.ts'

export function createAutomationRunsLeaseOps(base: AutomationBaseContext, shared: AutomationSharedOps) {
  const {
    db,
    tenantId,
    store,
    approvalStore,
    leaseTtlMs,
  } = base
  const {
    emitRunTerminal,
    getRun,
    listOwnedServiceAccounts,
    revokeRunCredentials,
    summarizeRunUsage,
  } = shared

  async function listRuns(filter: {
    status?: string
    jobId?: string
    userId?: string
    includeTriggeredBy?: boolean
    excludeUserIds?: readonly string[]
    runnerId?: string
    deviceId?: string
    deniedOnly?: boolean
    cursor?: { queuedAt: number; id: string }
    limit?: number
  } = {}): Promise<TaskRunRow[]> {
    const params: Param[] = [tenantId]
    let where = 'tenant_id = $1'
    if (filter.status !== undefined && filter.status !== '') {
      const statuses = expandRunStatusFilter(filter.status)
      if (statuses.length === 1) {
        params.push(statuses[0] as string)
        where += ' AND status = $' + String(params.length)
      } else {
        const phList = statuses.map((st) => {
          params.push(st)
          return '$' + String(params.length)
        }).join(', ')
        where += ` AND status IN (${phList})`
      }
    }
    if (filter.jobId !== undefined && filter.jobId !== '') {
      params.push(filter.jobId)
      where += ' AND job_id = $' + String(params.length)
    }
    if (filter.userId !== undefined && filter.userId !== '') {
      params.push(filter.userId)
      if (filter.includeTriggeredBy === true) {
        where += ` AND (user_id = $${String(params.length)} OR triggered_by = $${String(params.length)})`
      } else {
        where += ' AND user_id = $' + String(params.length)
      }
    }
    if (filter.excludeUserIds !== undefined && filter.excludeUserIds.length > 0) {
      const uniqueExcluded = [...new Set(filter.excludeUserIds.filter((id) => id !== ''))]
      if (uniqueExcluded.length > 0) {
        const phList = uniqueExcluded.map((uid) => {
          params.push(uid)
          return '$' + String(params.length)
        }).join(', ')
        where += ` AND user_id NOT IN (${phList})`
      }
    }
    if (filter.runnerId !== undefined && filter.runnerId !== '') {
      params.push(filter.runnerId)
      where += ' AND runner_id = $' + String(params.length)
    }
    if (filter.deviceId !== undefined && filter.deviceId !== '') {
      params.push(filter.deviceId)
      where += ' AND device_id = $' + String(params.length)
    }
    if (filter.deniedOnly === true) {
      where += ' AND denial_count > 0'
    }
    if (filter.cursor !== undefined) {
      params.push(filter.cursor.queuedAt, filter.cursor.id)
      const qIdx = String(params.length - 1)
      const idIdx = String(params.length)
      where += ` AND (queued_at < $${qIdx} OR (queued_at = $${qIdx} AND id < $${idIdx}))`
    }
    const limit = Math.max(1, Math.min(201, Math.floor(filter.limit ?? 100)))
    return db.all<TaskRunRow>(
      `SELECT * FROM task_runs WHERE ${where} ORDER BY queued_at DESC, id DESC LIMIT ${String(limit)}`,
      params,
    )
  }

  async function findRunByImQueueItemId(queueItemId: string): Promise<TaskRunRow | undefined> {
    const clean = queueItemId.trim()
    if (clean === '') return undefined
    return db.get<TaskRunRow>(
      'SELECT * FROM task_runs WHERE tenant_id = $1 AND im_queue_item_id = $2',
      [tenantId, clean],
    )
  }

  async function createMemberRun(input: {
    userId: string
    triggeredBy: string
    targetDeviceId?: string
    targetWorkspaceId?: string
    prompt: string
    triggerKind?: 'remote' | 'im' | 'escalation_resume'
    dshSessionId?: string
    permissionMode?: TaskRunPermissionMode
    securityProfile?: 'relaxed' | 'standard' | 'strict'
    timeoutSeconds?: number
    parentRunId?: string | null
    imProvider?: string | null
    imChatId?: string | null
    imAccountId?: string | null
    imThreadId?: string | null
    imSessionId?: string | null
    imSessionVersion?: number | null
    imQueueItemId?: string | null
    imReplyHandleJson?: string | null
    now?: number
    onInsertedInTx?: (tx: Db, runId: string, now: number) => Promise<void>
  }): Promise<TaskRunRow> {
    const normalizedImQueueItemId = typeof input.imQueueItemId === 'string' && input.imQueueItemId.trim() !== ''
      ? input.imQueueItemId.trim()
      : null
    if (normalizedImQueueItemId !== null) {
      const existingByQueue = await findRunByImQueueItemId(normalizedImQueueItemId)
      if (existingByQueue !== undefined) return existingByQueue
    }
    const prompt = input.prompt.trim()
    if (prompt === '' || prompt.length > 32_000) {
      throw new HttpError(400, 'invalid_prompt', 'prompt must be 1..32000 characters')
    }
    const targetDeviceId = input.targetDeviceId?.trim() ?? ''
    const targetWorkspaceId = input.targetWorkspaceId?.trim() ?? ''
    let resolvedDeviceId: string | null = null
    let resolvedWorkspaceId: string | null = null
    let kind = 'web_managed'

    if (targetDeviceId !== '') {
      const dev = await db.get<{ id: string; user_id: string; status: string; device_kind: string | null; remote_dispatch_enabled: number | null }>(
        'SELECT id, user_id, status, device_kind, remote_dispatch_enabled FROM devices WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetDeviceId],
      )
      if (dev === undefined || dev.status !== 'active') {
        throw new HttpError(404, 'target_device_not_found', 'target execution node is offline or revoked')
      }
      if (dev.user_id !== input.userId) {
        throw new HttpError(403, 'forbidden', 'target execution node belongs to another member')
      }
      kind = dev.device_kind ?? 'desktop'
      if (kind === 'desktop' && Number(dev.remote_dispatch_enabled ?? 0) !== 1) {
        throw new HttpError(403, 'remote_dispatch_disabled', 'remote task dispatch is not enabled on this desktop device')
      }
      resolvedDeviceId = targetDeviceId
      if (targetWorkspaceId !== '') resolvedWorkspaceId = targetWorkspaceId
    } else if (targetWorkspaceId !== '') {
      const ws = await db.get<{ id: string; user_id: string; device_id: string | null }>(
        'SELECT id, user_id, device_id FROM web_workspaces WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetWorkspaceId],
      )
      if (ws === undefined) {
        throw new HttpError(404, 'workspace_not_found', 'target workspace not found')
      }
      if (ws.user_id !== input.userId) {
        throw new HttpError(403, 'forbidden', 'target workspace belongs to another member')
      }
      resolvedWorkspaceId = ws.id
      resolvedDeviceId = ws.device_id
    } else {
      throw new HttpError(400, 'invalid_target_device')
    }
    const rawSessionId = input.dshSessionId !== undefined ? input.dshSessionId.trim() : ''
    if (rawSessionId !== '' && !/^[A-Za-z0-9._:-]{1,128}$/u.test(rawSessionId)) {
      throw new HttpError(400, 'invalid_session_id', 'dshSessionId must be 1..128 safe characters')
    }
    const permMode: TaskRunPermissionMode = input.permissionMode !== undefined
      && (TASK_RUN_PERMISSION_MODES as readonly string[]).includes(input.permissionMode)
      ? input.permissionMode
      : 'workspace-write'
    const secProfile = input.securityProfile !== undefined
      && (SECURITY_PROFILE_VALUES as readonly string[]).includes(input.securityProfile)
      ? input.securityProfile
      : 'strict'
    const timeoutSeconds = input.timeoutSeconds !== undefined && Number.isFinite(input.timeoutSeconds)
      ? Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(input.timeoutSeconds)))
      : 1800
    const now = input.now ?? Date.now()
    const id = newId('run')

    const validateSessionOnDevice = async (tx: Db, deviceId: string | null): Promise<string | null> => {
      if (rawSessionId === '') return null
      if (deviceId === null) {
        throw new HttpError(400, 'session_requires_enrolled_device', 'cannot attach session before workspace device completes bootstrap')
      }
      const exactRow = await tx.get<{ dsh_session_id: string }>(
        'SELECT dsh_session_id FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND device_id = $3 AND dsh_session_id = $4 AND deleted_at IS NULL',
        [tenantId, input.userId, deviceId, rawSessionId],
      )
      if (exactRow !== undefined) return rawSessionId
      // Restrict fallback lookup to the caller's own records so cross-user session existence is never leaked.
      const ownOtherDevice = await tx.get<{ device_id: string }>(
        'SELECT device_id FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND dsh_session_id = $3 AND deleted_at IS NULL LIMIT 1',
        [tenantId, input.userId, rawSessionId],
      )
      if (ownOtherDevice !== undefined) {
        throw new HttpError(403, 'session_device_mismatch', 'selected session does not belong to the target execution node')
      }
      throw new HttpError(404, 'session_not_found_on_target_device', 'selected session does not exist on the target execution node')
    }

    const imSessionVersion = typeof input.imSessionVersion === 'number' && Number.isSafeInteger(input.imSessionVersion)
      ? input.imSessionVersion
      : null
    let insertedChanges = 0

    const insertMemberRun = (targetDb: Db, dshSessionId: string | null): Promise<number> => targetDb.run(
      `INSERT INTO task_runs (
         id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id, target_workspace_id,
         parent_run_id, handed_off_to_run_id, im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id,
         im_session_version, im_queue_item_id, im_reply_handle_json,
         required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
         allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
         security_profile, permission_mode, timeout_seconds, gateway_key_sealed, gateway_key_hash, dsh_session_id,
         prompt, status, attempt, max_attempts, queued_at
       ) VALUES ($1, $2, NULL, $3, $4, $5, NULL, $6, $7, $8, NULL, $9, $10, $11, $12, $13, $14, $15, $16, '[]', NULL, NULL, NULL, NULL, NULL, 0, $17, $18, $19, NULL, NULL, $20, $21, 'queued', 0, 1, $22)
       ON CONFLICT (tenant_id, im_queue_item_id) DO NOTHING`,
      [
        id,
        tenantId,
        input.triggerKind ?? 'remote',
        input.triggeredBy,
        input.userId,
        resolvedDeviceId,
        resolvedWorkspaceId,
        input.parentRunId ?? null,
        input.imProvider ?? null,
        input.imChatId ?? null,
        input.imAccountId ?? null,
        input.imThreadId ?? null,
        input.imSessionId ?? null,
        imSessionVersion,
        normalizedImQueueItemId,
        input.imReplyHandleJson ?? null,
        secProfile,
        permMode,
        timeoutSeconds,
        dshSessionId,
        prompt,
        now,
      ],
    )

    if (targetDeviceId === '' && targetWorkspaceId !== '') {
      await retryTransaction(db, async (tx) => {
        const locked = await tx.run(
          'UPDATE web_workspaces SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
          [tenantId, targetWorkspaceId],
        )
        if (locked !== 1) {
          throw new HttpError(404, 'workspace_not_found', 'target workspace not found')
        }
        const ws = await tx.get<{ id: string; user_id: string; device_id: string | null }>(
          'SELECT id, user_id, device_id FROM web_workspaces WHERE tenant_id = $1 AND id = $2',
          [tenantId, targetWorkspaceId],
        )
        if (ws === undefined) {
          throw new HttpError(404, 'workspace_not_found', 'target workspace not found')
        }
        if (ws.user_id !== input.userId) {
          throw new HttpError(403, 'forbidden', 'target workspace belongs to another member')
        }
        resolvedWorkspaceId = ws.id
        resolvedDeviceId = ws.device_id
        const dshSessionId = await validateSessionOnDevice(tx, resolvedDeviceId)
        insertedChanges = await insertMemberRun(tx, dshSessionId)
        if (insertedChanges === 1 && input.onInsertedInTx !== undefined) {
          await input.onInsertedInTx(tx, id, now)
        }
      })
    } else if (input.onInsertedInTx !== undefined) {
      const onInsertedInTx = input.onInsertedInTx
      await retryTransaction(db, async (tx) => {
        const dshSessionId = await validateSessionOnDevice(tx, resolvedDeviceId)
        insertedChanges = await insertMemberRun(tx, dshSessionId)
        if (insertedChanges === 1) {
          await onInsertedInTx(tx, id, now)
        }
      }, { isolation: 'read_committed' })
    } else {
      const dshSessionId = await validateSessionOnDevice(db, resolvedDeviceId)
      insertedChanges = await insertMemberRun(db, dshSessionId)
    }
    if (insertedChanges === 0 && normalizedImQueueItemId !== null) {
      const existingByQueue = await findRunByImQueueItemId(normalizedImQueueItemId)
      if (existingByQueue !== undefined) return existingByQueue
    }
    await store.audit({
      actorType: input.triggerKind === 'im' ? 'system' : 'user',
      actorId: input.triggeredBy,
      action: 'run.member_dispatched',
      target: id,
      detail: {
        deviceId: resolvedDeviceId ?? '',
        workspaceId: resolvedWorkspaceId ?? '',
        deviceKind: kind,
        permissionMode: permMode,
        timeoutSeconds,
        triggerKind: input.triggerKind ?? 'remote',
      },
    })
    const created = await getRun(id)
    if (created === undefined) throw new Error('failed to read created member run')
    return created
  }

  async function markQueuedRunFailed(
    runId: string,
    finalReason: string,
    errorSummary: string,
    now = Date.now(),
  ): Promise<TaskRunRow | undefined> {
    const updated = await db.run(
      `UPDATE task_runs
       SET status = 'failed',
           final_reason = $1,
           error_summary = $2,
           finished_at = $3
       WHERE tenant_id = $4 AND id = $5 AND status = 'queued'`,
      [finalReason.slice(0, 128), errorSummary.slice(0, 4000), now, tenantId, runId],
    )
    if (updated !== 1) return undefined
    const failedRun = await getRun(runId)
    emitRunTerminal(failedRun)
    return failedRun
  }

  async function bindQueuedRunsForWorkspace(
    tx: Pick<Db, 'run'>,
    workspaceId: string,
    userId: string,
    deviceId: string,
  ): Promise<number> {
    return tx.run(
      `UPDATE task_runs
       SET device_id = $1
       WHERE tenant_id = $2 AND target_workspace_id = $3 AND user_id = $4 AND device_id IS NULL AND status = 'queued'`,
      [deviceId, tenantId, workspaceId, userId],
    )
  }

  async function finalizeHandedOffParentRun(runId: string, gatewayKeySealed: string | null): Promise<void> {
    await revokeRunCredentials(runId, gatewayKeySealed)
    const usage = await summarizeRunUsage(runId)
    await db.run(
      `UPDATE task_runs
       SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
       WHERE tenant_id = $6 AND id = $7`,
      [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, runId],
    )
  }

  async function requireActiveLease(runId: string, holderInput: LeaseHolder, leaseToken: string | undefined): Promise<TaskRunRow> {
    if (leaseToken === undefined || leaseToken === '') {
      throw new HttpError(409, 'lease_expired_or_mismatch', 'lease token required')
    }
    const holder = normalizeLeaseHolder(holderInput)
    const run = await getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const holderMatches = holder.kind === 'runner'
      ? run.runner_id === holder.id
      : run.device_id === holder.id && run.runner_id === null
    if (
      !holderMatches
      || run.lease_token !== leaseToken
      || !ACTIVE_STATUS_SET.has(run.status)
      || run.lease_expires_at === null
      || Number(run.lease_expires_at) <= Date.now()
    ) {
      throw new HttpError(409, 'lease_expired_or_mismatch', 'run lease expired or does not match')
    }
    return run
  }

  async function heartbeatRun(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    patch?: { status?: 'running' | 'awaiting_approval' | 'awaiting_takeover'; dshSessionId?: string },
  ): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs: number; cancel: boolean }> {
    const holder = normalizeLeaseHolder(holderInput)
    await requireActiveLease(runId, holder, leaseToken)
    if (
      patch?.status !== undefined
      && patch.status !== 'running'
      && patch.status !== 'awaiting_approval'
      && patch.status !== 'awaiting_takeover'
    ) {
      throw new HttpError(400, 'invalid_status', 'heartbeat status must be running, awaiting_approval, or awaiting_takeover')
    }
    const now = Date.now()
    const nextExpires = now + leaseTtlMs
    const updated = patch?.status === undefined
      ? await db.run(
          `UPDATE task_runs
           SET status = CASE WHEN status = 'leased' THEN 'running' ELSE status END,
               lease_expires_at = $1,
               lease_heartbeat_at = $2,
               dsh_session_id = COALESCE($3, dsh_session_id)
           WHERE tenant_id = $4 AND id = $5 AND lease_token = $6 AND ${holder.kind === 'runner' ? 'runner_id = $7' : 'device_id = $7 AND runner_id IS NULL'}
             AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [nextExpires, now, patch?.dshSessionId ?? null, tenantId, runId, leaseToken as string, holder.id],
        )
      : await db.run(
          `UPDATE task_runs
           SET status = $1,
               lease_expires_at = $2,
               lease_heartbeat_at = $3,
               dsh_session_id = COALESCE($4, dsh_session_id)
           WHERE tenant_id = $5 AND id = $6 AND lease_token = $7 AND ${holder.kind === 'runner' ? 'runner_id = $8' : 'device_id = $8 AND runner_id IS NULL'}
             AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [patch.status, nextExpires, now, patch.dshSessionId ?? null, tenantId, runId, leaseToken as string, holder.id],
        )
    if (updated !== 1) throw new HttpError(409, 'lease_expired_or_mismatch', 'lease lost during heartbeat')
    const latest = await db.get<{ cancelled: number }>(
      'SELECT cancelled FROM task_runs WHERE tenant_id = $1 AND id = $2',
      [tenantId, runId],
    )
    const remainingLeaseMs = nextExpires - Date.now()
    if (remainingLeaseMs <= 0) {
      throw new HttpError(409, 'lease_expired_or_mismatch', 'lease expired during heartbeat')
    }
    return { ok: true, leaseExpiresAt: nextExpires, leaseTtlMs: remainingLeaseMs, cancel: Number(latest?.cancelled ?? 0) === 1 }
  }

  async function verifyActiveLeaseForArtifact(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    relPath: string,
  ): Promise<string> {
    await requireActiveLease(runId, holderInput, leaseToken)
    const normalizedPath = normalizeArtifactRelPath(relPath)
    const existing = await db.get<{ id: string }>(
      'SELECT id FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2 AND rel_path = $3',
      [tenantId, runId, normalizedPath],
    )
    if (existing === undefined) {
      const countRow = await db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2',
        [tenantId, runId],
      )
      if (Number(countRow?.n ?? 0) >= MAX_ARTIFACTS_PER_RUN) {
        throw new HttpError(400, 'artifact_limit_exceeded', 'too many artifacts uploaded for this run')
      }
    }
    return normalizedPath
  }

  async function cancelRun(
    runId: string,
    actorId: string,
    reason = 'admin_cancelled',
    actorType: 'admin' | 'user' = 'admin',
  ): Promise<TaskRunRow> {
    let run = await getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    if (run.status === 'handed_off') {
      // Cascade cancellation to the active descendant run created by workspace escalation.
      let cursor: TaskRunRow | undefined = run
      const visited = new Set<string>([run.id])
      for (let depth = 0; depth < 5 && cursor?.status === 'handed_off' && cursor.handed_off_to_run_id !== null && cursor.handed_off_to_run_id !== undefined; depth += 1) {
        const nextId = cursor.handed_off_to_run_id
        if (visited.has(nextId)) break
        visited.add(nextId)
        const child = await getRun(nextId)
        if (child === undefined) break
        if (child.status !== 'handed_off') {
          await cancelRun(child.id, actorId, reason, actorType)
          break
        }
        cursor = child
      }
      return run
    }
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'timed_out' || run.status === 'cancelled') {
      return run
    }
    const now = Date.now()
    let cancelledDirectly = false
    if (run.status === 'queued') {
      const updated = await db.run(
        "UPDATE task_runs SET status = 'cancelled', cancelled = 1, error_summary = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'queued'",
        [reason, now, tenantId, runId],
      )
      if (updated === 1) {
        cancelledDirectly = true
      } else {
        const latest = await getRun(runId)
        if (latest === undefined) throw new HttpError(404, 'run_not_found')
        if (latest.status === 'succeeded' || latest.status === 'failed' || latest.status === 'timed_out' || latest.status === 'cancelled' || latest.status === 'handed_off') {
          return latest
        }
        run = latest
      }
    }
    if (!cancelledDirectly) {
      await revokeRunCredentials(runId, run.gateway_key_sealed)
      const isWaitingStatus = run.status === 'awaiting_approval' || run.status === 'awaiting_takeover'
      const hasLease = run.lease_token !== null && run.lease_expires_at !== null
      const leaseAlreadyExpired = run.lease_expires_at === null || Number(run.lease_expires_at) <= now
      if (isWaitingStatus && leaseAlreadyExpired) {
        const finalized = hasLease
          ? await db.run(
              `UPDATE task_runs
               SET status = 'cancelled', cancelled = 1, error_summary = $1, finished_at = $2,
                   runner_id = NULL, lease_token = NULL, lease_expires_at = NULL
               WHERE tenant_id = $3 AND id = $4 AND status IN ('awaiting_approval', 'awaiting_takeover')
                 AND lease_token = $5 AND lease_expires_at <= $6`,
              [reason, now, tenantId, runId, run.lease_token, now],
            )
          : await db.run(
              `UPDATE task_runs
               SET status = 'cancelled', cancelled = 1, error_summary = $1, finished_at = $2,
                   runner_id = NULL, lease_token = NULL, lease_expires_at = NULL
               WHERE tenant_id = $3 AND id = $4 AND status IN ('awaiting_approval', 'awaiting_takeover')
                 AND lease_expires_at IS NULL`,
              [reason, now, tenantId, runId],
            )
        if (finalized === 1) {
          cancelledDirectly = true
          const usage = await summarizeRunUsage(runId)
          await db.run(
            `UPDATE task_runs
             SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
             WHERE tenant_id = $6 AND id = $7`,
            [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, runId],
          )
          if (run.job_id !== null) {
            await db.run(
              "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'cancelled', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
              [now, tenantId, run.job_id],
            )
          }
        }
      }
      if (!cancelledDirectly) {
        await db.run(
          "UPDATE task_runs SET cancelled = 1, error_summary = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
          [reason, tenantId, runId],
        )
      }
    }
    if (approvalStore !== undefined) {
      await approvalStore.cancelPendingApprovalsForRun(runId, reason, now)
    }
    await store.audit({ actorType, actorId, action: 'run.cancelled', target: runId, detail: { reason } })
    const latestRun = (await getRun(runId)) as TaskRunRow
    if (cancelledDirectly) emitRunTerminal(latestRun)
    return latestRun
  }

  async function cancelRunsForWorkspaceOrDevice(input: {
    workspaceId?: string
    deviceId?: string
    reason: string
    now?: number
  }): Promise<number> {
    const workspaceId = input.workspaceId?.trim() ?? ''
    const deviceId = input.deviceId?.trim() ?? ''
    if (workspaceId === '' && deviceId === '') return 0
    const now = input.now ?? Date.now()
    const params: Param[] = [tenantId]
    const matchParts: string[] = []
    if (workspaceId !== '') {
      params.push(workspaceId)
      matchParts.push(`target_workspace_id = $${String(params.length)}`)
    }
    if (deviceId !== '') {
      params.push(deviceId)
      matchParts.push(`device_id = $${String(params.length)}`)
    }
    const runs = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1
         AND (${matchParts.join(' OR ')})
         AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      params,
    )
    const reason = input.reason.slice(0, 128)
    let cancelledCount = 0
    for (const run of runs) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'cancelled',
               cancelled = 1,
               final_reason = $1,
               error_summary = COALESCE(error_summary, $1),
               finished_at = $2,
               lease_token = NULL,
               lease_expires_at = NULL
           WHERE tenant_id = $3
             AND id = $4
             AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [reason, now, tenantId, run.id],
        )
        if (updated !== 1) continue
        cancelledCount += 1
        await revokeRunCredentials(run.id)
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, reason, now)
        }
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'cancelled', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [now, tenantId, run.job_id],
          )
        }
        emitRunTerminal(await getRun(run.id))
      } catch (cancelErr) {
        console.warn('[automation] cancelRunsForWorkspaceOrDevice failed for run', run.id, cancelErr)
      }
    }
    return cancelledCount
  }

  async function emergencyStopDeviceRuns(
    deviceId: string,
    actorId: string,
    reason = 'emergency_stop',
    now = Date.now(),
  ): Promise<{ cancelled: number; remainingActive: number; failedRunIds: string[] }> {
    const trimmedDeviceId = deviceId.trim()
    if (trimmedDeviceId === '') return { cancelled: 0, remainingActive: 0, failedRunIds: [] }
    const runs = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1
         AND device_id = $2
         AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, trimmedDeviceId],
    )
    const normalizedReason = reason.trim().slice(0, 128) || 'emergency_stop'
    let cancelled = 0
    const failedRunIds: string[] = []
    for (const run of runs) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'cancelled',
               cancelled = 1,
               final_reason = $1,
               error_summary = COALESCE(error_summary, $1),
               finished_at = $2,
               lease_token = NULL,
               lease_expires_at = NULL
           WHERE tenant_id = $3
             AND id = $4
             AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [normalizedReason, now, tenantId, run.id],
        )
        if (updated !== 1) continue
        cancelled += 1
        await revokeRunCredentials(run.id)
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, normalizedReason, now)
        }
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'cancelled', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [now, tenantId, run.job_id],
          )
        }
        await store.audit({
          actorType: 'user',
          actorId,
          action: 'run.cancelled',
          target: run.id,
          detail: { reason: normalizedReason, deviceId: trimmedDeviceId },
        })
        emitRunTerminal(await getRun(run.id))
      } catch (cancelErr) {
        failedRunIds.push(run.id)
        console.warn('[automation] emergencyStopDeviceRuns failed for run', run.id, cancelErr)
      }
    }
    const remainingRow = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_runs
       WHERE tenant_id = $1
         AND device_id = $2
         AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, trimmedDeviceId],
    )
    return {
      cancelled,
      remainingActive: Number(remainingRow?.n ?? 0),
      failedRunIds,
    }
  }

  async function pauseAndRevokeForOffboard(ownerUserId: string): Promise<{ pausedServiceAccounts: string[]; pausedJobs: number; revokedRuns: number; reassignedApprovals: number }> {
    const pausedServiceAccounts = await store.pauseServiceAccountsByOwner(ownerUserId)
    const affectedUserIds = [ownerUserId, ...pausedServiceAccounts]
    const placeholders = affectedUserIds.map((_, idx) => '$' + String(idx + 3)).join(', ')
    const now = Date.now()
    const pausedJobs = await db.run(
      `UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, updated_at = $1 WHERE tenant_id = $2 AND owner_user_id IN (${placeholders}) AND enabled = 1`,
      [now, tenantId, ...affectedUserIds],
    )
    const activeRuns = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs WHERE tenant_id = $1 AND user_id IN (${placeholders.replace(/\$(\d+)/g, (_, n: string) => '$' + String(Number(n) - 1))}) AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, ...affectedUserIds],
    )
    for (const run of activeRuns) {
      await revokeRunCredentials(run.id, run.gateway_key_sealed)
      const offboardUpdated = await db.run(
        "UPDATE task_runs SET status = 'cancelled', cancelled = 1, error_summary = 'owner_offboarded', finished_at = $1, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $2 AND id = $3 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
        [now, tenantId, run.id],
      )
      if (approvalStore !== undefined) {
        await approvalStore.cancelPendingApprovalsForRun(run.id, 'owner_offboarded', now)
      }
      if (offboardUpdated === 1) emitRunTerminal(await getRun(run.id))
    }
    const reassignedIds = approvalStore !== undefined
      ? await approvalStore.reassignApprovalsForOffboard(ownerUserId)
      : []
    if (reassignedIds.length > 0) {
      await store.audit({
        actorType: 'system',
        action: 'approval.approver_offboarded',
        target: ownerUserId,
        detail: { reassignedCount: reassignedIds.length, approvalIds: reassignedIds.slice(0, 20).join(',') },
      })
    }
    if (pausedServiceAccounts.length > 0 || pausedJobs > 0 || activeRuns.length > 0 || reassignedIds.length > 0) {
      await store.audit({
        actorType: 'system',
        action: 'automation.owner_offboarded',
        target: ownerUserId,
        detail: {
          pausedServiceAccounts: pausedServiceAccounts.length,
          pausedJobs,
          revokedRuns: activeRuns.length,
          reassignedApprovals: reassignedIds.length,
        },
      })
    }
    return { pausedServiceAccounts, pausedJobs, revokedRuns: activeRuns.length, reassignedApprovals: reassignedIds.length }
  }

  async function listRunsForOwnedServiceAccounts(
    humanOwnerUserId: string,
    filter: { status?: string; deviceId?: string; cursor?: { queuedAt: number; id: string }; limit?: number } = {},
  ): Promise<{ runs: TaskRunRow[]; serviceNameById: Map<string, string> }> {
    const svcs = await listOwnedServiceAccounts(humanOwnerUserId)
    const serviceNameById = new Map(svcs.map((s) => [s.id, s.name]))
    if (svcs.length === 0) return { runs: [], serviceNameById }
    const limit = Math.max(1, Math.min(201, filter.limit ?? 50))
    const params: Param[] = [tenantId]
    const ph = svcs.map((s) => {
      params.push(s.id)
      return '$' + String(params.length)
    }).join(', ')
    const clauses: string[] = ['tenant_id = $1', `user_id IN (${ph})`]
    if (filter.status !== undefined && filter.status !== '') {
      const statuses = expandRunStatusFilter(filter.status)
      if (statuses.length === 1) {
        params.push(statuses[0] as string)
        clauses.push(`status = $${String(params.length)}`)
      } else {
        const phList = statuses.map((st) => {
          params.push(st)
          return '$' + String(params.length)
        }).join(', ')
        clauses.push(`status IN (${phList})`)
      }
    }
    if (filter.deviceId !== undefined && filter.deviceId !== '') {
      params.push(filter.deviceId)
      clauses.push(`device_id = $${String(params.length)}`)
    }
    if (filter.cursor !== undefined) {
      params.push(filter.cursor.queuedAt, filter.cursor.id)
      const qIdx = String(params.length - 1)
      const idIdx = String(params.length)
      clauses.push(`(queued_at < $${qIdx} OR (queued_at = $${qIdx} AND id < $${idIdx}))`)
    }
    params.push(limit)
    const runs = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs WHERE ${clauses.join(' AND ')} ORDER BY queued_at DESC, id DESC LIMIT $${String(params.length)}`,
      params,
    )
    return { runs, serviceNameById }
  }

  return {
    listRuns,
    findRunByImQueueItemId,
    createMemberRun,
    markQueuedRunFailed,
    bindQueuedRunsForWorkspace,
    finalizeHandedOffParentRun,
    requireActiveLease,
    heartbeatRun,
    verifyActiveLeaseForArtifact,
    cancelRun,
    cancelRunsForWorkspaceOrDevice,
    emergencyStopDeviceRuns,
    pauseAndRevokeForOffboard,
    listRunsForOwnedServiceAccounts,
  }
}

export type AutomationRunsLeaseOps = ReturnType<typeof createAutomationRunsLeaseOps>
