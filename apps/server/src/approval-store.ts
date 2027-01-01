/**
 * Persistent storage and long-poll coordination for Phase 3 remote approvals,
 * interactive user questions, and desktop takeover requests (`approval_requests`).
 * Portable across SQLite and PostgreSQL (ADR-0005).
 * @module @dsmatrix/server/approval-store
 */

import { randomBytes, randomInt, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  APPROVAL_REQUEST_KINDS, APPROVAL_REQUEST_STATUSES, isApprovalIntentPayload, MAX_DECISION_JSON_BYTES, normalizeDecisionAnswers,
  type ApprovalRequestKind, type ApprovalRequestRecord, type ApprovalRequestStatus, type CreateApprovalRequestInput, type DecideApprovalRequestInput, type DeviceKind,
} from '@dsmatrix/protocol'
import { BUILTIN_HIGH_CONFIDENCE_DLP_RULES, compileDlpEngine, type CompiledDlpEngine } from '@dsmatrix/security-policy'
import { newId } from './crypto.ts'
import { retryTransaction, type Db, type Param } from './db.ts'
import { HttpError } from './http.ts'

const MAX_PAYLOAD_BYTES = 32 * 1024
const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 300
const MIN_TIMEOUT_SECONDS = 15
const MAX_TIMEOUT_SECONDS = 3600
const MAX_WAIT_MS = 25_000
const SHA256_RE = /^[0-9a-f]{64}$/u
const SENSITIVE_KEY_RE = /(?:password|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)/iu
const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

function generateShortCode(length = 6): string {
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out += SHORT_CODE_ALPHABET[randomInt(0, SHORT_CODE_ALPHABET.length)] ?? 'A'
  }
  return out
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

export interface ApprovalRequestRow {
  id: string
  short_code?: string | null
  tenant_id: string
  run_id: string | null
  user_id: string
  approver_user_id: string | null
  device_id: string | null
  runner_id: string | null
  kind: ApprovalRequestKind
  tool_name: string | null
  reason: string
  payload_json: string
  screenshot_sha256: string | null
  status: ApprovalRequestStatus
  decision_json: string | null
  decided_by: string | null
  created_at: number
  expires_at: number
  decided_at: number | null
}

export interface ApprovalActor {
  readonly userId: string
  readonly runnerId?: string
  readonly isAdmin?: boolean
  readonly isAuditor?: boolean
  readonly canManageSystem?: boolean
  readonly canManageSecurity?: boolean
  readonly ownedServiceAccountIds?: readonly string[]
}

export interface ApprovalStoreOptions {
  readonly defaultTakeoverTimeoutSeconds?: number
  readonly dlpHmacSecret?: string
  readonly getTenantDlpEngine?: () => Promise<CompiledDlpEngine | undefined>
  readonly onDecision?: (row: ApprovalRequestRow) => void
  readonly onExpired?: (row: ApprovalRequestRow) => void
  readonly onBroadcastWake?: (approvalId: string) => void
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (raw === null || raw === undefined || raw === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_malformedJson) {
    // Non-object or malformed stored JSON returns empty record.
    return {}
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>
  }
  return {}
}

export interface RedactTextFullResult {
  readonly ok: boolean
  readonly text: string
  readonly truncated: boolean
  readonly timedOut: boolean
}

const BUILTIN_APPROVAL_DLP = compileDlpEngine(BUILTIN_HIGH_CONFIDENCE_DLP_RULES)

function redactStringWithEngines(
  text: string,
  hmacKey: string,
  tenantEngine?: CompiledDlpEngine,
): string {
  const trimmed = text.length > 4096 ? text.slice(0, 4096) + '…' : text
  const first = BUILTIN_APPROVAL_DLP.scanText(trimmed, { hmacKey, actionOverride: 'redact' })
  let current = first.matches.length > 0 ? first.redactedText : trimmed
  if (tenantEngine !== undefined) {
    const second = tenantEngine.scanText(current, { hmacKey, actionOverride: 'redact' })
    if (second.matches.length > 0) current = second.redactedText
  }
  return current
}

function redactFullStringWithEngines(
  text: string,
  hmacKey: string,
  tenantEngine?: CompiledDlpEngine,
  options?: { readonly maxScanBytes?: number; readonly maxScanMs?: number },
): RedactTextFullResult {
  const scanOpts = {
    hmacKey,
    actionOverride: 'redact' as const,
    ...(options?.maxScanBytes !== undefined ? { maxScanBytes: options.maxScanBytes } : {}),
    ...(options?.maxScanMs !== undefined ? { maxScanMs: options.maxScanMs } : {}),
  }
  const first = BUILTIN_APPROVAL_DLP.scanText(text, scanOpts)
  let current = first.matches.length > 0 ? first.redactedText : text
  let truncated = first.truncated
  let timedOut = first.timedOut
  if (!truncated && !timedOut && tenantEngine !== undefined) {
    const second = tenantEngine.scanText(current, scanOpts)
    if (second.matches.length > 0) current = second.redactedText
    truncated = truncated || second.truncated
    timedOut = timedOut || second.timedOut
  }
  return {
    ok: !truncated && !timedOut,
    text: current,
    truncated,
    timedOut,
  }
}

function redactPayloadValue(
  value: unknown,
  hmacKey: string,
  tenantEngine?: CompiledDlpEngine,
  depth = 0,
): unknown {
  if (depth > 8) return '[truncated]'
  if (typeof value === 'string') {
    return redactStringWithEngines(value, hmacKey, tenantEngine)
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => redactPayloadValue(item, hmacKey, tenantEngine, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      if (count >= 64) break
      count += 1
      const safeKey = redactStringWithEngines(k, hmacKey, tenantEngine)
      if (SENSITIVE_KEY_RE.test(k)) {
        out[safeKey] = '[REDACTED]'
      } else {
        out[safeKey] = redactPayloadValue(v, hmacKey, tenantEngine, depth + 1)
      }
    }
    return out
  }
  return value
}

export function redactApprovalPayload(
  payload: unknown,
  options: { hmacKey?: string; tenantEngine?: CompiledDlpEngine } = {},
): Record<string, unknown> {
  if (payload === null || payload === undefined || typeof payload !== 'object' || Array.isArray(payload)) {
    return {}
  }
  const hmacKey = options.hmacKey ?? 'approval-payload-redact'
  const redacted = redactPayloadValue(payload, hmacKey, options.tenantEngine) as Record<string, unknown>
  const serialized = JSON.stringify(redacted)
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_PAYLOAD_BYTES) return redacted
  return { truncated: true, preview: serialized.slice(0, 4096) }
}

function isActionAllowedForKind(kind: ApprovalRequestKind, action: DecideApprovalRequestInput['action'], payload?: Record<string, unknown>): boolean {
  switch (kind) {
    case 'tool_approval': return action === 'approve' || action === 'deny' || action === 'cancel'
    case 'user_question':
      if (isApprovalIntentPayload(payload)) return action === 'approve' || action === 'deny' || action === 'cancel'
      return action === 'answer' || action === 'approve' || action === 'deny' || action === 'cancel'
    case 'desktop_takeover': return action === 'resume' || action === 'approve' || action === 'cancel'
    default: return false
  }
}

export function deriveRunStatusFromPendingKinds(
  kinds: readonly string[],
): 'running' | 'awaiting_approval' | 'awaiting_takeover' {
  if (kinds.length === 0) return 'running'
  if (kinds.includes('desktop_takeover')) return 'awaiting_takeover'
  return 'awaiting_approval'
}

export function createApprovalStore(db: Db, tenantId: string, options: ApprovalStoreOptions = {}) {
  const events = new EventEmitter()
  events.setMaxListeners(512)
  const defaultTakeoverTimeout = options.defaultTakeoverTimeoutSeconds ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS
  const derivedHmacKey = createHmac('sha256', options.dlpHmacSecret ?? randomBytes(32).toString('hex'))
    .update(`dsmatrix:approval-dlp:${tenantId}`)
    .digest('hex')

  function notifyLocalWake(approvalId: string): void {
    events.emit(`wake:${approvalId}`)
  }

  async function redactText(text: string): Promise<string> {
    const tenantEngine = options.getTenantDlpEngine !== undefined
      ? await options.getTenantDlpEngine().catch(() => undefined)
      : undefined
    return redactStringWithEngines(text, derivedHmacKey, tenantEngine)
  }

  async function redactTextFull(
    text: string,
    scanOptions?: { readonly maxScanBytes?: number; readonly maxScanMs?: number },
  ): Promise<RedactTextFullResult> {
    let tenantEngine: CompiledDlpEngine | undefined
    if (options.getTenantDlpEngine !== undefined) {
      try {
        tenantEngine = await options.getTenantDlpEngine()
      } catch (err: unknown) {
        console.warn('[approval-store] failed to load tenant DLP engine for redactTextFull:', err)
        return { ok: false, text: '', truncated: false, timedOut: false }
      }
    }
    return redactFullStringWithEngines(text, derivedHmacKey, tenantEngine, scanOptions)
  }

  async function recordScreenshotUpload(sha256: string, uploadedBy: string, runId?: string | null, now = Date.now()): Promise<void> {
    await db.run(
      `INSERT INTO approval_screenshot_uploads (tenant_id, sha256, uploaded_by, run_id, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, sha256, uploaded_by) DO UPDATE SET
         run_id = COALESCE(EXCLUDED.run_id, approval_screenshot_uploads.run_id),
         created_at = EXCLUDED.created_at`,
      [tenantId, sha256.toLowerCase(), uploadedBy, runId ?? null, now],
    )
  }

  async function syncRunStatusFromPendingApprovals(tx: Db, runId: string): Promise<void> {
    const locked = await tx.run(
      `UPDATE task_runs
       SET status = status
       WHERE tenant_id = $1 AND id = $2 AND cancelled = 0
         AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, runId],
    )
    if (locked !== 1) return
    const pendingKinds = await tx.all<{ kind: string }>(
      "SELECT DISTINCT kind FROM approval_requests WHERE tenant_id = $1 AND run_id = $2 AND status = 'pending'",
      [tenantId, runId],
    )
    const nextStatus = deriveRunStatusFromPendingKinds(pendingKinds.map((r) => r.kind))
    await tx.run(
      `UPDATE task_runs
       SET status = $1
       WHERE tenant_id = $2 AND id = $3 AND cancelled = 0
         AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [nextStatus, tenantId, runId],
    )
  }

  async function hydrateRows(rows: readonly ApprovalRequestRow[]): Promise<ApprovalRequestRecord[]> {
    if (rows.length === 0) return []
    const userIds = new Set<string>()
    const deviceIds = new Set<string>()
    for (const row of rows) {
      userIds.add(row.user_id)
      if (row.approver_user_id !== null) userIds.add(row.approver_user_id)
      if (row.decided_by !== null) userIds.add(row.decided_by)
      if (row.device_id !== null) deviceIds.add(row.device_id)
    }
    const userNames = new Map<string, string>()
    const userKinds = new Map<string, 'human' | 'service'>()
    if (userIds.size > 0) {
      const idList = [...userIds]
      const placeholders = idList.map((_, idx) => '$' + String(idx + 2)).join(', ')
      const uRows = await db.all<{ id: string; name: string; account_kind: string | null }>(
        `SELECT id, name, account_kind FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
        [tenantId, ...idList],
      )
      for (const u of uRows) {
        userNames.set(u.id, u.name)
        userKinds.set(u.id, u.account_kind === 'service' ? 'service' : 'human')
      }
    }
    const deviceKinds = new Map<string, DeviceKind>()
    const vncByDevice = new Map<string, { workspaceId: string; vncAvailable: boolean }>()
    if (deviceIds.size > 0) {
      const idList = [...deviceIds]
      const placeholders = idList.map((_, idx) => '$' + String(idx + 2)).join(', ')
      const dRows = await db.all<{ id: string; device_kind: string | null }>(
        `SELECT id, device_kind FROM devices WHERE tenant_id = $1 AND id IN (${placeholders})`,
        [tenantId, ...idList],
      )
      for (const d of dRows) {
        const kind = (d.device_kind ?? 'desktop') as DeviceKind
        deviceKinds.set(d.id, kind)
      }
      const wsRows = await db.all<{
        id: string
        device_id: string | null
        workspace_kind: string | null
        status: string
        vnc_internal_endpoint: string | null
      }>(
        `SELECT id, device_id, workspace_kind, status, vnc_internal_endpoint
         FROM web_workspaces
         WHERE tenant_id = $1 AND device_id IN (${placeholders})`,
        [tenantId, ...idList],
      )
      for (const ws of wsRows) {
        if (ws.device_id !== null) {
          const available = ws.workspace_kind === 'virtual_desktop'
            && ws.status === 'running'
            && ws.vnc_internal_endpoint !== null
            && ws.vnc_internal_endpoint !== ''
          vncByDevice.set(ws.device_id, { workspaceId: ws.id, vncAvailable: available })
        }
      }
    }
    const now = Date.now()
    return rows.map((row) => {
      const deviceKind = row.device_id !== null ? (deviceKinds.get(row.device_id) ?? null) : null
      const vncMeta = row.device_id !== null ? vncByDevice.get(row.device_id) : undefined
      const vncActive = row.kind === 'desktop_takeover'
        && row.status === 'pending'
        && Number(row.expires_at) > now
        && vncMeta?.vncAvailable === true
      const userName = userNames.get(row.user_id)
      const approverName = row.approver_user_id !== null ? (userNames.get(row.approver_user_id) ?? null) : null
      const decidedByName = row.decided_by !== null ? (userNames.get(row.decided_by) ?? null) : null
      return {
        id: row.id,
        shortCode: row.short_code ?? null,
        runId: row.run_id,
        userId: row.user_id,
        ...(userName !== undefined ? { userName } : {}),
        subjectAccountKind: userKinds.get(row.user_id) ?? 'human',
        approverUserId: row.approver_user_id,
        approverName,
        deviceId: row.device_id,
        deviceKind,
        runnerId: row.runner_id,
        kind: row.kind,
        toolName: row.tool_name,
        reason: row.reason,
        payload: parseJsonObject(row.payload_json),
        screenshotSha256: row.screenshot_sha256,
        status: row.status,
        decision: row.decision_json !== null ? parseJsonObject(row.decision_json) : null,
        decidedBy: row.decided_by,
        decidedByName,
        vncAvailable: vncActive,
        vncPath: vncActive && row.device_id !== null
          ? `/v1/computer-nodes/${encodeURIComponent(row.device_id)}/vnc?approvalId=${encodeURIComponent(row.id)}`
          : null,
        createdAt: new Date(Number(row.created_at)).toISOString(),
        expiresAt: new Date(Number(row.expires_at)).toISOString(),
        decidedAt: row.decided_at !== null ? new Date(Number(row.decided_at)).toISOString() : null,
      }
    })
  }

  async function getApprovalRow(id: string): Promise<ApprovalRequestRow | undefined> {
    return db.get<ApprovalRequestRow>(
      'SELECT * FROM approval_requests WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
  }

  async function getApproval(id: string): Promise<ApprovalRequestRecord | undefined> {
    const row = await getApprovalRow(id)
    if (row === undefined) return undefined
    const [hydrated] = await hydrateRows([row])
    return hydrated
  }

  async function createApproval(
    userId: string,
    input: CreateApprovalRequestInput,
    now = Date.now(),
    extra: {
      uploadedBy?: string
      requireActiveExecution?: boolean
      expectedRunnerId?: string
      expectedLeaseToken?: string
    } = {},
  ): Promise<ApprovalRequestRecord> {
    if (!(APPROVAL_REQUEST_KINDS as readonly string[]).includes(input.kind)) {
      throw new HttpError(400, 'invalid_approval_kind', 'invalid approval request kind')
    }
    const rawReason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (rawReason === '' || rawReason.length > 2000) {
      throw new HttpError(400, 'invalid_reason', 'reason must be 1..2000 characters')
    }
    const toolName = input.toolName !== undefined && input.toolName !== null && input.toolName.trim() !== ''
      ? input.toolName.trim().slice(0, 128)
      : null
    let screenshotSha256: string | null = null
    if (input.screenshotSha256 !== undefined && input.screenshotSha256 !== null && input.screenshotSha256.trim() !== '') {
      const normalized = input.screenshotSha256.trim().toLowerCase()
      if (!SHA256_RE.test(normalized)) {
        throw new HttpError(400, 'invalid_screenshot_sha256')
      }
      const uploaderKey = extra.uploadedBy ?? userId
      const uploadRecord = await db.get<{ sha256: string }>(
        'SELECT sha256 FROM approval_screenshot_uploads WHERE tenant_id = $1 AND sha256 = $2 AND uploaded_by = $3',
        [tenantId, normalized, uploaderKey],
      )
      if (uploadRecord === undefined) {
        throw new HttpError(403, 'screenshot_not_owned', 'referenced screenshot was not uploaded by this caller')
      }
      const blob = await db.get<{ sha256: string }>(
        'SELECT sha256 FROM artifact_blobs WHERE tenant_id = $1 AND sha256 = $2',
        [tenantId, normalized],
      )
      if (blob === undefined) {
        throw new HttpError(400, 'screenshot_not_found', 'referenced screenshot blob does not exist')
      }
      await db.run(
        'UPDATE artifact_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3',
        [now, tenantId, normalized],
      )
      screenshotSha256 = normalized
    }
    const fallbackTimeout = input.kind === 'desktop_takeover'
      ? defaultTakeoverTimeout
      : DEFAULT_APPROVAL_TIMEOUT_SECONDS
    const rawTimeout = input.timeoutSeconds ?? fallbackTimeout
    if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout)) {
      throw new HttpError(400, 'invalid_timeout_seconds', 'timeoutSeconds must be a finite number')
    }
    const timeoutSeconds = Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.round(rawTimeout)))
    const expiresAt = now + timeoutSeconds * 1000

    const tenantEngine = options.getTenantDlpEngine !== undefined
      ? await options.getTenantDlpEngine().catch(() => undefined)
      : undefined
    const reason = redactStringWithEngines(rawReason, derivedHmacKey, tenantEngine).slice(0, 2000)
    const payload = redactApprovalPayload(input.payload, { hmacKey: derivedHmacKey, tenantEngine })
    const id = newId('apr')

    let approverUserId: string | null = input.approverUserId !== undefined ? input.approverUserId : null
    if (approverUserId !== null) {
      const approverRow = await db.get<{ id: string; status: string; account_kind: string }>(
        'SELECT id, status, account_kind FROM users WHERE tenant_id = $1 AND id = $2',
        [tenantId, approverUserId],
      )
      if (approverRow === undefined || approverRow.status !== 'active' || approverRow.account_kind !== 'human') {
        throw new HttpError(400, 'invalid_approver', 'approver must be an active human member')
      }
    } else {
      const ownerRow = await db.get<{ account_kind: string; owner_user_id: string | null; status: string }>(
        'SELECT account_kind, owner_user_id, status FROM users WHERE tenant_id = $1 AND id = $2',
        [tenantId, userId],
      )
      if (ownerRow?.account_kind === 'service') {
        if (ownerRow.owner_user_id !== null) {
          const humanOwner = await db.get<{ status: string }>(
            "SELECT status FROM users WHERE tenant_id = $1 AND id = $2 AND account_kind = 'human'",
            [tenantId, ownerRow.owner_user_id],
          )
          approverUserId = humanOwner?.status === 'active' ? ownerRow.owner_user_id : null
        }
      } else if (ownerRow?.status === 'active') {
        approverUserId = userId
      }
    }

    const normalizedRunId = input.runId !== undefined && input.runId !== null && input.runId !== ''
      ? input.runId
      : null
    let shortCode = generateShortCode(6)
    let inserted = false
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await retryTransaction(db, async (tx) => {
          if (normalizedRunId !== null) {
            // Lock task_runs before approval_requests to maintain consistent lock order with completeRun/decideApproval,
            // and reject terminal, cancelled, or unleased runs atomically inside the locked transaction.
            const allowedStatusesSql = extra.requireActiveExecution === true
              ? "('leased', 'running', 'awaiting_approval', 'awaiting_takeover')"
              : "('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')"
            const lockParams: Param[] = [tenantId, normalizedRunId]
            let lockSql = `UPDATE task_runs SET status = status WHERE tenant_id = $1 AND id = $2 AND cancelled = 0 AND status IN ${allowedStatusesSql}`
            if (extra.expectedRunnerId !== undefined) {
              lockParams.push(extra.expectedRunnerId)
              lockSql += ` AND runner_id = $${String(lockParams.length)}`
            }
            if (extra.expectedLeaseToken !== undefined) {
              lockParams.push(extra.expectedLeaseToken)
              lockSql += ` AND lease_token = $${String(lockParams.length)}`
              lockParams.push(now)
              lockSql += ` AND (lease_expires_at IS NULL OR lease_expires_at > $${String(lockParams.length)})`
            }
            const lockedRun = await tx.run(lockSql, lockParams)
            if (lockedRun !== 1) {
              throw new HttpError(409, 'run_not_active', 'cannot create approval for inactive, cancelled, or unleased run')
            }
          }
          await tx.run(
            `INSERT INTO approval_requests (
               id, tenant_id, short_code, run_id, user_id, approver_user_id, device_id, runner_id,
               kind, tool_name, reason, payload_json, screenshot_sha256,
               status, decision_json, decided_by, created_at, expires_at, decided_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending', NULL, NULL, $14, $15, NULL)`,
            [
              id,
              tenantId,
              shortCode,
              normalizedRunId,
              userId,
              approverUserId,
              input.deviceId ?? null,
              input.runnerId ?? null,
              input.kind,
              toolName,
              reason,
              JSON.stringify(payload),
              screenshotSha256,
              now,
              expiresAt,
            ],
          )
          if (normalizedRunId !== null) {
            await syncRunStatusFromPendingApprovals(tx, normalizedRunId)
          }
        }, { isolation: 'read_committed' })
        inserted = true
        break
      } catch (err) {
        if (isUniqueConstraintError(err) && attempt < 7) {
          shortCode = generateShortCode(6)
          continue
        }
        throw err
      }
    }
    if (!inserted) {
      throw new Error('failed to allocate unique approval short code')
    }

    const created = await getApproval(id)
    if (created === undefined) throw new Error('failed to read created approval request')
    return created
  }

  async function getSubjectAccountKind(userId: string): Promise<'human' | 'service'> {
    const row = await db.get<{ account_kind: string | null }>(
      'SELECT account_kind FROM users WHERE tenant_id = $1 AND id = $2',
      [tenantId, userId],
    )
    return row?.account_kind === 'service' ? 'service' : 'human'
  }

  async function listApprovals(filter: {
    status?: ApprovalRequestStatus
    userId?: string
    approverUserId?: string
    ownedServiceAccountIds?: readonly string[]
    includeUnassignedForAdmin?: boolean
    adminScopeForUserId?: string
    runId?: string
    kind?: ApprovalRequestKind
    sort?: 'expires_asc' | 'created_desc'
    cursor?: { ts: number; id: string }
    limit?: number
  } = {}): Promise<ApprovalRequestRecord[]> {
    const limit = Math.max(1, Math.min(201, filter.limit ?? 100))
    const sortMode: 'expires_asc' | 'created_desc' = filter.sort ?? (filter.status === 'pending' ? 'expires_asc' : 'created_desc')
    const params: Param[] = [tenantId]
    const clauses: string[] = ['ar.tenant_id = $1']
    let joinSql = ''
    if (filter.status !== undefined) {
      if (!(APPROVAL_REQUEST_STATUSES as readonly string[]).includes(filter.status)) {
        throw new HttpError(400, 'invalid_status')
      }
      params.push(filter.status)
      clauses.push(`ar.status = $${String(params.length)}`)
    }
    if (filter.runId !== undefined && filter.runId !== '') {
      params.push(filter.runId)
      clauses.push(`ar.run_id = $${String(params.length)}`)
    }
    if (filter.kind !== undefined) {
      params.push(filter.kind)
      clauses.push(`ar.kind = $${String(params.length)}`)
    }
    if (filter.adminScopeForUserId !== undefined) {
      joinSql = 'INNER JOIN users u_subj ON u_subj.tenant_id = ar.tenant_id AND u_subj.id = ar.user_id'
      params.push(filter.adminScopeForUserId)
      const pIdx = String(params.length)
      clauses.push(`(u_subj.account_kind = 'service' OR ar.approver_user_id IS NULL OR ar.user_id = $${pIdx} OR ar.approver_user_id = $${pIdx})`)
    } else if (filter.userId !== undefined && filter.approverUserId !== undefined) {
      const orParts: string[] = []
      params.push(filter.userId, filter.approverUserId)
      orParts.push(`ar.user_id = $${String(params.length - 1)}`, `ar.approver_user_id = $${String(params.length)}`)
      const ownedSvcIds = (filter.ownedServiceAccountIds ?? []).filter((id) => id.trim() !== '')
      if (ownedSvcIds.length > 0) {
        const placeholders = ownedSvcIds.map((svcId) => {
          params.push(svcId)
          return '$' + String(params.length)
        })
        params.push(filter.approverUserId)
        const approverIdx = String(params.length)
        orParts.push(`(ar.user_id IN (${placeholders.join(', ')}) AND (ar.approver_user_id IS NULL OR ar.approver_user_id = $${approverIdx}))`)
      }
      clauses.push(`(${orParts.join(' OR ')})`)
    } else if (filter.userId !== undefined) {
      params.push(filter.userId)
      clauses.push(`ar.user_id = $${String(params.length)}`)
    } else if (filter.approverUserId !== undefined) {
      if (filter.includeUnassignedForAdmin === true) {
        params.push(filter.approverUserId)
        clauses.push(`(ar.approver_user_id = $${String(params.length)} OR ar.approver_user_id IS NULL)`)
      } else {
        params.push(filter.approverUserId)
        clauses.push(`ar.approver_user_id = $${String(params.length)}`)
      }
    }
    if (filter.cursor !== undefined) {
      params.push(filter.cursor.ts, filter.cursor.id)
      const tsIdx = String(params.length - 1)
      const idIdx = String(params.length)
      if (sortMode === 'expires_asc') {
        clauses.push(`(ar.expires_at > $${tsIdx} OR (ar.expires_at = $${tsIdx} AND ar.id > $${idIdx}))`)
      } else {
        clauses.push(`(ar.created_at < $${tsIdx} OR (ar.created_at = $${tsIdx} AND ar.id < $${idIdx}))`)
      }
    }
    const orderBy = sortMode === 'expires_asc'
      ? 'ORDER BY ar.expires_at ASC, ar.id ASC'
      : 'ORDER BY ar.created_at DESC, ar.id DESC'
    params.push(limit)
    const rows = await db.all<ApprovalRequestRow>(
      `SELECT ar.* FROM approval_requests ar
       ${joinSql}
       WHERE ${clauses.join(' AND ')}
       ${orderBy}
       LIMIT $${String(params.length)}`,
      params,
    )
    return hydrateRows(rows)
  }

  async function countVisiblePendingApprovalsForAdmin(adminUserId: string, now = Date.now()): Promise<number> {
    const row = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM approval_requests ar
       INNER JOIN users u_subj ON u_subj.tenant_id = ar.tenant_id AND u_subj.id = ar.user_id
       WHERE ar.tenant_id = $1 AND ar.status = 'pending' AND ar.expires_at > $2
         AND (u_subj.account_kind = 'service' OR ar.approver_user_id IS NULL OR ar.user_id = $3 OR ar.approver_user_id = $3)`,
      [tenantId, now, adminUserId],
    )
    return Number(row?.n ?? 0)
  }

  function isApprovalVisibleToAdmin(
    row: Pick<ApprovalRequestRow, 'user_id' | 'approver_user_id'>,
    subjectAccountKind: 'human' | 'service',
    actor: ApprovalActor,
  ): boolean {
    if (actor.userId === row.user_id) return true
    if (row.approver_user_id !== null && actor.userId === row.approver_user_id) return true
    return subjectAccountKind === 'service' || row.approver_user_id === null
  }

  function isOwnedServiceAccountForActor(
    row: Pick<ApprovalRequestRow, 'user_id' | 'approver_user_id'>,
    subjectAccountKind: 'human' | 'service',
    actor: ApprovalActor,
  ): boolean {
    if (subjectAccountKind !== 'service') return false
    if (actor.ownedServiceAccountIds === undefined || !actor.ownedServiceAccountIds.includes(row.user_id)) return false
    return row.approver_user_id === null || row.approver_user_id === actor.userId
  }

  function canViewApprovalScreenshot(
    row: Pick<ApprovalRequestRow, 'user_id' | 'approver_user_id'>,
    subjectAccountKind: 'human' | 'service',
    actor: ApprovalActor,
  ): boolean {
    const isPureSecAdmin = actor.isAdmin === true && actor.canManageSecurity === true && actor.canManageSystem !== true
    if (isPureSecAdmin && (subjectAccountKind === 'service' || actor.userId !== row.user_id)) return false
    if (actor.userId === row.user_id) return true
    if (row.approver_user_id !== null && actor.userId === row.approver_user_id) return true
    if (subjectAccountKind === 'human') return false
    if (isOwnedServiceAccountForActor(row, subjectAccountKind, actor)) return true
    return actor.isAdmin === true
  }

  function canDecideApproval(
    row: Pick<ApprovalRequestRow, 'user_id' | 'approver_user_id' | 'runner_id' | 'kind'>,
    subjectAccountKind: 'human' | 'service',
    actor: ApprovalActor,
    action?: DecideApprovalRequestInput['action'],
  ): boolean {
    if (actor.runnerId !== undefined) {
      return row.runner_id !== null && actor.runnerId === row.runner_id && action === 'cancel'
    }
    if (actor.isAuditor === true) return false
    const isPureSecAdmin = actor.isAdmin === true && actor.canManageSecurity === true && actor.canManageSystem !== true
    if (isPureSecAdmin && subjectAccountKind === 'service') {
      return row.kind === 'tool_approval'
    }
    if (row.approver_user_id !== null && actor.userId === row.approver_user_id) return true
    if (actor.userId === row.user_id) {
      // Prevent subject from self-approving a tool_approval explicitly delegated to another approver.
      if (row.kind === 'tool_approval' && row.approver_user_id !== null && row.approver_user_id !== row.user_id) {
        return action === 'cancel'
      }
      return true
    }
    if (subjectAccountKind === 'human') {
      // Active human member approvals are private; admins can only cancel/deny orphaned offboarded pool entries.
      if (row.approver_user_id !== null) return false
      return actor.canManageSystem === true && (action === undefined || action === 'cancel' || action === 'deny')
    }
    if (isOwnedServiceAccountForActor(row, subjectAccountKind, actor)) return true
    if (actor.canManageSystem === true) return true
    if (actor.canManageSecurity === true && row.kind === 'tool_approval') return true
    return false
  }

  function canAccessTakeoverVnc(
    row: Pick<ApprovalRequestRow, 'kind' | 'status' | 'expires_at' | 'user_id' | 'approver_user_id'>,
    subjectAccountKind: 'human' | 'service',
    runTriggeredBy: string | null | undefined,
    actor: ApprovalActor,
    now = Date.now(),
  ): boolean {
    if (actor.isAuditor === true) return false
    if (row.kind !== 'desktop_takeover') return false
    if (row.status !== 'pending' || Number(row.expires_at) <= now) return false
    const isPureSecAdmin = actor.isAdmin === true && actor.canManageSecurity === true && actor.canManageSystem !== true
    if (isPureSecAdmin) return false
    if (actor.userId === row.user_id) return true
    if (runTriggeredBy !== undefined && runTriggeredBy !== null && actor.userId === runTriggeredBy) return true
    if (row.approver_user_id !== null && actor.userId === row.approver_user_id) return true
    if (isOwnedServiceAccountForActor(row, subjectAccountKind, actor)) return true
    if (subjectAccountKind === 'service' && row.approver_user_id === null && actor.canManageSystem === true) return true
    return false
  }

  function actionsForKind(kind: ApprovalRequestKind, payload?: Record<string, unknown>): Array<DecideApprovalRequestInput['action']> {
    switch (kind) {
      case 'tool_approval': return ['approve', 'deny', 'cancel']
      case 'user_question': return isApprovalIntentPayload(payload) ? ['approve', 'deny', 'cancel'] : ['answer', 'deny', 'cancel']
      case 'desktop_takeover': return ['resume', 'cancel']
    }
  }

  async function attachActorCapabilities(
    items: readonly ApprovalRequestRecord[],
    actor: ApprovalActor,
    now = Date.now(),
  ): Promise<ApprovalRequestRecord[]> {
    const runIds = [...new Set(items.map((item) => item.runId).filter((id): id is string => id !== null))]
    const runTriggerBy = new Map<string, string | null>()
    if (runIds.length > 0) {
      const ph = runIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
      const rows = await db.all<{ id: string; triggered_by: string | null }>(
        `SELECT id, triggered_by FROM task_runs WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...runIds],
      )
      for (const r of rows) runTriggerBy.set(r.id, r.triggered_by)
    }
    return items.map((item) => {
      const subjectAccountKind = item.subjectAccountKind ?? 'human'
      const pseudoRow = {
        kind: item.kind,
        status: item.status,
        expires_at: Date.parse(item.expiresAt) || 0,
        user_id: item.userId,
        approver_user_id: item.approverUserId,
        runner_id: item.runnerId,
      }
      const allowedActions = item.status === 'pending'
        ? actionsForKind(item.kind, item.payload).filter((a) => canDecideApproval(pseudoRow, subjectAccountKind, actor, a))
        : []
      const triggeredBy = item.runId !== null ? (runTriggerBy.get(item.runId) ?? null) : null
      const canOpenVnc = item.vncAvailable === true && canAccessTakeoverVnc(pseudoRow, subjectAccountKind, triggeredBy, actor, now)
      const canViewScreenshot = item.screenshotSha256 !== null && canViewApprovalScreenshot(pseudoRow, subjectAccountKind, actor)
      return {
        ...item,
        subjectAccountKind,
        canDecide: allowedActions.length > 0,
        allowedActions,
        canOpenVnc,
        canViewScreenshot,
      }
    })
  }

  async function decideApproval(
    id: string,
    actor: ApprovalActor,
    input: DecideApprovalRequestInput,
    now = Date.now(),
  ): Promise<ApprovalRequestRecord> {
    if (actor.isAuditor === true) {
      throw new HttpError(403, 'auditor_readonly', 'auditor cannot decide approvals')
    }
    const existing = await getApprovalRow(id)
    if (existing === undefined) throw new HttpError(404, 'approval_not_found')
    const existingPayload = parseJsonObject(existing.payload_json)
    if (!isActionAllowedForKind(existing.kind, input.action, existingPayload)) {
      throw new HttpError(400, 'invalid_decision_action', `action ${String(input.action)} is not valid for ${existing.kind}`)
    }
    const subjectAccountKind = await getSubjectAccountKind(existing.user_id)
    if (!canDecideApproval(existing, subjectAccountKind, actor, input.action)) {
      throw new HttpError(403, 'forbidden', 'not authorized to decide this approval request')
    }
    if (existing.status !== 'pending') {
      throw new HttpError(409, 'approval_already_decided', `approval is already ${existing.status}`)
    }

    let nextStatus: ApprovalRequestStatus
    switch (input.action) {
      case 'approve':
      case 'resume':
        nextStatus = 'approved'
        break
      case 'deny':
        nextStatus = 'denied'
        break
      case 'answer':
        nextStatus = 'answered'
        break
      case 'cancel':
        nextStatus = 'cancelled'
        break
      default:
        throw new HttpError(400, 'invalid_decision_action')
    }

    let normalizedAnswers: ReturnType<typeof normalizeDecisionAnswers> | undefined
    if (input.answers !== undefined) {
      normalizedAnswers = normalizeDecisionAnswers(input.answers)
      if (!normalizedAnswers.ok) throw new HttpError(400, normalizedAnswers.error, 'invalid answers payload')
    }
    const decisionObj: Record<string, unknown> = {
      action: input.action,
      ...(typeof input.note === 'string' && input.note.trim() !== '' ? { note: input.note.trim().slice(0, 1000) } : {}),
      ...(normalizedAnswers !== undefined && normalizedAnswers.ok ? { answers: normalizedAnswers.value } : {}),
    }
    const decisionJson = JSON.stringify(decisionObj)
    if (Buffer.byteLength(decisionJson, 'utf8') > MAX_DECISION_JSON_BYTES) throw new HttpError(400, 'decision_too_large', 'decision payload exceeds limit')

    const txResult = await retryTransaction(db, async (tx) => {
      if (existing.run_id !== null) {
        await tx.run(
          'UPDATE task_runs SET status = status WHERE tenant_id = $1 AND id = $2',
          [tenantId, existing.run_id],
        )
      }
      const cur = await tx.get<ApprovalRequestRow>(
        'SELECT * FROM approval_requests WHERE tenant_id = $1 AND id = $2',
        [tenantId, id],
      )
      if (cur === undefined) throw new HttpError(404, 'approval_not_found')
      if (cur.status !== 'pending') {
        throw new HttpError(409, 'approval_already_decided', `approval is already ${cur.status}`)
      }
      if (Number(cur.expires_at) <= now) {
        const expired = await tx.run(
          "UPDATE approval_requests SET status = 'expired', decided_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'pending'",
          [now, tenantId, id],
        )
        if (expired === 1 && cur.run_id !== null) {
          await syncRunStatusFromPendingApprovals(tx, cur.run_id)
        }
        return {
          outcome: 'expired' as const,
          row: expired === 1 ? { ...cur, status: 'expired' as const, decided_at: now } : undefined,
        }
      }
      const updated = await tx.run(
        `UPDATE approval_requests
         SET status = $1, decision_json = $2, decided_by = $3, decided_at = $4
         WHERE tenant_id = $5 AND id = $6 AND status = 'pending' AND expires_at > $7`,
        [nextStatus, decisionJson, actor.userId, now, tenantId, id, now],
      )
      if (updated !== 1) {
        throw new HttpError(409, 'approval_already_decided', 'approval state changed concurrently')
      }
      if (cur.run_id !== null) {
        await syncRunStatusFromPendingApprovals(tx, cur.run_id)
      }
      return {
        outcome: 'decided' as const,
        row: {
          ...cur,
          status: nextStatus,
          decision_json: decisionJson,
          decided_by: actor.userId,
          decided_at: now,
        },
      }
    }, { isolation: 'read_committed' })

    if (txResult.outcome === 'expired') {
      if (txResult.row !== undefined) {
        notifyLocalWake(id)
        options.onBroadcastWake?.(id)
        options.onExpired?.(txResult.row)
      }
      throw new HttpError(409, 'approval_expired', 'approval request has expired')
    }

    notifyLocalWake(id)
    options.onBroadcastWake?.(id)
    options.onDecision?.(txResult.row)

    const hydrated = await getApproval(id)
    if (hydrated === undefined) throw new Error('failed to load decided approval')
    return hydrated
  }

  async function waitForDecision(
    id: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ApprovalRequestRecord | undefined> {
    const initial = await getApprovalRow(id)
    if (initial === undefined) return undefined
    if (initial.status !== 'pending') {
      const [h] = await hydrateRows([initial])
      return h
    }
    const clampedWait = Math.max(0, Math.min(MAX_WAIT_MS, waitMs))
    const remainingToExpire = Math.max(0, Number(initial.expires_at) - Date.now())
    const effectiveWait = Math.min(clampedWait, remainingToExpire)
    if (effectiveWait > 0 && signal?.aborted !== true) {
      await new Promise<void>((resolveWait) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          events.off(`wake:${id}`, finish)
          signal?.removeEventListener('abort', finish)
          resolveWait()
        }
        const timer = setTimeout(finish, effectiveWait)
        timer.unref()
        events.once(`wake:${id}`, finish)
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
    const now = Date.now()
    const current = await getApprovalRow(id)
    if (current === undefined) return undefined
    if (current.status === 'pending' && Number(current.expires_at) <= now) {
      const expiredRow = await retryTransaction(db, async (tx) => {
        if (current.run_id !== null) {
          await tx.run(
            'UPDATE task_runs SET status = status WHERE tenant_id = $1 AND id = $2',
            [tenantId, current.run_id],
          )
        }
        const expired = await tx.run(
          "UPDATE approval_requests SET status = 'expired', decided_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'pending' AND expires_at <= $1",
          [now, tenantId, id],
        )
        if (expired !== 1) return undefined
        if (current.run_id !== null) {
          await syncRunStatusFromPendingApprovals(tx, current.run_id)
        }
        return { ...current, status: 'expired' as const, decided_at: now }
      }, { isolation: 'read_committed' })
      if (expiredRow !== undefined) {
        notifyLocalWake(id)
        options.onBroadcastWake?.(id)
        options.onExpired?.(expiredRow)
      }
    }
    return getApproval(id)
  }

  async function expirePendingApprovals(now = Date.now()): Promise<ApprovalRequestRow[]> {
    const overdue = await db.all<ApprovalRequestRow>(
      "SELECT * FROM approval_requests WHERE tenant_id = $1 AND status = 'pending' AND expires_at <= $2 LIMIT 100",
      [tenantId, now],
    )
    const expiredRows: ApprovalRequestRow[] = []
    for (const row of overdue) {
      const nextRow = await retryTransaction(db, async (tx) => {
        if (row.run_id !== null) {
          await tx.run(
            'UPDATE task_runs SET status = status WHERE tenant_id = $1 AND id = $2',
            [tenantId, row.run_id],
          )
        }
        const updated = await tx.run(
          "UPDATE approval_requests SET status = 'expired', decided_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'pending' AND expires_at <= $1",
          [now, tenantId, row.id],
        )
        if (updated !== 1) return undefined
        if (row.run_id !== null) {
          await syncRunStatusFromPendingApprovals(tx, row.run_id)
        }
        return { ...row, status: 'expired' as const, decided_at: now }
      }, { isolation: 'read_committed' })
      if (nextRow !== undefined) {
        expiredRows.push(nextRow)
        notifyLocalWake(row.id)
        options.onBroadcastWake?.(row.id)
        options.onExpired?.(nextRow)
      }
    }
    return expiredRows
  }

  async function cancelPendingApprovalsForRunInTx(
    tx: Db,
    runId: string,
    reason = 'run_ended',
    now = Date.now(),
  ): Promise<ApprovalRequestRow[]> {
    const pending = await tx.all<ApprovalRequestRow>(
      "SELECT * FROM approval_requests WHERE tenant_id = $1 AND run_id = $2 AND status = 'pending'",
      [tenantId, runId],
    )
    const cancelled: ApprovalRequestRow[] = []
    const decisionJson = JSON.stringify({ action: 'cancel', note: reason })
    for (const row of pending) {
      const updated = await tx.run(
        "UPDATE approval_requests SET status = 'cancelled', decision_json = $1, decided_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'pending'",
        [decisionJson, now, tenantId, row.id],
      )
      if (updated === 1) {
        cancelled.push({ ...row, status: 'cancelled', decision_json: decisionJson, decided_at: now })
      }
    }
    return cancelled
  }

  function emitCancelledApprovals(rows: readonly ApprovalRequestRow[]): void {
    for (const row of rows) {
      notifyLocalWake(row.id)
      options.onBroadcastWake?.(row.id)
      options.onDecision?.(row)
    }
  }

  async function cancelPendingApprovalsForRun(runId: string, reason = 'run_ended', now = Date.now()): Promise<ApprovalRequestRow[]> {
    const cancelled = await retryTransaction(
      db,
      (tx) => cancelPendingApprovalsForRunInTx(tx, runId, reason, now),
      { isolation: 'read_committed' },
    )
    emitCancelledApprovals(cancelled)
    return cancelled
  }

  async function reassignApprovalsForOffboard(userId: string): Promise<string[]> {
    const pending = await db.all<{ id: string }>(
      "SELECT id FROM approval_requests WHERE tenant_id = $1 AND status = 'pending' AND approver_user_id = $2",
      [tenantId, userId],
    )
    if (pending.length === 0) return []
    await db.run(
      "UPDATE approval_requests SET approver_user_id = NULL WHERE tenant_id = $1 AND status = 'pending' AND approver_user_id = $2",
      [tenantId, userId],
    )
    return pending.map((r) => r.id)
  }

  async function findActiveTakeoverForDevice(deviceId: string, approvalId?: string, now = Date.now()): Promise<ApprovalRequestRow | undefined> {
    if (approvalId !== undefined && approvalId !== '') {
      return db.get<ApprovalRequestRow>(
        "SELECT * FROM approval_requests WHERE tenant_id = $1 AND id = $2 AND device_id = $3 AND kind = 'desktop_takeover' AND status = 'pending' AND expires_at > $4",
        [tenantId, approvalId, deviceId, now],
      )
    }
    return db.get<ApprovalRequestRow>(
      "SELECT * FROM approval_requests WHERE tenant_id = $1 AND device_id = $2 AND kind = 'desktop_takeover' AND status = 'pending' AND expires_at > $3 ORDER BY created_at DESC LIMIT 1",
      [tenantId, deviceId, now],
    )
  }

  async function findPendingApprovalByShortCode(shortCode: string): Promise<ApprovalRequestRow | undefined> {
    const normalized = shortCode.trim().toUpperCase()
    if (normalized === '') return undefined
    return db.get<ApprovalRequestRow>(
      "SELECT * FROM approval_requests WHERE tenant_id = $1 AND short_code = $2 AND status = 'pending'",
      [tenantId, normalized],
    )
  }

  return {
    notifyLocalWake,
    redactText,
    redactTextFull,
    recordScreenshotUpload,
    getSubjectAccountKind,
    getApprovalRow,
    getApproval,
    findPendingApprovalByShortCode,
    createApproval,
    listApprovals,
    countVisiblePendingApprovalsForAdmin,
    isApprovalVisibleToAdmin,
    canViewApprovalScreenshot,
    canDecideApproval,
    canAccessTakeoverVnc,
    attachActorCapabilities,
    decideApproval,
    waitForDecision,
    expirePendingApprovals,
    cancelPendingApprovalsForRunInTx,
    emitCancelledApprovals,
    cancelPendingApprovalsForRun,
    reassignApprovalsForOffboard,
    findActiveTakeoverForDevice,
  }
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>
