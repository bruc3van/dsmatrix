import type { MemberRunArtifactItem, TranslateFn } from '../types.ts'
import { formatRunEventType } from './exec-format.ts'

export interface RawRunEvent {
  id?: string
  channel?: string
  seq?: number
  eventType: string
  severity: string
  occurredAt?: number | string
  payload?: Record<string, unknown>
  payloadTruncated?: boolean
  payloadBytes?: number
}

export interface RunDetailEventsMeta {
  order: 'asc' | 'desc'
  returnedCount: number
  totalCount: number
  hasMore: boolean
  nextCursor: string | null
  truncatedCount?: number
  truncatedByBytes: boolean
}

export interface RunDetailApprovalSummary {
  id: string
  kind: string
  toolName: string | null
  reason: string
  status: string
  createdAt?: number | string
}

export interface RunDetailSnapshot {
  loading: boolean
  error?: string
  status?: string
  prompt?: string
  finalReplyText?: string | null
  errorSummary?: string | null
  finalReason?: string | null
  queuedAt?: number | null
  startedAt?: number | null
  finishedAt?: number | null
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  denialCount: number
  dshSessionId?: string | null
  timedOut?: boolean
  cancelled?: boolean
  events: RawRunEvent[]
  eventsMeta?: RunDetailEventsMeta
  artifacts: MemberRunArtifactItem[]
  approvals: RunDetailApprovalSummary[]
}

export type RunStepKind =
  | 'tool'
  | 'assistant'
  | 'deliverables'
  | 'approval'
  | 'job'
  | 'schedule'
  | 'todo'
  | 'command'
  | 'policy'
  | 'lifecycle'
  | 'error'

export type RunStepStatus = 'running' | 'ok' | 'warn' | 'error' | 'neutral'

export interface ProjectedRunStep {
  key: string
  kind: RunStepKind
  status: RunStepStatus
  title: string
  summary?: string
  detailInput?: string
  detailOutput?: string
  occurredAt?: number
  durationMs?: number
  toolName?: string
}

const MAX_SUMMARY_CHARS = 160
const MAX_DETAIL_CHARS = 2_000

const NOISE_EVENT_TYPES = new Set([
  'step/start',
  'step/end',
  'turn/start',
  'user/message',
  'system/message',
  'developer/message',
  'request/header',
  'request/context',
  'session/end-seed',
  'session.created',
  'session/title',
  'session/title-llm-request',
  'session-log-deepseek/delivery-accepted',
  'assistant/attempt',
  'agent/inbox/spliced',
  'agent-preset/selected',
  'model/selection',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'working-directory/change',
  'workspace-root/change',
  'environment/change',
  'subagent/catalog',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'image/offload',
  'compaction/start',
  'compaction/end',
  'compaction/prune',
  'hook/invoked',
  'action-cards/decision',
  'feedback/message-delete',
  'feedback/message-put',
  'feedback/record',
])

const FINAL_REASON_KEYS: Readonly<Record<string, string>> = {
  completed: 'wb.exec.finalReason.completed',
  timed_out: 'wb.exec.finalReason.timed_out',
  cancelled: 'wb.exec.finalReason.cancelled',
  user_cancelled: 'wb.exec.finalReason.user_cancelled',
  admin_cancelled: 'wb.exec.finalReason.admin_cancelled',
  emergency_stop: 'wb.exec.finalReason.emergency_stop',
  failed: 'wb.exec.finalReason.failed',
  device_offline: 'wb.exec.finalReason.device_offline',
  handed_off_to_virtual_desktop: 'wb.exec.finalReason.handed_off_to_virtual_desktop',
  workspace_escalation_failed: 'wb.exec.finalReason.workspace_escalation_failed',
  workspace_wake_failed: 'wb.exec.finalReason.workspace_wake_failed',
  host_session_corrupt: 'wb.exec.finalReason.host_session_corrupt',
  host_session_not_found: 'wb.exec.finalReason.host_session_not_found',
  lease_lost: 'wb.exec.finalReason.lease_lost',
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (val === null || val === undefined || typeof val !== 'object' || Array.isArray(val)) return undefined
  return val as Record<string, unknown>
}

function toTimestampMs(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.floor(val)
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val)
    if (Number.isFinite(num) && num > 0) return Math.floor(num)
    const parsed = Date.parse(val)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return undefined
}

function toNonNegInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function firstLineCompact(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const normalized = text.replace(/\r\n/gu, '\n').trim()
  if (normalized === '') return ''
  const firstLine = normalized.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''
  if (firstLine.length <= maxChars) return firstLine
  return `${firstLine.slice(0, maxChars - 1)}…`
}

function clipText(text: string, maxChars = MAX_DETAIL_CHARS): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars - 1)}…`
}

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  const last = normalized.split('/').at(-1)
  return last && last !== '' ? last : rawPath.trim()
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_invalidJson) {
    // Unstructured tool argument text falls back to plain string preview.
    return undefined
  }
  return asRecord(parsed)
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const rec = asRecord(block)
    if (rec === undefined) continue
    if (rec['type'] === 'text' && typeof rec['text'] === 'string' && rec['text'].trim() !== '') {
      parts.push(rec['text'])
    }
  }
  return parts.join('\n').trim()
}

function extractUsageTokensFromEvents(events: readonly RawRunEvent[]): {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
} {
  let inputTokens = 0
  let cacheReadTokens = 0
  let outputTokens = 0
  for (const ev of events) {
    if (ev.eventType !== 'assistant/message' && ev.eventType !== 'compaction/summary') continue
    const usage = asRecord(ev.payload?.['usage'])
    if (usage === undefined) continue
    inputTokens += toNonNegInt(usage['inputTokens'] ?? usage['input_tokens'])
    cacheReadTokens += toNonNegInt(usage['cacheReadTokens'] ?? usage['cache_read_tokens'])
    outputTokens += toNonNegInt(usage['outputTokens'] ?? usage['output_tokens'])
  }
  return { inputTokens, cacheReadTokens, outputTokens }
}

function isActiveStatus(status: string | undefined): boolean {
  return status === 'queued'
    || status === 'leased'
    || status === 'running'
    || status === 'awaiting_approval'
    || status === 'awaiting_takeover'
}

export function parseRunDetailResponse(rawDetail: unknown): Omit<RunDetailSnapshot, 'loading' | 'error'> {
  const detail = asRecord(rawDetail) ?? {}
  const runObj = asRecord(detail['run']) ?? detail
  const rawEvents = Array.isArray(detail['events']) ? detail['events'] : []
  const rawMetaObj = asRecord(detail['eventsMeta'])
  const eventsMeta: RunDetailEventsMeta | undefined = rawMetaObj !== undefined
    ? {
        order: rawMetaObj['order'] === 'desc' ? 'desc' : 'asc',
        returnedCount: toNonNegInt(rawMetaObj['returnedCount'] ?? rawMetaObj['returned']),
        totalCount: toNonNegInt(rawMetaObj['totalCount'] ?? rawMetaObj['total']),
        hasMore: rawMetaObj['hasMore'] === true,
        nextCursor: typeof rawMetaObj['nextCursor'] === 'string' && rawMetaObj['nextCursor'] !== ''
          ? rawMetaObj['nextCursor']
          : null,
        ...(typeof rawMetaObj['truncatedCount'] === 'number' ? { truncatedCount: Math.max(0, Math.floor(rawMetaObj['truncatedCount'])) } : {}),
        truncatedByBytes: rawMetaObj['truncatedByBytes'] === true || rawMetaObj['budgetCapped'] === true,
      }
    : undefined
  const parsedEvents: RawRunEvent[] = rawEvents.map((ev) => {
    const rec = asRecord(ev) ?? {}
    let payload = asRecord(rec['payload'])
    if (payload === undefined && typeof rec['payload_json'] === 'string') {
      payload = parseJsonObjectSafe(rec['payload_json'])
    }
    const seqRaw = rec['seq']
    const occurredRaw = rec['occurred_at'] ?? rec['occurredAt']
    const payloadBytesRaw = rec['payloadBytes']
    return {
      ...(typeof rec['id'] === 'string' ? { id: rec['id'] } : {}),
      ...(typeof rec['channel'] === 'string' ? { channel: rec['channel'] } : {}),
      ...(typeof seqRaw === 'number' && Number.isFinite(seqRaw) ? { seq: seqRaw } : {}),
      eventType: String(rec['event_type'] ?? rec['eventType'] ?? 'event'),
      severity: String(rec['severity'] ?? 'info'),
      ...(typeof occurredRaw === 'number' || typeof occurredRaw === 'string' ? { occurredAt: occurredRaw } : {}),
      ...(payload !== undefined ? { payload } : {}),
      ...(rec['payloadTruncated'] === true ? { payloadTruncated: true } : {}),
      ...(typeof payloadBytesRaw === 'number' && Number.isFinite(payloadBytesRaw) ? { payloadBytes: payloadBytesRaw } : {}),
    }
  })
  const events: RawRunEvent[] = eventsMeta?.order === 'desc' ? [...parsedEvents].reverse() : parsedEvents

  const rawArtifacts = Array.isArray(detail['artifacts']) ? detail['artifacts'] : []
  const artifacts: MemberRunArtifactItem[] = []
  for (const item of rawArtifacts) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    const id = typeof rec['id'] === 'string' ? rec['id'] : ''
    const relPath = typeof rec['relPath'] === 'string'
      ? rec['relPath']
      : typeof rec['rel_path'] === 'string'
        ? rec['rel_path']
        : ''
    const downloadUrl = typeof rec['downloadUrl'] === 'string' ? rec['downloadUrl'] : ''
    if (id === '' || relPath === '' || downloadUrl === '') continue
    artifacts.push({
      id,
      relPath,
      sizeBytes: toNonNegInt(rec['sizeBytes'] ?? rec['size_bytes']),
      mimeType: typeof rec['mimeType'] === 'string'
        ? rec['mimeType']
        : typeof rec['mime_type'] === 'string'
          ? rec['mime_type']
          : null,
      downloadUrl,
    })
  }

  const rawApprovals = Array.isArray(detail['approvals']) ? detail['approvals'] : []
  const approvals: RunDetailApprovalSummary[] = []
  for (const item of rawApprovals) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    const id = typeof rec['id'] === 'string' ? rec['id'] : ''
    if (id === '') continue
    const createdAt = rec['createdAt'] ?? rec['created_at']
    approvals.push({
      id,
      kind: typeof rec['kind'] === 'string' ? rec['kind'] : 'tool_approval',
      toolName: typeof rec['toolName'] === 'string'
        ? rec['toolName']
        : typeof rec['tool_name'] === 'string'
          ? rec['tool_name']
          : null,
      reason: typeof rec['reason'] === 'string' ? rec['reason'] : '',
      status: typeof rec['status'] === 'string' ? rec['status'] : 'pending',
      ...(typeof createdAt === 'number' || typeof createdAt === 'string' ? { createdAt } : {}),
    })
  }

  const statusVal = typeof runObj['status'] === 'string' && runObj['status'] !== '' ? runObj['status'] : undefined
  let inputTokens = toNonNegInt(runObj['input_tokens'] ?? runObj['inputTokens'])
  let cacheReadTokens = toNonNegInt(runObj['cache_read_tokens'] ?? runObj['cacheReadTokens'])
  let outputTokens = toNonNegInt(runObj['output_tokens'] ?? runObj['outputTokens'])
  if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
    const fallbackUsage = extractUsageTokensFromEvents(events)
    inputTokens = fallbackUsage.inputTokens
    cacheReadTokens = fallbackUsage.cacheReadTokens
    outputTokens = fallbackUsage.outputTokens
  }

  const rawFinalReply = typeof runObj['final_reply_text'] === 'string'
    ? runObj['final_reply_text'].trim()
    : typeof runObj['finalReplyText'] === 'string'
      ? runObj['finalReplyText'].trim()
      : ''
  let finalReplyText: string | null = rawFinalReply !== '' ? rawFinalReply : null
  if (finalReplyText === null && !isActiveStatus(statusVal)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.eventType !== 'assistant/message') continue
      const msg = asRecord(ev.payload?.['message'])
      const text = extractContentText(msg?.['content'])
      if (text !== '') {
        finalReplyText = text
        break
      }
    }
  }

  const rawError = typeof runObj['error_summary'] === 'string'
    ? runObj['error_summary'].trim()
    : typeof runObj['errorSummary'] === 'string'
      ? runObj['errorSummary'].trim()
      : ''
  const rawReason = typeof runObj['final_reason'] === 'string'
    ? runObj['final_reason'].trim()
    : typeof runObj['finalReason'] === 'string'
      ? runObj['finalReason'].trim()
      : ''
  const rawSession = typeof runObj['dsh_session_id'] === 'string'
    ? runObj['dsh_session_id'].trim()
    : typeof runObj['dshSessionId'] === 'string'
      ? runObj['dshSessionId'].trim()
      : ''

  return {
    ...(statusVal !== undefined ? { status: statusVal } : {}),
    ...(typeof runObj['prompt'] === 'string' ? { prompt: runObj['prompt'] } : {}),
    finalReplyText,
    errorSummary: rawError !== '' ? rawError : null,
    finalReason: rawReason !== '' ? rawReason : null,
    queuedAt: toTimestampMs(runObj['queued_at'] ?? runObj['queuedAt']) ?? null,
    startedAt: toTimestampMs(runObj['started_at'] ?? runObj['startedAt']) ?? null,
    finishedAt: toTimestampMs(runObj['finished_at'] ?? runObj['finishedAt']) ?? null,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    denialCount: toNonNegInt(runObj['denial_count'] ?? runObj['denialCount']),
    dshSessionId: rawSession !== '' ? rawSession : null,
    timedOut: runObj['timedOut'] === true || runObj['timed_out'] === 1,
    cancelled: runObj['cancelled'] === true || runObj['cancelled'] === 1,
    events,
    ...(eventsMeta !== undefined ? { eventsMeta } : {}),
    artifacts,
    approvals,
  }
}

export function formatTokenCount(n: number): string {
  const safe = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  return safe.toLocaleString('en-US')
}

export function formatClockTime(ms: number | string | undefined): string | null {
  const ts = toTimestampMs(ms)
  if (ts === undefined) return null
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function formatDurationCompact(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return null
  if (durationMs < 1_000) return `${String(Math.round(durationMs))}ms`
  if (durationMs < 9_950) return `${(durationMs / 1_000).toFixed(1)}s`
  const roundedSec = Math.round(durationMs / 1_000)
  if (roundedSec < 60) return `${String(roundedSec)}s`
  const mins = Math.floor(roundedSec / 60)
  const remSec = roundedSec % 60
  return remSec > 0 ? `${String(mins)}m ${String(remSec)}s` : `${String(mins)}m`
}

export function formatRunDuration(
  startedAt: number | null | undefined,
  finishedAt: number | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0) return null
  const end = typeof finishedAt === 'number' && Number.isFinite(finishedAt) && finishedAt >= startedAt
    ? finishedAt
    : nowMs
  return formatDurationCompact(Math.max(0, end - startedAt))
}

export function formatRunFinalReason(reason: string | null | undefined, t: TranslateFn): string | null {
  if (typeof reason !== 'string' || reason.trim() === '') return null
  const normalized = reason.trim().toLowerCase()
  const key = FINAL_REASON_KEYS[normalized]
  if (key !== undefined) {
    const translated = t(key)
    if (translated !== key) return translated
  }
  return reason.trim()
}

export function formatToolDisplayName(rawName: string, t: TranslateFn): { label: string; isKnown: boolean } {
  const trimmed = rawName.trim()
  const lower = trimmed.toLowerCase()
  const pick = (key: string): { label: string; isKnown: boolean } => ({ label: t(key), isKnown: true })

  if (lower === 'bash' || lower === 'shell' || lower === 'exec' || lower.startsWith('terminal_')) {
    return pick('wb.exec.tool.command')
  }
  if (lower === 'pwsh' || lower === 'powershell') return pick('wb.exec.tool.pwsh')
  if (lower === 'run_code') return pick('wb.exec.tool.run_code')
  if (lower === 'read' || lower === 'read_file' || lower === 'view_file') return pick('wb.exec.tool.read_file')
  if (lower === 'write' || lower === 'write_file' || lower === 'create_file') return pick('wb.exec.tool.write_file')
  if (lower === 'edit' || lower === 'edit_file' || lower === 'str_replace_editor' || lower === 'apply_patch') {
    return pick('wb.exec.tool.edit_file')
  }
  if (lower === 'glob' || lower === 'grep' || lower === 'find_files' || lower === 'list_dir' || lower === 'ls' || lower === 'search_files') {
    return pick('wb.exec.tool.search_files')
  }
  if (lower === 'web_search' || lower.includes('web_search')) return pick('wb.exec.tool.web_search')
  if (lower === 'web_fetch' || lower.includes('web_fetch')) return pick('wb.exec.tool.web_fetch')
  if (lower.includes('screenshot')) return pick('wb.exec.tool.screenshot')
  if (lower === 'browser_use' || lower.startsWith('browser_')) return pick('wb.exec.tool.browser')
  if (lower === 'computer_use' || lower.startsWith('cua_') || lower.startsWith('computer_')) {
    return pick('wb.exec.tool.computer_use')
  }
  if (lower === 'present' || lower === 'present_files' || lower === 'deliverables_present') {
    return pick('wb.exec.tool.present')
  }
  if (lower === 'todo' || lower === 'todo_write' || lower === 'todo_read') return pick('wb.exec.tool.todo')
  if (lower === 'schedule' || lower.startsWith('schedule_') || lower.startsWith('cron_') || lower.startsWith('reminder_')) {
    return pick('wb.exec.tool.schedule')
  }
  if (lower.startsWith('knowledge_') || lower.startsWith('kb_') || lower.includes('knowledge')) {
    return pick('wb.exec.tool.knowledge')
  }
  if (lower === 'subagent' || lower === 'subagent_fork' || lower === 'invoke_subagent') {
    return pick('wb.exec.tool.subagent')
  }
  if (lower === 'ask_user_question' || lower === 'ask_question') return pick('wb.exec.tool.ask_user')
  if (lower.includes('escalate_virtual_desktop')) return pick('wb.exec.tool.escalate')
  if (lower.startsWith('job_')) return pick('wb.exec.tool.job')

  return { label: trimmed !== '' ? trimmed : 'tool', isKnown: false }
}

function pickFirstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') {
      return firstLineCompact(val)
    }
  }
  return undefined
}

export function extractToolArgSummary(
  toolName: string,
  rawArgs: unknown,
): { summary?: string; formattedArgs?: string } {
  let argsObj: Record<string, unknown> | undefined
  let formattedArgs: string | undefined

  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (trimmed !== '' && trimmed !== '{}') {
      argsObj = parseJsonObjectSafe(trimmed)
      formattedArgs = clipText(argsObj !== undefined ? JSON.stringify(argsObj, null, 2) : trimmed)
    }
  } else if (rawArgs !== null && rawArgs !== undefined && typeof rawArgs === 'object') {
    argsObj = asRecord(rawArgs)
    const json = JSON.stringify(rawArgs, null, 2)
    if (json !== '{}' && json !== '[]') formattedArgs = clipText(json)
  }

  if (argsObj === undefined) {
    const plain = typeof rawArgs === 'string' ? firstLineCompact(rawArgs) : ''
    return {
      ...(plain !== '' && plain !== '{}' ? { summary: plain } : {}),
      ...(formattedArgs !== undefined ? { formattedArgs } : {}),
    }
  }

  const lower = toolName.trim().toLowerCase()
  let summary: string | undefined

  if (lower.includes('web_search') || lower.includes('knowledge') || lower.startsWith('kb_')) {
    summary = pickFirstString(argsObj, ['query', 'q', 'keyword', 'search', 'path'])
  } else if (lower.includes('web_fetch') || lower.startsWith('browser_')) {
    summary = pickFirstString(argsObj, ['url', 'targetUrl', 'href', 'selector', 'text', 'action'])
  } else if (lower === 'bash' || lower === 'pwsh' || lower === 'shell' || lower === 'exec' || lower.startsWith('terminal_')) {
    summary = pickFirstString(argsObj, ['description', 'command', 'cmd', 'script', 'input'])
  } else if (lower.includes('schedule') || lower.includes('cron') || lower.includes('reminder')) {
    const parts = [
      pickFirstString(argsObj, ['action', 'op']),
      pickFirstString(argsObj, ['name', 'title', 'label']),
      pickFirstString(argsObj, ['scheduleExpr', 'cron', 'schedule', 'expr', 'prompt']),
    ].filter((x): x is string => x !== undefined)
    if (parts.length > 0) summary = firstLineCompact(parts.join(' · '))
  } else if (lower === 'present' || lower === 'present_files') {
    const files = argsObj['files']
    if (Array.isArray(files) && files.length > 0) {
      const names = files
        .map((f) => {
          if (typeof f === 'string') return basenameOfPath(f)
          const rec = asRecord(f)
          return typeof rec?.['path'] === 'string' ? basenameOfPath(rec['path']) : ''
        })
        .filter((x) => x !== '')
      if (names.length > 0) summary = firstLineCompact(names.join('、'))
    }
  } else if (lower === 'todo' || lower === 'todo_write') {
    const todos = argsObj['todos']
    if (Array.isArray(todos)) {
      summary = `${String(todos.length)} items`
    }
  }

  if (summary === undefined) {
    summary = pickFirstString(argsObj, [
      'description', 'title', 'name', 'query', 'q', 'url', 'path', 'file_path', 'filePath',
      'pattern', 'command', 'cmd', 'action', 'prompt', 'message', 'text',
    ])
  }

  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(formattedArgs !== undefined ? { formattedArgs } : {}),
  }
}

function extractToolResultInfo(payload: Record<string, unknown> | undefined): {
  callId?: string
  isError: boolean
  preview?: string
  fullText?: string
  errorText?: string
} {
  if (payload === undefined) return { isError: false }
  const msg = asRecord(payload['message'])
  const errObj = asRecord(payload['error'])
  const callId = typeof msg?.['toolCallId'] === 'string'
    ? msg['toolCallId']
    : typeof payload['callId'] === 'string'
      ? payload['callId']
      : typeof payload['subCallId'] === 'string'
        ? payload['subCallId']
        : undefined
  const isError = msg?.['isError'] === true || payload['isError'] === true || errObj !== undefined
  const contentText = extractContentText(msg?.['content'] ?? payload['content'])
  const errReason = typeof errObj?.['reason'] === 'string' && errObj['reason'].trim() !== ''
    ? errObj['reason'].trim()
    : typeof errObj?.['message'] === 'string' && errObj['message'].trim() !== ''
      ? errObj['message'].trim()
      : typeof errObj?.['code'] === 'string' && errObj['code'].trim() !== ''
        ? errObj['code'].trim()
        : undefined
  const plainFallback = typeof payload['error'] === 'string'
    ? payload['error'].trim()
    : typeof payload['summary'] === 'string'
      ? payload['summary'].trim()
      : ''
  const combinedText = contentText !== '' ? contentText : (errReason ?? plainFallback)
  const preview = combinedText !== '' ? firstLineCompact(combinedText) : undefined
  const fullText = combinedText !== '' ? clipText(combinedText) : undefined
  return {
    ...(callId !== undefined ? { callId } : {}),
    isError,
    ...(preview !== undefined ? { preview } : {}),
    ...(fullText !== undefined ? { fullText } : {}),
    ...(errReason !== undefined ? { errorText: firstLineCompact(errReason) } : {}),
  }
}

export function summarizeRawEvent(ev: RawRunEvent, t: TranslateFn): string {
  const payload = ev.payload
  if (payload === undefined) return ''
  if ((ev.payloadTruncated === true || payload['_truncated'] === true) && typeof payload['preview'] === 'string' && payload['preview'].trim() !== '') {
    return firstLineCompact(payload['preview'])
  }
  const type = ev.eventType

  if (type === 'tool/call' || type === 'tool_call' || type === 'tool/ptc-dispatch-start') {
    const toolName = String(payload['name'] ?? payload['toolName'] ?? payload['tool'] ?? '').trim()
    const { summary } = extractToolArgSummary(toolName, payload['arguments'])
    return [toolName, summary].filter((s) => s !== undefined && s !== '').join(' · ')
  }
  if (type === 'tool/result' || type === 'tool_result' || type === 'tool/ptc-dispatch') {
    const res = extractToolResultInfo(payload)
    return res.errorText ?? res.preview ?? ''
  }
  if (type === 'assistant/message') {
    const msg = asRecord(payload['message'])
    const text = extractContentText(msg?.['content'])
    return text !== '' ? firstLineCompact(text) : ''
  }
  if (type === 'deliverables/presented') {
    const files = payload['files']
    if (Array.isArray(files)) {
      const names = files
        .map((f) => {
          const rec = asRecord(f)
          return typeof rec?.['path'] === 'string' ? basenameOfPath(rec['path']) : ''
        })
        .filter((x) => x !== '')
      if (names.length > 0) return firstLineCompact(names.join('、'))
    }
  }
  if (type === 'job/registered' || type === 'job/settled') {
    const label = typeof payload['label'] === 'string' ? firstLineCompact(payload['label'], 96) : ''
    const status = typeof payload['status'] === 'string' ? payload['status'] : ''
    const detail = typeof payload['detail'] === 'string' ? firstLineCompact(payload['detail'], 96) : ''
    return [label, status, detail].filter((s) => s !== '').join(' · ')
  }
  if (type === 'turn/end') {
    const reasonObj = asRecord(payload['reason'])
    const kind = typeof reasonObj?.['kind'] === 'string' ? reasonObj['kind'] : ''
    const errObj = asRecord(reasonObj?.['error'])
    const errMsg = typeof errObj?.['message'] === 'string' ? firstLineCompact(errObj['message']) : ''
    return [kind, errMsg].filter((s) => s !== '').join(' · ')
  }
  if (type === 'approval/asked' || type === 'approval/decided') {
    const tool = typeof payload['toolName'] === 'string' ? payload['toolName'] : ''
    const reason = typeof payload['reason'] === 'string' ? firstLineCompact(payload['reason']) : ''
    const outcome = typeof payload['outcome'] === 'string' ? payload['outcome'] : ''
    return [tool, reason, outcome].filter((s) => s !== '').join(' · ')
  }
  if (type === 'todo/write') {
    const todos = payload['todos']
    if (Array.isArray(todos) && todos.length > 0) {
      const done = todos.filter((item) => {
        const st = asRecord(item)?.['status']
        return st === 'completed' || st === 'done'
      }).length
      return t('wb.exec.runDetailTodoProgress', { done, total: todos.length })
    }
  }

  const generic = pickFirstString(payload, ['toolName', 'tool', 'name', 'label', 'rule', 'ruleId', 'relPath', 'path', 'reason', 'message', 'error', 'summary'])
  return generic ?? ''
}

function formatApprovalOutcome(raw: unknown, t: TranslateFn): { label: string; status: RunStepStatus } {
  const val = typeof raw === 'string'
    ? raw.toLowerCase()
    : typeof asRecord(raw)?.['kind'] === 'string'
      ? String(asRecord(raw)?.['kind']).toLowerCase()
      : ''
  if (val.includes('approve') || val.includes('allow') || val === 'granted') {
    return { label: t('wb.exec.runDetailApprovalOutcome.approved'), status: 'ok' }
  }
  if (val.includes('deny') || val.includes('reject') || val === 'unavailable') {
    return { label: t('wb.exec.runDetailApprovalOutcome.denied'), status: 'error' }
  }
  if (val.includes('cancel') || val.includes('abort')) {
    return { label: t('wb.exec.runDetailApprovalOutcome.cancelled'), status: 'warn' }
  }
  return { label: t('wb.exec.runDetailApprovalOutcome.pending'), status: 'warn' }
}

function formatJobStatus(raw: string | undefined, t: TranslateFn): { label: string; status: RunStepStatus } {
  if (raw === 'completed') return { label: t('wb.exec.runDetailJobStatus.completed'), status: 'ok' }
  if (raw === 'failed') return { label: t('wb.exec.runDetailJobStatus.failed'), status: 'error' }
  if (raw === 'killed') return { label: t('wb.exec.runDetailJobStatus.killed'), status: 'warn' }
  return { label: t('wb.exec.runDetailStepRunning'), status: 'running' }
}

export function projectRunTimeline(
  events: readonly RawRunEvent[],
  opts: { runActive: boolean; finalReplyText?: string | null; t: TranslateFn },
): { steps: ProjectedRunStep[]; hiddenNoiseCount: number } {
  const { runActive, t } = opts
  const normalizedFinalReply = typeof opts.finalReplyText === 'string' ? opts.finalReplyText.trim() : ''

  const toolCallIds = new Set<string>()
  const toolResultsByCallId = new Map<string, RawRunEvent>()
  const ptcResultsBySubCallId = new Map<string, RawRunEvent>()
  const approvalDecidedById = new Map<string, RawRunEvent>()
  const commandDoneById = new Map<string, RawRunEvent>()
  const jobSettledById = new Map<string, RawRunEvent>()
  const attachedJobIds = new Set<string>()
  const attachedJobByCallId = new Map<string, { label?: string; settled?: RawRunEvent }>()

  for (const ev of events) {
    const p = ev.payload
    if (ev.eventType === 'tool/call' || ev.eventType === 'tool_call') {
      const cid = typeof p?.['callId'] === 'string' ? p['callId'] : ''
      if (cid !== '') toolCallIds.add(cid)
    } else if (ev.eventType === 'tool/result' || ev.eventType === 'tool_result') {
      const info = extractToolResultInfo(p)
      if (info.callId !== undefined && info.callId !== '') {
        toolResultsByCallId.set(info.callId, ev)
      }
    } else if (ev.eventType === 'tool/ptc-dispatch') {
      const sid = typeof p?.['subCallId'] === 'string' ? p['subCallId'] : ''
      if (sid !== '') ptcResultsBySubCallId.set(sid, ev)
    } else if (ev.eventType === 'approval/decided') {
      const aid = typeof p?.['id'] === 'string' ? p['id'] : ''
      if (aid !== '') approvalDecidedById.set(aid, ev)
    } else if (ev.eventType === 'command/done') {
      const cid = typeof p?.['commandId'] === 'string' ? p['commandId'] : ''
      if (cid !== '') commandDoneById.set(cid, ev)
    } else if (ev.eventType === 'job/settled') {
      const jid = typeof p?.['jobId'] === 'string' ? p['jobId'] : ''
      if (jid !== '') jobSettledById.set(jid, ev)
    }
  }

  for (const ev of events) {
    if (ev.eventType !== 'job/registered' && ev.eventType !== 'job/settled') continue
    const p = ev.payload
    const jid = typeof p?.['jobId'] === 'string' ? p['jobId'] : ''
    const tc = asRecord(p?.['toolCall'])
    const callId = typeof tc?.['callId'] === 'string' ? tc['callId'] : ''
    const rootCallId = typeof tc?.['rootCallId'] === 'string' ? tc['rootCallId'] : ''
    const matchedCallId = (callId !== '' && toolCallIds.has(callId))
      ? callId
      : (rootCallId !== '' && toolCallIds.has(rootCallId))
        ? rootCallId
        : ''
    if (matchedCallId !== '') {
      if (jid !== '') attachedJobIds.add(jid)
      const prev = attachedJobByCallId.get(matchedCallId) ?? {}
      const label = typeof p?.['label'] === 'string' && p['label'].trim() !== '' ? firstLineCompact(p['label']) : prev.label
      attachedJobByCallId.set(matchedCallId, {
        ...(label !== undefined ? { label } : {}),
        ...(ev.eventType === 'job/settled' ? { settled: ev } : prev.settled !== undefined ? { settled: prev.settled } : {}),
      })
    }
  }

  const pairedToolResultEvents = new Set<RawRunEvent>()
  const pairedPtcResultEvents = new Set<RawRunEvent>()
  const pairedApprovalDecidedEvents = new Set<RawRunEvent>()
  const pairedCommandDoneEvents = new Set<RawRunEvent>()
  const pairedJobSettledEvents = new Set<RawRunEvent>()

  const steps: ProjectedRunStep[] = []
  let hiddenNoiseCount = 0

  for (let idx = 0; idx < events.length; idx += 1) {
    const ev = events[idx]
    if (ev === undefined) continue
    const type = ev.eventType
    const p = ev.payload
    const ts = toTimestampMs(ev.occurredAt)
    const key = ev.id ?? `${type}-${String(ev.seq ?? idx)}-${String(idx)}`

    if (NOISE_EVENT_TYPES.has(type)) {
      hiddenNoiseCount += 1
      continue
    }

    if (type === 'hook/result') {
      const decision = typeof p?.['decision'] === 'string' ? p['decision'].toLowerCase() : ''
      const isTruncated = ev.payloadTruncated === true || p?.['_truncated'] === true
      const truncatedPreview = isTruncated && typeof p?.['preview'] === 'string' ? p['preview'].trim() : ''
      const exitCode = typeof p?.['exitCode'] === 'number' ? p['exitCode'] : 0
      if (!isTruncated && decision !== 'stop' && exitCode === 0 && ev.severity === 'info') {
        hiddenNoiseCount += 1
        continue
      }
      steps.push({
        key,
        kind: 'policy',
        status: decision === 'stop' || exitCode !== 0 ? 'warn' : 'neutral',
        title: formatRunEventType(type, t),
        summary: firstLineCompact(String(p?.['stderrSummary'] ?? p?.['point'] ?? (truncatedPreview !== '' ? truncatedPreview : decision))),
        ...(truncatedPreview !== '' ? { detailOutput: clipText(truncatedPreview) } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'turn/end') {
      const isTruncated = ev.payloadTruncated === true || p?.['_truncated'] === true
      const truncatedPreview = isTruncated && typeof p?.['preview'] === 'string' ? p['preview'].trim() : ''
      const reasonObj = asRecord(p?.['reason'])
      const reasonKind = typeof reasonObj?.['kind'] === 'string' ? reasonObj['kind'] : ''
      if (!isTruncated && (reasonKind === '' || reasonKind === 'completed')) {
        hiddenNoiseCount += 1
        continue
      }
      const errObj = asRecord(reasonObj?.['error'])
      const errMsg = typeof errObj?.['message'] === 'string' ? firstLineCompact(errObj['message']) : ''
      const summaryText = [formatRunFinalReason(reasonKind, t) ?? reasonKind, errMsg, firstLineCompact(truncatedPreview)]
        .filter((s) => s !== '')
        .join(' · ')
      steps.push({
        key,
        kind: reasonKind === 'error' || ev.severity === 'error' ? 'error' : 'lifecycle',
        status: reasonKind === 'error' || ev.severity === 'error' ? 'error' : (reasonKind !== '' ? 'warn' : 'neutral'),
        title: formatRunEventType(type, t),
        ...(summaryText !== '' ? { summary: summaryText } : {}),
        ...(truncatedPreview !== '' ? { detailOutput: clipText(truncatedPreview) } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'tool/call' || type === 'tool_call') {
      const rawToolName = String(p?.['name'] ?? p?.['toolName'] ?? p?.['tool'] ?? '').trim()
      const callId = typeof p?.['callId'] === 'string' ? p['callId'] : ''
      const resultEv = callId !== '' ? toolResultsByCallId.get(callId) : undefined
      if (resultEv !== undefined) pairedToolResultEvents.add(resultEv)
      const attachedJob = callId !== '' ? attachedJobByCallId.get(callId) : undefined

      const display = formatToolDisplayName(rawToolName, t)
      const title = display.isKnown ? display.label : t('wb.exec.runDetailToolGeneric', { name: display.label })
      const { summary: argSummary, formattedArgs } = extractToolArgSummary(rawToolName, p?.['arguments'])
      const resInfo = extractToolResultInfo(resultEv?.payload)
      const resTs = toTimestampMs(resultEv?.occurredAt)
      const durationMs = ts !== undefined && resTs !== undefined && resTs >= ts ? resTs - ts : undefined

      let status: RunStepStatus
      if (resultEv === undefined) {
        status = runActive ? 'running' : 'neutral'
      } else if (resInfo.isError || resultEv.severity === 'error') {
        status = 'error'
      } else {
        status = 'ok'
      }

      const targetSummary = argSummary ?? attachedJob?.label
      const outputNote = status === 'error'
        ? (resInfo.errorText ?? resInfo.preview)
        : (targetSummary === undefined ? resInfo.preview : undefined)
      const summaryParts = [targetSummary, outputNote].filter((s): s is string => s !== undefined && s !== '')
      const summary = summaryParts.length > 0 ? firstLineCompact(summaryParts.join(' · ')) : undefined

      steps.push({
        key,
        kind: 'tool',
        status,
        title,
        ...(summary !== undefined ? { summary } : {}),
        ...(formattedArgs !== undefined ? { detailInput: formattedArgs } : {}),
        ...(resInfo.fullText !== undefined ? { detailOutput: resInfo.fullText } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(!display.isKnown && rawToolName !== '' ? { toolName: rawToolName } : {}),
      })
      continue
    }

    if (type === 'tool/result' || type === 'tool_result') {
      if (pairedToolResultEvents.has(ev)) {
        hiddenNoiseCount += 1
        continue
      }
      const resInfo = extractToolResultInfo(p)
      const rawToolName = String(p?.['name'] ?? p?.['toolName'] ?? '').trim()
      const display = rawToolName !== '' ? formatToolDisplayName(rawToolName, t) : null
      steps.push({
        key,
        kind: 'tool',
        status: resInfo.isError || ev.severity === 'error' ? 'error' : 'ok',
        title: display !== null ? (display.isKnown ? display.label : t('wb.exec.runDetailToolGeneric', { name: display.label })) : formatRunEventType(type, t),
        ...(resInfo.errorText !== undefined
          ? { summary: resInfo.errorText }
          : resInfo.preview !== undefined
            ? { summary: resInfo.preview }
            : {}),
        ...(resInfo.fullText !== undefined ? { detailOutput: resInfo.fullText } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'tool/ptc-dispatch-start') {
      const subCallId = typeof p?.['subCallId'] === 'string' ? p['subCallId'] : ''
      const rawToolName = String(p?.['name'] ?? '').trim()
      const resEv = subCallId !== '' ? ptcResultsBySubCallId.get(subCallId) : undefined
      if (resEv !== undefined) pairedPtcResultEvents.add(resEv)
      const display = formatToolDisplayName(rawToolName, t)
      const title = display.isKnown ? display.label : t('wb.exec.runDetailToolGeneric', { name: display.label })
      const { summary: argSummary, formattedArgs } = extractToolArgSummary(rawToolName, p?.['arguments'])
      const resInfo = extractToolResultInfo(resEv?.payload)
      const resTs = toTimestampMs(resEv?.occurredAt)
      const durationMs = ts !== undefined && resTs !== undefined && resTs >= ts ? resTs - ts : undefined
      const status: RunStepStatus = resEv === undefined
        ? (runActive ? 'running' : 'neutral')
        : (resInfo.isError || resEv.severity === 'error' ? 'error' : 'ok')
      steps.push({
        key,
        kind: 'tool',
        status,
        title,
        ...(argSummary !== undefined ? { summary: argSummary } : resInfo.preview !== undefined ? { summary: resInfo.preview } : {}),
        ...(formattedArgs !== undefined ? { detailInput: formattedArgs } : {}),
        ...(resInfo.fullText !== undefined ? { detailOutput: resInfo.fullText } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      continue
    }

    if (type === 'tool/ptc-dispatch') {
      if (pairedPtcResultEvents.has(ev)) {
        hiddenNoiseCount += 1
        continue
      }
      const rawToolName = String(p?.['name'] ?? '').trim()
      const display = formatToolDisplayName(rawToolName, t)
      const resInfo = extractToolResultInfo(p)
      steps.push({
        key,
        kind: 'tool',
        status: resInfo.isError || ev.severity === 'error' ? 'error' : 'ok',
        title: display.isKnown ? display.label : t('wb.exec.runDetailToolGeneric', { name: display.label }),
        ...(resInfo.errorText !== undefined ? { summary: resInfo.errorText } : resInfo.preview !== undefined ? { summary: resInfo.preview } : {}),
        ...(resInfo.fullText !== undefined ? { detailOutput: resInfo.fullText } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'job/registered') {
      const jid = typeof p?.['jobId'] === 'string' ? p['jobId'] : ''
      if (jid !== '' && attachedJobIds.has(jid)) {
        hiddenNoiseCount += 1
        continue
      }
      const settledEv = jid !== '' ? jobSettledById.get(jid) : undefined
      if (settledEv !== undefined) pairedJobSettledEvents.add(settledEv)
      const label = typeof p?.['label'] === 'string' && p['label'].trim() !== ''
        ? firstLineCompact(p['label'])
        : typeof p?.['kind'] === 'string'
          ? p['kind']
          : jid
      const settledPayload = settledEv?.payload
      const jobOutcome = settledEv !== undefined
        ? formatJobStatus(typeof settledPayload?.['status'] === 'string' ? settledPayload['status'] : undefined, t)
        : (runActive ? { label: t('wb.exec.runDetailStepRunning'), status: 'running' as const } : { label: t('wb.exec.runDetailStepNoResult'), status: 'neutral' as const })
      const settledDetail = typeof settledPayload?.['detail'] === 'string' && settledPayload['detail'].trim() !== ''
        ? firstLineCompact(settledPayload['detail'])
        : ''
      const resTs = toTimestampMs(settledPayload?.['finishedAt'] ?? settledEv?.occurredAt)
      const startTs = toTimestampMs(p?.['startedAt'] ?? ev.occurredAt)
      const durationMs = startTs !== undefined && resTs !== undefined && resTs >= startTs ? resTs - startTs : undefined
      const summary = [label, settledDetail !== '' ? settledDetail : (jobOutcome.status !== 'ok' ? jobOutcome.label : '')]
        .filter((s) => s !== '')
        .join(' · ')
      steps.push({
        key,
        kind: 'job',
        status: jobOutcome.status,
        title: t('wb.exec.runDetailJobTitle'),
        ...(summary !== '' ? { summary } : {}),
        ...(startTs !== undefined ? { occurredAt: startTs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      continue
    }

    if (type === 'job/settled') {
      const jid = typeof p?.['jobId'] === 'string' ? p['jobId'] : ''
      if ((jid !== '' && attachedJobIds.has(jid)) || pairedJobSettledEvents.has(ev)) {
        hiddenNoiseCount += 1
        continue
      }
      const label = typeof p?.['label'] === 'string' ? firstLineCompact(p['label']) : jid
      const outcome = formatJobStatus(typeof p?.['status'] === 'string' ? p['status'] : undefined, t)
      const detail = typeof p?.['detail'] === 'string' ? firstLineCompact(p['detail']) : ''
      steps.push({
        key,
        kind: 'job',
        status: outcome.status,
        title: t('wb.exec.runDetailJobTitle'),
        summary: [label, detail || outcome.label].filter((s) => s !== '').join(' · '),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'assistant/message') {
      const isTruncated = ev.payloadTruncated === true || p?.['_truncated'] === true
      const truncatedPreview = isTruncated && typeof p?.['preview'] === 'string' ? p['preview'].trim() : ''
      const msg = asRecord(p?.['message'])
      const text = extractContentText(msg?.['content']) || truncatedPreview
      if (!isTruncated && text === '') {
        hiddenNoiseCount += 1
        continue
      }
      if (!isTruncated && !runActive && normalizedFinalReply !== '' && text === normalizedFinalReply) {
        hiddenNoiseCount += 1
        continue
      }
      const preview = firstLineCompact(text)
      steps.push({
        key,
        kind: 'assistant',
        status: p?.['interrupted'] === true ? 'warn' : 'neutral',
        title: t('wb.exec.runDetailAssistantNote'),
        ...(preview !== '' ? { summary: preview } : {}),
        ...(text.length > MAX_SUMMARY_CHARS || text.includes('\n') || isTruncated ? { detailOutput: clipText(text) } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'deliverables/presented') {
      const files = Array.isArray(p?.['files']) ? p['files'] : []
      const names = files
        .map((item) => {
          const rec = asRecord(item)
          const filePath = typeof rec?.['path'] === 'string' ? basenameOfPath(rec['path']) : ''
          const desc = typeof rec?.['description'] === 'string' && rec['description'].trim() !== '' ? `（${firstLineCompact(rec['description'], 48)}）` : ''
          return filePath !== '' ? `${filePath}${desc}` : ''
        })
        .filter((x) => x !== '')
      steps.push({
        key,
        kind: 'deliverables',
        status: 'ok',
        title: t('wb.exec.runDetailDeliverables'),
        ...(names.length > 0 ? { summary: firstLineCompact(names.join('、')) } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'approval/asked') {
      const aid = typeof p?.['id'] === 'string' ? p['id'] : ''
      const decidedEv = aid !== '' ? approvalDecidedById.get(aid) : undefined
      if (decidedEv !== undefined) pairedApprovalDecidedEvents.add(decidedEv)
      const toolName = typeof p?.['toolName'] === 'string' ? p['toolName'] : ''
      const reason = typeof p?.['reason'] === 'string' ? firstLineCompact(p['reason']) : ''
      const outcome = decidedEv !== undefined
        ? formatApprovalOutcome(decidedEv.payload?.['outcome'], t)
        : { label: t('wb.exec.runDetailApprovalOutcome.pending'), status: 'warn' as const }
      steps.push({
        key,
        kind: 'approval',
        status: outcome.status,
        title: toolName !== '' ? t('wb.exec.runDetailApprovalTitle', { tool: toolName }) : formatRunEventType(type, t),
        summary: [reason, outcome.label].filter((s) => s !== '').join(' · '),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'approval/decided') {
      if (pairedApprovalDecidedEvents.has(ev)) {
        hiddenNoiseCount += 1
        continue
      }
      const outcome = formatApprovalOutcome(p?.['outcome'], t)
      steps.push({
        key,
        kind: 'approval',
        status: outcome.status,
        title: formatRunEventType(type, t),
        summary: outcome.label,
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'command/run') {
      const cid = typeof p?.['commandId'] === 'string' ? p['commandId'] : ''
      const doneEv = cid !== '' ? commandDoneById.get(cid) : undefined
      if (doneEv !== undefined) pairedCommandDoneEvents.add(doneEv)
      const name = typeof p?.['name'] === 'string' ? p['name'] : ''
      const args = typeof p?.['args'] === 'string' ? firstLineCompact(p['args'], 80) : ''
      const doneKind = typeof doneEv?.payload?.['kind'] === 'string' ? doneEv.payload['kind'] : ''
      const doneText = typeof doneEv?.payload?.['text'] === 'string' ? firstLineCompact(doneEv.payload['text']) : ''
      const doneTs = toTimestampMs(doneEv?.occurredAt)
      const durationMs = ts !== undefined && doneTs !== undefined && doneTs >= ts ? doneTs - ts : undefined
      steps.push({
        key,
        kind: 'command',
        status: doneEv === undefined ? (runActive ? 'running' : 'neutral') : (doneKind === 'error' ? 'error' : 'ok'),
        title: formatRunEventType(type, t),
        summary: [`/${name}${args !== '' ? ` ${args}` : ''}`.trim(), doneText].filter((s) => s !== '' && s !== '/').join(' · '),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      continue
    }

    if (type === 'command/done') {
      if (pairedCommandDoneEvents.has(ev)) {
        hiddenNoiseCount += 1
        continue
      }
      const doneKind = typeof p?.['kind'] === 'string' ? p['kind'] : ''
      const doneText = typeof p?.['text'] === 'string' ? firstLineCompact(p['text']) : ''
      steps.push({
        key,
        kind: 'command',
        status: doneKind === 'error' ? 'error' : 'ok',
        title: formatRunEventType(type, t),
        ...(doneText !== '' ? { summary: doneText } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'todo/write') {
      const todos = Array.isArray(p?.['todos']) ? p['todos'] : []
      if (todos.length === 0) {
        hiddenNoiseCount += 1
        continue
      }
      const done = todos.filter((item) => {
        const st = asRecord(item)?.['status']
        return st === 'completed' || st === 'done'
      }).length
      const inProgress = todos.find((item) => asRecord(item)?.['status'] === 'in_progress')
      const activeText = typeof asRecord(inProgress)?.['content'] === 'string'
        ? firstLineCompact(String(asRecord(inProgress)?.['content']), 80)
        : typeof asRecord(inProgress)?.['title'] === 'string'
          ? firstLineCompact(String(asRecord(inProgress)?.['title']), 80)
          : ''
      const progressText = t('wb.exec.runDetailTodoProgress', { done, total: todos.length })
      const summary = [progressText, activeText].filter((s) => s !== '').join(' · ')
      const prevStep = steps.at(-1)
      if (prevStep?.kind === 'todo') {
        steps[steps.length - 1] = {
          ...prevStep,
          status: done === todos.length ? 'ok' : 'neutral',
          summary,
          ...(ts !== undefined ? { occurredAt: ts } : {}),
        }
        hiddenNoiseCount += 1
      } else {
        steps.push({
          key,
          kind: 'todo',
          status: done === todos.length ? 'ok' : 'neutral',
          title: formatRunEventType(type, t),
          summary,
          ...(ts !== undefined ? { occurredAt: ts } : {}),
        })
      }
      continue
    }

    if (type === 'schedule/change') {
      const name = pickFirstString(p ?? {}, ['name', 'title', 'label', 'prompt'])
      const action = pickFirstString(p ?? {}, ['action', 'kind', 'op'])
      const expr = pickFirstString(p ?? {}, ['scheduleExpr', 'cron', 'expr'])
      const summary = [action, name, expr].filter((s): s is string => s !== undefined && s !== '').join(' · ')
      steps.push({
        key,
        kind: 'schedule',
        status: 'ok',
        title: formatRunEventType(type, t),
        ...(summary !== '' ? { summary } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (type === 'tool.denied' || type === 'security.blocked') {
      const summary = summarizeRawEvent(ev, t)
      steps.push({
        key,
        kind: 'policy',
        status: 'error',
        title: formatRunEventType(type, t),
        ...(summary !== '' ? { summary } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    if (
      type === 'agent.error'
      || type === 'artifact.upload_failed'
      || type === 'artifact.blocked_outside_fence'
      || type === 'run.archive_skipped'
      || type === 'telemetry.event_dropped'
      || type === 'llm/retry'
      || type === 'llm/retry-started'
    ) {
      const isErr = ev.severity === 'error' || type === 'agent.error' || type === 'artifact.upload_failed'
      const summary = summarizeRawEvent(ev, t)
      steps.push({
        key,
        kind: isErr ? 'error' : 'lifecycle',
        status: isErr ? 'error' : 'warn',
        title: formatRunEventType(type, t),
        ...(summary !== '' ? { summary } : {}),
        ...(ts !== undefined ? { occurredAt: ts } : {}),
      })
      continue
    }

    const fallbackSummary = summarizeRawEvent(ev, t)
    const fallbackStatus: RunStepStatus = ev.severity === 'error'
      ? 'error'
      : (ev.severity === 'warn' || ev.severity === 'warning' ? 'warn' : 'neutral')
    steps.push({
      key,
      kind: fallbackStatus === 'error' ? 'error' : 'lifecycle',
      status: fallbackStatus,
      title: formatRunEventType(type, t),
      ...(fallbackSummary !== '' ? { summary: fallbackSummary } : {}),
      ...(ts !== undefined ? { occurredAt: ts } : {}),
    })
  }

  return { steps, hiddenNoiseCount }
}
