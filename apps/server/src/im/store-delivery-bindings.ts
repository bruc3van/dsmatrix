import { createHash } from 'node:crypto'
import {
  IM_BINDING_TARGET_KINDS,
  IM_PROVIDERS,
  type ImBindingTargetKind,
  type ImChannelBindingRecord,
  type ImProvider,
} from '@dsmatrix/protocol'
import type { ReplyHandle, SemanticOutboundEnvelope } from '@dsmatrix/im-adapters'
import { newId } from '../crypto.ts'
import { retryTransaction, type Db, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import {
  DAY_MS,
  DEFAULT_BIND_CODE_TTL_MS,
  DEFAULT_DEDUP_TTL_MS,
  generateBindCode,
  hashBindCode,
  INBOUND_DEDUP_PROCESSING_TTL_MS,
  isUniqueConstraintError,
  parseJsonStringArray,
  type ImBindCodeRow,
  type ImBindingInput,
  type ImChannelBindingRow,
  type ImOutboundDeliveryRow,
} from './store-types.ts'

export function createImDeliveryBindingsOps(
  db: Db,
  tenantId: string,
) {
  async function createBindCode(input: {
    kind: 'group_binding' | 'personal_identity'
    accountId: string
    provider: ImProvider
    targetKind?: ImBindingTargetKind | null
    targetUserId?: string | null
    targetJobId?: string | null
    targetDeviceId?: string | null
    allowedUserIds?: string[]
    allowedDeptIds?: string[]
    allowPromptOverride?: boolean
    createdBy: string
    ttlMs?: number
    now?: number
  }): Promise<{ id: string; code: string; expiresAt: string }> {
    const now = input.now ?? Date.now()
    const expiresAt = now + (input.ttlMs ?? DEFAULT_BIND_CODE_TTL_MS)
    const id = newId('imbcd')
    let code = generateBindCode(6)
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const codeHash = hashBindCode(code)
      try {
        await db.run(
          `INSERT INTO im_bind_codes (
             id, tenant_id, code_hash, kind, account_id, provider,
             target_kind, target_user_id, target_job_id, target_device_id,
             allowed_user_ids_json, allowed_dept_ids_json, allow_prompt_override,
             created_by, created_at, expires_at, consumed_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NULL)`,
          [
            id,
            tenantId,
            codeHash,
            input.kind,
            input.accountId,
            input.provider,
            input.targetKind ?? null,
            input.targetUserId ?? null,
            input.targetJobId ?? null,
            input.targetDeviceId ?? null,
            input.allowedUserIds !== undefined ? JSON.stringify([...new Set(input.allowedUserIds)]) : null,
            input.allowedDeptIds !== undefined ? JSON.stringify([...new Set(input.allowedDeptIds)]) : null,
            input.allowPromptOverride === true ? 1 : 0,
            input.createdBy,
            now,
            expiresAt,
          ],
        )
        return { id, code, expiresAt: new Date(expiresAt).toISOString() }
      } catch (err) {
        if (isUniqueConstraintError(err) && attempt < 7) {
          code = generateBindCode(6)
          continue
        }
        throw err
      }
    }
    throw new Error('failed to allocate unique IM bind code')
  }

  async function peekBindCode(code: string, now = Date.now()): Promise<ImBindCodeRow | undefined> {
    const codeHash = hashBindCode(code)
    return db.get<ImBindCodeRow>(
      'SELECT * FROM im_bind_codes WHERE tenant_id = $1 AND code_hash = $2 AND consumed_at IS NULL AND expires_at > $3',
      [tenantId, codeHash, now],
    )
  }

  async function consumeBindCode(code: string, now = Date.now()): Promise<ImBindCodeRow | undefined> {
    const codeHash = hashBindCode(code)
    return retryTransaction(db, async (tx) => {
      const row = await tx.get<ImBindCodeRow>(
        'SELECT * FROM im_bind_codes WHERE tenant_id = $1 AND code_hash = $2 AND consumed_at IS NULL AND expires_at > $3',
        [tenantId, codeHash, now],
      )
      if (row === undefined) return undefined
      const updated = await tx.run(
        'UPDATE im_bind_codes SET consumed_at = $1 WHERE tenant_id = $2 AND id = $3 AND consumed_at IS NULL',
        [now, tenantId, row.id],
      )
      return updated === 1 ? row : undefined
    }, { isolation: 'read_committed' })
  }

  async function invalidateBindCodesForUser(userId: string, now = Date.now()): Promise<void> {
    await db.run(
      'UPDATE im_bind_codes SET consumed_at = $1 WHERE tenant_id = $2 AND (target_user_id = $3 OR created_by = $3) AND consumed_at IS NULL',
      [now, tenantId, userId],
    )
  }

  // ---------- im_outbound_deliveries ----------

  async function enqueueOutboundDelivery(input: {
    accountId: string
    provider: ImProvider
    externalChatId: string
    threadId?: string
    chatType?: 'p2p' | 'group'
    sessionId?: string | null
    envelope: SemanticOutboundEnvelope
    replyHandle?: ReplyHandle
    dedupKey?: string
    ttlMs?: number
    nextAttemptAt?: number
    now?: number
  }): Promise<ImOutboundDeliveryRow & { alreadyExisted: boolean }> {
    const now = input.now ?? Date.now()
    const nextAttemptAt = input.nextAttemptAt ?? now
    const id = newId('imo')
    const expiresAt = now + (input.ttlMs ?? DAY_MS)
    const rawDedup = typeof input.dedupKey === 'string' ? input.dedupKey.trim() : ''
    const dedupKey = rawDedup === ''
      ? null
      : (rawDedup.length <= 256
          ? rawDedup
          : `${rawDedup.slice(0, 180)}:${createHash('sha256').update(rawDedup, 'utf8').digest('hex')}`)
    const inserted = await db.run(
      `INSERT INTO im_outbound_deliveries (
         id, tenant_id, account_id, provider, external_chat_id, thread_id, chat_type, session_id,
         kind, envelope_json, reply_handle_json, dedup_key, status, attempts, next_attempt_at,
         last_error, created_at, expires_at, sent_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', 0, $13, NULL, $14, $15, NULL)
       ON CONFLICT (tenant_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING`,
      [
        id,
        tenantId,
        input.accountId,
        input.provider,
        input.externalChatId,
        input.threadId ?? '',
        input.chatType ?? null,
        input.sessionId ?? null,
        input.envelope.kind,
        JSON.stringify(input.envelope),
        input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null,
        dedupKey,
        nextAttemptAt,
        now,
        expiresAt,
      ],
    )
    if (inserted === 0 && dedupKey !== null) {
      const existing = await db.get<ImOutboundDeliveryRow>(
        'SELECT * FROM im_outbound_deliveries WHERE tenant_id = $1 AND dedup_key = $2',
        [tenantId, dedupKey],
      )
      if (existing !== undefined) {
        return { ...existing, alreadyExisted: true }
      }
    }
    const created = await db.get<ImOutboundDeliveryRow>(
      'SELECT * FROM im_outbound_deliveries WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
    if (created === undefined) throw new Error('failed to load enqueued im outbound delivery')
    return { ...created, alreadyExisted: false }
  }

  async function claimOutboundDelivery(id: string, leaseMs = 30_000, now = Date.now()): Promise<boolean> {
    const changed = await db.run(
      `UPDATE im_outbound_deliveries
       SET next_attempt_at = $1
       WHERE tenant_id = $2 AND id = $3 AND status IN ('pending', 'retrying') AND next_attempt_at <= $4`,
      [now + leaseMs, tenantId, id, now],
    )
    return changed === 1
  }

  async function listDueOutboundDeliveries(limit = 20, now = Date.now()): Promise<ImOutboundDeliveryRow[]> {
    return db.all<ImOutboundDeliveryRow>(
      `SELECT * FROM im_outbound_deliveries
       WHERE tenant_id = $1 AND status IN ('pending', 'retrying') AND next_attempt_at <= $2
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT ${String(Math.max(1, Math.min(100, limit)))}`,
      [tenantId, now],
    )
  }

  async function listDueSessionTextOutboundDeliveries(
    sessionId: string,
    limit = 10,
    now = Date.now(),
  ): Promise<ImOutboundDeliveryRow[]> {
    return db.all<ImOutboundDeliveryRow>(
      `SELECT * FROM im_outbound_deliveries
       WHERE tenant_id = $1 AND session_id = $2 AND kind <> 'attachment'
         AND status IN ('pending', 'retrying') AND next_attempt_at <= $3
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT ${String(Math.max(1, Math.min(100, limit)))}`,
      [tenantId, sessionId, now],
    )
  }

  async function markOutboundSent(id: string, now = Date.now()): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'sent', sent_at = $1, last_error = NULL WHERE tenant_id = $2 AND id = $3 AND status IN ('pending', 'retrying')",
      [now, tenantId, id],
    )
  }

  async function markOutboundRetry(id: string, attempts: number, nextAttemptAt: number, error: string): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'retrying', attempts = $1, next_attempt_at = $2, last_error = $3 WHERE tenant_id = $4 AND id = $5 AND status IN ('pending', 'retrying')",
      [attempts, nextAttemptAt, error.slice(0, 500), tenantId, id],
    )
  }

  async function markOutboundWaitingContext(id: string, error: string): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'waiting_context', last_error = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('pending', 'retrying')",
      [error.slice(0, 500), tenantId, id],
    )
  }

  async function markOutboundDead(id: string, error: string): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'dead', last_error = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('pending', 'retrying', 'waiting_context')",
      [error.slice(0, 500), tenantId, id],
    )
  }

  async function wakeWaitingContextForSession(sessionId: string, replyHandle: ReplyHandle, now = Date.now()): Promise<number> {
    return db.run(
      `UPDATE im_outbound_deliveries
       SET status = 'pending', reply_handle_json = $1, next_attempt_at = $2
       WHERE tenant_id = $3 AND session_id = $4 AND status = 'waiting_context' AND kind NOT IN ('ack', 'progress') AND expires_at > $2`,
      [JSON.stringify(replyHandle), now, tenantId, sessionId],
    )
  }

  // ---------- im_channel_bindings & dedup ----------

  async function hydrateBindings(rows: readonly ImChannelBindingRow[]): Promise<ImChannelBindingRecord[]> {
    if (rows.length === 0) return []
    const userIds = [...new Set(rows.map((r) => r.target_user_id))]
    const deviceIds = [...new Set(rows.map((r) => r.target_device_id).filter((v): v is string => v !== null))]
    const jobIds = [...new Set(rows.map((r) => r.target_job_id).filter((v): v is string => v !== null))]

    const userNames = new Map<string, string>()
    if (userIds.length > 0) {
      const ph = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const uRows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...userIds],
      )
      for (const u of uRows) userNames.set(u.id, u.name)
    }
    const deviceNames = new Map<string, string>()
    if (deviceIds.length > 0) {
      const ph = deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const dRows = await db.all<{ id: string; hostname: string }>(
        `SELECT id, hostname FROM devices WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...deviceIds],
      )
      for (const d of dRows) deviceNames.set(d.id, d.hostname)
    }
    const jobNames = new Map<string, string>()
    if (jobIds.length > 0) {
      const ph = jobIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const jRows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM scheduled_jobs WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...jobIds],
      )
      for (const j of jRows) jobNames.set(j.id, j.name)
    }
    return rows.map((row) => {
      const targetUserName = userNames.get(row.target_user_id)
      const targetDeviceName = row.target_device_id !== null ? (deviceNames.get(row.target_device_id) ?? null) : null
      const targetJobName = row.target_job_id !== null ? (jobNames.get(row.target_job_id) ?? null) : null
      return {
        id: row.id,
        provider: row.provider,
        accountId: row.account_id ?? '',
        externalChatId: row.external_chat_id,
        externalUserId: row.external_user_id,
        targetKind: row.target_kind,
        targetUserId: row.target_user_id,
        ...(targetUserName !== undefined ? { targetUserName } : {}),
        targetDeviceId: row.target_device_id,
        targetDeviceName,
        targetJobId: row.target_job_id,
        targetJobName,
        allowedUserIds: parseJsonStringArray(row.allowed_user_ids_json),
        allowedDeptIds: parseJsonStringArray(row.allowed_dept_ids_json),
        allowPromptOverride: Number(row.allow_prompt_override ?? 0) === 1,
        enabled: row.enabled !== 0,
        createdBy: row.created_by,
        createdAt: new Date(Number(row.created_at)).toISOString(),
        updatedAt: new Date(Number(row.updated_at)).toISOString(),
      }
    })
  }

  async function listBindings(provider?: ImProvider): Promise<ImChannelBindingRecord[]> {
    const params: Param[] = [tenantId]
    let where = 'WHERE tenant_id = $1'
    if (provider !== undefined) {
      params.push(provider)
      where += ` AND provider = $${String(params.length)}`
    }
    const rows = await db.all<ImChannelBindingRow>(
      `SELECT * FROM im_channel_bindings ${where} ORDER BY updated_at DESC LIMIT 200`,
      params,
    )
    return hydrateBindings(rows)
  }

  async function findActiveBindingsForUser(userId: string): Promise<ImChannelBindingRow[]> {
    return db.all<ImChannelBindingRow>(
      'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND target_user_id = $2 AND enabled = 1 ORDER BY updated_at DESC LIMIT 20',
      [tenantId, userId],
    )
  }

  async function findActiveBindingsForJob(jobId: string): Promise<ImChannelBindingRow[]> {
    return db.all<ImChannelBindingRow>(
      "SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND target_kind = 'service_job' AND target_job_id = $2 AND enabled = 1 ORDER BY updated_at DESC LIMIT 20",
      [tenantId, jobId],
    )
  }

  async function disableBindingsForUser(userId: string, now = Date.now()): Promise<number> {
    return db.run(
      'UPDATE im_channel_bindings SET enabled = 0, updated_at = $1 WHERE tenant_id = $2 AND target_user_id = $3 AND enabled = 1',
      [now, tenantId, userId],
    )
  }

  async function recordWebhookDedup(provider: ImProvider, dedupKey: string, ttlMs = DEFAULT_DEDUP_TTL_MS, now = Date.now()): Promise<boolean> {
    const claimed = await claimInboundDedup(provider, dedupKey, ttlMs, now)
    if (claimed.kind === 'claimed') {
      await completeInboundDedup(provider, dedupKey, undefined, now, claimed.claimToken)
      return true
    }
    return false
  }

  async function claimInboundDedup(
    provider: ImProvider,
    dedupKey: string,
    ttlMs = DEFAULT_DEDUP_TTL_MS,
    now = Date.now(),
  ): Promise<
    | { kind: 'claimed'; claimToken: string }
    | { kind: 'duplicate'; cachedResult?: Record<string, unknown> }
    | { kind: 'in_progress' }
  > {
    const normalized = dedupKey.trim().slice(0, 256)
    if (normalized === '') return { kind: 'claimed', claimToken: '' }
    const expiresAt = now + ttlMs
    const claimToken = newId('dedup')
    const claimMarker = JSON.stringify({ claimToken })
    const inserted = await db.run(
      `INSERT INTO im_webhook_dedup (tenant_id, provider, dedup_key, expires_at, status, result_json, updated_at)
       VALUES ($1, $2, $3, $4, 'processing', $5, $6)
       ON CONFLICT (tenant_id, provider, dedup_key) DO NOTHING`,
      [tenantId, provider, normalized, expiresAt, claimMarker, now],
    )
    if (inserted === 1) return { kind: 'claimed', claimToken }
    const existing = await db.get<{ status: string; result_json: string | null; updated_at: number; expires_at: number }>(
      'SELECT status, result_json, updated_at, expires_at FROM im_webhook_dedup WHERE tenant_id = $1 AND provider = $2 AND dedup_key = $3',
      [tenantId, provider, normalized],
    )
    if (existing === undefined) {
      const retryInsert = await db.run(
        `INSERT INTO im_webhook_dedup (tenant_id, provider, dedup_key, expires_at, status, result_json, updated_at)
         VALUES ($1, $2, $3, $4, 'processing', $5, $6)
         ON CONFLICT (tenant_id, provider, dedup_key) DO NOTHING`,
        [tenantId, provider, normalized, expiresAt, claimMarker, now],
      )
      return retryInsert === 1 ? { kind: 'claimed', claimToken } : { kind: 'in_progress' }
    }
    if (existing.status === 'completed') {
      if (Number(existing.expires_at) > now) {
        let cachedResult: Record<string, unknown> | undefined
        if (existing.result_json !== null && existing.result_json.trim() !== '') {
          let parsed: unknown
          try {
            parsed = JSON.parse(existing.result_json)
          } catch (_badDedupJson) {
            // Malformed cached dedup result falls back to standard duplicate response.
          }
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            cachedResult = parsed as Record<string, unknown>
          }
        }
        return { kind: 'duplicate', ...(cachedResult !== undefined ? { cachedResult } : {}) }
      }
      const replaced = await db.run(
        `UPDATE im_webhook_dedup
         SET status = 'processing', expires_at = $1, result_json = $2, updated_at = $3
         WHERE tenant_id = $4 AND provider = $5 AND dedup_key = $6
           AND status = 'completed' AND expires_at <= $3`,
        [expiresAt, claimMarker, now, tenantId, provider, normalized],
      )
      return replaced === 1 ? { kind: 'claimed', claimToken } : { kind: 'in_progress' }
    }
    if (now - Number(existing.updated_at) >= INBOUND_DEDUP_PROCESSING_TTL_MS || Number(existing.expires_at) <= now) {
      const reclaimed = await db.run(
        `UPDATE im_webhook_dedup
         SET expires_at = $1, result_json = $2, updated_at = $3
         WHERE tenant_id = $4 AND provider = $5 AND dedup_key = $6
           AND status = 'processing' AND updated_at = $7`,
        [expiresAt, claimMarker, now, tenantId, provider, normalized, existing.updated_at],
      )
      if (reclaimed === 1) return { kind: 'claimed', claimToken }
    }
    return { kind: 'in_progress' }
  }

  async function completeInboundDedup(
    provider: ImProvider,
    dedupKey: string,
    result?: object,
    now = Date.now(),
    claimToken?: string,
  ): Promise<void> {
    const normalized = dedupKey.trim().slice(0, 256)
    if (normalized === '') return
    const resultJson = result !== undefined ? JSON.stringify(result).slice(0, 4096) : null
    if (claimToken !== undefined && claimToken !== '') {
      await db.run(
        `UPDATE im_webhook_dedup
         SET status = 'completed', result_json = $1, updated_at = $2
         WHERE tenant_id = $3 AND provider = $4 AND dedup_key = $5
           AND status = 'processing' AND result_json = $6`,
        [resultJson, now, tenantId, provider, normalized, JSON.stringify({ claimToken })],
      )
      return
    }
    await db.run(
      `UPDATE im_webhook_dedup
       SET status = 'completed', result_json = $1, updated_at = $2
       WHERE tenant_id = $3 AND provider = $4 AND dedup_key = $5`,
      [resultJson, now, tenantId, provider, normalized],
    )
  }

  async function releaseInboundDedup(provider: ImProvider, dedupKey: string, claimToken?: string): Promise<void> {
    const normalized = dedupKey.trim().slice(0, 256)
    if (normalized === '') return
    if (claimToken !== undefined && claimToken !== '') {
      await db.run(
        `DELETE FROM im_webhook_dedup
         WHERE tenant_id = $1 AND provider = $2 AND dedup_key = $3
           AND status = 'processing' AND result_json = $4`,
        [tenantId, provider, normalized, JSON.stringify({ claimToken })],
      )
      return
    }
    await db.run(
      `DELETE FROM im_webhook_dedup
       WHERE tenant_id = $1 AND provider = $2 AND dedup_key = $3 AND status = 'processing'`,
      [tenantId, provider, normalized],
    )
  }

  async function pruneImRetention(now = Date.now()): Promise<void> {
    await db.run('DELETE FROM im_webhook_dedup WHERE tenant_id = $1 AND expires_at <= $2', [tenantId, now])
    await db.run('DELETE FROM im_bind_codes WHERE tenant_id = $1 AND expires_at <= $2', [tenantId, now])
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'dead', last_error = 'expired' WHERE tenant_id = $1 AND status IN ('pending', 'retrying', 'waiting_context') AND expires_at <= $2",
      [tenantId, now],
    )
    await db.run(
      "DELETE FROM im_outbound_deliveries WHERE tenant_id = $1 AND status IN ('sent', 'dead') AND created_at <= $2",
      [tenantId, now - 7 * DAY_MS],
    )
  }

  async function getBinding(id: string): Promise<ImChannelBindingRecord | undefined> {
    const row = await db.get<ImChannelBindingRow>(
      'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
    if (row === undefined) return undefined
    const [hydrated] = await hydrateBindings([row])
    return hydrated
  }

  async function resolveBinding(provider: ImProvider, externalChatId: string, accountId = ''): Promise<ImChannelBindingRow | undefined> {
    const exact = await db.get<ImChannelBindingRow>(
      'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND provider = $2 AND account_id = $3 AND external_chat_id = $4 AND enabled = 1',
      [tenantId, provider, accountId, externalChatId],
    )
    if (exact !== undefined || accountId === '') return exact
    return undefined
  }

  async function hasAnyBinding(provider: ImProvider, externalChatId: string, accountId = ''): Promise<boolean> {
    const row = await db.get<{ id: string }>(
      'SELECT id FROM im_channel_bindings WHERE tenant_id = $1 AND provider = $2 AND account_id = $3 AND external_chat_id = $4',
      [tenantId, provider, accountId, externalChatId],
    )
    return row !== undefined
  }

  async function saveBinding(input: ImBindingInput, actorId: string | null, existingId?: string, now = Date.now()): Promise<ImChannelBindingRecord> {
    if (!(IM_PROVIDERS as readonly string[]).includes(input.provider)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    if (!(IM_BINDING_TARGET_KINDS as readonly string[]).includes(input.targetKind)) {
      throw new HttpError(400, 'invalid_target_kind')
    }
    const externalChatId = input.externalChatId.trim()
    if (externalChatId === '' || externalChatId.length > 256) {
      throw new HttpError(400, 'invalid_external_chat_id')
    }
    const accountId = (input.accountId ?? '').trim()
    if (accountId !== '') {
      const accRow = await db.get<{ id: string; provider: string; scope: string; revoked_at: number | null }>(
        'SELECT id, provider, scope, revoked_at FROM im_channel_accounts WHERE tenant_id = $1 AND id = $2',
        [tenantId, accountId],
      )
      if (accRow === undefined || accRow.revoked_at !== null || accRow.scope !== 'tenant' || accRow.provider !== input.provider) {
        throw new HttpError(400, 'invalid_im_account', 'accountId must reference an active tenant IM channel of the same provider')
      }
    }
    if (accountId !== '' && input.targetKind === 'web_workspace') {
      throw new HttpError(
        400,
        'unsupported_gateway_group_target',
        'Gateway group bindings only support service_job or computer_node; use direct messages for personal cloud workspaces',
      )
    }
    const existingRow = existingId !== undefined
      ? await db.get<ImChannelBindingRow>(
          'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND id = $2',
          [tenantId, existingId],
        )
      : undefined
    if (existingId !== undefined && existingRow === undefined) {
      throw new HttpError(404, 'im_binding_not_found')
    }
    const allowedUserIds = [...new Set((input.allowedUserIds ?? (existingRow !== undefined ? parseJsonStringArray(existingRow.allowed_user_ids_json) : [])).map((v) => v.trim()).filter(Boolean))]
    const allowedDeptIds = [...new Set((input.allowedDeptIds ?? (existingRow !== undefined ? parseJsonStringArray(existingRow.allowed_dept_ids_json) : [])).map((v) => v.trim()).filter(Boolean))]
    const externalUserId = input.externalUserId === undefined
      ? (existingRow?.external_user_id ?? null)
      : (input.externalUserId !== null && input.externalUserId.trim() !== ''
          ? input.externalUserId.trim().slice(0, 256)
          : null)

    // Enforce explicit sender allowlist for gateway group bindings targeting a computer node.
    if (
      accountId !== ''
      && input.targetKind === 'computer_node'
      && allowedUserIds.length === 0
      && allowedDeptIds.length === 0
      && externalUserId === null
    ) {
      throw new HttpError(400, 'group_allowlist_required', 'group binding targeting computer node requires an explicit sender allowlist')
    }

    const targetDeviceId = input.targetDeviceId !== undefined && input.targetDeviceId !== null && input.targetDeviceId.trim() !== ''
      ? input.targetDeviceId.trim()
      : null
    const targetJobId = input.targetJobId !== undefined && input.targetJobId !== null && input.targetJobId.trim() !== ''
      ? input.targetJobId.trim()
      : null
    if (input.targetKind === 'computer_node' && targetDeviceId === null) {
      throw new HttpError(400, 'target_device_required')
    }
    if (input.targetKind === 'service_job' && targetJobId === null) {
      throw new HttpError(400, 'target_job_required')
    }
    let targetUserId = input.targetUserId.trim()
    if (targetJobId !== null) {
      const jobRow = await db.get<{ id: string; source_kind: string; owner_user_id: string }>(
        'SELECT id, source_kind, owner_user_id FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetJobId],
      )
      if (jobRow === undefined || jobRow.source_kind !== 'managed') {
        throw new HttpError(400, 'invalid_im_binding', 'target job must be an existing managed scheduled job')
      }
      if (input.targetKind === 'service_job' && targetUserId === '') {
        const svcRow = await db.get<{ id: string; owner_user_id: string | null }>(
          'SELECT id, owner_user_id FROM users WHERE tenant_id = $1 AND id = $2',
          [tenantId, jobRow.owner_user_id],
        )
        const ownerId = svcRow?.owner_user_id?.trim() ?? ''
        if (ownerId === '') {
          throw new HttpError(400, 'service_account_owner_required', 'service account has no active human owner')
        }
        targetUserId = ownerId
      }
    }
    if (targetUserId === '') throw new HttpError(400, 'invalid_target_user')
    const userRow = await db.get<{ id: string; account_kind: string; status: string; role: string }>(
      'SELECT id, account_kind, status, role FROM users WHERE tenant_id = $1 AND id = $2',
      [tenantId, targetUserId],
    )
    if (userRow === undefined) throw new HttpError(404, 'user_not_found')
    if (
      userRow.account_kind !== 'human'
      || userRow.status !== 'active'
      || userRow.role === 'secadmin'
      || userRow.role === 'auditor'
    ) {
      throw new HttpError(400, 'invalid_target_user', 'IM binding target user must be an active non-secadmin, non-auditor human member')
    }
    if (targetDeviceId !== null) {
      const devRow = await db.get<{ id: string; user_id: string; status: string }>(
        'SELECT id, user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetDeviceId],
      )
      if (devRow === undefined || devRow.status !== 'active') {
        throw new HttpError(400, 'target_device_not_found', 'target device not found or revoked')
      }
      if (devRow.user_id !== targetUserId) {
        throw new HttpError(400, 'invalid_im_binding', 'target device does not belong to target user')
      }
    }
    const enabled = input.enabled === false ? 0 : 1
    const allowPromptOverride = input.targetKind === 'service_job' && input.allowPromptOverride === true ? 1 : 0
    const allowedUsersJson = allowedUserIds.length > 0 ? JSON.stringify(allowedUserIds) : null
    const allowedDeptsJson = allowedDeptIds.length > 0 ? JSON.stringify(allowedDeptIds) : null

    try {
      if (existingId !== undefined) {
        const updated = await db.run(
          `UPDATE im_channel_bindings
           SET provider = $1, account_id = $2, external_chat_id = $3, external_user_id = $4,
               target_kind = $5, target_user_id = $6, target_device_id = $7, target_job_id = $8,
               allowed_user_ids_json = $9, allowed_dept_ids_json = $10, allow_prompt_override = $11,
               enabled = $12, updated_at = $13
           WHERE tenant_id = $14 AND id = $15`,
          [
            input.provider, accountId, externalChatId, externalUserId,
            input.targetKind, targetUserId, targetDeviceId, targetJobId,
            allowedUsersJson, allowedDeptsJson, allowPromptOverride,
            enabled, now, tenantId, existingId,
          ],
        )
        if (updated !== 1) throw new HttpError(404, 'im_binding_not_found')
        const out = await getBinding(existingId)
        if (out === undefined) throw new Error('failed to reload updated im binding')
        return out
      }

      const id = newId('imb')
      await db.run(
        `INSERT INTO im_channel_bindings (
           id, tenant_id, provider, account_id, external_chat_id, external_user_id,
           target_kind, target_user_id, target_device_id, target_job_id,
           allowed_user_ids_json, allowed_dept_ids_json, allow_prompt_override,
           enabled, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)`,
        [
          id, tenantId, input.provider, accountId, externalChatId, externalUserId,
          input.targetKind, targetUserId, targetDeviceId, targetJobId,
          allowedUsersJson, allowedDeptsJson, allowPromptOverride,
          enabled, actorId, now,
        ],
      )
      const out = await getBinding(id)
      if (out === undefined) throw new Error('failed to reload created im binding')
      return out
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new HttpError(409, 'im_binding_conflict', 'this provider chat is already bound')
      }
      throw err
    }
  }

  async function deleteBinding(id: string): Promise<boolean> {
    const deleted = await db.run('DELETE FROM im_channel_bindings WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return deleted === 1
  }

  return {
    createBindCode,
    peekBindCode,
    consumeBindCode,
    invalidateBindCodesForUser,
    enqueueOutboundDelivery,
    claimOutboundDelivery,
    listDueOutboundDeliveries,
    listDueSessionTextOutboundDeliveries,
    markOutboundSent,
    markOutboundRetry,
    markOutboundWaitingContext,
    markOutboundDead,
    wakeWaitingContextForSession,
    listBindings,
    findActiveBindingsForUser,
    findActiveBindingsForJob,
    disableBindingsForUser,
    recordWebhookDedup,
    claimInboundDedup,
    completeInboundDedup,
    releaseInboundDedup,
    pruneImRetention,
    getBinding,
    resolveBinding,
    hasAnyBinding,
    saveBinding,
    deleteBinding,
  }
}
