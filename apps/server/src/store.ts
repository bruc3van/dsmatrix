/**
 * The organisation's data: tenant and signing key, people and departments,
 * profiles with immutable versions, and bindings. Every write that can change
 * what someone should receive bumps the tenant's configuration revision, which
 * is the `revision` of every desired-state document — monotonic by
 * construction, so a client never mistakes an older document for news.
 * @module @dsmatrix/server/store
 */

import { createPrivateKey, randomBytes, type KeyObject } from 'node:crypto'
import { CLIENT_VERSION_RE, generateOrganizationKey, validateProfileSpec, validateSafeLogoSvg, type AccountKind, type EnterpriseBranding, type ProfileSpec, type PublicKeyRecord } from '@dsmatrix/protocol'
import { appendAudit, appendAuditBatch, appendAuditInTransaction, lockAuditChain, type AuditInput } from './audit.ts'
import { MAX_USER_ATTRIBUTES, normalizeUserAttributes, parseStoredAttributes } from './attributes.ts'
import { newId, type Sealer } from './crypto.ts'
import { formatRevisionChannelPayload, retryTransaction, type Db, type Param } from './db.ts'
import { HttpError } from './http.ts'
import { hasMaskedMcpSecrets, restoreMaskedMcpSecrets } from './mcp-credentials.ts'
import { LOCKOUT_DURATION_MS, MAX_FAILED_LOGIN_ATTEMPTS } from './password.ts'

export type Role = 'member' | 'admin' | 'sysadmin' | 'secadmin' | 'auditor'
export const ROLES: readonly Role[] = ['member', 'admin', 'sysadmin', 'secadmin', 'auditor']

export function isFullOrSplitAdminRole(role: Role): boolean {
  return role === 'admin' || role === 'sysadmin' || role === 'secadmin'
}

export interface User {
  id: string
  name: string
  email: string | null
  role: Role
  status: 'active' | 'disabled'
  department_id: string | null
  /** The upstream directory that manages this person (ADR-0008); `null` when managed here. */
  source: string | null
  /** Who disabled this person; only someone the sync disabled comes back with the directory. */
  disabled_by: 'admin' | 'sync' | null
  /** Extended user attributes (e.g. employee_id from OIDC claims or admin CSV/edit). */
  attributes: Record<string, string>
  has_password: boolean
  must_change_password: boolean
  password_updated_at: number | null
  locked_until: number | null
  can_create_kb_space: boolean
  account_kind: AccountKind
  owner_user_id: string | null
  created_at: number
}

export interface UserRow {
  id: string
  name: string
  email: string | null
  role: Role
  status: 'active' | 'disabled'
  department_id: string | null
  source: string | null
  disabled_by: 'admin' | 'sync' | null
  attributes: string | null
  password_hash: string | null
  password_updated_at: number | null
  must_change_password: number
  locked_until: number | null
  can_create_kb_space: number
  account_kind?: AccountKind | null
  owner_user_id?: string | null
  created_at?: number | null
}

export interface UserAuthRecord {
  user: User
  password_hash: string | null
  must_change_password: number
  failed_login_attempts: number
  locked_until: number | null
}

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status,
    department_id: row.department_id,
    source: row.source,
    disabled_by: row.disabled_by,
    attributes: parseStoredAttributes(row.attributes),
    has_password: row.password_hash !== null && row.password_hash !== '',
    must_change_password: Number(row.must_change_password ?? 0) !== 0,
    password_updated_at: row.password_updated_at === null || row.password_updated_at === undefined ? null : Number(row.password_updated_at),
    locked_until: row.locked_until === null || row.locked_until === undefined ? null : Number(row.locked_until),
    can_create_kb_space: Number(row.can_create_kb_space ?? 0) !== 0,
    account_kind: row.account_kind === 'service' ? 'service' : 'human',
    owner_user_id: row.owner_user_id ?? null,
    created_at: row.created_at === null || row.created_at === undefined ? 0 : Number(row.created_at),
  }
}

export interface Department { id: string; parent_id: string | null; name: string; external_id: string | null; source: string | null }

export const USER_COLUMNS = 'id, name, email, role, status, department_id, source, disabled_by, attributes, password_hash, password_updated_at, must_change_password, locked_until, can_create_kb_space, account_kind, owner_user_id, created_at'

export const DEVICE_LIMIT_POLICIES = ['kick_oldest', 'reject'] as const
export type DeviceLimitPolicy = typeof DEVICE_LIMIT_POLICIES[number]
export const MIN_IDLE_TIMEOUT_MINUTES = 15
export const MAX_IDLE_TIMEOUT_MINUTES = 1440
export const MAX_DEVICES_PER_USER_CAP = 100

export const CLIENT_UPDATE_MODES = ['official', 'hosted'] as const
export type ClientUpdateMode = typeof CLIENT_UPDATE_MODES[number]

export const PASSWORD_LOGIN_MODES = ['off', 'admins_only', 'all'] as const
export type PasswordLoginMode = typeof PASSWORD_LOGIN_MODES[number]

export interface ClientUpdatePolicy {
  mode: ClientUpdateMode
  autoCheck?: boolean
  force: boolean
  minVersion?: string
}

export interface ClientDownloadPortalDefaults {
  maxConcurrent: number
  rateLimitMbPerSec: number
  totalRateLimitMbPerSec: number
}

export interface ClientDownloadPortalPolicy {
  enabled: boolean
  showJoinAddress: boolean
  maxConcurrent: number
  rateLimitMbPerSec: number
  totalRateLimitMbPerSec: number
  customMaxConcurrent: number | null
  customRateLimitMbPerSec: number | null
  customTotalRateLimitMbPerSec: number | null
}

export const MAX_CLIENT_DOWNLOAD_CONCURRENT = 1000
export const MAX_CLIENT_DOWNLOAD_RATE_MBPS = 10_000

export interface TenantRecord {
  id: string
  name: string
  config_revision: number
  allow_personal: number
  brand_name: string | null
  workbench_title: string | null
  brand_logo_svg: string | null
  plugin_registry: string | null
  plugin_fallback_registries: string | null
  client_update_mode: string | null
  client_update_auto_check: number | null
  client_update_force: number
  client_update_min_version: string | null
  client_download_portal_enabled: number
  client_download_portal_show_join: number
  client_download_max_concurrent: number | null
  client_download_rate_limit_mbps: number | null
  client_download_total_rate_limit_mbps: number | null
  max_devices_per_user: number
  device_limit_policy: DeviceLimitPolicy
  idle_timeout_enabled: number
  idle_timeout_minutes: number
  password_login_enabled: number
  admin_password_login_enabled: number
  kb_revision: number
  kb_storage_quota_bytes: number | null; kb_max_file_bytes: number | null; kb_auto_sync_max_file_bytes: number | null
  kb_space_manager_cross_dept: number; kb_max_spaces_per_creator: number; three_admin_mode: number
}

const TENANT_COLUMNS = 'id, name, config_revision, allow_personal, brand_name, workbench_title, brand_logo_svg, plugin_registry, plugin_fallback_registries, client_update_mode, client_update_auto_check, client_update_force, client_update_min_version, client_download_portal_enabled, client_download_portal_show_join, client_download_max_concurrent, client_download_rate_limit_mbps, client_download_total_rate_limit_mbps, max_devices_per_user, device_limit_policy, idle_timeout_enabled, idle_timeout_minutes, password_login_enabled, admin_password_login_enabled, kb_revision, kb_storage_quota_bytes, kb_max_file_bytes, kb_auto_sync_max_file_bytes, kb_space_manager_cross_dept, kb_max_spaces_per_creator, three_admin_mode'

export function passwordLoginModeOf(row: Pick<TenantRecord, 'password_login_enabled' | 'admin_password_login_enabled'>): PasswordLoginMode {
  if (Number(row.password_login_enabled ?? 0) !== 0) return 'all'
  if (Number(row.admin_password_login_enabled ?? 0) !== 0) return 'admins_only'
  return 'off'
}

function normalizeTenant(row: TenantRecord): TenantRecord {
  const policy: DeviceLimitPolicy = row.device_limit_policy === 'reject' ? 'reject' : 'kick_oldest'
  return {
    ...row,
    config_revision: Number(row.config_revision),
    allow_personal: Number(row.allow_personal ?? 1),
    brand_name: row.brand_name ?? null,
    workbench_title: row.workbench_title ?? null,
    brand_logo_svg: row.brand_logo_svg ?? null,
    plugin_registry: row.plugin_registry ?? null,
    plugin_fallback_registries: row.plugin_fallback_registries ?? null,
    client_update_mode: row.client_update_mode ?? null,
    client_update_auto_check: row.client_update_auto_check === null || row.client_update_auto_check === undefined ? null : Number(row.client_update_auto_check),
    client_update_force: Number(row.client_update_force ?? 0),
    client_update_min_version: row.client_update_min_version ?? null,
    client_download_portal_enabled: Number(row.client_download_portal_enabled ?? 0),
    client_download_portal_show_join: Number(row.client_download_portal_show_join ?? 1),
    client_download_max_concurrent: row.client_download_max_concurrent === null || row.client_download_max_concurrent === undefined ? null : Number(row.client_download_max_concurrent),
    client_download_rate_limit_mbps: row.client_download_rate_limit_mbps === null || row.client_download_rate_limit_mbps === undefined ? null : Number(row.client_download_rate_limit_mbps),
    client_download_total_rate_limit_mbps: row.client_download_total_rate_limit_mbps === null || row.client_download_total_rate_limit_mbps === undefined ? null : Number(row.client_download_total_rate_limit_mbps),
    max_devices_per_user: Math.max(0, Number(row.max_devices_per_user ?? 1)),
    device_limit_policy: policy,
    idle_timeout_enabled: Number(row.idle_timeout_enabled ?? 0),
    idle_timeout_minutes: Math.max(MIN_IDLE_TIMEOUT_MINUTES, Math.min(MAX_IDLE_TIMEOUT_MINUTES, Number(row.idle_timeout_minutes ?? 120) || 120)),
    password_login_enabled: Number(row.password_login_enabled ?? 0),
    admin_password_login_enabled: Number(row.admin_password_login_enabled ?? 0),
    kb_revision: Number(row.kb_revision ?? 1),
    kb_storage_quota_bytes: row.kb_storage_quota_bytes == null ? null : Number(row.kb_storage_quota_bytes),
    kb_max_file_bytes: row.kb_max_file_bytes == null ? null : Number(row.kb_max_file_bytes),
    kb_auto_sync_max_file_bytes: row.kb_auto_sync_max_file_bytes == null ? null : Number(row.kb_auto_sync_max_file_bytes),
    kb_space_manager_cross_dept: Number(row.kb_space_manager_cross_dept ?? 0),
    kb_max_spaces_per_creator: Math.max(0, Math.min(200, Number(row.kb_max_spaces_per_creator ?? 10))),
    three_admin_mode: Number(row.three_admin_mode ?? 0),
  }
}

export function defaultClientUpdateModeFor(outboundPolicy?: string): ClientUpdateMode {
  return outboundPolicy === 'intranet' ? 'hosted' : 'official'
}

export function tenantClientUpdatePolicy(
  row: Pick<TenantRecord, 'client_update_mode' | 'client_update_auto_check' | 'client_update_force' | 'client_update_min_version'>,
  options?: { defaultMode?: ClientUpdateMode },
): ClientUpdatePolicy {
  const rawMode = row.client_update_mode
  const mode: ClientUpdateMode = rawMode === 'hosted' || rawMode === 'custom' || rawMode === 'disabled'
    ? 'hosted'
    : rawMode === 'official'
      ? 'official'
      : (options?.defaultMode ?? 'official')
  const autoCheck = row.client_update_auto_check == null ? undefined : Number(row.client_update_auto_check) !== 0
  const force = Number(row.client_update_force ?? 0) !== 0
  const minVersion = typeof row.client_update_min_version === 'string' && row.client_update_min_version.trim() !== ''
    ? row.client_update_min_version.trim() : undefined
  return { mode, ...autoCheck !== undefined && { autoCheck }, force, ...minVersion !== undefined && { minVersion } }
}

export function tenantClientDownloadPortal(
  row: Pick<
    TenantRecord,
    | 'client_download_portal_enabled'
    | 'client_download_portal_show_join'
    | 'client_download_max_concurrent'
    | 'client_download_rate_limit_mbps'
    | 'client_download_total_rate_limit_mbps'
  >,
  defaults: ClientDownloadPortalDefaults,
): ClientDownloadPortalPolicy {
  const customMaxConcurrent = row.client_download_max_concurrent === null || row.client_download_max_concurrent === undefined
    ? null
    : Math.max(0, Math.min(MAX_CLIENT_DOWNLOAD_CONCURRENT, Number(row.client_download_max_concurrent)))
  const customRateLimitMbPerSec = row.client_download_rate_limit_mbps === null || row.client_download_rate_limit_mbps === undefined
    ? null
    : Math.max(0, Math.min(MAX_CLIENT_DOWNLOAD_RATE_MBPS, Number(row.client_download_rate_limit_mbps)))
  const customTotalRateLimitMbPerSec = row.client_download_total_rate_limit_mbps === null || row.client_download_total_rate_limit_mbps === undefined
    ? null
    : Math.max(0, Math.min(MAX_CLIENT_DOWNLOAD_RATE_MBPS, Number(row.client_download_total_rate_limit_mbps)))
  return {
    enabled: Number(row.client_download_portal_enabled ?? 0) !== 0,
    showJoinAddress: Number(row.client_download_portal_show_join ?? 1) !== 0,
    maxConcurrent: customMaxConcurrent ?? defaults.maxConcurrent,
    rateLimitMbPerSec: customRateLimitMbPerSec ?? defaults.rateLimitMbPerSec,
    totalRateLimitMbPerSec: customTotalRateLimitMbPerSec ?? defaults.totalRateLimitMbPerSec,
    customMaxConcurrent,
    customRateLimitMbPerSec,
    customTotalRateLimitMbPerSec,
  }
}

function normalizeRegistryUrl(value: unknown, code: string): string {
  if (typeof value !== 'string') throw new HttpError(400, code)
  const trimmed = value.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, code)
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new HttpError(400, code)
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
  return parsed.href
}

export function tenantPluginRegistry(row: Pick<TenantRecord, 'plugin_registry' | 'plugin_fallback_registries'>): {
  registry?: string
  fallbackRegistries?: string[]
} {
  const out: { registry?: string; fallbackRegistries?: string[] } = {}
  if (typeof row.plugin_registry === 'string' && row.plugin_registry.trim() !== '') {
    out.registry = row.plugin_registry.trim()
  }
  if (typeof row.plugin_fallback_registries === 'string') {
    try {
      const parsed = JSON.parse(row.plugin_fallback_registries) as unknown
      if (Array.isArray(parsed)) {
        out.fallbackRegistries = parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      }
    } catch { /* ignore malformed historical rows */ }
  }
  return out
}

export function tenantBranding(row: Pick<TenantRecord, 'brand_name' | 'workbench_title' | 'brand_logo_svg'>): EnterpriseBranding | undefined {
  const branding: EnterpriseBranding = {}
  if (typeof row.brand_name === 'string' && row.brand_name.trim() !== '') branding.appName = row.brand_name.trim()
  if (typeof row.workbench_title === 'string' && row.workbench_title.trim() !== '') branding.workbenchTitle = row.workbench_title.trim()
  if (typeof row.brand_logo_svg === 'string' && row.brand_logo_svg.trim() !== '') branding.logoSvg = row.brand_logo_svg.trim()
  return branding.appName !== undefined || branding.workbenchTitle !== undefined || branding.logoSvg !== undefined ? branding : undefined
}

export interface Profile { id: string; name: string; description: string | null; current_version: number; updated_at: number; archived_at: number | null }

export interface Binding { id: string; profile_id: string; target_type: 'tenant' | 'department' | 'user'; target_id: string; priority: number }
export interface BindingTarget { type: Binding['target_type']; id: string }
export type BindingSelection = { profileId: string; targets: BindingTarget[] } | { target: BindingTarget; profileIds: string[] }

const BINDING_COLUMNS = 'id, profile_id, target_type, target_id, priority'

export function createStore(
  db: Db,
  tenantId: string,
  sealer: Sealer,
  onRevisionChanged?: (reason: string, options?: { localOnly?: boolean }) => void,
  formatRevisionPayload?: (reason: string) => string,
) {
  const CACHE_TTL_MS = 2_000
  const SIGNING_KEY_CACHE_TTL_MS = 60_000
  let version = 0
  let tenantVersion = 0
  let tenantCache: { at: number; value: TenantRecord } | undefined
  let lastObservedTenant: { config_revision: number; three_admin_mode: number } | undefined
  let signingKeyCache: { at: number; value: { record: PublicKeyRecord; privateKeyPem: string; privateKey: KeyObject } } | undefined
  let departmentsCache: { at: number; value: Department[] } | undefined
  let attributeKeysCache: { at: number; value: string[] } | undefined
  let attributeKeysVersion = 0
  let profileSnapshotCache: {
    at: number
    bindings: Binding[]
    specsById: Map<string, { version: number; spec: ProfileSpec }>
  } | undefined

  function invalidateAttributeKeysCache(): void {
    attributeKeysVersion += 1
    attributeKeysCache = undefined
  }

  function invalidateCache(): void {
    version += 1
    tenantVersion += 1
    tenantCache = undefined
    signingKeyCache = undefined
    departmentsCache = undefined
    invalidateAttributeKeysCache()
    profileSnapshotCache = undefined
  }

  function invalidateTenantCache(): void {
    tenantVersion += 1
    tenantCache = undefined
  }

  function invalidateTenantCacheIfStale(revision: number, kbRevision: number): void {
    if (tenantCache === undefined) return
    const cached = tenantCache.value
    if (Number(cached.config_revision) < revision) {
      invalidateCache()
    } else if (kbRevision > 0 && Number(cached.kb_revision) < kbRevision) {
      invalidateTenantCache()
    }
  }

  function cacheVersion(): number {
    return version
  }

  async function audit(input: AuditInput): Promise<void> {
    await appendAudit(db, tenantId, input)
  }

  async function auditBatch(inputs: readonly AuditInput[]): Promise<void> {
    await appendAuditBatch(db, tenantId, inputs)
  }

  async function emitRevisionAfterUpdate(inner: Db, reason: string, invalidate: () => void): Promise<void> {
    if (inner !== db && inner.onCommit !== undefined) {
      if (inner.engine === 'postgres') {
        const payload = formatRevisionPayload !== undefined ? formatRevisionPayload(reason) : formatRevisionChannelPayload(tenantId, reason, randomBytes(6).toString('hex'))
        await inner.run('SELECT pg_notify($1, $2)', ['dsmatrix_rev', payload])
      }
      inner.onCommit(() => {
        invalidate()
        onRevisionChanged?.(reason, { localOnly: inner.engine === 'postgres' })
      })
      return
    }
    invalidate()
    onRevisionChanged?.(reason)
  }

  async function bumpRevision(inner: Db = db): Promise<void> {
    await inner.run('UPDATE tenants SET config_revision = config_revision + 1 WHERE id = $1', [tenantId])
    await emitRevisionAfterUpdate(inner, 'config', invalidateCache)
  }

  async function bumpKbRevision(inner: Db = db): Promise<void> {
    await inner.run('UPDATE tenants SET kb_revision = kb_revision + 1 WHERE id = $1', [tenantId])
    await emitRevisionAfterUpdate(inner, 'kb', invalidateTenantCache)
  }

  async function bumpConfigAndKbRevision(inner: Db = db): Promise<void> {
    await inner.run('UPDATE tenants SET config_revision = config_revision + 1, kb_revision = kb_revision + 1 WHERE id = $1', [tenantId])
    await emitRevisionAfterUpdate(inner, 'both', invalidateCache)
  }

  async function ensureTenant(name: string, options?: { passwordLoginEnabled?: boolean }): Promise<void> {
    await db.transaction(async (tx) => {
      const existing = await tx.get<{ id: string; name: string }>('SELECT id, name FROM tenants WHERE id = $1', [tenantId])
      if (existing === undefined) {
        await tx.run(
          'INSERT INTO tenants (id, name, config_revision, password_login_enabled, created_at) VALUES ($1, $2, 1, $3, $4)',
          [tenantId, name, options?.passwordLoginEnabled === true ? 1 : 0, Date.now()],
        )
      } else if (existing.name === 'My Organisation' && name !== 'My Organisation') {
        await tx.run('UPDATE tenants SET name = $1 WHERE id = $2', [name, tenantId])
      }
      const key = await tx.get('SELECT key_id FROM org_keys WHERE tenant_id = $1 AND active = 1', [tenantId])
      if (key === undefined) {
        const generated = generateOrganizationKey()
        await tx.run('INSERT INTO org_keys (tenant_id, key_id, public_key, private_key_sealed, active, created_at) VALUES ($1, $2, $3, $4, 1, $5)',
          [tenantId, generated.record.keyId, generated.record.publicKey, sealer.seal(generated.privateKeyPem), Date.now()])
      }
    })
    invalidateCache()
  }

  async function updateTenant(patch: {
    name?: unknown
    allowPersonal?: unknown
    branding?: { appName?: unknown; workbenchTitle?: unknown; logoSvg?: unknown }
    pluginRegistry?: unknown
    pluginFallbackRegistries?: unknown
    clientUpdatePolicy?: { mode?: unknown; autoCheck?: unknown; force?: unknown; minVersion?: unknown }
    clientDownloadPortal?: {
      enabled?: unknown
      showJoinAddress?: unknown
      maxConcurrent?: unknown
      rateLimitMbPerSec?: unknown
      totalRateLimitMbPerSec?: unknown
    }
    maxDevicesPerUser?: unknown
    deviceLimitPolicy?: unknown
    idleTimeoutEnabled?: unknown
    idleTimeoutMinutes?: unknown
    passwordLoginEnabled?: unknown
    passwordLoginMode?: unknown
    kbSpaceManagerCrossDept?: unknown
    kbMaxSpacesPerCreator?: unknown
    threeAdminMode?: unknown
  }, options?: { convertUserRole?: { userId: string; role: Role } }): Promise<TenantRecord> {
    const updates: string[] = []
    const params: Param[] = []
    if (patch.name !== undefined) {
      const name = typeof patch.name === 'string' ? patch.name.trim() : ''
      if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_organization_name')
      params.push(name)
      updates.push('name = $' + String(params.length))
    }
    if (patch.allowPersonal !== undefined) {
      if (typeof patch.allowPersonal !== 'boolean') throw new HttpError(400, 'invalid_allow_personal')
      params.push(patch.allowPersonal ? 1 : 0)
      updates.push('allow_personal = $' + String(params.length))
    }
    if (patch.branding !== undefined) {
      if (patch.branding.appName !== undefined) {
        if (patch.branding.appName !== null && typeof patch.branding.appName !== 'string') throw new HttpError(400, 'invalid_branding_app_name')
        const value = typeof patch.branding.appName === 'string' ? patch.branding.appName.trim() : ''
        if (value.length > 60) throw new HttpError(400, 'invalid_branding_app_name')
        params.push(value === '' ? null : value)
        updates.push('brand_name = $' + String(params.length))
      }
      if (patch.branding.workbenchTitle !== undefined) {
        if (patch.branding.workbenchTitle !== null && typeof patch.branding.workbenchTitle !== 'string') throw new HttpError(400, 'invalid_branding_workbench_title')
        const value = typeof patch.branding.workbenchTitle === 'string' ? patch.branding.workbenchTitle.trim() : ''
        if (value.length > 40) throw new HttpError(400, 'invalid_branding_workbench_title')
        params.push(value === '' ? null : value)
        updates.push('workbench_title = $' + String(params.length))
      }
      if (patch.branding.logoSvg !== undefined) {
        if (patch.branding.logoSvg === null || (typeof patch.branding.logoSvg === 'string' && patch.branding.logoSvg.trim() === '')) {
          params.push(null)
        } else {
          try {
            params.push(validateSafeLogoSvg(patch.branding.logoSvg, 'branding.logoSvg'))
          } catch (error) {
            throw new HttpError(400, 'invalid_branding_logo', error instanceof Error ? error.message : 'invalid SVG logo')
          }
        }
        updates.push('brand_logo_svg = $' + String(params.length))
      }
    }
    if (patch.pluginRegistry !== undefined) {
      if (patch.pluginRegistry === null || (typeof patch.pluginRegistry === 'string' && patch.pluginRegistry.trim() === '')) {
        params.push(null)
      } else {
        params.push(normalizeRegistryUrl(patch.pluginRegistry, 'invalid_registry'))
      }
      updates.push('plugin_registry = $' + String(params.length))
    }
    if (patch.pluginFallbackRegistries !== undefined) {
      if (patch.pluginFallbackRegistries === null) {
        params.push(null)
      } else {
        if (!Array.isArray(patch.pluginFallbackRegistries) || patch.pluginFallbackRegistries.length > 10) {
          throw new HttpError(400, 'invalid_fallback_registries')
        }
        const normalized: string[] = []
        for (const item of patch.pluginFallbackRegistries) {
          const url = normalizeRegistryUrl(item, 'invalid_fallback_registries')
          if (!normalized.includes(url)) normalized.push(url)
        }
        params.push(JSON.stringify(normalized))
      }
      updates.push('plugin_fallback_registries = $' + String(params.length))
    }
    if (patch.clientUpdatePolicy !== undefined) {
      if (patch.clientUpdatePolicy.mode !== undefined) {
        if (typeof patch.clientUpdatePolicy.mode !== 'string' || !(CLIENT_UPDATE_MODES as readonly string[]).includes(patch.clientUpdatePolicy.mode)) {
          throw new HttpError(400, 'invalid_client_update_mode')
        }
        params.push(patch.clientUpdatePolicy.mode)
        updates.push('client_update_mode = $' + String(params.length))
      }
      if (patch.clientUpdatePolicy.autoCheck !== undefined) {
        if (patch.clientUpdatePolicy.autoCheck === null) {
          params.push(null)
        } else if (typeof patch.clientUpdatePolicy.autoCheck === 'boolean') {
          params.push(patch.clientUpdatePolicy.autoCheck ? 1 : 0)
        } else {
          throw new HttpError(400, 'invalid_client_update_auto_check')
        }
        updates.push('client_update_auto_check = $' + String(params.length))
      }
      if (patch.clientUpdatePolicy.force !== undefined) {
        if (typeof patch.clientUpdatePolicy.force !== 'boolean') {
          throw new HttpError(400, 'invalid_client_update_force')
        }
        params.push(patch.clientUpdatePolicy.force ? 1 : 0)
        updates.push('client_update_force = $' + String(params.length))
      }
      if (patch.clientUpdatePolicy.minVersion !== undefined) {
        if (patch.clientUpdatePolicy.minVersion === null || (typeof patch.clientUpdatePolicy.minVersion === 'string' && patch.clientUpdatePolicy.minVersion.trim() === '')) {
          params.push(null)
        } else if (typeof patch.clientUpdatePolicy.minVersion === 'string') {
          const cleaned = patch.clientUpdatePolicy.minVersion.trim().replace(/^v/i, '')
          if (cleaned.length > 64 || !CLIENT_VERSION_RE.test(cleaned)) {
            throw new HttpError(400, 'invalid_client_update_min_version')
          }
          params.push(cleaned)
        } else {
          throw new HttpError(400, 'invalid_client_update_min_version')
        }
        updates.push('client_update_min_version = $' + String(params.length))
      }
    }
    if (patch.clientDownloadPortal !== undefined) {
      const portalPatch = patch.clientDownloadPortal
      if (portalPatch.enabled !== undefined) {
        if (typeof portalPatch.enabled !== 'boolean') throw new HttpError(400, 'invalid_client_download_portal_enabled')
        params.push(portalPatch.enabled ? 1 : 0)
        updates.push('client_download_portal_enabled = $' + String(params.length))
      }
      if (portalPatch.showJoinAddress !== undefined) {
        if (typeof portalPatch.showJoinAddress !== 'boolean') throw new HttpError(400, 'invalid_client_download_portal_show_join')
        params.push(portalPatch.showJoinAddress ? 1 : 0)
        updates.push('client_download_portal_show_join = $' + String(params.length))
      }
      if (portalPatch.maxConcurrent !== undefined) {
        if (portalPatch.maxConcurrent === null) {
          params.push(null)
        } else if (
          typeof portalPatch.maxConcurrent === 'number'
          && Number.isInteger(portalPatch.maxConcurrent)
          && portalPatch.maxConcurrent >= 0
          && portalPatch.maxConcurrent <= MAX_CLIENT_DOWNLOAD_CONCURRENT
        ) {
          params.push(portalPatch.maxConcurrent)
        } else {
          throw new HttpError(400, 'invalid_client_download_max_concurrent')
        }
        updates.push('client_download_max_concurrent = $' + String(params.length))
      }
      if (portalPatch.rateLimitMbPerSec !== undefined) {
        if (portalPatch.rateLimitMbPerSec === null) {
          params.push(null)
        } else if (
          typeof portalPatch.rateLimitMbPerSec === 'number'
          && Number.isInteger(portalPatch.rateLimitMbPerSec)
          && portalPatch.rateLimitMbPerSec >= 0
          && portalPatch.rateLimitMbPerSec <= MAX_CLIENT_DOWNLOAD_RATE_MBPS
        ) {
          params.push(portalPatch.rateLimitMbPerSec)
        } else {
          throw new HttpError(400, 'invalid_client_download_rate_limit')
        }
        updates.push('client_download_rate_limit_mbps = $' + String(params.length))
      }
      if (portalPatch.totalRateLimitMbPerSec !== undefined) {
        if (portalPatch.totalRateLimitMbPerSec === null) {
          params.push(null)
        } else if (
          typeof portalPatch.totalRateLimitMbPerSec === 'number'
          && Number.isInteger(portalPatch.totalRateLimitMbPerSec)
          && portalPatch.totalRateLimitMbPerSec >= 0
          && portalPatch.totalRateLimitMbPerSec <= MAX_CLIENT_DOWNLOAD_RATE_MBPS
        ) {
          params.push(portalPatch.totalRateLimitMbPerSec)
        } else {
          throw new HttpError(400, 'invalid_client_download_total_rate_limit')
        }
        updates.push('client_download_total_rate_limit_mbps = $' + String(params.length))
      }
    }
    if (patch.maxDevicesPerUser !== undefined) {
      if (typeof patch.maxDevicesPerUser !== 'number' || !Number.isInteger(patch.maxDevicesPerUser) || patch.maxDevicesPerUser < 0 || patch.maxDevicesPerUser > MAX_DEVICES_PER_USER_CAP) {
        throw new HttpError(400, 'invalid_max_devices_per_user')
      }
      params.push(patch.maxDevicesPerUser)
      updates.push('max_devices_per_user = $' + String(params.length))
    }
    if (patch.deviceLimitPolicy !== undefined) {
      if (typeof patch.deviceLimitPolicy !== 'string' || !(DEVICE_LIMIT_POLICIES as readonly string[]).includes(patch.deviceLimitPolicy)) {
        throw new HttpError(400, 'invalid_device_limit_policy')
      }
      params.push(patch.deviceLimitPolicy)
      updates.push('device_limit_policy = $' + String(params.length))
    }
    if (patch.idleTimeoutEnabled !== undefined) {
      if (typeof patch.idleTimeoutEnabled !== 'boolean') throw new HttpError(400, 'invalid_idle_timeout_enabled')
      params.push(patch.idleTimeoutEnabled ? 1 : 0)
      updates.push('idle_timeout_enabled = $' + String(params.length))
    }
    if (patch.idleTimeoutMinutes !== undefined) {
      if (typeof patch.idleTimeoutMinutes !== 'number' || !Number.isInteger(patch.idleTimeoutMinutes)
        || patch.idleTimeoutMinutes < MIN_IDLE_TIMEOUT_MINUTES || patch.idleTimeoutMinutes > MAX_IDLE_TIMEOUT_MINUTES) {
        throw new HttpError(400, 'invalid_idle_timeout_minutes')
      }
      params.push(patch.idleTimeoutMinutes)
      updates.push('idle_timeout_minutes = $' + String(params.length))
    }
    if (patch.passwordLoginMode !== undefined) {
      if (typeof patch.passwordLoginMode !== 'string' || !(PASSWORD_LOGIN_MODES as readonly string[]).includes(patch.passwordLoginMode)) {
        throw new HttpError(400, 'invalid_password_login_mode')
      }
      const mode = patch.passwordLoginMode as PasswordLoginMode
      params.push(mode === 'all' ? 1 : 0)
      updates.push('password_login_enabled = $' + String(params.length))
      params.push(mode === 'admins_only' ? 1 : 0)
      updates.push('admin_password_login_enabled = $' + String(params.length))
    } else if (patch.passwordLoginEnabled !== undefined) {
      if (typeof patch.passwordLoginEnabled !== 'boolean') throw new HttpError(400, 'invalid_password_login_enabled')
      params.push(patch.passwordLoginEnabled ? 1 : 0)
      updates.push('password_login_enabled = $' + String(params.length))
      params.push(0)
      updates.push('admin_password_login_enabled = $' + String(params.length))
    }
    if (patch.kbSpaceManagerCrossDept !== undefined) {
      if (typeof patch.kbSpaceManagerCrossDept !== 'boolean') throw new HttpError(400, 'invalid_kb_cross_dept_policy')
      params.push(patch.kbSpaceManagerCrossDept ? 1 : 0)
      updates.push('kb_space_manager_cross_dept = $' + String(params.length))
    }
    if (patch.kbMaxSpacesPerCreator !== undefined) {
      if (typeof patch.kbMaxSpacesPerCreator !== 'number' || !Number.isInteger(patch.kbMaxSpacesPerCreator) || patch.kbMaxSpacesPerCreator < 0 || patch.kbMaxSpacesPerCreator > 200) {
        throw new HttpError(400, 'invalid_kb_max_spaces_per_creator')
      }
      params.push(patch.kbMaxSpacesPerCreator)
      updates.push('kb_max_spaces_per_creator = $' + String(params.length))
    }
    if (patch.threeAdminMode !== undefined) {
      if (typeof patch.threeAdminMode !== 'boolean') throw new HttpError(400, 'invalid_three_admin_mode')
      params.push(patch.threeAdminMode ? 1 : 0)
      updates.push('three_admin_mode = $' + String(params.length))
    }
    const result = await retryTransaction(db, async (tx) => {
      if (options?.convertUserRole !== undefined) {
        await tx.run(
          'UPDATE users SET role = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4',
          [options.convertUserRole.role, Date.now(), tenantId, options.convertUserRole.userId],
        )
      }
      if (updates.length > 0) {
        const txParams = [...params, tenantId]
        await tx.run('UPDATE tenants SET ' + updates.join(', ') + ', config_revision = config_revision + 1 WHERE id = $' + String(txParams.length), txParams)
        await emitRevisionAfterUpdate(tx, 'config', invalidateCache)
      }
      const updated = await tx.get<TenantRecord>(
        'SELECT ' + TENANT_COLUMNS + ' FROM tenants WHERE id = $1',
        [tenantId],
      )
      if (updated === undefined) throw new Error('tenant missing')
      return normalizeTenant(updated)
    })
    invalidateCache()
    return result
  }

  async function updateTenantName(rawName: unknown): Promise<TenantRecord> {
    if (rawName === undefined) throw new HttpError(400, 'invalid_organization_name')
    return updateTenant({ name: rawName })
  }

  async function tenant(options?: { fresh?: boolean }): Promise<TenantRecord> {
    const now = Date.now()
    if (options?.fresh !== true && tenantCache !== undefined && now - tenantCache.at < CACHE_TTL_MS) return tenantCache.value
    const fetchedTenantVersion = tenantVersion
    const prev = lastObservedTenant
    const row = await db.get<TenantRecord>('SELECT ' + TENANT_COLUMNS + ' FROM tenants WHERE id = $1', [tenantId])
    if (row === undefined) throw new Error('tenant missing')
    const normalized = normalizeTenant(row)
    if (tenantVersion === fetchedTenantVersion) { if (prev !== undefined && (prev.config_revision !== normalized.config_revision || prev.three_admin_mode !== normalized.three_admin_mode)) invalidateCache(); lastObservedTenant = { config_revision: normalized.config_revision, three_admin_mode: normalized.three_admin_mode }; tenantCache = { at: now, value: normalized } }
    return normalized
  }

  async function signingKey(): Promise<{ record: PublicKeyRecord; privateKeyPem: string; privateKey: KeyObject }> {
    const now = Date.now()
    if (signingKeyCache !== undefined && now - signingKeyCache.at < SIGNING_KEY_CACHE_TTL_MS) return signingKeyCache.value
    const fetchedVersion = version
    const row = await db.get<{ key_id: string; public_key: string; private_key_sealed: string }>(
      'SELECT key_id, public_key, private_key_sealed FROM org_keys WHERE tenant_id = $1 AND active = 1', [tenantId])
    if (row === undefined) throw new Error('organisation key missing')
    const privateKeyPem = sealer.open(row.private_key_sealed)
    const value = { record: { keyId: row.key_id, publicKey: row.public_key }, privateKeyPem, privateKey: createPrivateKey(privateKeyPem) }
    if (version === fetchedVersion) signingKeyCache = { at: now, value }
    return value
  }

  async function publicKeys(): Promise<PublicKeyRecord[]> {
    // Every key that ever signed stays pinnable until IT removes it from enrollment files.
    return (await db.all<{ key_id: string; public_key: string }>('SELECT key_id, public_key FROM org_keys WHERE tenant_id = $1 ORDER BY created_at', [tenantId]))
      .map(row => ({ keyId: row.key_id, publicKey: row.public_key }))
  }

  // ---- people and departments ----

  async function users(options?: { accountKind?: AccountKind | 'all' }): Promise<User[]> {
    const kind = options?.accountKind ?? 'human'
    if (kind === 'all') {
      return (await db.all<UserRow>('SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 ORDER BY name', [tenantId])).map(toUser)
    }
    return (await db.all<UserRow>('SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND account_kind = $2 ORDER BY name', [tenantId, kind])).map(toUser)
  }

  async function usersPaged(options: {
    limit: number
    offset: number
    status?: string
    departmentId?: string
    q?: string
    accountKind?: AccountKind | 'all'
  }): Promise<{ items: User[]; total: number; hasMore: boolean }> {
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(Math.floor(options.limit), 200)) : 100
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset)) : 0
    const kind = options.accountKind ?? 'human'
    const params: Param[] = [tenantId]
    let whereSql = 'tenant_id = $1'
    if (kind !== 'all') {
      params.push(kind)
      whereSql += ' AND account_kind = $' + String(params.length)
    }
    if (options.status === 'active' || options.status === 'disabled') {
      params.push(options.status)
      whereSql += ' AND status = $' + String(params.length)
    }
    if (options.departmentId !== undefined && options.departmentId !== '') {
      params.push(options.departmentId)
      whereSql += ' AND department_id = $' + String(params.length)
    }
    if (options.q !== undefined && options.q !== '') {
      const escaped = escapeLike(options.q.toLowerCase())
      params.push('%' + escaped + '%')
      const p = '$' + String(params.length)
      whereSql += ` AND (LOWER(name) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(email, '')) LIKE ${p} ESCAPE '!')`
    }
    const [countRow, rows] = await Promise.all([
      db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE ${whereSql}`, params),
      db.all<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE ${whereSql} ORDER BY name ASC, id ASC LIMIT ${String(limit)} OFFSET ${String(offset)}`, params),
    ])
    const total = Number(countRow?.n ?? 0)
    const items = rows.map(toUser)
    return { items, total, hasMore: offset + items.length < total }
  }

  async function usersByIds(ids: readonly string[]): Promise<User[]> {
    if (ids.length === 0) return []
    const unique = [...new Set(ids)]
    const id = unique[0]
    if (unique.length === 1 && id !== undefined) {
      const found = await user(id)
      return found === undefined ? [] : [found]
    }
    const out: User[] = []
    const BATCH_SIZE = 500
    for (let offset = 0; offset < unique.length; offset += BATCH_SIZE) {
      const slice = unique.slice(offset, offset + BATCH_SIZE)
      const params: Param[] = [tenantId, ...slice]
      const rows = await db.all<UserRow>(
        'SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id IN (' + slice.map((_, index) => '$' + String(index + 2)).join(', ') + ')',
        params,
      )
      for (const row of rows) out.push(toUser(row))
    }
    return out
  }

  async function disableThreeAdminMode(): Promise<boolean> {
    const changed = await retryTransaction(db, async tx => {
      await lockAuditChain(tx, tenantId)
      const tenantRow = await tx.get<{ three_admin_mode: number }>('SELECT three_admin_mode FROM tenants WHERE id = $1', [tenantId])
      if (Number(tenantRow?.three_admin_mode ?? 0) === 0) return false
      await tx.run('UPDATE tenants SET three_admin_mode = 0 WHERE id = $1', [tenantId])
      await bumpRevision(tx)
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'system',
        action: 'organization.three_admin_updated',
        target: tenantId,
        detail: { threeAdminMode: false, source: 'cli' },
      })
      return true
    }, { isolation: 'read_committed' })
    invalidateCache()
    return changed
  }

  async function recoverAdmin(id: string, targetRole?: 'admin' | 'sysadmin' | 'secadmin'): Promise<Role> {
    const granted = await retryTransaction(db, async tx => {
      await lockAuditChain(tx, tenantId)
      const tenantRow = await tx.get<{ three_admin_mode: number }>('SELECT three_admin_mode FROM tenants WHERE id = $1', [tenantId])
      const three = Number(tenantRow?.three_admin_mode ?? 0) !== 0
      if (three) {
        if (targetRole === 'admin') {
          throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
        }
        const roleToGrant: Role = targetRole === 'secadmin' ? 'secadmin' : 'sysadmin'
        const activeRole = await tx.get<{ id: string }>("SELECT id FROM users WHERE tenant_id = $1 AND role = $2 AND status = 'active' AND account_kind = 'human' LIMIT 1", [tenantId, roleToGrant])
        if (activeRole !== undefined) {
          throw new HttpError(409, 'active_admin_exists', 'An active administrator for role ' + roleToGrant + ' can restore access from the console.')
        }
        const candidate = await tx.get<{ id: string; role: Role; status: string }>("SELECT id, role, status FROM users WHERE tenant_id = $1 AND id = $2 AND account_kind = 'human'", [tenantId, id])
        if (candidate === undefined || candidate.status !== 'active') {
          throw new HttpError(404, 'active_member_not_found', 'Choose an active member of this organisation.')
        }
        if ((candidate.role === 'sysadmin' || candidate.role === 'secadmin' || candidate.role === 'auditor') && candidate.role !== roleToGrant) {
          throw new HttpError(409, 'cannot_overwrite_split_role', 'Choose a member who does not already hold another separation-of-duties role.')
        }
        const changed = await tx.run("UPDATE users SET role = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'active' AND account_kind = 'human'", [roleToGrant, Date.now(), tenantId, id])
        if (changed !== 1) throw new HttpError(404, 'active_member_not_found', 'Choose an active member of this organisation.')
        await appendAuditInTransaction(tx, tenantId, { actorType: 'system', action: 'user.admin-recovered', target: id, detail: { role: roleToGrant, threeAdminMode: true } })
        return roleToGrant
      }
      if (targetRole !== undefined && targetRole !== 'admin') {
        throw new HttpError(400, 'split_role_requires_three_admin_mode', 'Recovering sysadmin or secadmin is only supported when three-admin separation mode is enabled.')
      }
      const roleToGrant: Role = 'admin'
      const active = await tx.get("SELECT id FROM users WHERE tenant_id = $1 AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND account_kind = 'human' LIMIT 1", [tenantId])
      if (active !== undefined) throw new HttpError(409, 'active_admin_exists', 'An active administrator can restore access from the console.')
      const changed = await tx.run("UPDATE users SET role = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'active' AND account_kind = 'human'", [roleToGrant, Date.now(), tenantId, id])
      if (changed !== 1) throw new HttpError(404, 'active_member_not_found', 'Choose an active member of this organisation.')
      await appendAuditInTransaction(tx, tenantId, { actorType: 'system', action: 'user.admin-recovered', target: id, detail: { role: roleToGrant, threeAdminMode: false } })
      return roleToGrant
    }, { isolation: 'read_committed' })
    invalidateCache()
    return granted
  }

  async function user(id: string): Promise<User | undefined> {
    const row = await db.get<UserRow>('SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return row === undefined ? undefined : toUser(row)
  }

  async function userByEmail(email: string): Promise<User | undefined> {
    const row = await db.get<UserRow>("SELECT " + USER_COLUMNS + " FROM users WHERE tenant_id = $1 AND email = $2 AND account_kind = 'human'", [tenantId, email.toLowerCase()])
    return row === undefined ? undefined : toUser(row)
  }

  async function userAuthRecord(id: string): Promise<UserAuthRecord | undefined> {
    const row = await db.get<UserRow & { failed_login_attempts: number }>('SELECT ' + USER_COLUMNS + ', failed_login_attempts FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (row === undefined) return undefined
    return {
      user: toUser(row),
      password_hash: row.password_hash ?? null,
      must_change_password: Number(row.must_change_password ?? 0),
      failed_login_attempts: Number(row.failed_login_attempts ?? 0),
      locked_until: row.locked_until === null || row.locked_until === undefined ? null : Number(row.locked_until),
    }
  }

  async function userAuthRecordByEmail(email: string): Promise<UserAuthRecord | undefined> {
    const row = await db.get<UserRow & { failed_login_attempts: number }>("SELECT " + USER_COLUMNS + ", failed_login_attempts FROM users WHERE tenant_id = $1 AND email = $2 AND account_kind = 'human'", [tenantId, email.toLowerCase()])
    if (row === undefined) return undefined
    return {
      user: toUser(row),
      password_hash: row.password_hash ?? null,
      must_change_password: Number(row.must_change_password ?? 0),
      failed_login_attempts: Number(row.failed_login_attempts ?? 0),
      locked_until: row.locked_until === null || row.locked_until === undefined ? null : Number(row.locked_until),
    }
  }

  async function setUserPassword(userId: string, passwordHash: string, mustChangePassword: boolean): Promise<void> {
    const now = Date.now()
    const updated = await db.run(
      "UPDATE users SET password_hash = $1, password_updated_at = $2, must_change_password = $3, failed_login_attempts = 0, locked_until = NULL, updated_at = $2 WHERE tenant_id = $4 AND id = $5 AND account_kind = 'human'",
      [passwordHash, now, mustChangePassword ? 1 : 0, tenantId, userId],
    )
    if (updated === 0) throw new HttpError(404, 'user_not_found')
  }

  async function clearUserPassword(userId: string): Promise<void> {
    const now = Date.now()
    const updated = await db.run(
      "UPDATE users SET password_hash = NULL, password_updated_at = NULL, must_change_password = 0, failed_login_attempts = 0, locked_until = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND account_kind = 'human'",
      [now, tenantId, userId],
    )
    if (updated === 0) throw new HttpError(404, 'user_not_found')
  }

  async function recordPasswordFailure(userId: string, now: number): Promise<{ attempts: number; lockedUntil: number | null; newlyLocked: boolean }> {
    return retryTransaction(db, async (tx) => {
      const lockUntil = now + LOCKOUT_DURATION_MS
      const changed = await tx.run(
        `UPDATE users
         SET failed_login_attempts = CASE
               WHEN locked_until IS NOT NULL AND locked_until <= $1 THEN 1
               ELSE failed_login_attempts + 1
             END,
             locked_until = CASE
               WHEN (CASE WHEN locked_until IS NOT NULL AND locked_until <= $1 THEN 1 ELSE failed_login_attempts + 1 END) >= $2 THEN CAST($3 AS BIGINT)
               ELSE NULL
             END
         WHERE tenant_id = $4 AND id = $5 AND (locked_until IS NULL OR locked_until <= $1)`,
        [now, MAX_FAILED_LOGIN_ATTEMPTS, lockUntil, tenantId, userId],
      )
      const row = await tx.get<{ failed_login_attempts: number; locked_until: number | null }>(
        'SELECT failed_login_attempts, locked_until FROM users WHERE tenant_id = $1 AND id = $2',
        [tenantId, userId],
      )
      if (row === undefined) return { attempts: 0, lockedUntil: null, newlyLocked: false }
      const lockedUntil = row.locked_until === null || row.locked_until === undefined ? null : Number(row.locked_until)
      return {
        attempts: Number(row.failed_login_attempts ?? 0),
        lockedUntil,
        newlyLocked: changed === 1 && lockedUntil !== null,
      }
    }, { isolation: 'read_committed' })
  }

  async function clearPasswordFailuresIfUnlocked(userId: string, now: number): Promise<{ ok: boolean; lockedUntil: number | null }> {
    const changed = await db.run(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE tenant_id = $1 AND id = $2 AND (locked_until IS NULL OR locked_until <= $3)',
      [tenantId, userId, now],
    )
    if (changed === 1) return { ok: true, lockedUntil: null }
    const row = await db.get<{ locked_until: number | null }>(
      'SELECT locked_until FROM users WHERE tenant_id = $1 AND id = $2',
      [tenantId, userId],
    )
    const lockedUntil = row?.locked_until === null || row?.locked_until === undefined ? null : Number(row.locked_until)
    if (lockedUntil !== null && lockedUntil > now) return { ok: false, lockedUntil }
    return { ok: true, lockedUntil: null }
  }

  async function unlockUser(userId: string): Promise<void> {
    const updated = await db.run("UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE tenant_id = $1 AND id = $2 AND account_kind = 'human'", [tenantId, userId])
    if (updated === 0) throw new HttpError(404, 'user_not_found')
  }

  async function userByIdentity(provider: string, subject: string): Promise<User | undefined> {
    const link = await db.get<{ user_id: string }>('SELECT user_id FROM external_identities WHERE tenant_id = $1 AND provider = $2 AND subject = $3', [tenantId, provider, subject])
    return link === undefined ? undefined : user(link.user_id)
  }

  function escapeLike(value: string): string {
    return value.replace(/[!%_]/g, char => '!' + char)
  }

  async function writeUserAttributesRows(tx: Db, userId: string, attributes: Record<string, string>): Promise<void> {
    await tx.run('DELETE FROM user_attributes WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    const entries = Object.entries(attributes)
    if (entries.length === 0) return
    const valuesSql: string[] = []
    const params: Param[] = []
    for (const [key, value] of entries) {
      const offset = params.length
      params.push(tenantId, userId, key, value)
      valuesSql.push(`($${String(offset + 1)}, $${String(offset + 2)}, $${String(offset + 3)}, $${String(offset + 4)})`)
    }
    await tx.run(
      'INSERT INTO user_attributes (tenant_id, user_id, attr_key, attr_value) VALUES ' + valuesSql.join(', '),
      params,
    )
  }

  let userAttributesBackfillDone = false
  let userAttributesBackfillPromise: Promise<void> | undefined

  async function ensureUserAttributesIndexed(): Promise<void> {
    if (userAttributesBackfillDone) return
    if (userAttributesBackfillPromise !== undefined) return userAttributesBackfillPromise
    userAttributesBackfillPromise = (async () => {
      const BATCH_SIZE = 500
      const INSERT_CHUNK_ROWS = 200
      let lastId = ''
      for (;;) {
        const rows = await db.all<{ id: string }>(
          "SELECT u.id FROM users u WHERE u.tenant_id = $1 AND u.attributes <> '{}' AND u.id > $2"
            + ' AND NOT EXISTS (SELECT 1 FROM user_attributes ua WHERE ua.tenant_id = u.tenant_id AND ua.user_id = u.id)'
            + ' ORDER BY u.id ASC LIMIT ' + String(BATCH_SIZE),
          [tenantId, lastId],
        )
        if (rows.length === 0) break
        const ids = rows.map(row => row.id)
        const idPlaceholders = ids.map((_, idx) => '$' + String(idx + 2)).join(', ')
        await retryTransaction(db, async (tx) => {
          const latestRows = await tx.all<{ id: string; attributes: string | null }>(
            `SELECT u.id, u.attributes FROM users u WHERE u.tenant_id = $1 AND u.id IN (${idPlaceholders})`
              + ' AND NOT EXISTS (SELECT 1 FROM user_attributes ua WHERE ua.tenant_id = u.tenant_id AND ua.user_id = u.id)',
            [tenantId, ...ids],
          )
          const pending: Array<[string, string, string]> = []
          for (const latest of latestRows) {
            const parsed = parseStoredAttributes(latest.attributes)
            for (const [key, value] of Object.entries(parsed)) {
              pending.push([latest.id, key, value])
            }
          }
          for (let offset = 0; offset < pending.length; offset += INSERT_CHUNK_ROWS) {
            const chunk = pending.slice(offset, offset + INSERT_CHUNK_ROWS)
            const valuesSql: string[] = []
            const params: Param[] = []
            for (const [userId, key, value] of chunk) {
              const base = params.length
              params.push(tenantId, userId, key, value)
              valuesSql.push(`($${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)}, $${String(base + 4)})`)
            }
            await tx.run(
              'INSERT INTO user_attributes (tenant_id, user_id, attr_key, attr_value) VALUES '
                + valuesSql.join(', ')
                + ' ON CONFLICT (tenant_id, user_id, attr_key) DO NOTHING',
              params,
            )
          }
        }, { isolation: 'read_committed' })
        lastId = (rows.at(-1) as { id: string }).id
        if (rows.length < BATCH_SIZE) break
      }
      userAttributesBackfillDone = true
    })().finally(() => {
      userAttributesBackfillPromise = undefined
    })
    return userAttributesBackfillPromise
  }

  async function userByAttribute(key: string, value: string): Promise<{ match?: User; ambiguous: boolean }> {
    await ensureUserAttributesIndexed()
    const indexedRows = await db.all<UserRow>(
      'SELECT ' + USER_COLUMNS.split(', ').map(c => 'u.' + c).join(', ')
        + ' FROM user_attributes ua JOIN users u ON u.tenant_id = ua.tenant_id AND u.id = ua.user_id'
        + " WHERE ua.tenant_id = $1 AND ua.attr_key = $2 AND ua.attr_value = $3 AND u.account_kind = 'human' LIMIT 2",
      [tenantId, key, value],
    )
    if (indexedRows.length === 0) return { ambiguous: false }
    if (indexedRows.length > 1) return { ambiguous: true }
    return { match: toUser(indexedRows[0] as UserRow), ambiguous: false }
  }

  async function hasIdentity(userId: string, provider: string): Promise<boolean> {
    return (await db.get('SELECT 1 AS ok FROM external_identities WHERE tenant_id = $1 AND user_id = $2 AND provider = $3 LIMIT 1', [tenantId, userId, provider])) !== undefined
  }

  async function hasAnyIdentity(userId: string): Promise<boolean> {
    return (await db.get('SELECT 1 AS ok FROM external_identities WHERE tenant_id = $1 AND user_id = $2 LIMIT 1', [tenantId, userId])) !== undefined
  }

  async function attributeKeys(): Promise<string[]> {
    const now = Date.now()
    if (attributeKeysCache !== undefined && now - attributeKeysCache.at < CACHE_TTL_MS) return attributeKeysCache.value
    const fetchedAttrVersion = attributeKeysVersion
    const rows = await db.all<{ attributes: string | null }>("SELECT attributes FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND attributes <> '{}'", [tenantId])
    const keys = new Set<string>()
    for (const row of rows) {
      for (const key of Object.keys(parseStoredAttributes(row.attributes))) keys.add(key)
    }
    const sorted = [...keys].sort()
    if (attributeKeysVersion === fetchedAttrVersion) attributeKeysCache = { at: now, value: sorted }
    return sorted
  }

  async function linkIdentity(userId: string, provider: string, subject: string): Promise<void> {
    await db.run(
      'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, provider, subject) DO NOTHING',
      [tenantId, provider, subject, userId, Date.now()],
    )
  }

  async function createUser(input: {
    name: string
    email?: string | null
    role?: Role
    departmentId?: string | null
    attributes?: Record<string, string>
    password?: { hash: string; mustChangePassword: boolean }
    canCreateKbSpace?: boolean
    bumpRevision?: boolean
  }): Promise<User> {
    const id = newId('usr')
    const now = Date.now()
    const attributes = input.attributes === undefined ? {} : normalizeUserAttributes(input.attributes)
    await db.transaction(async (tx) => {
      await tx.run(
        "INSERT INTO users (id, tenant_id, name, email, role, status, department_id, attributes, password_hash, password_updated_at, must_change_password, can_create_kb_space, account_kind, owner_user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'human', NULL, $13, $13)",
        [
          id, tenantId, input.name, input.email?.toLowerCase() ?? null, input.role ?? 'member', 'active', input.departmentId ?? null,
          JSON.stringify(attributes), input.password?.hash ?? null, input.password !== undefined ? now : null,
          input.password?.mustChangePassword === true ? 1 : 0, input.canCreateKbSpace === true ? 1 : 0, now,
        ],
      )
      await writeUserAttributesRows(tx, id, attributes)
    })
    if (input.attributes !== undefined) invalidateAttributeKeysCache()
    if (input.bumpRevision !== false) await bumpRevision()
    return (await user(id)) as User
  }

  async function listServiceAccounts(): Promise<User[]> {
    return (await db.all<UserRow>(
      'SELECT ' + USER_COLUMNS + " FROM users WHERE tenant_id = $1 AND account_kind = 'service' ORDER BY name ASC, id ASC",
      [tenantId],
    )).map(toUser)
  }

  async function listServiceAccountsByOwner(ownerUserId: string): Promise<User[]> {
    return (await db.all<UserRow>(
      'SELECT ' + USER_COLUMNS + " FROM users WHERE tenant_id = $1 AND account_kind = 'service' AND owner_user_id = $2 ORDER BY name ASC, id ASC",
      [tenantId, ownerUserId],
    )).map(toUser)
  }

  async function assertActiveHumanOwner(tx: Db, ownerUserId: string): Promise<void> {
    const owner = await tx.get<{ id: string; status: string; account_kind: string; role: string }>(
      'SELECT id, status, account_kind, role FROM users WHERE tenant_id = $1 AND id = $2',
      [tenantId, ownerUserId],
    )
    if (
      owner === undefined
      || owner.account_kind !== 'human'
      || owner.status !== 'active'
      || owner.role === 'secadmin'
      || owner.role === 'auditor'
    ) {
      throw new HttpError(400, 'invalid_owner_user', 'Service accounts must belong to an active non-secadmin, non-auditor human owner.')
    }
  }

  async function createServiceAccount(input: {
    name: string
    ownerUserId: string
    departmentId?: string | null
    attributes?: Record<string, string>
  }): Promise<User> {
    const id = newId('svc')
    const now = Date.now()
    const trimmedName = input.name.trim()
    if (trimmedName === '' || trimmedName.length > 120) {
      throw new HttpError(400, 'invalid_name', 'Service account name must be 1-120 characters.')
    }
    const attributes = input.attributes === undefined ? {} : normalizeUserAttributes(input.attributes)
    const normalizedDept = typeof input.departmentId === 'string' && input.departmentId.trim() !== '' ? input.departmentId.trim() : null
    await db.transaction(async (tx) => {
      await assertActiveHumanOwner(tx, input.ownerUserId)
      if (normalizedDept !== null) {
        const dep = await tx.get<{ id: string }>('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, normalizedDept])
        if (dep === undefined) throw new HttpError(404, 'department_not_found')
      }
      await tx.run(
        `INSERT INTO users (
          id, tenant_id, name, email, role, status, department_id, source, external_id,
          attributes, password_hash, password_updated_at, must_change_password, can_create_kb_space,
          account_kind, owner_user_id, created_at, updated_at
        ) VALUES ($1, $2, $3, NULL, 'member', 'active', $4, NULL, NULL, $5, NULL, NULL, 0, 0, 'service', $6, $7, $7)`,
        [id, tenantId, trimmedName, normalizedDept, JSON.stringify(attributes), input.ownerUserId, now],
      )
      await writeUserAttributesRows(tx, id, attributes)
    })
    await bumpRevision()
    return (await user(id)) as User
  }

  async function updateServiceAccount(
    id: string,
    patch: {
      name?: string
      departmentId?: string | null
      ownerUserId?: string
      status?: 'active' | 'disabled'
      attributes?: Record<string, string>
    },
  ): Promise<User> {
    await db.transaction(async (tx) => {
      const row = await tx.get<UserRow>(
        'SELECT ' + USER_COLUMNS + " FROM users WHERE tenant_id = $1 AND id = $2 AND account_kind = 'service'",
        [tenantId, id],
      )
      if (row === undefined) throw new HttpError(404, 'service_account_not_found')
      const current = toUser(row)
      if (patch.ownerUserId !== undefined) {
        await assertActiveHumanOwner(tx, patch.ownerUserId)
      }
      const normalizedPatchDept = patch.departmentId === undefined
        ? undefined
        : (typeof patch.departmentId === 'string' && patch.departmentId.trim() !== '' ? patch.departmentId.trim() : null)
      if (normalizedPatchDept !== undefined && normalizedPatchDept !== null) {
        const dep = await tx.get<{ id: string }>('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, normalizedPatchDept])
        if (dep === undefined) throw new HttpError(404, 'department_not_found')
      }
      const nextName = patch.name !== undefined ? patch.name.trim() : current.name
      if (nextName === '' || nextName.length > 120) {
        throw new HttpError(400, 'invalid_name', 'Service account name must be 1-120 characters.')
      }
      const nextStatus = patch.status ?? current.status
      const nextOwner = patch.ownerUserId ?? current.owner_user_id
      if (nextStatus === 'active' && (nextOwner === null || nextOwner === '')) {
        throw new HttpError(400, 'invalid_owner_user', 'Service accounts must belong to an active human owner.')
      }
      if (nextStatus === 'active' && patch.ownerUserId === undefined && nextOwner !== null) {
        await assertActiveHumanOwner(tx, nextOwner)
      }
      const nextDepartment = normalizedPatchDept === undefined ? current.department_id : normalizedPatchDept
      const nextAttributes = patch.attributes === undefined ? current.attributes : normalizeUserAttributes(patch.attributes)
      const disabledBy: User['disabled_by'] = patch.status === undefined ? current.disabled_by : patch.status === 'disabled' ? 'admin' : null
      await tx.run(
        `UPDATE users
         SET name = $1, email = NULL, role = 'member', status = $2, department_id = $3,
             source = NULL, external_id = NULL, disabled_by = $4, attributes = $5,
             password_hash = NULL, password_updated_at = NULL, must_change_password = 0,
             can_create_kb_space = 0, owner_user_id = $6, updated_at = $7
         WHERE tenant_id = $8 AND id = $9 AND account_kind = 'service'`,
        [nextName, nextStatus, nextDepartment, disabledBy, JSON.stringify(nextAttributes), nextOwner, Date.now(), tenantId, id],
      )
      if (patch.attributes !== undefined) {
        await writeUserAttributesRows(tx, id, nextAttributes)
      }
    })
    await bumpRevision()
    return (await user(id)) as User
  }

  async function pauseServiceAccountsByOwner(ownerUserId: string): Promise<string[]> {
    const owned = await listServiceAccountsByOwner(ownerUserId)
    const activeIds = owned.filter(svc => svc.status === 'active').map(svc => svc.id)
    if (activeIds.length === 0) return []
    const now = Date.now()
    for (const svcId of activeIds) {
      await db.run(
        "UPDATE users SET status = 'disabled', disabled_by = 'admin', updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND account_kind = 'service'",
        [now, tenantId, svcId],
      )
    }
    await bumpRevision()
    return activeIds
  }

  /**
   * An administrator's change. For someone an upstream directory manages, the
   * directory owns the name, email and department; role, status and extended
   * attributes stay editable here.
   */
  async function updateUser(
    id: string,
    patch: { role?: Role; status?: 'active' | 'disabled'; departmentId?: string | null; name?: string; email?: string; attributes?: Record<string, string>; canCreateKbSpace?: boolean },
    options?: { bumpRevision?: boolean },
  ): Promise<User> {
    await db.transaction(async (tx) => {
      const row = await tx.get<UserRow>('SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (row === undefined) throw new HttpError(404, 'user_not_found')
      const current = toUser(row)
      if (current.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use service-account endpoints to modify service accounts.')
      const nextEmail = patch.email?.trim().toLowerCase()
      if (current.source !== null && (
        (patch.name !== undefined && patch.name !== current.name)
        || (patch.departmentId !== undefined && patch.departmentId !== current.department_id)
        || (nextEmail !== undefined && nextEmail !== current.email)
      )) {
        throw new HttpError(409, 'managed_by_directory', 'Name, email and department come from the organisation directory.')
      }
      if (nextEmail !== undefined && nextEmail !== current.email) {
        const conflict = await tx.get<{ id: string }>('SELECT id FROM users WHERE tenant_id = $1 AND email = $2 AND id <> $3', [tenantId, nextEmail, id])
        if (conflict !== undefined) throw new HttpError(409, 'email_taken')
        // Evaluation sign-in binds provider 'dev' using the email address as subject.
        await tx.run("DELETE FROM external_identities WHERE tenant_id = $1 AND user_id = $2 AND provider = 'dev'", [tenantId, id])
      }
      if (patch.role === 'secadmin' || patch.role === 'auditor') {
        const activeSvc = await tx.get<{ id: string }>(
          "SELECT id FROM users WHERE tenant_id = $1 AND account_kind = 'service' AND owner_user_id = $2 AND status = 'active' LIMIT 1",
          [tenantId, id],
        )
        if (activeSvc !== undefined) {
          throw new HttpError(
            409,
            'owner_has_active_service_accounts',
            'Transfer ownership or disable active service accounts owned by this user before assigning the secadmin or auditor role.',
          )
        }
        const activeIm = await tx.get<{ id: string }>(
          'SELECT id FROM im_channel_bindings WHERE tenant_id = $1 AND target_user_id = $2 AND enabled = 1 LIMIT 1',
          [tenantId, id],
        )
        if (activeIm !== undefined) {
          throw new HttpError(
            409,
            'owner_has_active_im_bindings',
            'Disable active IM channel bindings for this user before assigning the secadmin or auditor role.',
          )
        }
      }
      const nextAttributes = patch.attributes === undefined ? current.attributes : normalizeUserAttributes(patch.attributes)
      const disabledBy: User['disabled_by'] = patch.status === undefined ? current.disabled_by : patch.status === 'disabled' ? 'admin' : null
      const nextCanCreateKbSpace = patch.canCreateKbSpace === undefined ? current.can_create_kb_space : patch.canCreateKbSpace
      await tx.run('UPDATE users SET name = $1, email = $2, role = $3, status = $4, department_id = $5, disabled_by = $6, attributes = $7, can_create_kb_space = $8, updated_at = $9 WHERE tenant_id = $10 AND id = $11', [
        patch.name ?? current.name, nextEmail ?? current.email, patch.role ?? current.role, patch.status ?? current.status,
        patch.departmentId === undefined ? current.department_id : patch.departmentId, disabledBy, JSON.stringify(nextAttributes),
        nextCanCreateKbSpace ? 1 : 0, Date.now(), tenantId, id,
      ])
      if (patch.attributes !== undefined) {
        await writeUserAttributesRows(tx, id, nextAttributes)
      }
    })
    if (patch.attributes !== undefined) invalidateAttributeKeysCache()
    if (options?.bumpRevision !== false) await bumpRevision()
    return (await user(id)) as User
  }

  /**
   * Refresh identity-synced attributes on sign-in without bumping desired-state
   * revision (attributes are consumed server-side, e.g. by the MCP proxy).
   */
  async function syncUserAttributes(userId: string, incoming: Record<string, string>, managedKeys: readonly string[] = []): Promise<string[]> {
    const normalizedIncoming = normalizeUserAttributes(incoming)
    let changedKeys: string[] = []
    await retryTransaction(db, async (tx) => {
      changedKeys = []
      const row = await tx.get<{ attributes: string | null }>('SELECT attributes FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, userId])
      if (row === undefined) return
      const current = parseStoredAttributes(row.attributes)
      const managed = new Set(managedKeys)
      const mergedEntries: Array<[string, string]> = []
      const seen = new Set<string>()
      const pushEntry = (key: string, value: string): void => {
        if (seen.has(key) || mergedEntries.length >= MAX_USER_ATTRIBUTES) return
        seen.add(key)
        mergedEntries.push([key, value])
      }
      // Priority 1: explicit claim-mapped (managed) keys present in incoming.
      for (const [key, value] of Object.entries(normalizedIncoming)) {
        if (managed.has(key)) pushEntry(key, value)
      }
      // Priority 2: existing non-managed (e.g. admin-set) attributes, updated if incoming carries them.
      for (const [key, value] of Object.entries(current)) {
        if (managed.has(key)) continue
        pushEntry(key, Object.hasOwn(normalizedIncoming, key) ? (normalizedIncoming[key] as string) : value)
      }
      // Priority 3: remaining newly captured incoming keys up to MAX_USER_ATTRIBUTES.
      for (const [key, value] of Object.entries(normalizedIncoming)) {
        pushEntry(key, value)
      }
      const next = Object.fromEntries(mergedEntries)
      const allKeys = new Set([...Object.keys(current), ...Object.keys(next)])
      const diff = [...allKeys].filter(key => current[key] !== next[key]).sort()
      if (diff.length === 0) return
      changedKeys = diff
      await tx.run('UPDATE users SET attributes = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4', [JSON.stringify(next), Date.now(), tenantId, userId])
      await writeUserAttributesRows(tx, userId, next)
    })
    if (changedKeys.length > 0) invalidateAttributeKeysCache()
    return changedKeys
  }

  async function departments(): Promise<Department[]> {
    const now = Date.now()
    if (departmentsCache !== undefined && now - departmentsCache.at < CACHE_TTL_MS) return departmentsCache.value
    const fetchedVersion = version
    const rows = await db.all<Department>('SELECT id, parent_id, name, external_id, source FROM departments WHERE tenant_id = $1 ORDER BY name', [tenantId])
    if (version === fetchedVersion) departmentsCache = { at: now, value: rows }
    return rows
  }

  async function createDepartment(name: string, parentId: string | null, externalId: string | null = null): Promise<Department> {
    if (parentId !== null && (await db.get('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, parentId])) === undefined) {
      throw new HttpError(400, 'parent_not_found')
    }
    const id = newId('dep')
    await db.run('INSERT INTO departments (id, tenant_id, parent_id, name, external_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [id, tenantId, parentId, name, externalId, Date.now()])
    invalidateCache()
    return { id, parent_id: parentId, name, external_id: externalId, source: null }
  }

  /** Resolve an existing department path like `Finance/Payables` without creating missing segments. */
  async function findDepartmentByPath(path: string): Promise<string | null> {
    const parts = path.split('/').map(part => part.trim()).filter(part => part !== '')
    if (parts.length === 0) return null
    let parent: string | null = null
    for (const part of parts) {
      const found: { id: string } | undefined = await db.get<{ id: string }>(
        parent === null
          ? 'SELECT id FROM departments WHERE tenant_id = $1 AND parent_id IS NULL AND name = $2'
          : 'SELECT id FROM departments WHERE tenant_id = $1 AND parent_id = $3 AND name = $2',
        parent === null ? [tenantId, part] : [tenantId, part, parent])
      if (found === undefined) return null
      parent = found.id
    }
    return parent
  }

  /** A department path like `Finance/Payables`, created as needed. */
  async function departmentByPath(path: string): Promise<string | null> {
    const parts = path.split('/').map(part => part.trim()).filter(part => part !== '')
    let parent: string | null = null
    for (const part of parts) {
      const found: { id: string } | undefined = await db.get<{ id: string }>(
        parent === null
          ? 'SELECT id FROM departments WHERE tenant_id = $1 AND parent_id IS NULL AND name = $2'
          : 'SELECT id FROM departments WHERE tenant_id = $1 AND parent_id = $3 AND name = $2',
        parent === null ? [tenantId, part] : [tenantId, part, parent])
      parent = found?.id ?? (await createDepartment(part, parent)).id
    }
    return parent
  }

  /** The department and its ancestors, nearest last. */
  async function departmentChain(departmentId: string | null): Promise<string[]> {
    const all = new Map((await departments()).map(dep => [dep.id, dep]))
    const chain: string[] = []
    let current = departmentId
    while (current !== null && all.has(current) && !chain.includes(current)) {
      chain.unshift(current)
      current = all.get(current)?.parent_id ?? null
    }
    return chain
  }

  /** Human-readable `/` separated department path for `departmentId`, or `null`. */
  async function departmentPath(departmentId: string | null): Promise<string | null> {
    if (departmentId === null) return null
    const all = new Map((await departments()).map(dep => [dep.id, dep]))
    const names: string[] = []
    const visited = new Set<string>()
    let current: string | null = departmentId
    while (current !== null && !visited.has(current)) {
      const dep = all.get(current)
      if (dep === undefined) break
      visited.add(current)
      names.unshift(dep.name)
      current = dep.parent_id
    }
    return names.length > 0 ? names.join('/') : null
  }

  // ---- profiles ----

  /** The list always carries the current spec: console list pages need every profile's content, and one join beats one request per profile. */
  async function profiles(options: { includeArchived?: boolean } = {}): Promise<Array<Profile & { spec: ProfileSpec }>> {
    const clause = options.includeArchived === true ? '' : ' AND p.archived_at IS NULL'
    const rows = await db.all<Profile & { spec: string }>(
      'SELECT p.id, p.name, p.description, p.current_version, p.updated_at, p.archived_at, v.spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1' + clause + ' ORDER BY p.name', [tenantId])
    return rows.map(({ spec, ...row }) => ({ ...row, spec: JSON.parse(spec) as ProfileSpec }))
  }

  function checkSpec(value: unknown): ProfileSpec {
    const result = validateProfileSpec(value)
    if (!result.ok) throw new HttpError(400, 'invalid_profile', result.path + ' ' + result.reason)
    return result.value
  }

  async function createProfile(input: { name: string; description?: string; spec: unknown }, actor: string): Promise<Profile> {
    const name = input.name.trim()
    if (name === '') throw new HttpError(400, 'invalid_name')
    const spec = checkSpec(input.spec)
    const id = newId('prf')
    const now = Date.now()
    await db.transaction(async (tx) => {
      const dup = await tx.get<{ id: string }>('SELECT id FROM profiles WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) AND archived_at IS NULL', [tenantId, name])
      if (dup !== undefined) throw new HttpError(409, 'profile_name_taken')
      await tx.run('INSERT INTO profiles (id, tenant_id, name, description, current_version, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, $5, $5)', [id, tenantId, name, input.description ?? null, now])
      await tx.run('INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, 1, $3, $4, $5, $6)', [tenantId, id, JSON.stringify(spec), 'created', actor, now])
    })
    await bumpRevision()
    return (await profile(id)) as Profile
  }

  async function profile(id: string): Promise<Profile | undefined> {
    return db.get<Profile>('SELECT id, name, description, current_version, updated_at, archived_at FROM profiles WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function profileVersions(id: string): Promise<Array<{ version: number; spec: ProfileSpec; note: string | null; created_by: string | null; created_at: number }>> {
    const rows = await db.all<{ version: number; spec: string; note: string | null; created_by: string | null; created_at: number }>(
      'SELECT version, spec, note, created_by, created_at FROM profile_versions WHERE tenant_id = $1 AND profile_id = $2 ORDER BY version DESC', [tenantId, id])
    return rows.map(row => ({ ...row, spec: JSON.parse(row.spec) as ProfileSpec }))
  }

  /** Every change is a new immutable version; rollback writes an old spec as the next version. */
  async function updateProfile(
    id: string, input: { spec: unknown; note?: string; name?: string; description?: string; baseVersion?: number }, actor: string,
    options: { restoreMcpCredentials?: boolean } = {},
  ): Promise<Profile> {
    await db.transaction(async (tx) => {
      const current = await tx.get<{ current_version: number; name: string; description: string | null; archived_at: number | null }>(
        'SELECT current_version, name, description, archived_at FROM profiles WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (current === undefined) throw new HttpError(404, 'profile_not_found')
      if (current.archived_at !== null) throw new HttpError(409, 'profile_archived', 'profile is archived')
      if (input.baseVersion !== undefined && input.baseVersion !== current.current_version) {
        throw new HttpError(409, 'profile_conflict', 'profile was modified by another administrator', { currentVersion: current.current_version })
      }
      const spec = checkSpec(input.spec)
      if (options.restoreMcpCredentials && spec.mcp?.some(hasMaskedMcpSecrets)) {
        const row = await tx.get<{ spec: string }>('SELECT spec FROM profile_versions WHERE tenant_id = $1 AND profile_id = $2 AND version = $3', [tenantId, id, current.current_version])
        const currentSpec = row === undefined ? undefined : JSON.parse(row.spec) as ProfileSpec
        const servers = new Map(currentSpec?.mcp?.map(server => [server.name, server]))
        for (const server of spec.mcp) restoreMaskedMcpSecrets(server, servers.get(server.name))
      }
      const nextName = input.name !== undefined ? input.name.trim() : current.name
      if (nextName === '') throw new HttpError(400, 'invalid_name')
      if (nextName.toLowerCase() !== current.name.toLowerCase()) {
        const dup = await tx.get<{ id: string }>('SELECT id FROM profiles WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) AND id <> $3 AND archived_at IS NULL', [tenantId, nextName, id])
        if (dup !== undefined) throw new HttpError(409, 'profile_name_taken')
      }
      const version = current.current_version + 1
      const now = Date.now()
      const updated = await tx.run('UPDATE profiles SET current_version = $1, name = $2, description = $3, updated_at = $4 WHERE tenant_id = $5 AND id = $6 AND current_version = $7',
        [version, nextName, input.description ?? current.description, now, tenantId, id, current.current_version])
      if (updated !== 1) {
        const latest = await tx.get<{ current_version: number }>('SELECT current_version FROM profiles WHERE tenant_id = $1 AND id = $2', [tenantId, id])
        throw new HttpError(409, 'profile_conflict', 'profile was modified by another administrator', { currentVersion: latest?.current_version ?? current.current_version })
      }
      await tx.run('INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [tenantId, id, version, JSON.stringify(spec), input.note ?? null, actor, now])
    })
    await bumpRevision()
    return (await profile(id)) as Profile
  }

  async function archiveProfile(id: string): Promise<Profile> {
    let changed = false
    await db.transaction(async (tx) => {
      const current = await tx.get<{ archived_at: number | null }>('SELECT archived_at FROM profiles WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (current === undefined) throw new HttpError(404, 'profile_not_found')
      if (current.archived_at !== null) return
      const bound = await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM profile_bindings WHERE tenant_id = $1 AND profile_id = $2', [tenantId, id])
      if (Number(bound?.n ?? 0) > 0) throw new HttpError(409, 'profile_in_use', 'profile still has active bindings')
      const now = Date.now()
      await tx.run('UPDATE profiles SET archived_at = $1, updated_at = $1 WHERE tenant_id = $2 AND id = $3', [now, tenantId, id])
      changed = true
    })
    if (changed) await bumpRevision()
    return (await profile(id)) as Profile
  }

  async function restoreProfile(id: string): Promise<Profile> {
    let changed = false
    await db.transaction(async (tx) => {
      const current = await tx.get<{ name: string; archived_at: number | null }>('SELECT name, archived_at FROM profiles WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (current === undefined) throw new HttpError(404, 'profile_not_found')
      if (current.archived_at === null) return
      const targetName = current.name.trim().toLowerCase()
      const siblings = await tx.all<{ id: string; name: string }>('SELECT id, name FROM profiles WHERE tenant_id = $1 AND id <> $2 AND archived_at IS NULL', [tenantId, id])
      if (siblings.some(row => row.name.trim().toLowerCase() === targetName)) {
        throw new HttpError(409, 'profile_name_taken', 'another active profile already uses this name')
      }
      await tx.run('UPDATE profiles SET archived_at = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3', [Date.now(), tenantId, id])
      changed = true
    })
    if (changed) await bumpRevision()
    return (await profile(id)) as Profile
  }

  async function bindings(): Promise<Binding[]> {
    return db.all<Binding>('SELECT ' + BINDING_COLUMNS + ' FROM profile_bindings WHERE tenant_id = $1 ORDER BY target_type, priority, created_at, id', [tenantId])
  }

  async function addBinding(tx: Db, profileId: string, target: BindingTarget, priority: number, actor?: string): Promise<{ binding: Binding; created: boolean }> {
    const profile = await tx.get<{ archived_at: number | null }>('SELECT archived_at FROM profiles WHERE tenant_id = $1 AND id = $2', [tenantId, profileId])
    if (profile === undefined) throw new HttpError(404, 'profile_not_found')
    if (profile.archived_at !== null) throw new HttpError(409, 'profile_archived', 'profile is archived')
    const targetId = target.type === 'tenant' ? tenantId : target.id
    if (target.type !== 'tenant') {
      const table = target.type === 'department' ? 'departments' : 'users'
      if (await tx.get('SELECT id FROM ' + table + ' WHERE tenant_id = $1 AND id = $2', [tenantId, targetId]) === undefined) {
        throw new HttpError(404, target.type === 'department' ? 'department_not_found' : 'user_not_found')
      }
    }
    const binding: Binding = { id: newId('bnd'), profile_id: profileId, target_type: target.type, target_id: targetId, priority }
    const inserted = await tx.run('INSERT INTO profile_bindings (id, tenant_id, profile_id, target_type, target_id, priority, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)'
      + ' ON CONFLICT (tenant_id, profile_id, target_type, target_id) DO NOTHING',
      [binding.id, tenantId, profileId, target.type, targetId, priority, Date.now()])
    if (inserted === 0) {
      const existing = await tx.get<Binding>('SELECT ' + BINDING_COLUMNS + ' FROM profile_bindings WHERE tenant_id = $1 AND profile_id = $2 AND target_type = $3 AND target_id = $4',
        [tenantId, profileId, target.type, targetId])
      if (existing === undefined) throw new HttpError(409, 'binding_conflict')
      return { binding: existing, created: false }
    }
    if (actor !== undefined) await appendAuditInTransaction(tx, tenantId, { actorType: 'admin', actorId: actor, action: 'binding.created', target: binding.id, detail: {
      profile: profileId, targetType: target.type, targetId,
    } })
    return { binding, created: true }
  }

  async function deleteBinding(tx: Db, id: string, actor?: string): Promise<void> {
    if ((await tx.run('DELETE FROM profile_bindings WHERE tenant_id = $1 AND id = $2', [tenantId, id])) === 0) throw new HttpError(404, 'binding_not_found')
    if (actor !== undefined) await appendAuditInTransaction(tx, tenantId, { actorType: 'admin', actorId: actor, action: 'binding.deleted', target: id })
  }

  async function profileSnapshot(): Promise<{ bindings: Binding[]; specsById: Map<string, { version: number; spec: ProfileSpec }> }> {
    const now = Date.now()
    if (profileSnapshotCache !== undefined && now - profileSnapshotCache.at < CACHE_TTL_MS) {
      return profileSnapshotCache
    }
    const fetchedVersion = version
    const [bindingRows, specRows] = await Promise.all([
      db.all<Binding>('SELECT ' + BINDING_COLUMNS + ' FROM profile_bindings WHERE tenant_id = $1 ORDER BY target_type, priority, created_at, id', [tenantId]),
      db.all<{ id: string; version: number; spec: string }>(
        'SELECT p.id AS id, v.version AS version, v.spec AS spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1 AND p.archived_at IS NULL',
        [tenantId],
      ),
    ])
    const specsById = new Map<string, { version: number; spec: ProfileSpec }>()
    for (const row of specRows) {
      specsById.set(row.id, { version: row.version, spec: JSON.parse(row.spec) as ProfileSpec })
    }
    const snapshot = { at: now, bindings: bindingRows, specsById }
    if (version === fetchedVersion) profileSnapshotCache = snapshot
    return snapshot
  }

  async function bind(input: { profileId: string; targetType: Binding['target_type']; targetId: string; priority?: number }, actor?: string): Promise<Binding> {
    const binding = await retryTransaction(db, async tx => {
      if (actor !== undefined) await lockAuditChain(tx, tenantId)
      const { binding, created } = await addBinding(tx, input.profileId, { type: input.targetType, id: input.targetId }, input.priority ?? 0, actor)
      if (created) await bumpRevision(tx)
      return binding
    }, { isolation: 'read_committed' })
    invalidateCache()
    return binding
  }

  async function unbind(id: string, actor?: string): Promise<void> {
    await retryTransaction(db, async tx => {
      if (actor !== undefined) await lockAuditChain(tx, tenantId)
      await deleteBinding(tx, id, actor)
      await bumpRevision(tx)
    }, { isolation: 'read_committed' })
    invalidateCache()
  }

  async function replaceBindings(selection: BindingSelection, baseIds: string[], actor: string): Promise<void> {
    await retryTransaction(db, async tx => {
      await lockAuditChain(tx, tenantId)
      const desired = new Map<string, { profileId: string; target: BindingTarget }>()
      let current: Binding[]
      if ('profileId' in selection) {
        current = await tx.all<Binding>('SELECT ' + BINDING_COLUMNS + ' FROM profile_bindings WHERE tenant_id = $1 AND profile_id = $2', [tenantId, selection.profileId])
        for (const input of selection.targets) {
          const target = { type: input.type, id: input.type === 'tenant' ? tenantId : input.id }
          desired.set(JSON.stringify([selection.profileId, target.type, target.id]), { profileId: selection.profileId, target })
        }
      } else {
        const { target } = selection
        current = await tx.all<Binding>('SELECT ' + BINDING_COLUMNS + ' FROM profile_bindings WHERE tenant_id = $1 AND target_type = $2 AND target_id = $3', [tenantId, target.type, target.id])
        for (const profileId of selection.profileIds) desired.set(JSON.stringify([profileId, target.type, target.id]), { profileId, target })
      }
      const removed = current.filter(binding => !desired.delete(JSON.stringify([binding.profile_id, binding.target_type, binding.target_id])))
      if (removed.length === 0 && desired.size === 0) return
      const base = new Set(baseIds)
      if (current.length !== base.size || current.some(binding => !base.has(binding.id))) throw new HttpError(409, 'binding_conflict')
      for (const { profileId, target } of desired.values()) await addBinding(tx, profileId, target, 0, actor)
      for (const binding of removed) await deleteBinding(tx, binding.id, actor)
      await bumpRevision(tx)
    }, { isolation: 'read_committed' })
    invalidateCache()
  }

  /**
   * The profiles that apply to a person, lowest priority first:
   * organisation-wide, then each department from the root down, then personal.
   */
  async function profilesFor(person: Pick<User, 'id' | 'department_id'>): Promise<Array<{ id: string; version: number; spec: ProfileSpec }>> {
    const [{ bindings: all, specsById }, chain] = await Promise.all([profileSnapshot(), departmentChain(person.department_id)])
    const ordered: Binding[] = [
      ...all.filter(binding => binding.target_type === 'tenant'),
      ...chain.flatMap(dep => all.filter(binding => binding.target_type === 'department' && binding.target_id === dep)),
      ...all.filter(binding => binding.target_type === 'user' && binding.target_id === person.id),
    ]
    const out: Array<{ id: string; version: number; spec: ProfileSpec }> = []
    for (const binding of ordered) {
      const spec = specsById.get(binding.profile_id)
      if (spec !== undefined && !out.some(entry => entry.id === binding.profile_id)) out.push({ id: binding.profile_id, ...spec })
    }
    return out
  }

  return {
    db, tenantId, invalidateCache, invalidateTenantCache, invalidateTenantCacheIfStale, cacheVersion, audit, auditBatch, bumpRevision, bumpKbRevision, bumpConfigAndKbRevision, ensureTenant, updateTenant, updateTenantName, tenant, signingKey, publicKeys,
    users, usersPaged, usersByIds, user, userByEmail, userAuthRecord, userAuthRecordByEmail, setUserPassword, clearUserPassword, recordPasswordFailure, clearPasswordFailuresIfUnlocked, unlockUser,
    userByIdentity, userByAttribute, hasIdentity, hasAnyIdentity, attributeKeys, linkIdentity, createUser, updateUser, syncUserAttributes, recoverAdmin, disableThreeAdminMode,
    listServiceAccounts, listServiceAccountsByOwner, createServiceAccount, updateServiceAccount, pauseServiceAccountsByOwner,
    departments, createDepartment, findDepartmentByPath, departmentByPath, departmentPath, departmentChain,
    profiles, profile, profileVersions, createProfile, updateProfile, archiveProfile, restoreProfile, bindings, bind, unbind, replaceBindings, profilesFor,
  }
}

export type Store = ReturnType<typeof createStore>
