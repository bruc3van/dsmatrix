import type { RunnerLeasedRun } from '@dsmatrix/protocol'
import type { Composer } from '../compose.ts'
import { randomToken, sha256 } from '../crypto.ts'
import { buildJsonLabelSubsetPredicate, retryTransaction, type Param } from '../db.ts'
import { listRunInputAttachments } from '../im/inbound-attachments.ts'
import { toUser, USER_COLUMNS, type UserRow } from '../store.ts'
import type { AutomationSharedOps } from './shared.ts'
import {
  POLL_CANDIDATE_LIMIT,
  POLL_MAX_PAGES,
  parseJsonStringArray,
  resolveEffectivePermissionMode,
  resolveEffectiveTimeoutSeconds,
  type AutomationBaseContext,
  type RunnerRow,
  type TaskRunRow,
} from './types.ts'

export function createAutomationRunsPollOps(base: AutomationBaseContext, shared: AutomationSharedOps) {
  const {
    db,
    tenantId,
    store,
    composer,
    knowledgeStore,
    gateway,
    sealer,
    leaseTtlMs,
    runnerPollCursors,
    devicePollCursors,
  } = base
  const {
    emitRunTerminal,
    getJob,
    getRun,
    rememberPollCursor,
    revokeRunCredentials,
  } = shared

  async function pollNextRun(runner: RunnerRow, options?: { skillBlobs?: boolean; protocol?: number }): Promise<RunnerLeasedRun | null> {
    const runnerLabelsLower = [...new Set((parseJsonStringArray(runner.labels_json) ?? []).map((l) => l.toLowerCase()))]
    const runnerLabels = new Set(runnerLabelsLower)
    const now = Date.now()

    for (let attemptIdx = 0; attemptIdx < 3; attemptIdx += 1) {
      const startCursor = runnerPollCursors.get(runner.id)
      const leasedOutcome = await retryTransaction(db, async (tx) => {
        // Lock the runner row under READ COMMITTED so concurrent polls cannot exceed max_concurrency or lease after revocation.
        const lockedRunner = await tx.run(
          "UPDATE runners SET last_seen_at = last_seen_at WHERE tenant_id = $1 AND id = $2 AND status = 'active'",
          [tenantId, runner.id],
        )
        if (lockedRunner !== 1) return { kind: 'empty' as const }
        const runnerActive = await tx.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND runner_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
          [tenantId, runner.id],
        )
        if (Number(runnerActive?.n ?? 0) >= Number(runner.max_concurrency)) return { kind: 'empty' as const }

        let allowedDeptIds: string[] | undefined
        if (runner.department_id !== null && runner.department_id !== '') {
          const deptRows = await tx.all<{ id: string; parent_id: string | null }>(
            'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
            [tenantId],
          )
          // Fail closed when the runner points to a deleted department so jobs never silently match stale IDs.
          if (!deptRows.some((d) => d.id === runner.department_id)) {
            return { kind: 'empty' as const }
          }
          const childrenByParent = new Map<string, string[]>()
          for (const d of deptRows) {
            if (d.parent_id !== null) {
              const list = childrenByParent.get(d.parent_id) ?? []
              list.push(d.id)
              childrenByParent.set(d.parent_id, list)
            }
          }
          const subtree = new Set<string>([runner.department_id])
          const stack = [runner.department_id]
          while (stack.length > 0) {
            const cur = stack.pop()
            if (cur === undefined) continue
            for (const childId of childrenByParent.get(cur) ?? []) {
              if (!subtree.has(childId)) {
                subtree.add(childId)
                stack.push(childId)
              }
            }
          }
          allowedDeptIds = [...subtree]
        }
        const allowedDeptSet = allowedDeptIds !== undefined ? new Set(allowedDeptIds) : undefined

        const saturatedRows = await tx.all<{ job_id: string }>(
          `SELECT tr.job_id
           FROM task_runs tr
           INNER JOIN scheduled_jobs sj ON sj.tenant_id = tr.tenant_id AND sj.id = tr.job_id
           WHERE tr.tenant_id = $1
             AND tr.job_id IS NOT NULL
             AND tr.status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
           GROUP BY tr.job_id, sj.max_concurrency
           HAVING COUNT(*) >= sj.max_concurrency`,
          [tenantId],
        )
        const saturatedJobIds = saturatedRows.map((row) => row.job_id).slice(0, 500)

        const fetchPage = async (
          after: { queuedAt: number; id: string } | undefined,
          before: { queuedAt: number; id: string } | undefined,
        ): Promise<TaskRunRow[]> => {
          const params: Param[] = [tenantId]
          const clauses: string[] = [
            'r.tenant_id = $1',
            "r.status = 'queued'",
            'r.cancelled = 0',
            'r.device_id IS NULL',
            'r.target_workspace_id IS NULL',
          ]
          const labelPred = buildJsonLabelSubsetPredicate(tx.engine, 'r.required_labels_json', runnerLabelsLower, params.length + 1)
          clauses.push(labelPred.sql)
          params.push(...labelPred.params)
          if (allowedDeptIds !== undefined && allowedDeptIds.length > 0 && allowedDeptIds.length <= 500) {
            const ph = allowedDeptIds.map((deptId) => {
              params.push(deptId)
              return '$' + String(params.length)
            }).join(', ')
            clauses.push(`u.department_id IN (${ph})`)
          }
          if (saturatedJobIds.length > 0) {
            const ph = saturatedJobIds.map((jobId) => {
              params.push(jobId)
              return '$' + String(params.length)
            }).join(', ')
            clauses.push(`(r.job_id IS NULL OR r.job_id NOT IN (${ph}))`)
          }
          if (after !== undefined) {
            params.push(after.queuedAt, after.id)
            const qIdx = String(params.length - 1)
            const idIdx = String(params.length)
            clauses.push(`(r.queued_at > $${qIdx} OR (r.queued_at = $${qIdx} AND r.id > $${idIdx}))`)
          }
          if (before !== undefined) {
            params.push(before.queuedAt, before.id)
            const qIdx = String(params.length - 1)
            const idIdx = String(params.length)
            clauses.push(`(r.queued_at < $${qIdx} OR (r.queued_at = $${qIdx} AND r.id <= $${idIdx}))`)
          }
          return tx.all<TaskRunRow>(
            `SELECT r.*
             FROM task_runs r
             INNER JOIN users u ON u.tenant_id = r.tenant_id AND u.id = r.user_id AND u.status = 'active'
             WHERE ${clauses.join(' AND ')}
             ORDER BY r.queued_at ASC, r.id ASC
             LIMIT ${String(POLL_CANDIDATE_LIMIT)}`,
            params,
          )
        }

        let pagesRemaining = POLL_MAX_PAGES
        let cursor = startCursor
        let wrapped = false
        let exhausted = false

        while (pagesRemaining > 0) {
          pagesRemaining -= 1
          const candidates = await fetchPage(cursor, wrapped ? startCursor : undefined)
          if (candidates.length === 0) {
            if (!wrapped && startCursor !== undefined) {
              wrapped = true
              cursor = undefined
              continue
            }
            exhausted = true
            break
          }
          const lastCandidate = candidates[candidates.length - 1]
          cursor = lastCandidate !== undefined ? { queuedAt: Number(lastCandidate.queued_at), id: lastCandidate.id } : undefined

          for (const candidate of candidates) {
            const required = parseJsonStringArray(candidate.required_labels_json) ?? []
            if (!required.every((label) => runnerLabels.has(label.toLowerCase()))) continue
            const personRow = await tx.get<UserRow>(
              'SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id = $2',
              [tenantId, candidate.user_id],
            )
            if (personRow === undefined) continue
            const person = toUser(personRow)
            if (person.status !== 'active') continue
            if (allowedDeptSet !== undefined && (person.department_id === null || !allowedDeptSet.has(person.department_id))) continue

            if (candidate.job_id !== null) {
              await tx.run(
                'UPDATE scheduled_jobs SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
                [tenantId, candidate.job_id],
              )
              const jobRow = await tx.get<{ max_concurrency: number }>(
                'SELECT max_concurrency FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2',
                [tenantId, candidate.job_id],
              )
              const activeRow = await tx.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
                [tenantId, candidate.job_id],
              )
              if (Number(activeRow?.n ?? 0) >= Number(jobRow?.max_concurrency ?? 1)) continue
            }

            const leaseToken = 'lse_' + randomToken(24)
            const leaseExpiresAt = now + leaseTtlMs
            const updated = await tx.run(
              `UPDATE task_runs
               SET status = 'leased', runner_id = $1, lease_token = $2, lease_expires_at = $3,
                   lease_heartbeat_at = $4, attempt = attempt + 1, started_at = COALESCE(started_at, $4)
               WHERE tenant_id = $5 AND id = $6 AND status = 'queued' AND cancelled = 0`,
              [runner.id, leaseToken, leaseExpiresAt, now, tenantId, candidate.id],
            )
            if (updated !== 1) continue
            return {
              kind: 'leased' as const,
              run: { ...candidate, runner_id: runner.id, lease_token: leaseToken, lease_expires_at: leaseExpiresAt, attempt: candidate.attempt + 1 },
              person,
              leaseToken,
              leaseExpiresAt,
            }
          }
          if (candidates.length < POLL_CANDIDATE_LIMIT) {
            if (!wrapped && startCursor !== undefined) {
              wrapped = true
              cursor = undefined
              continue
            }
            exhausted = true
            break
          }
        }
        return { kind: 'empty' as const, nextCursor: exhausted ? undefined : cursor }
      }, { isolation: 'read_committed' })

      if (leasedOutcome.kind === 'empty') {
        rememberPollCursor(runnerPollCursors, runner.id, leasedOutcome.nextCursor)
        return null
      }
      rememberPollCursor(runnerPollCursors, runner.id, undefined)

      const { run, person, leaseToken, leaseExpiresAt } = leasedOutcome
      const job = run.job_id !== null ? await getJob(run.job_id) : undefined
      const effectiveTimeoutSeconds = resolveEffectiveTimeoutSeconds(run.timeout_seconds, job?.timeout_seconds)
      let issuedGatewayKey: string | undefined
      let issuedKbRunToken: string | undefined
      const cleanupIssuedCredentials = async (): Promise<void> => {
        if (issuedGatewayKey !== undefined && gateway !== undefined) {
          await gateway.revoke(issuedGatewayKey).catch(() => undefined)
        }
        await revokeRunCredentials(run.id)
      }
      let composed: Awaited<ReturnType<Composer['composeForRun']>>
      try {
        composed = await composer.composeForRun(person, {
          runId: run.id,
          ...(options?.protocol !== undefined ? { protocol: options.protocol } : {}),
          allowedModels: parseJsonStringArray(run.allowed_models_json),
          defaultModel: run.default_model,
          allowedMcpIds: parseJsonStringArray(run.allowed_mcp_ids_json) ?? [],
          allowedSkillIds: parseJsonStringArray(run.allowed_skill_ids_json),
          allowedKbSpaceIds: parseJsonStringArray(run.allowed_kb_space_ids_json) ?? [],
          securityProfile: run.security_profile,
          permissionMode: run.permission_mode ?? job?.permission_mode ?? 'workspace-write',
          skillBlobs: options?.skillBlobs !== false,
          issueCredentials: async (scope) => {
            const out: { gatewayKey?: string; kbRunToken?: string } = {}
            if (scope.needsGatewayKey && gateway !== undefined) {
              const issued = await gateway.issue(person, scope.allowedModels, {
                runId: run.id,
                allowedModels: scope.allowedModels,
                allowedMcpIds: scope.allowedMcpIds,
              })
              issuedGatewayKey = issued.key
              out.gatewayKey = issued.key
              const keyHash = sha256(issued.key)
              if (gateway.kind === 'litellm') {
                await db.run(
                  'UPDATE task_runs SET gateway_key_sealed = $1, gateway_key_hash = $2 WHERE tenant_id = $3 AND id = $4',
                  [sealer.seal(issued.key), keyHash, tenantId, run.id],
                )
              } else {
                await db.run(
                  'UPDATE task_runs SET gateway_key_hash = $1 WHERE tenant_id = $2 AND id = $3',
                  [keyHash, tenantId, run.id],
                )
              }
            }
            if (scope.needsKnowledgeToken && scope.allowedKbSpaceIds.length > 0) {
              const kbExpiresAt = now + effectiveTimeoutSeconds * 1000 + 300_000
              const issuedKb = await knowledgeStore.issueRunToken(run.id, person.id, scope.allowedKbSpaceIds, kbExpiresAt)
              issuedKbRunToken = issuedKb.token
              out.kbRunToken = issuedKb.token
            }
            return out
          },
        })
      } catch (composeErr) {
        await cleanupIssuedCredentials()
        const errMessage = composeErr instanceof Error ? composeErr.message : String(composeErr)
        const failedUpdated = await db.run(
          "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
          ['compose_error: ' + errMessage.slice(0, 500), Date.now(), tenantId, run.id, leaseToken],
        )
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [Date.now(), tenantId, run.job_id],
          )
        }
        if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
        await store.audit({
          actorType: 'system',
          action: 'run.compose_failed',
          target: run.id,
          detail: { reason: 'compose_exception', runnerId: runner.id, message: errMessage.slice(0, 300) },
        }).catch(() => undefined)
        continue
      }

      if (!composed.ok) {
        await cleanupIssuedCredentials()
        const failedUpdated = await db.run(
          "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
          [composed.reason + ': ' + composed.message, Date.now(), tenantId, run.id, leaseToken],
        )
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [Date.now(), tenantId, run.job_id],
          )
        }
        if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
        await store.audit({
          actorType: 'system',
          action: 'run.compose_failed',
          target: run.id,
          detail: { reason: composed.reason, runnerId: runner.id },
        })
        continue
      }

      // Re-verify the lease was not cancelled, reclaimed, or nearly expired while composeForRun was in flight.
      const postComposeNow = Date.now()
      const stillValid = await db.get<{ id: string }>(
        "SELECT id FROM task_runs WHERE tenant_id = $1 AND id = $2 AND status = 'leased' AND cancelled = 0 AND lease_token = $3 AND lease_expires_at > $4",
        [tenantId, run.id, leaseToken, postComposeNow],
      )
      const remainingLeaseMs = leaseExpiresAt - postComposeNow
      if (stillValid === undefined || remainingLeaseMs <= 1_000) {
        if (stillValid !== undefined) {
          await db.run(
            `UPDATE task_runs
             SET status = 'queued', runner_id = NULL, lease_token = NULL, lease_expires_at = NULL,
                 attempt = CASE WHEN attempt > 0 THEN attempt - 1 ELSE 0 END,
                 started_at = NULL
             WHERE tenant_id = $1 AND id = $2 AND status = 'leased' AND cancelled = 0 AND lease_token = $3`,
            [tenantId, run.id, leaseToken],
          )
        }
        await cleanupIssuedCredentials()
        continue
      }

      const effectivePermMode = resolveEffectivePermissionMode({
        queued: run.permission_mode,
        jobMode: job?.permission_mode,
        disallowDangerFullAccess: composed.state.security?.disallowDangerFullAccess === true,
        securityProfile: composed.securityProfile,
      })

      const inputAttachments = await listRunInputAttachments(db, tenantId, run.id)
      return {
        runId: run.id,
        jobId: run.job_id,
        userId: run.user_id,
        leaseToken,
        leaseExpiresAt,
        leaseTtlMs: Math.max(0, leaseExpiresAt - Date.now()),
        attempt: run.attempt,
        maxAttempts: run.max_attempts,
        timeoutSeconds: effectiveTimeoutSeconds,
        permissionMode: effectivePermMode,
        securityProfile: composed.securityProfile,
        kbPreloadFiles: run.kb_preload_files === 1,
        prompt: run.prompt,
        ...(inputAttachments.length > 0 ? { inputAttachments } : {}),
        signedDesiredState: composed.signed,
        gatewayKey: issuedGatewayKey ?? '',
        ...(issuedKbRunToken !== undefined ? { kbRunToken: issuedKbRunToken } : {}),
      }
    }
    return null
  }

  async function pollNextDeviceRun(
    deviceId: string,
    userId: string,
    options: { skillBlobs?: boolean; protocol?: number } = {},
  ): Promise<RunnerLeasedRun | null> {
    const now = Date.now()
    const leaseToken = randomToken()
    const leaseExpiresAt = now + leaseTtlMs

    const startCursor = devicePollCursors.get(deviceId)
    const claimedOutcome = await retryTransaction(db, async (tx) => {
      // Acquire row-level write lock on the active device row so PostgreSQL READ COMMITTED
      // transactions strictly serialize GUI mutual exclusion per device.
      const locked = await tx.run(
        "UPDATE devices SET last_seen_at = last_seen_at WHERE tenant_id = $1 AND id = $2 AND status = 'active'",
        [tenantId, deviceId],
      )
      if (locked !== 1) return { kind: 'empty' as const }

      // Block polling during workspace tier escalation or non-running state so the old web container
      // can never claim an escalation_resume child run while draining before container swap.
      const wsRow = await tx.get<{ status: string; pending_workspace_kind: string | null }>(
        'SELECT status, pending_workspace_kind FROM web_workspaces WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      if (wsRow !== undefined && (wsRow.pending_workspace_kind !== null || wsRow.status !== 'running')) {
        return { kind: 'empty' as const }
      }

      const busy = await tx.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND device_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
        [tenantId, deviceId],
      )
      if (Number(busy?.n ?? 0) > 0) return { kind: 'empty' as const }

      const saturatedRows = await tx.all<{ job_id: string }>(
        `SELECT tr.job_id
         FROM task_runs tr
         INNER JOIN scheduled_jobs sj ON sj.tenant_id = tr.tenant_id AND sj.id = tr.job_id
         WHERE tr.tenant_id = $1
           AND tr.job_id IS NOT NULL
           AND tr.status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         GROUP BY tr.job_id, sj.max_concurrency
         HAVING COUNT(*) >= sj.max_concurrency`,
        [tenantId],
      )
      const saturatedJobIds = saturatedRows.map((row) => row.job_id).slice(0, 500)

      const fetchPage = async (
        after: { queuedAt: number; id: string } | undefined,
        before: { queuedAt: number; id: string } | undefined,
      ): Promise<TaskRunRow[]> => {
        const params: Param[] = [tenantId, deviceId, userId]
        const clauses: string[] = [
          'r.tenant_id = $1',
          'r.device_id = $2',
          'r.user_id = $3',
          "r.status = 'queued'",
          'r.cancelled = 0',
        ]
        if (saturatedJobIds.length > 0) {
          const ph = saturatedJobIds.map((jobId) => {
            params.push(jobId)
            return '$' + String(params.length)
          }).join(', ')
          clauses.push(`(r.job_id IS NULL OR r.job_id NOT IN (${ph}))`)
        }
        if (after !== undefined) {
          params.push(after.queuedAt, after.id)
          const qIdx = String(params.length - 1)
          const idIdx = String(params.length)
          clauses.push(`(r.queued_at > $${qIdx} OR (r.queued_at = $${qIdx} AND r.id > $${idIdx}))`)
        }
        if (before !== undefined) {
          params.push(before.queuedAt, before.id)
          const qIdx = String(params.length - 1)
          const idIdx = String(params.length)
          clauses.push(`(r.queued_at < $${qIdx} OR (r.queued_at = $${qIdx} AND r.id <= $${idIdx}))`)
        }
        return tx.all<TaskRunRow>(
          `SELECT r.*
           FROM task_runs r
           INNER JOIN users u ON u.tenant_id = r.tenant_id AND u.id = r.user_id AND u.status = 'active'
           WHERE ${clauses.join(' AND ')}
           ORDER BY r.queued_at ASC, r.id ASC
           LIMIT ${String(POLL_CANDIDATE_LIMIT)}`,
          params,
        )
      }

      let pagesRemaining = POLL_MAX_PAGES
      let cursor = startCursor
      let wrapped = false
      let exhausted = false

      while (pagesRemaining > 0) {
        pagesRemaining -= 1
        const candidates = await fetchPage(cursor, wrapped ? startCursor : undefined)
        if (candidates.length === 0) {
          if (!wrapped && startCursor !== undefined) {
            wrapped = true
            cursor = undefined
            continue
          }
          exhausted = true
          break
        }
        const tail = candidates[candidates.length - 1]
        cursor = tail !== undefined ? { queuedAt: Number(tail.queued_at), id: tail.id } : undefined
        for (const candidate of candidates) {
          if (candidate.user_id !== userId) continue
          const personRow = await tx.get<UserRow>(
            'SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id = $2',
            [tenantId, candidate.user_id],
          )
          if (personRow === undefined) continue
          const person = toUser(personRow)
          if (person.status !== 'active') continue
          if (candidate.job_id !== null) {
            const jobRow = await tx.get<{ max_concurrency: number }>(
              'SELECT max_concurrency FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2',
              [tenantId, candidate.job_id],
            )
            if (jobRow !== undefined) {
              const jobActive = await tx.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
                [tenantId, candidate.job_id],
              )
              if (Number(jobActive?.n ?? 0) >= Number(jobRow.max_concurrency)) continue
            }
          }
          const updated = await tx.run(
            `UPDATE task_runs
             SET status = 'leased', runner_id = NULL, lease_token = $1, lease_expires_at = $2,
                 lease_heartbeat_at = $3, started_at = COALESCE(started_at, $3), attempt = attempt + 1
             WHERE tenant_id = $4 AND id = $5 AND status = 'queued' AND cancelled = 0 AND device_id = $6`,
            [leaseToken, leaseExpiresAt, now, tenantId, candidate.id, deviceId],
          )
          if (updated !== 1) continue
          return {
            kind: 'leased' as const,
            run: {
              ...candidate,
              status: 'leased' as const,
              runner_id: null,
              lease_token: leaseToken,
              lease_expires_at: leaseExpiresAt,
              lease_heartbeat_at: now,
              attempt: Number(candidate.attempt) + 1,
            },
            person,
          }
        }
        if (candidates.length < POLL_CANDIDATE_LIMIT) {
          if (!wrapped && startCursor !== undefined) {
            wrapped = true
            cursor = undefined
            continue
          }
          exhausted = true
          break
        }
      }
      return { kind: 'empty' as const, nextCursor: exhausted ? undefined : cursor }
    }, { isolation: 'read_committed' })

    if (claimedOutcome.kind === 'empty') {
      rememberPollCursor(devicePollCursors, deviceId, claimedOutcome.nextCursor)
      return null
    }
    rememberPollCursor(devicePollCursors, deviceId, undefined)
    const { run, person } = claimedOutcome
    const job = run.job_id !== null ? await getJob(run.job_id) : undefined
    let issuedGatewayKey: string | undefined
    let issuedKbRunToken: string | undefined
    const cleanupIssuedCredentials = async (): Promise<void> => {
      if (issuedGatewayKey !== undefined) {
        const sealed = gateway?.kind === 'litellm' ? sealer.seal(issuedGatewayKey) : null
        await revokeRunCredentials(run.id, sealed)
      } else if (issuedKbRunToken !== undefined) {
        await db.run('DELETE FROM kb_run_tokens WHERE tenant_id = $1 AND run_id = $2', [tenantId, run.id])
      }
    }
    const effectiveTimeoutSeconds = resolveEffectiveTimeoutSeconds(run.timeout_seconds, job?.timeout_seconds)
    let composed
    try {
      const parsedMcpIds = run.allowed_mcp_ids_json === null ? null : (parseJsonStringArray(run.allowed_mcp_ids_json) ?? [])
      const parsedKbIds = run.allowed_kb_space_ids_json === null ? null : (parseJsonStringArray(run.allowed_kb_space_ids_json) ?? [])
      composed = await composer.composeForRun(person, {
        runId: run.id,
        targetKind: 'device',
        protocol: options.protocol ?? 16,
        allowedModels: parseJsonStringArray(run.allowed_models_json),
        defaultModel: run.default_model,
        allowedMcpIds: parsedMcpIds,
        allowedSkillIds: parseJsonStringArray(run.allowed_skill_ids_json),
        allowedKbSpaceIds: parsedKbIds,
        securityProfile: run.security_profile,
        permissionMode: run.permission_mode ?? job?.permission_mode ?? 'workspace-write',
        skillBlobs: options.skillBlobs !== false,
        issueCredentials: async (scope) => {
          const out: { gatewayKey?: string; kbRunToken?: string } = {}
          if (scope.needsGatewayKey && gateway !== undefined) {
            const issued = await gateway.issue(person, scope.allowedModels, {
              runId: run.id,
              allowedModels: scope.allowedModels,
              allowedMcpIds: scope.allowedMcpIds,
            })
            issuedGatewayKey = issued.key
            out.gatewayKey = issued.key
            const keyHash = sha256(issued.key)
            if (gateway.kind === 'litellm') {
              await db.run(
                'UPDATE task_runs SET gateway_key_sealed = $1, gateway_key_hash = $2 WHERE tenant_id = $3 AND id = $4',
                [sealer.seal(issued.key), keyHash, tenantId, run.id],
              )
            } else {
              await db.run(
                'UPDATE task_runs SET gateway_key_hash = $1 WHERE tenant_id = $2 AND id = $3',
                [keyHash, tenantId, run.id],
              )
            }
          }
          if (scope.needsKnowledgeToken && scope.allowedKbSpaceIds.length > 0) {
            const kbExpiresAt = now + effectiveTimeoutSeconds * 1000 + 300_000
            const issuedKb = await knowledgeStore.issueRunToken(run.id, person.id, scope.allowedKbSpaceIds, kbExpiresAt)
            issuedKbRunToken = issuedKb.token
            out.kbRunToken = issuedKb.token
          }
          return out
        },
      })
    } catch (composeErr) {
      await cleanupIssuedCredentials()
      const errMessage = composeErr instanceof Error ? composeErr.message : String(composeErr)
      const failedUpdated = await db.run(
        "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
        ['compose_error: ' + errMessage.slice(0, 500), Date.now(), tenantId, run.id, leaseToken],
      )
      if (run.job_id !== null) {
        await db.run(
          "UPDATE scheduled_jobs SET last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
          [Date.now(), tenantId, run.job_id],
        )
      }
      if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
      return null
    }
    if (!composed.ok) {
      await cleanupIssuedCredentials()
      const failedUpdated = await db.run(
        "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
        [composed.reason + ': ' + composed.message, Date.now(), tenantId, run.id, leaseToken],
      )
      if (run.job_id !== null) {
        await db.run(
          "UPDATE scheduled_jobs SET last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
          [Date.now(), tenantId, run.job_id],
        )
      }
      if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
      return null
    }
    const postComposeNow = Date.now()
    const stillValid = await db.get<{ id: string }>(
      "SELECT id FROM task_runs WHERE tenant_id = $1 AND id = $2 AND status = 'leased' AND cancelled = 0 AND lease_token = $3 AND lease_expires_at > $4",
      [tenantId, run.id, leaseToken, postComposeNow],
    )
    const remainingLeaseMs = leaseExpiresAt - postComposeNow
    if (stillValid === undefined || remainingLeaseMs <= 1_000) {
      if (stillValid !== undefined) {
        await db.run(
          `UPDATE task_runs
           SET status = 'queued', runner_id = NULL, lease_token = NULL, lease_expires_at = NULL,
               attempt = CASE WHEN attempt > 0 THEN attempt - 1 ELSE 0 END,
               started_at = NULL
           WHERE tenant_id = $1 AND id = $2 AND status = 'leased' AND cancelled = 0 AND lease_token = $3`,
          [tenantId, run.id, leaseToken],
        )
      }
      await cleanupIssuedCredentials()
      return null
    }
    const effectivePermissionMode = resolveEffectivePermissionMode({
      queued: run.permission_mode,
      jobMode: job?.permission_mode,
      disallowDangerFullAccess: composed.state.security?.disallowDangerFullAccess === true,
      securityProfile: composed.securityProfile,
    })
    let sessionPreset: string | null | undefined
    if (run.dsh_session_id !== null && run.dsh_session_id !== '') {
      const catRow = await db.get<{ preset: string | null }>(
        'SELECT preset FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND device_id = $3 AND dsh_session_id = $4 AND deleted_at IS NULL',
        [tenantId, run.user_id, deviceId, run.dsh_session_id],
      )
      sessionPreset = catRow?.preset ?? null
    }
    const inputAttachments = await listRunInputAttachments(db, tenantId, run.id)
    return {
      runId: run.id,
      jobId: run.job_id,
      userId: run.user_id,
      leaseToken,
      leaseExpiresAt,
      leaseTtlMs: Math.max(0, leaseExpiresAt - Date.now()),
      attempt: run.attempt,
      maxAttempts: run.max_attempts,
      timeoutSeconds: effectiveTimeoutSeconds,
      permissionMode: effectivePermissionMode,
      securityProfile: composed.securityProfile,
      kbPreloadFiles: run.kb_preload_files === 1,
      prompt: run.prompt,
      ...(inputAttachments.length > 0 ? { inputAttachments } : {}),
      ...(run.dsh_session_id !== null && run.dsh_session_id !== '' ? { dshSessionId: run.dsh_session_id, sessionPreset: sessionPreset ?? null } : {}),
      signedDesiredState: composed.signed,
      gatewayKey: issuedGatewayKey ?? '',
      ...(issuedKbRunToken !== undefined ? { kbRunToken: issuedKbRunToken } : {}),
    }
  }

  return {
    pollNextRun,
    pollNextDeviceRun,
  }
}

export type AutomationRunsPollOps = ReturnType<typeof createAutomationRunsPollOps>
