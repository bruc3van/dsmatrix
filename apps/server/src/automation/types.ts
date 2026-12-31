import { createPublicKey, type KeyObject } from 'node:crypto'
import {
  ACTIVE_TASK_RUN_STATUSES,
  type NotifyPolicy,
  type OverlapPolicy,
  type RunnerStatus,
  type ScheduleKind,
  type ScheduleSourceKind,
  type TaskRunPermissionMode,
  type TaskRunStatus,
  type TaskRunTriggerKind,
} from '@dsmatrix/protocol'
import type { ApprovalStore } from '../approval-store.ts'
import type { Composer } from '../compose.ts'
import type { Sealer } from '../crypto.ts'
import type { Db } from '../db.ts'
import type { GatewayAdapter } from '../gateway.ts'
import { HttpError } from '../http.ts'
import type { KnowledgeStore } from '../knowledge-store.ts'
import type { Metering } from '../metering.ts'
import type { Store } from '../store.ts'

export const DEFAULT_LEASE_TTL_MS = 120_000
export const RUNNER_ONLINE_WINDOW_MS = 120_000
export const MAX_JOB_PROMPT_CHARS = 64_000
export const MAX_IM_PROMPT_APPEND_CHARS = 8_000
export const MAX_RUN_PROMPT_CHARS = MAX_JOB_PROMPT_CHARS + MAX_IM_PROMPT_APPEND_CHARS + 512
export const DEVICE_ONLINE_WINDOW_MS = 180_000
export const MAX_RUNNER_CONCURRENCY = 32
export const MAX_JOB_CONCURRENCY = 20
export const MAX_JOB_ATTEMPTS = 5
export const MIN_TIMEOUT_SECONDS = 30
export const MAX_TIMEOUT_SECONDS = 86_400
export const POLL_CANDIDATE_LIMIT = 50
export const POLL_MAX_PAGES = 20
export const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024
export const MAX_EVENTS_PER_RUN = 10_000
export const RUNNER_LAST_SEEN_THROTTLE_MS = 30_000
export const SECURITY_PROFILE_VALUES = ['relaxed', 'standard', 'strict'] as const
export const OVERLAP_VALUES = ['skip', 'queue'] as const
export const NOTIFY_VALUES = ['on_failure', 'always'] as const
export const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_TASK_RUN_STATUSES)

export const MAX_REVOKE_RETRIES_PER_TICK = 5
export const MAX_REVOKE_RETRY_BUDGET_MS = 15_000
export const MAX_REVOKE_RETRY_STATE_ENTRIES = 2000
export const REVOKE_RETRY_BASE_BACKOFF_MS = 60_000
export const REVOKE_RETRY_MAX_BACKOFF_MS = 15 * 60_000
export const MAX_POLL_CURSORS = 1_000
export const MAX_POST_ACTION_ATTEMPTS = 8
export const POST_ACTION_CLAIM_LEASE_MS = 30_000

export interface RunnerRow {
  id: string
  tenant_id: string
  department_id: string | null
  name: string
  public_key: string
  labels_json: string
  max_concurrency: number
  status: RunnerStatus
  version: string | null
  last_seen_at: number | null
  created_at: number
  revoked_at: number | null
}

export interface RunnerTokenRow {
  id: string
  tenant_id: string
  department_id: string | null
  name: string
  token_hash: string
  labels_json: string
  max_uses: number | null
  used_count: number
  expires_at: number | null
  created_by: string | null
  created_at: number
  revoked_at: number | null
}

export interface ScheduledJobRow {
  id: string
  tenant_id: string
  name: string
  source_kind: ScheduleSourceKind
  owner_user_id: string
  source_device_id: string | null
  external_schedule_id: string | null
  prompt: string
  schedule_kind: ScheduleKind
  schedule_expr: string
  time_zone: string
  target_device_id: string | null
  runner_labels_json: string
  allowed_models_json: string | null
  default_model: string | null
  allowed_mcp_ids_json: string
  allowed_skill_ids_json: string | null
  allowed_kb_space_ids_json: string
  kb_preload_files: number
  security_profile: 'relaxed' | 'standard' | 'strict'
  permission_mode: TaskRunPermissionMode
  max_concurrency: number
  overlap_policy: OverlapPolicy
  max_attempts: number
  timeout_seconds: number
  archive_kb_space_id: string | null
  archive_kb_prefix: string | null
  notify_policy: NotifyPolicy
  enabled: number
  next_run_at: number | null
  last_run_at: number | null
  last_run_status: string | null
  schedule_version?: number
  created_by: string | null
  created_at: number
  updated_at: number
}

export interface TaskRunRow {
  id: string
  tenant_id: string
  job_id: string | null
  trigger_kind: TaskRunTriggerKind
  triggered_by: string | null
  user_id: string
  runner_id: string | null
  device_id: string | null
  target_workspace_id?: string | null
  parent_run_id?: string | null
  handed_off_to_run_id?: string | null
  im_provider?: string | null
  im_chat_id?: string | null
  im_account_id?: string | null
  im_thread_id?: string | null
  im_session_id?: string | null
  im_session_version?: number | null
  im_queue_item_id?: string | null
  im_reply_handle_json?: string | null
  final_reply_text?: string | null
  required_labels_json: string
  allowed_models_json: string | null
  default_model: string | null
  allowed_mcp_ids_json: string | null
  allowed_skill_ids_json: string | null
  allowed_kb_space_ids_json: string | null
  kb_preload_files: number
  security_profile: 'relaxed' | 'standard' | 'strict'
  permission_mode?: TaskRunPermissionMode | null
  timeout_seconds?: number | null
  gateway_key_sealed: string | null
  gateway_key_hash: string | null
  dsh_session_id: string | null
  prompt: string
  status: TaskRunStatus
  attempt: number
  max_attempts: number
  lease_token: string | null
  lease_expires_at: number | null
  lease_heartbeat_at: number | null
  completed_lease_hash?: string | null
  exit_code: number | null
  exit_signal: string | null
  timed_out: number
  cancelled: number
  final_reason: string | null
  error_summary: string | null
  queued_at: number
  queue_entered_at?: number | null
  archive_kb_space_id?: string | null
  archive_kb_prefix?: string | null
  started_at: number | null
  finished_at: number | null
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cost_micros: number
  mcp_calls: number
  denial_count: number
}

export interface TaskRunEventRow {
  id: string
  tenant_id: string
  run_id: string
  dsh_session_id: string
  channel: 'ledger' | 'ops'
  format_version: number
  seq: number
  event_type: string
  severity: 'info' | 'warn' | 'error'
  payload_json: string
  occurred_at: number
  received_at: number
}

export function parseJsonStringArray(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return null
  }
}

export function normalizeLabels(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new HttpError(400, 'invalid_labels', 'labels must be an array of strings')
  const out = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new HttpError(400, 'invalid_labels', 'each label must be a string')
    const trimmed = item.trim().toLowerCase()
    if (trimmed === '') continue
    if (!/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(trimmed)) {
      throw new HttpError(400, 'invalid_labels', 'invalid label: ' + trimmed)
    }
    out.add(trimmed)
    if (out.size > 32) throw new HttpError(400, 'invalid_labels', 'at most 32 labels allowed')
  }
  return [...out].sort()
}

export function normalizeOptionalStringArray(raw: unknown, field: string, maxItems = 200): string[] | null {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) throw new HttpError(400, 'invalid_' + field, field + ' must be an array of strings')
  const out = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new HttpError(400, 'invalid_' + field, field + ' items must be strings')
    const trimmed = item.trim()
    if (trimmed === '') continue
    if (trimmed.length > 200) throw new HttpError(400, 'invalid_' + field, field + ' item too long')
    out.add(trimmed)
    if (out.size > maxItems) throw new HttpError(400, 'invalid_' + field, field + ' has too many items')
  }
  return [...out]
}

export const PERMISSION_RANK: Record<TaskRunPermissionMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

export function resolveEffectivePermissionMode(params: {
  queued?: TaskRunPermissionMode | null
  jobMode?: TaskRunPermissionMode | null
  disallowDangerFullAccess: boolean
  securityProfile: 'relaxed' | 'standard' | 'strict'
}): TaskRunPermissionMode {
  let mode: TaskRunPermissionMode
  if (params.queued !== null && params.queued !== undefined && params.jobMode !== null && params.jobMode !== undefined) {
    mode = PERMISSION_RANK[params.queued] <= PERMISSION_RANK[params.jobMode] ? params.queued : params.jobMode
  } else if (params.queued !== null && params.queued !== undefined) {
    mode = params.queued
  } else if (params.jobMode !== null && params.jobMode !== undefined) {
    mode = params.jobMode
  } else {
    mode = 'read-only'
  }
  if ((params.disallowDangerFullAccess || params.securityProfile === 'strict') && mode === 'danger-full-access') {
    return 'workspace-write'
  }
  return mode
}

export function resolveEffectiveTimeoutSeconds(queued?: number | null, jobTimeout?: number | null): number {
  const validQueued = typeof queued === 'number' && Number.isFinite(queued) && queued > 0 ? Math.floor(queued) : null
  const validJob = typeof jobTimeout === 'number' && Number.isFinite(jobTimeout) && jobTimeout > 0 ? Math.floor(jobTimeout) : null
  if (validQueued !== null && validJob !== null) return Math.min(validQueued, validJob)
  if (validQueued !== null) return validQueued
  if (validJob !== null) return validJob
  return 1800
}

export function isRunnerOnline(
  runner: Pick<RunnerRow, 'status' | 'last_seen_at'>,
  now = Date.now(),
): boolean {
  return runner.status === 'active'
    && runner.last_seen_at !== null
    && (now - Number(runner.last_seen_at)) <= RUNNER_ONLINE_WINDOW_MS
}

export function parseEd25519Spki(base64Key: string): { key: KeyObject; canonicalBase64: string } {
  let der: Buffer
  try {
    der = Buffer.from(base64Key, 'base64')
  } catch {
    throw new HttpError(400, 'invalid_public_key', 'publicKey must be base64 SPKI DER')
  }
  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new HttpError(400, 'invalid_public_key', 'invalid Ed25519 SPKI public key')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new HttpError(400, 'invalid_public_key', 'runner publicKey must be Ed25519')
  }
  return { key, canonicalBase64: key.export({ type: 'spki', format: 'der' }).toString('base64') }
}

export function datePrefix(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export interface AutomationStoreDeps {
  db: Db
  tenantId: string
  serverUrl: string
  artifactsDir: string
  store: Store
  composer: Composer
  metering: Metering
  knowledgeStore: KnowledgeStore
  gateway: GatewayAdapter | undefined
  sealer: Sealer
  approvalStore?: ApprovalStore
  leaseTtlMs?: number
  queueTimeoutMs?: number
  onRunTerminal?: (run: TaskRunRow) => Promise<void> | void
  onCloseRunBrowser?: (runId: string) => Promise<void> | void
  onNotifyRunTerminal?: (run: TaskRunRow) => Promise<void> | void
  onAdvanceImSession?: (run: TaskRunRow) => Promise<void> | void
  onRunEvents?: (
    run: TaskRunRow,
    events: ReadonlyArray<{ readonly eventType: string; readonly severity: string; readonly payload: Record<string, unknown> }>,
  ) => Promise<void> | void
}

export type LeaseHolder = string | { readonly kind: 'runner' | 'device'; readonly id: string }

export function normalizeLeaseHolder(holder: LeaseHolder): { kind: 'runner' | 'device'; id: string } {
  return typeof holder === 'string' ? { kind: 'runner', id: holder } : holder
}

export function expandRunStatusFilter(raw: string): string[] {
  switch (raw) {
    case 'active':
      return ['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover']
    case 'completed':
      return ['succeeded', 'handed_off']
    case 'abnormal':
      return ['failed', 'cancelled', 'timed_out']
    default:
      return [raw]
  }
}

export type PostActionKind = 'kb_archive' | 'im_notify' | 'im_session_advance' | 'litellm_revoke'
export interface TaskRunPostActionRow {
  id: string
  tenant_id: string
  run_id: string
  action_kind: PostActionKind
  status: 'pending' | 'done' | 'failed'
  attempts: number
  next_attempt_at: number
  last_error: string | null
  result_json: string | null
  created_at: number
  updated_at: number
  finished_at: number | null
}

export interface AutomationBaseContext {
  readonly deps: AutomationStoreDeps
  readonly db: Db
  readonly tenantId: string
  readonly artifactsDir: string
  readonly store: Store
  readonly composer: Composer
  readonly metering: Metering
  readonly knowledgeStore: KnowledgeStore
  readonly gateway: GatewayAdapter | undefined
  readonly sealer: Sealer
  readonly approvalStore: ApprovalStore | undefined
  readonly leaseTtlMs: number
  readonly queueTimeoutMs: number
  readonly revokeRetryState: Map<string, { attempts: number; nextRetryAt: number }>
  readonly schedulerJobFailures: Map<string, number>
  readonly runnerPollCursors: Map<string, { queuedAt: number; id: string }>
  readonly devicePollCursors: Map<string, { queuedAt: number; id: string }>
}
