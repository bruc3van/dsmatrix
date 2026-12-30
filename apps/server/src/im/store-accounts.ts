import {
  IM_PROVIDERS,
  type ImAccountScope,
  type ImChannelAccountRecord,
  type ImProvider,
  type ImTransportMode,
} from '@dsmatrix/protocol'
import { newId } from '../crypto.ts'
import { retryTransaction, type Db, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import {
  DEFAULT_LEASE_TTL_MS,
  isUniqueConstraintError,
  type ImChannelAccountRow,
  type SealedAccountConfig,
  type SealerLike,
} from './store-types.ts'

export function createImAccountsOps(
  db: Db,
  tenantId: string,
  sealer: SealerLike,
  sessionQueueOps: {
    clearSessionQueuesForAccount: (accountId: string) => Promise<number>
    clearSessionQueuesForUser: (userId: string, provider?: ImProvider) => Promise<number>
  },
) {
  const { clearSessionQueuesForAccount, clearSessionQueuesForUser } = sessionQueueOps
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
    const disableResetSql = nextEnabled === 0
      ? ", status = 'disconnected', last_error = NULL, lease_owner = NULL, lease_expires_at = NULL"
      : ''
    await db.run(
      `UPDATE im_channel_accounts
       SET label = $1, external_bot_id = $2, config_sealed = $3, enabled = $4,
           pool_tag = $5, revision = $6, updated_at = $7${disableResetSql}
       WHERE tenant_id = $8 AND id = $9`,
      [nextLabel, nextBotId, nextSealed, nextEnabled, nextPool, nextRevision, now, tenantId, id],
    )
    if (nextEnabled === 0) {
      await clearSessionQueuesForAccount(id)
    }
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
    if (changed === 1) {
      await clearSessionQueuesForAccount(id)
    }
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
    for (const r of rows) {
      await clearSessionQueuesForAccount(r.id)
    }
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
    renewedAccountIds: string[]
    leaseTtlMs: number
  }> {
    const now = input.now ?? Date.now()
    const effectiveLeaseTtlMs = Math.max(2_000, input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS)
    const leaseExpiresAt = now + effectiveLeaseTtlMs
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

      return {
        startAccounts,
        stopAccountIds: [...stopIds],
        renewedAccountIds: activeClaimed.map((r) => r.id),
        leaseTtlMs: effectiveLeaseTtlMs,
      }
    }, { isolation: 'read_committed' })
  }

  async function verifyAccountLeaseOwner(accountId: string, instanceId: string, now = Date.now()): Promise<boolean> {
    if (accountId === '' || instanceId === '') return false
    const row = await db.get<{ lease_owner: string | null; lease_expires_at: number | null; enabled: number; revoked_at: number | null }>(
      'SELECT lease_owner, lease_expires_at, enabled, revoked_at FROM im_channel_accounts WHERE tenant_id = $1 AND id = $2',
      [tenantId, accountId],
    )
    if (row === undefined || row.revoked_at !== null || Number(row.enabled) !== 1) return false
    return row.lease_owner === instanceId && Number(row.lease_expires_at ?? 0) > now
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
  ): Promise<{ previousUserId: string | null }> {
    const prev = await db.get<{ user_id: string }>(
      'SELECT user_id FROM im_user_links WHERE tenant_id = $1 AND provider = $2 AND external_subject = $3',
      [tenantId, provider, externalSubject],
    )
    await db.run(
      `INSERT INTO im_user_links (tenant_id, provider, external_subject, user_id, source, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, provider, external_subject) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         source = EXCLUDED.source,
         updated_at = EXCLUDED.updated_at`,
      [tenantId, provider, externalSubject, userId, source, now],
    )
    const previousUserId = prev !== undefined && prev.user_id !== userId ? prev.user_id : null
    if (previousUserId !== null) {
      await clearSessionQueuesForUser(previousUserId, provider)
    }
    return { previousUserId }
  }

  async function deleteUserLinksForUser(userId: string): Promise<void> {
    await db.run('DELETE FROM im_user_links WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    await clearSessionQueuesForUser(userId)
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
    verifyAccountLeaseOwner,
    applyAccountStatusReports,
    findUserLink,
    findUserLinkEntry,
    upsertUserLink,
    deleteUserLinksForUser,
  }
}
