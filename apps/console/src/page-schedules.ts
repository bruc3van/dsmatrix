import { api, errorMessage, runStatusMeta } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, callout, checkboxCard, confirmAction, empty, field, h, openDialog, pageHead, panel, readOnlyBanner, segmentedControl, select, setFieldError, switchControl, table, timestamp, toast,
} from './ui.ts'
import type { ConsoleContext, ScheduledJobRecord, ServiceAccountRecord } from './types.ts'

interface KbSpaceLite {
  id: string
  name: string
}

function scheduleKindLabel(kind: ScheduledJobRecord['schedule_kind']): string {
  switch (kind) {
    case 'cron': return t('Cron 表达式')
    case 'daily': return t('每天')
    case 'weekly': return t('每周')
    case 'every': return t('固定间隔')
    case 'after': return t('延迟单次')
    case 'at': return t('指定时间')
    case 'rrule': return t('RRULE 规则')
  }
}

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

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSystem()
  const canDisablePersonal = ctx.canManageSystem() || ctx.canManageSecurity()

  const [jobs, accounts, kbSpaces, mcps, skills] = await Promise.all([
    api<ScheduledJobRecord[]>('GET', '/admin/api/schedules', undefined, reqOpts),
    api<ServiceAccountRecord[]>('GET', '/admin/api/service-accounts', undefined, reqOpts).catch(() => [] as ServiceAccountRecord[]),
    api<KbSpaceLite[]>('GET', '/admin/api/kb/spaces?includeArchived=0', undefined, reqOpts).catch(() => [] as KbSpaceLite[]),
    api<Array<{ id: string; title?: string }>>('GET', '/admin/api/mcps', undefined, reqOpts).catch(() => []),
    api<Array<{ id: string; title?: string }>>('GET', '/admin/api/skills', undefined, reqOpts).catch(() => []),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const activeAccounts = accounts.filter((a) => a.status === 'active')
  const activeAccountIds = new Set(activeAccounts.map((a) => a.id))
  const baseAccountOptions: Array<[string, string]> = activeAccounts.map((a) => [a.id, a.name])
  const spaceOptions: Array<[string, string]> = [['', t('不归档')], ...kbSpaces.map((s): [string, string] => [s.id, s.name])]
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

  const openEditor = (existing?: ScheduledJobRecord): void => {
    const isCreate = existing === undefined
    const initialName = existing?.name ?? ''
    const initialOwnerUserId = existing?.owner_user_id ?? (activeAccounts[0]?.id ?? '')
    const initialPrompt = existing?.prompt ?? ''
    const initialScheduleKind = existing?.schedule_kind ?? 'cron'
    const initialScheduleExpr = existing?.schedule_expr ?? '0 9 * * *'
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
    const noActiveAccounts = activeAccounts.length === 0

    const nameInput = h('input', { type: 'text', value: initialName, placeholder: t('例如：每日研发巡检'), 'data-modal-autofocus': '', oninput: () => { setFieldError(nameInput, nameErr, '') } })
    const promptInput = h('textarea', { rows: '4', value: initialPrompt, placeholder: t('输入定时执行任务指令'), oninput: () => { setFieldError(promptInput, promptErr, '') } })
    const initialHint = scheduleExprHint(scheduleKind)
    const exprInput = h('input', { type: 'text', value: initialScheduleExpr, placeholder: initialHint.placeholder, oninput: () => { setFieldError(exprInput, exprErr, '') } })
    const exprHintEl = h('div', { class: 'hint' }, initialHint.hint)
    const tzInput = h('input', { type: 'text', value: initialTz, placeholder: 'Asia/Shanghai' })
    const labelsInput = h('input', { type: 'text', value: initialLabels, placeholder: 'linux, office' })
    const modelsInput = h('input', { type: 'text', value: initialModels, placeholder: t('留空继承服务账号可用模型') })
    const mcpsInput = h('input', { type: 'text', value: initialMcps, placeholder: t('留空表示不挂载 MCP') })
    const skillsInput = h('input', { type: 'text', value: initialSkills, placeholder: t('留空继承服务账号可用 Skill') })
    const kbSpacesInput = h('input', { type: 'text', value: initialKbSpaces, placeholder: t('输入知识空间 ID，逗号分隔') })
    const maxConcInput = h('input', { type: 'number', min: '1', max: '20', value: initialMaxConc, oninput: () => { setFieldError(maxConcInput, maxConcErr, '') } })
    const maxAttemptsInput = h('input', { type: 'number', min: '1', max: '5', value: initialMaxAttempts, oninput: () => { setFieldError(maxAttemptsInput, maxAttemptsErr, '') } })
    const timeoutInput = h('input', { type: 'number', min: '30', max: '86400', value: initialTimeout, oninput: () => { setFieldError(timeoutInput, timeoutErr, '') } })
    const archivePrefixInput = h('input', { type: 'text', value: initialArchivePrefix, placeholder: 'reports/daily' })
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

    const mcpSelected = new Set(existing?.allowedMcpIds ?? [])
    const mcpHint = mcps.length > 0
      ? h('div', { class: 'checks' }, mcps.slice(0, 12).map((m) => checkboxCard({
        checked: mcpSelected.has(m.id),
        title: m.title ? `${m.title} (${m.id})` : m.id,
        onchange: (checked) => {
          if (checked) mcpSelected.add(m.id)
          else mcpSelected.delete(m.id)
          mcpsInput.value = [...mcpSelected].join(', ')
        },
      })))
      : null
    const skillSelected = new Set(existing?.allowedSkillIds ?? [])
    const skillHint = skills.length > 0
      ? h('div', { class: 'checks' }, skills.slice(0, 12).map((s) => checkboxCard({
        checked: skillSelected.has(s.id),
        title: s.title ? `${s.title} (${s.id})` : s.id,
        onchange: (checked) => {
          if (checked) skillSelected.add(s.id)
          else skillSelected.delete(s.id)
          skillsInput.value = [...skillSelected].join(', ')
        },
      })))
      : null
    const kbSelected = new Set(existing?.allowedKbSpaceIds ?? [])
    const kbHint = kbSpaces.length > 0
      ? h('div', { class: 'checks' }, kbSpaces.slice(0, 12).map((s) => checkboxCard({
        checked: kbSelected.has(s.id),
        title: `${s.name} (${s.id})`,
        onchange: (checked) => {
          if (checked) kbSelected.add(s.id)
          else kbSelected.delete(s.id)
          kbSpacesInput.value = [...kbSelected].join(', ')
        },
      })))
      : null
    const nameErr = h('div', { class: 'error', role: 'alert' })
    const promptErr = h('div', { class: 'error', role: 'alert' })
    const ownerErr = h('div', { class: 'error', role: 'alert' })
    const exprErr = h('div', { class: 'error', role: 'alert' })
    const permErr = h('div', { class: 'error', role: 'alert' })
    const maxConcErr = h('div', { class: 'error', role: 'alert' })
    const maxAttemptsErr = h('div', { class: 'error', role: 'alert' })
    const timeoutErr = h('div', { class: 'error', role: 'alert' })

    const ownerSelect = select(accountOptions, ownerUserId, (v) => {
      ownerUserId = v
      setFieldError(ownerSelect, ownerErr, '')
    }, t('执行身份'))
    const permSelect = select(permOptions, permissionMode, (v) => {
      permissionMode = v as ScheduledJobRecord['permission_mode']
      if (securityProfile === 'strict' && permissionMode === 'danger-full-access') {
        setFieldError(permSelect, permErr, t('严格安全等级禁止选择完全访问权限模式'))
      } else {
        setFieldError(permSelect, permErr, '')
      }
    }, t('权限模式'))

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
              setFieldError(permSelect, permErr, t('严格安全等级禁止选择完全访问权限模式'))
            } else {
              setFieldError(permSelect, permErr, '')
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
      description: t('关闭时默认按需检索拉取，可减少大型知识空间在后台执行节点的启动耗时'),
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

    void openDialog({
      title: isCreate ? t('新建定时任务') : t('编辑定时任务'),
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
        || notifyPolicy !== initialNotifyPolicy,
      build: (close) => ({
        body: [
          noActiveAccounts ? callout('warn', t('暂无启用中的服务账号，请先前往「服务账号」创建后再配置定时任务')) : null,
          hadLegacyTargetDevice ? callout('warn', t('该组织任务曾绑定成员个人设备，保存后将自动清除定向绑定并改由执行节点标签调度')) : null,
          field(t('任务名称'), nameInput, null, nameErr),
          field(t('执行身份（服务账号）'), ownerSelect, null, ownerErr),
          field(t('任务指令'), promptInput, null, promptErr),
          field(t('调度类型'), select(kindOptions, scheduleKind, (v) => {
            scheduleKind = v as ScheduledJobRecord['schedule_kind']
            const nextHint = scheduleExprHint(scheduleKind)
            exprInput.placeholder = nextHint.placeholder
            exprHintEl.textContent = nextHint.hint
          }, t('调度类型'))),
          field(t('调度表达式'), exprInput, exprHintEl, exprErr),
          field(t('时区'), tzInput),
          field(t('目标节点标签'), labelsInput, t('逗号分隔，留空匹配任意可用节点')),
          field(t('IM 通知策略'), notifyHost, t('执行结果或失败告警将推送至任务绑定的企业 IM 会话')),
          field(t('安全防护等级'), secHost),
          field(t('权限模式'), permSelect, null, permErr),
          field(t('重叠策略'), select(overlapOptions, overlapPolicy, (v) => { overlapPolicy = v as ScheduledJobRecord['overlap_policy'] }, t('重叠策略'))),
          field(t('最大并发数'), maxConcInput, t('范围 1–20'), maxConcErr),
          field(t('最大尝试次数'), maxAttemptsInput, t('范围 1–5；含写操作任务请保持为 1'), maxAttemptsErr),
          field(t('超时时间（秒）'), timeoutInput, t('范围 30–86400 秒'), timeoutErr),
          field(t('允许模型 ID'), modelsInput),
          field(t('允许 MCP ID'), h('div', {}, mcpHint, mcpsInput)),
          field(t('允许 Skill ID'), h('div', {}, skillHint, skillsInput)),
          field(t('允许知识空间 ID'), h('div', {}, kbHint, kbSpacesInput)),
          field(t('知识库预载'), preloadCard),
          field(t('输出文件归档知识空间'), select(spaceOptions, archiveSpaceId, (v) => { archiveSpaceId = v }, t('输出文件归档知识空间'))),
          field(t('归档路径前缀'), archivePrefixInput),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            disabled: noActiveAccounts,
            onclick: (ev) => {
              const nameVal = nameInput.value.trim()
              const promptVal = promptInput.value.trim()
              const exprVal = exprInput.value.trim()
              if (setFieldError(nameInput, nameErr, nameVal === '' ? t('请输入任务名称') : '')) { nameInput.focus(); return }
              if (setFieldError(ownerSelect, ownerErr, (!ownerUserId || !activeAccountIds.has(ownerUserId)) ? t('请先创建并选择启用中的服务账号') : '')) { ownerSelect.focus(); return }
              if (setFieldError(promptInput, promptErr, promptVal === '' ? t('请输入任务指令') : '')) { promptInput.focus(); return }
              if (setFieldError(exprInput, exprErr, exprVal === '' ? t('请输入调度表达式') : '')) { exprInput.focus(); return }
              if (setFieldError(permSelect, permErr, securityProfile === 'strict' && permissionMode === 'danger-full-access' ? t('严格安全等级禁止选择完全访问权限模式') : '')) { permSelect.focus(); return }
              const maxConcurrency = parseIntInRange(maxConcInput, maxConcErr, 1, 20, t('最大并发数须为 1–20 的整数'))
              if (maxConcurrency === null) { maxConcInput.focus(); return }
              const maxAttempts = parseIntInRange(maxAttemptsInput, maxAttemptsErr, 1, 5, t('最大尝试次数须为 1–5 的整数'))
              if (maxAttempts === null) { maxAttemptsInput.focus(); return }
              const timeoutSeconds = parseIntInRange(timeoutInput, timeoutErr, 30, 86400, t('超时时间须为 30–86400 秒的整数'))
              if (timeoutSeconds === null) { timeoutInput.focus(); return }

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
              void busy(btn, async () => {
                if (isCreate) {
                  await api('POST', '/admin/api/schedules', payload)
                  toast(t('定时任务已创建'))
                } else {
                  await api('PUT', `/admin/api/schedules/${encodeURIComponent(existing.id)}`, payload)
                  toast(t('定时任务已更新'))
                }
                close(true)
                await ctx.refresh()
              })
            },
          }),
        ],
      }),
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
      await api('PUT', `/admin/api/schedules/${encodeURIComponent(job.id)}`, { enabled: next })
      setVisual(next)
      toast(next ? t('定时任务已启用') : t('定时任务已暂停'))
      await ctx.refresh()
    } catch (error) {
      toast(errorMessage(error), 'bad')
    } finally {
      swEl.disabled = false
      togglingJobIds.delete(job.id)
    }
  }

  const triggerJob = async (job: ScheduledJobRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      const run = await api<{ id: string }>('POST', `/admin/api/schedules/${encodeURIComponent(job.id)}/trigger`, {})
      toast(tf('已触发运行：{id}', { id: run.id }))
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

  const jobsTable = table<ScheduledJobRecord>(
    [
      {
        label: t('任务名称'),
        className: 'wrap',
        cell: (row) => {
          const isPersonal = row.source_kind === 'personal_synced'
          const disablePending = row.last_run_status === 'admin_disable_requested'
          return h('div', {},
            h('div', { class: 'cell-title' },
              row.name,
              isPersonal ? ' ' : null,
              isPersonal ? badge(t('员工同步'), 'plain') : null,
              isPersonal && disablePending ? ' ' : null,
              isPersonal && disablePending ? badge(t('待端侧停用'), 'warn') : null),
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
    jobs,
    {
      emptyState: empty({
        iconName: 'clock',
        title: t('暂无定时任务'),
        text: t('配置基于服务账号的定时任务后，后台执行节点将自动领取并执行'),
        action: canEdit ? button(t('新建定时任务'), { iconName: 'plus', onclick: () => openEditor() }) : null,
      }),
    },
  )

  ctx.render([{ label: t('定时任务') }], [
    pageHead({
      title: t('定时任务'),
      actions: canEdit
        ? [button(t('新建定时任务'), { kind: 'primary', iconName: 'plus', onclick: () => openEditor() })]
        : [],
    }),
    !canEdit
      ? readOnlyBanner(canDisablePersonal
          ? t('安全保密管理员可查看定时任务并向个人定时任务下发远端停用指令；创建、触发或编辑企业定时任务需由系统管理员操作')
          : t('当前角色仅可只读查看定时任务；创建、触发或编辑需由系统管理员操作'))
      : null,
    panel({ title: t('定时任务列表'), body: jobsTable, flush: true }),
  ].filter(Boolean))
}
