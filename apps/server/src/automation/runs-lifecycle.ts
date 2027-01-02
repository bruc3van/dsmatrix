import {
  TASK_RUN_EVENT_CHANNELS,
  TASK_RUN_EVENT_SEVERITIES,
  type RunnerCompleteRequest,
  type RunnerEventInput,
  type TaskRunStatus,
} from '@dsmatrix/protocol'
import { recordRunArtifact, type StoredArtifactBlob, type TaskRunArtifactRecord } from '../artifacts.ts'
import { appendAuditInTransaction } from '../audit.ts'
import { newId, sha256 } from '../crypto.ts'
import { retryTransaction, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import type { AutomationRunsLeaseOps } from './runs-lease.ts'
import type { AutomationSharedOps } from './shared.ts'
import {
  ACTIVE_STATUS_SET,
  MAX_EVENTS_PER_RUN,
  MAX_EVENT_PAYLOAD_BYTES,
  normalizeLeaseHolder,
  type AutomationBaseContext,
  type LeaseHolder,
  type PostActionKind,
  type TaskRunEventRow,
  type TaskRunRow,
} from './types.ts'

export function createAutomationRunsLifecycleOps(
  base: AutomationBaseContext,
  shared: AutomationSharedOps,
  leaseOps: AutomationRunsLeaseOps,
) {
  const { deps, db, tenantId, metering, gateway, approvalStore } = base
  const { onRunEvents, onCloseRunBrowser, onNotifyRunTerminal, onAdvanceImSession, onRunTerminal } = deps
  const {
    claimAndExecutePostAction,
    getRun,
    insertPostActionInTx,
    kickAsyncPostActions,
    resolveIdempotentArchiveResult,
    summarizeRunUsageInTx,
  } = shared
  const { requireActiveLease } = leaseOps

  async function listRunEvents(
    runId: string,
    options?: {
      channel?: string
      order?: 'asc' | 'desc'
      cursor?: { occurredAt: number; seq: number; id: string }
      limit?: number
    },
  ): Promise<TaskRunEventRow[]> {
    const params: Param[] = [tenantId, runId]
    const clauses: string[] = ['tenant_id = $1', 'run_id = $2']
    if (options?.channel === 'ledger' || options?.channel === 'ops') {
      params.push(options.channel)
      clauses.push('channel = $' + String(params.length))
    }
    const order: 'asc' | 'desc' = options?.order === 'desc' ? 'desc' : 'asc'
    if (options?.cursor !== undefined) {
      params.push(options.cursor.occurredAt, options.cursor.seq, options.cursor.id)
      const tIdx = String(params.length - 2)
      const sIdx = String(params.length - 1)
      const iIdx = String(params.length)
      if (order === 'desc') {
        clauses.push(`(occurred_at < $${tIdx} OR (occurred_at = $${tIdx} AND (seq < $${sIdx} OR (seq = $${sIdx} AND id < $${iIdx}))))`)
      } else {
        clauses.push(`(occurred_at > $${tIdx} OR (occurred_at = $${tIdx} AND (seq > $${sIdx} OR (seq = $${sIdx} AND id > $${iIdx}))))`)
      }
    }
    const limit = Math.max(1, Math.min(501, Math.floor(options?.limit ?? 500)))
    const dir = order === 'desc' ? 'DESC' : 'ASC'
    return db.all<TaskRunEventRow>(
      `SELECT * FROM task_run_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY occurred_at ${dir}, seq ${dir}, id ${dir}
       LIMIT ${String(limit)}`,
      params,
    )
  }

  async function countRunEvents(runId: string, channel?: string): Promise<number> {
    const params: Param[] = [tenantId, runId]
    let where = 'tenant_id = $1 AND run_id = $2'
    if (channel === 'ledger' || channel === 'ops') {
      params.push(channel)
      where += ' AND channel = $3'
    }
    const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM task_run_events WHERE ${where}`, params)
    return Number(row?.n ?? 0)
  }

  async function getRunEventById(runId: string, eventId: string): Promise<TaskRunEventRow | undefined> {
    return db.get<TaskRunEventRow>(
      'SELECT * FROM task_run_events WHERE tenant_id = $1 AND run_id = $2 AND id = $3',
      [tenantId, runId, eventId],
    )
  }

  async function getRunArtifactById(artifactId: string): Promise<TaskRunArtifactRecord | undefined> {
    return db.get<TaskRunArtifactRecord>(
      'SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND id = $2',
      [tenantId, artifactId],
    )
  }

  async function ingestRunEvents(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    events: readonly RunnerEventInput[],
  ): Promise<{ accepted: number; duplicates: number }> {
    const activeRun = await requireActiveLease(runId, holderInput, leaseToken)
    if (events.length > 500) throw new HttpError(400, 'too_many_events', 'at most 500 events per batch')
    const now = Date.now()
    interface ValidatedEvent {
      dshSessionId: string
      channel: 'ledger' | 'ops'
      formatVersion: number
      seq: number
      eventType: string
      severity: 'info' | 'warn' | 'error'
      payload: Record<string, unknown>
      payloadJson: string
      occurredAt: number
    }
    const validated: ValidatedEvent[] = []
    for (const ev of events) {
      if (typeof ev.dshSessionId !== 'string' || ev.dshSessionId.trim() === '') {
        throw new HttpError(400, 'invalid_event', 'dshSessionId required')
      }
      if (!(TASK_RUN_EVENT_CHANNELS as readonly string[]).includes(ev.channel)) {
        throw new HttpError(400, 'invalid_event', 'invalid channel')
      }
      if (!(TASK_RUN_EVENT_SEVERITIES as readonly string[]).includes(ev.severity)) {
        throw new HttpError(400, 'invalid_event', 'invalid severity')
      }
      if (!Number.isSafeInteger(ev.formatVersion) || ev.formatVersion < 0) {
        throw new HttpError(400, 'invalid_event', 'formatVersion must be >= 0')
      }
      if (!Number.isSafeInteger(ev.seq)) {
        throw new HttpError(400, 'invalid_event', 'seq must be an integer')
      }
      if (ev.channel === 'ledger' && ev.seq < 0) {
        throw new HttpError(400, 'invalid_event', 'ledger seq must be >= 0')
      }
      if (ev.channel === 'ops' && (ev.formatVersion !== 0 || ev.seq < 1)) {
        throw new HttpError(400, 'invalid_event', 'ops events require formatVersion=0 and seq>=1')
      }
      const eventType = typeof ev.eventType === 'string' && ev.eventType.trim() !== '' ? ev.eventType.trim().slice(0, 128) : 'unknown'
      const payloadObj = ev.payload !== null && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
        ? ev.payload as Record<string, unknown>
        : {}
      const payloadJson = JSON.stringify(payloadObj)
      if (Buffer.byteLength(payloadJson, 'utf8') > MAX_EVENT_PAYLOAD_BYTES) {
        throw new HttpError(400, 'event_payload_too_large', 'single event payload exceeds 64 KiB limit')
      }
      const occurredAt = Number.isFinite(ev.occurredAt) ? Math.floor(ev.occurredAt) : now
      validated.push({
        dshSessionId: ev.dshSessionId.trim(),
        channel: ev.channel,
        formatVersion: ev.formatVersion,
        seq: ev.seq,
        eventType,
        severity: ev.severity,
        payload: payloadObj,
        payloadJson,
        occurredAt,
      })
    }
    if (validated.length === 0) return { accepted: 0, duplicates: 0 }

    const holder = normalizeLeaseHolder(holderInput)
    const holderCol = holder.kind === 'runner' ? 'runner_id = $4' : 'device_id = $4 AND runner_id IS NULL'
    const uniqueValidated: ValidatedEvent[] = []
    const seenBatchKeys = new Set<string>()
    let inBatchDuplicates = 0
    for (const ev of validated) {
      const key = `${ev.dshSessionId}\0${ev.channel}\0${String(ev.formatVersion)}\0${String(ev.seq)}`
      if (seenBatchKeys.has(key)) {
        inBatchDuplicates += 1
        continue
      }
      seenBatchKeys.add(key)
      uniqueValidated.push(ev)
    }

    const hasLedgerEvent = uniqueValidated.some((ev) => ev.channel === 'ledger')
    const firstLedgerSessionId = uniqueValidated.find((ev) => (
      ev.channel === 'ledger'
      && ev.dshSessionId !== ''
      && ev.dshSessionId !== 'telemetry'
      && !ev.dshSessionId.startsWith('run:')
      && !ev.dshSessionId.startsWith('server:')
    ))?.dshSessionId ?? null

    const txOutcome = await retryTransaction(db, async (tx) => {
      const txNow = Date.now()
      const lockedRun = await tx.run(
        `UPDATE task_runs
         SET status = CASE WHEN status = 'leased' AND $6 = 1 THEN 'running' ELSE status END,
             dsh_session_id = COALESCE(dsh_session_id, $7),
             lease_heartbeat_at = lease_heartbeat_at
         WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND ${holderCol}
           AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
           AND lease_expires_at > $5`,
        [tenantId, runId, leaseToken as string, holder.id, txNow, hasLedgerEvent ? 1 : 0, firstLedgerSessionId],
      )
      if (lockedRun !== 1) {
        throw new HttpError(409, 'lease_expired_or_mismatch', 'run lease expired or does not match')
      }

      const existingRow = await tx.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM task_run_events WHERE tenant_id = $1 AND run_id = $2',
        [tenantId, runId],
      )
      const totalEvents = Number(existingRow?.n ?? 0)
      let accepted = 0
      let dbDuplicates = 0
      let denialIncrements = 0
      const acceptedLedger: Array<{ eventType: string; severity: string; payload: Record<string, unknown> }> = []

      let toInsert = uniqueValidated
      if (totalEvents + uniqueValidated.length > MAX_EVENTS_PER_RUN) {
        const groups = new Map<string, { dshSessionId: string; channel: 'ledger' | 'ops'; formatVersion: number; seqs: number[] }>()
        for (const ev of uniqueValidated) {
          const gKey = `${ev.dshSessionId}\0${ev.channel}\0${String(ev.formatVersion)}`
          const g = groups.get(gKey)
          if (g !== undefined) {
            g.seqs.push(ev.seq)
          } else {
            groups.set(gKey, { dshSessionId: ev.dshSessionId, channel: ev.channel, formatVersion: ev.formatVersion, seqs: [ev.seq] })
          }
        }
        const existingKeys = new Set<string>()
        for (const g of groups.values()) {
          const params: Param[] = [tenantId, runId, g.dshSessionId, g.channel, g.formatVersion]
          const ph = g.seqs.map((s) => {
            params.push(s)
            return '$' + String(params.length)
          }).join(', ')
          const rows = await tx.all<{ seq: number }>(
            `SELECT seq FROM task_run_events
             WHERE tenant_id = $1 AND run_id = $2 AND dsh_session_id = $3 AND channel = $4 AND format_version = $5
               AND seq IN (${ph})`,
            params,
          )
          for (const r of rows) {
            existingKeys.add(`${g.dshSessionId}\0${g.channel}\0${String(g.formatVersion)}\0${String(Number(r.seq))}`)
          }
        }
        const netNew: ValidatedEvent[] = []
        for (const ev of uniqueValidated) {
          const key = `${ev.dshSessionId}\0${ev.channel}\0${String(ev.formatVersion)}\0${String(ev.seq)}`
          if (existingKeys.has(key)) {
            dbDuplicates += 1
          } else {
            netNew.push(ev)
          }
        }
        if (totalEvents + netNew.length > MAX_EVENTS_PER_RUN) {
          throw new HttpError(400, 'event_limit_exceeded', 'run exceeded maximum 10000 events')
        }
        toInsert = netNew
      }

      for (const ev of toInsert) {
        const inserted = await tx.run(
          `INSERT INTO task_run_events (
            id, tenant_id, run_id, dsh_session_id, channel, format_version, seq, event_type, severity, payload_json, occurred_at, received_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (tenant_id, run_id, dsh_session_id, channel, format_version, seq) DO NOTHING`,
          [newId('evt'), tenantId, runId, ev.dshSessionId, ev.channel, ev.formatVersion, ev.seq, ev.eventType, ev.severity, ev.payloadJson, ev.occurredAt, now],
        )
        if (inserted === 1) {
          accepted += 1
          if (ev.channel === 'ledger') {
            acceptedLedger.push({ eventType: ev.eventType, severity: ev.severity, payload: ev.payload })
          }
          if (ev.channel === 'ops' && (ev.eventType === 'tool.denied' || ev.eventType === 'security.blocked')) {
            denialIncrements += 1
          }
        } else {
          dbDuplicates += 1
        }
      }
      if (denialIncrements > 0) {
        await tx.run(
          'UPDATE task_runs SET denial_count = denial_count + $1 WHERE tenant_id = $2 AND id = $3',
          [denialIncrements, tenantId, runId],
        )
      }
      return { accepted, duplicates: inBatchDuplicates + dbDuplicates, acceptedLedger }
    }, { isolation: 'read_committed' })
    if (onRunEvents !== undefined && txOutcome.acceptedLedger.length > 0) {
      void Promise.resolve().then(() => onRunEvents(activeRun, txOutcome.acceptedLedger)).catch(() => undefined)
    }
    return { accepted: txOutcome.accepted, duplicates: txOutcome.duplicates }
  }

  async function attachRunArtifact(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    relPath: string,
    blob: StoredArtifactBlob,
    mimeType?: string,
  ): Promise<TaskRunArtifactRecord> {
    await requireActiveLease(runId, holderInput, leaseToken)
    const holder = normalizeLeaseHolder(holderInput)
    const holderCol = holder.kind === 'runner' ? 'runner_id = $4' : 'device_id = $4 AND runner_id IS NULL'
    return recordRunArtifact(db, tenantId, {
      runId,
      relPath,
      blob,
      mimeType,
      beforeRecordInTx: async (tx, txNow) => {
        const locked = await tx.run(
          `UPDATE task_runs
           SET lease_heartbeat_at = lease_heartbeat_at
           WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND ${holderCol}
             AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
             AND lease_expires_at > $5`,
          [tenantId, runId, leaseToken as string, holder.id, txNow],
        )
        if (locked !== 1) {
          throw new HttpError(409, 'lease_expired_or_mismatch', 'run lease expired or does not match')
        }
      },
    })
  }

  async function completeRun(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    body: RunnerCompleteRequest,
  ): Promise<{ ok: true; status: TaskRunStatus; archivedCount: number; archiveWarning?: string }> {
    const holder = normalizeLeaseHolder(holderInput)
    const leaseHash = typeof leaseToken === 'string' && leaseToken !== '' ? sha256(leaseToken) : null
    const holderMatchesRow = (row: TaskRunRow): boolean => (
      holder.kind === 'runner'
        ? row.runner_id === holder.id
        : row.device_id === holder.id && row.runner_id === null
    )
    const preCheck = await getRun(runId)
    if (preCheck !== undefined) {
      if (preCheck.status === 'handed_off') {
        return { ok: true, status: 'handed_off', archivedCount: 0 }
      }
      if (
        !ACTIVE_STATUS_SET.has(preCheck.status)
        && leaseHash !== null
        && preCheck.completed_lease_hash === leaseHash
        && holderMatchesRow(preCheck)
      ) {
        const archiveRes = await resolveIdempotentArchiveResult(runId)
        kickAsyncPostActions(runId, ['im_notify', 'im_session_advance', 'litellm_revoke'])
        return { ok: true, status: preCheck.status, ...archiveRes }
      }
    }
    await requireActiveLease(runId, holder, leaseToken)
    // Flush metering outside the SQLite/PG transaction to avoid nested transactions on SQLite.
    await metering.flush()
    const now = Date.now()
    const cappedReply = typeof body.assistantReplyText === 'string' && body.assistantReplyText.trim() !== ''
      ? body.assistantReplyText.trim().slice(0, 16_384)
      : null
    const holderCol = holder.kind === 'runner' ? 'runner_id = $15' : 'device_id = $15 AND runner_id IS NULL'
    const hasSplitCallbacks = onCloseRunBrowser !== undefined || onNotifyRunTerminal !== undefined || onAdvanceImSession !== undefined
    const shouldEnqueueImNotify = hasSplitCallbacks ? onNotifyRunTerminal !== undefined : onRunTerminal !== undefined

    const txResult = await retryTransaction(db, async (tx) => {
      const fresh = await tx.get<TaskRunRow>(
        'SELECT * FROM task_runs WHERE tenant_id = $1 AND id = $2',
        [tenantId, runId],
      )
      if (fresh === undefined) throw new HttpError(404, 'run_not_found')
      if (fresh.status === 'handed_off') {
        return { kind: 'handed_off' as const }
      }
      if (
        !ACTIVE_STATUS_SET.has(fresh.status)
        && leaseHash !== null
        && fresh.completed_lease_hash === leaseHash
        && holderMatchesRow(fresh)
      ) {
        return { kind: 'idempotent' as const, status: fresh.status }
      }
      if (
        !holderMatchesRow(fresh)
        || fresh.lease_token !== leaseToken
        || !ACTIVE_STATUS_SET.has(fresh.status)
        || fresh.lease_expires_at === null
        || Number(fresh.lease_expires_at) <= now
      ) {
        throw new HttpError(409, 'lease_expired_or_mismatch', 'run lease expired or does not match')
      }

      let cancelled = body.cancelled === true || Number(fresh.cancelled) === 1
      const timedOut = body.timedOut === true
      let status: TaskRunStatus
      if (cancelled) status = 'cancelled'
      else if (timedOut) status = 'timed_out'
      else if (body.exitCode === 0 && (body.errorSummary === undefined || body.errorSummary === '')) status = 'succeeded'
      else status = 'failed'

      const keepSealedForLitellm = gateway?.kind === 'litellm'
        && fresh.gateway_key_sealed !== null
        && fresh.gateway_key_sealed !== ''

      const runAtomicCompleteInTx = (
        targetStatus: TaskRunStatus,
        targetCancelled: boolean,
        requireCancelledVal: 0 | 1 | null,
      ): Promise<number> => {
        const cancelGuard = requireCancelledVal === null ? '' : ` AND cancelled = ${String(requireCancelledVal)}`
        const errorExpr = targetCancelled ? 'COALESCE(error_summary, $8)' : '$8'
        return tx.run(
          `UPDATE task_runs
           SET status = $1,
               dsh_session_id = COALESCE($2, dsh_session_id),
               exit_code = $3,
               exit_signal = $4,
               timed_out = $5,
               cancelled = $6,
               final_reason = $7,
               error_summary = ${errorExpr},
               final_reply_text = COALESCE($9, final_reply_text),
               finished_at = $10,
               completed_lease_hash = $11,
               lease_token = NULL,
               lease_expires_at = NULL,
               gateway_key_hash = NULL,
               gateway_key_sealed = CASE WHEN $16 = 1 THEN gateway_key_sealed ELSE NULL END
           WHERE tenant_id = $12 AND id = $13 AND lease_token = $14 AND ${holderCol}
             AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
             AND lease_expires_at > $17${cancelGuard}`,
          [
            targetStatus,
            body.dshSessionId ?? null,
            body.exitCode ?? null,
            body.exitSignal ?? null,
            timedOut ? 1 : 0,
            targetCancelled ? 1 : 0,
            body.finalReason?.slice(0, 128) ?? null,
            body.errorSummary?.slice(0, 4000) ?? null,
            cappedReply,
            now,
            leaseHash,
            tenantId,
            runId,
            leaseToken as string,
            holder.id,
            keepSealedForLitellm ? 1 : 0,
            now,
          ],
        )
      }

      let updated = await runAtomicCompleteInTx(status, cancelled, cancelled ? null : 0)
      if (updated !== 1 && !cancelled) {
        const recheck = await tx.get<TaskRunRow>(
          'SELECT * FROM task_runs WHERE tenant_id = $1 AND id = $2',
          [tenantId, runId],
        )
        if (recheck !== undefined && recheck.status === 'handed_off') {
          return { kind: 'handed_off' as const }
        }
        if (
          recheck !== undefined
          && !ACTIVE_STATUS_SET.has(recheck.status)
          && leaseHash !== null
          && recheck.completed_lease_hash === leaseHash
          && holderMatchesRow(recheck)
        ) {
          return { kind: 'idempotent' as const, status: recheck.status }
        }
        if (
          recheck !== undefined
          && holderMatchesRow(recheck)
          && recheck.lease_token === leaseToken
          && ACTIVE_STATUS_SET.has(recheck.status)
          && Number(recheck.cancelled) === 1
        ) {
          cancelled = true
          status = 'cancelled'
          updated = await runAtomicCompleteInTx('cancelled', true, 1)
        }
      }
      if (updated !== 1) {
        throw new HttpError(409, 'lease_expired_or_mismatch', 'lease lost during completion')
      }

      const usage = await summarizeRunUsageInTx(tx, runId)
      await tx.run(
        `UPDATE task_runs
         SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
         WHERE tenant_id = $6 AND id = $7`,
        [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, runId],
      )

      await tx.run('DELETE FROM proxy_keys WHERE tenant_id = $1 AND run_id = $2', [tenantId, runId])
      await tx.run('DELETE FROM kb_run_tokens WHERE tenant_id = $1 AND run_id = $2', [tenantId, runId])

      const cancelledApprovals = approvalStore !== undefined
        ? await approvalStore.cancelPendingApprovalsForRunInTx(tx, runId, `run_${status}`, now)
        : []

      let hasArchiveSpace = false
      if (fresh.job_id !== null) {
        await shared.updateJobLastRunStatus(tx, fresh.job_id, fresh, status, now)
      }
      if (status === 'succeeded') {
        hasArchiveSpace = fresh.archive_kb_space_id !== null
          && fresh.archive_kb_space_id !== undefined
          && fresh.archive_kb_space_id !== ''
      }

      const effectiveSessionId = body.dshSessionId ?? fresh.dsh_session_id
      if (
        status === 'succeeded'
        && fresh.device_id !== null
        && fresh.runner_id === null
        && effectiveSessionId !== null
        && effectiveSessionId !== ''
        && /^[A-Za-z0-9._:-]{1,128}$/u.test(effectiveSessionId)
      ) {
        const title = fresh.prompt.trim().replace(/\s+/gu, ' ').slice(0, 80) || effectiveSessionId
        const runStartAnchor = Number(fresh.started_at ?? fresh.queued_at)
        await tx.run(
          `INSERT INTO session_catalog (tenant_id, user_id, device_id, dsh_session_id, title, workspace_label, preset, turn_count, updated_at, deleted_at, sync_revision)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL, 1, $6, NULL, 0)
           ON CONFLICT (tenant_id, user_id, device_id, dsh_session_id) DO UPDATE SET
             turn_count = CASE
               WHEN session_catalog.sync_revision > 0 AND session_catalog.updated_at >= $7 THEN session_catalog.turn_count
               ELSE session_catalog.turn_count + 1
             END,
             updated_at = CASE WHEN $6 >= session_catalog.updated_at THEN $6 ELSE session_catalog.updated_at END
           WHERE session_catalog.deleted_at IS NULL`,
          [tenantId, fresh.user_id, fresh.device_id, effectiveSessionId, title, now, runStartAnchor],
        )
      }

      const asyncActions: PostActionKind[] = []
      if (hasArchiveSpace) {
        await insertPostActionInTx(tx, runId, 'kb_archive', now)
      }
      if (shouldEnqueueImNotify) {
        await insertPostActionInTx(tx, runId, 'im_notify', now)
        asyncActions.push('im_notify')
      }
      if (onAdvanceImSession !== undefined && fresh.im_session_id !== null && fresh.im_session_id !== '') {
        await insertPostActionInTx(tx, runId, 'im_session_advance', now)
        asyncActions.push('im_session_advance')
      }
      if (keepSealedForLitellm) {
        await insertPostActionInTx(tx, runId, 'litellm_revoke', now)
      }

      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'system',
        action: status === 'succeeded' ? 'run.succeeded' : 'run.finished',
        target: runId,
        detail: {
          status,
          exitCode: body.exitCode ?? undefined,
          timedOut,
          cancelled,
          ...(holder.kind === 'runner' ? { runnerId: holder.id } : { deviceId: holder.id }),
        },
      })

      return {
        kind: 'completed' as const,
        status,
        cancelledApprovals,
        hasArchiveSpace,
        hasLitellmRevoke: keepSealedForLitellm,
        asyncActions,
      }
    }, { isolation: 'read_committed' })

    if (txResult.kind === 'handed_off') {
      return { ok: true, status: 'handed_off', archivedCount: 0 }
    }
    if (txResult.kind === 'idempotent') {
      const archiveRes = await resolveIdempotentArchiveResult(runId)
      kickAsyncPostActions(runId, ['im_notify', 'im_session_advance', 'litellm_revoke'])
      return { ok: true, status: txResult.status, ...archiveRes }
    }

    if (approvalStore !== undefined && txResult.cancelledApprovals.length > 0) {
      approvalStore.emitCancelledApprovals(txResult.cancelledApprovals)
    }
    if (onCloseRunBrowser !== undefined) {
      void Promise.resolve().then(() => onCloseRunBrowser(runId)).catch(() => undefined)
    }

    if (txResult.hasLitellmRevoke) {
      await claimAndExecutePostAction(runId, 'litellm_revoke').catch(() => undefined)
    }
    let archivedCount = 0
    let archiveWarning: string | undefined
    if (txResult.hasArchiveSpace) {
      const archiveRes = await resolveIdempotentArchiveResult(runId)
      archivedCount = archiveRes.archivedCount
      archiveWarning = archiveRes.archiveWarning
    }
    if (txResult.asyncActions.length > 0) {
      kickAsyncPostActions(runId, txResult.asyncActions)
    }

    return { ok: true, status: txResult.status, archivedCount, ...(archiveWarning !== undefined ? { archiveWarning } : {}) }
  }

  return {
    listRunEvents,
    countRunEvents,
    getRunEventById,
    getRunArtifactById,
    ingestRunEvents,
    attachRunArtifact,
    completeRun,
  }
}

export type AutomationRunsLifecycleOps = ReturnType<typeof createAutomationRunsLifecycleOps>
