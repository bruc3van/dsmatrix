import type { TranslateFn } from '../types.ts'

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
