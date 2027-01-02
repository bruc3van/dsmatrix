import type { TaskRunStatus } from '@dsmatrix/protocol'
import { appendAuditInTransaction } from '../audit.ts'
import { newId, randomToken } from '../crypto.ts'
import { retryTransaction } from '../db.ts'
import { computeNextRunAfterFire } from '../schedule-calendar.ts'
import type { AutomationSharedOps } from './shared.ts'
import {
  MAX_REVOKE_RETRIES_PER_TICK,
  MAX_REVOKE_RETRY_BUDGET_MS,
  MAX_REVOKE_RETRY_STATE_ENTRIES,
  REVOKE_RETRY_BASE_BACKOFF_MS,
  REVOKE_RETRY_MAX_BACKOFF_MS,
  type AutomationBaseContext,
  type PostActionKind,
  type ScheduledJobRow,
  type TaskRunRow,
} from './types.ts'

export function createAutomationSchedulerTick(base: AutomationBaseContext, shared: AutomationSharedOps) {
  const { db, tenantId, store, gateway, approvalStore, queueTimeoutMs, revokeRetryState, schedulerJobFailures } = base
  const {
    claimAndExecutePostAction,
    emitRunTerminal,
    getRun,
    revokeRunCredentials,
    summarizeRunUsage,
    updateJobLastRunStatus,
  } = shared

  async function schedulerTick(now = Date.now()): Promise<{ enqueued: number; skipped: number; reclaimed: number; timedOut: number }> {
    let enqueued = 0
    let skipped = 0
    let reclaimed = 0
    let timedOut = 0

    // 1. Dispatch due managed scheduled jobs atomically (next_run_at + task_runs insert in one transaction).
    const dueJobs = await db.all<ScheduledJobRow>(
      "SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND source_kind = 'managed' AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= $2 ORDER BY next_run_at ASC LIMIT 50",
      [tenantId, now],
    )
    for (const job of dueJobs) {
      const expectedScheduleVersion = Number(job.schedule_version ?? 1)
      try {
        const nextAt = computeNextRunAfterFire(job.schedule_kind, job.schedule_expr, job.time_zone, now)
        const outcome = await retryTransaction(db, async (tx) => {
          const ownerRow = await tx.get<{ status: string }>(
            'SELECT status FROM users WHERE tenant_id = $1 AND id = $2',
            [tenantId, job.owner_user_id],
          )
          if (ownerRow?.status !== 'active') {
            await tx.run(
              'UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, schedule_version = schedule_version + 1, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND enabled = 1 AND next_run_at = $4 AND schedule_version = $5',
              [now, tenantId, job.id, job.next_run_at, expectedScheduleVersion],
            )
            return 'skip' as const
          }
          if (job.overlap_policy === 'skip') {
            const active = await tx.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
              [tenantId, job.id],
            )
            if (Number(active?.n ?? 0) >= job.max_concurrency) {
              const nextEnabled = nextAt === null ? 0 : 1
              const skippedClaim = await tx.run(
                'UPDATE scheduled_jobs SET enabled = $1, next_run_at = $2, schedule_version = schedule_version + 1, updated_at = $3 WHERE tenant_id = $4 AND id = $5 AND enabled = 1 AND next_run_at = $6 AND schedule_version = $7',
                [nextEnabled, nextAt, now, tenantId, job.id, job.next_run_at, expectedScheduleVersion],
              )
              if (skippedClaim !== 1) return 'race' as const
              await appendAuditInTransaction(tx, tenantId, {
                actorType: 'system',
                action: 'schedule.overlap_skipped',
                target: job.id,
                detail: { active: Number(active?.n ?? 0), maxConcurrency: job.max_concurrency },
              })
              return 'skip' as const
            }
          }
          const nextEnabled = nextAt === null ? 0 : 1
          const claimed = await tx.run(
            'UPDATE scheduled_jobs SET enabled = $1, next_run_at = $2, last_run_at = $3, schedule_version = schedule_version + 1, updated_at = $3 WHERE tenant_id = $4 AND id = $5 AND enabled = 1 AND next_run_at = $6 AND schedule_version = $7',
            [nextEnabled, nextAt, now, tenantId, job.id, job.next_run_at, expectedScheduleVersion],
          )
          if (claimed !== 1) return 'race' as const
          const runId = newId('run')
          await tx.run(
            `INSERT INTO task_runs (
              id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
              required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
              allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files, security_profile,
              permission_mode, timeout_seconds, archive_kb_space_id, archive_kb_prefix,
              gateway_key_sealed, gateway_key_hash, dsh_session_id, prompt, status, attempt, max_attempts,
              lease_token, lease_expires_at, lease_heartbeat_at, exit_code, exit_signal,
              timed_out, cancelled, final_reason, error_summary, queued_at, queue_entered_at, started_at, finished_at,
              input_tokens, cache_read_tokens, output_tokens, cost_micros, mcp_calls, denial_count
            ) VALUES (
              $1, $2, $3, 'schedule', NULL, $4, NULL, $5,
              $6, $7, $8, $9,
              $10, $11, $12, $13,
              $14, $15, $16, $17,
              NULL, NULL, NULL, $18, 'queued', 0, $19,
              NULL, NULL, NULL, NULL, NULL,
              0, 0, NULL, NULL, $20, $20, NULL, NULL,
              0, 0, 0, 0, 0, 0
            )`,
            [
              runId, tenantId, job.id, job.owner_user_id, job.target_device_id,
              job.runner_labels_json, job.allowed_models_json, job.default_model, job.allowed_mcp_ids_json,
              job.allowed_skill_ids_json, job.allowed_kb_space_ids_json, job.kb_preload_files, job.security_profile,
              job.permission_mode, job.timeout_seconds, job.archive_kb_space_id, job.archive_kb_prefix,
              job.prompt, job.max_attempts, now,
            ],
          )
          return 'enqueue' as const
        }, { isolation: 'read_committed' })

        if (outcome === 'enqueue') enqueued += 1
        else if (outcome === 'skip') skipped += 1
        schedulerJobFailures.delete(job.id)
      } catch (jobErr) {
        console.warn('[automation] schedulerTick failed for job', job.id, jobErr)
        // Push failing job forward with bounded backoff so poisoned jobs cannot starve LIMIT 50.
        const failures = (schedulerJobFailures.get(job.id) ?? 0) + 1
        schedulerJobFailures.set(job.id, failures)
        if (schedulerJobFailures.size > 1_000) {
          const oldest = schedulerJobFailures.keys().next().value
          if (oldest !== undefined) schedulerJobFailures.delete(oldest)
        }
        try {
          if (failures >= 5) {
            const disabled = await retryTransaction(db, async (tx) => {
              const updated = await tx.run(
                'UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, schedule_version = schedule_version + 1, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND enabled = 1 AND next_run_at = $4 AND schedule_version = $5',
                [now, tenantId, job.id, job.next_run_at, expectedScheduleVersion],
              )
              if (updated === 1) {
                await appendAuditInTransaction(tx, tenantId, {
                  actorType: 'system',
                  action: 'schedule.auto_disabled',
                  target: job.id,
                  detail: { failures, reason: jobErr instanceof Error ? jobErr.message.slice(0, 200) : String(jobErr).slice(0, 200) },
                })
              }
              return updated
            }, { isolation: 'read_committed' })
            if (disabled === 1) schedulerJobFailures.delete(job.id)
          } else {
            const backoffMs = Math.min(3_600_000, 60_000 * (2 ** (failures - 1)))
            await db.run(
              'UPDATE scheduled_jobs SET next_run_at = $1, schedule_version = schedule_version + 1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND next_run_at = $5 AND schedule_version = $6',
              [now + backoffMs, now, tenantId, job.id, job.next_run_at, expectedScheduleVersion],
            )
          }
        } catch (_backoffErr) {
          // Best-effort backoff update; error already logged above.
        }
      }
    }

    // 2. Reclaim stale active zombies across all 4 active states (including awaiting_approval / awaiting_takeover).
    const zombies = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1
         AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= $2) OR (cancelled = 1 AND lease_expires_at IS NULL))
       LIMIT 50`,
      [tenantId, now],
    )
    for (const zombie of zombies) {
      try {
        const hasLease = zombie.lease_token !== null && zombie.lease_expires_at !== null
        if (!hasLease && zombie.cancelled !== 1) continue
        if (zombie.cancelled === 0 && zombie.attempt < zombie.max_attempts && hasLease) {
          // Two-phase reclaim: hold an internal reclaim token while revoking credentials and approvals
          // so another worker cannot lease the run before cleanup finishes.
          const reclaimToken = 'rclm_' + randomToken(16)
          const holdUntil = now + 30_000
          const held = await db.run(
            `UPDATE task_runs
             SET lease_token = $1, lease_expires_at = $2
             WHERE tenant_id = $3 AND id = $4 AND lease_token = $5 AND cancelled = 0
               AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
               AND lease_expires_at <= $6`,
            [reclaimToken, holdUntil, tenantId, zombie.id, zombie.lease_token, now],
          )
          if (held !== 1) continue
          await revokeRunCredentials(zombie.id, zombie.gateway_key_sealed)
          if (approvalStore !== undefined) {
            await approvalStore.cancelPendingApprovalsForRun(zombie.id, 'lease_reclaimed', now)
          }
          const requeued = await db.run(
            `UPDATE task_runs
             SET status = 'queued', queue_entered_at = $1, runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL
             WHERE tenant_id = $2 AND id = $3 AND lease_token = $4 AND cancelled = 0`,
            [now, tenantId, zombie.id, reclaimToken],
          )
          if (requeued !== 1) {
            const cancelledUpdated = await db.run(
              `UPDATE task_runs
               SET status = 'cancelled', cancelled = 1, error_summary = COALESCE(error_summary, 'cancelled'),
                   runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = COALESCE(finished_at, $1)
               WHERE tenant_id = $2 AND id = $3 AND lease_token = $4`,
              [now, tenantId, zombie.id, reclaimToken],
            )
            if (cancelledUpdated === 1) {
              const usage = await summarizeRunUsage(zombie.id)
              await db.run(
                `UPDATE task_runs
                 SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
                 WHERE tenant_id = $6 AND id = $7`,
                [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, zombie.id],
              )
              if (zombie.job_id !== null) {
                await updateJobLastRunStatus(db, zombie.job_id, zombie, 'cancelled', now)
              }
              await store.audit({
                actorType: 'system',
                action: 'run.cancelled',
                target: zombie.id,
                detail: { attempt: zombie.attempt, maxAttempts: zombie.max_attempts, status: 'cancelled' },
              })
              emitRunTerminal(await getRun(zombie.id))
            }
            continue
          }
          reclaimed += 1
          await store.audit({
            actorType: 'system',
            action: 'run.lease_reclaimed',
            target: zombie.id,
            detail: { attempt: zombie.attempt, maxAttempts: zombie.max_attempts },
          })
        } else {
          const isCancelled = zombie.cancelled === 1
          const finalStatus: TaskRunStatus = isCancelled ? 'cancelled' : 'timed_out'
          const updated = hasLease
            ? await db.run(
                `UPDATE task_runs
                 SET status = $1, timed_out = $2, error_summary = COALESCE(error_summary, $3),
                     runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = $4
                 WHERE tenant_id = $5 AND id = $6 AND lease_token = $7
                   AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
                   AND lease_expires_at <= $8`,
                [finalStatus, isCancelled ? 0 : 1, isCancelled ? 'cancelled' : 'lease_expired', now, tenantId, zombie.id, zombie.lease_token, now],
              )
            : await db.run(
                `UPDATE task_runs
                 SET status = $1, timed_out = 0, error_summary = COALESCE(error_summary, $2),
                     runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = $3
                 WHERE tenant_id = $4 AND id = $5 AND cancelled = 1 AND lease_expires_at IS NULL
                   AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
                [finalStatus, 'cancelled', now, tenantId, zombie.id],
              )
          if (updated !== 1) continue
          await revokeRunCredentials(zombie.id, zombie.gateway_key_sealed)
          if (approvalStore !== undefined) {
            await approvalStore.cancelPendingApprovalsForRun(zombie.id, finalStatus, now)
          }
          const usage = await summarizeRunUsage(zombie.id)
          await db.run(
            `UPDATE task_runs
             SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
             WHERE tenant_id = $6 AND id = $7`,
            [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, zombie.id],
          )
          if (zombie.job_id !== null) {
            await updateJobLastRunStatus(db, zombie.job_id, zombie, finalStatus, now)
          }
          if (!isCancelled) timedOut += 1
          await store.audit({
            actorType: 'system',
            action: isCancelled ? 'run.cancelled' : 'run.lease_timed_out',
            target: zombie.id,
            detail: { attempt: zombie.attempt, maxAttempts: zombie.max_attempts, status: finalStatus },
          })
          emitRunTerminal(await getRun(zombie.id))
        }
      } catch (zombieErr) {
        console.warn('[automation] schedulerTick zombie cleanup failed for run', zombie.id, zombieErr)
      }
    }

    if (approvalStore !== undefined) {
      const expiredApprovals = await approvalStore.expirePendingApprovals(now)
      for (const exp of expiredApprovals) {
        await store.audit({
          actorType: 'system',
          action: 'approval.expired',
          target: exp.id,
          detail: { kind: exp.kind, runId: exp.run_id ?? '', userId: exp.user_id },
        }).catch(() => undefined)
      }
    }

    // 3. Clean up queued runs whose target user/device/workspace is unavailable or that exceeded queue timeout.
    const orphanedQueued = await db.all<TaskRunRow>(
      `SELECT r.*
       FROM task_runs r
       LEFT JOIN users u ON u.tenant_id = r.tenant_id AND u.id = r.user_id
       LEFT JOIN devices d ON d.tenant_id = r.tenant_id AND d.id = r.device_id
       LEFT JOIN web_workspaces w ON w.tenant_id = r.tenant_id AND w.id = r.target_workspace_id
       WHERE r.tenant_id = $1
         AND r.status = 'queued'
         AND (
           u.id IS NULL OR u.status <> 'active'
           OR (r.device_id IS NOT NULL AND (d.id IS NULL OR d.status <> 'active'))
           OR (r.target_workspace_id IS NOT NULL AND w.id IS NULL)
         )
       LIMIT 100`,
      [tenantId],
    )
    for (const run of orphanedQueued) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'failed',
               final_reason = 'target_unavailable',
               error_summary = COALESCE(error_summary, 'target_unavailable'),
               finished_at = $1
           WHERE tenant_id = $2 AND id = $3 AND status = 'queued'`,
          [now, tenantId, run.id],
        )
        if (updated !== 1) continue
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, 'target_unavailable', now)
        }
        if (run.job_id !== null) {
          await updateJobLastRunStatus(db, run.job_id, run, 'failed', now)
        }
        await store.audit({
          actorType: 'system',
          action: 'run.target_unavailable',
          target: run.id,
          detail: { userId: run.user_id, deviceId: run.device_id ?? '', workspaceId: run.target_workspace_id ?? '' },
        }).catch(() => undefined)
        emitRunTerminal(await getRun(run.id))
      } catch (orphanErr) {
        console.warn('[automation] schedulerTick orphaned queued run cleanup failed for run', run.id, orphanErr)
      }
    }

    const queueCutoff = now - queueTimeoutMs
    const staleQueued = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1 AND status = 'queued' AND COALESCE(queue_entered_at, queued_at) <= $2
       LIMIT 100`,
      [tenantId, queueCutoff],
    )
    for (const run of staleQueued) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'timed_out',
               timed_out = 1,
               final_reason = 'queue_timeout',
               error_summary = COALESCE(error_summary, 'queue_timeout'),
               finished_at = $1
           WHERE tenant_id = $2 AND id = $3 AND status = 'queued'`,
          [now, tenantId, run.id],
        )
        if (updated !== 1) continue
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, 'queue_timeout', now)
        }
        if (run.job_id !== null) {
          await updateJobLastRunStatus(db, run.job_id, run, 'timed_out', now)
        }
        timedOut += 1
        await store.audit({
          actorType: 'system',
          action: 'run.queue_timed_out',
          target: run.id,
          detail: { queuedAt: Number(run.queued_at), queueTimeoutMs },
        }).catch(() => undefined)
        emitRunTerminal(await getRun(run.id))
      } catch (staleErr) {
        console.warn('[automation] schedulerTick stale queued run cleanup failed for run', run.id, staleErr)
      }
    }

    // 4. Retry legacy LiteLLM virtual key revocations without a task_run_post_actions row.
    if (gateway !== undefined && gateway.kind === 'litellm') {
      const pendingRevokes = await db.all<{ id: string; gateway_key_sealed: string | null }>(
        `SELECT id, gateway_key_sealed FROM task_runs
         WHERE tenant_id = $1
           AND gateway_key_sealed IS NOT NULL
           AND status IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'handed_off')
           AND NOT EXISTS (
             SELECT 1 FROM task_run_post_actions pa
             WHERE pa.tenant_id = task_runs.tenant_id
               AND pa.run_id = task_runs.id
               AND pa.action_kind = 'litellm_revoke'
           )
         ORDER BY finished_at ASC
         LIMIT 50`,
        [tenantId],
      )
      let attempted = 0
      const retryStartWallMs = Date.now()
      for (const row of pendingRevokes) {
        if (attempted >= MAX_REVOKE_RETRIES_PER_TICK) break
        if (attempted > 0 && Date.now() - retryStartWallMs >= MAX_REVOKE_RETRY_BUDGET_MS) break
        const prev = revokeRetryState.get(row.id)
        if (prev !== undefined && prev.nextRetryAt > now) continue
        attempted += 1
        const nextAttempt = (prev?.attempts ?? 0) + 1
        const shouldAudit = nextAttempt === 1
          || nextAttempt === 3
          || nextAttempt === 5
          || (nextAttempt >= 10 && nextAttempt % 10 === 0)
        let revoked = false
        try {
          revoked = await revokeRunCredentials(row.id, row.gateway_key_sealed, {
            auditFailure: shouldAudit,
            attempt: nextAttempt,
          })
        } catch (revokeErr) {
          console.warn('[automation] schedulerTick credential revoke retry failed for run', row.id, revokeErr)
        }
        if (revoked) {
          revokeRetryState.delete(row.id)
        } else {
          const backoffMs = Math.min(
            REVOKE_RETRY_MAX_BACKOFF_MS,
            REVOKE_RETRY_BASE_BACKOFF_MS * (2 ** Math.min(nextAttempt - 1, 10)),
          )
          revokeRetryState.delete(row.id)
          revokeRetryState.set(row.id, { attempts: nextAttempt, nextRetryAt: now + backoffMs })
          if (revokeRetryState.size > MAX_REVOKE_RETRY_STATE_ENTRIES) {
            const oldestKey = revokeRetryState.keys().next().value
            if (oldestKey !== undefined) revokeRetryState.delete(oldestKey)
          }
        }
      }
    }

    // 5. Recover pending terminal post-actions (KB archive, IM notify, IM session advance, LiteLLM revoke).
    const duePostActions = await db.all<{ run_id: string; action_kind: PostActionKind }>(
      `SELECT run_id, action_kind FROM task_run_post_actions
       WHERE tenant_id = $1 AND status = 'pending' AND next_attempt_at <= $2
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT 50`,
      [tenantId, now],
    )
    let postActionRevokesAttempted = 0
    const postActionRevokeStartMs = Date.now()
    for (const item of duePostActions) {
      if (item.action_kind === 'litellm_revoke') {
        if (postActionRevokesAttempted >= MAX_REVOKE_RETRIES_PER_TICK) continue
        if (postActionRevokesAttempted > 0 && Date.now() - postActionRevokeStartMs >= MAX_REVOKE_RETRY_BUDGET_MS) continue
        postActionRevokesAttempted += 1
      }
      await claimAndExecutePostAction(item.run_id, item.action_kind, now).catch((paErr: unknown) => {
        console.warn('[automation] schedulerTick post-action failed:', item.run_id, item.action_kind, paErr)
      })
    }

    // 6. Clean up expired staged personal schedule sync chunks.
    await db.run(
      'DELETE FROM personal_schedule_sync_chunks WHERE tenant_id = $1 AND expires_at <= $2',
      [tenantId, now],
    )

    return { enqueued, skipped, reclaimed, timedOut }
  }

  return { schedulerTick }
}
