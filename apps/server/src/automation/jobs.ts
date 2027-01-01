import {
  SCHEDULE_KINDS,
  TASK_RUN_PERMISSION_MODES,
  type NotifyPolicy,
  type OverlapPolicy,
  type PersonalScheduleDisableResult,
  type PersonalScheduleSyncEntry,
  type ScheduleKind,
  type ScheduleSourceKind,
  type TaskRunPermissionMode,
  type TaskRunTriggerKind,
} from '@dsmatrix/protocol'
import { appendAuditInTransaction } from '../audit.ts'
import { newId } from '../crypto.ts'
import { acquireXactAdvisoryLock, leaderLockId, retryTransaction, type Db, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import {
  isSafeScheduleEpochMs,
  resolveNextRunAt,
  validateScheduleExpr,
  validateTimeZone,
} from '../schedule-calendar.ts'
import type { User } from '../store.ts'
import type { AutomationSharedOps } from './shared.ts'
import {
  MAX_IM_PROMPT_APPEND_CHARS,
  MAX_JOB_ATTEMPTS,
  MAX_JOB_CONCURRENCY,
  MAX_JOB_PROMPT_CHARS,
  MAX_RUN_PROMPT_CHARS,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  NOTIFY_VALUES,
  OVERLAP_VALUES,
  SECURITY_PROFILE_VALUES,
  normalizeLabels,
  normalizeOptionalStringArray,
  parseJsonStringArray,
  type AutomationBaseContext,
  type ScheduledJobRow,
  type TaskRunRow,
} from './types.ts'

function parsePositiveScheduleVersion(value: unknown): number {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 1) return value
    throw new HttpError(400, 'invalid_schedule_version', 'expectedScheduleVersion must be a positive integer')
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed
    }
  }
  throw new HttpError(400, 'invalid_schedule_version', 'expectedScheduleVersion must be a positive integer')
}

function parseExpectedScheduleVersion(raw: Record<string, unknown>): number | undefined {
  const hasExpected = raw['expectedScheduleVersion'] !== undefined
  const hasScheduleVersion = raw['scheduleVersion'] !== undefined
  if (!hasExpected && !hasScheduleVersion) return undefined
  const expected = hasExpected ? parsePositiveScheduleVersion(raw['expectedScheduleVersion']) : undefined
  const version = hasScheduleVersion ? parsePositiveScheduleVersion(raw['scheduleVersion']) : undefined
  if (expected !== undefined && version !== undefined && expected !== version) {
    throw new HttpError(400, 'invalid_schedule_version', 'expectedScheduleVersion and scheduleVersion must match when both are provided')
  }
  return expected ?? version
}

export function createAutomationJobOps(base: AutomationBaseContext, shared: AutomationSharedOps) {
  const { db, tenantId, store } = base
  const { assertArchiveMaintainPermission, getJob, getRun, listOwnedServiceAccounts } = shared

  async function listJobs(filter?: { ownerUserId?: string }): Promise<ScheduledJobRow[]> {
    if (filter?.ownerUserId !== undefined && filter.ownerUserId !== '') {
      return db.all<ScheduledJobRow>(
        'SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND owner_user_id = $2 ORDER BY created_at DESC',
        [tenantId, filter.ownerUserId],
      )
    }
    return db.all<ScheduledJobRow>('SELECT * FROM scheduled_jobs WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId])
  }

  async function saveJob(
    id: string | undefined,
    raw: Record<string, unknown>,
    actorId: string,
    actorPerson: User | undefined,
    validateOwnerMcps?: (owner: User, allowedMcpIds: string[]) => Promise<void>,
  ): Promise<ScheduledJobRow> {
    const existing = id !== undefined ? await getJob(id) : undefined
    if (id !== undefined && existing === undefined) throw new HttpError(404, 'schedule_not_found')
    const clientExpectedVersion = existing !== undefined ? parseExpectedScheduleVersion(raw) : undefined
    const currentScheduleVersion = existing !== undefined ? Number(existing.schedule_version ?? 1) : 1
    if (existing !== undefined && clientExpectedVersion !== undefined && clientExpectedVersion !== currentScheduleVersion) {
      throw new HttpError(409, 'schedule_conflict', 'schedule was modified concurrently; please reload and retry', { currentVersion: currentScheduleVersion })
    }

    const sourceKind: ScheduleSourceKind = existing?.source_kind ?? 'managed'
    if (existing !== undefined && sourceKind === 'personal_synced') {
      throw new HttpError(400, 'personal_schedule_read_only', 'personal_synced schedules cannot be edited from the console; use disable-personal instead')
    }
    const sourceDeviceId = sourceKind === 'personal_synced'
      ? (existing?.source_device_id ?? null)
      : null
    const externalScheduleId = sourceKind === 'personal_synced'
      ? (existing?.external_schedule_id ?? null)
      : null
    if (sourceKind === 'personal_synced' && (sourceDeviceId === null || externalScheduleId === null)) {
      throw new HttpError(400, 'invalid_personal_schedule', 'personal_synced jobs require sourceDeviceId and externalScheduleId')
    }

    const name = raw['name'] !== undefined ? String(raw['name']).trim() : (existing?.name ?? '')
    if (name === '' || name.length > 160) throw new HttpError(400, 'invalid_name', 'job name must be 1-160 characters')
    const ownerUserId = raw['ownerUserId'] !== undefined ? String(raw['ownerUserId']).trim() : (existing?.owner_user_id ?? '')
    if (ownerUserId === '') throw new HttpError(400, 'invalid_owner_user', 'ownerUserId is required')
    const owner = await store.user(ownerUserId)
    if (owner === undefined || owner.status !== 'active') {
      throw new HttpError(400, 'invalid_owner_user', 'owner account not found or disabled')
    }
    if (sourceKind === 'managed' && owner.account_kind !== 'service') {
      throw new HttpError(400, 'invalid_owner_user', 'managed scheduled jobs must bind to an active service account')
    }
    const prompt = raw['prompt'] !== undefined ? String(raw['prompt']) : (existing?.prompt ?? '')
    if (prompt.trim() === '' || prompt.length > MAX_JOB_PROMPT_CHARS) {
      throw new HttpError(400, 'invalid_prompt', `prompt must be 1-${String(MAX_JOB_PROMPT_CHARS)} characters`)
    }
    const rawKind = raw['scheduleKind'] !== undefined ? String(raw['scheduleKind']) : (existing?.schedule_kind ?? 'cron')
    if (!(SCHEDULE_KINDS as readonly string[]).includes(rawKind)) {
      throw new HttpError(400, 'invalid_schedule_kind', 'unsupported schedule kind')
    }
    const scheduleKind = rawKind as ScheduleKind
    const scheduleExpr = raw['scheduleExpr'] !== undefined ? String(raw['scheduleExpr']).trim() : (existing?.schedule_expr ?? '')
    const timeZone = validateTimeZone(raw['timeZone'] !== undefined ? String(raw['timeZone']) : (existing?.time_zone ?? 'Asia/Shanghai'))
    validateScheduleExpr(scheduleKind, scheduleExpr, timeZone)

    const targetDeviceId = raw['targetDeviceId'] !== undefined
      ? (typeof raw['targetDeviceId'] === 'string' && raw['targetDeviceId'].trim() !== '' ? raw['targetDeviceId'].trim() : null)
      : (existing?.target_device_id ?? null)
    if (targetDeviceId !== null) {
      const targetDev = await db.get<{ id: string; user_id: string; status: string }>(
        'SELECT id, user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetDeviceId],
      )
      if (targetDev === undefined || targetDev.status !== 'active') {
        throw new HttpError(400, 'target_device_not_found', 'target device not found or revoked')
      }
      if (sourceKind === 'managed' && targetDev.user_id !== ownerUserId) {
        throw new HttpError(
          400,
          'target_device_owner_mismatch',
          'managed scheduled jobs cannot target a device owned by another user; schedule by runner labels instead',
        )
      }
    }

    const runnerLabels = raw['runnerLabels'] !== undefined
      ? normalizeLabels(raw['runnerLabels'])
      : (parseJsonStringArray(existing?.runner_labels_json) ?? [])
    const allowedModels = raw['allowedModels'] !== undefined
      ? normalizeOptionalStringArray(raw['allowedModels'], 'allowed_models')
      : parseJsonStringArray(existing?.allowed_models_json)
    const defaultModel = raw['defaultModel'] !== undefined
      ? (typeof raw['defaultModel'] === 'string' && raw['defaultModel'].trim() !== '' ? raw['defaultModel'].trim() : null)
      : (existing?.default_model ?? null)
    const allowedMcpIds = raw['allowedMcpIds'] !== undefined
      ? (normalizeOptionalStringArray(raw['allowedMcpIds'], 'allowed_mcp_ids') ?? [])
      : (parseJsonStringArray(existing?.allowed_mcp_ids_json) ?? [])
    const allowedSkillIds = raw['allowedSkillIds'] !== undefined
      ? normalizeOptionalStringArray(raw['allowedSkillIds'], 'allowed_skill_ids')
      : parseJsonStringArray(existing?.allowed_skill_ids_json)
    const allowedKbSpaceIds = raw['allowedKbSpaceIds'] !== undefined
      ? (normalizeOptionalStringArray(raw['allowedKbSpaceIds'], 'allowed_kb_space_ids') ?? [])
      : (parseJsonStringArray(existing?.allowed_kb_space_ids_json) ?? [])
    const kbPreloadFiles = raw['kbPreloadFiles'] !== undefined ? Boolean(raw['kbPreloadFiles']) : (existing?.kb_preload_files === 1)

    const rawSecProfile = raw['securityProfile'] !== undefined ? String(raw['securityProfile']) : (existing?.security_profile ?? 'strict')
    if (!(SECURITY_PROFILE_VALUES as readonly string[]).includes(rawSecProfile)) {
      throw new HttpError(400, 'invalid_security_profile')
    }
    const securityProfile = rawSecProfile as 'relaxed' | 'standard' | 'strict'

    const rawPermMode = raw['permissionMode'] !== undefined ? String(raw['permissionMode']) : (existing?.permission_mode ?? 'workspace-write')
    if (!(TASK_RUN_PERMISSION_MODES as readonly string[]).includes(rawPermMode)) {
      throw new HttpError(400, 'invalid_permission_mode')
    }
    const permissionMode = rawPermMode as TaskRunPermissionMode
    if (securityProfile === 'strict' && permissionMode === 'danger-full-access') {
      throw new HttpError(400, 'invalid_permission_mode', 'strict security profile forbids danger-full-access permission mode')
    }

    const maxConcurrency = raw['maxConcurrency'] !== undefined
      ? Math.max(1, Math.min(MAX_JOB_CONCURRENCY, Math.floor(Number(raw['maxConcurrency']))))
      : (existing?.max_concurrency ?? 1)
    if (!Number.isSafeInteger(maxConcurrency)) throw new HttpError(400, 'invalid_max_concurrency')

    const rawOverlap = raw['overlapPolicy'] !== undefined ? String(raw['overlapPolicy']) : (existing?.overlap_policy ?? 'skip')
    if (!(OVERLAP_VALUES as readonly string[]).includes(rawOverlap)) throw new HttpError(400, 'invalid_overlap_policy')
    const overlapPolicy = rawOverlap as OverlapPolicy

    const maxAttempts = raw['maxAttempts'] !== undefined
      ? Math.max(1, Math.min(MAX_JOB_ATTEMPTS, Math.floor(Number(raw['maxAttempts']))))
      : (existing?.max_attempts ?? 1)
    if (!Number.isSafeInteger(maxAttempts)) throw new HttpError(400, 'invalid_max_attempts')

    const timeoutSeconds = raw['timeoutSeconds'] !== undefined
      ? Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(Number(raw['timeoutSeconds']))))
      : (existing?.timeout_seconds ?? 1800)
    if (!Number.isSafeInteger(timeoutSeconds)) throw new HttpError(400, 'invalid_timeout_seconds')

    const archiveKbSpaceId = raw['archiveKbSpaceId'] !== undefined
      ? (typeof raw['archiveKbSpaceId'] === 'string' && raw['archiveKbSpaceId'].trim() !== '' ? raw['archiveKbSpaceId'].trim() : null)
      : (existing?.archive_kb_space_id ?? null)
    const archiveKbPrefix = archiveKbSpaceId !== null
      ? (raw['archiveKbPrefix'] !== undefined
          ? (typeof raw['archiveKbPrefix'] === 'string' ? raw['archiveKbPrefix'].trim().replace(/^\/+|\/+$/g, '') : '')
          : (existing?.archive_kb_prefix ?? ''))
      : null
    if (archiveKbSpaceId !== null) {
      await assertArchiveMaintainPermission(actorPerson, archiveKbSpaceId, archiveKbPrefix)
    }

    const rawNotify = raw['notifyPolicy'] !== undefined ? String(raw['notifyPolicy']) : (existing?.notify_policy ?? 'on_failure')
    if (!(NOTIFY_VALUES as readonly string[]).includes(rawNotify)) throw new HttpError(400, 'invalid_notify_policy')
    const notifyPolicy = rawNotify as NotifyPolicy

    const hasExplicitEnabled = raw['enabled'] !== undefined
    const enabled = hasExplicitEnabled ? Boolean(raw['enabled']) : (existing !== undefined ? existing.enabled === 1 : true)
    if (validateOwnerMcps !== undefined) {
      await validateOwnerMcps(owner, allowedMcpIds)
    }

    const now = Date.now()
    const scheduleRuleChanged = existing === undefined
      || existing.schedule_kind !== scheduleKind
      || existing.schedule_expr !== scheduleExpr
      || existing.time_zone !== timeZone
    const shouldTouchScheduleState = existing === undefined
      || scheduleRuleChanged
      || hasExplicitEnabled
    const scheduleChanged = scheduleRuleChanged || (existing !== undefined && existing.enabled === 0 && enabled)
    let nextRunAt: number | null = null
    if (shouldTouchScheduleState && enabled) {
      if (existing !== undefined && !scheduleChanged) {
        nextRunAt = existing.next_run_at !== null && isSafeScheduleEpochMs(Number(existing.next_run_at))
          ? Number(existing.next_run_at)
          : null
        if (nextRunAt === null) {
          const resolved = resolveNextRunAt(scheduleKind, scheduleExpr, timeZone, now)
          if (resolved.status !== 'ok') {
            throw new HttpError(400, 'schedule_no_future_run', 'enabled schedule has no future trigger time', { reason: resolved.reason })
          }
          nextRunAt = resolved.nextRunAt
        }
      } else {
        const resolved = resolveNextRunAt(scheduleKind, scheduleExpr, timeZone, now)
        if (resolved.status !== 'ok') {
          throw new HttpError(400, 'schedule_no_future_run', 'enabled schedule has no future trigger time', { reason: resolved.reason })
        }
        nextRunAt = resolved.nextRunAt
      }
    }
    const jobId = existing?.id ?? newId('job')
    if (existing === undefined) {
      await db.run(
        `INSERT INTO scheduled_jobs (
          id, tenant_id, name, source_kind, owner_user_id, source_device_id, external_schedule_id,
          prompt, schedule_kind, schedule_expr, time_zone, target_device_id, runner_labels_json,
          allowed_models_json, default_model, allowed_mcp_ids_json, allowed_skill_ids_json, allowed_kb_space_ids_json,
          kb_preload_files, security_profile, permission_mode, max_concurrency, overlap_policy, max_attempts,
          timeout_seconds, archive_kb_space_id, archive_kb_prefix, notify_policy, enabled, next_run_at,
          last_run_at, last_run_status, schedule_version, created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24,
          $25, $26, $27, $28, $29, $30,
          NULL, NULL, 1, $31, $32, $32
        )`,
        [
          jobId, tenantId, name, sourceKind, ownerUserId, sourceDeviceId, externalScheduleId,
          prompt, scheduleKind, scheduleExpr, timeZone, targetDeviceId, JSON.stringify(runnerLabels),
          allowedModels !== null ? JSON.stringify(allowedModels) : null, defaultModel,
          JSON.stringify(allowedMcpIds),
          allowedSkillIds !== null ? JSON.stringify(allowedSkillIds) : null,
          JSON.stringify(allowedKbSpaceIds),
          kbPreloadFiles ? 1 : 0, securityProfile, permissionMode, maxConcurrency, overlapPolicy, maxAttempts,
          timeoutSeconds, archiveKbSpaceId, archiveKbPrefix, notifyPolicy, enabled ? 1 : 0, nextRunAt,
          actorId, now,
        ],
      )
      await store.audit({ actorType: 'admin', actorId, action: 'schedule.created', target: jobId, detail: { name, ownerUserId, scheduleKind, targetDeviceId: targetDeviceId ?? '', enabled } })
    } else if (!shouldTouchScheduleState) {
      const params: Param[] = [
        name, sourceKind, ownerUserId, sourceDeviceId, externalScheduleId,
        prompt, targetDeviceId, JSON.stringify(runnerLabels),
        allowedModels !== null ? JSON.stringify(allowedModels) : null, defaultModel,
        JSON.stringify(allowedMcpIds),
        allowedSkillIds !== null ? JSON.stringify(allowedSkillIds) : null,
        JSON.stringify(allowedKbSpaceIds),
        kbPreloadFiles ? 1 : 0, securityProfile, permissionMode, maxConcurrency, overlapPolicy, maxAttempts,
        timeoutSeconds, archiveKbSpaceId, archiveKbPrefix, notifyPolicy,
        now, tenantId, jobId,
      ]
      let whereClause = 'tenant_id = $25 AND id = $26'
      if (clientExpectedVersion !== undefined) {
        params.push(clientExpectedVersion)
        whereClause += ' AND schedule_version = $27'
      }
      const changed = await db.run(
        `UPDATE scheduled_jobs SET
          name = $1, source_kind = $2, owner_user_id = $3, source_device_id = $4, external_schedule_id = $5,
          prompt = $6, target_device_id = $7, runner_labels_json = $8,
          allowed_models_json = $9, default_model = $10, allowed_mcp_ids_json = $11, allowed_skill_ids_json = $12, allowed_kb_space_ids_json = $13,
          kb_preload_files = $14, security_profile = $15, permission_mode = $16, max_concurrency = $17, overlap_policy = $18, max_attempts = $19,
          timeout_seconds = $20, archive_kb_space_id = $21, archive_kb_prefix = $22, notify_policy = $23,
          schedule_version = schedule_version + 1, updated_at = $24
         WHERE ${whereClause}`,
        params,
      )
      if (clientExpectedVersion !== undefined && changed !== 1) {
        const latest = await getJob(jobId)
        throw new HttpError(409, 'schedule_conflict', 'schedule was modified concurrently; please reload and retry', {
          currentVersion: Number(latest?.schedule_version ?? currentScheduleVersion),
        })
      }
      const latestAfterEdit = await getJob(jobId)
      await store.audit({ actorType: 'admin', actorId, action: 'schedule.updated', target: jobId, detail: { name, targetDeviceId: targetDeviceId ?? '', enabled: latestAfterEdit?.enabled === 1 } })
    } else {
      const expectedVersion = clientExpectedVersion ?? currentScheduleVersion
      const changed = await db.run(
        `UPDATE scheduled_jobs SET
          name = $1, source_kind = $2, owner_user_id = $3, source_device_id = $4, external_schedule_id = $5,
          prompt = $6, schedule_kind = $7, schedule_expr = $8, time_zone = $9, target_device_id = $10, runner_labels_json = $11,
          allowed_models_json = $12, default_model = $13, allowed_mcp_ids_json = $14, allowed_skill_ids_json = $15, allowed_kb_space_ids_json = $16,
          kb_preload_files = $17, security_profile = $18, permission_mode = $19, max_concurrency = $20, overlap_policy = $21, max_attempts = $22,
          timeout_seconds = $23, archive_kb_space_id = $24, archive_kb_prefix = $25, notify_policy = $26, enabled = $27, next_run_at = $28,
          schedule_version = schedule_version + 1, updated_at = $29
         WHERE tenant_id = $30 AND id = $31 AND schedule_version = $32`,
        [
          name, sourceKind, ownerUserId, sourceDeviceId, externalScheduleId,
          prompt, scheduleKind, scheduleExpr, timeZone, targetDeviceId, JSON.stringify(runnerLabels),
          allowedModels !== null ? JSON.stringify(allowedModels) : null, defaultModel,
          JSON.stringify(allowedMcpIds),
          allowedSkillIds !== null ? JSON.stringify(allowedSkillIds) : null,
          JSON.stringify(allowedKbSpaceIds),
          kbPreloadFiles ? 1 : 0, securityProfile, permissionMode, maxConcurrency, overlapPolicy, maxAttempts,
          timeoutSeconds, archiveKbSpaceId, archiveKbPrefix, notifyPolicy, enabled ? 1 : 0, nextRunAt,
          now, tenantId, jobId, expectedVersion,
        ],
      )
      if (changed !== 1) {
        const latest = await getJob(jobId)
        throw new HttpError(409, 'schedule_conflict', 'schedule was modified concurrently; please reload and retry', {
          currentVersion: Number(latest?.schedule_version ?? expectedVersion),
        })
      }
      await store.audit({ actorType: 'admin', actorId, action: 'schedule.updated', target: jobId, detail: { name, targetDeviceId: targetDeviceId ?? '', enabled } })
    }
    return (await getJob(jobId)) as ScheduledJobRow
  }

  async function deleteJob(id: string, actorId: string): Promise<void> {
    const changed = await db.run('DELETE FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (changed === 0) throw new HttpError(404, 'schedule_not_found')
    await store.audit({ actorType: 'admin', actorId, action: 'schedule.deleted', target: id })
  }

  async function enqueueRunForJob(
    job: ScheduledJobRow,
    triggerKind: TaskRunTriggerKind,
    triggeredBy: string | null,
    now = Date.now(),
    extra?: {
      imProvider?: string | null
      imChatId?: string | null
      imAccountId?: string | null
      imThreadId?: string | null
      imSessionId?: string | null
      imReplyHandleJson?: string | null
      promptOverride?: string | null
      promptAppend?: string | null
      promptAppendHeader?: string
      onInsertedInTx?: (tx: Db, runId: string, now: number) => Promise<void>
    },
  ): Promise<TaskRunRow> {
    const runId = newId('run')
    let effectivePrompt = job.prompt
    if (extra?.promptAppend !== undefined && extra.promptAppend !== null && extra.promptAppend.trim() !== '') {
      const trimmedAppend = extra.promptAppend.trim()
      if (trimmedAppend.length > MAX_IM_PROMPT_APPEND_CHARS) {
        throw new HttpError(
          400,
          'prompt_append_too_long',
          `IM appended prompt exceeds maximum length of ${String(MAX_IM_PROMPT_APPEND_CHARS)} characters`,
        )
      }
      const header = extra.promptAppendHeader?.trim() || 'IM 附加说明'
      effectivePrompt = `${job.prompt}\n\n[${header}]\n${trimmedAppend}`
    } else if (extra?.promptOverride !== undefined && extra.promptOverride !== null && extra.promptOverride.trim() !== '') {
      effectivePrompt = extra.promptOverride.trim().slice(0, MAX_RUN_PROMPT_CHARS)
    }
    const insertRun = async (targetDb: Db): Promise<void> => {
      await targetDb.run(
        `INSERT INTO task_runs (
          id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
          im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id, im_reply_handle_json,
          required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
          allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files, security_profile,
          permission_mode, timeout_seconds, archive_kb_space_id, archive_kb_prefix,
          gateway_key_sealed, dsh_session_id, prompt, status, attempt, max_attempts,
          lease_token, lease_expires_at, lease_heartbeat_at, exit_code, exit_signal,
          timed_out, cancelled, final_reason, error_summary, queued_at, queue_entered_at, started_at, finished_at,
          input_tokens, cache_read_tokens, output_tokens, cost_micros, mcp_calls, denial_count
        ) VALUES (
          $1, $2, $3, $4, $5, $6, NULL, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17,
          $18, $19, $20, $21,
          $22, $23, $24, $25,
          NULL, NULL, $26, 'queued', 0, $27,
          NULL, NULL, NULL, NULL, NULL,
          0, 0, NULL, NULL, $28, $28, NULL, NULL,
          0, 0, 0, 0, 0, 0
        )`,
        [
          runId, tenantId, job.id, triggerKind, triggeredBy, job.owner_user_id, job.target_device_id,
          extra?.imProvider ?? null, extra?.imChatId ?? null, extra?.imAccountId ?? null, extra?.imThreadId ?? null, extra?.imSessionId ?? null, extra?.imReplyHandleJson ?? null,
          job.runner_labels_json, job.allowed_models_json, job.default_model, job.allowed_mcp_ids_json,
          job.allowed_skill_ids_json, job.allowed_kb_space_ids_json, job.kb_preload_files, job.security_profile,
          job.permission_mode, job.timeout_seconds, job.archive_kb_space_id, job.archive_kb_prefix,
          effectivePrompt, job.max_attempts, now,
        ],
      )
    }
    if (extra?.onInsertedInTx !== undefined) {
      const onInsertedInTx = extra.onInsertedInTx
      await retryTransaction(db, async (tx) => {
        await insertRun(tx)
        await onInsertedInTx(tx, runId, now)
      }, { isolation: 'read_committed' })
    } else {
      await insertRun(db)
    }
    return (await getRun(runId)) as TaskRunRow
  }

  async function listPersonalJobsByOwner(
    ownerUserId: string,
    options: {
      sourceDeviceId?: string
      cursor?: { updatedAt: number; id: string }
      limit?: number
    } = {},
  ): Promise<ScheduledJobRow[]> {
    const limit = Math.max(1, Math.min(201, Math.floor(options.limit ?? 200)))
    const params: Param[] = [tenantId, ownerUserId]
    const clauses: string[] = [
      'tenant_id = $1',
      'owner_user_id = $2',
      "source_kind = 'personal_synced'",
    ]
    if (options.sourceDeviceId !== undefined && options.sourceDeviceId.trim() !== '') {
      params.push(options.sourceDeviceId.trim())
      clauses.push(`source_device_id = $${String(params.length)}`)
    }
    if (options.cursor !== undefined) {
      params.push(options.cursor.updatedAt, options.cursor.id)
      const uIdx = String(params.length - 1)
      const idIdx = String(params.length)
      clauses.push(`(updated_at < $${uIdx} OR (updated_at = $${uIdx} AND id < $${idIdx}))`)
    }
    params.push(limit)
    return db.all<ScheduledJobRow>(
      `SELECT * FROM scheduled_jobs
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, id DESC
       LIMIT $${String(params.length)}`,
      params,
    )
  }

  async function summarizePersonalJobDevices(ownerUserId: string): Promise<{
    totalCount: number
    sourceDevices: Array<{ deviceId: string; hostname: string | null; count: number }>
  }> {
    const rows = await db.all<{ source_device_id: string | null; hostname: string | null; n: number }>(
      `SELECT sj.source_device_id, d.hostname, COUNT(*) AS n
       FROM scheduled_jobs sj
       LEFT JOIN devices d ON d.tenant_id = sj.tenant_id AND d.id = sj.source_device_id
       WHERE sj.tenant_id = $1 AND sj.owner_user_id = $2 AND sj.source_kind = 'personal_synced'
       GROUP BY sj.source_device_id, d.hostname
       ORDER BY COUNT(*) DESC, sj.source_device_id ASC`,
      [tenantId, ownerUserId],
    )
    let totalCount = 0
    const sourceDevices: Array<{ deviceId: string; hostname: string | null; count: number }> = []
    for (const row of rows) {
      const count = Number(row.n ?? 0)
      totalCount += count
      if (row.source_device_id !== null && row.source_device_id !== '') {
        sourceDevices.push({ deviceId: row.source_device_id, hostname: row.hostname ?? null, count })
      }
    }
    return { totalCount, sourceDevices }
  }

  interface NormalizedPersonalScheduleEntry {
    externalScheduleId: string
    name: string
    prompt: string
    scheduleKind: ScheduleKind
    scheduleExpr: string
    timeZone: string
    enabled: number
    nextRunAt: number | null
    lastRunAt: number | null
  }

  function normalizePersonalScheduleEntries(
    entries: readonly PersonalScheduleSyncEntry[],
  ): { normalizedEntries: NormalizedPersonalScheduleEntry[]; seenExt: Set<string> } {
    if (!Array.isArray(entries) || entries.length > 500) {
      throw new HttpError(400, 'invalid_personal_schedules')
    }
    const normalizedEntries: NormalizedPersonalScheduleEntry[] = []
    const seenExt = new Set<string>()
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') throw new HttpError(400, 'invalid_personal_schedules')
      const extId = typeof entry.externalScheduleId === 'string' ? entry.externalScheduleId.trim() : ''
      const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, 120) : ''
      const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim().slice(0, 16_000) : ''
      if (extId === '' || extId.length > 128 || seenExt.has(extId) || name === '' || prompt === '') {
        throw new HttpError(400, 'invalid_personal_schedules')
      }
      if (!(SCHEDULE_KINDS as readonly string[]).includes(entry.scheduleKind)) {
        throw new HttpError(400, 'invalid_schedule_kind')
      }
      const scheduleExpr = typeof entry.scheduleExpr === 'string' && entry.scheduleExpr.trim() !== ''
        ? entry.scheduleExpr.trim().slice(0, 4096)
        : '{}'
      const timeZone = typeof entry.timeZone === 'string' && entry.timeZone.trim() !== ''
        ? entry.timeZone.trim().slice(0, 100)
        : 'UTC'
      const isActive = entry.status === 'active'
      const parsedNext = isActive && typeof entry.scheduledAt === 'string' ? Date.parse(entry.scheduledAt) : Number.NaN
      const nextRunAt = isActive && isSafeScheduleEpochMs(parsedNext) ? parsedNext : null
      const parsedLast = typeof entry.lastDeliveryAt === 'string' ? Date.parse(entry.lastDeliveryAt) : Number.NaN
      const lastRunAt = isSafeScheduleEpochMs(parsedLast) ? parsedLast : null
      seenExt.add(extId)
      normalizedEntries.push({
        externalScheduleId: extId,
        name,
        prompt,
        scheduleKind: entry.scheduleKind,
        scheduleExpr,
        timeZone,
        enabled: isActive ? 1 : 0,
        nextRunAt,
        lastRunAt,
      })
    }
    return { normalizedEntries, seenExt }
  }

  function filterValidDisableResults(
    disableResults: readonly PersonalScheduleDisableResult[] | undefined,
  ): PersonalScheduleDisableResult[] {
    if (!Array.isArray(disableResults)) return []
    return disableResults.filter(
      (r): r is PersonalScheduleDisableResult =>
        r !== null && typeof r === 'object' && typeof r.externalScheduleId === 'string' && r.externalScheduleId.trim() !== '',
    )
  }

  function decodePersonalScheduleChunkPayload(rawJson: string): {
    entries: PersonalScheduleSyncEntry[]
    disableResults: PersonalScheduleDisableResult[]
  } {
    const parsed: unknown = JSON.parse(rawJson)
    if (Array.isArray(parsed)) {
      return { entries: parsed as PersonalScheduleSyncEntry[], disableResults: [] }
    }
    if (parsed !== null && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      if (Array.isArray(rec['entries'])) {
        return {
          entries: rec['entries'] as PersonalScheduleSyncEntry[],
          disableResults: filterValidDisableResults(rec['disableResults'] as PersonalScheduleDisableResult[] | undefined),
        }
      }
    }
    throw new HttpError(400, 'invalid_personal_schedules')
  }

  async function applyDisableResultsAndSnapshotInTx(
    tx: Db,
    userId: string,
    trimmedDeviceId: string,
    normalizedEntries: readonly NormalizedPersonalScheduleEntry[],
    seenExt: ReadonlySet<string>,
    validDisableResults: readonly PersonalScheduleDisableResult[],
    now: number,
  ): Promise<{ synced: number; disableExternalIds: string[] }> {
    const disableExternalIds: string[] = []
    for (const result of validDisableResults) {
      const extId = result.externalScheduleId.trim()
      await tx.run(
        `UPDATE scheduled_jobs
         SET last_run_status = $1, updated_at = $2
         WHERE tenant_id = $3 AND owner_user_id = $4 AND source_kind = 'personal_synced'
           AND source_device_id = $5 AND external_schedule_id = $6`,
        [result.ok ? 'admin_disabled' : `admin_disable_failed:${result.code ?? 'error'}`, now, tenantId, userId, trimmedDeviceId, extId],
      )
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'device',
        actorId: userId,
        action: result.ok ? 'schedule.personal_disabled_confirmed' : 'schedule.personal_disable_failed',
        target: extId,
        detail: {
          sourceDeviceId: trimmedDeviceId,
          ok: result.ok,
          ...(result.code !== undefined ? { code: result.code } : {}),
          ...(result.error !== undefined ? { error: result.error.slice(0, 300) } : {}),
        },
      })
    }

    const existingRows = await tx.all<{
      id: string
      external_schedule_id: string | null
      last_run_status: string | null
    }>(
      `SELECT id, external_schedule_id, last_run_status
       FROM scheduled_jobs
       WHERE tenant_id = $1 AND owner_user_id = $2 AND source_kind = 'personal_synced' AND source_device_id = $3`,
      [tenantId, userId, trimmedDeviceId],
    )
    const byExt = new Map<string, { id: string; last_run_status: string | null }>()
    for (const row of existingRows) {
      if (row.external_schedule_id !== null) {
        byExt.set(row.external_schedule_id, { id: row.id, last_run_status: row.last_run_status })
      }
    }

    for (const item of normalizedEntries) {
      const existing = byExt.get(item.externalScheduleId)
      if (existing !== undefined) {
        const pendingAdminDisable = existing.last_run_status === 'admin_disable_requested'
        if (pendingAdminDisable && item.enabled === 1) {
          disableExternalIds.push(item.externalScheduleId)
        }
        await tx.run(
          `UPDATE scheduled_jobs
           SET name = $1, prompt = $2, schedule_kind = $3, schedule_expr = $4, time_zone = $5,
               enabled = $6, next_run_at = $7, last_run_at = COALESCE($8, last_run_at),
               last_run_status = CASE WHEN $9 = 1 AND $10 = 0 THEN 'admin_disabled' ELSE last_run_status END,
               updated_at = $11
           WHERE tenant_id = $12 AND id = $13`,
          [
            item.name,
            item.prompt,
            item.scheduleKind,
            item.scheduleExpr,
            item.timeZone,
            pendingAdminDisable ? 0 : item.enabled,
            pendingAdminDisable ? null : item.nextRunAt,
            item.lastRunAt,
            pendingAdminDisable ? 1 : 0,
            item.enabled,
            now,
            tenantId,
            existing.id,
          ],
        )
      } else {
        const id = newId('job')
        await tx.run(
          `INSERT INTO scheduled_jobs (
             id, tenant_id, name, source_kind, owner_user_id, source_device_id, external_schedule_id,
             prompt, schedule_kind, schedule_expr, time_zone, target_device_id, runner_labels_json,
             allowed_models_json, default_model, allowed_mcp_ids_json, allowed_skill_ids_json,
             allowed_kb_space_ids_json, kb_preload_files, security_profile, permission_mode,
             max_concurrency, overlap_policy, max_attempts, timeout_seconds, archive_kb_space_id,
             archive_kb_prefix, notify_policy, enabled, next_run_at, last_run_at, last_run_status,
             created_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, 'personal_synced', $4, $5, $6,
             $7, $8, $9, $10, $5, '[]',
             NULL, NULL, '[]', NULL,
             '[]', 0, 'standard', 'workspace-write',
             1, 'skip', 1, 1800, NULL,
             NULL, 'on_failure', $11, $12, $13, NULL,
             $4, $14, $14
           )`,
          [
            id, tenantId, item.name, userId, trimmedDeviceId, item.externalScheduleId,
            item.prompt, item.scheduleKind, item.scheduleExpr, item.timeZone,
            item.enabled, item.nextRunAt, item.lastRunAt, now,
          ],
        )
      }
    }

    for (const [extId, row] of byExt.entries()) {
      if (!seenExt.has(extId)) {
        await tx.run('DELETE FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2', [tenantId, row.id])
      }
    }

    return { synced: normalizedEntries.length, disableExternalIds }
  }

  async function applyDisableResultsAndSnapshot(
    userId: string,
    trimmedDeviceId: string,
    normalizedEntries: readonly NormalizedPersonalScheduleEntry[],
    seenExt: ReadonlySet<string>,
    disableResults: readonly PersonalScheduleDisableResult[] | undefined,
    now: number,
  ): Promise<{ synced: number; disableExternalIds: string[] }> {
    const validDisableResults = filterValidDisableResults(disableResults)
    const deviceLockId = leaderLockId(tenantId, 'personal_sched:' + trimmedDeviceId)
    return retryTransaction(db, async (tx) => {
      await acquireXactAdvisoryLock(tx, deviceLockId)
      const devLock = await tx.run(
        "UPDATE devices SET last_seen_at = last_seen_at WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'active'",
        [tenantId, trimmedDeviceId, userId],
      )
      if (devLock !== 1) throw new HttpError(403, 'device_forbidden')
      return applyDisableResultsAndSnapshotInTx(
        tx,
        userId,
        trimmedDeviceId,
        normalizedEntries,
        seenExt,
        validDisableResults,
        now,
      )
    }, { isolation: 'read_committed' })
  }

  async function syncPersonalSchedules(
    userId: string,
    sourceDeviceId: string,
    entries: readonly PersonalScheduleSyncEntry[],
    disableResults?: readonly PersonalScheduleDisableResult[],
    now = Date.now(),
  ): Promise<{ synced: number; disableExternalIds: string[] }> {
    const trimmedDeviceId = sourceDeviceId.trim()
    if (trimmedDeviceId === '') throw new HttpError(400, 'invalid_source_device_id')

    const dev = await db.get<{ user_id: string; status: string }>(
      'SELECT user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
      [tenantId, trimmedDeviceId],
    )
    if (dev === undefined || dev.user_id !== userId || dev.status !== 'active') {
      throw new HttpError(403, 'device_forbidden')
    }

    const { normalizedEntries, seenExt } = normalizePersonalScheduleEntries(entries)
    return applyDisableResultsAndSnapshot(userId, trimmedDeviceId, normalizedEntries, seenExt, disableResults, now)
  }

  async function syncPersonalScheduleChunk(
    userId: string,
    sourceDeviceId: string,
    input: {
      syncId: string
      chunkIndex: number
      totalChunks: number
      entries: readonly PersonalScheduleSyncEntry[]
      disableResults?: readonly PersonalScheduleDisableResult[]
    },
    now = Date.now(),
  ): Promise<{
    staged: boolean
    receivedChunks: number
    totalChunks: number
    synced?: number
    disableExternalIds?: string[]
  }> {
    const trimmedDeviceId = sourceDeviceId.trim()
    if (trimmedDeviceId === '') throw new HttpError(400, 'invalid_source_device_id')
    const syncId = typeof input.syncId === 'string' ? input.syncId.trim() : ''
    if (!/^[A-Za-z0-9._:-]{1,64}$/u.test(syncId)) {
      throw new HttpError(400, 'invalid_sync_id', 'syncId must be 1..64 safe characters')
    }
    if (!Number.isSafeInteger(input.totalChunks) || input.totalChunks < 1 || input.totalChunks > 64) {
      throw new HttpError(400, 'invalid_chunk_count', 'totalChunks must be 1..64')
    }
    if (!Number.isSafeInteger(input.chunkIndex) || input.chunkIndex < 0 || input.chunkIndex >= input.totalChunks) {
      throw new HttpError(400, 'invalid_chunk_index', 'chunkIndex out of range')
    }

    const dev = await db.get<{ user_id: string; status: string }>(
      'SELECT user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
      [tenantId, trimmedDeviceId],
    )
    if (dev === undefined || dev.user_id !== userId || dev.status !== 'active') {
      throw new HttpError(403, 'device_forbidden')
    }

    normalizePersonalScheduleEntries(input.entries)
    const validChunkDisableResults = filterValidDisableResults(input.disableResults)
    const expiresAt = now + 5 * 60_000
    const entriesJson = JSON.stringify({
      v: 2,
      entries: input.entries,
      ...(validChunkDisableResults.length > 0 ? { disableResults: validChunkDisableResults } : {}),
    })
    const deviceLockId = leaderLockId(tenantId, 'personal_sched:' + trimmedDeviceId)

    try {
      return await retryTransaction(db, async (tx) => {
        await acquireXactAdvisoryLock(tx, deviceLockId)
        const devLock = await tx.run(
          "UPDATE devices SET last_seen_at = last_seen_at WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'active'",
          [tenantId, trimmedDeviceId, userId],
        )
        if (devLock !== 1) throw new HttpError(403, 'device_forbidden')

        await tx.run(
          `INSERT INTO personal_schedule_sync_chunks (
             tenant_id, user_id, source_device_id, sync_id, chunk_index, total_chunks,
             entries_json, created_at, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (tenant_id, user_id, source_device_id, sync_id, chunk_index) DO UPDATE SET
             total_chunks = EXCLUDED.total_chunks,
             entries_json = EXCLUDED.entries_json,
             expires_at = EXCLUDED.expires_at`,
          [tenantId, userId, trimmedDeviceId, syncId, input.chunkIndex, input.totalChunks, entriesJson, now, expiresAt],
        )
        const stagedState = await tx.all<{ chunk_index: number; total_chunks: number; entries_json: string }>(
          `SELECT chunk_index, total_chunks, entries_json
           FROM personal_schedule_sync_chunks
           WHERE tenant_id = $1 AND user_id = $2 AND source_device_id = $3 AND sync_id = $4
           ORDER BY chunk_index ASC`,
          [tenantId, userId, trimmedDeviceId, syncId],
        )
        if (stagedState.some((r) => Number(r.total_chunks) !== input.totalChunks)) {
          throw new HttpError(400, 'inconsistent_chunk_count', 'conflicting totalChunks for syncId')
        }
        if (stagedState.length < input.totalChunks) {
          return { staged: true, receivedChunks: stagedState.length, totalChunks: input.totalChunks }
        }
        for (let i = 0; i < input.totalChunks; i += 1) {
          if (Number(stagedState[i]?.chunk_index) !== i) {
            return { staged: true, receivedChunks: stagedState.length, totalChunks: input.totalChunks }
          }
        }

        const assembledEntries: PersonalScheduleSyncEntry[] = []
        const mergedDisableByExt = new Map<string, PersonalScheduleDisableResult>()
        for (const chunk of stagedState) {
          const decoded = decodePersonalScheduleChunkPayload(chunk.entries_json)
          for (const item of decoded.entries) assembledEntries.push(item)
          for (const res of decoded.disableResults) {
            mergedDisableByExt.set(res.externalScheduleId.trim(), res)
          }
        }
        const { normalizedEntries, seenExt } = normalizePersonalScheduleEntries(assembledEntries)
        const deletedChunks = await tx.run(
          'DELETE FROM personal_schedule_sync_chunks WHERE tenant_id = $1 AND user_id = $2 AND source_device_id = $3 AND sync_id = $4',
          [tenantId, userId, trimmedDeviceId, syncId],
        )
        if (deletedChunks !== input.totalChunks) {
          return { staged: true, receivedChunks: 0, totalChunks: input.totalChunks }
        }
        const committed = await applyDisableResultsAndSnapshotInTx(
          tx,
          userId,
          trimmedDeviceId,
          normalizedEntries,
          seenExt,
          [...mergedDisableByExt.values()],
          now,
        )
        return {
          staged: false,
          receivedChunks: input.totalChunks,
          totalChunks: input.totalChunks,
          synced: committed.synced,
          disableExternalIds: committed.disableExternalIds,
        }
      }, { isolation: 'read_committed' })
    } catch (err) {
      if (err instanceof HttpError && (err.code === 'inconsistent_chunk_count' || err.code === 'invalid_personal_schedules' || err.code === 'too_many_personal_schedules')) {
        await db.run(
          'DELETE FROM personal_schedule_sync_chunks WHERE tenant_id = $1 AND user_id = $2 AND source_device_id = $3 AND sync_id = $4',
          [tenantId, userId, trimmedDeviceId, syncId],
        ).catch(() => undefined)
      }
      throw err
    }
  }

  async function requestDisablePersonalSchedule(jobId: string, actorId: string, now = Date.now()): Promise<ScheduledJobRow> {
    const job = await getJob(jobId)
    if (job === undefined) throw new HttpError(404, 'schedule_not_found')
    if (job.source_kind !== 'personal_synced') {
      throw new HttpError(400, 'not_a_personal_schedule')
    }
    await db.run(
      `UPDATE scheduled_jobs
       SET enabled = 0, next_run_at = NULL, last_run_status = 'admin_disable_requested', updated_at = $1
       WHERE tenant_id = $2 AND id = $3 AND source_kind = 'personal_synced'`,
      [now, tenantId, jobId],
    )
    await store.audit({
      actorType: 'admin',
      actorId,
      action: 'schedule.personal_disable_requested',
      target: jobId,
      detail: {
        ownerUserId: job.owner_user_id,
        sourceDeviceId: job.source_device_id ?? '',
        externalScheduleId: job.external_schedule_id ?? '',
      },
    })
    const updated = await getJob(jobId)
    if (updated === undefined) throw new HttpError(404, 'schedule_not_found')
    return updated
  }

  async function listManagedJobsByServiceOwner(humanOwnerUserId: string): Promise<Array<ScheduledJobRow & { serviceAccountName: string }>> {
    const svcs = await listOwnedServiceAccounts(humanOwnerUserId)
    if (svcs.length === 0) return []
    const svcNameById = new Map(svcs.map((s) => [s.id, s.name]))
    const ph = svcs.map((_, i) => '$' + String(i + 2)).join(', ')
    const rows = await db.all<ScheduledJobRow>(
      `SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND source_kind = 'managed' AND owner_user_id IN (${ph}) ORDER BY created_at DESC`,
      [tenantId, ...svcs.map((s) => s.id)],
    )
    return rows.map((r) => ({ ...r, serviceAccountName: svcNameById.get(r.owner_user_id) ?? r.owner_user_id }))
  }

  return {
    listJobs,
    saveJob,
    deleteJob,
    enqueueRunForJob,
    listPersonalJobsByOwner,
    summarizePersonalJobDevices,
    syncPersonalSchedules,
    syncPersonalScheduleChunk,
    requestDisablePersonalSchedule,
    listManagedJobsByServiceOwner,
  }
}

export type AutomationJobOps = ReturnType<typeof createAutomationJobOps>
