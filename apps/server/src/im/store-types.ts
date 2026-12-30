import { createHash, randomInt } from 'node:crypto'
import type {
  ImAccountScope,
  ImBindingTargetKind,
  ImProvider,
  ImTransportMode,
} from '@dsmatrix/protocol'
import type { ReplyHandle, SemanticOutboundEnvelope } from '@dsmatrix/im-adapters'

export const DEFAULT_DEDUP_TTL_MS = 10 * 60_000
export const DEFAULT_BIND_CODE_TTL_MS = 10 * 60_000
export const DEFAULT_LEASE_TTL_MS = 60_000
export const MAX_SESSION_QUEUE_DEPTH = 10
const BIND_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
export const DAY_MS = 86_400_000
export const PENDING_SESSION_CLAIM_PREFIX = 'pending:'
export const PENDING_CLAIM_TTL_MS = 30_000
export const ACTIVE_IM_RUN_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'leased',
  'running',
  'awaiting_approval',
  'awaiting_takeover',
])
export const INBOUND_DEDUP_PROCESSING_TTL_MS = 30_000
export const QUEUE_DISPATCH_CLAIM_TTL_MS = 30_000
export const IM_POST_ACTION_ADVANCE_GRACE_MS = 5_000
const CORRUPT_SESSION_RESUME_RE = /resume failed for session "[^"]+":\s*(?:SessionQueryError:\s*(?:stored session "[^"]+" is corrupt|failed to project session "[^"]+")|SessionPersistenceCorruptionError|SessionFormatUnsupportedError)/u
const MISSING_SESSION_RESUME_RE = /^session "[^"]+" not found$/u

export type UnrecoverableSessionResumeFailure = 'corrupt' | 'not_found'

export function classifyUnrecoverableSessionResumeError(run: {
  readonly status: string
  readonly final_reason?: string | null
  readonly error_summary?: string | null
}): UnrecoverableSessionResumeFailure | undefined {
  if (run.status !== 'failed') return undefined
  if (run.final_reason === 'host_session_corrupt') return 'corrupt'
  if (run.final_reason === 'host_session_not_found') return 'not_found'
  const summary = (run.error_summary ?? '').trim()
  if (summary === '') return undefined
  if (CORRUPT_SESSION_RESUME_RE.test(summary) || summary.includes('SESSION_QUERY_CORRUPT_SESSION')) {
    return 'corrupt'
  }
  if (run.final_reason === 'host_session_error' && MISSING_SESSION_RESUME_RE.test(summary)) {
    return 'not_found'
  }
  return undefined
}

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
  sender_subject?: string | null
  device_id: string | null
  dsh_session_id: string | null
  active_run_id: string | null
  last_run_id: string | null
  session_version?: number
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
  state?: 'queued' | 'dispatching'
  attempts?: number
  claimed_at?: number | null
  next_retry_at?: number
  last_error?: string | null
  user_id?: string | null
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
  chat_type?: 'p2p' | 'group' | null
  session_id: string | null
  kind: SemanticOutboundEnvelope['kind']
  envelope_json: string
  reply_handle_json: string | null
  dedup_key?: string | null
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

export function generateBindCode(length = 6): string {
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out += BIND_CODE_ALPHABET[randomInt(0, BIND_CODE_ALPHABET.length)] ?? 'A'
  }
  return out
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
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

export function isUniqueConstraintError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  if (rec.code === '23505' || rec.code === 'SQLITE_CONSTRAINT_UNIQUE' || rec.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return true
  }
  const msg = typeof rec.message === 'string' ? rec.message : ''
  return /UNIQUE constraint failed|duplicate key value violates unique constraint/iu.test(msg)
}
