import type { TaskRunArtifactRecord } from '../artifacts.ts'
import { openArtifactStream } from '../artifacts.ts'
import { newId } from '../crypto.ts'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import type { User } from '../store.ts'
import {
  MAX_POLL_CURSORS,
  MAX_POST_ACTION_ATTEMPTS,
  POST_ACTION_CLAIM_LEASE_MS,
  datePrefix,
  parseJsonStringArray,
  type AutomationBaseContext,
  type PostActionKind,
  type ScheduledJobRow,
  type TaskRunPostActionRow,
  type TaskRunRow,
} from './types.ts'

export function createAutomationSharedOps(base: AutomationBaseContext) {
  const {
    deps,
    db,
    tenantId,
    artifactsDir,
    store,
    composer,
    metering,
    knowledgeStore,
    gateway,
    sealer,
    revokeRetryState,
  } = base
  const {
    onRunTerminal,
    onCloseRunBrowser,
    onNotifyRunTerminal,
    onAdvanceImSession,
  } = deps

  function rememberPollCursor(
    map: Map<string, { queuedAt: number; id: string }>,
    key: string,
    cursor: { queuedAt: number; id: string } | undefined,
  ): void {
    map.delete(key)
    if (cursor === undefined) return
    map.set(key, cursor)
    if (map.size > MAX_POLL_CURSORS) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }

  const emitRunTerminal = (run: TaskRunRow | undefined): void => {
    if (run === undefined) return
    const hasSplit = onCloseRunBrowser !== undefined || onNotifyRunTerminal !== undefined || onAdvanceImSession !== undefined
    if (!hasSplit && onRunTerminal === undefined) return
    void Promise.resolve().then(async () => {
      if (hasSplit) {
        if (onCloseRunBrowser !== undefined) {
          await Promise.resolve(onCloseRunBrowser(run.id)).catch(() => undefined)
        }
        if (run.status === 'handed_off') return
        if (onNotifyRunTerminal !== undefined) {
          await Promise.resolve(onNotifyRunTerminal(run)).catch(() => undefined)
        }
        if (onAdvanceImSession !== undefined) {
          await Promise.resolve(onAdvanceImSession(run)).catch(() => undefined)
        }
        return
      }
      if (onRunTerminal !== undefined) {
        await onRunTerminal(run)
      }
    }).catch((err: unknown) => {
      console.warn('[automation] onRunTerminal callback failed:', run.id, err instanceof Error ? err.message : String(err))
    })
  }

  async function isUserInDepartmentSubtree(userDeptId: string | null, runnerDeptId: string | null): Promise<boolean> {
    if (runnerDeptId === null || runnerDeptId === '') return true
    if (userDeptId === null || userDeptId === '') return false
    const chain = await store.departmentChain(userDeptId)
    return chain.includes(runnerDeptId)
  }

  async function revokeRunCredentials(
    runId: string,
    sealedGatewayKey?: string | null,
    options?: { auditFailure?: boolean; attempt?: number },
  ): Promise<boolean> {
    let rawSealed = sealedGatewayKey !== undefined && sealedGatewayKey !== null && sealedGatewayKey !== ''
      ? sealedGatewayKey
      : undefined
    if (rawSealed === undefined) {
      const row = await db.get<{ gateway_key_sealed: string | null }>(
        'SELECT gateway_key_sealed FROM task_runs WHERE tenant_id = $1 AND id = $2',
        [tenantId, runId],
      )
      if (row?.gateway_key_sealed !== undefined && row?.gateway_key_sealed !== null && row.gateway_key_sealed !== '') {
        rawSealed = row.gateway_key_sealed
      }
    }
    let keyToRevoke: string | undefined
    if (rawSealed !== undefined) {
      try {
        keyToRevoke = sealer.open(rawSealed)
      } catch (openErr) {
        console.warn('[automation] failed to decrypt sealed gateway key for run', runId, openErr)
        await store.audit({
          actorType: 'system',
          action: 'gateway.key.decrypt_failed',
          target: runId,
          detail: { reason: openErr instanceof Error ? openErr.message : String(openErr) },
        }).catch(() => undefined)
      }
    }
    await db.run('DELETE FROM proxy_keys WHERE tenant_id = $1 AND run_id = $2', [tenantId, runId])
    await knowledgeStore.revokeRunToken(runId)
    await db.run('UPDATE task_runs SET gateway_key_hash = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, runId])
    let clearSealed = true
    if (keyToRevoke !== undefined && gateway !== undefined && gateway.kind === 'litellm') {
      try {
        await gateway.revoke(keyToRevoke)
      } catch (err) {
        clearSealed = false
        console.warn('[automation] failed to revoke LiteLLM virtual key for run', runId, err)
        if (options?.auditFailure !== false) {
          await store.audit({
            actorType: 'system',
            action: 'gateway.key.revoke_failed',
            target: runId,
            detail: {
              gateway: gateway.kind,
              ...(options?.attempt !== undefined ? { attempt: options.attempt } : {}),
              reason: err instanceof Error ? err.message : String(err),
            },
          }).catch(() => undefined)
        }
      }
    }
    if (clearSealed) {
      await db.run('UPDATE task_runs SET gateway_key_sealed = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, runId])
      await db.run(
        `UPDATE task_run_post_actions
         SET status = 'done', last_error = NULL, updated_at = $1, finished_at = $1
         WHERE tenant_id = $2 AND run_id = $3 AND action_kind = 'litellm_revoke' AND status = 'pending'`,
        [Date.now(), tenantId, runId],
      )
      revokeRetryState.delete(runId)
    }
    return clearSealed
  }

  async function summarizeRunUsageInTx(
    tx: Pick<Db, 'get' | 'all'>,
    runId: string,
  ): Promise<{ inputTokens: number; cacheReadTokens: number; outputTokens: number; costMicros: number; mcpCalls: number }> {
    const llm = await tx.get<{ input_tokens: number; cache_read_tokens: number; output_tokens: number; cost_micros: number }>(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(COALESCE(cost_micros, 0)), 0) AS cost_micros
       FROM gateway_requests WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    )
    const mcp = await tx.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM mcp_requests WHERE tenant_id = $1 AND run_id = $2 AND method = 'tools/call'",
      [tenantId, runId],
    )
    let inputTokens = Number(llm?.input_tokens ?? 0)
    let cacheReadTokens = Number(llm?.cache_read_tokens ?? 0)
    let outputTokens = Number(llm?.output_tokens ?? 0)
    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
      const nonNegInt = (val: unknown): number => {
        const n = typeof val === 'number' ? val : Number(val)
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
      }
      const usageRows = await tx.all<{ payload_json: string }>(
        `SELECT payload_json FROM task_run_events
         WHERE tenant_id = $1 AND run_id = $2 AND channel = 'ledger'
           AND event_type IN ('assistant/message', 'compaction/summary')`,
        [tenantId, runId],
      )
      for (const row of usageRows) {
        let parsed: unknown
        try {
          parsed = JSON.parse(row.payload_json)
        } catch (_malformedUsagePayload) {
          // Malformed event payload JSON is ignored during fallback token aggregation.
          continue
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const usageObj = (parsed as Record<string, unknown>)['usage']
        if (usageObj === null || typeof usageObj !== 'object' || Array.isArray(usageObj)) continue
        const rec = usageObj as Record<string, unknown>
        inputTokens += nonNegInt(rec['inputTokens'] ?? rec['input_tokens'])
        cacheReadTokens += nonNegInt(rec['cacheReadTokens'] ?? rec['cache_read_tokens'])
        outputTokens += nonNegInt(rec['outputTokens'] ?? rec['output_tokens'])
      }
    }
    return {
      inputTokens,
      cacheReadTokens,
      outputTokens,
      costMicros: Number(llm?.cost_micros ?? 0),
      mcpCalls: Number(mcp?.n ?? 0),
    }
  }

  async function summarizeRunUsage(runId: string): Promise<{ inputTokens: number; cacheReadTokens: number; outputTokens: number; costMicros: number; mcpCalls: number }> {
    await metering.flush()
    return summarizeRunUsageInTx(db, runId)
  }

  async function getJob(id: string): Promise<ScheduledJobRow | undefined> {
    return db.get<ScheduledJobRow>('SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function assertArchiveMaintainPermission(
    actorPerson: User | undefined,
    spaceId: string | null,
    prefix: string | null,
  ): Promise<void> {
    if (spaceId === null || spaceId === '') return
    if (actorPerson === undefined) return
    const cleanPrefix = prefix !== null ? prefix.replace(/^\/+|\/+$/g, '') : ''
    const probePath = cleanPrefix !== '' ? cleanPrefix + '/.archive-probe' : '.archive-probe'
    try {
      await knowledgeStore.assertPathPermission(actorPerson, spaceId, probePath, 'maintain')
    } catch {
      throw new HttpError(403, 'kb_archive_forbidden', 'maintain permission required on target knowledge space/prefix')
    }
  }

  async function getRun(id: string): Promise<TaskRunRow | undefined> {
    return db.get<TaskRunRow>('SELECT * FROM task_runs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function listRunArtifacts(runId: string): Promise<TaskRunArtifactRecord[]> {
    return db.all<TaskRunArtifactRecord>(
      'SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2 ORDER BY created_at ASC, rel_path ASC',
      [tenantId, runId],
    )
  }

  async function recordServerOpsEvent(
    runId: string,
    dshSessionId: string | null,
    eventType: string,
    severity: 'info' | 'warn' | 'error',
    payload: Record<string, unknown>,
    now = Date.now(),
  ): Promise<void> {
    const sessionKey = (dshSessionId !== null && dshSessionId !== '' ? dshSessionId : 'server:' + runId)
    const maxRow = await db.get<{ m: number | null }>(
      "SELECT MAX(seq) AS m FROM task_run_events WHERE tenant_id = $1 AND run_id = $2 AND dsh_session_id = $3 AND channel = 'ops' AND format_version = 0",
      [tenantId, runId, sessionKey],
    )
    const nextSeq = Math.max(1, Number(maxRow?.m ?? 0) + 1)
    await db.run(
      `INSERT INTO task_run_events (
        id, tenant_id, run_id, dsh_session_id, channel, format_version, seq, event_type, severity, payload_json, occurred_at, received_at
      ) VALUES ($1, $2, $3, $4, 'ops', 0, $5, $6, $7, $8, $9, $9)
      ON CONFLICT (tenant_id, run_id, dsh_session_id, channel, format_version, seq) DO NOTHING`,
      [newId('evt'), tenantId, runId, sessionKey, nextSeq, eventType, severity, JSON.stringify(payload), now],
    ).catch(() => undefined)
  }

  function parseArchiveResultJson(raw: string | null): { archivedCount: number; archiveWarning?: string } {
    if (raw === null || raw.trim() === '') return { archivedCount: 0 }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (_badJson) {
      // Malformed post-action result_json defaults to zero archivedCount.
      return { archivedCount: 0 }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { archivedCount: 0 }
    const rec = parsed as Record<string, unknown>
    const archivedCount = typeof rec['archivedCount'] === 'number' && Number.isFinite(rec['archivedCount'])
      ? Math.max(0, Math.floor(rec['archivedCount']))
      : 0
    const archiveWarning = typeof rec['archiveWarning'] === 'string' && rec['archiveWarning'] !== ''
      ? rec['archiveWarning']
      : undefined
    return { archivedCount, ...(archiveWarning !== undefined ? { archiveWarning } : {}) }
  }

  async function updateJobLastRunStatus(
    conn: Db,
    jobId: string,
    run: Pick<TaskRunRow, 'id' | 'queued_at'>,
    status: string,
    now: number,
  ): Promise<void> {
    await conn.run(
      `UPDATE scheduled_jobs
       SET last_run_at = $1, last_run_status = $2, updated_at = $1
       WHERE tenant_id = $3 AND id = $4
         AND NOT EXISTS (
           SELECT 1 FROM task_runs newer
           WHERE newer.tenant_id = scheduled_jobs.tenant_id
             AND newer.job_id = scheduled_jobs.id
             AND newer.id <> $5
             AND newer.status IN ('succeeded', 'failed', 'cancelled', 'timed_out')
             AND (newer.queued_at > $6 OR (newer.queued_at = $6 AND newer.id > $5))
         )`,
      [now, status, tenantId, jobId, run.id, Number(run.queued_at)],
    )
  }

  async function executeKbArchiveForRun(
    run: TaskRunRow,
    now: number,
  ): Promise<{ archivedCount: number; archiveWarning?: string }> {
    let archivedCount = 0
    let archiveWarning: string | undefined
    if (run.status !== 'succeeded') {
      return { archivedCount: 0 }
    }
    const targetSpaceId = run.archive_kb_space_id ?? null
    if (targetSpaceId === null || targetSpaceId === '') {
      return { archivedCount: 0 }
    }
    const execUser = await store.user(run.user_id)
    const ownerUser = execUser?.account_kind === 'service' && execUser.owner_user_id !== null
      ? await store.user(execUser.owner_user_id)
      : execUser
    const accountActive = execUser?.status === 'active'
      && (execUser.account_kind !== 'service' || ownerUser?.status === 'active')
    const prefix = (run.archive_kb_prefix ?? '').replace(/^\/+|\/+$/g, '')
    const probePath = prefix !== '' ? prefix + '/.archive-probe' : '.archive-probe'
    let canArchive = false
    if (accountActive && execUser !== undefined) {
      try {
        await knowledgeStore.assertPathPermission(execUser, targetSpaceId, probePath, 'maintain')
        canArchive = true
      } catch (_permErr) {
        // Maintain permission was revoked before run completion; skip archiving.
        canArchive = false
      }
    }
    if (!accountActive || execUser === undefined || !canArchive) {
      archiveWarning = !accountActive ? 'archive_account_inactive' : 'archive_permission_revoked'
      await store.audit({
        actorType: 'system',
        action: 'run.archive_skipped',
        target: run.id,
        detail: { spaceId: targetSpaceId, reason: archiveWarning },
      })
      await recordServerOpsEvent(run.id, run.dsh_session_id, 'run.archive_skipped', 'warn', {
        spaceId: targetSpaceId,
        reason: archiveWarning,
      }, now)
      return { archivedCount: 0, archiveWarning }
    }
    const artifacts = await listRunArtifacts(run.id)
    const archiveStamp = run.finished_at !== null ? Number(run.finished_at) : now
    const retryableErrors: string[] = []
    for (const art of artifacts) {
      if (art.kb_document_id !== null && art.kb_document_id !== '') {
        archivedCount += 1
        continue
      }
      const targetRelPath = [prefix, datePrefix(archiveStamp), run.id, art.rel_path].filter(Boolean).join('/')
      const existingDoc = await db.get<{ id: string; sha256: string }>(
        'SELECT id, sha256 FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path = $3 AND deleted_at IS NULL',
        [tenantId, targetSpaceId, targetRelPath],
      )
      if (existingDoc !== undefined && existingDoc.sha256 === art.sha256) {
        await db.run(
          'UPDATE task_run_artifacts SET kb_space_id = $1, kb_document_id = $2 WHERE tenant_id = $3 AND id = $4',
          [targetSpaceId, existingDoc.id, tenantId, art.id],
        )
        archivedCount += 1
        continue
      }
      const opened = await openArtifactStream(db, tenantId, artifactsDir, art.sha256)
      if (opened === undefined) {
        const missingReason = `artifact_missing:${art.rel_path}`
        retryableErrors.push(missingReason)
        await recordServerOpsEvent(run.id, run.dsh_session_id, 'run.archive_retry_pending', 'warn', {
          spaceId: targetSpaceId,
          artifactId: art.id,
          relPath: art.rel_path,
          reason: missingReason,
        }, now)
        continue
      }
      try {
        const staged = await knowledgeStore.stageStreamToTemp(opened.stream, {
          spaceId: targetSpaceId,
          relPath: targetRelPath,
        })
        try {
          const saved = await knowledgeStore.saveUploadedDocument({
            spaceId: targetSpaceId,
            relPath: targetRelPath,
            title: art.rel_path.split('/').at(-1) ?? art.rel_path,
            staged,
            actorId: execUser.id,
            tags: ['auto-run', run.id],
            summary: `自动任务输出文件（${run.id}）`,
            bumpRevision: true,
          })
          await db.run(
            'UPDATE task_run_artifacts SET kb_space_id = $1, kb_document_id = $2 WHERE tenant_id = $3 AND id = $4',
            [targetSpaceId, saved.document.id, tenantId, art.id],
          )
          archivedCount += 1
        } finally {
          await knowledgeStore.cleanupStagedBlob(staged)
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        if (err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          archiveWarning = reason
          await store.audit({
            actorType: 'system',
            action: 'run.archive_skipped',
            target: run.id,
            detail: { spaceId: targetSpaceId, artifactId: art.id, reason },
          })
          await recordServerOpsEvent(run.id, run.dsh_session_id, 'run.archive_skipped', 'warn', {
            spaceId: targetSpaceId,
            artifactId: art.id,
            relPath: art.rel_path,
            reason,
          }, now)
        } else {
          retryableErrors.push(reason)
          await recordServerOpsEvent(run.id, run.dsh_session_id, 'run.archive_retry_pending', 'warn', {
            spaceId: targetSpaceId,
            artifactId: art.id,
            relPath: art.rel_path,
            reason,
          }, now)
        }
      }
    }
    if (retryableErrors.length > 0) {
      const retryErr = Object.assign(
        new Error(`archive_retry_pending: ${retryableErrors.slice(0, 3).join('; ')}`),
        { archivedCount, retryableErrors },
      )
      throw retryErr
    }
    return { archivedCount, ...(archiveWarning !== undefined ? { archiveWarning } : {}) }
  }

  async function insertPostActionInTx(tx: Db, runId: string, actionKind: PostActionKind, now: number): Promise<void> {
    await tx.run(
      `INSERT INTO task_run_post_actions (
         id, tenant_id, run_id, action_kind, status, attempts, next_attempt_at,
         last_error, result_json, created_at, updated_at, finished_at
       ) VALUES ($1, $2, $3, $4, 'pending', 0, $5, NULL, NULL, $5, $5, NULL)
       ON CONFLICT (tenant_id, run_id, action_kind) DO NOTHING`,
      [newId('rpa'), tenantId, runId, actionKind, now],
    )
  }

  async function claimAndExecutePostAction(
    runId: string,
    actionKind: PostActionKind,
    now = Date.now(),
  ): Promise<{ done: boolean; resultJson: string | null }> {
    const row = await db.get<TaskRunPostActionRow>(
      'SELECT * FROM task_run_post_actions WHERE tenant_id = $1 AND run_id = $2 AND action_kind = $3',
      [tenantId, runId, actionKind],
    )
    if (row === undefined) return { done: true, resultJson: null }
    if (row.status === 'done' || row.status === 'failed') {
      return { done: true, resultJson: row.result_json }
    }
    const claimUntil = now + POST_ACTION_CLAIM_LEASE_MS
    const claimed = await db.run(
      `UPDATE task_run_post_actions
       SET next_attempt_at = $1, attempts = attempts + 1, updated_at = $2
       WHERE tenant_id = $3 AND id = $4 AND status = 'pending' AND next_attempt_at <= $2`,
      [claimUntil, now, tenantId, row.id],
    )
    if (claimed !== 1) return { done: false, resultJson: row.result_json }
    const nextAttempts = Number(row.attempts) + 1
    try {
      const freshRun = await getRun(runId)
      let resultJson: string | null = null
      if (freshRun !== undefined) {
        if (actionKind === 'kb_archive') {
          const archived = await executeKbArchiveForRun(freshRun, now)
          resultJson = JSON.stringify(archived)
        } else if (actionKind === 'im_notify') {
          if (freshRun.status !== 'handed_off') {
            if (onNotifyRunTerminal !== undefined) {
              await onNotifyRunTerminal(freshRun)
            } else if (onAdvanceImSession === undefined && onRunTerminal !== undefined) {
              await onRunTerminal(freshRun)
            }
          }
        } else if (actionKind === 'im_session_advance') {
          if (freshRun.status !== 'handed_off' && onAdvanceImSession !== undefined) {
            await onAdvanceImSession(freshRun)
          }
        } else if (actionKind === 'litellm_revoke') {
          if (freshRun.gateway_key_sealed !== null && freshRun.gateway_key_sealed !== '') {
            const shouldAudit = nextAttempts === 1
              || nextAttempts === 3
              || nextAttempts === 5
              || (nextAttempts >= 10 && nextAttempts % 10 === 0)
            const ok = await revokeRunCredentials(freshRun.id, freshRun.gateway_key_sealed, {
              auditFailure: shouldAudit,
              attempt: nextAttempts,
            })
            if (!ok) throw new Error('litellm_revoke_failed')
          }
        }
      }
      const doneAt = Date.now()
      const markedDone = await db.run(
        `UPDATE task_run_post_actions
         SET status = 'done', result_json = $1, last_error = NULL, updated_at = $2, finished_at = $2
         WHERE tenant_id = $3 AND id = $4 AND status = 'pending' AND next_attempt_at = $5 AND attempts = $6`,
        [resultJson, doneAt, tenantId, row.id, claimUntil, nextAttempts],
      )
      return { done: markedDone === 1, resultJson }
    } catch (err: unknown) {
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 500)
      const failAt = Date.now()
      const partialArchived = typeof err === 'object' && err !== null && 'archivedCount' in err && typeof (err as { archivedCount?: unknown }).archivedCount === 'number'
        ? Math.max(0, Math.floor((err as { archivedCount: number }).archivedCount))
        : undefined
      const partialResultJson = actionKind === 'kb_archive'
        ? JSON.stringify({ archivedCount: partialArchived ?? 0, archiveWarning: errMsg })
        : null
      if (nextAttempts >= MAX_POST_ACTION_ATTEMPTS) {
        const markedFailed = await db.run(
          `UPDATE task_run_post_actions
           SET status = 'failed', result_json = COALESCE($1, result_json), last_error = $2, updated_at = $3, finished_at = $3
           WHERE tenant_id = $4 AND id = $5 AND status = 'pending' AND next_attempt_at = $6 AND attempts = $7`,
          [partialResultJson, errMsg, failAt, tenantId, row.id, claimUntil, nextAttempts],
        )
        if (markedFailed === 1) {
          await store.audit({
            actorType: 'system',
            action: 'run.post_action_failed',
            target: runId,
            detail: { actionKind, attempts: nextAttempts, error: errMsg },
          }).catch(() => undefined)
        }
      } else {
        const backoffMs = Math.min(15 * 60_000, 5_000 * (2 ** Math.min(nextAttempts - 1, 8)))
        await db.run(
          `UPDATE task_run_post_actions
           SET next_attempt_at = $1, result_json = COALESCE($2, result_json), last_error = $3, updated_at = $4
           WHERE tenant_id = $5 AND id = $6 AND status = 'pending' AND next_attempt_at = $7 AND attempts = $8`,
          [failAt + backoffMs, partialResultJson, errMsg, failAt, tenantId, row.id, claimUntil, nextAttempts],
        )
      }
      return { done: false, resultJson: partialResultJson }
    }
  }

  function kickAsyncPostActions(runId: string, kinds: readonly PostActionKind[]): void {
    for (const kind of kinds) {
      void claimAndExecutePostAction(runId, kind).catch((err: unknown) => {
        console.warn('[automation] async post action failed:', runId, kind, err instanceof Error ? err.message : String(err))
      })
    }
  }

  async function resolveIdempotentArchiveResult(runId: string): Promise<{ archivedCount: number; archiveWarning?: string }> {
    const res = await claimAndExecutePostAction(runId, 'kb_archive')
    if (res.resultJson !== null) return parseArchiveResultJson(res.resultJson)
    const row = await db.get<TaskRunPostActionRow>(
      "SELECT * FROM task_run_post_actions WHERE tenant_id = $1 AND run_id = $2 AND action_kind = 'kb_archive'",
      [tenantId, runId],
    )
    if (row?.result_json !== null && row?.result_json !== undefined) {
      return parseArchiveResultJson(row.result_json)
    }
    if (row?.last_error !== null && row?.last_error !== undefined && row.last_error !== '') {
      return { archivedCount: 0, archiveWarning: row.last_error }
    }
    return { archivedCount: 0 }
  }

  async function isSkillDigestAllowedForRun(person: User, runId: string, sha256Hex: string): Promise<boolean> {
    const run = await getRun(runId)
    if (run === undefined) return false
    const allowedSkillIds = parseJsonStringArray(run.allowed_skill_ids_json)
    const files = await composer.skillBundleFor(person, sha256Hex, allowedSkillIds)
    return files !== undefined
  }

  async function checkArchiveMaintainPermission(
    ownerPerson: User,
    spaceId: string | null,
    prefix: string | null,
  ): Promise<boolean> {
    if (spaceId === null || spaceId === '') return true
    const cleanPrefix = prefix !== null ? prefix.replace(/^\/+|\/+$/g, '') : ''
    const probePath = cleanPrefix !== '' ? cleanPrefix + '/.archive-probe' : '.archive-probe'
    try {
      await knowledgeStore.assertPathPermission(ownerPerson, spaceId, probePath, 'maintain')
      return true
    } catch (_permErr) {
      // Missing maintain permission on archive target space returns false for preview diagnostics.
      return false
    }
  }

  async function listOwnedServiceAccounts(humanOwnerUserId: string): Promise<Array<{ id: string; name: string; status: string; department_id: string | null }>> {
    return db.all<{ id: string; name: string; status: string; department_id: string | null }>(
      `SELECT s.id, s.name, s.status, s.department_id
       FROM users s
       INNER JOIN users o ON o.tenant_id = s.tenant_id AND o.id = s.owner_user_id
       WHERE s.tenant_id = $1
         AND s.account_kind = 'service'
         AND s.owner_user_id = $2
         AND o.account_kind = 'human'
         AND o.status = 'active'
         AND o.role NOT IN ('secadmin', 'auditor')
       ORDER BY s.name ASC`,
      [tenantId, humanOwnerUserId],
    )
  }

  async function isServiceAccountOwnedBy(serviceAccountId: string, humanOwnerUserId: string): Promise<boolean> {
    const row = await db.get<{ id: string }>(
      `SELECT s.id
       FROM users s
       INNER JOIN users o ON o.tenant_id = s.tenant_id AND o.id = s.owner_user_id
       WHERE s.tenant_id = $1
         AND s.id = $2
         AND s.account_kind = 'service'
         AND s.owner_user_id = $3
         AND o.account_kind = 'human'
         AND o.status = 'active'
         AND o.role NOT IN ('secadmin', 'auditor')`,
      [tenantId, serviceAccountId, humanOwnerUserId],
    )
    return row !== undefined
  }

  return {
    rememberPollCursor,
    emitRunTerminal,
    isUserInDepartmentSubtree,
    revokeRunCredentials,
    summarizeRunUsageInTx,
    summarizeRunUsage,
    getJob,
    assertArchiveMaintainPermission,
    getRun,
    listRunArtifacts,
    recordServerOpsEvent,
    parseArchiveResultJson,
    updateJobLastRunStatus,
    executeKbArchiveForRun,
    insertPostActionInTx,
    claimAndExecutePostAction,
    kickAsyncPostActions,
    resolveIdempotentArchiveResult,
    isSkillDigestAllowedForRun,
    checkArchiveMaintainPermission,
    listOwnedServiceAccounts,
    isServiceAccountOwnedBy,
  }
}

export type AutomationSharedOps = ReturnType<typeof createAutomationSharedOps>
