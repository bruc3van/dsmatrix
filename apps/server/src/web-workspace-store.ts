/**
 * Persistent storage for Phase 2 cross-surface user preferences (`user_preferences`),
 * lightweight cross-device session catalog (`session_catalog`), and hosted web
 * workspaces (`web_workspaces`).
 * Portable across SQLite and PostgreSQL (ADR-0005).
 * @module @dsmatrix/server/web-workspace-store
 */

import type { WorkspaceTierSpec } from '@dsmatrix/orchestrator/client'
import type {
  DeviceKind,
  SessionCatalogEntry,
  SessionCatalogEntryInput,
  UserPreferencesPayload,
  UserPreferencesResponse,
  WebWorkspaceKind,
  WebWorkspaceRecord,
  WebWorkspaceStatus,
} from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { newId } from './crypto.ts'
import { retryTransaction, type Db, type Param } from './db.ts'
import { HttpError } from './http.ts'

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu
const PROVIDER_KEY_RE = /^[a-z][a-z0-9-]{0,62}$/u
const MODEL_ID_RE = /^[\w./:@+-]{1,200}$/u
const UI_PREF_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/u
const FORBIDDEN_UI_PREF_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u
const PLACEHOLDER_TITLES = new Set(['new chat', 'untitled', '新对话', '未命名对话'])
const MAX_SESSION_BATCH = 200
const ACTIVITY_TOUCH_THROTTLE_MS = 30_000

export function resolveWorkspaceTierSpec(config: ServerConfig, kind: WebWorkspaceKind): WorkspaceTierSpec {
  const orchCfg = config.orchestrator
  const diskQuotaBytes = orchCfg?.defaultDiskQuotaBytes ?? 2 * 1024 * 1024 * 1024
  if (kind === 'virtual_desktop') {
    return {
      id: 'virtual_desktop',
      image: orchCfg?.virtualDesktopImage ?? orchCfg?.webImage ?? 'dsmatrix-virtual-desktop:latest',
      cpus: orchCfg?.virtualDesktopCpus ?? 2,
      memoryLimitBytes: orchCfg?.virtualDesktopMemoryBytes ?? 4 * 1024 * 1024 * 1024,
      diskQuotaBytes,
      pidsLimit: 512,
      enableVnc: true,
      vncPort: 6080,
      shmSizeBytes: 512 * 1024 * 1024,
      ...(orchCfg?.virtualDesktopRuntimeClass !== undefined ? { runtimeClass: orchCfg.virtualDesktopRuntimeClass } : {}),
    }
  }
  return {
    id: 'web',
    image: orchCfg?.webImage ?? 'dsmatrix-web:latest',
    cpus: orchCfg?.defaultCpus ?? 2,
    memoryLimitBytes: orchCfg?.defaultMemoryBytes ?? 2 * 1024 * 1024 * 1024,
    diskQuotaBytes,
    pidsLimit: 256,
    enableVnc: false,
    ...(orchCfg?.webRuntimeClass !== undefined ? { runtimeClass: orchCfg.webRuntimeClass } : {}),
  }
}

export interface WebWorkspaceRow {
  id: string
  tenant_id: string
  user_id: string
  device_id: string | null
  workspace_kind?: WebWorkspaceKind
  kind_locked_by_admin?: number
  last_gui_active_at?: number | null
  pending_workspace_kind?: WebWorkspaceKind | null
  vnc_internal_endpoint?: string | null
  status: WebWorkspaceStatus
  volume_ref: string
  disk_quota_bytes: number
  memory_limit_bytes: number
  internal_endpoint: string | null
  last_active_at: number | null
  started_at: number | null
  stopped_at: number | null
  updated_at: number
}

interface UserPreferenceRow {
  manual_plugins_json: string
  default_model_json: string | null
  ui_prefs_json: string
  updated_at: number
}

interface SessionCatalogRow {
  dsh_session_id: string
  device_id: string
  hostname: string | null
  device_kind: string | null
  title: string
  workspace_label: string | null
  preset: string | null
  turn_count: number
  updated_at: number
  deleted_at: number | null
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw) as T
  } catch (_malformed) {
    // Malformed legacy JSON falls back to empty default.
    return fallback
  }
}

export function validateUserPreferencesInput(raw: unknown): UserPreferencesPayload {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_preferences')
  }
  const obj = raw as Record<string, unknown>
  const out: UserPreferencesPayload = {}
  if (obj['manualPlugins'] !== undefined) {
    if (!Array.isArray(obj['manualPlugins']) || obj['manualPlugins'].length > 100) {
      throw new HttpError(400, 'invalid_manual_plugins')
    }
    const dedup = new Set<string>()
    const plugins: string[] = []
    for (const item of obj['manualPlugins']) {
      if (typeof item !== 'string' || item.length > 214 || !PACKAGE_NAME_RE.test(item)) {
        throw new HttpError(400, 'invalid_manual_plugins')
      }
      if (!dedup.has(item)) {
        dedup.add(item)
        plugins.push(item)
      }
    }
    out.manualPlugins = plugins
  }
  if (obj['defaultModel'] !== undefined) {
    if (obj['defaultModel'] === null) {
      out.defaultModel = null
    } else if (typeof obj['defaultModel'] === 'object' && !Array.isArray(obj['defaultModel'])) {
      const dm = obj['defaultModel'] as Record<string, unknown>
      if (
        typeof dm['provider'] !== 'string' || !PROVIDER_KEY_RE.test(dm['provider'])
        || typeof dm['model'] !== 'string' || !MODEL_ID_RE.test(dm['model'])
      ) {
        throw new HttpError(400, 'invalid_default_model')
      }
      out.defaultModel = { provider: dm['provider'], model: dm['model'] }
    } else {
      throw new HttpError(400, 'invalid_default_model')
    }
  }
  if (obj['uiPrefs'] !== undefined) {
    if (obj['uiPrefs'] === null || typeof obj['uiPrefs'] !== 'object' || Array.isArray(obj['uiPrefs'])) {
      throw new HttpError(400, 'invalid_ui_prefs')
    }
    const entries = Object.entries(obj['uiPrefs'] as Record<string, unknown>)
    if (entries.length > 64) throw new HttpError(400, 'invalid_ui_prefs')
    const clean: Record<string, string | number | boolean> = {}
    for (const [k, v] of entries) {
      if (!UI_PREF_KEY_RE.test(k) || FORBIDDEN_UI_PREF_KEYS.has(k)) throw new HttpError(400, 'invalid_ui_prefs')
      if (typeof v === 'boolean') clean[k] = v
      else if (typeof v === 'number' && Number.isFinite(v)) clean[k] = v
      else if (typeof v === 'string' && v.length <= 256) clean[k] = v
      else throw new HttpError(400, 'invalid_ui_prefs')
    }
    out.uiPrefs = clean
  }
  return out
}

export function createWebWorkspaceStore(db: Db, tenantId: string, publicUrl: string, serverConfig?: ServerConfig) {
  const originBase = new URL(publicUrl).origin
  const lastActivityWrite = new Map<string, number>()
  const lastGuiActivityWrite = new Map<string, number>()

  function formatWorkspace(
    row: WebWorkspaceRow,
    user?: { name?: string; email?: string | null; accountKind?: 'human' | 'service' },
  ): WebWorkspaceRecord {
    const kind: WebWorkspaceKind = row.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    const pendingKind: WebWorkspaceKind | null = row.pending_workspace_kind === 'virtual_desktop' || row.pending_workspace_kind === 'web'
      ? row.pending_workspace_kind
      : null
    const authoritativeMemBytes = serverConfig !== undefined
      ? resolveWorkspaceTierSpec(serverConfig, kind).memoryLimitBytes
      : Number(row.memory_limit_bytes)
    return {
      id: row.id,
      userId: row.user_id,
      ...(user?.name !== undefined ? { userName: user.name } : {}),
      ...(user !== undefined ? { userEmail: user.email ?? null } : {}),
      ...(user?.accountKind !== undefined ? { userAccountKind: user.accountKind } : {}),
      deviceId: row.device_id,
      workspaceKind: kind,
      pendingWorkspaceKind: pendingKind,
      kindLockedByAdmin: Number(row.kind_locked_by_admin ?? 0) === 1,
      lastGuiActiveAt: row.last_gui_active_at !== null && row.last_gui_active_at !== undefined
        ? new Date(Number(row.last_gui_active_at)).toISOString()
        : null,
      vncAvailable: kind === 'virtual_desktop' && row.status === 'running' && typeof row.vnc_internal_endpoint === 'string' && row.vnc_internal_endpoint !== '',
      status: row.status,
      volumeRef: row.volume_ref,
      diskQuotaBytes: Number(row.disk_quota_bytes),
      memoryLimitBytes: authoritativeMemBytes,
      lastActiveAt: row.last_active_at !== null ? new Date(Number(row.last_active_at)).toISOString() : null,
      startedAt: row.started_at !== null ? new Date(Number(row.started_at)).toISOString() : null,
      stoppedAt: row.stopped_at !== null ? new Date(Number(row.stopped_at)).toISOString() : null,
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
      appUrl: `${originBase}/app/${encodeURIComponent(row.id)}/`,
    }
  }

  async function getPreferences(userId: string): Promise<UserPreferencesResponse> {
    const row = await db.get<UserPreferenceRow>(
      'SELECT manual_plugins_json, default_model_json, ui_prefs_json, updated_at FROM user_preferences WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId],
    )
    if (row === undefined) {
      return { manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }
    }
    const manualPlugins = parseJsonSafe<string[]>(row.manual_plugins_json, [])
    const defaultModel = parseJsonSafe<{ provider: string; model: string } | null>(row.default_model_json, null)
    const uiPrefs = parseJsonSafe<Record<string, string | number | boolean>>(row.ui_prefs_json, {})
    return {
      manualPlugins: Array.isArray(manualPlugins) ? manualPlugins : [],
      defaultModel,
      uiPrefs: uiPrefs !== null && typeof uiPrefs === 'object' && !Array.isArray(uiPrefs) ? uiPrefs : {},
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
    }
  }

  async function upsertPreferences(userId: string, patch: UserPreferencesPayload, now = Date.now()): Promise<UserPreferencesResponse> {
    return retryTransaction(db, async (tx) => {
      const row = await tx.get<UserPreferenceRow>(
        'SELECT manual_plugins_json, default_model_json, ui_prefs_json, updated_at FROM user_preferences WHERE tenant_id = $1 AND user_id = $2',
        [tenantId, userId],
      )
      const curManualPlugins = row === undefined ? [] : parseJsonSafe<string[]>(row.manual_plugins_json, [])
      const curDefaultModel = row === undefined ? null : parseJsonSafe<{ provider: string; model: string } | null>(row.default_model_json, null)
      const curUiPrefs = row === undefined ? {} : parseJsonSafe<Record<string, string | number | boolean>>(row.ui_prefs_json, {})
      const nextManualPlugins = patch.manualPlugins !== undefined
        ? patch.manualPlugins
        : (Array.isArray(curManualPlugins) ? curManualPlugins : [])
      const nextDefaultModel = patch.defaultModel !== undefined ? patch.defaultModel : curDefaultModel
      const nextUiPrefs = patch.uiPrefs !== undefined
        ? patch.uiPrefs
        : (curUiPrefs !== null && typeof curUiPrefs === 'object' && !Array.isArray(curUiPrefs) ? curUiPrefs : {})
      await tx.run(
        `INSERT INTO user_preferences (tenant_id, user_id, manual_plugins_json, default_model_json, ui_prefs_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET
           manual_plugins_json = EXCLUDED.manual_plugins_json,
           default_model_json = EXCLUDED.default_model_json,
           ui_prefs_json = EXCLUDED.ui_prefs_json,
           updated_at = EXCLUDED.updated_at`,
        [
          tenantId,
          userId,
          JSON.stringify(nextManualPlugins),
          nextDefaultModel === null ? null : JSON.stringify(nextDefaultModel),
          JSON.stringify(nextUiPrefs),
          now,
        ],
      )
      return {
        manualPlugins: nextManualPlugins,
        defaultModel: nextDefaultModel,
        uiPrefs: nextUiPrefs,
        updatedAt: new Date(now).toISOString(),
      }
    })
  }

  async function upsertSessionCatalog(
    userId: string,
    deviceId: string,
    entries: readonly SessionCatalogEntryInput[],
    now = Date.now(),
  ): Promise<number> {
    if (!Array.isArray(entries) || entries.length > MAX_SESSION_BATCH) {
      throw new HttpError(400, 'invalid_session_catalog')
    }
    interface ValidatedSessionCatalogItem {
      dshSessionId: string
      title: string
      workspaceLabel: string | null
      preset: string | null
      turnCount: number
      updatedAt: number
      deletedAt: number | null
      syncRevision: number
      isPlaceholder: boolean
    }
    const deduped = new Map<string, ValidatedSessionCatalogItem>()
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') throw new HttpError(400, 'invalid_session_catalog')
      const sid = typeof entry.dshSessionId === 'string' ? entry.dshSessionId.trim() : ''
      const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 200) : ''
      if (!SESSION_ID_RE.test(sid) || title === '') throw new HttpError(400, 'invalid_session_catalog')
      const workspaceLabel = typeof entry.workspaceLabel === 'string' && entry.workspaceLabel.trim() !== ''
        ? entry.workspaceLabel.trim().slice(0, 120)
        : null
      const preset = typeof entry.preset === 'string' && entry.preset.trim() !== ''
        ? entry.preset.trim().slice(0, 64)
        : null
      const turnCount = typeof entry.turnCount === 'number' && Number.isSafeInteger(entry.turnCount) && entry.turnCount >= 0
        ? Math.min(entry.turnCount, 1_000_000)
        : 0
      const MAX_CATALOG_TIMESTAMP_MS = 253_402_300_799_999
      const rawUpdatedAt = typeof entry.updatedAt === 'number' && Number.isSafeInteger(entry.updatedAt) && entry.updatedAt > 0 && entry.updatedAt <= MAX_CATALOG_TIMESTAMP_MS
        ? entry.updatedAt
        : now
      const deletedAt = entry.deletedAt === null || entry.deletedAt === undefined
        ? null
        : (typeof entry.deletedAt === 'number' && Number.isSafeInteger(entry.deletedAt) && entry.deletedAt > 0 && entry.deletedAt <= MAX_CATALOG_TIMESTAMP_MS
            ? entry.deletedAt
            : null)
      const effectiveUpdatedAt = deletedAt !== null ? Math.max(rawUpdatedAt, deletedAt) : rawUpdatedAt
      const syncRevision = typeof entry.revision === 'number' && Number.isSafeInteger(entry.revision) && entry.revision >= 0
        ? entry.revision
        : 0
      const isPlaceholder = PLACEHOLDER_TITLES.has(title.toLowerCase()) || title === sid
      const incoming: ValidatedSessionCatalogItem = {
        dshSessionId: sid,
        title,
        workspaceLabel,
        preset,
        turnCount,
        updatedAt: effectiveUpdatedAt,
        deletedAt,
        syncRevision,
        isPlaceholder,
      }
      const prev = deduped.get(sid)
      if (prev === undefined) {
        deduped.set(sid, incoming)
        continue
      }
      const useRev = incoming.syncRevision > 0 && prev.syncRevision > 0
      const incomingWins = useRev
        ? (incoming.syncRevision > prev.syncRevision
          || (incoming.syncRevision === prev.syncRevision && (incoming.deletedAt !== null || prev.deletedAt === null)))
        : (incoming.updatedAt > prev.updatedAt
          || (incoming.updatedAt === prev.updatedAt && (incoming.deletedAt !== null || prev.deletedAt === null)))
      if (incomingWins) {
        deduped.set(sid, {
          ...incoming,
          title: incoming.isPlaceholder && prev.title !== '' && !prev.isPlaceholder ? prev.title : incoming.title,
          isPlaceholder: incoming.isPlaceholder && prev.isPlaceholder,
          workspaceLabel: incoming.workspaceLabel ?? prev.workspaceLabel,
          preset: incoming.preset ?? prev.preset,
          turnCount: Math.max(incoming.turnCount, prev.turnCount),
          updatedAt: Math.max(incoming.updatedAt, prev.updatedAt),
          syncRevision: Math.max(incoming.syncRevision, prev.syncRevision),
        })
      }
    }
    const validated = [...deduped.values()]
    if (validated.length === 0) return 0
    await retryTransaction(db, async (tx) => {
      for (const item of validated) {
        await tx.run(
          `INSERT INTO session_catalog (tenant_id, user_id, device_id, dsh_session_id, title, workspace_label, preset, turn_count, updated_at, deleted_at, sync_revision)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (tenant_id, user_id, device_id, dsh_session_id) DO UPDATE SET
             title = CASE WHEN $12 = 1 AND session_catalog.title <> '' THEN session_catalog.title ELSE EXCLUDED.title END,
             workspace_label = COALESCE(EXCLUDED.workspace_label, session_catalog.workspace_label),
             preset = COALESCE(EXCLUDED.preset, session_catalog.preset),
             turn_count = CASE
               WHEN EXCLUDED.sync_revision > session_catalog.sync_revision THEN EXCLUDED.turn_count
               WHEN EXCLUDED.turn_count >= session_catalog.turn_count THEN EXCLUDED.turn_count
               ELSE session_catalog.turn_count
             END,
             updated_at = CASE WHEN EXCLUDED.updated_at >= session_catalog.updated_at THEN EXCLUDED.updated_at ELSE session_catalog.updated_at END,
             deleted_at = EXCLUDED.deleted_at,
             sync_revision = CASE WHEN EXCLUDED.sync_revision > session_catalog.sync_revision THEN EXCLUDED.sync_revision ELSE session_catalog.sync_revision END
           WHERE (
             CASE
               WHEN EXCLUDED.sync_revision > 0 AND session_catalog.sync_revision > 0 THEN
                 EXCLUDED.sync_revision > session_catalog.sync_revision
                 OR (EXCLUDED.sync_revision = session_catalog.sync_revision AND (EXCLUDED.deleted_at IS NOT NULL OR session_catalog.deleted_at IS NULL))
               ELSE
                 EXCLUDED.updated_at > (CASE WHEN session_catalog.deleted_at IS NOT NULL AND session_catalog.deleted_at > session_catalog.updated_at THEN session_catalog.deleted_at ELSE session_catalog.updated_at END)
                 OR (
                   EXCLUDED.updated_at = (CASE WHEN session_catalog.deleted_at IS NOT NULL AND session_catalog.deleted_at > session_catalog.updated_at THEN session_catalog.deleted_at ELSE session_catalog.updated_at END)
                   AND (EXCLUDED.deleted_at IS NOT NULL OR session_catalog.deleted_at IS NULL)
                 )
             END
           )`,
          [
            tenantId,
            userId,
            deviceId,
            item.dshSessionId,
            item.title,
            item.workspaceLabel,
            item.preset,
            item.turnCount,
            item.updatedAt,
            item.deletedAt,
            item.syncRevision,
            item.isPlaceholder ? 1 : 0,
          ],
        )
      }
    }, { isolation: 'read_committed' })
    return validated.length
  }

  async function listSessionCatalog(
    userId: string,
    options: { limit?: number; includeDeleted?: boolean; deviceId?: string } = {},
  ): Promise<SessionCatalogEntry[]> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50))
    const params: Param[] = [tenantId, userId]
    let whereExtra = options.includeDeleted === true ? '' : 'AND s.deleted_at IS NULL'
    if (options.deviceId !== undefined && options.deviceId.trim() !== '') {
      params.push(options.deviceId.trim())
      whereExtra += ` AND s.device_id = $${String(params.length)}`
    }
    params.push(limit)
    const rows = await db.all<SessionCatalogRow>(
      `SELECT s.dsh_session_id, s.device_id, d.hostname, d.device_kind,
              s.title, s.workspace_label, s.preset, s.turn_count, s.updated_at, s.deleted_at
       FROM session_catalog s
       LEFT JOIN devices d ON d.tenant_id = s.tenant_id AND d.id = s.device_id
       WHERE s.tenant_id = $1 AND s.user_id = $2 ${whereExtra}
       ORDER BY s.updated_at DESC, s.dsh_session_id DESC
       LIMIT $${String(params.length)}`,
      params,
    )
    const toSafeCatalogIso = (rawMs: number): string => {
      const clamped = Number.isFinite(rawMs)
        ? Math.max(0, Math.min(253_402_300_799_999, Math.floor(rawMs)))
        : 0
      return new Date(clamped).toISOString()
    }
    return rows.map((row) => ({
      dshSessionId: row.dsh_session_id,
      deviceId: row.device_id,
      ...(row.hostname !== null ? { deviceHostname: row.hostname } : {}),
      ...(row.device_kind !== null ? { deviceKind: row.device_kind as DeviceKind } : {}),
      title: row.title,
      workspaceLabel: row.workspace_label,
      preset: row.preset,
      turnCount: Number(row.turn_count),
      updatedAt: toSafeCatalogIso(Number(row.updated_at)),
      deletedAt: row.deleted_at !== null ? toSafeCatalogIso(Number(row.deleted_at)) : null,
    }))
  }

  async function getWorkspace(id: string): Promise<WebWorkspaceRow | undefined> {
    return db.get<WebWorkspaceRow>(
      'SELECT * FROM web_workspaces WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
  }

  async function getWorkspaceByUser(userId: string): Promise<WebWorkspaceRow | undefined> {
    return db.get<WebWorkspaceRow>(
      'SELECT * FROM web_workspaces WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId],
    )
  }

  async function getWorkspaceByDevice(deviceId: string): Promise<WebWorkspaceRow | undefined> {
    return db.get<WebWorkspaceRow>(
      'SELECT * FROM web_workspaces WHERE tenant_id = $1 AND device_id = $2',
      [tenantId, deviceId],
    )
  }

  async function getOrCreateWorkspace(
    userId: string,
    defaults: { diskQuotaBytes: number; memoryLimitBytes: number; deviceId?: string | null; workspaceKind?: WebWorkspaceKind },
    now = Date.now(),
  ): Promise<WebWorkspaceRow> {
    const existing = await getWorkspaceByUser(userId)
    if (existing !== undefined) return existing
    const id = newId('ws')
    const safeTenant = tenantId
      .toLowerCase()
      .replace(/[^a-z0-9._-]/gu, '-')
      .replace(/^[^a-z0-9]+/u, '')
      .slice(0, 32) || 'default'
    const shortId = id.replace(/^ws[_-]/iu, '').toLowerCase().replace(/[^a-z0-9._-]/gu, '-') || id.toLowerCase()
    const volumeRef = `dsmatrix-workspace-${safeTenant}-${shortId}`
    const kind: WebWorkspaceKind = defaults.workspaceKind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    await db.run(
      `INSERT INTO web_workspaces (id, tenant_id, user_id, device_id, workspace_kind, vnc_internal_endpoint, status, volume_ref, disk_quota_bytes, memory_limit_bytes, internal_endpoint, last_active_at, started_at, stopped_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, 'sleeping', $6, $7, $8, NULL, $9, NULL, NULL, $9)
       ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      [id, tenantId, userId, defaults.deviceId ?? null, kind, volumeRef, defaults.diskQuotaBytes, defaults.memoryLimitBytes, now],
    )
    const created = await getWorkspaceByUser(userId)
    if (created === undefined) throw new Error('failed to create web workspace')
    return created
  }

  async function updateWorkspace(
    id: string,
    patch: {
      status?: WebWorkspaceStatus
      deviceId?: string | null
      workspaceKind?: WebWorkspaceKind
      kindLockedByAdmin?: boolean
      lastGuiActiveAt?: number | null
      pendingWorkspaceKind?: WebWorkspaceKind | null
      memoryLimitBytes?: number
      internalEndpoint?: string | null
      vncInternalEndpoint?: string | null
      lastActiveAt?: number | null
      startedAt?: number | null
      stoppedAt?: number | null
      expectedStatus?: WebWorkspaceStatus
      requireNoPendingEscalation?: boolean
      requireUnlocked?: boolean
    },
    now = Date.now(),
  ): Promise<WebWorkspaceRow | undefined> {
    const sets: string[] = []
    const params: Param[] = []
    const addCol = (col: string, val: Param): void => {
      params.push(val)
      sets.push(`${col} = $${String(params.length)}`)
    }
    if (patch.status !== undefined) addCol('status', patch.status)
    if (patch.deviceId !== undefined) addCol('device_id', patch.deviceId)
    if (patch.workspaceKind !== undefined) addCol('workspace_kind', patch.workspaceKind)
    if (patch.kindLockedByAdmin !== undefined) addCol('kind_locked_by_admin', patch.kindLockedByAdmin ? 1 : 0)
    if (patch.lastGuiActiveAt !== undefined) addCol('last_gui_active_at', patch.lastGuiActiveAt)
    if (patch.pendingWorkspaceKind !== undefined) addCol('pending_workspace_kind', patch.pendingWorkspaceKind)
    if (patch.memoryLimitBytes !== undefined) addCol('memory_limit_bytes', patch.memoryLimitBytes)
    if (patch.internalEndpoint !== undefined) addCol('internal_endpoint', patch.internalEndpoint)
    if (patch.vncInternalEndpoint !== undefined) addCol('vnc_internal_endpoint', patch.vncInternalEndpoint)
    if (patch.lastActiveAt !== undefined) addCol('last_active_at', patch.lastActiveAt)
    if (patch.startedAt !== undefined) addCol('started_at', patch.startedAt)
    if (patch.stoppedAt !== undefined) addCol('stopped_at', patch.stoppedAt)
    addCol('updated_at', now)

    params.push(tenantId)
    const tenantIdx = params.length
    params.push(id)
    const idIdx = params.length
    let whereExtra = ''
    if (patch.expectedStatus !== undefined) {
      params.push(patch.expectedStatus)
      whereExtra += ` AND status = $${String(params.length)}`
    }
    if (patch.requireNoPendingEscalation === true) {
      whereExtra += ' AND pending_workspace_kind IS NULL'
    }
    if (patch.requireUnlocked === true) {
      whereExtra += ' AND kind_locked_by_admin = 0'
    }
    const updated = await db.run(
      `UPDATE web_workspaces
       SET ${sets.join(', ')}
       WHERE tenant_id = $${String(tenantIdx)} AND id = $${String(idIdx)}${whereExtra}`,
      params,
    )
    if (updated === 0) return undefined
    return getWorkspace(id)
  }

  async function countActiveWorkspaces(tx: Db = db): Promise<number> {
    const row = await tx.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM web_workspaces WHERE tenant_id = $1 AND status IN ('starting', 'running')",
      [tenantId],
    )
    return Number(row?.n ?? 0)
  }

  async function countActiveWorkspacesByKind(tx: Db = db): Promise<{
    webActive: number
    virtualDesktopActive: number
    totalActive: number
  }> {
    const row = await tx.get<{ web_n: number; vd_n: number; total_n: number }>(
      `SELECT
         SUM(CASE WHEN status IN ('starting', 'running') AND workspace_kind = 'web' AND COALESCE(pending_workspace_kind, '') <> 'virtual_desktop' THEN 1 ELSE 0 END) AS web_n,
         SUM(CASE WHEN (status IN ('starting', 'running') AND workspace_kind = 'virtual_desktop') OR pending_workspace_kind = 'virtual_desktop' THEN 1 ELSE 0 END) AS vd_n,
         SUM(CASE WHEN status IN ('starting', 'running') OR pending_workspace_kind IS NOT NULL THEN 1 ELSE 0 END) AS total_n
       FROM web_workspaces
       WHERE tenant_id = $1 AND (status IN ('starting', 'running') OR pending_workspace_kind IS NOT NULL)`,
      [tenantId],
    )
    return {
      webActive: Number(row?.web_n ?? 0),
      virtualDesktopActive: Number(row?.vd_n ?? 0),
      totalActive: Number(row?.total_n ?? 0),
    }
  }

  async function deleteWorkspaceRow(id: string): Promise<boolean> {
    const deleted = await db.run('DELETE FROM web_workspaces WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    lastActivityWrite.delete(id)
    lastGuiActivityWrite.delete(id)
    return deleted === 1
  }

  async function touchWorkspaceActivity(id: string, now = Date.now()): Promise<void> {
    const prev = lastActivityWrite.get(id) ?? 0
    if (now - prev < ACTIVITY_TOUCH_THROTTLE_MS) return
    lastActivityWrite.set(id, now)
    await db.run(
      'UPDATE web_workspaces SET last_active_at = $1, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
      [now, tenantId, id],
    )
  }

  async function touchGuiActivity(id: string, now = Date.now(), force = false): Promise<void> {
    const prev = lastGuiActivityWrite.get(id) ?? 0
    if (!force && now - prev < ACTIVITY_TOUCH_THROTTLE_MS) return
    lastGuiActivityWrite.set(id, now)
    await db.run(
      'UPDATE web_workspaces SET last_gui_active_at = $1, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
      [now, tenantId, id],
    )
  }

  async function listWorkspaces(options: { status?: WebWorkspaceStatus; userId?: string; limit?: number; offset?: number } = {}): Promise<WebWorkspaceRecord[]> {
    const limit = Math.max(1, Math.min(500, options.limit ?? 100))
    const offset = Math.max(0, options.offset ?? 0)
    const params: Param[] = [tenantId]
    let where = 'WHERE w.tenant_id = $1'
    if (options.status !== undefined) {
      params.push(options.status)
      where += ` AND w.status = $${String(params.length)}`
    }
    if (options.userId !== undefined && options.userId !== '') {
      params.push(options.userId)
      where += ` AND w.user_id = $${String(params.length)}`
    }
    params.push(limit, offset)
    const rows = await db.all<WebWorkspaceRow & { user_name: string | null; user_email: string | null; user_account_kind: string | null }>(
      `SELECT w.*, u.name AS user_name, u.email AS user_email, u.account_kind AS user_account_kind
       FROM web_workspaces w
       LEFT JOIN users u ON u.tenant_id = w.tenant_id AND u.id = w.user_id
       ${where}
       ORDER BY w.updated_at DESC, w.id DESC
       LIMIT $${String(params.length - 1)} OFFSET $${String(params.length)}`,
      params,
    )
    return rows.map((row) => formatWorkspace(row, {
      ...(row.user_name !== null ? { name: row.user_name } : {}),
      email: row.user_email,
      ...(row.user_account_kind === 'service' || row.user_account_kind === 'human' ? { accountKind: row.user_account_kind } : {}),
    }))
  }

  async function countWorkspaces(options: { status?: WebWorkspaceStatus; userId?: string } = {}): Promise<number> {
    const params: Param[] = [tenantId]
    let where = 'WHERE tenant_id = $1'
    if (options.status !== undefined) {
      params.push(options.status)
      where += ` AND status = $${String(params.length)}`
    }
    if (options.userId !== undefined && options.userId !== '') {
      params.push(options.userId)
      where += ` AND user_id = $${String(params.length)}`
    }
    const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM web_workspaces ${where}`, params)
    return Number(row?.n ?? 0)
  }

  async function listRunningVirtualDesktopsForDemotion(guiIdleBeforeMs: number, now = Date.now()): Promise<WebWorkspaceRow[]> {
    return db.all<WebWorkspaceRow>(
      `SELECT w.* FROM web_workspaces w
       WHERE w.tenant_id = $1
         AND w.status = 'running'
         AND w.workspace_kind = 'virtual_desktop'
         AND w.kind_locked_by_admin = 0
         AND w.pending_workspace_kind IS NULL
         AND COALESCE(w.last_gui_active_at, w.started_at, w.updated_at) <= $2
         AND NOT EXISTS (
           SELECT 1 FROM task_runs r
           WHERE r.tenant_id = w.tenant_id
             AND ((w.device_id IS NOT NULL AND r.device_id = w.device_id) OR r.target_workspace_id = w.id)
             AND r.status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         )
         AND NOT EXISTS (
           SELECT 1 FROM approval_requests a
           WHERE a.tenant_id = w.tenant_id
             AND w.device_id IS NOT NULL
             AND a.device_id = w.device_id
             AND a.status = 'pending'
             AND a.expires_at > $3
         )
       ORDER BY COALESCE(w.last_gui_active_at, w.started_at, w.updated_at) ASC
       LIMIT 500`,
      [tenantId, guiIdleBeforeMs, now],
    )
  }

  async function isWorkspaceStillIdle(
    id: string,
    options: {
      now?: number
      guiIdleBeforeMs?: number
      activeIdleBeforeMs?: number
      requireVirtualDesktopUnlocked?: boolean
    } = {},
  ): Promise<WebWorkspaceRow | undefined> {
    const now = options.now ?? Date.now()
    const params: Param[] = [tenantId, id, now]
    let extra = ''
    if (options.requireVirtualDesktopUnlocked === true) {
      extra += " AND w.workspace_kind = 'virtual_desktop' AND w.kind_locked_by_admin = 0"
    }
    if (options.guiIdleBeforeMs !== undefined) {
      params.push(options.guiIdleBeforeMs)
      extra += ` AND COALESCE(w.last_gui_active_at, w.started_at, w.updated_at) <= $${String(params.length)}`
    }
    if (options.activeIdleBeforeMs !== undefined) {
      params.push(options.activeIdleBeforeMs)
      extra += ` AND COALESCE(w.last_active_at, w.started_at, w.updated_at) <= $${String(params.length)}`
    }
    return db.get<WebWorkspaceRow>(
      `SELECT w.* FROM web_workspaces w
       WHERE w.tenant_id = $1
         AND w.id = $2
         AND w.status = 'running'
         AND w.pending_workspace_kind IS NULL${extra}
         AND NOT EXISTS (
           SELECT 1 FROM task_runs r
           WHERE r.tenant_id = w.tenant_id
             AND ((w.device_id IS NOT NULL AND r.device_id = w.device_id) OR r.target_workspace_id = w.id)
             AND r.status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         )
         AND NOT EXISTS (
           SELECT 1 FROM approval_requests a
           WHERE a.tenant_id = w.tenant_id
             AND w.device_id IS NOT NULL
             AND a.device_id = w.device_id
             AND a.status = 'pending'
             AND a.expires_at > $3
         )`,
      params,
    )
  }

  async function listStalePendingEscalations(cutoffMs: number): Promise<WebWorkspaceRow[]> {
    return db.all<WebWorkspaceRow>(
      `SELECT * FROM web_workspaces
       WHERE tenant_id = $1
         AND pending_workspace_kind IS NOT NULL
         AND updated_at <= $2
       LIMIT 100`,
      [tenantId, cutoffMs],
    )
  }

  async function claimStalePendingEscalation(
    id: string,
    staleBeforeMs: number,
    now = Date.now(),
  ): Promise<WebWorkspaceRow | undefined> {
    const updated = await db.run(
      `UPDATE web_workspaces
       SET pending_workspace_kind = NULL, updated_at = $1
       WHERE tenant_id = $2
         AND id = $3
         AND pending_workspace_kind IS NOT NULL
         AND updated_at <= $4`,
      [now, tenantId, id, staleBeforeMs],
    )
    if (updated !== 1) return undefined
    return getWorkspace(id)
  }

  async function listIdleRunningWorkspaces(idleBeforeMs: number, now = Date.now()): Promise<WebWorkspaceRow[]> {
    return db.all<WebWorkspaceRow>(
      `SELECT w.* FROM web_workspaces w
       WHERE w.tenant_id = $1
         AND w.status = 'running'
         AND w.pending_workspace_kind IS NULL
         AND COALESCE(w.last_active_at, w.started_at, w.updated_at) <= $2
         AND NOT EXISTS (
           SELECT 1 FROM task_runs r
           WHERE r.tenant_id = w.tenant_id
             AND ((w.device_id IS NOT NULL AND r.device_id = w.device_id) OR r.target_workspace_id = w.id)
             AND r.status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         )
         AND NOT EXISTS (
           SELECT 1 FROM approval_requests a
           WHERE a.tenant_id = w.tenant_id
             AND w.device_id IS NOT NULL
             AND a.device_id = w.device_id
             AND a.status = 'pending'
             AND a.expires_at > $3
         )
       ORDER BY COALESCE(w.last_active_at, w.updated_at) ASC
       LIMIT 500`,
      [tenantId, idleBeforeMs, now],
    )
  }

  async function listAllWorkspacesForReconcile(): Promise<Array<WebWorkspaceRow & { user_status: string | null }>> {
    return db.all<WebWorkspaceRow & { user_status: string | null }>(
      `SELECT w.*, u.status AS user_status
       FROM web_workspaces w
       LEFT JOIN users u ON u.tenant_id = w.tenant_id AND u.id = w.user_id
       WHERE w.tenant_id = $1
       ORDER BY w.updated_at ASC`,
      [tenantId],
    )
  }

  async function listOffboardedWorkspacesForPurge(cutoffMs: number): Promise<WebWorkspaceRow[]> {
    return db.all<WebWorkspaceRow>(
      `SELECT w.*
       FROM web_workspaces w
       LEFT JOIN users u ON u.tenant_id = w.tenant_id AND u.id = w.user_id
       WHERE w.tenant_id = $1
         AND (u.id IS NULL OR u.status <> 'active')
         AND COALESCE(w.stopped_at, 0) <= $2
         AND w.updated_at <= $2
         AND (u.id IS NULL OR u.updated_at <= $2)
         AND w.status NOT IN ('running', 'starting')
       ORDER BY COALESCE(w.stopped_at, w.updated_at) ASC
       LIMIT 200`,
      [tenantId, cutoffMs],
    )
  }

  async function listSleepingWorkspacesDueForSchedule(now: number, lookaheadMs = 60_000): Promise<WebWorkspaceRow[]> {
    return db.all<WebWorkspaceRow>(
      `SELECT DISTINCT w.*
       FROM web_workspaces w
       INNER JOIN scheduled_jobs j
         ON j.tenant_id = w.tenant_id
        AND j.owner_user_id = w.user_id
       INNER JOIN users u
         ON u.tenant_id = w.tenant_id
        AND u.id = w.user_id
       WHERE w.tenant_id = $1
         AND w.status = 'sleeping'
         AND w.device_id IS NOT NULL
         AND j.source_device_id = w.device_id
         AND u.status = 'active'
         AND u.account_kind = 'human'
         AND j.source_kind = 'personal_synced'
         AND j.enabled = 1
         AND j.next_run_at IS NOT NULL
         AND j.next_run_at >= $2
         AND j.next_run_at <= $3
       LIMIT 50`,
      [tenantId, now - 60_000, now + lookaheadMs],
    )
  }

  async function markVolumeRetained(input: {
    volumeRef: string
    workspaceId?: string | null
    userId?: string | null
    reason: string
    actorId?: string | null
    now?: number
  }): Promise<void> {
    const now = input.now ?? Date.now()
    await db.run(
      `INSERT INTO workspace_volume_gc_state (
         tenant_id, volume_ref, workspace_id, user_id, state, reason, actor_id, first_seen_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'retained', $5, $6, $7, $7)
       ON CONFLICT (tenant_id, volume_ref) DO UPDATE SET
         workspace_id = COALESCE(EXCLUDED.workspace_id, workspace_volume_gc_state.workspace_id),
         user_id = COALESCE(EXCLUDED.user_id, workspace_volume_gc_state.user_id),
         state = 'retained',
         reason = EXCLUDED.reason,
         actor_id = EXCLUDED.actor_id,
         updated_at = EXCLUDED.updated_at`,
      [tenantId, input.volumeRef, input.workspaceId ?? null, input.userId ?? null, input.reason, input.actorId ?? null, now],
    )
  }

  async function recordOrphanVolumeObservation(input: {
    volumeRef: string
    workspaceId?: string | null
    now?: number
  }): Promise<number> {
    const now = input.now ?? Date.now()
    await db.run(
      `INSERT INTO workspace_volume_gc_state (
         tenant_id, volume_ref, workspace_id, user_id, state, reason, actor_id, first_seen_at, updated_at
       ) VALUES ($1, $2, $3, NULL, 'orphan_observed', 'orphan_scan', NULL, $4, $4)
       ON CONFLICT (tenant_id, volume_ref) DO UPDATE SET
         workspace_id = COALESCE(EXCLUDED.workspace_id, workspace_volume_gc_state.workspace_id),
         updated_at = EXCLUDED.updated_at
       WHERE workspace_volume_gc_state.state = 'orphan_observed'`,
      [tenantId, input.volumeRef, input.workspaceId ?? null, now],
    )
    const row = await db.get<{ first_seen_at: number }>(
      'SELECT first_seen_at FROM workspace_volume_gc_state WHERE tenant_id = $1 AND volume_ref = $2',
      [tenantId, input.volumeRef],
    )
    return row !== undefined ? Number(row.first_seen_at) : now
  }

  async function listVolumeGcStates(): Promise<Array<{ volume_ref: string; workspace_id: string | null; state: string; first_seen_at: number }>> {
    const rows = await db.all<{ volume_ref: string; workspace_id: string | null; state: string; first_seen_at: number }>(
      'SELECT volume_ref, workspace_id, state, first_seen_at FROM workspace_volume_gc_state WHERE tenant_id = $1',
      [tenantId],
    )
    return rows.map((r) => ({ ...r, first_seen_at: Number(r.first_seen_at) }))
  }

  async function clearVolumeGcState(volumeRef: string): Promise<void> {
    await db.run(
      'DELETE FROM workspace_volume_gc_state WHERE tenant_id = $1 AND volume_ref = $2',
      [tenantId, volumeRef],
    )
  }

  return {
    formatWorkspace,
    getPreferences,
    upsertPreferences,
    upsertSessionCatalog,
    listSessionCatalog,
    getWorkspace,
    getWorkspaceByUser,
    getWorkspaceByDevice,
    getOrCreateWorkspace,
    updateWorkspace,
    countActiveWorkspaces,
    countActiveWorkspacesByKind,
    deleteWorkspaceRow,
    touchWorkspaceActivity,
    touchGuiActivity,
    listWorkspaces,
    countWorkspaces,
    listRunningVirtualDesktopsForDemotion,
    isWorkspaceStillIdle,
    listStalePendingEscalations,
    claimStalePendingEscalation,
    listIdleRunningWorkspaces,
    listAllWorkspacesForReconcile,
    listOffboardedWorkspacesForPurge,
    listSleepingWorkspacesDueForSchedule,
    markVolumeRetained,
    recordOrphanVolumeObservation,
    listVolumeGcStates,
    clearVolumeGcState,
  }
}

export type WebWorkspaceStore = ReturnType<typeof createWebWorkspaceStore>
