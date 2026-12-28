/**
 * Persistent storage for Phase 2 cross-surface user preferences (`user_preferences`),
 * lightweight cross-device session catalog (`session_catalog`), and hosted web
 * workspaces (`web_workspaces`).
 * Portable across SQLite and PostgreSQL (ADR-0005).
 * @module @dsmatrix/server/web-workspace-store
 */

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

export interface WebWorkspaceRow {
  id: string
  tenant_id: string
  user_id: string
  device_id: string | null
  workspace_kind?: WebWorkspaceKind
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

export function createWebWorkspaceStore(db: Db, tenantId: string, publicUrl: string) {
  const originBase = new URL(publicUrl).origin
  const lastActivityWrite = new Map<string, number>()

  function formatWorkspace(
    row: WebWorkspaceRow,
    user?: { name?: string; email?: string | null },
  ): WebWorkspaceRecord {
    const kind: WebWorkspaceKind = row.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    return {
      id: row.id,
      userId: row.user_id,
      ...(user?.name !== undefined ? { userName: user.name } : {}),
      ...(user !== undefined ? { userEmail: user.email ?? null } : {}),
      deviceId: row.device_id,
      workspaceKind: kind,
      vncAvailable: kind === 'virtual_desktop' && row.status === 'running' && typeof row.vnc_internal_endpoint === 'string' && row.vnc_internal_endpoint !== '',
      status: row.status,
      volumeRef: row.volume_ref,
      diskQuotaBytes: Number(row.disk_quota_bytes),
      memoryLimitBytes: Number(row.memory_limit_bytes),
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
    const validated: Array<{
      dshSessionId: string
      title: string
      workspaceLabel: string | null
      preset: string | null
      turnCount: number
      updatedAt: number
      deletedAt: number | null
    }> = []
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
      const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt > 0
        ? Math.floor(entry.updatedAt)
        : now
      const deletedAt = entry.deletedAt === null || entry.deletedAt === undefined
        ? null
        : (typeof entry.deletedAt === 'number' && Number.isFinite(entry.deletedAt) && entry.deletedAt > 0 ? Math.floor(entry.deletedAt) : null)
      validated.push({ dshSessionId: sid, title, workspaceLabel, preset, turnCount, updatedAt, deletedAt })
    }
    if (validated.length === 0) return 0
    await db.transaction(async (tx) => {
      for (const item of validated) {
        const isPlaceholder = PLACEHOLDER_TITLES.has(item.title.toLowerCase()) || item.title === item.dshSessionId
        await tx.run(
          `INSERT INTO session_catalog (tenant_id, user_id, device_id, dsh_session_id, title, workspace_label, preset, turn_count, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (tenant_id, user_id, device_id, dsh_session_id) DO UPDATE SET
             title = CASE WHEN $11 = 1 AND session_catalog.title <> '' THEN session_catalog.title ELSE EXCLUDED.title END,
             workspace_label = COALESCE(EXCLUDED.workspace_label, session_catalog.workspace_label),
             preset = COALESCE(EXCLUDED.preset, session_catalog.preset),
             turn_count = CASE WHEN EXCLUDED.turn_count >= session_catalog.turn_count THEN EXCLUDED.turn_count ELSE session_catalog.turn_count END,
             updated_at = CASE WHEN EXCLUDED.updated_at >= session_catalog.updated_at THEN EXCLUDED.updated_at ELSE session_catalog.updated_at END,
             deleted_at = EXCLUDED.deleted_at`,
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
            isPlaceholder ? 1 : 0,
          ],
        )
      }
    })
    return validated.length
  }

  async function listSessionCatalog(
    userId: string,
    options: { limit?: number; includeDeleted?: boolean } = {},
  ): Promise<SessionCatalogEntry[]> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50))
    const whereDeleted = options.includeDeleted === true ? '' : 'AND s.deleted_at IS NULL'
    const rows = await db.all<SessionCatalogRow>(
      `SELECT s.dsh_session_id, s.device_id, d.hostname, d.device_kind,
              s.title, s.workspace_label, s.preset, s.turn_count, s.updated_at, s.deleted_at
       FROM session_catalog s
       LEFT JOIN devices d ON d.tenant_id = s.tenant_id AND d.id = s.device_id
       WHERE s.tenant_id = $1 AND s.user_id = $2 ${whereDeleted}
       ORDER BY s.updated_at DESC
       LIMIT $3`,
      [tenantId, userId, limit],
    )
    return rows.map((row) => ({
      dshSessionId: row.dsh_session_id,
      deviceId: row.device_id,
      ...(row.hostname !== null ? { deviceHostname: row.hostname } : {}),
      ...(row.device_kind !== null ? { deviceKind: row.device_kind as DeviceKind } : {}),
      title: row.title,
      workspaceLabel: row.workspace_label,
      preset: row.preset,
      turnCount: Number(row.turn_count),
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
      deletedAt: row.deleted_at !== null ? new Date(Number(row.deleted_at)).toISOString() : null,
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
      internalEndpoint?: string | null
      vncInternalEndpoint?: string | null
      lastActiveAt?: number | null
      startedAt?: number | null
      stoppedAt?: number | null
      expectedStatus?: WebWorkspaceStatus
    },
    now = Date.now(),
  ): Promise<WebWorkspaceRow | undefined> {
    const existing = await getWorkspace(id)
    if (existing === undefined) return undefined
    if (patch.expectedStatus !== undefined && existing.status !== patch.expectedStatus) return undefined
    const status = patch.status ?? existing.status
    const deviceId = patch.deviceId !== undefined ? patch.deviceId : existing.device_id
    const workspaceKind: WebWorkspaceKind = patch.workspaceKind ?? (existing.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
    const internalEndpoint = patch.internalEndpoint !== undefined ? patch.internalEndpoint : existing.internal_endpoint
    const vncInternalEndpoint = patch.vncInternalEndpoint !== undefined ? patch.vncInternalEndpoint : (existing.vnc_internal_endpoint ?? null)
    const lastActiveAt = patch.lastActiveAt !== undefined ? patch.lastActiveAt : existing.last_active_at
    const startedAt = patch.startedAt !== undefined ? patch.startedAt : existing.started_at
    const stoppedAt = patch.stoppedAt !== undefined ? patch.stoppedAt : existing.stopped_at
    const params: Param[] = [status, deviceId, workspaceKind, internalEndpoint, vncInternalEndpoint, lastActiveAt, startedAt, stoppedAt, now, tenantId, id]
    let whereExtra = ''
    if (patch.expectedStatus !== undefined) {
      params.push(patch.expectedStatus)
      whereExtra = ` AND status = $${String(params.length)}`
    }
    const updated = await db.run(
      `UPDATE web_workspaces
       SET status = $1, device_id = $2, workspace_kind = $3, internal_endpoint = $4, vnc_internal_endpoint = $5, last_active_at = $6, started_at = $7, stopped_at = $8, updated_at = $9
       WHERE tenant_id = $10 AND id = $11${whereExtra}`,
      params,
    )
    if (patch.expectedStatus !== undefined && updated === 0) return undefined
    return getWorkspace(id)
  }

  async function countActiveWorkspaces(): Promise<number> {
    const row = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM web_workspaces WHERE tenant_id = $1 AND status IN ('starting', 'running')",
      [tenantId],
    )
    return Number(row?.n ?? 0)
  }

  async function deleteWorkspaceRow(id: string): Promise<boolean> {
    const deleted = await db.run('DELETE FROM web_workspaces WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    lastActivityWrite.delete(id)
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

  async function listWorkspaces(options: { status?: WebWorkspaceStatus; limit?: number; offset?: number } = {}): Promise<WebWorkspaceRecord[]> {
    const limit = Math.max(1, Math.min(500, options.limit ?? 100))
    const offset = Math.max(0, options.offset ?? 0)
    const params: Param[] = [tenantId]
    let where = 'WHERE w.tenant_id = $1'
    if (options.status !== undefined) {
      params.push(options.status)
      where += ` AND w.status = $${String(params.length)}`
    }
    params.push(limit, offset)
    const rows = await db.all<WebWorkspaceRow & { user_name: string | null; user_email: string | null }>(
      `SELECT w.*, u.name AS user_name, u.email AS user_email
       FROM web_workspaces w
       LEFT JOIN users u ON u.tenant_id = w.tenant_id AND u.id = w.user_id
       ${where}
       ORDER BY w.updated_at DESC
       LIMIT $${String(params.length - 1)} OFFSET $${String(params.length)}`,
      params,
    )
    return rows.map((row) => formatWorkspace(row, {
      ...(row.user_name !== null ? { name: row.user_name } : {}),
      email: row.user_email,
    }))
  }

  async function listIdleRunningWorkspaces(idleBeforeMs: number): Promise<WebWorkspaceRow[]> {
    return db.all<WebWorkspaceRow>(
      `SELECT w.* FROM web_workspaces w
       WHERE w.tenant_id = $1
         AND w.status = 'running'
         AND COALESCE(w.last_active_at, w.started_at, w.updated_at) <= $2
         AND NOT EXISTS (
           SELECT 1 FROM task_runs r
           WHERE r.tenant_id = w.tenant_id
             AND r.user_id = w.user_id
             AND r.device_id = w.device_id
             AND r.status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         )
       ORDER BY COALESCE(w.last_active_at, w.updated_at) ASC
       LIMIT 50`,
      [tenantId, idleBeforeMs],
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
    deleteWorkspaceRow,
    touchWorkspaceActivity,
    listWorkspaces,
    listIdleRunningWorkspaces,
    listSleepingWorkspacesDueForSchedule,
  }
}

export type WebWorkspaceStore = ReturnType<typeof createWebWorkspaceStore>
