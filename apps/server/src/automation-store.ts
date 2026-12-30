/**
 * Automation control-plane store: department-scoped runner pools, one-time
 * runner registration tokens, scheduled jobs (7 upstream schedule kinds),
 * task run queue/leasing (`LIMIT 10` candidate loop + parent job row lock),
 * idempotent run event ingestion (`ledger` seq >= 0, `ops` format_version=0 seq >= 1),
 * and terminal cleanup with LiteLLM virtual key revocation.
 * @module @dsmatrix/server/automation-store
 */

import { createPublicKey, type KeyObject } from 'node:crypto'
import {
  ACTIVE_TASK_RUN_STATUSES,
  RUNNER_TOKEN_PREFIX,
  SCHEDULE_KINDS,
  TASK_RUN_EVENT_CHANNELS,
  TASK_RUN_EVENT_SEVERITIES,
  TASK_RUN_PERMISSION_MODES,
  verifyDeviceProof,
  type NotifyPolicy,
  type OverlapPolicy,
  type PersonalScheduleDisableResult,
  type PersonalScheduleSyncEntry,
  type QueueDiagnostic,
  type RunnerCompleteRequest,
  type RunnerEventInput,
  type RunnerLeasedRun,
  type RunnerStatus,
  type ScheduleKind,
  type ScheduleSourceKind,
  type TaskRunPermissionMode,
  type TaskRunStatus,
  type TaskRunTriggerKind,
} from '@dsmatrix/protocol'
import type { ApprovalStore } from './approval-store.ts'
import { appendAuditInTransaction } from './audit.ts'
import { MAX_ARTIFACTS_PER_RUN, normalizeArtifactRelPath, openArtifactStream, recordRunArtifact, type StoredArtifactBlob, type TaskRunArtifactRecord } from './artifacts.ts'
import type { Composer } from './compose.ts'
import { newId, randomToken, sha256, type Sealer } from './crypto.ts'
import { retryTransaction, type Db, type Param } from './db.ts'
import type { GatewayAdapter } from './gateway.ts'
import { HttpError } from './http.ts'
import type { KnowledgeStore } from './knowledge-store.ts'
import type { Metering } from './metering.ts'
import { toUser, USER_COLUMNS, type Store, type User, type UserRow } from './store.ts'

export const DEFAULT_LEASE_TTL_MS = 120_000
export const RUNNER_ONLINE_WINDOW_MS = 120_000
export const MAX_JOB_PROMPT_CHARS = 64_000
export const MAX_IM_PROMPT_APPEND_CHARS = 8_000
export const MAX_RUN_PROMPT_CHARS = MAX_JOB_PROMPT_CHARS + MAX_IM_PROMPT_APPEND_CHARS + 512
const DEVICE_ONLINE_WINDOW_MS = 180_000
const MAX_RUNNER_CONCURRENCY = 32
const MAX_JOB_CONCURRENCY = 20
const MAX_JOB_ATTEMPTS = 5
const MIN_TIMEOUT_SECONDS = 30
const MAX_TIMEOUT_SECONDS = 86_400
const POLL_CANDIDATE_LIMIT = 50
const POLL_MAX_PAGES = 20
const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024
const MAX_EVENTS_PER_RUN = 10_000
const RUNNER_LAST_SEEN_THROTTLE_MS = 30_000
const SECURITY_PROFILE_VALUES = ['relaxed', 'standard', 'strict'] as const
const OVERLAP_VALUES = ['skip', 'queue'] as const
const NOTIFY_VALUES = ['on_failure', 'always'] as const
const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_TASK_RUN_STATUSES)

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

function normalizeLabels(raw: unknown): string[] {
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

function normalizeOptionalStringArray(raw: unknown, field: string, maxItems = 200): string[] | null {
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

function validateTimeZone(tz: string): string {
  const trimmed = tz.trim() || 'Asia/Shanghai'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
  } catch {
    throw new HttpError(400, 'invalid_time_zone', 'invalid IANA time zone: ' + trimmed)
  }
  return trimmed
}

const INT_RE = /^\d+$/
const DURATION_RE = /^(\d+)\s*(ms|s|m|h|d)$/i
const DAILY_TIME_RE = /^(\d{1,2}):(\d{2})$/
const WEEKLY_EXPR_RE = /^([A-Za-z0-7,\s]+?)\s+(\d{1,2}):(\d{2})$/
const DAY_NAME_MAP: Record<string, number> = {
  sun: 0, su: 0, '0': 0, '7': 0,
  mon: 1, mo: 1, '1': 1,
  tue: 2, tu: 2, '2': 2,
  wed: 3, we: 3, '3': 3,
  thu: 4, th: 4, '4': 4,
  fri: 5, fr: 5, '5': 5,
  sat: 6, sa: 6, '6': 6,
}
const MAX_DAYS_BY_MONTH: Record<number, number> = {
  1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30,
  7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31,
}
const DATE_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()

function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = DATE_FORMATTER_CACHE.get(timeZone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    })
    DATE_FORMATTER_CACHE.set(timeZone, fmt)
  }
  return fmt
}

function parseStrictInt(raw: string): number {
  if (!INT_RE.test(raw)) throw new HttpError(400, 'invalid_schedule_expr', 'cron value must be integer')
  return Number.parseInt(raw, 10)
}

function parseDurationMs(raw: string): number | null {
  const trimmed = raw.trim()
  if (INT_RE.test(trimmed)) {
    const n = Number(trimmed)
    return Number.isSafeInteger(n) ? n : null
  }
  const m = DURATION_RE.exec(trimmed)
  if (m === null) return null
  const amount = Number.parseInt(m[1] ?? '', 10)
  const unit = (m[2] ?? '').toLowerCase()
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
  const result = amount * factor
  return Number.isSafeInteger(result) ? result : null
}

function parseCronField(field: string, min: number, max: number, allowSevenAsZero = false): Set<number> {
  const values = new Set<number>()
  const effectiveMax = allowSevenAsZero ? 7 : max
  for (const rawPart of field.split(',')) {
    const part = rawPart.trim()
    if (part === '') throw new HttpError(400, 'invalid_schedule_expr', 'empty cron field segment')
    const stepSplit = part.split('/')
    if (stepSplit.length > 2) throw new HttpError(400, 'invalid_schedule_expr', 'invalid cron step')
    const rangeExpr = stepSplit[0] ?? ''
    const step = stepSplit[1] === undefined ? 1 : parseStrictInt(stepSplit[1].trim())
    if (!Number.isSafeInteger(step) || step < 1 || step > effectiveMax - min + 1) {
      throw new HttpError(400, 'invalid_schedule_expr', 'invalid cron step value')
    }
    let start: number
    let end: number
    if (rangeExpr === '*') {
      start = min
      end = max
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-')
      if (bounds.length !== 2) throw new HttpError(400, 'invalid_schedule_expr', 'invalid cron range')
      start = parseStrictInt((bounds[0] ?? '').trim())
      end = parseStrictInt((bounds[1] ?? '').trim())
    } else {
      start = parseStrictInt(rangeExpr.trim())
      end = start
    }
    if (start < min || end > effectiveMax || start > end) {
      throw new HttpError(400, 'invalid_schedule_expr', 'cron value out of range')
    }
    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v)
    }
  }
  if (values.size === 0) throw new HttpError(400, 'invalid_schedule_expr', 'cron field matched no values')
  return values
}

interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domAny: boolean
  dowAny: boolean
}

function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/u)
  if (parts.length !== 5) {
    throw new HttpError(400, 'invalid_schedule_expr', 'cron expression must have 5 fields')
  }
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string]
  const parsed: ParsedCron = {
    minutes: parseCronField(m, 0, 59),
    hours: parseCronField(h, 0, 23),
    daysOfMonth: parseCronField(dom, 1, 31),
    months: parseCronField(mon, 1, 12),
    daysOfWeek: parseCronField(dow, 0, 6, true),
    domAny: dom.trim() === '*',
    dowAny: dow.trim() === '*',
  }
  if (!parsed.domAny && parsed.dowAny) {
    let hasValidCalendarDay = false
    for (const month of parsed.months) {
      const maxDay = MAX_DAYS_BY_MONTH[month] ?? 31
      for (const day of parsed.daysOfMonth) {
        if (day <= maxDay) {
          hasValidCalendarDay = true
          break
        }
      }
      if (hasValidCalendarDay) break
    }
    if (!hasValidCalendarDay) {
      throw new HttpError(400, 'invalid_schedule_expr', 'cron month/day combination never occurs on calendar')
    }
  }
  return parsed
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
}

function localParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = getDateFormatter(timeZone).formatToParts(new Date(ms))
  const get = (type: string): string => parts.find(p => p.type === type)?.value ?? ''
  const rawHour = Number.parseInt(get('hour'), 10)
  return {
    year: Number.parseInt(get('year'), 10),
    month: Number.parseInt(get('month'), 10),
    day: Number.parseInt(get('day'), 10),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number.parseInt(get('minute'), 10),
    weekday: WEEKDAY_INDEX[get('weekday')] ?? 0,
  }
}

function matchesCron(cron: ParsedCron, parts: ReturnType<typeof localParts>): boolean {
  if (!cron.months.has(parts.month) || !cron.hours.has(parts.hour) || !cron.minutes.has(parts.minute)) {
    return false
  }
  const domMatch = cron.daysOfMonth.has(parts.day)
  const dowMatch = cron.daysOfWeek.has(parts.weekday)
  if (cron.domAny && cron.dowAny) return true
  if (cron.domAny) return dowMatch
  if (cron.dowAny) return domMatch
  return domMatch || dowMatch
}

function findNextCronMs(
  cronExpr: string,
  timeZone: string,
  afterMs: number,
  budget?: { remaining: number },
): number | null {
  const candidateLocalKey = (ms: number): string => {
    const p = localParts(ms, timeZone)
    return `${String(p.year)}-${String(p.month)}-${String(p.day)} ${String(p.hour)}:${String(p.minute)}`
  }
  const afterLocalKey = candidateLocalKey(afterMs)
  const cron = parseCron(cronExpr)
  // Start at the next whole minute strictly after `afterMs`.
  let candidate = (Math.floor(afterMs / 60_000) + 1) * 60_000
  // Cover at least 4 full years + 2 days so leap-year Feb 29 schedules always resolve.
  const limitMs = afterMs + (4 * 366 + 2) * 86_400_000
  const maxIterations = 25_000
  for (let i = 0; i < maxIterations && candidate <= limitMs; i += 1) {
    if (budget !== undefined) {
      if (budget.remaining <= 0) return null
      budget.remaining -= 1
    }
    const parts = localParts(candidate, timeZone)
    if (!cron.months.has(parts.month)) {
      // Advance in DST-safe multi-hour jumps across non-matching dates.
      const jumpMinutes = parts.hour < 22 ? (22 - parts.hour) * 60 - parts.minute : 60 - parts.minute
      candidate += jumpMinutes * 60_000
      continue
    }
    const dayOk = (cron.domAny && cron.dowAny)
      || (cron.domAny && cron.daysOfWeek.has(parts.weekday))
      || (cron.dowAny && cron.daysOfMonth.has(parts.day))
      || (!cron.domAny && !cron.dowAny && (cron.daysOfMonth.has(parts.day) || cron.daysOfWeek.has(parts.weekday)))
    if (!dayOk) {
      const jumpMinutes = parts.hour < 22 ? (22 - parts.hour) * 60 - parts.minute : 60 - parts.minute
      candidate += jumpMinutes * 60_000
      continue
    }
    if (!cron.hours.has(parts.hour)) {
      candidate += (60 - parts.minute) * 60_000
      continue
    }
    // Skip repeated wall-clock minute during autumn DST fallback so cron fires once per local wall time.
    const isFallbackSecondOccurrence = (): boolean => {
      const sameWall = (probeMs: number): boolean => {
        const prev = localParts(probeMs, timeZone)
        return prev.year === parts.year && prev.month === parts.month && prev.day === parts.day && prev.hour === parts.hour && prev.minute === parts.minute
      }
      return sameWall(candidate - 3_600_000) || sameWall(candidate - 1_800_000)
    }
    const localKey = `${String(parts.year)}-${String(parts.month)}-${String(parts.day)} ${String(parts.hour)}:${String(parts.minute)}`
    if (matchesCron(cron, parts) && localKey !== afterLocalKey && !isFallbackSecondOccurrence()) return candidate
    candidate += 60_000
  }
  return null
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function parseDailyExpr(trimmed: string): { hour: number; minute: number } {
  const obj = parseJsonObjectSafe(trimmed)
  if (obj !== undefined) {
    if (typeof obj['hour'] !== 'number' || typeof obj['minute'] !== 'number' || !Number.isInteger(obj['hour']) || !Number.isInteger(obj['minute'])) {
      throw new HttpError(400, 'invalid_schedule_expr', 'daily JSON requires integer hour and minute')
    }
    if (obj['hour'] < 0 || obj['hour'] > 23 || obj['minute'] < 0 || obj['minute'] > 59) {
      throw new HttpError(400, 'invalid_schedule_expr', 'daily hour/minute out of range')
    }
    return { hour: obj['hour'], minute: obj['minute'] }
  }
  const m = DAILY_TIME_RE.exec(trimmed)
  if (m === null) {
    throw new HttpError(400, 'invalid_schedule_expr', 'daily schedule must be HH:mm or {"hour":H,"minute":M}')
  }
  const hour = Number.parseInt(m[1] ?? '', 10)
  const minute = Number.parseInt(m[2] ?? '', 10)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new HttpError(400, 'invalid_schedule_expr', 'daily hour/minute out of range')
  }
  return { hour, minute }
}

function parseWeeklyExpr(trimmed: string): { hour: number; minute: number; daysOfWeek: number[] } {
  const obj = parseJsonObjectSafe(trimmed)
  if (obj !== undefined) {
    if (typeof obj['hour'] !== 'number' || typeof obj['minute'] !== 'number' || !Number.isInteger(obj['hour']) || !Number.isInteger(obj['minute'])) {
      throw new HttpError(400, 'invalid_schedule_expr', 'weekly JSON requires integer hour and minute')
    }
    if (obj['hour'] < 0 || obj['hour'] > 23 || obj['minute'] < 0 || obj['minute'] > 59) {
      throw new HttpError(400, 'invalid_schedule_expr', 'weekly hour/minute out of range')
    }
    if (!Array.isArray(obj['daysOfWeek']) || obj['daysOfWeek'].length === 0) {
      throw new HttpError(400, 'invalid_schedule_expr', 'weekly JSON requires non-empty daysOfWeek array')
    }
    const days = new Set<number>()
    for (const d of obj['daysOfWeek']) {
      if (typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 7) {
        days.add(d === 7 ? 0 : d)
      } else if (typeof d === 'string') {
        const mapped = DAY_NAME_MAP[d.trim().toLowerCase()]
        if (mapped === undefined) throw new HttpError(400, 'invalid_schedule_expr', 'invalid weekday: ' + d)
        days.add(mapped)
      } else {
        throw new HttpError(400, 'invalid_schedule_expr', 'invalid weekday in daysOfWeek')
      }
    }
    return { hour: obj['hour'], minute: obj['minute'], daysOfWeek: [...days].sort((a, b) => a - b) }
  }
  const m = WEEKLY_EXPR_RE.exec(trimmed)
  if (m === null) {
    throw new HttpError(400, 'invalid_schedule_expr', 'weekly schedule must be "MON,WED 09:00" or JSON')
  }
  const dayTokens = (m[1] ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (dayTokens.length === 0) throw new HttpError(400, 'invalid_schedule_expr', 'weekly schedule requires at least one weekday')
  const days = new Set<number>()
  for (const tok of dayTokens) {
    const mapped = DAY_NAME_MAP[tok.toLowerCase()]
    if (mapped === undefined) throw new HttpError(400, 'invalid_schedule_expr', 'invalid weekday: ' + tok)
    days.add(mapped)
  }
  const hour = Number.parseInt(m[2] ?? '', 10)
  const minute = Number.parseInt(m[3] ?? '', 10)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new HttpError(400, 'invalid_schedule_expr', 'weekly hour/minute out of range')
  }
  return { hour, minute, daysOfWeek: [...days].sort((a, b) => a - b) }
}

interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY'
  interval: number
  byHour: Set<number>
  byMinute: Set<number>
  byDay: Set<number> | null
  byMonthDay: Set<number> | null
  untilMs: number | null
}

function parseRRuleUntil(raw: string): number {
  const basic = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(raw.trim())
  if (basic !== null) {
    const iso = `${basic[1]}-${basic[2]}-${basic[3]}T${basic[4]}:${basic[5]}:${basic[6]}Z`
    const ms = Date.parse(iso)
    if (Number.isFinite(ms)) return ms
  }
  const ms = Date.parse(raw.trim())
  if (!Number.isFinite(ms)) throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE UNTIL timestamp')
  return ms
}

function parseRRule(trimmed: string): ParsedRRule {
  const body = trimmed.replace(/^RRULE:/i, '').trim()
  if (body === '') throw new HttpError(400, 'invalid_schedule_expr', 'empty RRULE expression')
  const kv = new Map<string, string>()
  for (const seg of body.split(';')) {
    const s = seg.trim()
    if (s === '') continue
    const eq = s.indexOf('=')
    if (eq <= 0) throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE segment: ' + s)
    const k = s.slice(0, eq).trim().toUpperCase()
    const v = s.slice(eq + 1).trim()
    if (v === '') throw new HttpError(400, 'invalid_schedule_expr', 'empty RRULE value for ' + k)
    kv.set(k, v)
  }
  const freqRaw = (kv.get('FREQ') ?? '').toUpperCase()
  if (freqRaw !== 'DAILY' && freqRaw !== 'WEEKLY' && freqRaw !== 'MONTHLY') {
    throw new HttpError(400, 'invalid_schedule_expr', 'RRULE FREQ must be DAILY, WEEKLY, or MONTHLY')
  }
  const allowedKeys = new Set(['FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE', 'BYDAY', 'BYMONTHDAY', 'UNTIL'])
  for (const k of kv.keys()) {
    if (!allowedKeys.has(k)) throw new HttpError(400, 'invalid_schedule_expr', 'unsupported RRULE parameter: ' + k)
  }
  const intervalRaw = kv.get('INTERVAL')
  const interval = intervalRaw === undefined ? 1 : parseStrictInt(intervalRaw)
  if (interval < 1 || interval > 366) throw new HttpError(400, 'invalid_schedule_expr', 'RRULE INTERVAL out of range')
  const byHour = kv.has('BYHOUR') ? parseCronField(kv.get('BYHOUR') as string, 0, 23) : new Set([0])
  const byMinute = kv.has('BYMINUTE') ? parseCronField(kv.get('BYMINUTE') as string, 0, 59) : new Set([0])
  let byDay: Set<number> | null = null
  if (kv.has('BYDAY')) {
    byDay = new Set<number>()
    for (const tok of (kv.get('BYDAY') as string).split(',')) {
      const mapped = DAY_NAME_MAP[tok.trim().toLowerCase()]
      if (mapped === undefined) throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE BYDAY: ' + tok)
      byDay.add(mapped)
    }
    if (byDay.size === 0) throw new HttpError(400, 'invalid_schedule_expr', 'empty RRULE BYDAY')
  }
  let byMonthDay: Set<number> | null = null
  if (kv.has('BYMONTHDAY')) {
    byMonthDay = parseCronField(kv.get('BYMONTHDAY') as string, 1, 31)
  }
  const untilMs = kv.has('UNTIL') ? parseRRuleUntil(kv.get('UNTIL') as string) : null
  return { freq: freqRaw, interval, byHour, byMinute, byDay, byMonthDay, untilMs }
}

function findNextRRuleMs(
  rruleExpr: string,
  timeZone: string,
  afterMs: number,
  budget?: { remaining: number },
): number | null {
  const rule = parseRRule(rruleExpr)
  if (rule.untilMs !== null && afterMs >= rule.untilMs) return null
  const anchor = localParts(afterMs, timeZone)
  const anchorDayOrdinal = Math.floor(Date.UTC(anchor.year, anchor.month - 1, anchor.day) / 86_400_000)
  const anchorWeekOrdinal = Math.floor((anchorDayOrdinal - anchor.weekday) / 7)
  const anchorMonthOrdinal = anchor.year * 12 + (anchor.month - 1)

  let candidate = (Math.floor(afterMs / 60_000) + 1) * 60_000
  const maxLimit = rule.untilMs !== null ? Math.min(rule.untilMs, afterMs + (4 * 366 + 2) * 86_400_000) : afterMs + (4 * 366 + 2) * 86_400_000
  const maxIterations = 25_000
  for (let i = 0; i < maxIterations && candidate <= maxLimit; i += 1) {
    if (budget !== undefined) {
      if (budget.remaining <= 0) return null
      budget.remaining -= 1
    }
    const parts = localParts(candidate, timeZone)
    const dayOrdinal = Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000)
    let freqDayOk = true
    if (rule.freq === 'DAILY') {
      freqDayOk = ((dayOrdinal - anchorDayOrdinal) % rule.interval) === 0
    } else if (rule.freq === 'WEEKLY') {
      const weekOrdinal = Math.floor((dayOrdinal - parts.weekday) / 7)
      freqDayOk = ((weekOrdinal - anchorWeekOrdinal) % rule.interval) === 0
        && (rule.byDay !== null ? rule.byDay.has(parts.weekday) : parts.weekday === anchor.weekday)
    } else {
      const monthOrdinal = parts.year * 12 + (parts.month - 1)
      freqDayOk = ((monthOrdinal - anchorMonthOrdinal) % rule.interval) === 0
        && (rule.byMonthDay !== null ? rule.byMonthDay.has(parts.day) : parts.day === anchor.day)
    }
    if (freqDayOk && rule.byDay !== null && rule.freq !== 'WEEKLY' && !rule.byDay.has(parts.weekday)) {
      freqDayOk = false
    }
    if (freqDayOk && rule.byMonthDay !== null && rule.freq !== 'MONTHLY' && !rule.byMonthDay.has(parts.day)) {
      freqDayOk = false
    }
    if (!freqDayOk) {
      const jumpMinutes = parts.hour < 22 ? (22 - parts.hour) * 60 - parts.minute : 60 - parts.minute
      candidate += jumpMinutes * 60_000
      continue
    }
    if (!rule.byHour.has(parts.hour)) {
      candidate += (60 - parts.minute) * 60_000
      continue
    }
    if (rule.byMinute.has(parts.minute)) return candidate
    candidate += 60_000
  }
  return null
}

const LOCAL_AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u

function parseAtExprMs(trimmed: string, timeZone: string): number {
  if (INT_RE.test(trimmed)) return Number(trimmed)
  const localMatch = LOCAL_AT_RE.exec(trimmed)
  if (localMatch !== null) {
    const year = Number(localMatch[1])
    const month = Number(localMatch[2])
    const day = Number(localMatch[3])
    const hour = Number(localMatch[4])
    const minute = Number(localMatch[5])
    const second = Number(localMatch[6] ?? '0')
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return Number.NaN
    }
    const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, second)
    let guess = targetWallMs
    for (let i = 0; i < 4; i += 1) {
      const p = localParts(guess, timeZone)
      const wallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, second)
      const diff = targetWallMs - wallMs
      if (diff === 0) break
      guess += diff
    }
    const verified = localParts(guess, timeZone)
    if (verified.year !== year || verified.month !== month || verified.day !== day || verified.hour !== hour || verified.minute !== minute) {
      return Number.NaN
    }
    return guess
  }
  return Date.parse(trimmed)
}

export function validateScheduleExpr(kind: ScheduleKind, expr: string, timeZone: string): void {
  const trimmed = expr.trim()
  if (trimmed === '' || trimmed.length > 512) {
    throw new HttpError(400, 'invalid_schedule_expr', 'schedule expression is required')
  }
  validateTimeZone(timeZone)
  if (kind === 'cron') {
    parseCron(trimmed)
    return
  }
  if (kind === 'at') {
    const parsedMs = parseAtExprMs(trimmed, timeZone)
    if (!Number.isFinite(parsedMs)) throw new HttpError(400, 'invalid_schedule_expr', 'invalid timestamp for at schedule')
    return
  }
  if (kind === 'every') {
    const obj = parseJsonObjectSafe(trimmed)
    const intervalMs = obj !== undefined && typeof obj['intervalMs'] === 'number'
      ? obj['intervalMs']
      : parseDurationMs(trimmed)
    if (intervalMs === null || !Number.isFinite(intervalMs) || intervalMs < 60_000) {
      throw new HttpError(400, 'invalid_schedule_expr', 'every schedule interval must be at least 60 seconds')
    }
    return
  }
  if (kind === 'after') {
    const obj = parseJsonObjectSafe(trimmed)
    const delayMs = obj !== undefined && typeof obj['delayMs'] === 'number'
      ? obj['delayMs']
      : parseDurationMs(trimmed)
    if (delayMs === null || !Number.isFinite(delayMs) || delayMs < 1_000 || delayMs > 365 * 86_400_000) {
      throw new HttpError(400, 'invalid_schedule_expr', 'after schedule delay must be 1s to 365d')
    }
    return
  }
  if (kind === 'daily') {
    parseDailyExpr(trimmed)
    return
  }
  if (kind === 'weekly') {
    parseWeeklyExpr(trimmed)
    return
  }
  if (kind === 'rrule') {
    parseRRule(trimmed)
  }
}

const ONE_SHOT_SCHEDULE_KINDS: ReadonlySet<ScheduleKind> = new Set(['at', 'after'])

const PERMISSION_RANK: Record<TaskRunPermissionMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

function resolveEffectivePermissionMode(params: {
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

function resolveEffectiveTimeoutSeconds(queued?: number | null, jobTimeout?: number | null): number {
  const validQueued = typeof queued === 'number' && Number.isFinite(queued) && queued > 0 ? Math.floor(queued) : null
  const validJob = typeof jobTimeout === 'number' && Number.isFinite(jobTimeout) && jobTimeout > 0 ? Math.floor(jobTimeout) : null
  if (validQueued !== null && validJob !== null) return Math.min(validQueued, validJob)
  if (validQueued !== null) return validQueued
  if (validJob !== null) return validJob
  return 1800
}

export function computeNextRunAfterFire(kind: ScheduleKind, expr: string, timeZone: string, firedAtMs = Date.now()): number | null {
  if (ONE_SHOT_SCHEDULE_KINDS.has(kind)) return null
  return computeNextRunAt(kind, expr, timeZone, firedAtMs)
}

export function computeNextRunAt(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  afterMs = Date.now(),
  budget?: { remaining: number },
): number | null {
  const trimmed = expr.trim()
  if (kind === 'cron') return findNextCronMs(trimmed, timeZone, afterMs, budget)
  if (kind === 'every') {
    const obj = parseJsonObjectSafe(trimmed)
    const intervalMs = obj !== undefined && typeof obj['intervalMs'] === 'number'
      ? obj['intervalMs']
      : parseDurationMs(trimmed)
    return intervalMs !== null && Number.isFinite(intervalMs) && intervalMs >= 60_000 ? afterMs + Math.floor(intervalMs) : null
  }
  if (kind === 'at') {
    const ms = parseAtExprMs(trimmed, timeZone)
    return Number.isFinite(ms) && ms > afterMs ? ms : null
  }
  if (kind === 'after') {
    const obj = parseJsonObjectSafe(trimmed)
    const delayMs = obj !== undefined && typeof obj['delayMs'] === 'number'
      ? obj['delayMs']
      : parseDurationMs(trimmed)
    return delayMs !== null && Number.isFinite(delayMs) && delayMs >= 1_000 ? afterMs + Math.floor(delayMs) : null
  }
  if (kind === 'daily') {
    const parsed = parseDailyExpr(trimmed)
    return findNextCronMs(`${parsed.minute} ${parsed.hour} * * *`, timeZone, afterMs, budget)
  }
  if (kind === 'weekly') {
    const parsed = parseWeeklyExpr(trimmed)
    return findNextCronMs(`${parsed.minute} ${parsed.hour} * * ${parsed.daysOfWeek.join(',')}`, timeZone, afterMs, budget)
  }
  if (kind === 'rrule') {
    return findNextRRuleMs(trimmed, timeZone, afterMs, budget)
  }
  return null
}

export function isRunnerOnline(
  runner: Pick<RunnerRow, 'status' | 'last_seen_at'>,
  now = Date.now(),
): boolean {
  return runner.status === 'active'
    && runner.last_seen_at !== null
    && (now - Number(runner.last_seen_at)) <= RUNNER_ONLINE_WINDOW_MS
}

export function previewScheduleRuns(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  count = 3,
  now = Date.now(),
): number[] {
  validateScheduleExpr(kind, expr, timeZone)
  const limit = ONE_SHOT_SCHEDULE_KINDS.has(kind) ? 1 : Math.max(1, Math.min(10, Math.floor(count)))
  const out: number[] = []
  const budget = { remaining: 25_000 }
  let cursor = now
  for (let i = 0; i < limit && budget.remaining > 0; i += 1) {
    const next = computeNextRunAt(kind, expr, timeZone, cursor, budget)
    if (next === null || !Number.isFinite(next) || next <= cursor) break
    out.push(next)
    cursor = next
  }
  return out
}

function parseEd25519Spki(base64Key: string): { key: KeyObject; canonicalBase64: string } {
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

function datePrefix(ms: number): string {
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
  onRunEvents?: (
    run: TaskRunRow,
    events: ReadonlyArray<{ readonly eventType: string; readonly severity: string; readonly payload: Record<string, unknown> }>,
  ) => Promise<void> | void
}

export type LeaseHolder = string | { readonly kind: 'runner' | 'device'; readonly id: string }

function normalizeLeaseHolder(holder: LeaseHolder): { kind: 'runner' | 'device'; id: string } {
  return typeof holder === 'string' ? { kind: 'runner', id: holder } : holder
}

function expandRunStatusFilter(raw: string): string[] {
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

export function createAutomationStore(deps: AutomationStoreDeps) {
  const { db, tenantId, artifactsDir, store, composer, metering, knowledgeStore, gateway, sealer, approvalStore, onRunTerminal, onRunEvents } = deps
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const queueTimeoutMs = deps.queueTimeoutMs ?? (24 * 60 * 60_000)
  const MAX_REVOKE_RETRIES_PER_TICK = 5
  const MAX_REVOKE_RETRY_BUDGET_MS = 15_000
  const MAX_REVOKE_RETRY_STATE_ENTRIES = 2000
  const REVOKE_RETRY_BASE_BACKOFF_MS = 60_000
  const REVOKE_RETRY_MAX_BACKOFF_MS = 15 * 60_000
  const revokeRetryState = new Map<string, { attempts: number; nextRetryAt: number }>()
  const schedulerJobFailures = new Map<string, number>()

  const emitRunTerminal = (run: TaskRunRow | undefined): void => {
    if (onRunTerminal === undefined || run === undefined) return
    void Promise.resolve().then(() => onRunTerminal(run)).catch((err: unknown) => {
      console.warn('[automation] onRunTerminal callback failed:', run.id, err instanceof Error ? err.message : String(err))
    })
  }

  async function isUserInDepartmentSubtree(userDeptId: string | null, runnerDeptId: string | null): Promise<boolean> {
    if (runnerDeptId === null || runnerDeptId === '') return true
    if (userDeptId === null || userDeptId === '') return false
    const chain = await store.departmentChain(userDeptId)
    return chain.includes(runnerDeptId)
  }

  async function revokeRunCredentials(
    runId: string,
    sealedGatewayKey?: string | null,
    options?: { auditFailure?: boolean; attempt?: number },
  ): Promise<boolean> {
    let rawSealed = sealedGatewayKey !== undefined && sealedGatewayKey !== null && sealedGatewayKey !== ''
      ? sealedGatewayKey
      : undefined
    if (rawSealed === undefined) {
      const row = await db.get<{ gateway_key_sealed: string | null }>(
        'SELECT gateway_key_sealed FROM task_runs WHERE tenant_id = $1 AND id = $2',
        [tenantId, runId],
      )
      if (row?.gateway_key_sealed !== undefined && row?.gateway_key_sealed !== null && row.gateway_key_sealed !== '') {
        rawSealed = row.gateway_key_sealed
      }
    }
    let keyToRevoke: string | undefined
    if (rawSealed !== undefined) {
      try {
        keyToRevoke = sealer.open(rawSealed)
      } catch (openErr) {
        console.warn('[automation] failed to decrypt sealed gateway key for run', runId, openErr)
        await store.audit({
          actorType: 'system',
          action: 'gateway.key.decrypt_failed',
          target: runId,
          detail: { reason: openErr instanceof Error ? openErr.message : String(openErr) },
        }).catch(() => undefined)
      }
    }
    await db.run('DELETE FROM proxy_keys WHERE tenant_id = $1 AND run_id = $2', [tenantId, runId])
    await knowledgeStore.revokeRunToken(runId)
    await db.run('UPDATE task_runs SET gateway_key_hash = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, runId])
    let clearSealed = true
    if (keyToRevoke !== undefined && gateway !== undefined && gateway.kind === 'litellm') {
      try {
        await gateway.revoke(keyToRevoke)
      } catch (err) {
        clearSealed = false
        console.warn('[automation] failed to revoke LiteLLM virtual key for run', runId, err)
        if (options?.auditFailure !== false) {
          await store.audit({
            actorType: 'system',
            action: 'gateway.key.revoke_failed',
            target: runId,
            detail: {
              gateway: gateway.kind,
              ...(options?.attempt !== undefined ? { attempt: options.attempt } : {}),
              reason: err instanceof Error ? err.message : String(err),
            },
          }).catch(() => undefined)
        }
      }
    }
    if (clearSealed) {
      await db.run('UPDATE task_runs SET gateway_key_sealed = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, runId])
      revokeRetryState.delete(runId)
    }
    return clearSealed
  }

  async function summarizeRunUsage(runId: string): Promise<{ inputTokens: number; cacheReadTokens: number; outputTokens: number; costMicros: number; mcpCalls: number }> {
    await metering.flush()
    const [llm, mcp] = await Promise.all([
      db.get<{ input_tokens: number; cache_read_tokens: number; output_tokens: number; cost_micros: number }>(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(COALESCE(cost_micros, 0)), 0) AS cost_micros
         FROM gateway_requests WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, runId],
      ),
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM mcp_requests WHERE tenant_id = $1 AND run_id = $2 AND method = 'tools/call'",
        [tenantId, runId],
      ),
    ])
    return {
      inputTokens: Number(llm?.input_tokens ?? 0),
      cacheReadTokens: Number(llm?.cache_read_tokens ?? 0),
      outputTokens: Number(llm?.output_tokens ?? 0),
      costMicros: Number(llm?.cost_micros ?? 0),
      mcpCalls: Number(mcp?.n ?? 0),
    }
  }

  // ---------- runner tokens & runners ----------

  async function listRunnerTokens(): Promise<Array<Omit<RunnerTokenRow, 'token_hash'>>> {
    const rows = await db.all<RunnerTokenRow>(
      'SELECT * FROM runner_tokens WHERE tenant_id = $1 ORDER BY created_at DESC',
      [tenantId],
    )
    return rows.map(({ token_hash: _omit, ...rest }) => rest)
  }

  async function createRunnerToken(input: {
    name: string
    departmentId?: string | null
    labels?: unknown
    maxUses?: number | null
    expiresAt?: number | null
    createdBy: string
  }): Promise<{ token: string; record: Omit<RunnerTokenRow, 'token_hash'> }> {
    const name = input.name.trim()
    if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_name', 'token name must be 1-120 characters')
    const departmentId = input.departmentId !== undefined && input.departmentId !== null && input.departmentId !== ''
      ? input.departmentId
      : null
    if (departmentId !== null) {
      const dep = await db.get<{ id: string }>('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, departmentId])
      if (dep === undefined) throw new HttpError(404, 'department_not_found')
    }
    const labels = normalizeLabels(input.labels)
    let maxUses: number | null = null
    if (input.maxUses !== undefined && input.maxUses !== null) {
      if (!Number.isSafeInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 1000) {
        throw new HttpError(400, 'invalid_max_uses', 'maxUses must be 1-1000')
      }
      maxUses = input.maxUses
    }
    const expiresAt = input.expiresAt !== undefined && input.expiresAt !== null && Number.isFinite(input.expiresAt)
      ? Math.floor(input.expiresAt)
      : null
    const id = newId('rtok')
    const token = RUNNER_TOKEN_PREFIX + randomToken(32)
    const tokenHash = sha256(token)
    const now = Date.now()
    await db.run(
      `INSERT INTO runner_tokens (id, tenant_id, department_id, name, token_hash, labels_json, max_uses, used_count, expires_at, created_by, created_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, NULL)`,
      [id, tenantId, departmentId, name, tokenHash, JSON.stringify(labels), maxUses, expiresAt, input.createdBy, now],
    )
    return {
      token,
      record: {
        id,
        tenant_id: tenantId,
        department_id: departmentId,
        name,
        labels_json: JSON.stringify(labels),
        max_uses: maxUses,
        used_count: 0,
        expires_at: expiresAt,
        created_by: input.createdBy,
        created_at: now,
        revoked_at: null,
      },
    }
  }

  async function revokeRunnerToken(id: string): Promise<void> {
    const changed = await db.run(
      'UPDATE runner_tokens SET revoked_at = $1 WHERE tenant_id = $2 AND id = $3 AND revoked_at IS NULL',
      [Date.now(), tenantId, id],
    )
    if (changed === 0) {
      const exists = await db.get<{ id: string }>('SELECT id FROM runner_tokens WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (exists === undefined) throw new HttpError(404, 'runner_token_not_found')
    }
  }

  async function listRunners(): Promise<RunnerRow[]> {
    return db.all<RunnerRow>('SELECT * FROM runners WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId])
  }

  async function getRunner(id: string): Promise<RunnerRow | undefined> {
    return db.get<RunnerRow>('SELECT * FROM runners WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function registerRunner(input: {
    token: string
    name: string
    publicKey: string
    labels?: unknown
    maxConcurrency?: number
    version?: string
  }): Promise<RunnerRow> {
    if (!input.token.startsWith(RUNNER_TOKEN_PREFIX)) {
      throw new HttpError(401, 'runner_token_invalid', 'invalid runner registration token')
    }
    const name = input.name.trim()
    if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_name', 'runner name must be 1-120 characters')
    const { canonicalBase64 } = parseEd25519Spki(input.publicKey)
    const requestedLabels = normalizeLabels(input.labels)
    const maxConcurrency = input.maxConcurrency === undefined
      ? 1
      : Math.max(1, Math.min(MAX_RUNNER_CONCURRENCY, Math.floor(input.maxConcurrency)))
    const version = typeof input.version === 'string' && input.version.trim() !== '' ? input.version.trim().slice(0, 64) : null
    const tokenHash = sha256(input.token)
    const now = Date.now()

    const runnerId = await retryTransaction(db, async (tx) => {
      const tok = await tx.get<RunnerTokenRow>(
        'SELECT * FROM runner_tokens WHERE tenant_id = $1 AND token_hash = $2',
        [tenantId, tokenHash],
      )
      if (tok === undefined || tok.revoked_at !== null) {
        throw new HttpError(401, 'runner_token_invalid', 'invalid or revoked runner token')
      }
      if (tok.expires_at !== null && Number(tok.expires_at) <= now) {
        throw new HttpError(401, 'runner_token_expired', 'runner registration token expired')
      }
      if (tok.max_uses !== null && Number(tok.used_count) >= Number(tok.max_uses)) {
        throw new HttpError(401, 'runner_token_exhausted', 'runner registration token usage limit reached')
      }
      const updated = tok.max_uses !== null
        ? await tx.run(
            'UPDATE runner_tokens SET used_count = used_count + 1 WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL AND used_count < $3',
            [tenantId, tok.id, tok.max_uses],
          )
        : await tx.run(
            'UPDATE runner_tokens SET used_count = used_count + 1 WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL',
            [tenantId, tok.id],
          )
      if (updated !== 1) throw new HttpError(401, 'runner_token_exhausted', 'runner registration token usage limit reached')
      const tokenLabels = parseJsonStringArray(tok.labels_json) ?? []
      if (tokenLabels.length > 0 && requestedLabels.some(label => !tokenLabels.includes(label))) {
        throw new HttpError(403, 'runner_labels_not_allowed', 'requested runner labels must be a subset of token labels')
      }
      const mergedLabels = tokenLabels.length > 0
        ? (requestedLabels.length > 0 ? requestedLabels : tokenLabels)
        : requestedLabels
      const id = newId('runr')
      await tx.run(
        `INSERT INTO runners (id, tenant_id, department_id, name, public_key, labels_json, max_concurrency, status, version, last_seen_at, created_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9, $9, NULL)`,
        [id, tenantId, tok.department_id, name, canonicalBase64, JSON.stringify(mergedLabels), maxConcurrency, version, now],
      )
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'system',
        action: 'runner.registered',
        target: id,
        detail: { name, departmentId: tok.department_id ?? undefined, tokenId: tok.id },
      })
      return id
    }, { isolation: 'read_committed' })

    return (await getRunner(runnerId)) as RunnerRow
  }

  async function authenticateRunnerProof(
    runnerId: string | undefined,
    proof: string | undefined,
    method: string,
    pathWithQuery: string,
    body: string,
    now = Date.now(),
  ): Promise<RunnerRow> {
    if (runnerId === undefined || runnerId === '' || proof === undefined || proof === '') {
      throw new HttpError(401, 'unauthorized', 'runner identity and proof headers required')
    }
    const runner = await getRunner(runnerId)
    if (runner === undefined || runner.status !== 'active') {
      throw new HttpError(401, 'runner_revoked', 'runner is not active')
    }
    const { key } = parseEd25519Spki(runner.public_key)
    const checked = verifyDeviceProof(key, proof, method, pathWithQuery, now, body)
    if (!checked.ok) {
      if (checked.reason === 'clock_skew') {
        throw new HttpError(401, 'clock_skew', 'runner clock skew exceeds allowed window', { serverTime: now })
      }
      throw new HttpError(401, 'invalid_proof', 'invalid runner request proof')
    }
    const proofHash = sha256('runner:' + runnerId + ':' + proof)
    const inserted = await db.run(
      'INSERT INTO used_device_proofs (tenant_id, proof_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, proof_hash) DO NOTHING',
      [tenantId, proofHash, now + 10 * 60 * 1000],
    )
    if (inserted === 0) {
      throw new HttpError(401, 'proof_replayed', 'runner request proof already used')
    }
    if (runner.last_seen_at === null || now - Number(runner.last_seen_at) >= RUNNER_LAST_SEEN_THROTTLE_MS) {
      await db.run('UPDATE runners SET last_seen_at = $1 WHERE tenant_id = $2 AND id = $3', [now, tenantId, runnerId])
    }
    return runner
  }

  async function updateRunnerStatus(id: string, status: 'active' | 'disabled' | 'revoked', actorId: string): Promise<RunnerRow> {
    const existing = await getRunner(id)
    if (existing === undefined) throw new HttpError(404, 'runner_not_found')
    if (existing.status === 'revoked' && status !== 'revoked') {
      throw new HttpError(400, 'runner_already_revoked', 'revoked runners cannot be reactivated')
    }
    const now = Date.now()
    await db.run(
      'UPDATE runners SET status = $1, revoked_at = $2 WHERE tenant_id = $3 AND id = $4',
      [status, status === 'revoked' ? now : null, tenantId, id],
    )
    if (status === 'revoked') {
      const activeRuns = await db.all<TaskRunRow>(
        "SELECT * FROM task_runs WHERE tenant_id = $1 AND runner_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
        [tenantId, id],
      )
      for (const run of activeRuns) {
        await revokeRunCredentials(run.id, run.gateway_key_sealed)
        const updated = await db.run(
          "UPDATE task_runs SET status = 'cancelled', cancelled = 1, error_summary = 'runner_revoked', lease_token = NULL, lease_expires_at = NULL, finished_at = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
          [now, tenantId, run.id],
        )
        if (updated === 1) {
          if (approvalStore !== undefined) {
            await approvalStore.cancelPendingApprovalsForRun(run.id, 'runner_revoked', now)
          }
          emitRunTerminal(await getRun(run.id))
        }
      }
    }
    await store.audit({
      actorType: 'admin',
      actorId,
      action: status === 'revoked' ? 'runner.revoked' : 'runner.updated',
      target: id,
      detail: { status },
    })
    return (await getRunner(id)) as RunnerRow
  }

  // ---------- scheduled jobs ----------

  async function listJobs(filter?: { ownerUserId?: string }): Promise<ScheduledJobRow[]> {
    if (filter?.ownerUserId !== undefined && filter.ownerUserId !== '') {
      return db.all<ScheduledJobRow>(
        'SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND owner_user_id = $2 ORDER BY created_at DESC',
        [tenantId, filter.ownerUserId],
      )
    }
    return db.all<ScheduledJobRow>('SELECT * FROM scheduled_jobs WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId])
  }

  async function getJob(id: string): Promise<ScheduledJobRow | undefined> {
    return db.get<ScheduledJobRow>('SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function assertArchiveMaintainPermission(
    actorPerson: User | undefined,
    spaceId: string | null,
    prefix: string | null,
  ): Promise<void> {
    if (spaceId === null || spaceId === '') return
    if (actorPerson === undefined) return
    const cleanPrefix = prefix !== null ? prefix.replace(/^\/+|\/+$/g, '') : ''
    const probePath = cleanPrefix !== '' ? cleanPrefix + '/.archive-probe' : '.archive-probe'
    try {
      await knowledgeStore.assertPathPermission(actorPerson, spaceId, probePath, 'maintain')
    } catch {
      throw new HttpError(403, 'kb_archive_forbidden', 'maintain permission required on target knowledge space/prefix')
    }
  }

  async function saveJob(
    id: string | undefined,
    raw: Record<string, unknown>,
    actorId: string,
    actorPerson: User | undefined,
    validateOwnerMcps?: (owner: User, allowedMcpIds: string[]) => Promise<void>,
  ): Promise<ScheduledJobRow> {
    const existing = id !== undefined ? await getJob(id) : undefined
    if (id !== undefined && existing === undefined) throw new HttpError(404, 'schedule_not_found')

    const sourceKind: ScheduleSourceKind = existing?.source_kind ?? 'managed'
    if (existing !== undefined && sourceKind === 'personal_synced') {
      throw new HttpError(400, 'personal_schedule_read_only', 'personal_synced schedules cannot be edited from the console; use disable-personal instead')
    }
    const sourceDeviceId = sourceKind === 'personal_synced'
      ? (existing?.source_device_id ?? null)
      : null
    const externalScheduleId = sourceKind === 'personal_synced'
      ? (existing?.external_schedule_id ?? null)
      : null
    if (sourceKind === 'personal_synced' && (sourceDeviceId === null || externalScheduleId === null)) {
      throw new HttpError(400, 'invalid_personal_schedule', 'personal_synced jobs require sourceDeviceId and externalScheduleId')
    }

    const name = raw['name'] !== undefined ? String(raw['name']).trim() : (existing?.name ?? '')
    if (name === '' || name.length > 160) throw new HttpError(400, 'invalid_name', 'job name must be 1-160 characters')
    const ownerUserId = raw['ownerUserId'] !== undefined ? String(raw['ownerUserId']).trim() : (existing?.owner_user_id ?? '')
    if (ownerUserId === '') throw new HttpError(400, 'invalid_owner_user', 'ownerUserId is required')
    const owner = await store.user(ownerUserId)
    if (owner === undefined || owner.status !== 'active') {
      throw new HttpError(400, 'invalid_owner_user', 'owner account not found or disabled')
    }
    if (sourceKind === 'managed' && owner.account_kind !== 'service') {
      throw new HttpError(400, 'invalid_owner_user', 'managed scheduled jobs must bind to an active service account')
    }
    const prompt = raw['prompt'] !== undefined ? String(raw['prompt']) : (existing?.prompt ?? '')
    if (prompt.trim() === '' || prompt.length > MAX_JOB_PROMPT_CHARS) {
      throw new HttpError(400, 'invalid_prompt', `prompt must be 1-${String(MAX_JOB_PROMPT_CHARS)} characters`)
    }
    const rawKind = raw['scheduleKind'] !== undefined ? String(raw['scheduleKind']) : (existing?.schedule_kind ?? 'cron')
    if (!(SCHEDULE_KINDS as readonly string[]).includes(rawKind)) {
      throw new HttpError(400, 'invalid_schedule_kind', 'unsupported schedule kind')
    }
    const scheduleKind = rawKind as ScheduleKind
    const scheduleExpr = raw['scheduleExpr'] !== undefined ? String(raw['scheduleExpr']).trim() : (existing?.schedule_expr ?? '')
    const timeZone = validateTimeZone(raw['timeZone'] !== undefined ? String(raw['timeZone']) : (existing?.time_zone ?? 'Asia/Shanghai'))
    validateScheduleExpr(scheduleKind, scheduleExpr, timeZone)

    const targetDeviceId = raw['targetDeviceId'] !== undefined
      ? (typeof raw['targetDeviceId'] === 'string' && raw['targetDeviceId'].trim() !== '' ? raw['targetDeviceId'].trim() : null)
      : (existing?.target_device_id ?? null)
    if (targetDeviceId !== null) {
      const targetDev = await db.get<{ id: string; user_id: string; status: string }>(
        'SELECT id, user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetDeviceId],
      )
      if (targetDev === undefined || targetDev.status !== 'active') {
        throw new HttpError(400, 'target_device_not_found', 'target device not found or revoked')
      }
      if (sourceKind === 'managed' && targetDev.user_id !== ownerUserId) {
        throw new HttpError(
          400,
          'target_device_owner_mismatch',
          'managed scheduled jobs cannot target a device owned by another user; schedule by runner labels instead',
        )
      }
    }

    const runnerLabels = raw['runnerLabels'] !== undefined
      ? normalizeLabels(raw['runnerLabels'])
      : (parseJsonStringArray(existing?.runner_labels_json) ?? [])
    const allowedModels = raw['allowedModels'] !== undefined
      ? normalizeOptionalStringArray(raw['allowedModels'], 'allowed_models')
      : parseJsonStringArray(existing?.allowed_models_json)
    const defaultModel = raw['defaultModel'] !== undefined
      ? (typeof raw['defaultModel'] === 'string' && raw['defaultModel'].trim() !== '' ? raw['defaultModel'].trim() : null)
      : (existing?.default_model ?? null)
    const allowedMcpIds = raw['allowedMcpIds'] !== undefined
      ? (normalizeOptionalStringArray(raw['allowedMcpIds'], 'allowed_mcp_ids') ?? [])
      : (parseJsonStringArray(existing?.allowed_mcp_ids_json) ?? [])
    const allowedSkillIds = raw['allowedSkillIds'] !== undefined
      ? normalizeOptionalStringArray(raw['allowedSkillIds'], 'allowed_skill_ids')
      : parseJsonStringArray(existing?.allowed_skill_ids_json)
    const allowedKbSpaceIds = raw['allowedKbSpaceIds'] !== undefined
      ? (normalizeOptionalStringArray(raw['allowedKbSpaceIds'], 'allowed_kb_space_ids') ?? [])
      : (parseJsonStringArray(existing?.allowed_kb_space_ids_json) ?? [])
    const kbPreloadFiles = raw['kbPreloadFiles'] !== undefined ? Boolean(raw['kbPreloadFiles']) : (existing?.kb_preload_files === 1)

    const rawSecProfile = raw['securityProfile'] !== undefined ? String(raw['securityProfile']) : (existing?.security_profile ?? 'strict')
    if (!(SECURITY_PROFILE_VALUES as readonly string[]).includes(rawSecProfile)) {
      throw new HttpError(400, 'invalid_security_profile')
    }
    const securityProfile = rawSecProfile as 'relaxed' | 'standard' | 'strict'

    const rawPermMode = raw['permissionMode'] !== undefined ? String(raw['permissionMode']) : (existing?.permission_mode ?? 'workspace-write')
    if (!(TASK_RUN_PERMISSION_MODES as readonly string[]).includes(rawPermMode)) {
      throw new HttpError(400, 'invalid_permission_mode')
    }
    const permissionMode = rawPermMode as TaskRunPermissionMode
    if (securityProfile === 'strict' && permissionMode === 'danger-full-access') {
      throw new HttpError(400, 'invalid_permission_mode', 'strict security profile forbids danger-full-access permission mode')
    }

    const maxConcurrency = raw['maxConcurrency'] !== undefined
      ? Math.max(1, Math.min(MAX_JOB_CONCURRENCY, Math.floor(Number(raw['maxConcurrency']))))
      : (existing?.max_concurrency ?? 1)
    if (!Number.isSafeInteger(maxConcurrency)) throw new HttpError(400, 'invalid_max_concurrency')

    const rawOverlap = raw['overlapPolicy'] !== undefined ? String(raw['overlapPolicy']) : (existing?.overlap_policy ?? 'skip')
    if (!(OVERLAP_VALUES as readonly string[]).includes(rawOverlap)) throw new HttpError(400, 'invalid_overlap_policy')
    const overlapPolicy = rawOverlap as OverlapPolicy

    const maxAttempts = raw['maxAttempts'] !== undefined
      ? Math.max(1, Math.min(MAX_JOB_ATTEMPTS, Math.floor(Number(raw['maxAttempts']))))
      : (existing?.max_attempts ?? 1)
    if (!Number.isSafeInteger(maxAttempts)) throw new HttpError(400, 'invalid_max_attempts')

    const timeoutSeconds = raw['timeoutSeconds'] !== undefined
      ? Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(Number(raw['timeoutSeconds']))))
      : (existing?.timeout_seconds ?? 1800)
    if (!Number.isSafeInteger(timeoutSeconds)) throw new HttpError(400, 'invalid_timeout_seconds')

    const archiveKbSpaceId = raw['archiveKbSpaceId'] !== undefined
      ? (typeof raw['archiveKbSpaceId'] === 'string' && raw['archiveKbSpaceId'].trim() !== '' ? raw['archiveKbSpaceId'].trim() : null)
      : (existing?.archive_kb_space_id ?? null)
    const archiveKbPrefix = archiveKbSpaceId !== null
      ? (raw['archiveKbPrefix'] !== undefined
          ? (typeof raw['archiveKbPrefix'] === 'string' ? raw['archiveKbPrefix'].trim().replace(/^\/+|\/+$/g, '') : '')
          : (existing?.archive_kb_prefix ?? ''))
      : null
    if (archiveKbSpaceId !== null) {
      await assertArchiveMaintainPermission(actorPerson, archiveKbSpaceId, archiveKbPrefix)
    }

    const rawNotify = raw['notifyPolicy'] !== undefined ? String(raw['notifyPolicy']) : (existing?.notify_policy ?? 'on_failure')
    if (!(NOTIFY_VALUES as readonly string[]).includes(rawNotify)) throw new HttpError(400, 'invalid_notify_policy')
    const notifyPolicy = rawNotify as NotifyPolicy

    const enabled = raw['enabled'] !== undefined ? Boolean(raw['enabled']) : (existing !== undefined ? existing.enabled === 1 : true)
    if (validateOwnerMcps !== undefined) {
      await validateOwnerMcps(owner, allowedMcpIds)
    }

    const now = Date.now()
    const scheduleChanged = existing === undefined
      || existing.schedule_kind !== scheduleKind
      || existing.schedule_expr !== scheduleExpr
      || existing.time_zone !== timeZone
      || (existing.enabled === 0 && enabled)
    const nextRunAt = !enabled
      ? null
      : (existing !== undefined && !scheduleChanged
          ? existing.next_run_at
          : computeNextRunAt(scheduleKind, scheduleExpr, timeZone, now))
    const jobId = existing?.id ?? newId('job')
    if (existing === undefined) {
      await db.run(
        `INSERT INTO scheduled_jobs (
          id, tenant_id, name, source_kind, owner_user_id, source_device_id, external_schedule_id,
          prompt, schedule_kind, schedule_expr, time_zone, target_device_id, runner_labels_json,
          allowed_models_json, default_model, allowed_mcp_ids_json, allowed_skill_ids_json, allowed_kb_space_ids_json,
          kb_preload_files, security_profile, permission_mode, max_concurrency, overlap_policy, max_attempts,
          timeout_seconds, archive_kb_space_id, archive_kb_prefix, notify_policy, enabled, next_run_at,
          last_run_at, last_run_status, created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24,
          $25, $26, $27, $28, $29, $30,
          NULL, NULL, $31, $32, $32
        )`,
        [
          jobId, tenantId, name, sourceKind, ownerUserId, sourceDeviceId, externalScheduleId,
          prompt, scheduleKind, scheduleExpr, timeZone, targetDeviceId, JSON.stringify(runnerLabels),
          allowedModels !== null ? JSON.stringify(allowedModels) : null, defaultModel,
          JSON.stringify(allowedMcpIds),
          allowedSkillIds !== null ? JSON.stringify(allowedSkillIds) : null,
          JSON.stringify(allowedKbSpaceIds),
          kbPreloadFiles ? 1 : 0, securityProfile, permissionMode, maxConcurrency, overlapPolicy, maxAttempts,
          timeoutSeconds, archiveKbSpaceId, archiveKbPrefix, notifyPolicy, enabled ? 1 : 0, nextRunAt,
          actorId, now,
        ],
      )
      await store.audit({ actorType: 'admin', actorId, action: 'schedule.created', target: jobId, detail: { name, ownerUserId, scheduleKind, targetDeviceId: targetDeviceId ?? '', enabled } })
    } else {
      await db.run(
        `UPDATE scheduled_jobs SET
          name = $1, source_kind = $2, owner_user_id = $3, source_device_id = $4, external_schedule_id = $5,
          prompt = $6, schedule_kind = $7, schedule_expr = $8, time_zone = $9, target_device_id = $10, runner_labels_json = $11,
          allowed_models_json = $12, default_model = $13, allowed_mcp_ids_json = $14, allowed_skill_ids_json = $15, allowed_kb_space_ids_json = $16,
          kb_preload_files = $17, security_profile = $18, permission_mode = $19, max_concurrency = $20, overlap_policy = $21, max_attempts = $22,
          timeout_seconds = $23, archive_kb_space_id = $24, archive_kb_prefix = $25, notify_policy = $26, enabled = $27, next_run_at = $28,
          updated_at = $29
         WHERE tenant_id = $30 AND id = $31`,
        [
          name, sourceKind, ownerUserId, sourceDeviceId, externalScheduleId,
          prompt, scheduleKind, scheduleExpr, timeZone, targetDeviceId, JSON.stringify(runnerLabels),
          allowedModels !== null ? JSON.stringify(allowedModels) : null, defaultModel,
          JSON.stringify(allowedMcpIds),
          allowedSkillIds !== null ? JSON.stringify(allowedSkillIds) : null,
          JSON.stringify(allowedKbSpaceIds),
          kbPreloadFiles ? 1 : 0, securityProfile, permissionMode, maxConcurrency, overlapPolicy, maxAttempts,
          timeoutSeconds, archiveKbSpaceId, archiveKbPrefix, notifyPolicy, enabled ? 1 : 0, nextRunAt,
          now, tenantId, jobId,
        ],
      )
      await store.audit({ actorType: 'admin', actorId, action: 'schedule.updated', target: jobId, detail: { name, targetDeviceId: targetDeviceId ?? '', enabled } })
    }
    return (await getJob(jobId)) as ScheduledJobRow
  }

  async function deleteJob(id: string, actorId: string): Promise<void> {
    const changed = await db.run('DELETE FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (changed === 0) throw new HttpError(404, 'schedule_not_found')
    await store.audit({ actorType: 'admin', actorId, action: 'schedule.deleted', target: id })
  }

  async function enqueueRunForJob(
    job: ScheduledJobRow,
    triggerKind: TaskRunTriggerKind,
    triggeredBy: string | null,
    now = Date.now(),
    extra?: {
      imProvider?: string | null
      imChatId?: string | null
      imAccountId?: string | null
      imThreadId?: string | null
      imSessionId?: string | null
      imReplyHandleJson?: string | null
      promptOverride?: string | null
      promptAppend?: string | null
      promptAppendHeader?: string
    },
  ): Promise<TaskRunRow> {
    const runId = newId('run')
    let effectivePrompt = job.prompt
    if (extra?.promptAppend !== undefined && extra.promptAppend !== null && extra.promptAppend.trim() !== '') {
      const trimmedAppend = extra.promptAppend.trim()
      if (trimmedAppend.length > MAX_IM_PROMPT_APPEND_CHARS) {
        throw new HttpError(
          400,
          'prompt_append_too_long',
          `IM appended prompt exceeds maximum length of ${String(MAX_IM_PROMPT_APPEND_CHARS)} characters`,
        )
      }
      const header = extra.promptAppendHeader?.trim() || 'IM 附加说明'
      effectivePrompt = `${job.prompt}\n\n[${header}]\n${trimmedAppend}`
    } else if (extra?.promptOverride !== undefined && extra.promptOverride !== null && extra.promptOverride.trim() !== '') {
      effectivePrompt = extra.promptOverride.trim().slice(0, MAX_RUN_PROMPT_CHARS)
    }
    await db.run(
      `INSERT INTO task_runs (
        id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
        im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id, im_reply_handle_json,
        required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
        allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files, security_profile,
        permission_mode, timeout_seconds,
        gateway_key_sealed, dsh_session_id, prompt, status, attempt, max_attempts,
        lease_token, lease_expires_at, lease_heartbeat_at, exit_code, exit_signal,
        timed_out, cancelled, final_reason, error_summary, queued_at, started_at, finished_at,
        input_tokens, cache_read_tokens, output_tokens, cost_micros, mcp_calls, denial_count
      ) VALUES (
        $1, $2, $3, $4, $5, $6, NULL, $7,
        $8, $9, $10, $11, $12, $13,
        $14, $15, $16, $17,
        $18, $19, $20, $21,
        $22, $23,
        NULL, NULL, $24, 'queued', 0, $25,
        NULL, NULL, NULL, NULL, NULL,
        0, 0, NULL, NULL, $26, NULL, NULL,
        0, 0, 0, 0, 0, 0
      )`,
      [
        runId, tenantId, job.id, triggerKind, triggeredBy, job.owner_user_id, job.target_device_id,
        extra?.imProvider ?? null, extra?.imChatId ?? null, extra?.imAccountId ?? null, extra?.imThreadId ?? null, extra?.imSessionId ?? null, extra?.imReplyHandleJson ?? null,
        job.runner_labels_json, job.allowed_models_json, job.default_model, job.allowed_mcp_ids_json,
        job.allowed_skill_ids_json, job.allowed_kb_space_ids_json, job.kb_preload_files, job.security_profile,
        job.permission_mode, job.timeout_seconds,
        effectivePrompt, job.max_attempts, now,
      ],
    )
    return (await getRun(runId)) as TaskRunRow
  }

  // ---------- runs ----------

  async function getRun(id: string): Promise<TaskRunRow | undefined> {
    return db.get<TaskRunRow>('SELECT * FROM task_runs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function listPersonalJobsByOwner(ownerUserId: string): Promise<ScheduledJobRow[]> {
    return db.all<ScheduledJobRow>(
      "SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND owner_user_id = $2 AND source_kind = 'personal_synced' ORDER BY updated_at DESC LIMIT 200",
      [tenantId, ownerUserId],
    )
  }

  async function listRuns(filter: {
    status?: string
    jobId?: string
    userId?: string
    includeTriggeredBy?: boolean
    excludeUserIds?: readonly string[]
    runnerId?: string
    deviceId?: string
    deniedOnly?: boolean
    cursor?: { queuedAt: number; id: string }
    limit?: number
  } = {}): Promise<TaskRunRow[]> {
    const params: Param[] = [tenantId]
    let where = 'tenant_id = $1'
    if (filter.status !== undefined && filter.status !== '') {
      const statuses = expandRunStatusFilter(filter.status)
      if (statuses.length === 1) {
        params.push(statuses[0] as string)
        where += ' AND status = $' + String(params.length)
      } else {
        const phList = statuses.map((st) => {
          params.push(st)
          return '$' + String(params.length)
        }).join(', ')
        where += ` AND status IN (${phList})`
      }
    }
    if (filter.jobId !== undefined && filter.jobId !== '') {
      params.push(filter.jobId)
      where += ' AND job_id = $' + String(params.length)
    }
    if (filter.userId !== undefined && filter.userId !== '') {
      params.push(filter.userId)
      if (filter.includeTriggeredBy === true) {
        where += ` AND (user_id = $${String(params.length)} OR triggered_by = $${String(params.length)})`
      } else {
        where += ' AND user_id = $' + String(params.length)
      }
    }
    if (filter.excludeUserIds !== undefined && filter.excludeUserIds.length > 0) {
      const uniqueExcluded = [...new Set(filter.excludeUserIds.filter((id) => id !== ''))]
      if (uniqueExcluded.length > 0) {
        const phList = uniqueExcluded.map((uid) => {
          params.push(uid)
          return '$' + String(params.length)
        }).join(', ')
        where += ` AND user_id NOT IN (${phList})`
      }
    }
    if (filter.runnerId !== undefined && filter.runnerId !== '') {
      params.push(filter.runnerId)
      where += ' AND runner_id = $' + String(params.length)
    }
    if (filter.deviceId !== undefined && filter.deviceId !== '') {
      params.push(filter.deviceId)
      where += ' AND device_id = $' + String(params.length)
    }
    if (filter.deniedOnly === true) {
      where += ' AND denial_count > 0'
    }
    if (filter.cursor !== undefined) {
      params.push(filter.cursor.queuedAt, filter.cursor.id)
      const qIdx = String(params.length - 1)
      const idIdx = String(params.length)
      where += ` AND (queued_at < $${qIdx} OR (queued_at = $${qIdx} AND id < $${idIdx}))`
    }
    const limit = Math.max(1, Math.min(201, Math.floor(filter.limit ?? 100)))
    return db.all<TaskRunRow>(
      `SELECT * FROM task_runs WHERE ${where} ORDER BY queued_at DESC, id DESC LIMIT ${String(limit)}`,
      params,
    )
  }

  async function listRunEvents(runId: string, options?: { channel?: string; limit?: number }): Promise<TaskRunEventRow[]> {
    const params: Param[] = [tenantId, runId]
    let where = 'tenant_id = $1 AND run_id = $2'
    if (options?.channel === 'ledger' || options?.channel === 'ops') {
      params.push(options.channel)
      where += ' AND channel = $' + String(params.length)
    }
    const limit = Math.max(1, Math.min(1000, Math.floor(options?.limit ?? 500)))
    return db.all<TaskRunEventRow>(
      `SELECT * FROM task_run_events WHERE ${where} ORDER BY occurred_at ASC, seq ASC LIMIT ${String(limit)}`,
      params,
    )
  }

  async function listRunArtifacts(runId: string): Promise<TaskRunArtifactRecord[]> {
    return db.all<TaskRunArtifactRecord>(
      'SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2 ORDER BY created_at ASC, rel_path ASC',
      [tenantId, runId],
    )
  }

  async function getRunArtifactById(artifactId: string): Promise<TaskRunArtifactRecord | undefined> {
    return db.get<TaskRunArtifactRecord>(
      'SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND id = $2',
      [tenantId, artifactId],
    )
  }

  async function pollNextRun(runner: RunnerRow, options?: { skillBlobs?: boolean; protocol?: number }): Promise<RunnerLeasedRun | null> {
    const runnerLabels = new Set(parseJsonStringArray(runner.labels_json) ?? [])
    const now = Date.now()

    for (let attemptIdx = 0; attemptIdx < 3; attemptIdx += 1) {
      const leased = await retryTransaction(db, async (tx) => {
        // Lock the runner row under READ COMMITTED so concurrent polls cannot exceed max_concurrency or lease after revocation.
        const lockedRunner = await tx.run(
          "UPDATE runners SET last_seen_at = last_seen_at WHERE tenant_id = $1 AND id = $2 AND status = 'active'",
          [tenantId, runner.id],
        )
        if (lockedRunner !== 1) return null
        const runnerActive = await tx.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND runner_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
          [tenantId, runner.id],
        )
        if (Number(runnerActive?.n ?? 0) >= Number(runner.max_concurrency)) return null

        const deptRows = runner.department_id !== null && runner.department_id !== ''
          ? await tx.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId])
          : []
        const deptParent = new Map(deptRows.map(d => [d.id, d.parent_id]))
        const inRunnerDept = (userDeptId: string | null): boolean => {
          if (runner.department_id === null || runner.department_id === '') return true
          if (userDeptId === null || userDeptId === '') return false
          const seen = new Set<string>()
          let cur: string | null = userDeptId
          while (cur !== null && !seen.has(cur)) {
            if (cur === runner.department_id) return true
            seen.add(cur)
            cur = deptParent.get(cur) ?? null
          }
          return false
        }

        let cursorQueuedAt: number | null = null
        let cursorId: string | null = null
        for (let page = 0; page < POLL_MAX_PAGES; page += 1) {
          const candidates: TaskRunRow[] = cursorQueuedAt === null || cursorId === null
            ? await tx.all<TaskRunRow>(
                `SELECT * FROM task_runs
                 WHERE tenant_id = $1 AND status = 'queued' AND cancelled = 0 AND device_id IS NULL AND target_workspace_id IS NULL
                 ORDER BY queued_at ASC, id ASC
                 LIMIT ${String(POLL_CANDIDATE_LIMIT)}`,
                [tenantId],
              )
            : await tx.all<TaskRunRow>(
                `SELECT * FROM task_runs
                 WHERE tenant_id = $1 AND status = 'queued' AND cancelled = 0 AND device_id IS NULL AND target_workspace_id IS NULL
                   AND (queued_at > $2 OR (queued_at = $2 AND id > $3))
                 ORDER BY queued_at ASC, id ASC
                 LIMIT ${String(POLL_CANDIDATE_LIMIT)}`,
                [tenantId, cursorQueuedAt, cursorId],
              )
          if (candidates.length === 0) break
          const lastCandidate: TaskRunRow | undefined = candidates[candidates.length - 1]
          cursorQueuedAt = lastCandidate !== undefined ? Number(lastCandidate.queued_at) : null
          cursorId = lastCandidate?.id ?? null

          for (const candidate of candidates) {
            const required = parseJsonStringArray(candidate.required_labels_json) ?? []
            if (!required.every(label => runnerLabels.has(label))) continue
            const personRow = await tx.get<UserRow>(
              'SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id = $2',
              [tenantId, candidate.user_id],
            )
            if (personRow === undefined) continue
            const person = toUser(personRow)
            if (person.status !== 'active') continue
            if (!inRunnerDept(person.department_id)) continue

            if (candidate.job_id !== null) {
              await tx.run(
                'UPDATE scheduled_jobs SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
                [tenantId, candidate.job_id],
              )
              const jobRow = await tx.get<{ max_concurrency: number }>(
                'SELECT max_concurrency FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2',
                [tenantId, candidate.job_id],
              )
              const activeRow = await tx.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
                [tenantId, candidate.job_id],
              )
              if (Number(activeRow?.n ?? 0) >= Number(jobRow?.max_concurrency ?? 1)) continue
            }

            const leaseToken = 'lse_' + randomToken(24)
            const leaseExpiresAt = now + leaseTtlMs
            const updated = await tx.run(
              `UPDATE task_runs
               SET status = 'leased', runner_id = $1, lease_token = $2, lease_expires_at = $3,
                   lease_heartbeat_at = $4, attempt = attempt + 1, started_at = COALESCE(started_at, $4)
               WHERE tenant_id = $5 AND id = $6 AND status = 'queued' AND cancelled = 0`,
              [runner.id, leaseToken, leaseExpiresAt, now, tenantId, candidate.id],
            )
            if (updated !== 1) continue
            return { run: { ...candidate, runner_id: runner.id, lease_token: leaseToken, lease_expires_at: leaseExpiresAt, attempt: candidate.attempt + 1 }, person, leaseToken, leaseExpiresAt }
          }
          if (candidates.length < POLL_CANDIDATE_LIMIT) break
        }
        return null
      }, { isolation: 'read_committed' })

      if (leased === null) return null

      const { run, person, leaseToken, leaseExpiresAt } = leased
      const job = run.job_id !== null ? await getJob(run.job_id) : undefined
      const effectiveTimeoutSeconds = resolveEffectiveTimeoutSeconds(run.timeout_seconds, job?.timeout_seconds)
      let issuedGatewayKey: string | undefined
      let issuedKbRunToken: string | undefined
      const cleanupIssuedCredentials = async (): Promise<void> => {
        if (issuedGatewayKey !== undefined && gateway !== undefined) {
          await gateway.revoke(issuedGatewayKey).catch(() => undefined)
        }
        await revokeRunCredentials(run.id)
      }
      let composed: Awaited<ReturnType<Composer['composeForRun']>>
      try {
        composed = await composer.composeForRun(person, {
          runId: run.id,
          ...(options?.protocol !== undefined ? { protocol: options.protocol } : {}),
          allowedModels: parseJsonStringArray(run.allowed_models_json),
          defaultModel: run.default_model,
          allowedMcpIds: parseJsonStringArray(run.allowed_mcp_ids_json) ?? [],
          allowedSkillIds: parseJsonStringArray(run.allowed_skill_ids_json),
          allowedKbSpaceIds: parseJsonStringArray(run.allowed_kb_space_ids_json) ?? [],
          securityProfile: run.security_profile,
          permissionMode: run.permission_mode ?? job?.permission_mode ?? 'workspace-write',
          skillBlobs: options?.skillBlobs !== false,
          issueCredentials: async (scope) => {
            const out: { gatewayKey?: string; kbRunToken?: string } = {}
            if (scope.needsGatewayKey && gateway !== undefined) {
              const issued = await gateway.issue(person, scope.allowedModels, {
                runId: run.id,
                allowedModels: scope.allowedModels,
                allowedMcpIds: scope.allowedMcpIds,
              })
              issuedGatewayKey = issued.key
              out.gatewayKey = issued.key
              const keyHash = sha256(issued.key)
              if (gateway.kind === 'litellm') {
                await db.run(
                  'UPDATE task_runs SET gateway_key_sealed = $1, gateway_key_hash = $2 WHERE tenant_id = $3 AND id = $4',
                  [sealer.seal(issued.key), keyHash, tenantId, run.id],
                )
              } else {
                await db.run(
                  'UPDATE task_runs SET gateway_key_hash = $1 WHERE tenant_id = $2 AND id = $3',
                  [keyHash, tenantId, run.id],
                )
              }
            }
            if (scope.needsKnowledgeToken && scope.allowedKbSpaceIds.length > 0) {
              const kbExpiresAt = now + effectiveTimeoutSeconds * 1000 + 300_000
              const issuedKb = await knowledgeStore.issueRunToken(run.id, person.id, scope.allowedKbSpaceIds, kbExpiresAt)
              issuedKbRunToken = issuedKb.token
              out.kbRunToken = issuedKb.token
            }
            return out
          },
        })
      } catch (composeErr) {
        await cleanupIssuedCredentials()
        const errMessage = composeErr instanceof Error ? composeErr.message : String(composeErr)
        const failedUpdated = await db.run(
          "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
          ['compose_error: ' + errMessage.slice(0, 500), Date.now(), tenantId, run.id, leaseToken],
        )
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [Date.now(), tenantId, run.job_id],
          )
        }
        if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
        await store.audit({
          actorType: 'system',
          action: 'run.compose_failed',
          target: run.id,
          detail: { reason: 'compose_exception', runnerId: runner.id, message: errMessage.slice(0, 300) },
        }).catch(() => undefined)
        continue
      }

      if (!composed.ok) {
        await cleanupIssuedCredentials()
        const failedUpdated = await db.run(
          "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
          [composed.reason + ': ' + composed.message, Date.now(), tenantId, run.id, leaseToken],
        )
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [Date.now(), tenantId, run.job_id],
          )
        }
        if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
        await store.audit({
          actorType: 'system',
          action: 'run.compose_failed',
          target: run.id,
          detail: { reason: composed.reason, runnerId: runner.id },
        })
        continue
      }

      // Re-verify the lease was not cancelled or reclaimed while composeForRun was in flight.
      const stillValid = await db.get<{ id: string }>(
        "SELECT id FROM task_runs WHERE tenant_id = $1 AND id = $2 AND status = 'leased' AND cancelled = 0 AND lease_token = $3",
        [tenantId, run.id, leaseToken],
      )
      if (stillValid === undefined) {
        await cleanupIssuedCredentials()
        continue
      }

      const effectivePermMode = resolveEffectivePermissionMode({
        queued: run.permission_mode,
        jobMode: job?.permission_mode,
        disallowDangerFullAccess: composed.state.security?.disallowDangerFullAccess === true,
        securityProfile: composed.securityProfile,
      })

      return {
        runId: run.id,
        jobId: run.job_id,
        userId: run.user_id,
        leaseToken,
        leaseExpiresAt,
        leaseTtlMs: Math.max(1_000, leaseExpiresAt - now),
        attempt: run.attempt,
        maxAttempts: run.max_attempts,
        timeoutSeconds: effectiveTimeoutSeconds,
        permissionMode: effectivePermMode,
        securityProfile: composed.securityProfile,
        kbPreloadFiles: run.kb_preload_files === 1,
        prompt: run.prompt,
        signedDesiredState: composed.signed,
        gatewayKey: issuedGatewayKey ?? '',
        ...(issuedKbRunToken !== undefined ? { kbRunToken: issuedKbRunToken } : {}),
      }
    }
    return null
  }

  async function createMemberRun(input: {
    userId: string
    triggeredBy: string
    targetDeviceId?: string
    targetWorkspaceId?: string
    prompt: string
    triggerKind?: 'remote' | 'im' | 'escalation_resume'
    dshSessionId?: string
    permissionMode?: TaskRunPermissionMode
    securityProfile?: 'relaxed' | 'standard' | 'strict'
    timeoutSeconds?: number
    parentRunId?: string | null
    imProvider?: string | null
    imChatId?: string | null
    imAccountId?: string | null
    imThreadId?: string | null
    imSessionId?: string | null
    imReplyHandleJson?: string | null
    now?: number
  }): Promise<TaskRunRow> {
    const prompt = input.prompt.trim()
    if (prompt === '' || prompt.length > 32_000) {
      throw new HttpError(400, 'invalid_prompt', 'prompt must be 1..32000 characters')
    }
    const targetDeviceId = input.targetDeviceId?.trim() ?? ''
    const targetWorkspaceId = input.targetWorkspaceId?.trim() ?? ''
    let resolvedDeviceId: string | null = null
    let resolvedWorkspaceId: string | null = null
    let kind = 'web_managed'

    if (targetDeviceId !== '') {
      const dev = await db.get<{ id: string; user_id: string; status: string; device_kind: string | null; remote_dispatch_enabled: number | null }>(
        'SELECT id, user_id, status, device_kind, remote_dispatch_enabled FROM devices WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetDeviceId],
      )
      if (dev === undefined || dev.status !== 'active') {
        throw new HttpError(404, 'target_device_not_found', 'target execution node is offline or revoked')
      }
      if (dev.user_id !== input.userId) {
        throw new HttpError(403, 'forbidden', 'target execution node belongs to another member')
      }
      kind = dev.device_kind ?? 'desktop'
      if (kind === 'desktop' && Number(dev.remote_dispatch_enabled ?? 0) !== 1) {
        throw new HttpError(403, 'remote_dispatch_disabled', 'remote task dispatch is not enabled on this desktop device')
      }
      resolvedDeviceId = targetDeviceId
      if (targetWorkspaceId !== '') resolvedWorkspaceId = targetWorkspaceId
    } else if (targetWorkspaceId !== '') {
      const ws = await db.get<{ id: string; user_id: string; device_id: string | null }>(
        'SELECT id, user_id, device_id FROM web_workspaces WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetWorkspaceId],
      )
      if (ws === undefined) {
        throw new HttpError(404, 'workspace_not_found', 'target workspace not found')
      }
      if (ws.user_id !== input.userId) {
        throw new HttpError(403, 'forbidden', 'target workspace belongs to another member')
      }
      resolvedWorkspaceId = ws.id
      resolvedDeviceId = ws.device_id
    } else {
      throw new HttpError(400, 'invalid_target_device')
    }
    const rawSessionId = input.dshSessionId !== undefined ? input.dshSessionId.trim() : ''
    if (rawSessionId !== '' && !/^[A-Za-z0-9._:-]{1,128}$/u.test(rawSessionId)) {
      throw new HttpError(400, 'invalid_session_id', 'dshSessionId must be 1..128 safe characters')
    }
    const permMode: TaskRunPermissionMode = input.permissionMode !== undefined
      && (TASK_RUN_PERMISSION_MODES as readonly string[]).includes(input.permissionMode)
      ? input.permissionMode
      : 'workspace-write'
    const secProfile = input.securityProfile !== undefined
      && (SECURITY_PROFILE_VALUES as readonly string[]).includes(input.securityProfile)
      ? input.securityProfile
      : 'strict'
    const timeoutSeconds = input.timeoutSeconds !== undefined && Number.isFinite(input.timeoutSeconds)
      ? Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(input.timeoutSeconds)))
      : 1800
    const now = input.now ?? Date.now()
    const id = newId('run')

    const validateSessionOnDevice = async (tx: Db, deviceId: string | null): Promise<string | null> => {
      if (rawSessionId === '') return null
      if (deviceId === null) {
        throw new HttpError(400, 'session_requires_enrolled_device', 'cannot attach session before workspace device completes bootstrap')
      }
      const exactRow = await tx.get<{ dsh_session_id: string }>(
        'SELECT dsh_session_id FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND device_id = $3 AND dsh_session_id = $4 AND deleted_at IS NULL',
        [tenantId, input.userId, deviceId, rawSessionId],
      )
      if (exactRow !== undefined) return rawSessionId
      // Restrict fallback lookup to the caller's own records so cross-user session existence is never leaked.
      const ownOtherDevice = await tx.get<{ device_id: string }>(
        'SELECT device_id FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND dsh_session_id = $3 AND deleted_at IS NULL LIMIT 1',
        [tenantId, input.userId, rawSessionId],
      )
      if (ownOtherDevice !== undefined) {
        throw new HttpError(403, 'session_device_mismatch', 'selected session does not belong to the target execution node')
      }
      throw new HttpError(404, 'session_not_found_on_target_device', 'selected session does not exist on the target execution node')
    }

    if (targetDeviceId === '' && targetWorkspaceId !== '') {
      await retryTransaction(db, async (tx) => {
        const locked = await tx.run(
          'UPDATE web_workspaces SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2',
          [tenantId, targetWorkspaceId],
        )
        if (locked !== 1) {
          throw new HttpError(404, 'workspace_not_found', 'target workspace not found')
        }
        const ws = await tx.get<{ id: string; user_id: string; device_id: string | null }>(
          'SELECT id, user_id, device_id FROM web_workspaces WHERE tenant_id = $1 AND id = $2',
          [tenantId, targetWorkspaceId],
        )
        if (ws === undefined) {
          throw new HttpError(404, 'workspace_not_found', 'target workspace not found')
        }
        if (ws.user_id !== input.userId) {
          throw new HttpError(403, 'forbidden', 'target workspace belongs to another member')
        }
        resolvedWorkspaceId = ws.id
        resolvedDeviceId = ws.device_id
        const dshSessionId = await validateSessionOnDevice(tx, resolvedDeviceId)
        await tx.run(
          `INSERT INTO task_runs (
             id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id, target_workspace_id,
             parent_run_id, handed_off_to_run_id, im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id, im_reply_handle_json,
             required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
             allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
             security_profile, permission_mode, timeout_seconds, gateway_key_sealed, gateway_key_hash, dsh_session_id,
             prompt, status, attempt, max_attempts, queued_at
           ) VALUES ($1, $2, NULL, $3, $4, $5, NULL, $6, $7, $8, NULL, $9, $10, $11, $12, $13, $14, '[]', NULL, NULL, NULL, NULL, NULL, 0, $15, $16, $17, NULL, NULL, $18, $19, 'queued', 0, 1, $20)`,
          [
            id,
            tenantId,
            input.triggerKind ?? 'remote',
            input.triggeredBy,
            input.userId,
            resolvedDeviceId,
            resolvedWorkspaceId,
            input.parentRunId ?? null,
            input.imProvider ?? null,
            input.imChatId ?? null,
            input.imAccountId ?? null,
            input.imThreadId ?? null,
            input.imSessionId ?? null,
            input.imReplyHandleJson ?? null,
            secProfile,
            permMode,
            timeoutSeconds,
            dshSessionId,
            prompt,
            now,
          ],
        )
      })
    } else {
      const dshSessionId = await validateSessionOnDevice(db, resolvedDeviceId)
      await db.run(
        `INSERT INTO task_runs (
           id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id, target_workspace_id,
           parent_run_id, handed_off_to_run_id, im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id, im_reply_handle_json,
           required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
           allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
           security_profile, permission_mode, timeout_seconds, gateway_key_sealed, gateway_key_hash, dsh_session_id,
           prompt, status, attempt, max_attempts, queued_at
         ) VALUES ($1, $2, NULL, $3, $4, $5, NULL, $6, $7, $8, NULL, $9, $10, $11, $12, $13, $14, '[]', NULL, NULL, NULL, NULL, NULL, 0, $15, $16, $17, NULL, NULL, $18, $19, 'queued', 0, 1, $20)`,
        [
          id,
          tenantId,
          input.triggerKind ?? 'remote',
          input.triggeredBy,
          input.userId,
          resolvedDeviceId,
          resolvedWorkspaceId,
          input.parentRunId ?? null,
          input.imProvider ?? null,
          input.imChatId ?? null,
          input.imAccountId ?? null,
          input.imThreadId ?? null,
          input.imSessionId ?? null,
          input.imReplyHandleJson ?? null,
          secProfile,
          permMode,
          timeoutSeconds,
          dshSessionId,
          prompt,
          now,
        ],
      )
    }
    await store.audit({
      actorType: input.triggerKind === 'im' ? 'system' : 'user',
      actorId: input.triggeredBy,
      action: 'run.member_dispatched',
      target: id,
      detail: {
        deviceId: resolvedDeviceId ?? '',
        workspaceId: resolvedWorkspaceId ?? '',
        deviceKind: kind,
        permissionMode: permMode,
        timeoutSeconds,
        triggerKind: input.triggerKind ?? 'remote',
      },
    })
    const created = await getRun(id)
    if (created === undefined) throw new Error('failed to read created member run')
    return created
  }

  async function markQueuedRunFailed(
    runId: string,
    finalReason: string,
    errorSummary: string,
    now = Date.now(),
  ): Promise<TaskRunRow | undefined> {
    const updated = await db.run(
      `UPDATE task_runs
       SET status = 'failed',
           final_reason = $1,
           error_summary = $2,
           finished_at = $3
       WHERE tenant_id = $4 AND id = $5 AND status = 'queued'`,
      [finalReason.slice(0, 128), errorSummary.slice(0, 4000), now, tenantId, runId],
    )
    if (updated !== 1) return undefined
    const failedRun = await getRun(runId)
    emitRunTerminal(failedRun)
    return failedRun
  }

  async function bindQueuedRunsForWorkspace(
    tx: Pick<Db, 'run'>,
    workspaceId: string,
    userId: string,
    deviceId: string,
  ): Promise<number> {
    return tx.run(
      `UPDATE task_runs
       SET device_id = $1
       WHERE tenant_id = $2 AND target_workspace_id = $3 AND user_id = $4 AND device_id IS NULL AND status = 'queued'`,
      [deviceId, tenantId, workspaceId, userId],
    )
  }

  async function finalizeHandedOffParentRun(runId: string, gatewayKeySealed: string | null): Promise<void> {
    await revokeRunCredentials(runId, gatewayKeySealed)
    const usage = await summarizeRunUsage(runId)
    await db.run(
      `UPDATE task_runs
       SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
       WHERE tenant_id = $6 AND id = $7`,
      [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, runId],
    )
  }

  async function pollNextDeviceRun(
    deviceId: string,
    userId: string,
    options: { skillBlobs?: boolean; protocol?: number } = {},
  ): Promise<RunnerLeasedRun | null> {
    const now = Date.now()
    const leaseToken = randomToken()
    const leaseExpiresAt = now + leaseTtlMs

    const claimed = await retryTransaction(db, async (tx) => {
      // Acquire row-level write lock on the active device row so PostgreSQL READ COMMITTED
      // transactions strictly serialize GUI mutual exclusion per device.
      const locked = await tx.run(
        "UPDATE devices SET last_seen_at = last_seen_at WHERE tenant_id = $1 AND id = $2 AND status = 'active'",
        [tenantId, deviceId],
      )
      if (locked !== 1) return null

      // Block polling during workspace tier escalation or non-running state so the old web container
      // can never claim an escalation_resume child run while draining before container swap.
      const wsRow = await tx.get<{ status: string; pending_workspace_kind: string | null }>(
        'SELECT status, pending_workspace_kind FROM web_workspaces WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      if (wsRow !== undefined && (wsRow.pending_workspace_kind !== null || wsRow.status !== 'running')) {
        return null
      }

      const busy = await tx.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND device_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
        [tenantId, deviceId],
      )
      if (Number(busy?.n ?? 0) > 0) return null

      let cursorQueuedAt: number | null = null
      let cursorId = ''
      for (let page = 0; page < POLL_MAX_PAGES; page += 1) {
        const candidates: TaskRunRow[] = cursorQueuedAt === null
          ? await tx.all<TaskRunRow>(
              `SELECT * FROM task_runs
               WHERE tenant_id = $1 AND device_id = $2 AND status = 'queued' AND cancelled = 0
               ORDER BY queued_at ASC, id ASC
               LIMIT ${String(POLL_CANDIDATE_LIMIT)}`,
              [tenantId, deviceId],
            )
          : await tx.all<TaskRunRow>(
              `SELECT * FROM task_runs
               WHERE tenant_id = $1 AND device_id = $2 AND status = 'queued' AND cancelled = 0
                 AND (queued_at > $3 OR (queued_at = $3 AND id > $4))
               ORDER BY queued_at ASC, id ASC
               LIMIT ${String(POLL_CANDIDATE_LIMIT)}`,
              [tenantId, deviceId, cursorQueuedAt, cursorId],
            )
        if (candidates.length === 0) return null
        for (const candidate of candidates) {
          if (candidate.user_id !== userId) continue
          const personRow = await tx.get<UserRow>(
            'SELECT ' + USER_COLUMNS + ' FROM users WHERE tenant_id = $1 AND id = $2',
            [tenantId, candidate.user_id],
          )
          if (personRow === undefined) continue
          const person = toUser(personRow)
          if (person.status !== 'active') continue
          if (candidate.job_id !== null) {
            const jobRow = await tx.get<{ max_concurrency: number }>(
              'SELECT max_concurrency FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2',
              [tenantId, candidate.job_id],
            )
            if (jobRow !== undefined) {
              const jobActive = await tx.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
                [tenantId, candidate.job_id],
              )
              if (Number(jobActive?.n ?? 0) >= Number(jobRow.max_concurrency)) continue
            }
          }
          const updated = await tx.run(
            `UPDATE task_runs
             SET status = 'leased', runner_id = NULL, lease_token = $1, lease_expires_at = $2,
                 lease_heartbeat_at = $3, started_at = COALESCE(started_at, $3), attempt = attempt + 1
             WHERE tenant_id = $4 AND id = $5 AND status = 'queued' AND cancelled = 0 AND device_id = $6`,
            [leaseToken, leaseExpiresAt, now, tenantId, candidate.id, deviceId],
          )
          if (updated !== 1) continue
          return {
            run: {
              ...candidate,
              status: 'leased' as const,
              runner_id: null,
              lease_token: leaseToken,
              lease_expires_at: leaseExpiresAt,
              lease_heartbeat_at: now,
              attempt: Number(candidate.attempt) + 1,
            },
            person,
          }
        }
        const tail = candidates[candidates.length - 1]
        if (tail === undefined || candidates.length < POLL_CANDIDATE_LIMIT) break
        cursorQueuedAt = Number(tail.queued_at)
        cursorId = tail.id
      }
      return null
    }, { isolation: 'read_committed' })

    if (claimed === null) return null
    const { run, person } = claimed
    const job = run.job_id !== null ? await getJob(run.job_id) : undefined
    let issuedGatewayKey: string | undefined
    let issuedKbRunToken: string | undefined
    const cleanupIssuedCredentials = async (): Promise<void> => {
      if (issuedGatewayKey !== undefined) {
        const sealed = gateway?.kind === 'litellm' ? sealer.seal(issuedGatewayKey) : null
        await revokeRunCredentials(run.id, sealed)
      } else if (issuedKbRunToken !== undefined) {
        await db.run('DELETE FROM kb_run_tokens WHERE tenant_id = $1 AND run_id = $2', [tenantId, run.id])
      }
    }
    const effectiveTimeoutSeconds = resolveEffectiveTimeoutSeconds(run.timeout_seconds, job?.timeout_seconds)
    let composed
    try {
      const parsedMcpIds = run.allowed_mcp_ids_json === null ? null : (parseJsonStringArray(run.allowed_mcp_ids_json) ?? [])
      const parsedKbIds = run.allowed_kb_space_ids_json === null ? null : (parseJsonStringArray(run.allowed_kb_space_ids_json) ?? [])
      composed = await composer.composeForRun(person, {
        runId: run.id,
        targetKind: 'device',
        protocol: options.protocol ?? 16,
        allowedModels: parseJsonStringArray(run.allowed_models_json),
        defaultModel: run.default_model,
        allowedMcpIds: parsedMcpIds,
        allowedSkillIds: parseJsonStringArray(run.allowed_skill_ids_json),
        allowedKbSpaceIds: parsedKbIds,
        securityProfile: run.security_profile,
        permissionMode: run.permission_mode ?? job?.permission_mode ?? 'workspace-write',
        skillBlobs: options.skillBlobs !== false,
        issueCredentials: async (scope) => {
          const out: { gatewayKey?: string; kbRunToken?: string } = {}
          if (scope.needsGatewayKey && gateway !== undefined) {
            const issued = await gateway.issue(person, scope.allowedModels, {
              runId: run.id,
              allowedModels: scope.allowedModels,
              allowedMcpIds: scope.allowedMcpIds,
            })
            issuedGatewayKey = issued.key
            out.gatewayKey = issued.key
            const keyHash = sha256(issued.key)
            if (gateway.kind === 'litellm') {
              await db.run(
                'UPDATE task_runs SET gateway_key_sealed = $1, gateway_key_hash = $2 WHERE tenant_id = $3 AND id = $4',
                [sealer.seal(issued.key), keyHash, tenantId, run.id],
              )
            } else {
              await db.run(
                'UPDATE task_runs SET gateway_key_hash = $1 WHERE tenant_id = $2 AND id = $3',
                [keyHash, tenantId, run.id],
              )
            }
          }
          if (scope.needsKnowledgeToken && scope.allowedKbSpaceIds.length > 0) {
            const kbExpiresAt = now + effectiveTimeoutSeconds * 1000 + 300_000
            const issuedKb = await knowledgeStore.issueRunToken(run.id, person.id, scope.allowedKbSpaceIds, kbExpiresAt)
            issuedKbRunToken = issuedKb.token
            out.kbRunToken = issuedKb.token
          }
          return out
        },
      })
    } catch (composeErr) {
      await cleanupIssuedCredentials()
      const errMessage = composeErr instanceof Error ? composeErr.message : String(composeErr)
      const failedUpdated = await db.run(
        "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
        ['compose_error: ' + errMessage.slice(0, 500), Date.now(), tenantId, run.id, leaseToken],
      )
      if (run.job_id !== null) {
        await db.run(
          "UPDATE scheduled_jobs SET last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
          [Date.now(), tenantId, run.job_id],
        )
      }
      if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
      return null
    }
    if (!composed.ok) {
      await cleanupIssuedCredentials()
      const failedUpdated = await db.run(
        "UPDATE task_runs SET status = 'failed', error_summary = $1, finished_at = $2, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $3 AND id = $4 AND lease_token = $5",
        [composed.reason + ': ' + composed.message, Date.now(), tenantId, run.id, leaseToken],
      )
      if (run.job_id !== null) {
        await db.run(
          "UPDATE scheduled_jobs SET last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
          [Date.now(), tenantId, run.job_id],
        )
      }
      if (failedUpdated === 1) emitRunTerminal(await getRun(run.id))
      return null
    }
    const stillValid = await db.get<{ id: string }>(
      "SELECT id FROM task_runs WHERE tenant_id = $1 AND id = $2 AND status = 'leased' AND cancelled = 0 AND lease_token = $3",
      [tenantId, run.id, leaseToken],
    )
    if (stillValid === undefined) {
      await cleanupIssuedCredentials()
      return null
    }
    const effectivePermissionMode = resolveEffectivePermissionMode({
      queued: run.permission_mode,
      jobMode: job?.permission_mode,
      disallowDangerFullAccess: composed.state.security?.disallowDangerFullAccess === true,
      securityProfile: composed.securityProfile,
    })
    let sessionPreset: string | null | undefined
    if (run.dsh_session_id !== null && run.dsh_session_id !== '') {
      const catRow = await db.get<{ preset: string | null }>(
        'SELECT preset FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND device_id = $3 AND dsh_session_id = $4 AND deleted_at IS NULL',
        [tenantId, run.user_id, deviceId, run.dsh_session_id],
      )
      sessionPreset = catRow?.preset ?? null
    }
    return {
      runId: run.id,
      jobId: run.job_id,
      userId: run.user_id,
      leaseToken,
      leaseExpiresAt,
      leaseTtlMs: Math.max(1_000, leaseExpiresAt - now),
      attempt: run.attempt,
      maxAttempts: run.max_attempts,
      timeoutSeconds: effectiveTimeoutSeconds,
      permissionMode: effectivePermissionMode,
      securityProfile: composed.securityProfile,
      kbPreloadFiles: run.kb_preload_files === 1,
      prompt: run.prompt,
      ...(run.dsh_session_id !== null && run.dsh_session_id !== '' ? { dshSessionId: run.dsh_session_id, sessionPreset: sessionPreset ?? null } : {}),
      signedDesiredState: composed.signed,
      gatewayKey: issuedGatewayKey ?? '',
      ...(issuedKbRunToken !== undefined ? { kbRunToken: issuedKbRunToken } : {}),
    }
  }

  async function requireActiveLease(runId: string, holderInput: LeaseHolder, leaseToken: string | undefined): Promise<TaskRunRow> {
    if (leaseToken === undefined || leaseToken === '') {
      throw new HttpError(409, 'lease_expired_or_mismatch', 'lease token required')
    }
    const holder = normalizeLeaseHolder(holderInput)
    const run = await getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const holderMatches = holder.kind === 'runner'
      ? run.runner_id === holder.id
      : run.device_id === holder.id && run.runner_id === null
    if (
      !holderMatches
      || run.lease_token !== leaseToken
      || !ACTIVE_STATUS_SET.has(run.status)
      || run.lease_expires_at === null
      || Number(run.lease_expires_at) <= Date.now()
    ) {
      throw new HttpError(409, 'lease_expired_or_mismatch', 'run lease expired or does not match')
    }
    return run
  }

  async function heartbeatRun(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    patch?: { status?: 'running' | 'awaiting_approval' | 'awaiting_takeover'; dshSessionId?: string },
  ): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs: number; cancel: boolean }> {
    const holder = normalizeLeaseHolder(holderInput)
    await requireActiveLease(runId, holder, leaseToken)
    if (
      patch?.status !== undefined
      && patch.status !== 'running'
      && patch.status !== 'awaiting_approval'
      && patch.status !== 'awaiting_takeover'
    ) {
      throw new HttpError(400, 'invalid_status', 'heartbeat status must be running, awaiting_approval, or awaiting_takeover')
    }
    const now = Date.now()
    const nextExpires = now + leaseTtlMs
    const updated = patch?.status === undefined
      ? await db.run(
          `UPDATE task_runs
           SET status = CASE WHEN status = 'leased' THEN 'running' ELSE status END,
               lease_expires_at = $1,
               lease_heartbeat_at = $2,
               dsh_session_id = COALESCE($3, dsh_session_id)
           WHERE tenant_id = $4 AND id = $5 AND lease_token = $6 AND ${holder.kind === 'runner' ? 'runner_id = $7' : 'device_id = $7 AND runner_id IS NULL'}
             AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [nextExpires, now, patch?.dshSessionId ?? null, tenantId, runId, leaseToken as string, holder.id],
        )
      : await db.run(
          `UPDATE task_runs
           SET status = $1,
               lease_expires_at = $2,
               lease_heartbeat_at = $3,
               dsh_session_id = COALESCE($4, dsh_session_id)
           WHERE tenant_id = $5 AND id = $6 AND lease_token = $7 AND ${holder.kind === 'runner' ? 'runner_id = $8' : 'device_id = $8 AND runner_id IS NULL'}
             AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [patch.status, nextExpires, now, patch.dshSessionId ?? null, tenantId, runId, leaseToken as string, holder.id],
        )
    if (updated !== 1) throw new HttpError(409, 'lease_expired_or_mismatch', 'lease lost during heartbeat')
    const latest = await db.get<{ cancelled: number }>(
      'SELECT cancelled FROM task_runs WHERE tenant_id = $1 AND id = $2',
      [tenantId, runId],
    )
    return { ok: true, leaseExpiresAt: nextExpires, leaseTtlMs: Math.max(1_000, nextExpires - now), cancel: Number(latest?.cancelled ?? 0) === 1 }
  }

  async function ingestRunEvents(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    events: readonly RunnerEventInput[],
  ): Promise<{ accepted: number; duplicates: number }> {
    const activeRun = await requireActiveLease(runId, holderInput, leaseToken)
    if (events.length > 500) throw new HttpError(400, 'too_many_events', 'at most 500 events per batch')
    const now = Date.now()
    interface ValidatedEvent {
      dshSessionId: string
      channel: 'ledger' | 'ops'
      formatVersion: number
      seq: number
      eventType: string
      severity: 'info' | 'warn' | 'error'
      payload: Record<string, unknown>
      payloadJson: string
      occurredAt: number
    }
    const validated: ValidatedEvent[] = []
    for (const ev of events) {
      if (typeof ev.dshSessionId !== 'string' || ev.dshSessionId.trim() === '') {
        throw new HttpError(400, 'invalid_event', 'dshSessionId required')
      }
      if (!(TASK_RUN_EVENT_CHANNELS as readonly string[]).includes(ev.channel)) {
        throw new HttpError(400, 'invalid_event', 'invalid channel')
      }
      if (!(TASK_RUN_EVENT_SEVERITIES as readonly string[]).includes(ev.severity)) {
        throw new HttpError(400, 'invalid_event', 'invalid severity')
      }
      if (!Number.isSafeInteger(ev.formatVersion) || ev.formatVersion < 0) {
        throw new HttpError(400, 'invalid_event', 'formatVersion must be >= 0')
      }
      if (!Number.isSafeInteger(ev.seq)) {
        throw new HttpError(400, 'invalid_event', 'seq must be an integer')
      }
      if (ev.channel === 'ledger' && ev.seq < 0) {
        throw new HttpError(400, 'invalid_event', 'ledger seq must be >= 0')
      }
      if (ev.channel === 'ops' && (ev.formatVersion !== 0 || ev.seq < 1)) {
        throw new HttpError(400, 'invalid_event', 'ops events require formatVersion=0 and seq>=1')
      }
      const eventType = typeof ev.eventType === 'string' && ev.eventType.trim() !== '' ? ev.eventType.trim().slice(0, 128) : 'unknown'
      const payloadObj = ev.payload !== null && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
        ? ev.payload as Record<string, unknown>
        : {}
      const payloadJson = JSON.stringify(payloadObj)
      if (Buffer.byteLength(payloadJson, 'utf8') > MAX_EVENT_PAYLOAD_BYTES) {
        throw new HttpError(400, 'event_payload_too_large', 'single event payload exceeds 64 KiB limit')
      }
      const occurredAt = Number.isFinite(ev.occurredAt) ? Math.floor(ev.occurredAt) : now
      validated.push({
        dshSessionId: ev.dshSessionId.trim(),
        channel: ev.channel,
        formatVersion: ev.formatVersion,
        seq: ev.seq,
        eventType,
        severity: ev.severity,
        payload: payloadObj,
        payloadJson,
        occurredAt,
      })
    }
    if (validated.length === 0) return { accepted: 0, duplicates: 0 }

    const txOutcome = await retryTransaction(db, async (tx) => {
      const existingRow = await tx.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM task_run_events WHERE tenant_id = $1 AND run_id = $2',
        [tenantId, runId],
      )
      let totalEvents = Number(existingRow?.n ?? 0)
      let accepted = 0
      let duplicates = 0
      let denialIncrements = 0
      const acceptedLedger: Array<{ eventType: string; severity: string; payload: Record<string, unknown> }> = []
      for (const ev of validated) {
        if (totalEvents >= MAX_EVENTS_PER_RUN) {
          throw new HttpError(400, 'event_limit_exceeded', 'run exceeded maximum 10000 events')
        }
        const inserted = await tx.run(
          `INSERT INTO task_run_events (
            id, tenant_id, run_id, dsh_session_id, channel, format_version, seq, event_type, severity, payload_json, occurred_at, received_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (tenant_id, run_id, dsh_session_id, channel, format_version, seq) DO NOTHING`,
          [newId('evt'), tenantId, runId, ev.dshSessionId, ev.channel, ev.formatVersion, ev.seq, ev.eventType, ev.severity, ev.payloadJson, ev.occurredAt, now],
        )
        if (inserted === 1) {
          accepted += 1
          totalEvents += 1
          if (ev.channel === 'ledger') {
            acceptedLedger.push({ eventType: ev.eventType, severity: ev.severity, payload: ev.payload })
          }
          if (ev.channel === 'ops' && (ev.eventType === 'tool.denied' || ev.eventType === 'security.blocked')) {
            denialIncrements += 1
          }
        } else {
          duplicates += 1
        }
      }
      if (denialIncrements > 0) {
        await tx.run(
          'UPDATE task_runs SET denial_count = denial_count + $1 WHERE tenant_id = $2 AND id = $3',
          [denialIncrements, tenantId, runId],
        )
      }
      return { accepted, duplicates, acceptedLedger }
    }, { isolation: 'read_committed' })
    if (onRunEvents !== undefined && txOutcome.acceptedLedger.length > 0) {
      void Promise.resolve().then(() => onRunEvents(activeRun, txOutcome.acceptedLedger)).catch(() => undefined)
    }
    return { accepted: txOutcome.accepted, duplicates: txOutcome.duplicates }
  }

  async function verifyActiveLeaseForArtifact(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    relPath: string,
  ): Promise<string> {
    await requireActiveLease(runId, holderInput, leaseToken)
    const normalizedPath = normalizeArtifactRelPath(relPath)
    const existing = await db.get<{ id: string }>(
      'SELECT id FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2 AND rel_path = $3',
      [tenantId, runId, normalizedPath],
    )
    if (existing === undefined) {
      const countRow = await db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2',
        [tenantId, runId],
      )
      if (Number(countRow?.n ?? 0) >= MAX_ARTIFACTS_PER_RUN) {
        throw new HttpError(400, 'artifact_limit_exceeded', 'too many artifacts uploaded for this run')
      }
    }
    return normalizedPath
  }

  async function recordServerOpsEvent(
    runId: string,
    dshSessionId: string | null,
    eventType: string,
    severity: 'info' | 'warn' | 'error',
    payload: Record<string, unknown>,
    now = Date.now(),
  ): Promise<void> {
    const sessionKey = (dshSessionId !== null && dshSessionId !== '' ? dshSessionId : 'server:' + runId)
    const maxRow = await db.get<{ m: number | null }>(
      "SELECT MAX(seq) AS m FROM task_run_events WHERE tenant_id = $1 AND run_id = $2 AND dsh_session_id = $3 AND channel = 'ops' AND format_version = 0",
      [tenantId, runId, sessionKey],
    )
    const nextSeq = Math.max(1, Number(maxRow?.m ?? 0) + 1)
    await db.run(
      `INSERT INTO task_run_events (
        id, tenant_id, run_id, dsh_session_id, channel, format_version, seq, event_type, severity, payload_json, occurred_at, received_at
      ) VALUES ($1, $2, $3, $4, 'ops', 0, $5, $6, $7, $8, $9, $9)
      ON CONFLICT (tenant_id, run_id, dsh_session_id, channel, format_version, seq) DO NOTHING`,
      [newId('evt'), tenantId, runId, sessionKey, nextSeq, eventType, severity, JSON.stringify(payload), now],
    ).catch(() => undefined)
  }

  async function attachRunArtifact(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    relPath: string,
    blob: StoredArtifactBlob,
    mimeType?: string,
  ): Promise<TaskRunArtifactRecord> {
    await requireActiveLease(runId, holderInput, leaseToken)
    return recordRunArtifact(db, tenantId, { runId, relPath, blob, mimeType })
  }

  async function completeRun(
    runId: string,
    holderInput: LeaseHolder,
    leaseToken: string | undefined,
    body: RunnerCompleteRequest,
  ): Promise<{ ok: true; status: TaskRunStatus; archivedCount: number; archiveWarning?: string }> {
    const holder = normalizeLeaseHolder(holderInput)
    const leaseHash = typeof leaseToken === 'string' && leaseToken !== '' ? sha256(leaseToken) : null
    const holderMatchesRow = (row: TaskRunRow): boolean => (
      holder.kind === 'runner'
        ? row.runner_id === holder.id
        : row.device_id === holder.id && row.runner_id === null
    )
    const preCheck = await getRun(runId)
    if (preCheck !== undefined) {
      if (preCheck.status === 'handed_off') {
        return { ok: true, status: 'handed_off', archivedCount: 0 }
      }
      if (
        !ACTIVE_STATUS_SET.has(preCheck.status)
        && leaseHash !== null
        && preCheck.completed_lease_hash === leaseHash
        && holderMatchesRow(preCheck)
      ) {
        return { ok: true, status: preCheck.status, archivedCount: 0 }
      }
    }
    const run = await requireActiveLease(runId, holder, leaseToken)
    const now = Date.now()
    let cancelled = body.cancelled === true || run.cancelled === 1
    const timedOut = body.timedOut === true
    let status: TaskRunStatus
    if (cancelled) status = 'cancelled'
    else if (timedOut) status = 'timed_out'
    else if (body.exitCode === 0 && (body.errorSummary === undefined || body.errorSummary === '')) status = 'succeeded'
    else status = 'failed'

    // Atomic lease-guarded transition with cancelled CAS check so concurrent cancelRun cannot be clobbered.
    const cappedReply = typeof body.assistantReplyText === 'string' && body.assistantReplyText.trim() !== ''
      ? body.assistantReplyText.trim().slice(0, 16_384)
      : null
    const holderCol = holder.kind === 'runner' ? 'runner_id = $15' : 'device_id = $15 AND runner_id IS NULL'
    const runAtomicComplete = (targetStatus: TaskRunStatus, targetCancelled: boolean, requireCancelledVal: 0 | 1 | null): Promise<number> => {
      const cancelGuard = requireCancelledVal === null ? '' : ` AND cancelled = ${String(requireCancelledVal)}`
      const errorExpr = targetCancelled ? 'COALESCE(error_summary, $8)' : '$8'
      return db.run(
        `UPDATE task_runs
         SET status = $1,
             dsh_session_id = COALESCE($2, dsh_session_id),
             exit_code = $3,
             exit_signal = $4,
             timed_out = $5,
             cancelled = $6,
             final_reason = $7,
             error_summary = ${errorExpr},
             final_reply_text = COALESCE($9, final_reply_text),
             finished_at = $10,
             completed_lease_hash = $11,
             lease_token = NULL,
             lease_expires_at = NULL
         WHERE tenant_id = $12 AND id = $13 AND lease_token = $14 AND ${holderCol}
           AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')${cancelGuard}`,
        [
          targetStatus,
          body.dshSessionId ?? null,
          body.exitCode ?? null,
          body.exitSignal ?? null,
          timedOut ? 1 : 0,
          targetCancelled ? 1 : 0,
          body.finalReason?.slice(0, 128) ?? null,
          body.errorSummary?.slice(0, 4000) ?? null,
          cappedReply,
          now,
          leaseHash,
          tenantId,
          runId,
          leaseToken as string,
          holder.id,
        ],
      )
    }

    let updated = await runAtomicComplete(status, cancelled, cancelled ? null : 0)
    if (updated !== 1) {
      const fresh = await getRun(runId)
      if (fresh !== undefined && fresh.status === 'handed_off') {
        return { ok: true, status: 'handed_off', archivedCount: 0 }
      }
      if (
        fresh !== undefined
        && !ACTIVE_STATUS_SET.has(fresh.status)
        && leaseHash !== null
        && fresh.completed_lease_hash === leaseHash
        && holderMatchesRow(fresh)
      ) {
        return { ok: true, status: fresh.status, archivedCount: 0 }
      }
      if (
        !cancelled
        && fresh !== undefined
        && holderMatchesRow(fresh)
        && fresh.lease_token === leaseToken
        && ACTIVE_STATUS_SET.has(fresh.status)
        && Number(fresh.cancelled) === 1
      ) {
        cancelled = true
        status = 'cancelled'
        updated = await runAtomicComplete('cancelled', true, 1)
      }
    }
    if (updated !== 1) throw new HttpError(409, 'lease_expired_or_mismatch', 'lease lost during completion')

    await revokeRunCredentials(runId, run.gateway_key_sealed)
    if (approvalStore !== undefined) {
      await approvalStore.cancelPendingApprovalsForRun(runId, `run_${status}`, now)
    }
    const usage = await summarizeRunUsage(runId)
    await db.run(
      `UPDATE task_runs
       SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
       WHERE tenant_id = $6 AND id = $7`,
      [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, runId],
    )

    if (run.job_id !== null) {
      await db.run(
        'UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = $2, updated_at = $1 WHERE tenant_id = $3 AND id = $4',
        [now, status, tenantId, run.job_id],
      )
    }

    let archivedCount = 0
    let archiveWarning: string | undefined
    const effectiveSessionId = body.dshSessionId ?? run.dsh_session_id
    if (
      status === 'succeeded'
      && run.device_id !== null
      && run.runner_id === null
      && effectiveSessionId !== null
      && effectiveSessionId !== ''
      && /^[A-Za-z0-9._:-]{1,128}$/u.test(effectiveSessionId)
    ) {
      const title = run.prompt.trim().replace(/\s+/gu, ' ').slice(0, 80) || effectiveSessionId
      await db.run(
        `INSERT INTO session_catalog (tenant_id, user_id, device_id, dsh_session_id, title, workspace_label, preset, turn_count, updated_at, deleted_at)
         VALUES ($1, $2, $3, $4, $5, NULL, NULL, 1, $6, NULL)
         ON CONFLICT (tenant_id, user_id, device_id, dsh_session_id) DO UPDATE SET
           turn_count = session_catalog.turn_count + 1,
           updated_at = $6
         WHERE session_catalog.deleted_at IS NULL`,
        [tenantId, run.user_id, run.device_id, effectiveSessionId, title, now],
      )
    }
    if (status === 'succeeded' && run.job_id !== null) {
      const job = await getJob(run.job_id)
      if (job?.archive_kb_space_id !== null && job?.archive_kb_space_id !== undefined && job.archive_kb_space_id !== '') {
        const execUser = await store.user(run.user_id)
        const ownerUser = execUser?.account_kind === 'service' && execUser.owner_user_id !== null
          ? await store.user(execUser.owner_user_id)
          : execUser
        const accountActive = execUser?.status === 'active'
          && (execUser.account_kind !== 'service' || ownerUser?.status === 'active')
        const prefix = (job.archive_kb_prefix ?? '').replace(/^\/+|\/+$/g, '')
        const probePath = prefix !== '' ? prefix + '/.archive-probe' : '.archive-probe'
        let canArchive = false
        if (accountActive && execUser !== undefined) {
          try {
            await knowledgeStore.assertPathPermission(execUser, job.archive_kb_space_id, probePath, 'maintain')
            canArchive = true
          } catch (_permErr) {
            // Maintain permission was revoked before run completion; skip archiving.
            canArchive = false
          }
        }
        if (!accountActive || execUser === undefined || !canArchive) {
          archiveWarning = !accountActive ? 'archive_account_inactive' : 'archive_permission_revoked'
          await store.audit({
            actorType: 'system',
            action: 'run.archive_skipped',
            target: runId,
            detail: { spaceId: job.archive_kb_space_id, reason: archiveWarning },
          })
          await recordServerOpsEvent(runId, effectiveSessionId, 'run.archive_skipped', 'warn', {
            spaceId: job.archive_kb_space_id,
            reason: archiveWarning,
          }, now)
        } else {
          const artifacts = await listRunArtifacts(runId)
          for (const art of artifacts) {
            const opened = await openArtifactStream(db, tenantId, artifactsDir, art.sha256)
            if (opened === undefined) continue
            const targetRelPath = [prefix, datePrefix(now), runId, art.rel_path].filter(Boolean).join('/')
            try {
              const staged = await knowledgeStore.stageStreamToTemp(opened.stream, {
                spaceId: job.archive_kb_space_id,
                relPath: targetRelPath,
              })
              try {
                const saved = await knowledgeStore.saveUploadedDocument({
                  spaceId: job.archive_kb_space_id,
                  relPath: targetRelPath,
                  title: art.rel_path.split('/').at(-1) ?? art.rel_path,
                  staged,
                  actorId: execUser.id,
                  tags: ['auto-run', runId],
                  summary: `自动任务输出文件（${runId}）`,
                  bumpRevision: true,
                })
                await db.run(
                  'UPDATE task_run_artifacts SET kb_space_id = $1, kb_document_id = $2 WHERE tenant_id = $3 AND id = $4',
                  [job.archive_kb_space_id, saved.document.id, tenantId, art.id],
                )
                archivedCount += 1
              } finally {
                await knowledgeStore.cleanupStagedBlob(staged)
              }
            } catch (err) {
              archiveWarning = err instanceof Error ? err.message : String(err)
              await store.audit({
                actorType: 'system',
                action: 'run.archive_skipped',
                target: runId,
                detail: { spaceId: job.archive_kb_space_id, artifactId: art.id, reason: archiveWarning },
              })
              await recordServerOpsEvent(runId, effectiveSessionId, 'run.archive_skipped', 'warn', {
                spaceId: job.archive_kb_space_id,
                artifactId: art.id,
                relPath: art.rel_path,
                reason: archiveWarning,
              }, now)
            }
          }
        }
      }
    }

    await store.audit({
      actorType: 'system',
      action: status === 'succeeded' ? 'run.succeeded' : 'run.finished',
      target: runId,
      detail: {
        status,
        exitCode: body.exitCode ?? undefined,
        timedOut,
        cancelled,
        ...(holder.kind === 'runner' ? { runnerId: holder.id } : { deviceId: holder.id }),
      },
    })
    emitRunTerminal(await getRun(runId))

    return { ok: true, status, archivedCount, ...(archiveWarning !== undefined ? { archiveWarning } : {}) }
  }

  async function cancelRun(
    runId: string,
    actorId: string,
    reason = 'admin_cancelled',
    actorType: 'admin' | 'user' = 'admin',
  ): Promise<TaskRunRow> {
    let run = await getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    if (run.status === 'handed_off') {
      // Cascade cancellation to the active descendant run created by workspace escalation.
      let cursor: TaskRunRow | undefined = run
      const visited = new Set<string>([run.id])
      for (let depth = 0; depth < 5 && cursor?.status === 'handed_off' && cursor.handed_off_to_run_id !== null && cursor.handed_off_to_run_id !== undefined; depth += 1) {
        const nextId = cursor.handed_off_to_run_id
        if (visited.has(nextId)) break
        visited.add(nextId)
        const child = await getRun(nextId)
        if (child === undefined) break
        if (child.status !== 'handed_off') {
          await cancelRun(child.id, actorId, reason, actorType)
          break
        }
        cursor = child
      }
      return run
    }
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'timed_out' || run.status === 'cancelled') {
      return run
    }
    const now = Date.now()
    let cancelledDirectly = false
    if (run.status === 'queued') {
      const updated = await db.run(
        "UPDATE task_runs SET status = 'cancelled', cancelled = 1, error_summary = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'queued'",
        [reason, now, tenantId, runId],
      )
      if (updated === 1) {
        cancelledDirectly = true
      } else {
        const latest = await getRun(runId)
        if (latest === undefined) throw new HttpError(404, 'run_not_found')
        if (latest.status === 'succeeded' || latest.status === 'failed' || latest.status === 'timed_out' || latest.status === 'cancelled' || latest.status === 'handed_off') {
          return latest
        }
        run = latest
      }
    }
    if (!cancelledDirectly) {
      await revokeRunCredentials(runId, run.gateway_key_sealed)
      const isWaitingStatus = run.status === 'awaiting_approval' || run.status === 'awaiting_takeover'
      const hasLease = run.lease_token !== null && run.lease_expires_at !== null
      const leaseAlreadyExpired = run.lease_expires_at === null || Number(run.lease_expires_at) <= now
      if (isWaitingStatus && leaseAlreadyExpired) {
        const finalized = hasLease
          ? await db.run(
              `UPDATE task_runs
               SET status = 'cancelled', cancelled = 1, error_summary = $1, finished_at = $2,
                   runner_id = NULL, lease_token = NULL, lease_expires_at = NULL
               WHERE tenant_id = $3 AND id = $4 AND status IN ('awaiting_approval', 'awaiting_takeover')
                 AND lease_token = $5 AND lease_expires_at <= $6`,
              [reason, now, tenantId, runId, run.lease_token, now],
            )
          : await db.run(
              `UPDATE task_runs
               SET status = 'cancelled', cancelled = 1, error_summary = $1, finished_at = $2,
                   runner_id = NULL, lease_token = NULL, lease_expires_at = NULL
               WHERE tenant_id = $3 AND id = $4 AND status IN ('awaiting_approval', 'awaiting_takeover')
                 AND lease_expires_at IS NULL`,
              [reason, now, tenantId, runId],
            )
        if (finalized === 1) {
          cancelledDirectly = true
          const usage = await summarizeRunUsage(runId)
          await db.run(
            `UPDATE task_runs
             SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
             WHERE tenant_id = $6 AND id = $7`,
            [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, runId],
          )
          if (run.job_id !== null) {
            await db.run(
              "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'cancelled', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
              [now, tenantId, run.job_id],
            )
          }
        }
      }
      if (!cancelledDirectly) {
        await db.run(
          "UPDATE task_runs SET cancelled = 1, error_summary = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
          [reason, tenantId, runId],
        )
      }
    }
    if (approvalStore !== undefined) {
      await approvalStore.cancelPendingApprovalsForRun(runId, reason, now)
    }
    await store.audit({ actorType, actorId, action: 'run.cancelled', target: runId, detail: { reason } })
    const latestRun = (await getRun(runId)) as TaskRunRow
    if (cancelledDirectly) emitRunTerminal(latestRun)
    return latestRun
  }

  async function cancelRunsForWorkspaceOrDevice(input: {
    workspaceId?: string
    deviceId?: string
    reason: string
    now?: number
  }): Promise<number> {
    const workspaceId = input.workspaceId?.trim() ?? ''
    const deviceId = input.deviceId?.trim() ?? ''
    if (workspaceId === '' && deviceId === '') return 0
    const now = input.now ?? Date.now()
    const params: Param[] = [tenantId]
    const matchParts: string[] = []
    if (workspaceId !== '') {
      params.push(workspaceId)
      matchParts.push(`target_workspace_id = $${String(params.length)}`)
    }
    if (deviceId !== '') {
      params.push(deviceId)
      matchParts.push(`device_id = $${String(params.length)}`)
    }
    const runs = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1
         AND (${matchParts.join(' OR ')})
         AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      params,
    )
    const reason = input.reason.slice(0, 128)
    let cancelledCount = 0
    for (const run of runs) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'cancelled',
               cancelled = 1,
               final_reason = $1,
               error_summary = COALESCE(error_summary, $1),
               finished_at = $2,
               lease_token = NULL,
               lease_expires_at = NULL
           WHERE tenant_id = $3
             AND id = $4
             AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [reason, now, tenantId, run.id],
        )
        if (updated !== 1) continue
        cancelledCount += 1
        await revokeRunCredentials(run.id)
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, reason, now)
        }
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'cancelled', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [now, tenantId, run.job_id],
          )
        }
        emitRunTerminal(await getRun(run.id))
      } catch (cancelErr) {
        console.warn('[automation] cancelRunsForWorkspaceOrDevice failed for run', run.id, cancelErr)
      }
    }
    return cancelledCount
  }

  async function emergencyStopDeviceRuns(
    deviceId: string,
    actorId: string,
    reason = 'emergency_stop',
    now = Date.now(),
  ): Promise<{ cancelled: number; remainingActive: number; failedRunIds: string[] }> {
    const trimmedDeviceId = deviceId.trim()
    if (trimmedDeviceId === '') return { cancelled: 0, remainingActive: 0, failedRunIds: [] }
    const runs = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1
         AND device_id = $2
         AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, trimmedDeviceId],
    )
    const normalizedReason = reason.trim().slice(0, 128) || 'emergency_stop'
    let cancelled = 0
    const failedRunIds: string[] = []
    for (const run of runs) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'cancelled',
               cancelled = 1,
               final_reason = $1,
               error_summary = COALESCE(error_summary, $1),
               finished_at = $2,
               lease_token = NULL,
               lease_expires_at = NULL
           WHERE tenant_id = $3
             AND id = $4
             AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
          [normalizedReason, now, tenantId, run.id],
        )
        if (updated !== 1) continue
        cancelled += 1
        await revokeRunCredentials(run.id)
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, normalizedReason, now)
        }
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'cancelled', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [now, tenantId, run.job_id],
          )
        }
        await store.audit({
          actorType: 'user',
          actorId,
          action: 'run.cancelled',
          target: run.id,
          detail: { reason: normalizedReason, deviceId: trimmedDeviceId },
        })
        emitRunTerminal(await getRun(run.id))
      } catch (cancelErr) {
        failedRunIds.push(run.id)
        console.warn('[automation] emergencyStopDeviceRuns failed for run', run.id, cancelErr)
      }
    }
    const remainingRow = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_runs
       WHERE tenant_id = $1
         AND device_id = $2
         AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, trimmedDeviceId],
    )
    return {
      cancelled,
      remainingActive: Number(remainingRow?.n ?? 0),
      failedRunIds,
    }
  }

  async function pauseAndRevokeForOffboard(ownerUserId: string): Promise<{ pausedServiceAccounts: string[]; pausedJobs: number; revokedRuns: number; reassignedApprovals: number }> {
    const pausedServiceAccounts = await store.pauseServiceAccountsByOwner(ownerUserId)
    const affectedUserIds = [ownerUserId, ...pausedServiceAccounts]
    const placeholders = affectedUserIds.map((_, idx) => '$' + String(idx + 3)).join(', ')
    const now = Date.now()
    const pausedJobs = await db.run(
      `UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, updated_at = $1 WHERE tenant_id = $2 AND owner_user_id IN (${placeholders}) AND enabled = 1`,
      [now, tenantId, ...affectedUserIds],
    )
    const activeRuns = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs WHERE tenant_id = $1 AND user_id IN (${placeholders.replace(/\$(\d+)/g, (_, n: string) => '$' + String(Number(n) - 1))}) AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
      [tenantId, ...affectedUserIds],
    )
    for (const run of activeRuns) {
      await revokeRunCredentials(run.id, run.gateway_key_sealed)
      const offboardUpdated = await db.run(
        "UPDATE task_runs SET status = 'cancelled', cancelled = 1, error_summary = 'owner_offboarded', finished_at = $1, lease_token = NULL, lease_expires_at = NULL WHERE tenant_id = $2 AND id = $3 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
        [now, tenantId, run.id],
      )
      if (approvalStore !== undefined) {
        await approvalStore.cancelPendingApprovalsForRun(run.id, 'owner_offboarded', now)
      }
      if (offboardUpdated === 1) emitRunTerminal(await getRun(run.id))
    }
    const reassignedIds = approvalStore !== undefined
      ? await approvalStore.reassignApprovalsForOffboard(ownerUserId)
      : []
    if (reassignedIds.length > 0) {
      await store.audit({
        actorType: 'system',
        action: 'approval.approver_offboarded',
        target: ownerUserId,
        detail: { reassignedCount: reassignedIds.length, approvalIds: reassignedIds.slice(0, 20).join(',') },
      })
    }
    if (pausedServiceAccounts.length > 0 || pausedJobs > 0 || activeRuns.length > 0 || reassignedIds.length > 0) {
      await store.audit({
        actorType: 'system',
        action: 'automation.owner_offboarded',
        target: ownerUserId,
        detail: {
          pausedServiceAccounts: pausedServiceAccounts.length,
          pausedJobs,
          revokedRuns: activeRuns.length,
          reassignedApprovals: reassignedIds.length,
        },
      })
    }
    return { pausedServiceAccounts, pausedJobs, revokedRuns: activeRuns.length, reassignedApprovals: reassignedIds.length }
  }

  async function schedulerTick(now = Date.now()): Promise<{ enqueued: number; skipped: number; reclaimed: number; timedOut: number }> {
    let enqueued = 0
    let skipped = 0
    let reclaimed = 0
    let timedOut = 0

    // 1. Dispatch due managed scheduled jobs atomically (next_run_at + task_runs insert in one transaction).
    const dueJobs = await db.all<ScheduledJobRow>(
      "SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND source_kind = 'managed' AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= $2 ORDER BY next_run_at ASC LIMIT 50",
      [tenantId, now],
    )
    for (const job of dueJobs) {
      try {
        const nextAt = computeNextRunAfterFire(job.schedule_kind, job.schedule_expr, job.time_zone, now)
        const outcome = await retryTransaction(db, async (tx) => {
          const ownerRow = await tx.get<{ status: string }>(
            'SELECT status FROM users WHERE tenant_id = $1 AND id = $2',
            [tenantId, job.owner_user_id],
          )
          if (ownerRow?.status !== 'active') {
            await tx.run(
              'UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND enabled = 1 AND next_run_at = $4',
              [now, tenantId, job.id, job.next_run_at],
            )
            return 'skip' as const
          }
          if (job.overlap_policy === 'skip') {
            const active = await tx.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
              [tenantId, job.id],
            )
            if (Number(active?.n ?? 0) >= job.max_concurrency) {
              const skippedClaim = await tx.run(
                'UPDATE scheduled_jobs SET next_run_at = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND enabled = 1 AND next_run_at = $5',
                [nextAt, now, tenantId, job.id, job.next_run_at],
              )
              if (skippedClaim !== 1) return 'race' as const
              await appendAuditInTransaction(tx, tenantId, {
                actorType: 'system',
                action: 'schedule.overlap_skipped',
                target: job.id,
                detail: { active: Number(active?.n ?? 0), maxConcurrency: job.max_concurrency },
              })
              return 'skip' as const
            }
          }
          const claimed = await tx.run(
            'UPDATE scheduled_jobs SET next_run_at = $1, last_run_at = $2, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND enabled = 1 AND next_run_at = $5',
            [nextAt, now, tenantId, job.id, job.next_run_at],
          )
          if (claimed !== 1) return 'race' as const
          const runId = newId('run')
          await tx.run(
            `INSERT INTO task_runs (
              id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
              required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
              allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files, security_profile,
              permission_mode, timeout_seconds,
              gateway_key_sealed, gateway_key_hash, dsh_session_id, prompt, status, attempt, max_attempts,
              lease_token, lease_expires_at, lease_heartbeat_at, exit_code, exit_signal,
              timed_out, cancelled, final_reason, error_summary, queued_at, started_at, finished_at,
              input_tokens, cache_read_tokens, output_tokens, cost_micros, mcp_calls, denial_count
            ) VALUES (
              $1, $2, $3, 'schedule', NULL, $4, NULL, $5,
              $6, $7, $8, $9,
              $10, $11, $12, $13,
              $14, $15,
              NULL, NULL, NULL, $16, 'queued', 0, $17,
              NULL, NULL, NULL, NULL, NULL,
              0, 0, NULL, NULL, $18, NULL, NULL,
              0, 0, 0, 0, 0, 0
            )`,
            [
              runId, tenantId, job.id, job.owner_user_id, job.target_device_id,
              job.runner_labels_json, job.allowed_models_json, job.default_model, job.allowed_mcp_ids_json,
              job.allowed_skill_ids_json, job.allowed_kb_space_ids_json, job.kb_preload_files, job.security_profile,
              job.permission_mode, job.timeout_seconds,
              job.prompt, job.max_attempts, now,
            ],
          )
          return 'enqueue' as const
        }, { isolation: 'read_committed' })

        if (outcome === 'enqueue') enqueued += 1
        else if (outcome === 'skip') skipped += 1
        schedulerJobFailures.delete(job.id)
      } catch (jobErr) {
        console.warn('[automation] schedulerTick failed for job', job.id, jobErr)
        // Push failing job forward with bounded backoff so poisoned jobs cannot starve LIMIT 50.
        const failures = (schedulerJobFailures.get(job.id) ?? 0) + 1
        schedulerJobFailures.set(job.id, failures)
        if (schedulerJobFailures.size > 1_000) {
          const oldest = schedulerJobFailures.keys().next().value
          if (oldest !== undefined) schedulerJobFailures.delete(oldest)
        }
        try {
          if (failures >= 5) {
            const disabled = await retryTransaction(db, async (tx) => {
              const updated = await tx.run(
                'UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND enabled = 1 AND next_run_at = $4',
                [now, tenantId, job.id, job.next_run_at],
              )
              if (updated === 1) {
                await appendAuditInTransaction(tx, tenantId, {
                  actorType: 'system',
                  action: 'schedule.auto_disabled',
                  target: job.id,
                  detail: { failures, reason: jobErr instanceof Error ? jobErr.message.slice(0, 200) : String(jobErr).slice(0, 200) },
                })
              }
              return updated
            }, { isolation: 'read_committed' })
            if (disabled === 1) schedulerJobFailures.delete(job.id)
          } else {
            const backoffMs = Math.min(3_600_000, 60_000 * (2 ** (failures - 1)))
            await db.run(
              'UPDATE scheduled_jobs SET next_run_at = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND next_run_at = $5',
              [now + backoffMs, now, tenantId, job.id, job.next_run_at],
            )
          }
        } catch (_backoffErr) {
          // Best-effort backoff update; error already logged above.
        }
      }
    }

    // 2. Reclaim stale active zombies across all 4 active states (including awaiting_approval / awaiting_takeover).
    const zombies = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1
         AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         AND ((lease_expires_at IS NOT NULL AND lease_expires_at < $2) OR (cancelled = 1 AND lease_expires_at IS NULL))
       LIMIT 50`,
      [tenantId, now],
    )
    for (const zombie of zombies) {
      try {
        const hasLease = zombie.lease_token !== null && zombie.lease_expires_at !== null
        if (!hasLease && zombie.cancelled !== 1) continue
        if (zombie.cancelled === 0 && zombie.attempt < zombie.max_attempts && hasLease) {
          // Two-phase reclaim: hold an internal reclaim token while revoking credentials and approvals
          // so another worker cannot lease the run before cleanup finishes.
          const reclaimToken = 'rclm_' + randomToken(16)
          const holdUntil = now + 30_000
          const held = await db.run(
            `UPDATE task_runs
             SET lease_token = $1, lease_expires_at = $2
             WHERE tenant_id = $3 AND id = $4 AND lease_token = $5 AND cancelled = 0
               AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
               AND lease_expires_at < $6`,
            [reclaimToken, holdUntil, tenantId, zombie.id, zombie.lease_token, now],
          )
          if (held !== 1) continue
          await revokeRunCredentials(zombie.id, zombie.gateway_key_sealed)
          if (approvalStore !== undefined) {
            await approvalStore.cancelPendingApprovalsForRun(zombie.id, 'lease_reclaimed', now)
          }
          const requeued = await db.run(
            `UPDATE task_runs
             SET status = 'queued', runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL
             WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND cancelled = 0`,
            [tenantId, zombie.id, reclaimToken],
          )
          if (requeued !== 1) {
            await db.run(
              `UPDATE task_runs
               SET status = 'cancelled', cancelled = 1, error_summary = COALESCE(error_summary, 'cancelled'),
                   runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = COALESCE(finished_at, $1)
               WHERE tenant_id = $2 AND id = $3 AND lease_token = $4`,
              [now, tenantId, zombie.id, reclaimToken],
            )
            continue
          }
          reclaimed += 1
          await store.audit({
            actorType: 'system',
            action: 'run.lease_reclaimed',
            target: zombie.id,
            detail: { attempt: zombie.attempt, maxAttempts: zombie.max_attempts },
          })
        } else {
          const isCancelled = zombie.cancelled === 1
          const finalStatus: TaskRunStatus = isCancelled ? 'cancelled' : 'timed_out'
          const updated = hasLease
            ? await db.run(
                `UPDATE task_runs
                 SET status = $1, timed_out = $2, error_summary = COALESCE(error_summary, $3),
                     runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = $4
                 WHERE tenant_id = $5 AND id = $6 AND lease_token = $7
                   AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
                   AND lease_expires_at < $8`,
                [finalStatus, isCancelled ? 0 : 1, isCancelled ? 'cancelled' : 'lease_expired', now, tenantId, zombie.id, zombie.lease_token, now],
              )
            : await db.run(
                `UPDATE task_runs
                 SET status = $1, timed_out = 0, error_summary = COALESCE(error_summary, $2),
                     runner_id = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = $3
                 WHERE tenant_id = $4 AND id = $5 AND cancelled = 1 AND lease_expires_at IS NULL
                   AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
                [finalStatus, 'cancelled', now, tenantId, zombie.id],
              )
          if (updated !== 1) continue
          await revokeRunCredentials(zombie.id, zombie.gateway_key_sealed)
          if (approvalStore !== undefined) {
            await approvalStore.cancelPendingApprovalsForRun(zombie.id, finalStatus, now)
          }
          const usage = await summarizeRunUsage(zombie.id)
          await db.run(
            `UPDATE task_runs
             SET input_tokens = $1, cache_read_tokens = $2, output_tokens = $3, cost_micros = $4, mcp_calls = $5
             WHERE tenant_id = $6 AND id = $7`,
            [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costMicros, usage.mcpCalls, tenantId, zombie.id],
          )
          if (zombie.job_id !== null) {
            await db.run(
              'UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = $2, updated_at = $1 WHERE tenant_id = $3 AND id = $4',
              [now, finalStatus, tenantId, zombie.job_id],
            )
          }
          if (!isCancelled) timedOut += 1
          await store.audit({
            actorType: 'system',
            action: isCancelled ? 'run.cancelled' : 'run.lease_timed_out',
            target: zombie.id,
            detail: { attempt: zombie.attempt, maxAttempts: zombie.max_attempts, status: finalStatus },
          })
          emitRunTerminal(await getRun(zombie.id))
        }
      } catch (zombieErr) {
        console.warn('[automation] schedulerTick zombie cleanup failed for run', zombie.id, zombieErr)
      }
    }

    if (approvalStore !== undefined) {
      const expiredApprovals = await approvalStore.expirePendingApprovals(now)
      for (const exp of expiredApprovals) {
        await store.audit({
          actorType: 'system',
          action: 'approval.expired',
          target: exp.id,
          detail: { kind: exp.kind, runId: exp.run_id ?? '', userId: exp.user_id },
        }).catch(() => undefined)
      }
    }

    // 3. Clean up queued runs whose target user/device/workspace is unavailable or that exceeded queue timeout.
    const orphanedQueued = await db.all<TaskRunRow>(
      `SELECT r.*
       FROM task_runs r
       LEFT JOIN users u ON u.tenant_id = r.tenant_id AND u.id = r.user_id
       LEFT JOIN devices d ON d.tenant_id = r.tenant_id AND d.id = r.device_id
       LEFT JOIN web_workspaces w ON w.tenant_id = r.tenant_id AND w.id = r.target_workspace_id
       WHERE r.tenant_id = $1
         AND r.status = 'queued'
         AND (
           u.id IS NULL OR u.status <> 'active'
           OR (r.device_id IS NOT NULL AND (d.id IS NULL OR d.status <> 'active'))
           OR (r.target_workspace_id IS NOT NULL AND w.id IS NULL)
         )
       LIMIT 100`,
      [tenantId],
    )
    for (const run of orphanedQueued) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'failed',
               final_reason = 'target_unavailable',
               error_summary = COALESCE(error_summary, 'target_unavailable'),
               finished_at = $1
           WHERE tenant_id = $2 AND id = $3 AND status = 'queued'`,
          [now, tenantId, run.id],
        )
        if (updated !== 1) continue
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, 'target_unavailable', now)
        }
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'failed', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [now, tenantId, run.job_id],
          )
        }
        await store.audit({
          actorType: 'system',
          action: 'run.target_unavailable',
          target: run.id,
          detail: { userId: run.user_id, deviceId: run.device_id ?? '', workspaceId: run.target_workspace_id ?? '' },
        }).catch(() => undefined)
        emitRunTerminal(await getRun(run.id))
      } catch (orphanErr) {
        console.warn('[automation] schedulerTick orphaned queued run cleanup failed for run', run.id, orphanErr)
      }
    }

    const queueCutoff = now - queueTimeoutMs
    const staleQueued = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs
       WHERE tenant_id = $1 AND status = 'queued' AND queued_at <= $2
       LIMIT 100`,
      [tenantId, queueCutoff],
    )
    for (const run of staleQueued) {
      try {
        const updated = await db.run(
          `UPDATE task_runs
           SET status = 'timed_out',
               timed_out = 1,
               final_reason = 'queue_timeout',
               error_summary = COALESCE(error_summary, 'queue_timeout'),
               finished_at = $1
           WHERE tenant_id = $2 AND id = $3 AND status = 'queued'`,
          [now, tenantId, run.id],
        )
        if (updated !== 1) continue
        if (approvalStore !== undefined) {
          await approvalStore.cancelPendingApprovalsForRun(run.id, 'queue_timeout', now)
        }
        if (run.job_id !== null) {
          await db.run(
            "UPDATE scheduled_jobs SET last_run_at = $1, last_run_status = 'timed_out', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
            [now, tenantId, run.job_id],
          )
        }
        timedOut += 1
        await store.audit({
          actorType: 'system',
          action: 'run.queue_timed_out',
          target: run.id,
          detail: { queuedAt: Number(run.queued_at), queueTimeoutMs },
        }).catch(() => undefined)
        emitRunTerminal(await getRun(run.id))
      } catch (staleErr) {
        console.warn('[automation] schedulerTick stale queued run cleanup failed for run', run.id, staleErr)
      }
    }

    // 4. Retry LiteLLM virtual key revocations that previously failed on terminal runs.
    if (gateway !== undefined && gateway.kind === 'litellm') {
      const pendingRevokes = await db.all<{ id: string; gateway_key_sealed: string | null }>(
        `SELECT id, gateway_key_sealed FROM task_runs
         WHERE tenant_id = $1
           AND gateway_key_sealed IS NOT NULL
           AND status IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'handed_off')
         ORDER BY finished_at ASC
         LIMIT 50`,
        [tenantId],
      )
      let attempted = 0
      const retryStartWallMs = Date.now()
      for (const row of pendingRevokes) {
        if (attempted >= MAX_REVOKE_RETRIES_PER_TICK) break
        if (attempted > 0 && Date.now() - retryStartWallMs >= MAX_REVOKE_RETRY_BUDGET_MS) break
        const prev = revokeRetryState.get(row.id)
        if (prev !== undefined && prev.nextRetryAt > now) continue
        attempted += 1
        const nextAttempt = (prev?.attempts ?? 0) + 1
        const shouldAudit = nextAttempt === 1
          || nextAttempt === 3
          || nextAttempt === 5
          || (nextAttempt >= 10 && nextAttempt % 10 === 0)
        let revoked = false
        try {
          revoked = await revokeRunCredentials(row.id, row.gateway_key_sealed, {
            auditFailure: shouldAudit,
            attempt: nextAttempt,
          })
        } catch (revokeErr) {
          console.warn('[automation] schedulerTick credential revoke retry failed for run', row.id, revokeErr)
        }
        if (revoked) {
          revokeRetryState.delete(row.id)
        } else {
          const backoffMs = Math.min(
            REVOKE_RETRY_MAX_BACKOFF_MS,
            REVOKE_RETRY_BASE_BACKOFF_MS * (2 ** Math.min(nextAttempt - 1, 10)),
          )
          revokeRetryState.delete(row.id)
          revokeRetryState.set(row.id, { attempts: nextAttempt, nextRetryAt: now + backoffMs })
          if (revokeRetryState.size > MAX_REVOKE_RETRY_STATE_ENTRIES) {
            const oldestKey = revokeRetryState.keys().next().value
            if (oldestKey !== undefined) revokeRetryState.delete(oldestKey)
          }
        }
      }
    }

    return { enqueued, skipped, reclaimed, timedOut }
  }

  async function isSkillDigestAllowedForRun(person: User, runId: string, sha256Hex: string): Promise<boolean> {
    const run = await getRun(runId)
    if (run === undefined) return false
    const allowedSkillIds = parseJsonStringArray(run.allowed_skill_ids_json)
    const files = await composer.skillBundleFor(person, sha256Hex, allowedSkillIds)
    return files !== undefined
  }

  async function syncPersonalSchedules(
    userId: string,
    sourceDeviceId: string,
    entries: readonly PersonalScheduleSyncEntry[],
    disableResults?: readonly PersonalScheduleDisableResult[],
    now = Date.now(),
  ): Promise<{ synced: number; disableExternalIds: string[] }> {
    const trimmedDeviceId = sourceDeviceId.trim()
    if (trimmedDeviceId === '') throw new HttpError(400, 'invalid_source_device_id')
    if (!Array.isArray(entries) || entries.length > 500) {
      throw new HttpError(400, 'invalid_personal_schedules')
    }

    const dev = await db.get<{ user_id: string; status: string }>(
      'SELECT user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
      [tenantId, trimmedDeviceId],
    )
    if (dev === undefined || dev.user_id !== userId || dev.status !== 'active') {
      throw new HttpError(403, 'device_forbidden')
    }

    const normalizedEntries: Array<{
      externalScheduleId: string
      name: string
      prompt: string
      scheduleKind: ScheduleKind
      scheduleExpr: string
      timeZone: string
      enabled: number
      nextRunAt: number | null
      lastRunAt: number | null
    }> = []

    const seenExt = new Set<string>()
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') throw new HttpError(400, 'invalid_personal_schedules')
      const extId = typeof entry.externalScheduleId === 'string' ? entry.externalScheduleId.trim() : ''
      const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, 120) : ''
      const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim().slice(0, 16_000) : ''
      if (extId === '' || extId.length > 128 || seenExt.has(extId) || name === '' || prompt === '') {
        throw new HttpError(400, 'invalid_personal_schedules')
      }
      if (!(SCHEDULE_KINDS as readonly string[]).includes(entry.scheduleKind)) {
        throw new HttpError(400, 'invalid_schedule_kind')
      }
      const scheduleExpr = typeof entry.scheduleExpr === 'string' && entry.scheduleExpr.trim() !== ''
        ? entry.scheduleExpr.trim().slice(0, 4096)
        : '{}'
      const timeZone = typeof entry.timeZone === 'string' && entry.timeZone.trim() !== ''
        ? entry.timeZone.trim().slice(0, 100)
        : 'UTC'
      const isActive = entry.status === 'active'
      const parsedNext = isActive && typeof entry.scheduledAt === 'string' ? Date.parse(entry.scheduledAt) : Number.NaN
      const nextRunAt = isActive && Number.isFinite(parsedNext) ? parsedNext : null
      const parsedLast = typeof entry.lastDeliveryAt === 'string' ? Date.parse(entry.lastDeliveryAt) : Number.NaN
      const lastRunAt = Number.isFinite(parsedLast) ? parsedLast : null
      seenExt.add(extId)
      normalizedEntries.push({
        externalScheduleId: extId,
        name,
        prompt,
        scheduleKind: entry.scheduleKind,
        scheduleExpr,
        timeZone,
        enabled: isActive ? 1 : 0,
        nextRunAt,
        lastRunAt,
      })
    }

    if (Array.isArray(disableResults) && disableResults.length > 0) {
      for (const result of disableResults) {
        if (result === null || typeof result !== 'object' || typeof result.externalScheduleId !== 'string') continue
        const extId = result.externalScheduleId.trim()
        if (extId === '') continue
        await db.run(
          `UPDATE scheduled_jobs
           SET last_run_status = $1, updated_at = $2
           WHERE tenant_id = $3 AND owner_user_id = $4 AND source_kind = 'personal_synced'
             AND source_device_id = $5 AND external_schedule_id = $6`,
          [result.ok ? 'admin_disabled' : `admin_disable_failed:${result.code ?? 'error'}`, now, tenantId, userId, trimmedDeviceId, extId],
        )
        await store.audit({
          actorType: 'device',
          actorId: userId,
          action: result.ok ? 'schedule.personal_disabled_confirmed' : 'schedule.personal_disable_failed',
          target: extId,
          detail: {
            sourceDeviceId: trimmedDeviceId,
            ok: result.ok,
            ...(result.code !== undefined ? { code: result.code } : {}),
            ...(result.error !== undefined ? { error: result.error.slice(0, 300) } : {}),
          },
        })
      }
    }

    const disableExternalIds: string[] = []
    await db.transaction(async (tx) => {
      const existingRows = await tx.all<{
        id: string
        external_schedule_id: string | null
        last_run_status: string | null
      }>(
        `SELECT id, external_schedule_id, last_run_status
         FROM scheduled_jobs
         WHERE tenant_id = $1 AND owner_user_id = $2 AND source_kind = 'personal_synced' AND source_device_id = $3`,
        [tenantId, userId, trimmedDeviceId],
      )
      const byExt = new Map<string, { id: string; last_run_status: string | null }>()
      for (const row of existingRows) {
        if (row.external_schedule_id !== null) {
          byExt.set(row.external_schedule_id, { id: row.id, last_run_status: row.last_run_status })
        }
      }

      for (const item of normalizedEntries) {
        const existing = byExt.get(item.externalScheduleId)
        if (existing !== undefined) {
          const pendingAdminDisable = existing.last_run_status === 'admin_disable_requested'
          if (pendingAdminDisable && item.enabled === 1) {
            disableExternalIds.push(item.externalScheduleId)
          }
          await tx.run(
            `UPDATE scheduled_jobs
             SET name = $1, prompt = $2, schedule_kind = $3, schedule_expr = $4, time_zone = $5,
                 enabled = $6, next_run_at = $7, last_run_at = COALESCE($8, last_run_at),
                 last_run_status = CASE WHEN $9 = 1 AND $10 = 0 THEN 'admin_disabled' ELSE last_run_status END,
                 updated_at = $11
             WHERE tenant_id = $12 AND id = $13`,
            [
              item.name,
              item.prompt,
              item.scheduleKind,
              item.scheduleExpr,
              item.timeZone,
              pendingAdminDisable ? 0 : item.enabled,
              pendingAdminDisable ? null : item.nextRunAt,
              item.lastRunAt,
              pendingAdminDisable ? 1 : 0,
              item.enabled,
              now,
              tenantId,
              existing.id,
            ],
          )
        } else {
          const id = newId('job')
          await tx.run(
            `INSERT INTO scheduled_jobs (
               id, tenant_id, name, source_kind, owner_user_id, source_device_id, external_schedule_id,
               prompt, schedule_kind, schedule_expr, time_zone, target_device_id, runner_labels_json,
               allowed_models_json, default_model, allowed_mcp_ids_json, allowed_skill_ids_json,
               allowed_kb_space_ids_json, kb_preload_files, security_profile, permission_mode,
               max_concurrency, overlap_policy, max_attempts, timeout_seconds, archive_kb_space_id,
               archive_kb_prefix, notify_policy, enabled, next_run_at, last_run_at, last_run_status,
               created_by, created_at, updated_at
             ) VALUES (
               $1, $2, $3, 'personal_synced', $4, $5, $6,
               $7, $8, $9, $10, $5, '[]',
               NULL, NULL, '[]', NULL,
               '[]', 0, 'standard', 'workspace-write',
               1, 'skip', 1, 1800, NULL,
               NULL, 'on_failure', $11, $12, $13, NULL,
               $4, $14, $14
             )`,
            [
              id, tenantId, item.name, userId, trimmedDeviceId, item.externalScheduleId,
              item.prompt, item.scheduleKind, item.scheduleExpr, item.timeZone,
              item.enabled, item.nextRunAt, item.lastRunAt, now,
            ],
          )
        }
      }

      for (const [extId, row] of byExt.entries()) {
        if (!seenExt.has(extId)) {
          await tx.run('DELETE FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2', [tenantId, row.id])
        }
      }
    })

    return { synced: normalizedEntries.length, disableExternalIds }
  }

  async function requestDisablePersonalSchedule(jobId: string, actorId: string, now = Date.now()): Promise<ScheduledJobRow> {
    const job = await getJob(jobId)
    if (job === undefined) throw new HttpError(404, 'schedule_not_found')
    if (job.source_kind !== 'personal_synced') {
      throw new HttpError(400, 'not_a_personal_schedule')
    }
    await db.run(
      `UPDATE scheduled_jobs
       SET enabled = 0, next_run_at = NULL, last_run_status = 'admin_disable_requested', updated_at = $1
       WHERE tenant_id = $2 AND id = $3 AND source_kind = 'personal_synced'`,
      [now, tenantId, jobId],
    )
    await store.audit({
      actorType: 'admin',
      actorId,
      action: 'schedule.personal_disable_requested',
      target: jobId,
      detail: {
        ownerUserId: job.owner_user_id,
        sourceDeviceId: job.source_device_id ?? '',
        externalScheduleId: job.external_schedule_id ?? '',
      },
    })
    const updated = await getJob(jobId)
    if (updated === undefined) throw new HttpError(404, 'schedule_not_found')
    return updated
  }

  async function listActiveRunCountsByRunner(): Promise<Map<string, number>> {
    const rows = await db.all<{ runner_id: string; n: number }>(
      `SELECT runner_id, COUNT(*) AS n
       FROM task_runs
       WHERE tenant_id = $1 AND runner_id IS NOT NULL
         AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
       GROUP BY runner_id`,
      [tenantId],
    )
    return new Map(rows.map((r) => [r.runner_id, Number(r.n ?? 0)]))
  }

  function buildDepartmentSubtreeMatcher(deptRows: ReadonlyArray<{ id: string; parent_id: string | null }>) {
    const parentById = new Map(deptRows.map((d) => [d.id, d.parent_id]))
    return (userDeptId: string | null, runnerDeptId: string | null): boolean => {
      if (runnerDeptId === null || runnerDeptId === '') return true
      if (userDeptId === null || userDeptId === '') return false
      const seen = new Set<string>()
      let cur: string | null = userDeptId
      while (cur !== null && !seen.has(cur)) {
        if (cur === runnerDeptId) return true
        seen.add(cur)
        cur = parentById.get(cur) ?? null
      }
      return false
    }
  }

  function evaluateRunnerDispatchSync(input: {
    runners: readonly RunnerRow[]
    activeByRunner: ReadonlyMap<string, number>
    inDept: (userDeptId: string | null, runnerDeptId: string | null) => boolean
    ownerDeptId: string | null
    ownerStatus: string
    requiredLabels: readonly string[]
    jobActiveCount: number
    jobMaxConcurrency: number
    now: number
  }): QueueDiagnostic {
    const nonRevokedRunners = input.runners.filter((r) => r.status !== 'revoked')
    const onlineRunners = nonRevokedRunners.filter((r) => isRunnerOnline(r, input.now))
    const base = {
      totalOnlineRunners: onlineRunners.length,
      totalRegisteredRunners: nonRevokedRunners.length,
    }
    if (input.ownerStatus !== 'active') {
      return { code: 'service_account_disabled', matchedOnlineRunners: 0, ...base }
    }
    if (nonRevokedRunners.length === 0) {
      return { code: 'no_registered_runners', matchedOnlineRunners: 0, ...base }
    }
    if (onlineRunners.length === 0) {
      return { code: 'no_online_runners', matchedOnlineRunners: 0, ...base }
    }
    const deptMatched = onlineRunners.filter((r) => input.inDept(input.ownerDeptId, r.department_id))
    if (deptMatched.length === 0) {
      return { code: 'no_matching_department_runner', matchedOnlineRunners: 0, ...base }
    }
    const required = input.requiredLabels.map((l) => l.trim().toLowerCase()).filter(Boolean)
    const labelMatched = deptMatched.filter((r) => {
      const labels = new Set((parseJsonStringArray(r.labels_json) ?? []).map((s) => s.toLowerCase()))
      return required.every((req) => labels.has(req))
    })
    if (labelMatched.length === 0) {
      const availableLabels = new Set<string>()
      for (const r of deptMatched) {
        for (const lb of parseJsonStringArray(r.labels_json) ?? []) availableLabels.add(lb.toLowerCase())
      }
      const missingLabels = required.filter((req) => !availableLabels.has(req))
      return {
        code: 'no_matching_label_runner',
        matchedOnlineRunners: 0,
        ...base,
        ...(missingLabels.length > 0 ? { missingLabels } : { missingLabels: required }),
      }
    }
    if (input.jobMaxConcurrency > 0 && input.jobActiveCount >= input.jobMaxConcurrency) {
      return { code: 'job_concurrency_full', matchedOnlineRunners: labelMatched.length, ...base }
    }
    const hasFreeSlot = labelMatched.some((r) => (input.activeByRunner.get(r.id) ?? 0) < Number(r.max_concurrency))
    if (!hasFreeSlot) {
      return { code: 'runner_capacity_full', matchedOnlineRunners: labelMatched.length, ...base }
    }
    return { code: 'ready', matchedOnlineRunners: labelMatched.length, ...base }
  }

  async function diagnoseRunnerDispatch(input: {
    ownerDeptId: string | null
    ownerStatus?: string
    requiredLabels: readonly string[]
    jobId?: string | null
    jobMaxConcurrency?: number
    now?: number
  }): Promise<QueueDiagnostic> {
    const now = input.now ?? Date.now()
    const [runners, activeByRunner, deptRows, jobActiveRow] = await Promise.all([
      listRunners(),
      listActiveRunCountsByRunner(),
      db.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId]),
      input.jobId !== undefined && input.jobId !== null && input.jobId !== ''
        ? db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
            [tenantId, input.jobId],
          )
        : Promise.resolve(undefined),
    ])
    const inDept = buildDepartmentSubtreeMatcher(deptRows)
    return evaluateRunnerDispatchSync({
      runners,
      activeByRunner,
      inDept,
      ownerDeptId: input.ownerDeptId,
      ownerStatus: input.ownerStatus ?? 'active',
      requiredLabels: input.requiredLabels,
      jobActiveCount: Number(jobActiveRow?.n ?? 0),
      jobMaxConcurrency: input.jobMaxConcurrency ?? 0,
      now,
    })
  }

  async function diagnoseQueuedRuns(runs: readonly TaskRunRow[], now = Date.now()): Promise<Map<string, QueueDiagnostic>> {
    const queued = runs.filter((r) => r.status === 'queued' && r.cancelled === 0)
    const out = new Map<string, QueueDiagnostic>()
    if (queued.length === 0) return out

    const workspaceIds = [...new Set(queued.map((r) => r.target_workspace_id).filter((id): id is string => id !== null && id !== ''))]
    const wsRows = workspaceIds.length > 0
      ? await db.all<{ id: string; status: string; device_id: string | null; pending_workspace_kind: string | null }>(
          `SELECT id, status, device_id, pending_workspace_kind FROM web_workspaces WHERE tenant_id = $1 AND id IN (${workspaceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
          [tenantId, ...workspaceIds],
        )
      : []
    const workspaceById = new Map(wsRows.map((w) => [w.id, w]))

    const deviceIds = [
      ...new Set([
        ...queued.map((r) => r.device_id).filter((id): id is string => id !== null && id !== ''),
        ...wsRows.map((w) => w.device_id).filter((id): id is string => id !== null && id !== ''),
      ]),
    ]
    const headlessRuns = queued.filter((r) => r.device_id === null && r.target_workspace_id === null)
    const userIds = [...new Set(headlessRuns.map((r) => r.user_id))]
    const jobIds = [...new Set(headlessRuns.map((r) => r.job_id).filter((id): id is string => id !== null && id !== ''))]

    const [runners, activeByRunner, deptRows, users, jobRows, jobActiveRows, deviceRows] = await Promise.all([
      headlessRuns.length > 0 ? listRunners() : Promise.resolve([] as RunnerRow[]),
      headlessRuns.length > 0 ? listActiveRunCountsByRunner() : Promise.resolve(new Map<string, number>()),
      headlessRuns.length > 0
        ? db.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId])
        : Promise.resolve([] as Array<{ id: string; parent_id: string | null }>),
      userIds.length > 0 ? store.usersByIds(userIds) : Promise.resolve([] as User[]),
      jobIds.length > 0
        ? db.all<{ id: string; max_concurrency: number }>(
            `SELECT id, max_concurrency FROM scheduled_jobs WHERE tenant_id = $1 AND id IN (${jobIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [tenantId, ...jobIds],
          )
        : Promise.resolve([] as Array<{ id: string; max_concurrency: number }>),
      jobIds.length > 0
        ? db.all<{ job_id: string; n: number }>(
            `SELECT job_id, COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id IN (${jobIds.map((_, i) => '$' + String(i + 2)).join(', ')}) AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover') GROUP BY job_id`,
            [tenantId, ...jobIds],
          )
        : Promise.resolve([] as Array<{ job_id: string; n: number }>),
      deviceIds.length > 0
        ? db.all<{ id: string; status: string; last_seen_at: number | null }>(
            `SELECT id, status, last_seen_at FROM devices WHERE tenant_id = $1 AND id IN (${deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [tenantId, ...deviceIds],
          )
        : Promise.resolve([] as Array<{ id: string; status: string; last_seen_at: number | null }>),
    ])

    const inDept = buildDepartmentSubtreeMatcher(deptRows)
    const userById = new Map(users.map((u) => [u.id, u]))
    const jobMaxById = new Map(jobRows.map((j) => [j.id, Number(j.max_concurrency ?? 1)]))
    const jobActiveById = new Map(jobActiveRows.map((j) => [j.job_id, Number(j.n ?? 0)]))
    const deviceById = new Map(deviceRows.map((d) => [d.id, d]))

    for (const run of queued) {
      let effectiveDeviceId: string | null = run.device_id
      const targetWsId = run.target_workspace_id
      if (targetWsId !== null && targetWsId !== undefined && targetWsId !== '') {
        const ws = workspaceById.get(targetWsId)
        if (ws === undefined || ws.status !== 'running' || ws.device_id === null || ws.pending_workspace_kind !== null) {
          out.set(run.id, {
            code: 'workspace_starting',
            matchedOnlineRunners: 0,
            totalOnlineRunners: 0,
            totalRegisteredRunners: 0,
          })
          continue
        }
        effectiveDeviceId = effectiveDeviceId ?? ws.device_id
      }
      if (effectiveDeviceId !== null && effectiveDeviceId !== '') {
        const dev = deviceById.get(effectiveDeviceId)
        const devOnline = dev !== undefined
          && dev.status === 'active'
          && dev.last_seen_at !== null
          && (now - Number(dev.last_seen_at)) <= DEVICE_ONLINE_WINDOW_MS
        out.set(run.id, {
          code: devOnline ? 'waiting_device_slot' : 'target_device_offline',
          matchedOnlineRunners: 0,
          totalOnlineRunners: 0,
          totalRegisteredRunners: 0,
        })
        continue
      }
      const owner = userById.get(run.user_id)
      const requiredLabels = parseJsonStringArray(run.required_labels_json) ?? []
      out.set(run.id, evaluateRunnerDispatchSync({
        runners,
        activeByRunner,
        inDept,
        ownerDeptId: owner?.department_id ?? null,
        ownerStatus: owner?.status ?? 'disabled',
        requiredLabels,
        jobActiveCount: run.job_id !== null ? (jobActiveById.get(run.job_id) ?? 0) : 0,
        jobMaxConcurrency: run.job_id !== null ? (jobMaxById.get(run.job_id) ?? 1) : 0,
        now,
      }))
    }
    return out
  }

  async function checkArchiveMaintainPermission(
    ownerPerson: User,
    spaceId: string | null,
    prefix: string | null,
  ): Promise<boolean> {
    if (spaceId === null || spaceId === '') return true
    const cleanPrefix = prefix !== null ? prefix.replace(/^\/+|\/+$/g, '') : ''
    const probePath = cleanPrefix !== '' ? cleanPrefix + '/.archive-probe' : '.archive-probe'
    try {
      await knowledgeStore.assertPathPermission(ownerPerson, spaceId, probePath, 'maintain')
      return true
    } catch (_permErr) {
      // Missing maintain permission on archive target space returns false for preview diagnostics.
      return false
    }
  }

  async function listOwnedServiceAccounts(humanOwnerUserId: string): Promise<Array<{ id: string; name: string; status: string; department_id: string | null }>> {
    return db.all<{ id: string; name: string; status: string; department_id: string | null }>(
      `SELECT s.id, s.name, s.status, s.department_id
       FROM users s
       INNER JOIN users o ON o.tenant_id = s.tenant_id AND o.id = s.owner_user_id
       WHERE s.tenant_id = $1
         AND s.account_kind = 'service'
         AND s.owner_user_id = $2
         AND o.account_kind = 'human'
         AND o.status = 'active'
         AND o.role NOT IN ('secadmin', 'auditor')
       ORDER BY s.name ASC`,
      [tenantId, humanOwnerUserId],
    )
  }

  async function isServiceAccountOwnedBy(serviceAccountId: string, humanOwnerUserId: string): Promise<boolean> {
    const row = await db.get<{ id: string }>(
      `SELECT s.id
       FROM users s
       INNER JOIN users o ON o.tenant_id = s.tenant_id AND o.id = s.owner_user_id
       WHERE s.tenant_id = $1
         AND s.id = $2
         AND s.account_kind = 'service'
         AND s.owner_user_id = $3
         AND o.account_kind = 'human'
         AND o.status = 'active'
         AND o.role NOT IN ('secadmin', 'auditor')`,
      [tenantId, serviceAccountId, humanOwnerUserId],
    )
    return row !== undefined
  }

  async function listManagedJobsByServiceOwner(humanOwnerUserId: string): Promise<Array<ScheduledJobRow & { serviceAccountName: string }>> {
    const svcs = await listOwnedServiceAccounts(humanOwnerUserId)
    if (svcs.length === 0) return []
    const svcNameById = new Map(svcs.map((s) => [s.id, s.name]))
    const ph = svcs.map((_, i) => '$' + String(i + 2)).join(', ')
    const rows = await db.all<ScheduledJobRow>(
      `SELECT * FROM scheduled_jobs WHERE tenant_id = $1 AND source_kind = 'managed' AND owner_user_id IN (${ph}) ORDER BY created_at DESC`,
      [tenantId, ...svcs.map((s) => s.id)],
    )
    return rows.map((r) => ({ ...r, serviceAccountName: svcNameById.get(r.owner_user_id) ?? r.owner_user_id }))
  }

  async function listRunsForOwnedServiceAccounts(
    humanOwnerUserId: string,
    filter: { status?: string; deviceId?: string; cursor?: { queuedAt: number; id: string }; limit?: number } = {},
  ): Promise<{ runs: TaskRunRow[]; serviceNameById: Map<string, string> }> {
    const svcs = await listOwnedServiceAccounts(humanOwnerUserId)
    const serviceNameById = new Map(svcs.map((s) => [s.id, s.name]))
    if (svcs.length === 0) return { runs: [], serviceNameById }
    const limit = Math.max(1, Math.min(201, filter.limit ?? 50))
    const params: Param[] = [tenantId]
    const ph = svcs.map((s) => {
      params.push(s.id)
      return '$' + String(params.length)
    }).join(', ')
    const clauses: string[] = ['tenant_id = $1', `user_id IN (${ph})`]
    if (filter.status !== undefined && filter.status !== '') {
      const statuses = expandRunStatusFilter(filter.status)
      if (statuses.length === 1) {
        params.push(statuses[0] as string)
        clauses.push(`status = $${String(params.length)}`)
      } else {
        const phList = statuses.map((st) => {
          params.push(st)
          return '$' + String(params.length)
        }).join(', ')
        clauses.push(`status IN (${phList})`)
      }
    }
    if (filter.deviceId !== undefined && filter.deviceId !== '') {
      params.push(filter.deviceId)
      clauses.push(`device_id = $${String(params.length)}`)
    }
    if (filter.cursor !== undefined) {
      params.push(filter.cursor.queuedAt, filter.cursor.id)
      const qIdx = String(params.length - 1)
      const idIdx = String(params.length)
      clauses.push(`(queued_at < $${qIdx} OR (queued_at = $${qIdx} AND id < $${idIdx}))`)
    }
    params.push(limit)
    const runs = await db.all<TaskRunRow>(
      `SELECT * FROM task_runs WHERE ${clauses.join(' AND ')} ORDER BY queued_at DESC, id DESC LIMIT $${String(params.length)}`,
      params,
    )
    return { runs, serviceNameById }
  }

  return {
    isUserInDepartmentSubtree,
    revokeRunCredentials,
    listRunnerTokens,
    createRunnerToken,
    revokeRunnerToken,
    listRunners,
    listActiveRunCountsByRunner,
    diagnoseRunnerDispatch,
    diagnoseQueuedRuns,
    checkArchiveMaintainPermission,
    listOwnedServiceAccounts,
    isServiceAccountOwnedBy,
    listManagedJobsByServiceOwner,
    listRunsForOwnedServiceAccounts,
    getRunner,
    registerRunner,
    authenticateRunnerProof,
    updateRunnerStatus,
    listJobs,
    listPersonalJobsByOwner,
    getJob,
    saveJob,
    deleteJob,
    enqueueRunForJob,
    createMemberRun,
    markQueuedRunFailed,
    finalizeHandedOffParentRun,
    bindQueuedRunsForWorkspace,
    getRun,
    listRuns,
    listRunEvents,
    listRunArtifacts,
    getRunArtifactById,
    pollNextRun,
    pollNextDeviceRun,
    heartbeatRun,
    ingestRunEvents,
    requireActiveLease,
    verifyActiveLeaseForArtifact,
    attachRunArtifact,
    completeRun,
    cancelRun,
    cancelRunsForWorkspaceOrDevice,
    emergencyStopDeviceRuns,
    pauseAndRevokeForOffboard,
    schedulerTick,
    isSkillDigestAllowedForRun,
    syncPersonalSchedules,
    requestDisablePersonalSchedule,
  }
}

export type AutomationStore = ReturnType<typeof createAutomationStore>
