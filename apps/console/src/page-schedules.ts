import { api, errorMessage, isAbortError, isApiError, queueDiagnosticMeta, runStatusMeta, scheduleKindLabel } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  automationNavTabs, badge, busy, button, callout, checkboxCard, confirmAction, empty, field, h, openDialog, pageHead, panel, pill, readOnlyBanner, searchBox, segmentedControl, select, setFieldError, switchControl, table, timestamp, toast,
} from './ui.ts'
import type { ConsoleContext, ConsoleImBindingRecord, ConsoleUserRecord, ModelCatalogData, QueueDiagnostic, RunnerRecord, ScheduledJobRecord, ServiceAccountRecord } from './types.ts'

interface KbSpaceLite { id: string; name: string }
interface SchedulePreviewResponse { valid: boolean; error?: string; noFutureRunReason?: string; nextRuns: number[]; dispatch?: QueueDiagnostic; archivePermissionOk?: boolean }

function scheduleExprHint(kind: ScheduledJobRecord['schedule_kind']): { placeholder: string; hint: string } {
  switch (kind) {
    case 'cron':
      return { placeholder: '0 9 * * 1-5', hint: t('5 段标准 Cron（分 时 日 月 周），例如 0 9 * * 1-5') }
    case 'daily':
      return { placeholder: '09:00', hint: t('填写每日执行时间，如 09:00') }
    case 'weekly':
      return { placeholder: 'MON,WED 09:00', hint: t('填写每周执行时间，如 MON,WED 09:00') }
    case 'every':
      return { placeholder: '30m', hint: t('支持时长格式（如 30m、1h）或毫秒数（最少 60 秒）') }
    case 'after':
      return { placeholder: '10m', hint: t('延迟单次执行，支持时长格式（如 10m、2h）或毫秒数') }
    case 'at':
      return { placeholder: '2026-12-31T09:00:00Z', hint: t('单次定时，填写 ISO 时间或时间戳') }
    case 'rrule':
      return { placeholder: 'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=0', hint: t('支持标准 RRULE 规则（FREQ/INTERVAL/BYHOUR/BYMINUTE/BYDAY/BYMONTHDAY/UNTIL）') }
  }
}

interface MultiPickOption {
  id: string
  label: string
}

function buildSearchableMultiPicker(opts: {
  items: readonly MultiPickOption[]
  selected: Set<string>
  input: HTMLInputElement
  searchPlaceholder: string
  emptyPlaceholder?: string
  onChange?: () => void
}): HTMLElement {
  if (opts.items.length === 0) return opts.input
  let keyword = ''
  const itemLabelById = new Map(opts.items.map((it) => [it.id, it.label]))
  const chipsHost = h('div', { class: 'filter-pills' })
  const listHost = h('div', { class: 'checks multi-pick-list' })
  const syncInput = (): void => {
    opts.input.value = [...opts.selected].join(', ')
    opts.onChange?.()
  }
  const renderChips = (): void => {
    if (opts.selected.size === 0) {
      chipsHost.replaceChildren(h('span', { class: 'cell-sub' }, opts.emptyPlaceholder ?? t('未限定（继承服务账号默认范围）')))
      return
    }
    chipsHost.replaceChildren(...[...opts.selected].map((id) => pill(`${itemLabelById.get(id) ?? id} ×`, {
      active: true,
      onclick: () => {
        opts.selected.delete(id)
        syncInput()
        renderChips()
        renderList()
      },
    })))
  }
  const renderList = (): void => {
    const q = keyword.trim().toLowerCase()
    const filtered = q === ''
      ? opts.items
      : opts.items.filter((it) => it.id.toLowerCase().includes(q) || it.label.toLowerCase().includes(q))
    if (filtered.length === 0) {
      listHost.replaceChildren(h('p', { class: 'cell-sub' }, t('无匹配项')))
      return
    }
    listHost.replaceChildren(...filtered.map((item) => checkboxCard({
      checked: opts.selected.has(item.id),
      title: item.label,
      onchange: (checked) => {
        if (checked) opts.selected.add(item.id)
        else opts.selected.delete(item.id)
        syncInput()
        renderChips()
      },
    })))
  }
  renderChips()
  renderList()
  return h('div', { class: 'multi-pick-box' },
    chipsHost,
    opts.items.length > 6
      ? searchBox(opts.searchPlaceholder, (val) => { keyword = val; renderList() })
      : null,
    listHost)
}

interface ParsedSimpleSchedule {
  preset: 'daily' | 'weekdays' | 'weekly' | 'every'
  time: string
  days: string[]
  interval: string
}

const WEEKDAY_TOKENS: ReadonlyArray<{ id: string; label: () => string }> = [
  { id: 'MON', label: () => t('周一') },
  { id: 'TUE', label: () => t('周二') },
  { id: 'WED', label: () => t('周三') },
  { id: 'THU', label: () => t('周四') },
  { id: 'FRI', label: () => t('周五') },
  { id: 'SAT', label: () => t('周六') },
  { id: 'SUN', label: () => t('周日') },
]

function isValidHourMinute(hh: number, mm: number): boolean {
  return Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59
}

function tryParseSimpleSchedule(kind: ScheduledJobRecord['schedule_kind'], expr: string): ParsedSimpleSchedule | null {
  const trimmed = expr.trim()
  if (kind === 'daily') {
    const dailyMatch = /^(\d{2}):(\d{2})$/u.exec(trimmed)
    if (dailyMatch?.[1] !== undefined && dailyMatch[2] !== undefined) {
      const hh = Number(dailyMatch[1])
      const mm = Number(dailyMatch[2])
      if (isValidHourMinute(hh, mm)) {
        return { preset: 'daily', time: trimmed, days: ['MON'], interval: '1h' }
      }
    }
    return null
  }
  if (kind === 'cron') {
    const dailyCron = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/u.exec(trimmed)
    if (dailyCron?.[1] !== undefined && dailyCron[2] !== undefined) {
      const mmNum = Number(dailyCron[1])
      const hhNum = Number(dailyCron[2])
      if (!isValidHourMinute(hhNum, mmNum)) return null
      const hh = String(hhNum).padStart(2, '0')
      const mm = String(mmNum).padStart(2, '0')
      return { preset: 'daily', time: `${hh}:${mm}`, days: ['MON'], interval: '1h' }
    }
    const weekdayCron = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+1-5$/u.exec(trimmed)
    if (weekdayCron?.[1] !== undefined && weekdayCron[2] !== undefined) {
      const mmNum = Number(weekdayCron[1])
      const hhNum = Number(weekdayCron[2])
      if (!isValidHourMinute(hhNum, mmNum)) return null
      const hh = String(hhNum).padStart(2, '0')
      const mm = String(mmNum).padStart(2, '0')
      return { preset: 'weekdays', time: `${hh}:${mm}`, days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], interval: '1h' }
    }
  }
  if (kind === 'weekly') {
    const weeklyMatch = /^([A-Z,]+)\s+(\d{2}):(\d{2})$/u.exec(trimmed)
    if (weeklyMatch?.[1] !== undefined && weeklyMatch[2] !== undefined && weeklyMatch[3] !== undefined) {
      const hh = Number(weeklyMatch[2])
      const mm = Number(weeklyMatch[3])
      if (!isValidHourMinute(hh, mm)) return null
      const rawTokens = weeklyMatch[1].split(',')
      if (rawTokens.length > 0 && rawTokens.every((d) => WEEKDAY_TOKENS.some((w) => w.id === d))) {
        return { preset: 'weekly', time: `${weeklyMatch[2]}:${weeklyMatch[3]}`, days: [...new Set(rawTokens)], interval: '1h' }
      }
    }
  }
  if (kind === 'every' && trimmed !== '') {
    return { preset: 'every', time: '09:00', days: ['MON'], interval: trimmed }
  }
  return null
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSystem()
  const canDisablePersonal = ctx.canManageSystem() || ctx.canManageSecurity()

  const [jobs, accounts, humans, kbSpaces, mcps, skills, runnerResp, imResp, catalog] = await Promise.all([
    api<ScheduledJobRecord[]>('GET', '/admin/api/schedules', undefined, reqOpts),
    api<ServiceAccountRecord[]>('GET', '/admin/api/service-accounts', undefined, reqOpts).catch(() => [] as ServiceAccountRecord[]),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[]),
    api<KbSpaceLite[]>('GET', '/admin/api/kb/spaces?includeArchived=0', undefined, reqOpts).catch(() => [] as KbSpaceLite[]),
    api<Array<{ id: string; title?: string }>>('GET', '/admin/api/mcps', undefined, reqOpts).catch(() => []),
    api<Array<{ id: string; title?: string }>>('GET', '/admin/api/skills', undefined, reqOpts).catch(() => []),
    api<{ runners: RunnerRecord[]; onlineCount?: number }>('GET', '/admin/api/runners', undefined, reqOpts).catch(() => ({ runners: [] as RunnerRecord[], onlineCount: 0 })),
    api<{ bindings: ConsoleImBindingRecord[] }>('GET', '/admin/api/im-bindings', undefined, reqOpts).catch(() => ({ bindings: [] as ConsoleImBindingRecord[] })),
    api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts).catch((): ModelCatalogData => ({ upstreams: [], models: [] })),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const activeHumans = humans.filter((u) => u.status === 'active' && u.role !== 'secadmin' && u.role !== 'auditor')
  const activeAccounts = accounts.filter((a) => a.status === 'active')
  const activeAccountIds = new Set(activeAccounts.map((a) => a.id))
  const accountById = new Map(accounts.map((a) => [a.id, a]))
  const baseAccountOptions: Array<[string, string]> = activeAccounts.map((a) => [a.id, a.name])
  const spaceOptions: Array<[string, string]> = [['', t('不归档')], ...kbSpaces.map((s): [string, string] => [s.id, s.name])]
  const onlineRunners = runnerResp.runners.filter((r) => r.online === true)
  const onlineRunnerCount = runnerResp.onlineCount ?? onlineRunners.length
  const allRunnerLabels = [...new Set(runnerResp.runners.filter((r) => r.status !== 'revoked').flatMap((r) => r.labels))].sort()

  const imCountByJobId = new Map<string, number>()
  for (const b of imResp.bindings) {
    if (b.enabled && b.targetKind === 'service_job' && b.targetJobId) {
      imCountByJobId.set(b.targetJobId, (imCountByJobId.get(b.targetJobId) ?? 0) + 1)
    }
  }

  const kindOptions: Array<[string, string]> = [
    ['cron', t('Cron 表达式')],
    ['daily', t('每天')],
    ['weekly', t('每周')],
    ['every', t('固定间隔')],
    ['after', t('延迟单次')],
    ['at', t('指定时间')],
    ['rrule', t('RRULE 规则')],
  ]
  const permOptions: Array<[string, string]> = [
    ['read-only', t('只读')],
    ['workspace-write', t('工作区可写')],
    ['danger-full-access', t('完全访问')],
  ]
  const overlapOptions: Array<[string, string]> = [
    ['skip', t('跳过重叠')],
    ['queue', t('排队等待')],
  ]

  const parseCsvList = (raw: string): string[] => raw.split(',').map((s) => s.trim()).filter(Boolean)

  const openEditor = (existing?: ScheduledJobRecord, presetOwnerId?: string): void => {
    const isCreate = existing === undefined
    const initialName = existing?.name ?? ''
    const defaultOwner = presetOwnerId && activeAccountIds.has(presetOwnerId)
      ? presetOwnerId
      : (activeAccounts[0]?.id ?? '')
    const initialOwnerUserId = existing?.owner_user_id ?? defaultOwner
    const initialPrompt = existing?.prompt ?? ''
    const initialScheduleKind: ScheduledJobRecord['schedule_kind'] = existing?.schedule_kind ?? 'daily'
    const initialScheduleExpr = existing?.schedule_expr ?? '09:00'
    const initialParsedSimple = tryParseSimpleSchedule(initialScheduleKind, initialScheduleExpr)
    const initialTz = existing?.time_zone ?? 'Asia/Shanghai'
    const initialLabels = (existing?.runnerLabels ?? []).join(', ')
    const initialModels = (existing?.allowedModels ?? []).join(', ')
    const initialMcps = (existing?.allowedMcpIds ?? []).join(', ')
    const initialSkills = (existing?.allowedSkillIds ?? []).join(', ')
    const initialKbSpaces = (existing?.allowedKbSpaceIds ?? []).join(', ')
    const initialPreload = existing?.kbPreloadFiles === true
    const initialPermMode = existing?.permission_mode ?? 'workspace-write'
    const initialSecProfile: 'strict' | 'standard' | 'relaxed' = existing?.security_profile ?? 'strict'
    const initialOverlap = existing?.overlap_policy ?? 'skip'
    const initialMaxConc = String(existing?.max_concurrency ?? 1)
    const initialMaxAttempts = String(existing?.max_attempts ?? 1)
    const initialTimeout = String(existing?.timeout_seconds ?? 1800)
    const initialArchiveSpace = existing?.archive_kb_space_id ?? ''
    const initialArchivePrefix = existing?.archive_kb_prefix ?? ''
    const hadLegacyTargetDevice = existing?.target_device_id !== null
      && existing?.target_device_id !== undefined
      && existing.target_device_id !== ''
      && existing.targetDeviceOwnerMismatch === true
    const preservedTargetDeviceId = hadLegacyTargetDevice ? null : (existing?.target_device_id ?? null)
    const initialNotifyPolicy: 'on_failure' | 'always' = existing?.notify_policy === 'always' ? 'always' : 'on_failure'

    let ownerUserId = initialOwnerUserId
    let scheduleKind: ScheduledJobRecord['schedule_kind'] = initialScheduleKind
    let permissionMode = initialPermMode
    let securityProfile: 'strict' | 'standard' | 'relaxed' = initialSecProfile
    let overlapPolicy = initialOverlap
    let notifyPolicy: 'on_failure' | 'always' = initialNotifyPolicy
    let archiveSpaceId = initialArchiveSpace
    let kbPreloadFiles = initialPreload

    const accountOptions: Array<[string, string]> = [...baseAccountOptions]
    if (existing?.owner_user_id && !activeAccountIds.has(existing.owner_user_id)) {
      accountOptions.unshift([existing.owner_user_id, tf('{name}（已停用，请重新选择）', { name: existing.ownerName ?? existing.owner_user_id })])
    }
    let noActiveAccounts = activeAccounts.length === 0
    let saveBtnRef: HTMLButtonElement | undefined
    const noActiveWarnHost = h('div')
    const renderNoActiveWarn = (): void => {
      if (noActiveAccounts) {
        noActiveWarnHost.replaceChildren(callout('warn', t('暂无启用中的服务账号，可点击下方「快速新建」直接创建并选用')))
      } else {
        noActiveWarnHost.replaceChildren()
      }
      if (saveBtnRef !== undefined) saveBtnRef.disabled = noActiveAccounts
    }
    renderNoActiveWarn()

    const nameErr = h('div', { class: 'error', role: 'alert' })
    const promptErr = h('div', { class: 'error', role: 'alert' })
    const ownerErr = h('div', { class: 'error', role: 'alert' })
    const exprErr = h('div', { class: 'error', role: 'alert' })
    const permErr = h('div', { class: 'error', role: 'alert' })
    const maxConcErr = h('div', { class: 'error', role: 'alert' })
    const maxAttemptsErr = h('div', { class: 'error', role: 'alert' })
    const timeoutErr = h('div', { class: 'error', role: 'alert' })

    const dispatchPreviewHost = h('div', { class: 'schedule-preview-host' })
    const nextRunsPreviewHost = h('div', { class: 'schedule-preview-host' })
    const archivePermPreviewHost = h('div', { class: 'schedule-preview-host' })
    const labelChipsHost = h('div', { class: 'filter-pills' })

    let previewTimer: ReturnType<typeof setTimeout> | null = null
    let previewAbort: AbortController | null = null
    let previewSeq = 0
    let dialogClosed = false
    const canManageSec = ctx.canManageSecurity()

    const clearPreviewHosts = (): void => {
      nextRunsPreviewHost.replaceChildren()
      dispatchPreviewHost.replaceChildren()
      archivePermPreviewHost.replaceChildren()
    }

    const schedulePreview = (): void => {
      if (dialogClosed) return
      if (previewTimer !== null) clearTimeout(previewTimer)
      previewTimer = setTimeout(() => {
        if (dialogClosed || ctx.signal?.aborted) return
        const seq = ++previewSeq
        previewAbort?.abort()
        const controller = new AbortController()
        previewAbort = controller
        const onPageAbort = (): void => { controller.abort() }
        ctx.signal?.addEventListener('abort', onPageAbort, { once: true })
        const exprVal = exprInput.value.trim()
        const tzVal = tzInput.value.trim() || 'Asia/Shanghai'
        const reqLabels = parseCsvList(labelsInput.value).map((s) => s.toLowerCase())
        void api<SchedulePreviewResponse>('POST', '/admin/api/schedules/preview', {
          scheduleKind,
          scheduleExpr: exprVal,
          timeZone: tzVal,
          ...(ownerUserId ? { ownerUserId } : {}),
          runnerLabels: reqLabels,
          ...(archiveSpaceId ? { archiveKbSpaceId: archiveSpaceId, archiveKbPrefix: archivePrefixInput.value.trim() || null } : {}),
        }, { signal: controller.signal }).then((res) => {
          ctx.signal?.removeEventListener('abort', onPageAbort)
          if (dialogClosed || seq !== previewSeq || ctx.signal?.aborted) return
          if (exprVal === '') {
            nextRunsPreviewHost.replaceChildren()
          } else if (!res.valid) {
            nextRunsPreviewHost.replaceChildren(h('div', { class: 'cell-sub' }, tf('表达式暂不可解析：{err}', { err: res.error ?? t('格式无效') })))
          } else if (res.nextRuns.length > 0) {
            nextRunsPreviewHost.replaceChildren(
              h('div', { class: 'schedule-next-runs' },
                h('span', { class: 'cell-sub' }, t('预计下次触发：')),
                ...res.nextRuns.map((ms) => badge(timestamp(ms, tzVal), 'plain'))),
            )
          } else {
            const noFutureText = res.noFutureRunReason === 'past_at'
              ? t('指定时间早于当前时间，不会再触发')
              : res.noFutureRunReason === 'past_until'
                ? t('截止时间（UNTIL）早于当前时间，不会再触发')
                : res.noFutureRunReason === 'beyond_max_date'
                  ? t('下次触发时间超出系统支持的最大日期范围')
                  : t('该规则未来无后续触发时间')
            nextRunsPreviewHost.replaceChildren(h('div', { class: 'cell-sub' }, noFutureText))
          }

          if (res.dispatch !== undefined) {
            const meta = queueDiagnosticMeta(res.dispatch)
            dispatchPreviewHost.replaceChildren(
              callout(meta.tone === 'ok' ? 'info' : meta.tone, h('div', { class: 'title-line' },
                h('span', {}, meta.detail),
                meta.actionHref && meta.actionLabel
                  ? h('a', { class: 'btn small ghost', href: meta.actionHref, target: '_blank', rel: 'noopener noreferrer' }, meta.actionLabel)
                  : null)),
            )
          } else {
            dispatchPreviewHost.replaceChildren()
          }

          if (archiveSpaceId !== '' && res.archivePermissionOk === false) {
            archivePermPreviewHost.replaceChildren(callout('warn', h('div', { class: 'title-line' },
              h('span', {}, canManageSec
                ? t('当前所选服务账号对该知识库缺少「维护权限」，保存时将被拦截。')
                : t('当前所选服务账号对该知识库缺少「维护权限」，保存时将被拦截，请联系安全保密管理员前往知识库授权。')),
              canManageSec
                ? h('a', { class: 'btn small ghost', href: `#/knowledge/${encodeURIComponent(archiveSpaceId)}/permissions`, target: '_blank', rel: 'noopener noreferrer' }, t('前往授权'))
                : null)))
          } else if (archiveSpaceId !== '' && res.archivePermissionOk === true) {
            archivePermPreviewHost.replaceChildren(h('div', { class: 'cell-sub' }, t('已核验：该服务账号具备此知识库的维护权限')))
          } else {
            archivePermPreviewHost.replaceChildren()
          }
        }, (err: unknown) => {
          ctx.signal?.removeEventListener('abort', onPageAbort)
          if (dialogClosed || seq !== previewSeq || ctx.signal?.aborted || isAbortError(err)) return
          clearPreviewHosts()
        })
      }, 280)
    }

    const nameInput = h('input', { type: 'text', value: initialName, placeholder: t('例如：每日研发巡检'), 'data-modal-autofocus': '', oninput: () => { setFieldError(nameInput, nameErr, '') } })
    const promptInput = h('textarea', { rows: '4', value: initialPrompt, placeholder: t('输入定时执行任务指令'), oninput: () => { setFieldError(promptInput, promptErr, '') } })
    const initialHint = scheduleExprHint(scheduleKind)
    const exprInput = h('input', {
      type: 'text',
      value: initialScheduleExpr,
      placeholder: initialHint.placeholder,
      oninput: () => { setFieldError(exprInput, exprErr, ''); schedulePreview() },
    })
    const exprHintEl = h('span', {}, initialHint.hint)
    const formatSimpleTimeZoneHint = (): string => tf('按时区 {tz} 执行（可在高级设置中修改）', { tz: tzInput.value.trim() || 'Asia/Shanghai' })
    const simpleTimeZoneHintEl = h('span', {}, tf('按时区 {tz} 执行（可在高级设置中修改）', { tz: initialTz.trim() || 'Asia/Shanghai' }))
    const tzInput = h('input', {
      type: 'text',
      value: initialTz,
      placeholder: 'Asia/Shanghai',
      oninput: () => {
        simpleTimeZoneHintEl.textContent = formatSimpleTimeZoneHint()
        schedulePreview()
      },
    })
    const labelsInput = h('input', {
      type: 'text',
      value: initialLabels,
      placeholder: 'linux, office',
      oninput: () => { renderLabelChips(); schedulePreview() },
    })
    const modelsInput = h('input', { type: 'text', value: initialModels, placeholder: t('留空继承服务账号可用模型') })
    const mcpsInput = h('input', { type: 'text', value: initialMcps, placeholder: t('留空表示不挂载 MCP') })
    const skillsInput = h('input', { type: 'text', value: initialSkills, placeholder: t('留空继承服务账号可用 Skill') })
    const kbSpacesInput = h('input', { type: 'text', value: initialKbSpaces, placeholder: t('输入知识库 ID，逗号分隔') })
    const maxConcInput = h('input', { type: 'number', min: '1', max: '20', value: initialMaxConc, oninput: () => { setFieldError(maxConcInput, maxConcErr, '') } })
    const maxAttemptsInput = h('input', { type: 'number', min: '1', max: '5', value: initialMaxAttempts, oninput: () => { setFieldError(maxAttemptsInput, maxAttemptsErr, '') } })
    const timeoutInput = h('input', { type: 'number', min: '30', max: '86400', value: initialTimeout, oninput: () => { setFieldError(timeoutInput, timeoutErr, '') } })
    const archivePrefixInput = h('input', { type: 'text', value: initialArchivePrefix, placeholder: 'reports/daily', oninput: () => { schedulePreview() } })

    const renderLabelChips = (): void => {
      if (allRunnerLabels.length === 0) {
        labelChipsHost.replaceChildren()
        return
      }
      const chosen = new Set(parseCsvList(labelsInput.value).map((s) => s.toLowerCase()))
      labelChipsHost.replaceChildren(
        h('span', { class: 'cell-sub' }, t('已有节点标签：')),
        ...allRunnerLabels.map((lb) => pill(lb, {
          active: chosen.has(lb.toLowerCase()),
          onclick: () => {
            const next = new Set(parseCsvList(labelsInput.value).map((s) => s.toLowerCase()))
            if (next.has(lb.toLowerCase())) next.delete(lb.toLowerCase())
            else next.add(lb.toLowerCase())
            labelsInput.value = [...next].join(', ')
            renderLabelChips()
            schedulePreview()
          },
        })),
      )
    }
    renderLabelChips()

    const kindSelect = select(kindOptions, scheduleKind, (v) => {
      scheduleKind = v as ScheduledJobRecord['schedule_kind']
      const nextHint = scheduleExprHint(scheduleKind)
      exprInput.placeholder = nextHint.placeholder
      exprHintEl.textContent = nextHint.hint
      schedulePreview()
    }, t('调度类型'))

    let scheduleMode: 'simple' | 'advanced' = initialParsedSimple !== null ? 'simple' : 'advanced'
    let simplePreset: ParsedSimpleSchedule['preset'] = initialParsedSimple?.preset ?? 'daily'
    let simpleTime = initialParsedSimple?.time ?? '09:00'
    const simpleDays = new Set<string>(initialParsedSimple?.days ?? ['MON'])
    let simpleInterval = initialParsedSimple?.interval ?? '1h'
    let savedAdvanced: { kind: ScheduledJobRecord['schedule_kind']; expr: string } | null = null
    let simpleTouched = false
    let visibleScheduleInput: HTMLInputElement | null = exprInput
    let createdServiceAccountInDialog = false
    let savedSchedule = false

    const savedAdvancedWarnHost = h('div', { class: 'hidden' })
    const syncSavedAdvancedWarn = (): void => {
      if (savedAdvanced !== null && !simpleTouched) {
        savedAdvancedWarnHost.replaceChildren(callout('info', t('当前高级表达式暂无法在常用日程中无损表示，未修改前将保留原表达式；调整下方选项将覆盖原表达式。')))
        savedAdvancedWarnHost.classList.remove('hidden')
      } else {
        savedAdvancedWarnHost.replaceChildren()
        savedAdvancedWarnHost.classList.add('hidden')
      }
    }

    const syncFromSimple = (): void => {
      simpleTouched = true
      savedAdvanced = null
      savedAdvancedWarnHost.replaceChildren()
      savedAdvancedWarnHost.classList.add('hidden')
      const safeTime = /^\d{2}:\d{2}$/u.test(simpleTime) ? simpleTime : '09:00'
      const [hh, mm] = safeTime.split(':')
      if (simplePreset === 'daily') {
        scheduleKind = 'daily'
        exprInput.value = safeTime
      } else if (simplePreset === 'weekdays') {
        scheduleKind = 'cron'
        exprInput.value = `${Number(mm)} ${Number(hh)} * * 1-5`
      } else if (simplePreset === 'weekly') {
        const orderedDays = WEEKDAY_TOKENS.map((w) => w.id).filter((id) => simpleDays.has(id))
        const daysList = orderedDays.length > 0 ? orderedDays : ['MON']
        scheduleKind = 'weekly'
        exprInput.value = `${daysList.join(',')} ${safeTime}`
      } else {
        scheduleKind = 'every'
        exprInput.value = simpleInterval.trim()
      }
      kindSelect.value = scheduleKind
      const nextHint = scheduleExprHint(scheduleKind)
      exprInput.placeholder = nextHint.placeholder
      exprHintEl.textContent = nextHint.hint
      setFieldError(visibleScheduleInput ?? exprInput, exprErr, '')
      schedulePreview()
    }

    const scheduleModeHost = h('div')
    const scheduleConfigHost = h('div', { class: 'schedule-field-stack' })

    const renderScheduleConfig = (restorePresetFocus = false): void => {
      if (scheduleMode === 'simple') {
        const presetCtrlHost = h('div')
        const drawPresetCtrl = (): void => {
          presetCtrlHost.replaceChildren(segmentedControl(
            [
              { id: 'daily', label: t('每天') },
              { id: 'weekdays', label: t('工作日') },
              { id: 'weekly', label: t('每周') },
              { id: 'every', label: t('每隔一段时间') },
            ],
            simplePreset,
            {
              ariaLabel: t('执行频率'),
              onchange: (val) => {
                simplePreset = val as ParsedSimpleSchedule['preset']
                syncFromSimple()
                renderScheduleConfig(true)
              },
            },
          ))
        }
        drawPresetCtrl()

        syncSavedAdvancedWarn()
        const detailNodes: HTMLElement[] = [presetCtrlHost, savedAdvancedWarnHost]
        if (simplePreset === 'weekly') {
          const dayHost = h('div', { class: 'filter-pills', role: 'group', 'aria-label': t('选择星期') })
          const drawDays = (): void => {
            dayHost.replaceChildren(...WEEKDAY_TOKENS.map((w) => pill(w.label(), {
              active: simpleDays.has(w.id),
              onclick: () => {
                if (simpleDays.has(w.id) && simpleDays.size > 1) simpleDays.delete(w.id)
                else simpleDays.add(w.id)
                drawDays()
                syncFromSimple()
              },
            })))
          }
          drawDays()
          detailNodes.push(dayHost)
        }
        if (simplePreset === 'every') {
          const intervalPills = h('div', { class: 'filter-pills' })
          const drawIntervals = (): void => {
            intervalPills.replaceChildren(...['15m', '30m', '1h', '6h', '12h'].map((preset) => pill(preset, {
              active: simpleInterval.trim() === preset,
              onclick: () => {
                simpleInterval = preset
                intervalInput.value = preset
                drawIntervals()
                syncFromSimple()
              },
            })))
          }
          const intervalInput = h('input', {
            type: 'text',
            value: simpleInterval,
            placeholder: '30m / 1h / 6h',
            oninput: () => {
              simpleInterval = intervalInput.value
              drawIntervals()
              syncFromSimple()
            },
          })
          visibleScheduleInput = intervalInput
          drawIntervals()
          detailNodes.push(intervalPills, field(t('间隔时长'), intervalInput, t('支持如 30m、1h、6h（最短 60 秒）'), exprErr))
        } else {
          const timeInput = h('input', {
            type: 'time',
            value: simpleTime,
            oninput: () => {
              simpleTime = timeInput.value || '09:00'
              syncFromSimple()
            },
          })
          visibleScheduleInput = timeInput
          simpleTimeZoneHintEl.textContent = formatSimpleTimeZoneHint()
          detailNodes.push(field(t('执行时间'), timeInput, simpleTimeZoneHintEl, exprErr))
        }
        detailNodes.push(nextRunsPreviewHost)
        scheduleConfigHost.replaceChildren(...detailNodes)
        if (restorePresetFocus) {
          presetCtrlHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
        }
      } else {
        visibleScheduleInput = exprInput
        const cronPresetsHost = h('div', { class: 'filter-pills' })
        const cronPresets: ReadonlyArray<{ label: string; kind: ScheduledJobRecord['schedule_kind']; expr: string }> = [
          { label: t('工作日 09:00'), kind: 'cron', expr: '0 9 * * 1-5' },
          { label: t('每天 09:00'), kind: 'cron', expr: '0 9 * * *' },
          { label: t('每小时'), kind: 'cron', expr: '0 * * * *' },
          { label: t('每周一 09:00'), kind: 'cron', expr: '0 9 * * 1' },
        ]
        cronPresetsHost.replaceChildren(
          h('span', { class: 'cell-sub' }, t('常用预设：')),
          ...cronPresets.map((preset) => pill(preset.label, {
            onclick: () => {
              scheduleKind = preset.kind
              kindSelect.value = preset.kind
              exprInput.value = preset.expr
              const nextHint = scheduleExprHint(scheduleKind)
              exprInput.placeholder = nextHint.placeholder
              exprHintEl.textContent = nextHint.hint
              setFieldError(exprInput, exprErr, '')
              schedulePreview()
            },
          })),
        )
        scheduleConfigHost.replaceChildren(
          field(t('调度类型'), kindSelect),
          field(t('调度表达式'), h('div', { class: 'schedule-field-stack' }, cronPresetsHost, exprInput, nextRunsPreviewHost), exprHintEl, exprErr),
        )
      }
    }

    const renderScheduleModeCtrl = (restoreFocus = false): void => {
      scheduleModeHost.replaceChildren(segmentedControl(
        [
          { id: 'simple', label: t('常用日程') },
          { id: 'advanced', label: t('高级表达式') },
        ],
        scheduleMode,
        {
          ariaLabel: t('调度配置方式'),
          onchange: (val) => {
            const nextMode = val === 'advanced' ? 'advanced' : 'simple'
            let shouldSyncFromSimple = false
            if (nextMode === 'simple') {
              if (exprInput.value.trim() === '') {
                savedAdvanced = null
                shouldSyncFromSimple = true
              } else {
                const parsed = tryParseSimpleSchedule(scheduleKind, exprInput.value)
                simpleTouched = false
                if (parsed !== null) {
                  savedAdvanced = null
                  simplePreset = parsed.preset
                  simpleTime = parsed.time
                  simpleDays.clear()
                  for (const d of parsed.days) simpleDays.add(d)
                  simpleInterval = parsed.interval
                } else {
                  savedAdvanced = { kind: scheduleKind, expr: exprInput.value }
                }
              }
            } else if (!simpleTouched && savedAdvanced !== null) {
              scheduleKind = savedAdvanced.kind
              exprInput.value = savedAdvanced.expr
              kindSelect.value = scheduleKind
              const nextHint = scheduleExprHint(scheduleKind)
              exprInput.placeholder = nextHint.placeholder
              exprHintEl.textContent = nextHint.hint
              savedAdvanced = null
            }
            scheduleMode = nextMode
            renderScheduleModeCtrl(true)
            renderScheduleConfig()
            if (shouldSyncFromSimple) syncFromSimple()
          },
        },
      ))
      if (restoreFocus) {
        scheduleModeHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }
    renderScheduleModeCtrl(false)
    renderScheduleConfig()

    const notifyHost = h('div')
    const renderNotifyControl = (restoreFocus = false): void => {
      notifyHost.replaceChildren(segmentedControl(
        [
          { id: 'on_failure', label: t('仅失败告警') },
          { id: 'always', label: t('每次完成通知') },
        ],
        notifyPolicy,
        {
          ariaLabel: t('IM 通知策略'),
          onchange: (val) => {
            notifyPolicy = val === 'always' ? 'always' : 'on_failure'
            renderNotifyControl(true)
          },
        },
      ))
      if (restoreFocus) {
        notifyHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }
    renderNotifyControl(false)

    const modelSelected = new Set(existing?.allowedModels ?? [])
    const modelPicker = buildSearchableMultiPicker({
      items: (catalog.models ?? []).filter((m) => m.enabled !== false).map((m) => ({
        id: m.id,
        label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
      })),
      selected: modelSelected,
      input: modelsInput,
      searchPlaceholder: t('搜索模型 ID 或名称'),
    })
    const mcpSelected = new Set(existing?.allowedMcpIds ?? [])
    const mcpPicker = buildSearchableMultiPicker({
      items: mcps.map((m) => ({ id: m.id, label: m.title ? `${m.title} (${m.id})` : m.id })),
      selected: mcpSelected,
      input: mcpsInput,
      searchPlaceholder: t('搜索 MCP'),
    })
    const skillSelected = new Set(existing?.allowedSkillIds ?? [])
    const skillPicker = buildSearchableMultiPicker({
      items: skills.map((s) => ({ id: s.id, label: s.title ? `${s.title} (${s.id})` : s.id })),
      selected: skillSelected,
      input: skillsInput,
      searchPlaceholder: t('搜索 Skill'),
    })
    const kbSelected = new Set(existing?.allowedKbSpaceIds ?? [])
    const kbPicker = buildSearchableMultiPicker({
      items: kbSpaces.map((s) => ({ id: s.id, label: `${s.name} (${s.id})` })),
      selected: kbSelected,
      input: kbSpacesInput,
      searchPlaceholder: t('搜索知识库'),
    })

    const ownerSelectHost = h('div', { class: 'schedule-owner-row' })
    const quickCreateHost = h('div')
    let ownerSelect = select(accountOptions, ownerUserId, (v) => {
      ownerUserId = v
      setFieldError(ownerSelect, ownerErr, '')
      schedulePreview()
    }, t('执行身份'))

    let quickCreateOpen = false
    let qcNameInput: HTMLInputElement | null = null
    const renderOwnerRow = (): void => {
      ownerSelect = select(accountOptions, ownerUserId, (v) => {
        ownerUserId = v
        setFieldError(ownerSelect, ownerErr, '')
        schedulePreview()
      }, t('执行身份'))
      const rowChildren: Node[] = [ownerSelect]
      if (activeHumans.length > 0) {
        rowChildren.push(button(quickCreateOpen ? t('收起') : t('快速新建'), {
          kind: 'small',
          onclick: () => {
            quickCreateOpen = !quickCreateOpen
            renderOwnerRow()
            renderQuickCreate()
          },
        }))
      }
      ownerSelectHost.replaceChildren(...rowChildren)
    }

    const renderQuickCreate = (): void => {
      if (!quickCreateOpen) {
        qcNameInput = null
        quickCreateHost.replaceChildren()
        return
      }
      let qcOwnerId = activeHumans.find((u) => u.id === ctx.me.id)?.id ?? activeHumans[0]?.id ?? ''
      const qcNameErr = h('div', { class: 'error', role: 'alert' })
      const nameFieldInput = h('input', {
        type: 'text',
        placeholder: t('例如：每日巡检助手'),
        oninput: () => { setFieldError(nameFieldInput, qcNameErr, '') },
      })
      qcNameInput = nameFieldInput
      const humanOpts: Array<[string, string]> = activeHumans.map((u) => [u.id, u.email ? `${u.name} (${u.email})` : u.name])
      quickCreateHost.replaceChildren(
        h('div', { class: 'schedule-quick-create' },
          h('div', { class: 'cell-title' }, t('快速新建服务账号')),
          field(t('账号名称'), nameFieldInput, null, qcNameErr),
          field(t('责任人'), select(humanOpts, qcOwnerId, (v) => { qcOwnerId = v }, t('责任人'))),
          h('div', { class: 'row-actions' },
            button(t('创建并选用'), {
              kind: 'small',
              onclick: (ev) => {
                const nameVal = nameFieldInput.value.trim()
                if (setFieldError(nameFieldInput, qcNameErr, nameVal === '' ? t('请输入服务账号名称') : '')) {
                  nameFieldInput.focus()
                  return
                }
                const btn = ev.currentTarget as HTMLButtonElement
                void busy(btn, async () => {
                  const created = await api<ServiceAccountRecord>('POST', '/admin/api/service-accounts', {
                    name: nameVal,
                    ownerUserId: qcOwnerId,
                    departmentId: null,
                    attributes: {},
                  })
                  if (ctx.signal?.aborted) return
                  if (dialogClosed) {
                    toast(t('服务账号已创建'))
                    void ctx.refresh()
                    return
                  }
                  activeAccounts.push(created)
                  activeAccountIds.add(created.id)
                  accountById.set(created.id, created)
                  baseAccountOptions.push([created.id, created.name])
                  accountOptions.push([created.id, created.name])
                  createdServiceAccountInDialog = true
                  ownerUserId = created.id
                  noActiveAccounts = false
                  quickCreateOpen = false
                  renderNoActiveWarn()
                  renderOwnerRow()
                  renderQuickCreate()
                  schedulePreview()
                  toast(t('服务账号已创建并自动选用'))
                })
              },
            }))),
      )
    }
    renderOwnerRow()
    renderQuickCreate()

    const permHost = h('div')
    const renderPermControl = (restoreFocus = false): void => {
      permHost.replaceChildren(segmentedControl(
        permOptions.map(([id, label]) => ({ id, label })),
        permissionMode,
        {
          ariaLabel: t('权限模式'),
          onchange: (v) => {
            permissionMode = v as ScheduledJobRecord['permission_mode']
            if (securityProfile === 'strict' && permissionMode === 'danger-full-access') {
              setFieldError(permHost, permErr, t('严格安全等级禁止选择完全访问权限模式'))
            } else {
              setFieldError(permHost, permErr, '')
            }
            renderPermControl(true)
          },
        },
      ))
      if (restoreFocus) {
        permHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }
    renderPermControl(false)

    const overlapHost = h('div')
    const renderOverlapControl = (restoreFocus = false): void => {
      overlapHost.replaceChildren(segmentedControl(
        overlapOptions.map(([id, label]) => ({ id, label })),
        overlapPolicy,
        {
          ariaLabel: t('重叠策略'),
          onchange: (v) => {
            overlapPolicy = v as ScheduledJobRecord['overlap_policy']
            renderOverlapControl(true)
          },
        },
      ))
      if (restoreFocus) {
        overlapHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }
    renderOverlapControl(false)

    const secHost = h('div')
    const renderSecControl = (restoreFocus = false): void => {
      secHost.replaceChildren(segmentedControl(
        [
          { id: 'strict', label: t('严格') },
          { id: 'standard', label: t('标准') },
          { id: 'relaxed', label: t('宽松') },
        ],
        securityProfile,
        {
          ariaLabel: t('安全等级'),
          onchange: (val) => {
            securityProfile = val === 'relaxed' || val === 'standard' ? val : 'strict'
            if (securityProfile === 'strict' && permissionMode === 'danger-full-access') {
              setFieldError(permHost, permErr, t('严格安全等级禁止选择完全访问权限模式'))
            } else {
              setFieldError(permHost, permErr, '')
            }
            renderSecControl(true)
          },
        },
      ))
      if (restoreFocus) {
        const activeBtn = secHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')
        activeBtn?.focus()
      }
    }
    renderSecControl(false)

    const preloadCard = checkboxCard({
      checked: kbPreloadFiles,
      title: t('启动前预拉取知识库文件'),
      description: t('关闭时默认按需检索拉取，可减少大型知识库在后台执行节点的启动耗时'),
      onchange: (checked) => { kbPreloadFiles = checked },
    })

    const parseIntInRange = (input: HTMLInputElement, errEl: HTMLElement, min: number, max: number, msg: string): number | null => {
      const raw = input.value.trim()
      const num = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(num) || num < min || num > max) {
        setFieldError(input, errEl, msg)
        return null
      }
      setFieldError(input, errEl, '')
      return num
    }

    const existingImCount = existing ? (imCountByJobId.get(existing.id) ?? 0) : 0
    const imHintNode = h('span', {},
      existingImCount > 0
        ? tf('当前已绑定 {n} 个企业 IM 会话，执行结果或告警将自动推送。', { n: existingImCount })
        : h('span', {}, t('当前尚未绑定企业 IM 会话，保存后可在 '), h('a', { href: '#/im-bindings?view=bindings', target: '_blank', rel: 'noopener noreferrer' }, t('IM 机器人')), t(' 中关联群聊。')))

    const hasNonDefaultArchiveOrNotify = existing !== undefined && (
      archiveSpaceId !== ''
      || initialArchivePrefix !== ''
      || notifyPolicy === 'always'
      || existingImCount > 0
    )

    const archiveAndNotifyDetails = h('details', { class: 'schedule-advanced', ...(hasNonDefaultArchiveOrNotify ? { open: '' } : {}) },
      h('summary', { class: 'schedule-advanced-summary' }, t('输出归档与通知（可选）')),
      h('div', { class: 'schedule-advanced-body' },
        field(
          t('输出文件归档知识库'),
          select(spaceOptions, archiveSpaceId, (v) => { archiveSpaceId = v; schedulePreview() }, t('输出文件归档知识库')),
          archivePermPreviewHost,
        ),
        field(t('归档路径前缀'), archivePrefixInput),
        field(t('IM 通知策略'), notifyHost, imHintNode)))

    const hasNonDefaultAdvanced = existing !== undefined && (
      initialTz !== 'Asia/Shanghai'
      || (existing.runnerLabels?.length ?? 0) > 0
      || (existing.allowedModels?.length ?? 0) > 0
      || (existing.allowedMcpIds?.length ?? 0) > 0
      || (existing.allowedSkillIds?.length ?? 0) > 0
      || (existing.allowedKbSpaceIds?.length ?? 0) > 0
      || existing.kbPreloadFiles === true
      || existing.security_profile !== 'strict'
      || existing.permission_mode !== 'workspace-write'
      || existing.overlap_policy !== 'skip'
      || existing.max_concurrency !== 1
      || existing.max_attempts !== 1
      || existing.timeout_seconds !== 1800
    )

    const advancedDetails = h('details', { class: 'schedule-advanced', ...(hasNonDefaultAdvanced ? { open: '' } : {}) },
      h('summary', { class: 'schedule-advanced-summary' }, t('能力收窄与高级执行设置（默认继承服务账号安全与能力策略）')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('时区'), tzInput, t('默认 Asia/Shanghai')),
        field(t('目标节点标签'), h('div', { class: 'schedule-field-stack' }, labelChipsHost, labelsInput), t('逗号分隔，留空匹配服务账号部门作用域内任意在线节点')),
        field(t('安全防护等级'), secHost),
        field(t('权限模式'), permHost, null, permErr),
        field(t('重叠策略'), overlapHost),
        field(t('最大并发数'), maxConcInput, t('范围 1–20'), maxConcErr),
        field(t('最大尝试次数'), maxAttemptsInput, t('范围 1–5；含写操作任务请保持为 1'), maxAttemptsErr),
        field(t('超时时间（秒）'), timeoutInput, t('范围 30–86400 秒'), timeoutErr),
        field(t('允许模型'), modelPicker),
        field(t('允许 MCP'), mcpPicker),
        field(t('允许 Skill'), skillPicker),
        field(t('允许知识库'), kbPicker),
        field(t('知识库预载'), preloadCard)))

    void openDialog({
      title: isCreate ? t('新建定时任务') : t('编辑定时任务'),
      wide: true,
      isDirty: () => nameInput.value !== initialName
        || ownerUserId !== initialOwnerUserId
        || promptInput.value !== initialPrompt
        || scheduleKind !== initialScheduleKind
        || exprInput.value !== initialScheduleExpr
        || tzInput.value !== initialTz
        || labelsInput.value !== initialLabels
        || modelsInput.value !== initialModels
        || mcpsInput.value !== initialMcps
        || skillsInput.value !== initialSkills
        || kbSpacesInput.value !== initialKbSpaces
        || kbPreloadFiles !== initialPreload
        || permissionMode !== initialPermMode
        || securityProfile !== initialSecProfile
        || overlapPolicy !== initialOverlap
        || maxConcInput.value !== initialMaxConc
        || maxAttemptsInput.value !== initialMaxAttempts
        || timeoutInput.value !== initialTimeout
        || archiveSpaceId !== initialArchiveSpace
        || archivePrefixInput.value !== initialArchivePrefix
        || notifyPolicy !== initialNotifyPolicy
        || (quickCreateOpen && (qcNameInput?.value.trim() ?? '') !== ''),
      build: (close) => {
        schedulePreview()
        const saveBtn = button(t('保存'), {
          kind: 'primary',
          disabled: noActiveAccounts,
          onclick: (ev) => {
            const nameVal = nameInput.value.trim()
            const promptVal = promptInput.value.trim()
            const exprVal = exprInput.value.trim()
            if (setFieldError(nameInput, nameErr, nameVal === '' ? t('请输入任务名称') : '')) { nameInput.focus(); return }
            if (setFieldError(ownerSelect, ownerErr, (!ownerUserId || !activeAccountIds.has(ownerUserId)) ? t('请先创建并选择启用中的服务账号') : '')) { ownerSelect.focus(); return }
            if (setFieldError(promptInput, promptErr, promptVal === '' ? t('请输入任务指令') : '')) { promptInput.focus(); return }
            const targetExprInput = visibleScheduleInput ?? exprInput
            if (setFieldError(targetExprInput, exprErr, exprVal === '' ? t('请输入调度表达式') : '')) {
              targetExprInput.focus()
              return
            }
            if (securityProfile === 'strict' && permissionMode === 'danger-full-access') {
              advancedDetails.open = true
              setFieldError(permHost, permErr, t('严格安全等级禁止选择完全访问权限模式'))
              permHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
              return
            }
            const maxConcurrency = parseIntInRange(maxConcInput, maxConcErr, 1, 20, t('最大并发数须为 1–20 的整数'))
            if (maxConcurrency === null) { advancedDetails.open = true; maxConcInput.focus(); return }
            const maxAttempts = parseIntInRange(maxAttemptsInput, maxAttemptsErr, 1, 5, t('最大尝试次数须为 1–5 的整数'))
            if (maxAttempts === null) { advancedDetails.open = true; maxAttemptsInput.focus(); return }
            const timeoutSeconds = parseIntInRange(timeoutInput, timeoutErr, 30, 86400, t('超时时间须为 30–86400 的整数'))
            if (timeoutSeconds === null) { advancedDetails.open = true; timeoutInput.focus(); return }
            const allowedModels = parseCsvList(modelsInput.value)
            const allowedSkills = parseCsvList(skillsInput.value)
            const payload = {
              name: nameVal,
              ownerUserId,
              prompt: promptVal,
              scheduleKind,
              scheduleExpr: exprVal,
              timeZone: tzInput.value.trim() || 'Asia/Shanghai',
              runnerLabels: parseCsvList(labelsInput.value).map((s) => s.toLowerCase()),
              securityProfile,
              permissionMode,
              overlapPolicy,
              maxConcurrency,
              maxAttempts,
              timeoutSeconds,
              allowedModels: allowedModels.length > 0 ? allowedModels : null,
              allowedMcpIds: parseCsvList(mcpsInput.value),
              allowedSkillIds: allowedSkills.length > 0 ? allowedSkills : null,
              allowedKbSpaceIds: parseCsvList(kbSpacesInput.value),
              kbPreloadFiles,
              archiveKbSpaceId: archiveSpaceId || null,
              archiveKbPrefix: archivePrefixInput.value.trim() || null,
              targetDeviceId: preservedTargetDeviceId,
              notifyPolicy,
            }
            const btn = ev.currentTarget as HTMLButtonElement
            const baseVersion = existing !== undefined ? (existing.scheduleVersion ?? existing.schedule_version) : undefined
            void busy(btn, async () => {
              if (isCreate) {
                await api('POST', '/admin/api/schedules', payload)
                toast(t('定时任务已创建'))
              } else {
                const putBody = baseVersion !== undefined ? { ...payload, expectedScheduleVersion: baseVersion } : payload
                try {
                  await api('PUT', `/admin/api/schedules/${encodeURIComponent(existing.id)}`, putBody)
                } catch (error) {
                  if (isApiError(error) && error.code === 'schedule_conflict') {
                    toast(errorMessage(error), 'bad')
                    createdServiceAccountInDialog = false
                    close(false)
                    await ctx.refresh()
                    return
                  }
                  throw error
                }
                toast(t('定时任务已更新'))
              }
              savedSchedule = true
              close(true)
              await ctx.refresh()
            })
          },
        })
        saveBtnRef = saveBtn
        return {
          body: [
            noActiveWarnHost,
            hadLegacyTargetDevice ? callout('warn', t('该组织任务曾绑定成员个人设备，保存后将自动清除定向绑定并改由执行节点标签调度')) : null,
            field(t('任务名称'), nameInput, null, nameErr),
            field(t('执行身份（服务账号）'), h('div', { class: 'schedule-field-stack' }, ownerSelectHost, quickCreateHost), dispatchPreviewHost, ownerErr),
            field(t('任务指令'), promptInput, null, promptErr),
            field(t('调度规则'), h('div', { class: 'schedule-field-stack' }, scheduleModeHost, scheduleConfigHost)),
            archiveAndNotifyDetails,
            advancedDetails,
          ].filter(Boolean),
          actions: [
            button(t('取消'), { onclick: () => close() }),
            saveBtn,
          ],
        }
      },
    }).finally(() => {
      dialogClosed = true
      previewAbort?.abort()
      previewAbort = null
      if (previewTimer !== null) {
        clearTimeout(previewTimer)
        previewTimer = null
      }
      if (createdServiceAccountInDialog && !savedSchedule && !ctx.signal?.aborted) {
        void ctx.refresh()
      }
    })
  }

  const togglingJobIds = new Set<string>()
  const toggleJobEnabled = async (
    job: ScheduledJobRecord,
    next: boolean,
    swEl: HTMLButtonElement,
    setVisual: (val: boolean) => void,
  ): Promise<void> => {
    if (togglingJobIds.has(job.id)) return
    togglingJobIds.add(job.id)
    swEl.disabled = true
    try {
      const baseVersion = job.scheduleVersion ?? job.schedule_version
      await api('PUT', `/admin/api/schedules/${encodeURIComponent(job.id)}`, baseVersion !== undefined ? { enabled: next, expectedScheduleVersion: baseVersion } : { enabled: next })
      setVisual(next)
      toast(next ? t('定时任务已启用') : t('定时任务已暂停'))
      await ctx.refresh()
    } catch (error) {
      toast(errorMessage(error), 'bad')
      if (isApiError(error) && error.code === 'schedule_conflict') void ctx.refresh()
    } finally {
      swEl.disabled = false
      togglingJobIds.delete(job.id)
    }
  }

  const triggerJob = async (job: ScheduledJobRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      const run = await api<{ id: string; queueDiagnostic?: QueueDiagnostic | null }>('POST', `/admin/api/schedules/${encodeURIComponent(job.id)}/trigger`, {})
      if (run.queueDiagnostic && run.queueDiagnostic.code !== 'ready') {
        const meta = queueDiagnosticMeta(run.queueDiagnostic)
        toast(tf('已触发运行 {id}（{reason}）', { id: run.id, reason: meta.shortLabel }), 'warn')
      } else {
        toast(tf('已触发运行：{id}', { id: run.id }))
      }
      location.hash = `#/runs/${encodeURIComponent(run.id)}`
    })
  }

  const deleteJob = async (job: ScheduledJobRecord, btn: HTMLButtonElement): Promise<void> => {
    const ok = await confirmAction({
      title: t('删除定时任务'),
      text: tf('确定删除定时任务「{name}」？历史运行记录将保留。', { name: job.name }),
      confirmLabel: t('确认删除'),
      danger: true,
    })
    if (!ok) return
    await busy(btn, async () => {
      await api('DELETE', `/admin/api/schedules/${encodeURIComponent(job.id)}`)
      toast(t('定时任务已删除'))
      await ctx.refresh()
    })
  }

  const disablePersonalJob = async (job: ScheduledJobRecord, btn: HTMLButtonElement): Promise<void> => {
    const ok = await confirmAction({
      title: t('远端停用个人定时任务'),
      text: tf('确定向端侧下发停用指令，暂停个人定时任务「{name}」？端侧将在下次同步时执行停用并回执结果。', { name: job.name }),
      confirmLabel: t('确认停用'),
      danger: true,
    })
    if (!ok) return
    await busy(btn, async () => {
      await api('POST', `/admin/api/schedules/${encodeURIComponent(job.id)}/disable-personal`, {})
      toast(t('已下发远端停用指令'))
      await ctx.refresh()
    })
  }

  const rawTab = ctx.query.get('tab') ?? 'all'
  let activeTab: 'all' | 'managed' | 'personal' = rawTab === 'managed' || rawTab === 'personal' ? rawTab : 'all'
  let ownerFilter = ctx.query.get('owner') ?? ''
  const newForOwner = ctx.query.get('newFor') ?? ''

  const allManagedJobs = jobs.filter((j) => j.source_kind !== 'personal_synced')
  const filterBarHost = h('div')
  const tableHost = h('div')

  const renderFilteredList = (): void => {
    const ownerScoped = ownerFilter !== '' ? jobs.filter((j) => j.owner_user_id === ownerFilter) : jobs
    const managedCount = ownerScoped.filter((j) => j.source_kind !== 'personal_synced').length
    const personalCount = ownerScoped.filter((j) => j.source_kind === 'personal_synced').length
    const filteredJobs = ownerScoped.filter((j) => {
      if (activeTab === 'managed' && j.source_kind === 'personal_synced') return false
      if (activeTab === 'personal' && j.source_kind !== 'personal_synced') return false
      return true
    })

    filterBarHost.replaceChildren(h('div', { class: 'toolbar' },
      h('div', { class: 'filter-pills', role: 'group', 'aria-label': t('任务来源筛选') },
        pill(tf('全部 ({n})', { n: ownerScoped.length }), { active: activeTab === 'all', onclick: () => { if (activeTab !== 'all') updateQuery('all', ownerFilter) } }),
        pill(tf('企业定时任务 ({n})', { n: managedCount }), { active: activeTab === 'managed', onclick: () => { if (activeTab !== 'managed') updateQuery('managed', ownerFilter) } }),
        pill(tf('员工同步任务 ({n})', { n: personalCount }), { active: activeTab === 'personal', onclick: () => { if (activeTab !== 'personal') updateQuery('personal', ownerFilter) } })),
      ownerFilter !== ''
        ? h('div', { class: 'title-line' },
          badge(tf('执行身份：{name}', { name: accountById.get(ownerFilter)?.name ?? ownerFilter }), 'accent'),
          button(t('清除筛选'), { kind: 'small ghost', onclick: () => updateQuery(activeTab, '') }))
        : null))

    const jobsTableNode = table<ScheduledJobRecord>(
      [
        {
          label: t('任务名称'),
          className: 'wrap',
          cell: (row) => {
            const isPersonal = row.source_kind === 'personal_synced'
            const disablePending = row.last_run_status === 'admin_disable_requested'
            const imCount = !isPersonal ? (imCountByJobId.get(row.id) ?? 0) : 0
            return h('div', {},
              h('div', { class: 'cell-title' },
                row.name,
                isPersonal ? ' ' : null,
                isPersonal ? badge(t('员工同步'), 'plain') : null,
                isPersonal && disablePending ? ' ' : null,
                isPersonal && disablePending ? badge(t('待端侧停用'), 'warn') : null,
                imCount > 0 ? ' ' : null,
                imCount > 0 ? badge(tf('IM · {n}', { n: imCount }), 'plain') : null,
                !isPersonal && row.enabled && onlineRunnerCount === 0 ? ' ' : null,
                !isPersonal && row.enabled && onlineRunnerCount === 0 ? badge(t('无在线节点'), 'warn') : null),
              h('div', { class: 'cell-sub mono' }, row.id))
          },
        },
        { label: t('执行身份 / 所属成员'), cell: (row) => row.ownerName ?? row.owner_user_id },
        {
          label: t('调度规则'),
          className: 'wrap',
          cell: (row) => h('div', {},
            h('div', { class: 'mono' }, `${scheduleKindLabel(row.schedule_kind)} · ${row.schedule_expr}`),
            h('div', { class: 'cell-sub' }, `${row.time_zone}${row.source_kind !== 'personal_synced' ? ` · ${row.notify_policy === 'always' ? t('每次完成通知') : t('仅失败告警')}` : ''}`)),
        },
        { label: t('下次运行'), className: 'num', cell: (row) => row.next_run_at ? timestamp(row.next_run_at, row.time_zone) : '—' },
        {
          label: t('最近结果'),
          cell: (row) => {
            if (!row.last_run_status) return '—'
            const meta = runStatusMeta(row.last_run_status)
            return badge(meta.label, meta.tone)
          },
        },
        {
          label: t('启用状态'),
          cell: (row) => {
            if (row.source_kind === 'personal_synced') {
              return badge(row.enabled ? t('已启用') : t('已暂停'), row.enabled ? 'ok' : 'plain')
            }
            return canEdit
              ? switchControl({
                checked: row.enabled,
                label: tf('启用定时任务 {name}', { name: row.name }),
                onchange: (next, ev, setVisual) => {
                  void toggleJobEnabled(row, next, ev.currentTarget as HTMLButtonElement, setVisual)
                },
              })
              : badge(row.enabled ? t('已启用') : t('已暂停'), row.enabled ? 'ok' : 'plain')
          },
        },
        {
          label: t('操作'),
          className: 'right',
          cell: (row) => {
            if (row.source_kind === 'personal_synced') {
              if (!canDisablePersonal || !row.enabled || row.last_run_status === 'admin_disable_requested') return '—'
              return h('div', { class: 'row-actions' },
                button(t('远端停用'), {
                  kind: 'small danger-outline',
                  onclick: (ev) => { void disablePersonalJob(row, ev.currentTarget as HTMLButtonElement) },
                }))
            }
            return canEdit
              ? h('div', { class: 'row-actions' },
                button(t('立即运行'), {
                  kind: 'small',
                  onclick: (ev) => { void triggerJob(row, ev.currentTarget as HTMLButtonElement) },
                }),
                button(t('编辑'), { kind: 'small', onclick: () => openEditor(row) }),
                button(t('删除'), {
                  kind: 'small danger-outline',
                  onclick: (ev) => { void deleteJob(row, ev.currentTarget as HTMLButtonElement) },
                }))
              : '—'
          },
        },
      ],
      filteredJobs,
      {
        emptyState: empty({
          iconName: 'clock',
          title: t('暂无定时任务'),
          text: activeTab !== 'all' || ownerFilter !== ''
            ? t('当前筛选条件下没有匹配的定时任务')
            : t('配置基于服务账号的定时任务后，后台执行节点将自动领取并执行'),
          action: activeTab !== 'all' || ownerFilter !== ''
            ? button(t('清空筛选'), { kind: 'small', onclick: () => updateQuery('all', '') })
            : (canEdit ? button(t('新建定时任务'), { iconName: 'plus', onclick: () => openEditor() }) : null),
        }),
      },
    )
    if (jobsTableNode instanceof Node) tableHost.replaceChildren(jobsTableNode)
  }

  const updateQuery = (nextTab: 'all' | 'managed' | 'personal', nextOwner: string): void => {
    activeTab = nextTab
    ownerFilter = nextOwner
    const q = new URLSearchParams()
    if (nextTab !== 'all') q.set('tab', nextTab)
    if (nextOwner !== '') q.set('owner', nextOwner)
    const qs = q.toString()
    ctx.replaceHash(qs ? `#/schedules?${qs}` : '#/schedules')
    renderFilteredList()
  }

  renderFilteredList()

  const readinessBanner = canEdit && (activeAccounts.length === 0 || onlineRunnerCount === 0)
    ? panel({
      title: t('自动执行就绪检查'),
      body: h('div', { class: 'readiness-steps' },
        h('div', { class: 'readiness-step' },
          h('div', { class: 'title-line' },
            badge(activeAccounts.length > 0 ? t('已就绪') : t('待配置'), activeAccounts.length > 0 ? 'ok' : 'warn'),
            h('span', { class: 'cell-title' }, t('1. 服务账号与场景包'))),
          h('div', { class: 'cell-sub' }, activeAccounts.length > 0
            ? tf('当前有 {n} 个启用中的服务账号', { n: activeAccounts.length })
            : t('先创建服务账号并分配模型、MCP 或知识库权限')),
          h('a', { class: 'btn small ghost', href: '#/service-accounts' }, t('前往服务账号'))),
        h('div', { class: 'readiness-step' },
          h('div', { class: 'title-line' },
            badge(onlineRunnerCount > 0 ? t('已就绪') : t('待接入'), onlineRunnerCount > 0 ? 'ok' : 'warn'),
            h('span', { class: 'cell-title' }, t('2. 在线执行节点'))),
          h('div', { class: 'cell-sub' }, onlineRunnerCount > 0
            ? tf('当前有 {n} 台执行节点在线', { n: onlineRunnerCount })
            : t('至少接入并启动 1 台执行节点，任务才会被领取执行')),
          h('a', { class: 'btn small ghost', href: '#/runners' }, t('前往执行节点'))),
        h('div', { class: 'readiness-step' },
          h('div', { class: 'title-line' },
            badge(allManagedJobs.length > 0 ? t('已创建') : t('下一步'), allManagedJobs.length > 0 ? 'ok' : 'plain'),
            h('span', { class: 'cell-title' }, t('3. 企业定时任务'))),
          h('div', { class: 'cell-sub' }, allManagedJobs.length > 0
            ? tf('已配置 {n} 个企业定时任务', { n: allManagedJobs.length })
            : t('绑定服务账号与调度规则，支持立即运行与 IM 推送')),
          button(t('新建定时任务'), { kind: 'small', disabled: activeAccounts.length === 0, onclick: () => openEditor() }))),
    })
    : null

  ctx.render([{ label: t('任务与审批') }], [
    pageHead({
      title: t('任务与审批'),
      actions: canEdit
        ? [button(t('新建定时任务'), { kind: 'primary', iconName: 'plus', onclick: () => openEditor() })]
        : [],
    }),
    automationNavTabs('schedules', ctx.counts),
    readinessBanner,
    !canEdit
      ? readOnlyBanner(canDisablePersonal
          ? t('安全保密管理员可查看定时任务并向个人定时任务下发远端停用指令；创建、触发或编辑企业定时任务需由系统管理员操作')
          : t('当前角色仅可只读查看定时任务；创建、触发或编辑需由系统管理员操作'))
      : null,
    panel({ title: t('定时任务列表'), body: [filterBarHost, tableHost], flush: true }),
  ].filter(Boolean))

  if (canEdit && newForOwner !== '' && activeAccountIds.has(newForOwner)) {
    ctx.replaceHash('#/schedules')
    openEditor(undefined, newForOwner)
  }
}
