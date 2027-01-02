import type { ImProvider } from '@dsmatrix/protocol'
import type { ReplyHandle } from '@dsmatrix/im-adapters'
import { newId } from '../crypto.ts'
import { retryTransaction, type Db, type Param } from '../db.ts'
import {
  ACTIVE_IM_RUN_STATUSES,
  classifyUnrecoverableSessionResumeError,
  IM_POST_ACTION_ADVANCE_GRACE_MS,
  MAX_SESSION_QUEUE_DEPTH,
  PENDING_CLAIM_TTL_MS,
  PENDING_SESSION_CLAIM_PREFIX,
  QUEUE_DISPATCH_CLAIM_TTL_MS,
  type ImChatSessionRow,
  type ImSessionQueueRow,
} from './store-types.ts'

export function createImSessionsOps(db: Db, tenantId: string) {
  async function getChatSessionById(id: string): Promise<ImChatSessionRow | undefined> {
    return db.get<ImChatSessionRow>(
      'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
  }

  async function resetChatSessionForRoute(input: {
    accountId: string
    externalChatId: string
    threadId: string
    exceptUserId?: string
  }): Promise<number> {
    const threadId = input.threadId || ''
    return retryTransaction(db, async (tx) => {
      const existing = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2 AND external_chat_id = $3 AND thread_id = $4',
        [tenantId, input.accountId, input.externalChatId, threadId],
      )
      if (existing === undefined) return 0
      if (input.exceptUserId !== undefined && existing.user_id === input.exceptUserId) return 0
      await tx.run(
        `DELETE FROM run_input_attachments
         WHERE tenant_id = $1 AND run_id IS NULL
           AND queue_item_id IN (SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2)`,
        [tenantId, existing.id],
      )
      await tx.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, existing.id])
      return tx.run('DELETE FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, existing.id])
    }, { isolation: 'read_committed' })
  }

  async function getOrCreateChatSession(input: {
    accountId: string
    provider: ImProvider
    externalChatId: string
    threadId: string
    userId: string
    senderSubject?: string
    replyHandle?: ReplyHandle
    now?: number
  }): Promise<ImChatSessionRow> {
    const now = input.now ?? Date.now()
    const threadId = input.threadId || ''
    const handleJson = input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null
    const handleExp = input.replyHandle?.expiresAt ?? null
    const senderSubject = input.senderSubject !== undefined && input.senderSubject.trim() !== ''
      ? input.senderSubject.trim().slice(0, 256)
      : null

    return retryTransaction(db, async (tx) => {
      const existing = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2 AND external_chat_id = $3 AND thread_id = $4',
        [tenantId, input.accountId, input.externalChatId, threadId],
      )
      if (existing !== undefined && existing.user_id !== input.userId) {
        // Re-bound identity: drop previous user's session & queued prompts and create a fresh session ID so previous runs cannot hand off into the new user.
        await tx.run(
          `DELETE FROM run_input_attachments
           WHERE tenant_id = $1 AND run_id IS NULL
             AND queue_item_id IN (SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2)`,
          [tenantId, existing.id],
        )
        await tx.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, existing.id])
        await tx.run('DELETE FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, existing.id])
      } else if (existing !== undefined) {
        // Avoid clobbering an active non-WeChat run's reply handle when another DM message arrives concurrently.
        const shouldUpdateHandle = handleJson !== null
          && (existing.active_run_id === null || input.replyHandle?.kind === 'context_token')
        const nextHandleJson = shouldUpdateHandle ? handleJson : null
        const nextHandleExp = shouldUpdateHandle ? handleExp : null
        if (nextHandleJson !== null || (senderSubject !== null && existing.sender_subject !== senderSubject)) {
          await tx.run(
            `UPDATE im_chat_sessions
             SET reply_handle_json = COALESCE($1, reply_handle_json),
                 reply_handle_expires_at = CASE WHEN $1 IS NOT NULL THEN $2 ELSE reply_handle_expires_at END,
                 sender_subject = COALESCE($3, sender_subject),
                 updated_at = $4
             WHERE tenant_id = $5 AND id = $6`,
            [nextHandleJson, nextHandleExp, senderSubject, now, tenantId, existing.id],
          )
          return {
            ...existing,
            reply_handle_json: nextHandleJson ?? existing.reply_handle_json,
            reply_handle_expires_at: nextHandleJson !== null ? nextHandleExp : existing.reply_handle_expires_at,
            sender_subject: senderSubject ?? existing.sender_subject ?? null,
            updated_at: now,
          }
        }
        return existing
      }
      const id = newId('ims')
      await tx.run(
        `INSERT INTO im_chat_sessions (
           id, tenant_id, account_id, provider, external_chat_id, thread_id,
           user_id, sender_subject, device_id, dsh_session_id, active_run_id, last_run_id,
           reply_handle_json, reply_handle_expires_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, NULL, NULL, $9, $10, $11)
         ON CONFLICT (tenant_id, account_id, external_chat_id, thread_id) DO NOTHING`,
        [id, tenantId, input.accountId, input.provider, input.externalChatId, threadId, input.userId, senderSubject, handleJson, handleExp, now],
      )
      const loaded = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2 AND external_chat_id = $3 AND thread_id = $4',
        [tenantId, input.accountId, input.externalChatId, threadId],
      )
      if (loaded === undefined) throw new Error('failed to load im chat session')
      return loaded
    }, { isolation: 'read_committed' })
  }

  async function updateChatSession(
    sessionId: string,
    patch: {
      deviceId?: string | null
      dshSessionId?: string | null
      activeRunId?: string | null
      lastRunId?: string | null
      replyHandle?: ReplyHandle | null
      bumpSessionVersion?: boolean
    },
    now = Date.now(),
  ): Promise<void> {
    const sets: string[] = ['updated_at = $1']
    const params: Param[] = [now]
    if (patch.deviceId !== undefined) {
      params.push(patch.deviceId)
      sets.push(`device_id = $${String(params.length)}`)
    }
    if (patch.dshSessionId !== undefined) {
      params.push(patch.dshSessionId)
      sets.push(`dsh_session_id = $${String(params.length)}`)
    }
    if (patch.activeRunId !== undefined) {
      params.push(patch.activeRunId)
      sets.push(`active_run_id = $${String(params.length)}`)
    }
    if (patch.lastRunId !== undefined) {
      params.push(patch.lastRunId)
      sets.push(`last_run_id = $${String(params.length)}`)
    }
    if (patch.replyHandle !== undefined) {
      params.push(patch.replyHandle === null ? null : JSON.stringify(patch.replyHandle))
      sets.push(`reply_handle_json = $${String(params.length)}`)
      params.push(patch.replyHandle?.expiresAt ?? null)
      sets.push(`reply_handle_expires_at = $${String(params.length)}`)
    }
    if (patch.bumpSessionVersion === true) {
      sets.push('session_version = session_version + 1')
    }
    params.push(tenantId, sessionId)
    await db.run(
      `UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE tenant_id = $${String(params.length - 1)} AND id = $${String(params.length)}`,
      params,
    )
  }

  async function enqueueSessionMessage(input: {
    sessionId: string
    messageId: string
    prompt: string
    replyHandle?: ReplyHandle
    now?: number
  }): Promise<{ ok: true; position: number } | { ok: false; reason: 'queue_full' }> {
    const now = input.now ?? Date.now()
    const countRow = await db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2',
      [tenantId, input.sessionId],
    )
    const existing = Number(countRow?.n ?? 0)
    if (existing >= MAX_SESSION_QUEUE_DEPTH) {
      return { ok: false, reason: 'queue_full' }
    }
    await db.run(
      `INSERT INTO im_session_queue (id, tenant_id, session_id, message_id, prompt, reply_handle_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        newId('imq'),
        tenantId,
        input.sessionId,
        input.messageId,
        input.prompt,
        input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null,
        now,
      ],
    )
    return { ok: true, position: existing + 1 }
  }

  async function dequeueSessionMessage(sessionId: string): Promise<ImSessionQueueRow | undefined> {
    return retryTransaction(db, async (tx) => {
      const next = await tx.get<ImSessionQueueRow>(
        'SELECT * FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at ASC, id ASC LIMIT 1',
        [tenantId, sessionId],
      )
      if (next === undefined) return undefined
      const removed = await tx.run(
        'DELETE FROM im_session_queue WHERE tenant_id = $1 AND id = $2',
        [tenantId, next.id],
      )
      return removed === 1 ? next : undefined
    }, { isolation: 'read_committed' })
  }

  async function countSessionQueue(sessionId: string): Promise<number> {
    const row = await db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2',
      [tenantId, sessionId],
    )
    return Number(row?.n ?? 0)
  }

  async function clearSessionQueue(sessionId: string): Promise<number> {
    return retryTransaction(db, async (tx) => {
      await tx.run(
        `DELETE FROM run_input_attachments
         WHERE tenant_id = $1 AND run_id IS NULL
           AND queue_item_id IN (SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2)`,
        [tenantId, sessionId],
      )
      return tx.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, sessionId])
    })
  }

  async function clearSessionQueuesForAccount(accountId: string): Promise<number> {
    if (accountId === '') return 0
    const sessions = await db.all<{ id: string }>(
      'SELECT id FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2',
      [tenantId, accountId],
    )
    let removed = 0
    for (const s of sessions) {
      removed += await clearSessionQueue(s.id)
    }
    return removed
  }

  async function clearSessionQueuesForUser(userId: string, provider?: ImProvider): Promise<number> {
    const sessions = provider !== undefined
      ? await db.all<{ id: string }>(
          'SELECT id FROM im_chat_sessions WHERE tenant_id = $1 AND user_id = $2 AND provider = $3',
          [tenantId, userId, provider],
        )
      : await db.all<{ id: string }>(
          'SELECT id FROM im_chat_sessions WHERE tenant_id = $1 AND user_id = $2',
          [tenantId, userId],
        )
    let removed = 0
    for (const s of sessions) {
      removed += await clearSessionQueue(s.id)
    }
    return removed
  }

  function isQueueHeadDue(head: ImSessionQueueRow, now: number, staleClaimCutoff: number): boolean {
    const state = head.state ?? 'queued'
    if (state === 'queued') return Number(head.next_retry_at ?? 0) <= now
    if (state === 'dispatching') return head.claimed_at === null || head.claimed_at === undefined || Number(head.claimed_at) <= staleClaimCutoff
    return false
  }

  async function bindClaimedSessionRun(
    sessionId: string,
    claimToken: string,
    runId: string,
    patch: { deviceId?: string | null; replyHandle?: ReplyHandle },
    now = Date.now(),
  ): Promise<boolean> {
    const sets = ['active_run_id = $1', 'last_run_id = $1', 'updated_at = $2']
    const params: Param[] = [runId, now]
    if (patch.deviceId !== undefined) {
      params.push(patch.deviceId)
      sets.push(`device_id = $${String(params.length)}`)
    }
    if (patch.replyHandle !== undefined) {
      params.push(JSON.stringify(patch.replyHandle))
      sets.push(`reply_handle_json = $${String(params.length)}`)
      params.push(patch.replyHandle.expiresAt ?? null)
      sets.push(`reply_handle_expires_at = $${String(params.length)}`)
    }
    params.push(tenantId, sessionId, claimToken)
    const updated = await db.run(
      `UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE tenant_id = $${String(params.length - 2)} AND id = $${String(params.length - 1)} AND active_run_id = $${String(params.length)}`,
      params,
    )
    return updated === 1
  }

  async function bindClaimedSessionRunAndAckQueue(
    sessionId: string,
    claimToken: string,
    runId: string,
    queueItemId: string,
    patch: { deviceId?: string | null; replyHandle?: ReplyHandle },
    now = Date.now(),
  ): Promise<'bound' | 'taken_over' | 'stopped'> {
    return retryTransaction(db, async (tx) => {
      await tx.run(
        'UPDATE im_chat_sessions SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
        [tenantId, sessionId],
      )
      const sets = ['active_run_id = $1', 'last_run_id = $1', 'updated_at = $2']
      const params: Param[] = [runId, now]
      if (patch.deviceId !== undefined) {
        params.push(patch.deviceId)
        sets.push(`device_id = $${String(params.length)}`)
      }
      if (patch.replyHandle !== undefined) {
        params.push(JSON.stringify(patch.replyHandle))
        sets.push(`reply_handle_json = $${String(params.length)}`)
        params.push(patch.replyHandle.expiresAt ?? null)
        sets.push(`reply_handle_expires_at = $${String(params.length)}`)
      }
      params.push(tenantId, sessionId, claimToken)
      const updated = await tx.run(
        `UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE tenant_id = $${String(params.length - 2)} AND id = $${String(params.length - 1)} AND active_run_id = $${String(params.length)}`,
        params,
      )
      if (updated === 1) {
        await tx.run('DELETE FROM run_input_attachments WHERE tenant_id = $1 AND run_id IS NULL AND queue_item_id = $2', [tenantId, queueItemId])
        await tx.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, queueItemId])
        return 'bound'
      }
      const curSession = await tx.get<{ active_run_id: string | null }>(
        'SELECT active_run_id FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, sessionId],
      )
      if (curSession?.active_run_id === runId) {
        await tx.run('DELETE FROM run_input_attachments WHERE tenant_id = $1 AND run_id IS NULL AND queue_item_id = $2', [tenantId, queueItemId])
        await tx.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, queueItemId])
        return 'bound'
      }
      const queueStillPresent = await tx.get<{ id: string }>(
        'SELECT id FROM im_session_queue WHERE tenant_id = $1 AND id = $2',
        [tenantId, queueItemId],
      )
      if ((curSession?.active_run_id !== null && curSession?.active_run_id !== undefined) || queueStillPresent !== undefined) {
        return 'taken_over'
      }
      return 'stopped'
    }, { isolation: 'read_committed' })
  }

  async function releaseSessionClaimAndAckQueue(
    sessionId: string,
    claimToken: string,
    queueItemId: string,
    now = Date.now(),
    options?: { forceAck?: boolean },
  ): Promise<boolean> {
    return retryTransaction(db, async (tx) => {
      await tx.run(
        'UPDATE im_chat_sessions SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
        [tenantId, sessionId],
      )
      const updated = await tx.run(
        'UPDATE im_chat_sessions SET active_run_id = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND active_run_id = $4',
        [now, tenantId, sessionId, claimToken],
      )
      if (updated === 1 || options?.forceAck === true) {
        await tx.run('DELETE FROM run_input_attachments WHERE tenant_id = $1 AND run_id IS NULL AND queue_item_id = $2', [tenantId, queueItemId])
        await tx.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, queueItemId])
      }
      return updated === 1
    }, { isolation: 'read_committed' })
  }

  async function resetChatSessionDshSession(
    sessionId: string,
    input: { expectedActiveRunId?: string; deviceId?: string | null; now?: number } = {},
  ): Promise<{ updated: boolean; sessionVersion: number }> {
    const now = input.now ?? Date.now()
    return retryTransaction(db, async (tx) => {
      const sets = ['dsh_session_id = NULL', 'session_version = session_version + 1', 'updated_at = $1']
      const params: Param[] = [now]
      if (input.deviceId !== undefined) {
        params.push(input.deviceId)
        sets.push(`device_id = $${String(params.length)}`)
      }
      params.push(tenantId, sessionId)
      let whereSql = `tenant_id = $${String(params.length - 1)} AND id = $${String(params.length)}`
      if (input.expectedActiveRunId !== undefined) {
        params.push(input.expectedActiveRunId)
        whereSql += ` AND active_run_id = $${String(params.length)}`
      }
      const updated = await tx.run(`UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE ${whereSql}`, params)
      const row = await tx.get<{ session_version: number }>(
        'SELECT session_version FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, sessionId],
      )
      return { updated: updated === 1, sessionVersion: Number(row?.session_version ?? 0) }
    }, { isolation: 'read_committed' })
  }

  interface TerminalRunConvergencePatch {
    clearDshSessionId?: boolean
    dshSessionId?: string
    deviceId?: string
  }

  async function resolveTerminalRunSessionPatchInTx(
    tx: Db,
    session: ImChatSessionRow,
    staleRunId: string,
  ): Promise<TerminalRunConvergencePatch> {
    const runRow = await tx.get<{
      status: string
      dsh_session_id: string | null
      device_id: string | null
      final_reason: string | null
      error_summary: string | null
      im_session_id: string | null
      im_session_version: number | null
    }>(
      'SELECT status, dsh_session_id, device_id, final_reason, error_summary, im_session_id, im_session_version FROM task_runs WHERE tenant_id = $1 AND id = $2',
      [tenantId, staleRunId],
    )
    if (runRow === undefined || runRow.status === 'handed_off' || (runRow.im_session_id !== null && runRow.im_session_id !== session.id)) return {}
    const currentVersion = Number(session.session_version ?? 0)
    if (runRow.im_session_version !== null && Number(runRow.im_session_version) !== currentVersion) {
      return {}
    }
    const resumeFailure = classifyUnrecoverableSessionResumeError(runRow)
    if (
      resumeFailure !== undefined
      && (runRow.dsh_session_id === null || runRow.dsh_session_id === '' || session.dsh_session_id === runRow.dsh_session_id)
    ) {
      return { clearDshSessionId: true }
    }
    if (runRow.status === 'succeeded' && runRow.dsh_session_id !== null && runRow.dsh_session_id !== '') {
      return {
        dshSessionId: runRow.dsh_session_id,
        ...(runRow.device_id !== null ? { deviceId: runRow.device_id } : {}),
      }
    }
    return {}
  }

  async function claimSessionWithOptionalConvergenceInTx(
    tx: Db,
    session: ImChatSessionRow,
    claimToken: string,
    staleActiveRunId: string | null,
    convergence: TerminalRunConvergencePatch,
    now: number,
  ): Promise<{ claimed: boolean; session: ImChatSessionRow }> {
    const sets = ['active_run_id = $1', 'updated_at = $2']
    const params: Param[] = [claimToken, now]
    let nextDshSessionId = session.dsh_session_id
    let nextDeviceId = session.device_id
    let nextVersion = Number(session.session_version ?? 0)

    if (convergence.clearDshSessionId === true) {
      sets.push('dsh_session_id = NULL', 'session_version = session_version + 1')
      nextDshSessionId = null
      nextVersion += 1
    } else if (convergence.dshSessionId !== undefined) {
      params.push(convergence.dshSessionId)
      sets.push(`dsh_session_id = $${String(params.length)}`)
      nextDshSessionId = convergence.dshSessionId
      if (convergence.deviceId !== undefined) {
        params.push(convergence.deviceId)
        sets.push(`device_id = $${String(params.length)}`)
        nextDeviceId = convergence.deviceId
      }
    }

    params.push(tenantId, session.id)
    let whereSql = `tenant_id = $${String(params.length - 1)} AND id = $${String(params.length)}`
    if (staleActiveRunId === null) {
      whereSql += ' AND active_run_id IS NULL'
    } else {
      params.push(staleActiveRunId)
      whereSql += ` AND active_run_id = $${String(params.length)}`
    }
    const updated = await tx.run(`UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE ${whereSql}`, params)
    if (updated !== 1) return { claimed: false, session }
    return {
      claimed: true,
      session: {
        ...session,
        active_run_id: claimToken,
        dsh_session_id: nextDshSessionId,
        device_id: nextDeviceId,
        session_version: nextVersion,
        updated_at: now,
      },
    }
  }

  async function releaseSessionClaim(sessionId: string, claimToken: string, now = Date.now()): Promise<boolean> {
    const updated = await db.run(
      'UPDATE im_chat_sessions SET active_run_id = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND active_run_id = $4',
      [now, tenantId, sessionId, claimToken],
    )
    return updated === 1
  }

  async function clearActiveRunIfMatches(sessionId: string, expectedActiveRunId: string, now = Date.now()): Promise<boolean> {
    const updated = await db.run(
      'UPDATE im_chat_sessions SET active_run_id = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND active_run_id = $4',
      [now, tenantId, sessionId, expectedActiveRunId],
    )
    return updated === 1
  }

  async function resetChatSessionContext(input: {
    sessionId: string
    activeStatuses?: ReadonlySet<string>
    now?: number
  }): Promise<{ ok: true; session: ImChatSessionRow } | { ok: false; reason: 'not_found' | 'session_busy' }> {
    const now = input.now ?? Date.now()
    const activeStatuses = input.activeStatuses ?? ACTIVE_IM_RUN_STATUSES
    return retryTransaction(db, async (tx) => {
      const locked = await tx.run(
        'UPDATE im_chat_sessions SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (locked !== 1) return { ok: false, reason: 'not_found' }
      const session = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (session === undefined) return { ok: false, reason: 'not_found' }
      if (session.active_run_id !== null) {
        if (session.active_run_id.startsWith(PENDING_SESSION_CLAIM_PREFIX)) {
          if (now - Number(session.updated_at) < PENDING_CLAIM_TTL_MS) {
            return { ok: false, reason: 'session_busy' }
          }
        } else {
          const runRow = await tx.get<{ status: string }>(
            'SELECT status FROM task_runs WHERE tenant_id = $1 AND id = $2',
            [tenantId, session.active_run_id],
          )
          if (runRow !== undefined && activeStatuses.has(runRow.status)) {
            return { ok: false, reason: 'session_busy' }
          }
        }
      }
      await tx.run(
        'UPDATE im_chat_sessions SET dsh_session_id = NULL, active_run_id = NULL, session_version = session_version + 1, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
        [now, tenantId, session.id],
      )
      const refreshed = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, session.id],
      )
      if (refreshed === undefined) return { ok: false, reason: 'not_found' }
      return { ok: true, session: refreshed }
    }, { isolation: 'read_committed' })
  }

  /**
   * Atomically either queues a P2P message when a run, pending dispatch claim, or queued backlog exists
   * on the session, or reserves the slot with a unique `pending:*` claim token via CAS UPDATE
   * so concurrent inbound bursts preserve strict FIFO ordering and never create duplicate runs.
   */
  async function checkOrQueueSessionMessage(input: {
    sessionId: string
    activeStatuses: ReadonlySet<string>
    messageId: string
    prompt: string
    userId?: string
    replyHandle?: ReplyHandle
    now?: number
    onQueuedInTx?: (tx: Db, queueItemId: string, now: number) => Promise<void>
  }): Promise<
    | { kind: 'ready'; session: ImChatSessionRow; claimToken: string }
    | { kind: 'queued'; position: number; queueItemId: string }
    | { kind: 'queue_full' }
  > {
    const now = input.now ?? Date.now()
    return retryTransaction(db, async (tx) => {
      const enqueueInTx = async (session: ImChatSessionRow): Promise<{ kind: 'queued'; position: number; queueItemId: string } | { kind: 'queue_full' }> => {
        const statsRow = await tx.get<{ n: number; max_created_at: number | null }>(
          'SELECT COUNT(*) AS n, MAX(created_at) AS max_created_at FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2',
          [tenantId, session.id],
        )
        const existing = Number(statsRow?.n ?? 0)
        if (existing >= MAX_SESSION_QUEUE_DEPTH) return { kind: 'queue_full' }
        const monotonicCreatedAt = existing > 0 && statsRow?.max_created_at !== null && statsRow?.max_created_at !== undefined
          ? Math.max(now, Number(statsRow.max_created_at) + 1)
          : now
        const queueItemId = newId('imq')
        await tx.run(
          `INSERT INTO im_session_queue (
             id, tenant_id, session_id, message_id, prompt, reply_handle_json,
             created_at, state, attempts, claimed_at, next_retry_at, last_error, user_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', 0, NULL, 0, NULL, $8)`,
          [
            queueItemId,
            tenantId,
            session.id,
            input.messageId,
            input.prompt,
            input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null,
            monotonicCreatedAt,
            input.userId ?? session.user_id,
          ],
        )
        if (input.onQueuedInTx !== undefined) {
          await input.onQueuedInTx(tx, queueItemId, now)
        }
        return { kind: 'queued', position: existing + 1, queueItemId }
      }

      const locked = await tx.run(
        'UPDATE im_chat_sessions SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (locked !== 1) throw new Error('im_chat_session_not_found')
      const session = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (session === undefined) throw new Error('im_chat_session_not_found')

      const backlogHead = await tx.get<{ id: string }>(
        'SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2 LIMIT 1',
        [tenantId, session.id],
      )
      if (backlogHead !== undefined) {
        return enqueueInTx(session)
      }

      let staleActiveRunId: string | null = null
      let convergence: TerminalRunConvergencePatch = {}
      if (session.active_run_id !== null) {
        if (session.active_run_id.startsWith(PENDING_SESSION_CLAIM_PREFIX)) {
          if (now - Number(session.updated_at) < PENDING_CLAIM_TTL_MS) {
            return enqueueInTx(session)
          }
          staleActiveRunId = session.active_run_id
        } else {
          const runRow = await tx.get<{ status: string }>(
            'SELECT status FROM task_runs WHERE tenant_id = $1 AND id = $2',
            [tenantId, session.active_run_id],
          )
          if (runRow !== undefined && input.activeStatuses.has(runRow.status)) {
            return enqueueInTx(session)
          }
          staleActiveRunId = session.active_run_id
          convergence = await resolveTerminalRunSessionPatchInTx(tx, session, staleActiveRunId)
        }
      }

      const claimToken = `${PENDING_SESSION_CLAIM_PREFIX}${newId('imc')}`
      const claimResult = await claimSessionWithOptionalConvergenceInTx(
        tx,
        session,
        claimToken,
        staleActiveRunId,
        convergence,
        now,
      )
      if (!claimResult.claimed) {
        const latest = await tx.get<ImChatSessionRow>(
          'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
          [tenantId, input.sessionId],
        )
        if (latest === undefined) throw new Error('im_chat_session_not_found')
        return enqueueInTx(latest)
      }
      return { kind: 'ready', session: claimResult.session, claimToken }
    }, { isolation: 'read_committed' })
  }

  /**
   * Atomically finishes the active run on a session (only when active_run_id and session_version match)
   * and claims the absolute FIFO head if due without skipping a backed-off head message.
   */
  async function completeSessionRunAndClaimNext(input: {
    sessionId: string
    runId: string
    expectedSessionVersion?: number | null
    dshSessionId?: string | null
    clearDshSessionId?: boolean
    expectedDshSessionId?: string | null
    deviceId?: string | null
    now?: number
  }): Promise<{ session: ImChatSessionRow; nextMsg?: ImSessionQueueRow; claimToken?: string; dshSessionCleared?: boolean } | undefined> {
    const now = input.now ?? Date.now()
    const staleClaimCutoff = now - QUEUE_DISPATCH_CLAIM_TTL_MS
    return retryTransaction(db, async (tx) => {
      const locked = await tx.run(
        'UPDATE im_chat_sessions SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (locked !== 1) return undefined
      const session = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (session === undefined) return undefined
      if (session.active_run_id !== input.runId) return undefined
      const currentVersion = Number(session.session_version ?? 0)
      if (
        input.expectedSessionVersion !== undefined
        && input.expectedSessionVersion !== null
        && currentVersion !== input.expectedSessionVersion
      ) {
        return undefined
      }

      const head = await tx.get<ImSessionQueueRow>(
        `SELECT * FROM im_session_queue
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        [tenantId, session.id],
      )
      const next = head !== undefined && isQueueHeadDue(head, now, staleClaimCutoff) ? head : undefined
      const claimToken = next !== undefined ? `${PENDING_SESSION_CLAIM_PREFIX}${newId('imc')}` : null
      const sets = ['active_run_id = $1', 'last_run_id = $2', 'updated_at = $3']
      const params: Param[] = [claimToken, input.runId, now]
      let willClearDshSession = false
      if (input.clearDshSessionId === true) {
        const curDsh = session.dsh_session_id
        const matchesExpected = input.expectedDshSessionId === undefined
          || input.expectedDshSessionId === null
          || input.expectedDshSessionId === ''
          || curDsh === input.expectedDshSessionId
        if (curDsh !== null && curDsh !== '' && matchesExpected) {
          willClearDshSession = true
          sets.push('dsh_session_id = NULL', 'session_version = session_version + 1')
        }
      } else if (input.dshSessionId !== undefined && input.dshSessionId !== null && input.dshSessionId !== '') {
        params.push(input.dshSessionId)
        sets.push(`dsh_session_id = $${String(params.length)}`)
      }
      if (input.deviceId !== undefined) {
        params.push(input.deviceId)
        sets.push(`device_id = $${String(params.length)}`)
      }
      params.push(tenantId, session.id)
      const whereParts = [
        `tenant_id = $${String(params.length - 1)}`,
        `id = $${String(params.length)}`,
        'active_run_id = $2',
      ]
      if (input.expectedSessionVersion !== undefined && input.expectedSessionVersion !== null) {
        params.push(input.expectedSessionVersion)
        whereParts.push(`session_version = $${String(params.length)}`)
      }
      const updated = await tx.run(
        `UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE ${whereParts.join(' AND ')}`,
        params,
      )
      if (updated === 0) return undefined

      let claimedMsg: ImSessionQueueRow | undefined
      if (next !== undefined && claimToken !== null) {
        const claimed = await tx.run(
          `UPDATE im_session_queue
           SET state = 'dispatching', claimed_at = $1, attempts = attempts + 1
           WHERE tenant_id = $2 AND id = $3
             AND ((state = 'queued' AND next_retry_at <= $1) OR (state = 'dispatching' AND (claimed_at IS NULL OR claimed_at <= $4)))`,
          [now, tenantId, next.id, staleClaimCutoff],
        )
        if (claimed === 1) {
          claimedMsg = { ...next, state: 'dispatching', claimed_at: now, attempts: Number(next.attempts ?? 0) + 1 }
        } else {
          await tx.run(
            'UPDATE im_chat_sessions SET active_run_id = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND active_run_id = $4',
            [now, tenantId, session.id, claimToken],
          )
        }
      }
      const refreshed = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, session.id],
      )
      if (refreshed === undefined) return undefined
      return {
        session: refreshed,
        ...(willClearDshSession ? { dshSessionCleared: true } : {}),
        ...(claimedMsg !== undefined && claimToken !== null ? { nextMsg: claimedMsg, claimToken } : {}),
      }
    }, { isolation: 'read_committed' })
  }

  async function claimNextDueQueueForIdleSession(
    sessionId: string,
    activeStatuses: ReadonlySet<string>,
    now = Date.now(),
  ): Promise<{ session: ImChatSessionRow; nextMsg: ImSessionQueueRow; claimToken: string } | undefined> {
    const staleClaimCutoff = now - QUEUE_DISPATCH_CLAIM_TTL_MS
    return retryTransaction(db, async (tx) => {
      const locked = await tx.run(
        'UPDATE im_chat_sessions SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
        [tenantId, sessionId],
      )
      if (locked !== 1) return undefined
      const session = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, sessionId],
      )
      if (session === undefined) return undefined
      let staleActive: string | null = null
      let convergence: TerminalRunConvergencePatch = {}
      if (session.active_run_id !== null) {
        if (session.active_run_id.startsWith(PENDING_SESSION_CLAIM_PREFIX)) {
          if (now - Number(session.updated_at) < PENDING_CLAIM_TTL_MS) return undefined
          staleActive = session.active_run_id
        } else {
          const runRow = await tx.get<{ status: string }>(
            'SELECT status FROM task_runs WHERE tenant_id = $1 AND id = $2',
            [tenantId, session.active_run_id],
          )
          if (runRow !== undefined && activeStatuses.has(runRow.status)) return undefined
          staleActive = session.active_run_id
          convergence = await resolveTerminalRunSessionPatchInTx(tx, session, staleActive)
        }
      }
      const head = await tx.get<ImSessionQueueRow>(
        `SELECT * FROM im_session_queue
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        [tenantId, session.id],
      )
      if (head === undefined || !isQueueHeadDue(head, now, staleClaimCutoff)) return undefined
      const claimToken = `${PENDING_SESSION_CLAIM_PREFIX}${newId('imc')}`
      const claimResult = await claimSessionWithOptionalConvergenceInTx(
        tx,
        session,
        claimToken,
        staleActive,
        convergence,
        now,
      )
      if (!claimResult.claimed) return undefined
      const claimed = await tx.run(
        `UPDATE im_session_queue
         SET state = 'dispatching', claimed_at = $1, attempts = attempts + 1
         WHERE tenant_id = $2 AND id = $3
           AND ((state = 'queued' AND next_retry_at <= $1) OR (state = 'dispatching' AND (claimed_at IS NULL OR claimed_at <= $4)))`,
        [now, tenantId, head.id, staleClaimCutoff],
      )
      if (claimed !== 1) {
        await tx.run(
          'UPDATE im_chat_sessions SET active_run_id = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND active_run_id = $4',
          [now, tenantId, session.id, claimToken],
        )
        return undefined
      }
      return {
        session: claimResult.session,
        nextMsg: { ...head, state: 'dispatching', claimed_at: now, attempts: Number(head.attempts ?? 0) + 1 },
        claimToken,
      }
    }, { isolation: 'read_committed' })
  }

  async function ackSessionQueueMessage(id: string): Promise<void> {
    await db.run('DELETE FROM run_input_attachments WHERE tenant_id = $1 AND run_id IS NULL AND queue_item_id = $2', [tenantId, id])
    await db.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function requeueSessionQueueMessage(id: string, nextRetryAt: number, lastError: string): Promise<void> {
    await db.run(
      `UPDATE im_session_queue
       SET state = 'queued', claimed_at = NULL, next_retry_at = $1, last_error = $2
       WHERE tenant_id = $3 AND id = $4`,
      [nextRetryAt, lastError.slice(0, 500), tenantId, id],
    )
  }

  async function listIdleSessionsWithDueQueue(input: {
    limit?: number
    now?: number
    activeStatuses?: ReadonlySet<string>
    cursor?: { createdAt: number; sessionId: string }
  } = {}): Promise<Array<{ sessionId: string; headCreatedAt: number }>> {
    const now = input.now ?? Date.now()
    const staleClaimCutoff = now - QUEUE_DISPATCH_CLAIM_TTL_MS
    const stalePendingCutoff = now - PENDING_CLAIM_TTL_MS
    const postActionGraceCutoff = now - IM_POST_ACTION_ADVANCE_GRACE_MS
    const cap = Math.max(1, Math.min(100, input.limit ?? 20))
    const activeList = [...(input.activeStatuses ?? ACTIVE_IM_RUN_STATUSES)]
    const params: Param[] = [tenantId, now, staleClaimCutoff, PENDING_SESSION_CLAIM_PREFIX, stalePendingCutoff, postActionGraceCutoff]
    let nonPendingIdleClause = 'r.id IS NULL'
    if (activeList.length > 0) {
      const phs = activeList.map((st) => {
        params.push(st)
        return `$${String(params.length)}`
      }).join(', ')
      nonPendingIdleClause = `(r.id IS NULL OR r.status NOT IN (${phs}))`
    }
    let cursorClause = ''
    if (input.cursor !== undefined) {
      params.push(input.cursor.createdAt, input.cursor.sessionId)
      const cIdx = String(params.length - 1)
      const sIdx = String(params.length)
      cursorClause = ` AND (q.created_at > $${cIdx} OR (q.created_at = $${cIdx} AND q.session_id > $${sIdx}))`
    }
    const rows = await db.all<{ session_id: string; head_created_at: number }>(
      `SELECT q.session_id, q.created_at AS head_created_at
       FROM im_session_queue q
       INNER JOIN im_chat_sessions s
         ON s.tenant_id = q.tenant_id AND s.id = q.session_id
       LEFT JOIN task_runs r
         ON r.tenant_id = s.tenant_id AND r.id = s.active_run_id
       WHERE q.tenant_id = $1
         AND (
           (q.state = 'queued' AND q.next_retry_at <= $2)
           OR (q.state = 'dispatching' AND (q.claimed_at IS NULL OR q.claimed_at <= $3))
         )
         AND NOT EXISTS (
           SELECT 1 FROM im_session_queue q_prev
           WHERE q_prev.tenant_id = q.tenant_id
             AND q_prev.session_id = q.session_id
             AND (
               q_prev.created_at < q.created_at
               OR (q_prev.created_at = q.created_at AND q_prev.id < q.id)
             )
         )
         AND (
           s.active_run_id IS NULL
           OR (SUBSTR(s.active_run_id, 1, 8) = $4 AND s.updated_at <= $5)
           OR (
             SUBSTR(s.active_run_id, 1, 8) <> $4
             AND ${nonPendingIdleClause}
             AND NOT EXISTS (
               SELECT 1 FROM task_run_post_actions pa
               WHERE pa.tenant_id = s.tenant_id
                 AND pa.run_id = s.active_run_id
                 AND pa.action_kind = 'im_session_advance'
                 AND pa.status = 'pending'
                 AND pa.created_at > $6
             )
           )
         )${cursorClause}
       ORDER BY q.created_at ASC, q.session_id ASC
       LIMIT ${String(cap)}`,
      params,
    )
    return rows.map((r) => ({ sessionId: r.session_id, headCreatedAt: Number(r.head_created_at) }))
  }

  async function listSessionIdsWithDueQueue(limit = 20, now = Date.now()): Promise<string[]> {
    const rows = await listIdleSessionsWithDueQueue({ limit, now })
    return rows.map((r) => r.sessionId)
  }

  async function deleteSessionsForUser(userId: string): Promise<void> {
    const sessions = await db.all<{ id: string }>(
      'SELECT id FROM im_chat_sessions WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId],
    )
    for (const s of sessions) {
      await clearSessionQueue(s.id)
    }
    await db.run('DELETE FROM im_chat_sessions WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  return {
    getChatSessionById,
    resetChatSessionForRoute,
    getOrCreateChatSession,
    updateChatSession,
    bindClaimedSessionRun,
    bindClaimedSessionRunAndAckQueue,
    releaseSessionClaim,
    releaseSessionClaimAndAckQueue,
    resetChatSessionDshSession,
    clearActiveRunIfMatches,
    resetChatSessionContext,
    enqueueSessionMessage,
    dequeueSessionMessage,
    countSessionQueue,
    clearSessionQueue,
    clearSessionQueuesForAccount,
    clearSessionQueuesForUser,
    checkOrQueueSessionMessage,
    completeSessionRunAndClaimNext,
    claimNextDueQueueForIdleSession,
    ackSessionQueueMessage,
    requeueSessionQueueMessage,
    listIdleSessionsWithDueQueue,
    listSessionIdsWithDueQueue,
    deleteSessionsForUser,
  }
}
