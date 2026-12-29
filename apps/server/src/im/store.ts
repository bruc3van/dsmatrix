/**
 * Persistent storage for the unified IM dispatch control plane (`apps/server/src/im/`).
 * Manages `im_channel_accounts` (with desired-state leases), `im_user_links`,
 * `im_chat_sessions`, `im_session_queue`, `im_bind_codes`, `im_outbound_deliveries`,
 * `im_channel_bindings`, and atomic `im_webhook_dedup`.
 * Portable across SQLite and PostgreSQL (ADR-0005).
 * @module @dsmatrix/server/im/store
 */

import { createHash, randomInt } from 'node:crypto'
import {
  IM_BINDING_TARGET_KINDS,
  IM_PROVIDERS,
  type ImAccountScope,
  type ImBindingTargetKind,
  type ImChannelAccountRecord,
  type ImChannelBindingRecord,
  type ImProvider,
  type ImTransportMode,
} from '@dsmatrix/protocol'
import type { ReplyHandle, SemanticOutboundEnvelope } from '@dsmatrix/im-adapters'
import { newId } from '../crypto.ts'
import { retryTransaction, type Db, type Param } from '../db.ts'
import { HttpError } from '../http.ts'

const DEFAULT_DEDUP_TTL_MS = 10 * 60_000
const DEFAULT_BIND_CODE_TTL_MS = 10 * 60_000
const DEFAULT_LEASE_TTL_MS = 60_000
const MAX_SESSION_QUEUE_DEPTH = 10
const BIND_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const DAY_MS = 86_400_000

export interface SealerLike {
  seal(plain: string): string
  open(sealed: string): string
}

export interface ImChannelAccountRow {
  id: string
  tenant_id: string
  provider: ImProvider
  scope: ImAccountScope
  owner_user_id: string | null
  label: string
  transport_mode: ImTransportMode
  external_bot_id: string | null
  config_sealed: string
  cursor_json: string | null
  enabled: number
  revision: number
  pool_tag: string
  lease_owner: string | null
  lease_expires_at: number | null
  status: 'connected' | 'connecting' | 'disconnected' | 'error'
  last_connected_at: number | null
  last_error: string | null
  revoked_at: number | null
  created_by: string | null
  created_at: number
  updated_at: number
}

export interface ImChatSessionRow {
  id: string
  tenant_id: string
  account_id: string
  provider: ImProvider
  external_chat_id: string
  thread_id: string
  user_id: string
  device_id: string | null
  dsh_session_id: string | null
  active_run_id: string | null
  last_run_id: string | null
  reply_handle_json: string | null
  reply_handle_expires_at: number | null
  updated_at: number
}

export interface ImSessionQueueRow {
  id: string
  tenant_id: string
  session_id: string
  message_id: string
  prompt: string
  reply_handle_json: string | null
  created_at: number
}

export interface ImBindCodeRow {
  id: string
  tenant_id: string
  code_hash: string
  kind: 'group_binding' | 'personal_identity'
  account_id: string
  provider: ImProvider
  target_kind: ImBindingTargetKind | null
  target_user_id: string | null
  target_job_id: string | null
  target_device_id: string | null
  allowed_user_ids_json: string | null
  allowed_dept_ids_json: string | null
  allow_prompt_override: number
  created_by: string
  created_at: number
  expires_at: number
  consumed_at: number | null
}

export type OutboundDeliveryStatus = 'pending' | 'retrying' | 'waiting_context' | 'sent' | 'dead'

export interface ImOutboundDeliveryRow {
  id: string
  tenant_id: string
  account_id: string
  provider: ImProvider
  external_chat_id: string
  thread_id: string
  session_id: string | null
  kind: SemanticOutboundEnvelope['kind']
  envelope_json: string
  reply_handle_json: string | null
  status: OutboundDeliveryStatus
  attempts: number
  next_attempt_at: number
  last_error: string | null
  created_at: number
  expires_at: number
  sent_at: number | null
}

export interface ImChannelBindingRow {
  id: string
  tenant_id: string
  provider: ImProvider
  account_id: string
  external_chat_id: string
  external_user_id: string | null
  target_kind: ImBindingTargetKind
  target_user_id: string
  target_device_id: string | null
  target_job_id: string | null
  allowed_user_ids_json: string | null
  allowed_dept_ids_json: string | null
  allow_prompt_override: number
  enabled: number
  created_by: string | null
  created_at: number
  updated_at: number
}

export interface ImBindingInput {
  provider: ImProvider
  accountId?: string
  externalChatId: string
  externalUserId?: string | null
  targetKind: ImBindingTargetKind
  targetUserId: string
  targetDeviceId?: string | null
  targetJobId?: string | null
  allowedUserIds?: string[]
  allowedDeptIds?: string[]
  allowPromptOverride?: boolean
  enabled?: boolean
}

export interface SealedAccountConfig {
  credentials: Record<string, string>
  endpoints?: Record<string, string>
  reusedIdentity?: boolean
}

export function hashBindCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest('hex')
}

function generateBindCode(length = 6): string {
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out += BIND_CODE_ALPHABET[randomInt(0, BIND_CODE_ALPHABET.length)] ?? 'A'
  }
  return out
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim()))]
  } catch (_badJsonArray) {
    // Malformed stored list falls back to empty array.
    return []
  }
}

export function parseReplyHandle(raw: string | null | undefined): ReplyHandle | undefined {
  if (raw === null || raw === undefined || raw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_badHandleJson) {
    // Malformed reply handle JSON falls back to undefined.
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  const kind = rec['kind']
  const value = rec['value']
  if (
    (kind === 'req_id' || kind === 'context_token' || kind === 'session_webhook' || kind === 'message_id')
    && typeof value === 'string'
    && value !== ''
  ) {
    return {
      kind,
      value,
      ...(typeof rec['streamId'] === 'string' ? { streamId: rec['streamId'] } : {}),
      ...(typeof rec['expiresAt'] === 'number' ? { expiresAt: rec['expiresAt'] } : {}),
    }
  }
  return undefined
}

function isUniqueConstraintError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  if (rec.code === '23505' || rec.code === 'SQLITE_CONSTRAINT_UNIQUE' || rec.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return true
  }
  const msg = typeof rec.message === 'string' ? rec.message : ''
  return /UNIQUE constraint failed|duplicate key value violates unique constraint/iu.test(msg)
}

export function createImStore(db: Db, tenantId: string, sealer: SealerLike) {
  function sealConfig(cfg: SealedAccountConfig): string {
    return sealer.seal(JSON.stringify(cfg))
  }

  function unsealConfig(sealed: string): SealedAccountConfig {
    if (sealed.trim() === '') return { credentials: {} }
    const raw = sealer.open(sealed)
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { credentials: {} }
    }
    const rec = parsed as Record<string, unknown>
    const credentials: Record<string, string> = {}
    if (rec['credentials'] !== null && typeof rec['credentials'] === 'object' && !Array.isArray(rec['credentials'])) {
      for (const [k, v] of Object.entries(rec['credentials'] as Record<string, unknown>)) {
        if (typeof v === 'string') credentials[k] = v
      }
    }
    let endpoints: Record<string, string> | undefined
    if (rec['endpoints'] !== null && typeof rec['endpoints'] === 'object' && !Array.isArray(rec['endpoints'])) {
      endpoints = {}
      for (const [k, v] of Object.entries(rec['endpoints'] as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim() !== '') endpoints[k] = v.trim()
      }
      if (Object.keys(endpoints).length === 0) endpoints = undefined
    }
    return {
      credentials,
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(rec['reusedIdentity'] === true ? { reusedIdentity: true } : {}),
    }
  }

  function extractNonSensitiveMeta(row: ImChannelAccountRow): Pick<ImChannelAccountRecord, 'platform' | 'cardTemplateId' | 'reusedIdentity'> {
    if (row.revoked_at !== null || row.config_sealed.trim() === '') return {}
    let cfg: SealedAccountConfig
    try {
      cfg = unsealConfig(row.config_sealed)
    } catch (_badSeal) {
      // Unreadable sealed config omits optional UI metadata without breaking list views.
      return {}
    }
    const platformRaw = cfg.credentials['platform']?.trim().toLowerCase()
    const platform = row.provider === 'feishu' && (platformRaw === 'feishu' || platformRaw === 'lark')
      ? platformRaw
      : undefined
    const cardTemplateId = row.provider === 'dingtalk'
      ? (cfg.credentials['cardTemplateId']?.trim() || null)
      : undefined
    return {
      ...(platform !== undefined ? { platform } : {}),
      ...(cardTemplateId !== undefined ? { cardTemplateId } : {}),
      ...(cfg.reusedIdentity === true ? { reusedIdentity: true } : {}),
    }
  }

  async function hydrateAccounts(rows: readonly ImChannelAccountRow[]): Promise<ImChannelAccountRecord[]> {
    if (rows.length === 0) return []
    const ownerIds = [...new Set(rows.map((r) => r.owner_user_id).filter((v): v is string => v !== null))]
    const ownerNames = new Map<string, string>()
    if (ownerIds.length > 0) {
      const ph = ownerIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const uRows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...ownerIds],
      )
      for (const u of uRows) ownerNames.set(u.id, u.name)
    }
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      scope: row.scope,
      ownerUserId: row.owner_user_id,
      ...(row.owner_user_id !== null && ownerNames.get(row.owner_user_id) !== undefined
        ? { ownerUserName: ownerNames.get(row.owner_user_id) }
        : {}),
      label: row.label,
      transportMode: row.transport_mode,
      externalBotId: row.external_bot_id,
      ...extractNonSensitiveMeta(row),
      enabled: Number(row.enabled) !== 0,
      revision: Number(row.revision),
      poolTag: row.pool_tag,
      status: row.status,
      lastConnectedAt: row.last_connected_at !== null ? new Date(Number(row.last_connected_at)).toISOString() : null,
      lastError: row.last_error,
      revokedAt: row.revoked_at !== null ? new Date(Number(row.revoked_at)).toISOString() : null,
      createdAt: new Date(Number(row.created_at)).toISOString(),
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
    }))
  }

  async function listAccounts(filter: { scope?: ImAccountScope; provider?: ImProvider; ownerUserId?: string; includeRevoked?: boolean } = {}): Promise<ImChannelAccountRecord[]> {
    const params: Param[] = [tenantId]
    const clauses: string[] = ['tenant_id = $1']
    if (filter.includeRevoked !== true) clauses.push('revoked_at IS NULL')
    if (filter.scope !== undefined) {
      params.push(filter.scope)
      clauses.push(`scope = $${String(params.length)}`)
    }
    if (filter.provider !== undefined) {
      params.push(filter.provider)
      clauses.push(`provider = $${String(params.length)}`)
    }
    if (filter.ownerUserId !== undefined) {
      params.push(filter.ownerUserId)
      clauses.push(`owner_user_id = $${String(params.length)}`)
    }
    const rows = await db.all<ImChannelAccountRow>(
      `SELECT * FROM im_channel_accounts WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT 500`,
      params,
    )
    return hydrateAccounts(rows)
  }

  async function countActivePersonalAccounts(): Promise<number> {
    const row = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM im_channel_accounts WHERE tenant_id = $1 AND scope = 'user' AND enabled = 1 AND revoked_at IS NULL",
      [tenantId],
    )
    return Number(row?.n ?? 0)
  }

  async function getAccountRow(id: string): Promise<ImChannelAccountRow | undefined> {
    return db.get<ImChannelAccountRow>(
      'SELECT * FROM im_channel_accounts WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
  }

  async function getAccountRecord(id: string): Promise<ImChannelAccountRecord | undefined> {
    const row = await getAccountRow(id)
    if (row === undefined) return undefined
    const [hydrated] = await hydrateAccounts([row])
    return hydrated
  }

  async function createAccount(input: {
    provider: ImProvider
    scope: ImAccountScope
    ownerUserId?: string | null
    label: string
    transportMode: ImTransportMode
    externalBotId?: string | null
    credentials: Record<string, string>
    endpoints?: Record<string, string>
    reusedIdentity?: boolean
    enabled?: boolean
    poolTag?: string
    createdBy?: string | null
    maxPersonalAccounts?: number
  }, now = Date.now()): Promise<ImChannelAccountRecord> {
    if (!(IM_PROVIDERS as readonly string[]).includes(input.provider)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    if (input.scope === 'user' && (!input.ownerUserId || input.ownerUserId.trim() === '')) {
      throw new HttpError(400, 'owner_user_required')
    }
    const ownerUserId = input.scope === 'user' ? (input.ownerUserId as string).trim() : null
    const label = input.label.trim().slice(0, 120) || input.provider
    const id = newId('ima')
    const sealed = sealConfig({
      credentials: input.credentials,
      ...(input.endpoints !== undefined && Object.keys(input.endpoints).length > 0 ? { endpoints: input.endpoints } : {}),
      ...(input.reusedIdentity === true ? { reusedIdentity: true } : {}),
    })
    try {
      await retryTransaction(db, async (tx) => {
        if (input.scope === 'user' && input.maxPersonalAccounts !== undefined) {
          const existingSame = await tx.get<{ id: string }>(
            'SELECT id FROM im_channel_accounts WHERE tenant_id = $1 AND owner_user_id = $2 AND provider = $3 AND revoked_at IS NULL',
            [tenantId, ownerUserId, input.provider],
          )
          if (existingSame === undefined) {
            const countRow = await tx.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM im_channel_accounts WHERE tenant_id = $1 AND scope = 'user' AND revoked_at IS NULL",
              [tenantId],
            )
            if (Number(countRow?.n ?? 0) >= input.maxPersonalAccounts) {
              throw new HttpError(429, 'im_personal_quota_exceeded', 'personal IM account limit reached')
            }
          }
        }
        await tx.run(
          `INSERT INTO im_channel_accounts (
             id, tenant_id, provider, scope, owner_user_id, label, transport_mode, external_bot_id,
             config_sealed, cursor_json, enabled, revision, pool_tag, lease_owner, lease_expires_at,
             status, last_connected_at, last_error, revoked_at, created_by, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, 1, $11, NULL, NULL, 'disconnected', NULL, NULL, NULL, $12, $13, $13)`,
          [
            id,
            tenantId,
            input.provider,
            input.scope,
            ownerUserId,
            label,
            input.transportMode,
            input.externalBotId ?? null,
            sealed,
            input.enabled === false ? 0 : 1,
            input.poolTag?.trim() || 'default',
            input.createdBy ?? null,
            now,
          ],
        )
      }, { isolation: 'read_committed' })
    } catch (err) {
      if (err instanceof HttpError) throw err
      if (isUniqueConstraintError(err)) {
        throw new HttpError(409, 'im_account_already_bound', 'an active personal account already exists for this provider')
      }
      throw err
    }
    const created = await getAccountRecord(id)
    if (created === undefined) throw new Error('failed to reload created im channel account')
    return created
  }

  async function updateAccount(
    id: string,
    patch: {
      label?: string
      externalBotId?: string | null
      credentials?: Record<string, string>
      clearCredentialKeys?: readonly string[]
      endpoints?: Record<string, string>
      enabled?: boolean
      poolTag?: string
    },
    now = Date.now(),
  ): Promise<ImChannelAccountRecord> {
    const existing = await getAccountRow(id)
    if (existing === undefined || existing.revoked_at !== null) {
      throw new HttpError(404, 'im_account_not_found')
    }
    let nextSealed = existing.config_sealed
    if (patch.credentials !== undefined || patch.endpoints !== undefined || (patch.clearCredentialKeys !== undefined && patch.clearCredentialKeys.length > 0)) {
      const current = unsealConfig(existing.config_sealed)
      const clearSet = new Set(patch.clearCredentialKeys ?? [])
      const nextCreds: Record<string, string> = {}
      for (const [k, v] of Object.entries(current.credentials)) {
        if (!clearSet.has(k)) nextCreds[k] = v
      }
      if (patch.credentials !== undefined) {
        for (const [k, v] of Object.entries(patch.credentials)) {
          if (!clearSet.has(k)) nextCreds[k] = v
        }
      }
      nextSealed = sealConfig({
        credentials: nextCreds,
        ...(patch.endpoints !== undefined ? { endpoints: patch.endpoints } : current.endpoints !== undefined ? { endpoints: current.endpoints } : {}),
        ...(current.reusedIdentity === true ? { reusedIdentity: true } : {}),
      })
    }
    const nextEnabled = patch.enabled === undefined ? existing.enabled : (patch.enabled ? 1 : 0)
    const nextLabel = patch.label !== undefined ? (patch.label.trim().slice(0, 120) || existing.label) : existing.label
    const nextPool = patch.poolTag !== undefined ? (patch.poolTag.trim() || 'default') : existing.pool_tag
    const nextBotId = patch.externalBotId !== undefined ? patch.externalBotId : existing.external_bot_id
    const nextRevision = Number(existing.revision) + 1
    await db.run(
      `UPDATE im_channel_accounts
       SET label = $1, external_bot_id = $2, config_sealed = $3, enabled = $4,
           pool_tag = $5, revision = $6, updated_at = $7
       WHERE tenant_id = $8 AND id = $9`,
      [nextLabel, nextBotId, nextSealed, nextEnabled, nextPool, nextRevision, now, tenantId, id],
    )
    const updated = await getAccountRecord(id)
    if (updated === undefined) throw new Error('failed to reload updated im channel account')
    return updated
  }

  /** Revokes an account without deleting history; re-binding creates a fresh account ID. */
  async function revokeAccount(id: string, now = Date.now()): Promise<boolean> {
    const changed = await db.run(
      `UPDATE im_channel_accounts
       SET enabled = 0, config_sealed = '', revoked_at = $1, status = 'disconnected',
           lease_owner = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = $1
       WHERE tenant_id = $2 AND id = $3 AND revoked_at IS NULL`,
      [now, tenantId, id],
    )
    return changed === 1
  }

  async function revokeUserAccounts(userId: string, now = Date.now()): Promise<string[]> {
    const rows = await db.all<{ id: string }>(
      "SELECT id FROM im_channel_accounts WHERE tenant_id = $1 AND scope = 'user' AND owner_user_id = $2 AND revoked_at IS NULL",
      [tenantId, userId],
    )
    if (rows.length === 0) return []
    await db.run(
      `UPDATE im_channel_accounts
       SET enabled = 0, config_sealed = '', revoked_at = $1, status = 'disconnected',
           lease_owner = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = $1
       WHERE tenant_id = $2 AND scope = 'user' AND owner_user_id = $3 AND revoked_at IS NULL`,
      [now, tenantId, userId],
    )
    return rows.map((r) => r.id)
  }

  async function deleteAccount(id: string, now = Date.now()): Promise<boolean> {
    return revokeAccount(id, now)
  }

  function unsealAccountConfig(row: ImChannelAccountRow): SealedAccountConfig {
    return unsealConfig(row.config_sealed)
  }

  /**
   * Desired-state reconciliation with lease renewal and sharded claiming.
   * Ensures each account is held by at most one live gateway instance.
   */
  async function reconcileAccounts(input: {
    instanceId: string
    poolTag: string
    maxAccounts: number
    runningRevisions: Record<string, number>
    leaseTtlMs?: number
    now?: number
  }): Promise<{
    startAccounts: Array<{
      accountId: string
      provider: string
      revision: number
      credentials: Record<string, string>
      cursor?: Record<string, string>
      endpoints?: Record<string, string>
    }>
    stopAccountIds: string[]
  }> {
    const now = input.now ?? Date.now()
    const leaseExpiresAt = now + (input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS)
    const poolTag = input.poolTag.trim() || 'default'
    const maxAccounts = Math.max(1, input.maxAccounts)

    return retryTransaction(db, async (tx) => {
      const candidates = await tx.all<ImChannelAccountRow>(
        `SELECT * FROM im_channel_accounts
         WHERE tenant_id = $1 AND transport_mode = 'plugin_gateway' AND pool_tag = $2
         ORDER BY created_at ASC`,
        [tenantId, poolTag],
      )
      const byId = new Map(candidates.map((r) => [r.id, r]))
      const stopIds = new Set<string>()
      const activeClaimed: ImChannelAccountRow[] = []

      // Stop any running account that is no longer desired, revoked, moved pool, or stolen by a live lease.
      for (const accountId of Object.keys(input.runningRevisions)) {
        const row = byId.get(accountId)
        if (
          row === undefined
          || row.revoked_at !== null
          || Number(row.enabled) !== 1
          || (row.lease_owner !== null && row.lease_owner !== input.instanceId && Number(row.lease_expires_at ?? 0) > now)
        ) {
          stopIds.add(accountId)
        }
      }

      // Renew already-owned leases first, then claim unowned / expired accounts up to maxAccounts.
      for (const row of candidates) {
        if (row.revoked_at !== null || Number(row.enabled) !== 1) continue
        if (row.lease_owner === input.instanceId) {
          if (activeClaimed.length < maxAccounts) {
            const renewed = await tx.run(
              `UPDATE im_channel_accounts
               SET lease_expires_at = $1
               WHERE tenant_id = $2 AND id = $3 AND lease_owner = $4 AND enabled = 1 AND revoked_at IS NULL`,
              [leaseExpiresAt, tenantId, row.id, input.instanceId],
            )
            if (renewed === 1) {
              activeClaimed.push(row)
            } else {
              stopIds.add(row.id)
            }
          } else {
            await tx.run(
              `UPDATE im_channel_accounts
               SET lease_owner = NULL, lease_expires_at = NULL
               WHERE tenant_id = $1 AND id = $2 AND lease_owner = $3`,
              [tenantId, row.id, input.instanceId],
            )
            stopIds.add(row.id)
          }
        }
      }

      for (const row of candidates) {
        if (activeClaimed.length >= maxAccounts) break
        if (row.revoked_at !== null || Number(row.enabled) !== 1) continue
        if (row.lease_owner === input.instanceId) continue
        const expired = row.lease_owner === null || Number(row.lease_expires_at ?? 0) <= now
        if (!expired) continue
        const claimed = await tx.run(
          `UPDATE im_channel_accounts
           SET lease_owner = $1, lease_expires_at = $2
           WHERE tenant_id = $3 AND id = $4 AND enabled = 1 AND revoked_at IS NULL
             AND (lease_owner IS NULL OR lease_expires_at <= $5)`,
          [input.instanceId, leaseExpiresAt, tenantId, row.id, now],
        )
        if (claimed === 1) {
          activeClaimed.push(row)
        }
      }

      const startAccounts: Array<{
        accountId: string
        provider: string
        revision: number
        credentials: Record<string, string>
        cursor?: Record<string, string>
        endpoints?: Record<string, string>
      }> = []

      for (const row of activeClaimed) {
        const currentRev = input.runningRevisions[row.id]
        if (currentRev === Number(row.revision)) continue
        const cfg = unsealConfig(row.config_sealed)
        let cursor: Record<string, string> | undefined
        if (row.cursor_json !== null && row.cursor_json.trim() !== '') {
          try {
            const parsed: unknown = JSON.parse(row.cursor_json)
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              cursor = parsed as Record<string, string>
            }
          } catch (_badCursor) {
            // Corrupt cursor JSON restarts from empty cursor.
            cursor = undefined
          }
        }
        startAccounts.push({
          accountId: row.id,
          provider: row.provider,
          revision: Number(row.revision),
          credentials: cfg.credentials,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(cfg.endpoints !== undefined ? { endpoints: cfg.endpoints } : {}),
        })
      }

      return { startAccounts, stopAccountIds: [...stopIds] }
    }, { isolation: 'read_committed' })
  }

  async function applyAccountStatusReports(
    instanceId: string,
    reports: ReadonlyArray<{
      accountId: string
      status: 'connecting' | 'connected' | 'disconnected' | 'error'
      lastError?: string | null
      cursor?: Record<string, string>
    }>,
    now = Date.now(),
  ): Promise<void> {
    for (const rep of reports) {
      if (rep.status !== 'connecting' && rep.status !== 'connected' && rep.status !== 'disconnected' && rep.status !== 'error') {
        continue
      }
      const cursorJson = rep.cursor !== undefined ? JSON.stringify(rep.cursor) : null
      const lastError = rep.lastError !== undefined ? (rep.lastError === null ? null : rep.lastError.slice(0, 500)) : null
      await db.run(
        `UPDATE im_channel_accounts
         SET status = $1,
             last_error = $2,
             last_connected_at = CASE WHEN $1 = 'connected' THEN $3 ELSE last_connected_at END,
             cursor_json = COALESCE($4, cursor_json),
             updated_at = $3
         WHERE tenant_id = $5 AND id = $6 AND revoked_at IS NULL AND (lease_owner = $7 OR lease_owner IS NULL)`,
        [rep.status, lastError, now, cursorJson, tenantId, rep.accountId, instanceId],
      )
    }
  }

  // ---------- im_user_links (strictly isolated from external_identities) ----------

  async function findUserLinkEntry(
    provider: ImProvider,
    externalSubject: string,
  ): Promise<{ userId: string; source: 'bind_code' | 'staff_map' } | undefined> {
    const row = await db.get<{ user_id: string; source: 'bind_code' | 'staff_map' }>(
      'SELECT user_id, source FROM im_user_links WHERE tenant_id = $1 AND provider = $2 AND external_subject = $3',
      [tenantId, provider, externalSubject],
    )
    if (row === undefined) return undefined
    return { userId: row.user_id, source: row.source }
  }

  async function findUserLink(provider: ImProvider, externalSubject: string): Promise<string | undefined> {
    return (await findUserLinkEntry(provider, externalSubject))?.userId
  }

  async function upsertUserLink(
    provider: ImProvider,
    externalSubject: string,
    userId: string,
    source: 'bind_code' | 'staff_map',
    now = Date.now(),
  ): Promise<void> {
    await db.run(
      `INSERT INTO im_user_links (tenant_id, provider, external_subject, user_id, source, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, provider, external_subject) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         source = EXCLUDED.source,
         updated_at = EXCLUDED.updated_at`,
      [tenantId, provider, externalSubject, userId, source, now],
    )
  }

  async function deleteUserLinksForUser(userId: string): Promise<void> {
    await db.run('DELETE FROM im_user_links WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  // ---------- im_chat_sessions & im_session_queue ----------

  async function getChatSessionById(id: string): Promise<ImChatSessionRow | undefined> {
    return db.get<ImChatSessionRow>(
      'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
  }

  async function getOrCreateChatSession(input: {
    accountId: string
    provider: ImProvider
    externalChatId: string
    threadId: string
    userId: string
    replyHandle?: ReplyHandle
    now?: number
  }): Promise<ImChatSessionRow> {
    const now = input.now ?? Date.now()
    const threadId = input.threadId || ''
    const existing = await db.get<ImChatSessionRow>(
      'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2 AND external_chat_id = $3 AND thread_id = $4',
      [tenantId, input.accountId, input.externalChatId, threadId],
    )
    const handleJson = input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null
    const handleExp = input.replyHandle?.expiresAt ?? null
    if (existing !== undefined) {
      if (handleJson !== null) {
        await db.run(
          `UPDATE im_chat_sessions
           SET reply_handle_json = $1, reply_handle_expires_at = $2, user_id = $3, updated_at = $4
           WHERE tenant_id = $5 AND id = $6`,
          [handleJson, handleExp, input.userId, now, tenantId, existing.id],
        )
        return { ...existing, user_id: input.userId, reply_handle_json: handleJson, reply_handle_expires_at: handleExp, updated_at: now }
      }
      return existing
    }
    const id = newId('ims')
    await db.run(
      `INSERT INTO im_chat_sessions (
         id, tenant_id, account_id, provider, external_chat_id, thread_id,
         user_id, device_id, dsh_session_id, active_run_id, last_run_id,
         reply_handle_json, reply_handle_expires_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, NULL, NULL, $8, $9, $10)
       ON CONFLICT (tenant_id, account_id, external_chat_id, thread_id) DO NOTHING`,
      [id, tenantId, input.accountId, input.provider, input.externalChatId, threadId, input.userId, handleJson, handleExp, now],
    )
    const loaded = await db.get<ImChatSessionRow>(
      'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2 AND external_chat_id = $3 AND thread_id = $4',
      [tenantId, input.accountId, input.externalChatId, threadId],
    )
    if (loaded === undefined) throw new Error('failed to load im chat session')
    return loaded
  }

  async function updateChatSession(
    sessionId: string,
    patch: {
      deviceId?: string | null
      dshSessionId?: string | null
      activeRunId?: string | null
      lastRunId?: string | null
      replyHandle?: ReplyHandle | null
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
    return db.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, sessionId])
  }

  /**
   * Atomically either queues a P2P message when a run is still active on the session,
   * or returns `ready` so the caller can dispatch without TOCTOU double-dispatch.
   */
  async function checkOrQueueSessionMessage(input: {
    sessionId: string
    activeStatuses: ReadonlySet<string>
    messageId: string
    prompt: string
    replyHandle?: ReplyHandle
    now?: number
  }): Promise<
    | { kind: 'ready'; session: ImChatSessionRow }
    | { kind: 'queued'; position: number }
    | { kind: 'queue_full' }
  > {
    const now = input.now ?? Date.now()
    return retryTransaction(db, async (tx) => {
      const session = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (session === undefined) throw new Error('im_chat_session_not_found')
      if (session.active_run_id !== null) {
        const runRow = await tx.get<{ status: string }>(
          'SELECT status FROM task_runs WHERE tenant_id = $1 AND id = $2',
          [tenantId, session.active_run_id],
        )
        if (runRow !== undefined && input.activeStatuses.has(runRow.status)) {
          const countRow = await tx.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2',
            [tenantId, session.id],
          )
          const existing = Number(countRow?.n ?? 0)
          if (existing >= MAX_SESSION_QUEUE_DEPTH) return { kind: 'queue_full' }
          await tx.run(
            `INSERT INTO im_session_queue (id, tenant_id, session_id, message_id, prompt, reply_handle_json, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              newId('imq'),
              tenantId,
              session.id,
              input.messageId,
              input.prompt,
              input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null,
              now,
            ],
          )
          return { kind: 'queued', position: existing + 1 }
        }
        await tx.run(
          'UPDATE im_chat_sessions SET active_run_id = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND active_run_id = $4',
          [now, tenantId, session.id, session.active_run_id],
        )
        return { kind: 'ready', session: { ...session, active_run_id: null } }
      }
      return { kind: 'ready', session }
    }, { isolation: 'read_committed' })
  }

  /**
   * Atomically clears `active_run_id`, optionally persists `dsh_session_id` / `device_id`,
   * and dequeues the next FIFO queued message for the session.
   */
  async function completeSessionRunAndDequeue(input: {
    sessionId: string
    runId: string
    dshSessionId?: string | null
    deviceId?: string | null
    now?: number
  }): Promise<{ session: ImChatSessionRow; nextMsg?: ImSessionQueueRow } | undefined> {
    const now = input.now ?? Date.now()
    return retryTransaction(db, async (tx) => {
      const session = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.sessionId],
      )
      if (session === undefined) return undefined
      if (session.active_run_id !== null && session.active_run_id !== input.runId) return undefined

      const sets = ['active_run_id = NULL', 'last_run_id = $1', 'updated_at = $2']
      const params: Param[] = [input.runId, now]
      if (input.dshSessionId !== undefined && input.dshSessionId !== null && input.dshSessionId !== '') {
        params.push(input.dshSessionId)
        sets.push(`dsh_session_id = $${String(params.length)}`)
      }
      if (input.deviceId !== undefined) {
        params.push(input.deviceId)
        sets.push(`device_id = $${String(params.length)}`)
      }
      params.push(tenantId, session.id)
      const updated = await tx.run(
        `UPDATE im_chat_sessions SET ${sets.join(', ')} WHERE tenant_id = $${String(params.length - 1)} AND id = $${String(params.length)} AND (active_run_id IS NULL OR active_run_id = $1)`,
        params,
      )
      if (updated === 0) return undefined

      const next = await tx.get<ImSessionQueueRow>(
        'SELECT * FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at ASC, id ASC LIMIT 1',
        [tenantId, session.id],
      )
      let nextMsg: ImSessionQueueRow | undefined
      if (next !== undefined) {
        const removed = await tx.run(
          'DELETE FROM im_session_queue WHERE tenant_id = $1 AND id = $2',
          [tenantId, next.id],
        )
        if (removed === 1) nextMsg = next
      }
      const refreshed = await tx.get<ImChatSessionRow>(
        'SELECT * FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2',
        [tenantId, session.id],
      )
      if (refreshed === undefined) return undefined
      return { session: refreshed, ...(nextMsg !== undefined ? { nextMsg } : {}) }
    }, { isolation: 'read_committed' })
  }

  async function deleteSessionsForUser(userId: string): Promise<void> {
    const sessions = await db.all<{ id: string }>(
      'SELECT id FROM im_chat_sessions WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId],
    )
    for (const s of sessions) {
      await db.run('DELETE FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, s.id])
    }
    await db.run('DELETE FROM im_chat_sessions WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  // ---------- im_bind_codes ----------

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
    sessionId?: string | null
    envelope: SemanticOutboundEnvelope
    replyHandle?: ReplyHandle
    ttlMs?: number
    nextAttemptAt?: number
    now?: number
  }): Promise<ImOutboundDeliveryRow> {
    const now = input.now ?? Date.now()
    const nextAttemptAt = input.nextAttemptAt ?? now
    const id = newId('imo')
    const expiresAt = now + (input.ttlMs ?? DAY_MS)
    await db.run(
      `INSERT INTO im_outbound_deliveries (
         id, tenant_id, account_id, provider, external_chat_id, thread_id, session_id,
         kind, envelope_json, reply_handle_json, status, attempts, next_attempt_at,
         last_error, created_at, expires_at, sent_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', 0, $11, NULL, $12, $13, NULL)`,
      [
        id,
        tenantId,
        input.accountId,
        input.provider,
        input.externalChatId,
        input.threadId ?? '',
        input.sessionId ?? null,
        input.envelope.kind,
        JSON.stringify(input.envelope),
        input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null,
        nextAttemptAt,
        now,
        expiresAt,
      ],
    )
    const created = await db.get<ImOutboundDeliveryRow>(
      'SELECT * FROM im_outbound_deliveries WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
    if (created === undefined) throw new Error('failed to load enqueued im outbound delivery')
    return created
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

  async function markOutboundSent(id: string, now = Date.now()): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'sent', sent_at = $1, last_error = NULL WHERE tenant_id = $2 AND id = $3",
      [now, tenantId, id],
    )
  }

  async function markOutboundRetry(id: string, attempts: number, nextAttemptAt: number, error: string): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'retrying', attempts = $1, next_attempt_at = $2, last_error = $3 WHERE tenant_id = $4 AND id = $5",
      [attempts, nextAttemptAt, error.slice(0, 500), tenantId, id],
    )
  }

  async function markOutboundWaitingContext(id: string, error: string): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'waiting_context', last_error = $1 WHERE tenant_id = $2 AND id = $3",
      [error.slice(0, 500), tenantId, id],
    )
  }

  async function markOutboundDead(id: string, error: string): Promise<void> {
    await db.run(
      "UPDATE im_outbound_deliveries SET status = 'dead', last_error = $1 WHERE tenant_id = $2 AND id = $3",
      [error.slice(0, 500), tenantId, id],
    )
  }

  async function wakeWaitingContextForSession(sessionId: string, replyHandle: ReplyHandle, now = Date.now()): Promise<number> {
    return db.run(
      `UPDATE im_outbound_deliveries
       SET status = 'pending', reply_handle_json = $1, next_attempt_at = $2
       WHERE tenant_id = $3 AND session_id = $4 AND status = 'waiting_context' AND expires_at > $2`,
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
    const normalized = dedupKey.trim().slice(0, 256)
    if (normalized === '') return true
    const expiresAt = now + ttlMs
    const inserted = await db.run(
      `INSERT INTO im_webhook_dedup (tenant_id, provider, dedup_key, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, provider, dedup_key) DO NOTHING`,
      [tenantId, provider, normalized, expiresAt],
    )
    return inserted === 1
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
    const allowedUserIds = [...new Set((input.allowedUserIds ?? []).map((v) => v.trim()).filter(Boolean))]
    const allowedDeptIds = [...new Set((input.allowedDeptIds ?? []).map((v) => v.trim()).filter(Boolean))]
    const externalUserId = input.externalUserId !== undefined && input.externalUserId !== null && input.externalUserId.trim() !== ''
      ? input.externalUserId.trim().slice(0, 256)
      : null

    // Enforce explicit sender allowlist for gateway group bindings targeting a personal workspace or computer node.
    if (
      accountId !== ''
      && (input.targetKind === 'computer_node' || input.targetKind === 'web_workspace')
      && allowedUserIds.length === 0
      && allowedDeptIds.length === 0
      && externalUserId === null
    ) {
      throw new HttpError(400, 'group_allowlist_required', 'group binding targeting personal workspace or computer node requires an explicit sender allowlist')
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
    listAccounts,
    countActivePersonalAccounts,
    getAccountRow,
    getAccountRecord,
    createAccount,
    updateAccount,
    revokeAccount,
    revokeUserAccounts,
    deleteAccount,
    unsealAccountConfig,
    reconcileAccounts,
    applyAccountStatusReports,
    findUserLink,
    findUserLinkEntry,
    upsertUserLink,
    deleteUserLinksForUser,
    getChatSessionById,
    getOrCreateChatSession,
    updateChatSession,
    enqueueSessionMessage,
    dequeueSessionMessage,
    countSessionQueue,
    clearSessionQueue,
    checkOrQueueSessionMessage,
    completeSessionRunAndDequeue,
    deleteSessionsForUser,
    createBindCode,
    peekBindCode,
    consumeBindCode,
    invalidateBindCodesForUser,
    enqueueOutboundDelivery,
    claimOutboundDelivery,
    listDueOutboundDeliveries,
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
    pruneImRetention,
    getBinding,
    resolveBinding,
    hasAnyBinding,
    saveBinding,
    deleteBinding,
    parseJsonStringArray,
  }
}

export type ImStore = ReturnType<typeof createImStore>
