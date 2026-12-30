import type { MemberRunItem, TranslateFn } from '../types.ts'

const PLACEHOLDER_SESSION_TITLES = new Set([
  'new chat',
  'untitled',
  '新对话',
  '未命名对话',
  'escalated session',
])

const ERROR_CODE_KEYS: Record<string, string> = {
  enterprise_not_active: 'wb.err.enterprise_not_active',
  unsupported_in_web: 'wb.err.unsupported_in_web',
  control_bridge_unavailable: 'wb.err.control_bridge_unavailable',
  control_bridge_timeout: 'wb.err.control_bridge_timeout',
  web_managed_locked: 'wb.err.web_managed_locked',
  invalid_vnc_url: 'wb.err.invalid_vnc_url',
  invalid_artifact_url: 'wb.err.invalid_artifact_url',
  cloud_execution_disabled: 'wb.err.cloud_execution_disabled',
  workspace_tier_quota_exceeded: 'wb.err.workspace_tier_quota_exceeded',
  workspace_capacity_exceeded: 'wb.err.workspace_capacity_exceeded',
  target_device_unavailable: 'wb.err.target_device_unavailable',
  remote_dispatch_disabled: 'wb.err.remote_dispatch_disabled',
  invalid_shortcut: 'wb.err.invalid_shortcut',
  emergency_stop_latch_active: 'wb.err.emergency_stop_latch_active',
  unavailable: 'wb.err.unavailable',
  failed: 'wb.err.failed',
}

const SCHEDULE_KIND_KEYS: Record<string, string> = {
  cron: 'wb.exec.scheduleKind.cron',
  daily: 'wb.exec.scheduleKind.daily',
  weekly: 'wb.exec.scheduleKind.weekly',
  every: 'wb.exec.scheduleKind.every',
  after: 'wb.exec.scheduleKind.after',
  at: 'wb.exec.scheduleKind.at',
  rrule: 'wb.exec.scheduleKind.rrule',
}

const SEVERITY_KEYS: Record<string, string> = {
  info: 'wb.exec.severity.info',
  warn: 'wb.exec.severity.warn',
  warning: 'wb.exec.severity.warn',
  error: 'wb.exec.severity.error',
}

const TRIGGER_KIND_KEYS: Record<string, string> = {
  schedule: 'wb.exec.trigger.schedule',
  manual: 'wb.exec.trigger.manual',
  im: 'wb.exec.trigger.im',
  webhook: 'wb.exec.trigger.webhook',
  retry: 'wb.exec.trigger.retry',
  escalation_resume: 'wb.exec.trigger.escalation_resume',
}

export function formatWorkbenchError(
  raw: string | undefined | null,
  t: TranslateFn,
  fallbackKey = 'wb.exec.opFail',
): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed === '') return t(fallbackKey)
  const directKey = ERROR_CODE_KEYS[trimmed]
  if (directKey !== undefined) return t(directKey)
  const lower = trimmed.toLowerCase()
  const lowerKey = ERROR_CODE_KEYS[lower]
  if (lowerKey !== undefined) return t(lowerKey)
  return trimmed
}

export function formatShortcutForDisplay(raw: string): string {
  const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
  const parts = raw.split('+').map((part) => part.trim()).filter(Boolean)
  if (isMac) {
    return parts.map((part) => {
      const lower = part.toLowerCase()
      if (lower === 'commandorcontrol' || lower === 'cmdorctrl' || lower === 'command' || lower === 'cmd') return '⌘'
      if (lower === 'control' || lower === 'ctrl') return '⌃'
      if (lower === 'alt' || lower === 'option') return '⌥'
      if (lower === 'shift') return '⇧'
      if (lower === 'escape' || lower === 'esc') return 'Esc'
      return part
    }).join('')
  }
  return parts.map((part) => {
    const lower = part.toLowerCase()
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl' || lower === 'control' || lower === 'ctrl') return 'Ctrl'
    if (lower === 'alt' || lower === 'option') return 'Alt'
    if (lower === 'shift') return 'Shift'
    if (lower === 'escape' || lower === 'esc') return 'Esc'
    return part
  }).join('+')
}

export function formatSessionDisplayTitle(
  title: string | undefined | null,
  sid: string,
  t: TranslateFn,
): string {
  const trimmed = typeof title === 'string' ? title.trim() : ''
  if (trimmed === '' || trimmed === sid || PLACEHOLDER_SESSION_TITLES.has(trimmed.toLowerCase())) {
    return t('wb.overview.untitledSession')
  }
  return trimmed
}

export function formatScheduleKind(kind: string, t: TranslateFn): string {
  const key = SCHEDULE_KIND_KEYS[kind.trim().toLowerCase()]
  return key !== undefined ? t(key) : kind
}

export function formatEventSeverity(severity: string, t: TranslateFn): string {
  const key = SEVERITY_KEYS[severity.trim().toLowerCase()]
  return key !== undefined ? t(key) : severity
}

export function formatTriggerKind(kind: string, t: TranslateFn): string {
  const key = TRIGGER_KIND_KEYS[kind.trim().toLowerCase()]
  return key !== undefined ? t(key) : kind
}

const RUN_EVENT_TYPE_KEYS: Readonly<Record<string, string>> = {
  queued: 'wb.exec.event.queued',
  leased: 'wb.exec.event.leased',
  started: 'wb.exec.event.started',
  running: 'wb.exec.event.running',
  tool_call: 'wb.exec.event.tool_call',
  tool_result: 'wb.exec.event.tool_result',
  tool_ptc_dispatch_start: 'wb.exec.event.tool_call',
  tool_ptc_dispatch: 'wb.exec.event.tool_result',
  assistant_message: 'wb.exec.event.assistant_message',
  step_start: 'wb.exec.event.step_start',
  step_end: 'wb.exec.event.step_end',
  turn_start: 'wb.exec.event.turn_start',
  turn_end: 'wb.exec.event.turn_end',
  job_registered: 'wb.exec.event.job_registered',
  job_settled: 'wb.exec.event.job_settled',
  deliverables_presented: 'wb.exec.event.deliverables_presented',
  approval_requested: 'wb.exec.event.approval_requested',
  approval_resolved: 'wb.exec.event.approval_resolved',
  approval_asked: 'wb.exec.event.approval_requested',
  approval_decided: 'wb.exec.event.approval_resolved',
  takeover_requested: 'wb.exec.event.takeover_requested',
  takeover_resumed: 'wb.exec.event.takeover_resumed',
  escalation_requested: 'wb.exec.event.escalation_requested',
  handed_off: 'wb.exec.event.handed_off',
  artifact_uploaded: 'wb.exec.event.artifact_uploaded',
  artifact_blocked_outside_fence: 'wb.exec.event.artifact_blocked',
  artifact_upload_failed: 'wb.exec.event.artifact_upload_failed',
  schedule_change: 'wb.exec.event.schedule_change',
  todo_write: 'wb.exec.event.todo_write',
  compaction_summary: 'wb.exec.event.compaction_summary',
  llm_retry: 'wb.exec.event.llm_retry',
  llm_retry_started: 'wb.exec.event.llm_retry',
  command_run: 'wb.exec.event.command_run',
  command_done: 'wb.exec.event.command_done',
  session_created: 'wb.exec.event.session_created',
  agent_error: 'wb.exec.event.agent_error',
  tool_denied: 'wb.exec.event.tool_denied',
  security_blocked: 'wb.exec.event.security_blocked',
  archive_skipped: 'wb.exec.event.archive_skipped',
  telemetry_event_dropped: 'wb.exec.event.telemetry_dropped',
  succeeded: 'wb.exec.event.succeeded',
  completed: 'wb.exec.event.succeeded',
  failed: 'wb.exec.event.failed',
  cancelled: 'wb.exec.event.cancelled',
  timed_out: 'wb.exec.event.timed_out',
}

export function formatRunEventType(eventType: string, t: TranslateFn): string {
  const normalized = eventType
    .trim()
    .toLowerCase()
    .replace(/^run[.:]/u, '')
    .replace(/[/.-]+/gu, '_')
  const key = RUN_EVENT_TYPE_KEYS[normalized]
  if (key !== undefined) {
    const translated = t(key)
    if (translated !== key) return translated
  }
  return eventType
}

export type RunSourceFilter = 'all' | 'tasks' | 'im'

export interface MemberRunDisplayEntry {
  readonly kind: 'single' | 'im_session_group'
  readonly key: string
  readonly imProvider: string | null
  readonly dshSessionId: string | null
  readonly imSessionId: string | null
  readonly runs: readonly MemberRunItem[]
}

const IM_SESSION_BADGE_KEYS: Readonly<Record<string, string>> = {
  weixin: 'wb.exec.imSessionBadge.weixin',
  wecom: 'wb.exec.imSessionBadge.wecom',
  feishu: 'wb.exec.imSessionBadge.feishu',
  dingtalk: 'wb.exec.imSessionBadge.dingtalk',
}

export function isImChatRun(run: MemberRunItem): boolean {
  const trigger = (run.triggerKind ?? run.trigger_kind ?? '').trim().toLowerCase()
  const provider = (run.imProvider ?? run.im_provider ?? '').trim()
  const imSid = (run.imSessionId ?? run.im_session_id ?? '').trim()
  return trigger === 'im' || provider !== '' || imSid !== ''
}

export function formatImSessionBadge(provider: string | null | undefined, t: TranslateFn): string {
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  const key = IM_SESSION_BADGE_KEYS[normalized] ?? 'wb.exec.imSessionBadge.default'
  return t(key)
}

function resolveImGroupKey(
  isIm: boolean,
  provider: string | null,
  imSessionId: string | null,
  dshSessionId: string | null,
): string | null {
  if (!isIm) return null
  if (imSessionId !== null) return `im_sess:${imSessionId}`
  if (dshSessionId !== null) return `im_dsh:${provider ?? 'im'}:${dshSessionId}`
  return null
}

export interface ImGroupDisplayMeta {
  readonly headlineRun: MemberRunItem
  readonly artifactRun: MemberRunItem
  readonly naturalTurnCount: number
  readonly hasEscalationResume: boolean
}

export function isEscalationResumeRun(run: MemberRunItem): boolean {
  const trigger = (run.triggerKind ?? run.trigger_kind ?? '').trim().toLowerCase()
  return trigger === 'escalation_resume'
}

export function resolveImGroupDisplayMeta(runs: readonly MemberRunItem[]): ImGroupDisplayMeta {
  const first = runs[0] as MemberRunItem
  let headlineRun: MemberRunItem | undefined
  let artifactRun: MemberRunItem | undefined
  let nonEscalationCount = 0
  let hasEscalationResume = false
  for (const run of runs) {
    if (isEscalationResumeRun(run)) {
      hasEscalationResume = true
    } else {
      nonEscalationCount += 1
      if (headlineRun === undefined) headlineRun = run
    }
    if (artifactRun === undefined && Array.isArray(run.artifacts) && run.artifacts.length > 0) {
      artifactRun = run
    }
  }
  return {
    headlineRun: headlineRun ?? first,
    artifactRun: artifactRun ?? first,
    naturalTurnCount: Math.max(1, nonEscalationCount),
    hasEscalationResume,
  }
}

export function groupMemberRunsForDisplay(
  runs: readonly MemberRunItem[],
  sourceFilter: RunSourceFilter = 'all',
): MemberRunDisplayEntry[] {
  const filtered = runs.filter((run) => {
    const isIm = isImChatRun(run)
    if (sourceFilter === 'im') return isIm
    if (sourceFilter === 'tasks') return !isIm
    return true
  })

  const entries: MemberRunDisplayEntry[] = []
  const groupIndexByKey = new Map<string, number>()

  for (const run of filtered) {
    const provider = (run.imProvider ?? run.im_provider ?? '').trim() || null
    const imSessionId = (run.imSessionId ?? run.im_session_id ?? '').trim() || null
    const dshSessionId = (run.dshSessionId ?? run.dsh_session_id ?? '').trim() || null
    const isIm = isImChatRun(run)
    const groupKey = resolveImGroupKey(isIm, provider, imSessionId, dshSessionId)

    if (groupKey === null) {
      entries.push({
        kind: isIm ? 'im_session_group' : 'single',
        key: `run:${run.id}`,
        imProvider: provider,
        dshSessionId,
        imSessionId,
        runs: [run],
      })
      continue
    }

    const existingIdx = groupIndexByKey.get(groupKey)
    if (existingIdx !== undefined) {
      const prev = entries[existingIdx]
      if (prev !== undefined) {
        entries[existingIdx] = {
          ...prev,
          imProvider: prev.imProvider ?? provider,
          dshSessionId: prev.dshSessionId ?? dshSessionId,
          imSessionId: prev.imSessionId ?? imSessionId,
          runs: [...prev.runs, run],
        }
      }
    } else {
      groupIndexByKey.set(groupKey, entries.length)
      entries.push({
        kind: 'im_session_group',
        key: groupKey,
        imProvider: provider,
        dshSessionId,
        imSessionId,
        runs: [run],
      })
    }
  }

  return entries
}
