import {
  api, approvalKindLabel, approvalStatusMeta, errorMessage, eventChannelLabel, eventSeverityMeta, guardDownload, isApiError, runStatusMeta, triggerKindLabel, verifiedDownload,
} from './api.ts'
import { full } from './format.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, callout, confirmAction, empty, h, pageHead, panel, readOnlyBanner, segmentedControl, select, table, timeCell, timestamp, toast,
} from './ui.ts'
import type {
  ConsoleApprovalRecord,
  ConsoleContext,
  RunnerRecord,
  ScheduledJobRecord,
  TaskRunArtifactRecord,
  TaskRunDetailResponse,
  TaskRunEventRecord,
  TaskRunRecord,
} from './types.ts'

const ACTIVE_STATUSES = new Set(['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'])

function formatRunStatusBadge(run: Pick<TaskRunRecord, 'status' | 'cancelled'>): HTMLSpanElement {
  if (run.cancelled && ACTIVE_STATUSES.has(run.status)) {
    return badge(t('取消中'), 'warn')
  }
  const meta = runStatusMeta(run.status)
  return badge(meta.label, meta.tone)
}

function formatDuration(startedAt: number | null, finishedAt: number | null): string {
  if (!startedAt) return '—'
  const end = finishedAt ?? Date.now()
  const sec = Math.max(0, Math.round((end - startedAt) / 1000))
  return `${String(sec)}s`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function finalReasonLabel(reason: string | null): string {
  if (reason === null || reason === '') return '—'
  switch (reason) {
    case 'completed': return t('正常完成')
    case 'timed_out': return t('执行超时')
    case 'cancelled': return t('已取消')
    case 'admin_cancelled': return t('管理员取消')
    case 'failed': return t('执行失败')
    case 'device_offline': return t('设备离线')
    case 'handed_off_to_virtual_desktop': return t('已转交虚拟桌面继续执行')
    case 'workspace_escalation_failed': return t('升级至虚拟桌面失败')
    case 'workspace_wake_failed': return t('云端工作区唤醒失败')
    default: return reason
  }
}

export async function renderList(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canCancel = ctx.canManageSystem() || ctx.canManageSecurity()
  const statusFilter = ctx.query.get('status') ?? ''
  const jobFilter = ctx.query.get('jobId') ?? ''
  const runnerFilter = ctx.query.get('runnerId') ?? ''

  const params = new URLSearchParams()
  if (statusFilter) params.set('status', statusFilter)
  if (jobFilter) params.set('jobId', jobFilter)
  if (runnerFilter) params.set('runnerId', runnerFilter)
  params.set('limit', '100')

  const [runs, jobs, runnerResp] = await Promise.all([
    api<TaskRunRecord[]>('GET', `/admin/api/runs?${params.toString()}`, undefined, reqOpts),
    api<ScheduledJobRecord[]>('GET', '/admin/api/schedules', undefined, reqOpts).catch(() => [] as ScheduledJobRecord[]),
    api<{ runners: RunnerRecord[] }>('GET', '/admin/api/runners', undefined, reqOpts).catch(() => ({ runners: [] as RunnerRecord[] })),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const updateFilter = (key: string, value: string): void => {
    const next = new URLSearchParams(ctx.query)
    if (value) next.set(key, value)
    else next.delete(key)
    const qs = next.toString()
    location.hash = qs ? `#/runs?${qs}` : '#/runs'
  }

  const cancelRun = async (run: TaskRunRecord): Promise<void> => {
    const ok = await confirmAction({
      title: t('取消运行'),
      text: tf('确定取消运行「{id}」？正在执行的节点将在下次心跳收到取消信号。', { id: run.id }),
      confirmLabel: t('确认取消'),
      danger: true,
    })
    if (!ok) return
    await api('POST', `/admin/api/runs/${encodeURIComponent(run.id)}/cancel`, { reason: 'admin_cancelled' })
    toast(t('已发送取消指令'))
    await ctx.refresh()
  }

  const statusOptions: Array<[string, string]> = [
    ['', t('全部状态')],
    ['queued', t('排队中')],
    ['leased', t('已分配')],
    ['running', t('执行中')],
    ['awaiting_approval', t('待审批')],
    ['awaiting_takeover', t('待人工接管')],
    ['succeeded', t('已完成')],
    ['failed', t('失败')],
    ['timed_out', t('超时')],
    ['cancelled', t('已取消')],
    ['handed_off', t('已转交虚拟桌面')],
  ]
  const jobOptions: Array<[string, string]> = [['', t('全部任务')], ...jobs.map((j): [string, string] => [j.id, j.name])]
  const runnerOptions: Array<[string, string]> = [['', t('全部节点')], ...runnerResp.runners.map((r): [string, string] => [r.id, r.name])]

  const toolbar = h('div', { class: 'toolbar' },
    select(statusOptions, statusFilter, (val) => updateFilter('status', val), t('筛选状态')),
    select(jobOptions, jobFilter, (val) => updateFilter('jobId', val), t('筛选任务')),
    select(runnerOptions, runnerFilter, (val) => updateFilter('runnerId', val), t('筛选节点')))

  const runsTable = table<TaskRunRecord>(
    [
      {
        label: t('运行 ID'),
        cell: (row) => h('a', { class: 'mono', href: `#/runs/${encodeURIComponent(row.id)}` }, row.id),
      },
      {
        label: t('任务 / 触发'),
        cell: (row) => h('div', {},
          h('div', { class: 'cell-title' }, row.jobName ?? t('手动运行')),
          h('div', { class: 'cell-sub' }, triggerKindLabel(row.trigger_kind))),
      },
      {
        label: t('执行身份'),
        cell: (row) => row.subjectAccountKind === 'human'
          ? h('div', { class: 'title-line' }, row.userName ?? row.user_id, badge(t('个人任务'), 'plain'))
          : (row.userName ?? row.user_id),
      },
      { label: t('运行节点'), cell: (row) => row.deviceName ?? row.runnerName ?? row.device_id ?? row.target_device_id ?? '—' },
      { label: t('状态'), cell: (row) => formatRunStatusBadge(row) },
      { label: t('开始时间'), className: 'num', cell: (row) => timeCell(row.started_at ?? row.queued_at) },
      { label: t('耗时'), cell: (row) => h('span', { class: 'num' }, formatDuration(row.started_at, row.finished_at)) },
      {
        label: t('策略拦截'),
        cell: (row) => row.denial_count > 0 ? badge(String(row.denial_count), 'bad') : h('span', { class: 'num' }, '0'),
      },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canCancel && ACTIVE_STATUSES.has(row.status) && !row.cancelled
          ? button(t('取消'), {
            kind: 'small danger-outline',
            onclick: (ev) => { void busy(ev.currentTarget as HTMLButtonElement, () => cancelRun(row)) },
          })
          : h('a', { class: 'btn small ghost', href: `#/runs/${encodeURIComponent(row.id)}` }, t('详情')),
      },
    ],
    runs,
    {
      onRow: (row) => { location.hash = `#/runs/${encodeURIComponent(row.id)}` },
      emptyState: empty({
        iconName: 'play',
        title: t('暂无运行记录'),
        text: statusFilter || jobFilter || runnerFilter
          ? t('当前筛选条件下没有匹配的记录')
          : t('在定时任务页触发任务或到达预定执行时间后，运行记录将显示在此处'),
        action: statusFilter || jobFilter || runnerFilter
          ? button(t('清空筛选'), { kind: 'small', onclick: () => { location.hash = '#/runs' } })
          : null,
      }),
    },
  )

  ctx.render([{ label: t('运行记录') }], [
    pageHead({
      title: t('运行记录'),
      actions: [button(t('刷新'), { iconName: 'refresh', onclick: () => { void ctx.refresh() } })],
    }),
    !canCancel ? readOnlyBanner(t('当前角色仅可只读查看运行记录、事件与输出文件')) : null,
    panel({ title: t('执行历史'), body: [toolbar, runsTable], flush: true }),
  ].filter(Boolean))
}

export async function renderDetail(ctx: ConsoleContext, runId: string): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canCancel = ctx.canManageSystem() || ctx.canManageSecurity()
  const isSecadmin = ctx.me.role === 'secadmin'
  const detail = await api<TaskRunDetailResponse>('GET', `/admin/api/runs/${encodeURIComponent(runId)}`, undefined, reqOpts)
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const { run, artifacts } = detail
  const isPrivateMemberRun = run.contentPrivate === true
  const runApprovals = Array.isArray(detail.approvals) ? detail.approvals : []
  let currentEvents: TaskRunEventRecord[] = detail.events
  let channelFilter = 'all'
  let loadSeq = 0
  const eventsHost = h('div')
  const filterHost = h('div')

  const drawEvents = (): void => {
    const node = table<TaskRunEventRecord>(
      [
        { label: t('通道'), cell: (e) => badge(eventChannelLabel(e.channel), e.channel === 'ops' ? 'warn' : 'plain') },
        { label: t('序号'), cell: (e) => h('span', { class: 'mono num' }, String(e.seq)) },
        { label: t('事件类型'), cell: (e) => h('span', { class: 'mono' }, e.event_type) },
        {
          label: t('级别'),
          cell: (e) => {
            const meta = eventSeverityMeta(e.severity)
            return badge(meta.label, meta.tone)
          },
        },
        { label: t('发生时间'), className: 'num', cell: (e) => timestamp(e.occurred_at) },
        { label: t('事件详情'), cell: (e) => h('pre', { class: 'code run-event-payload' }, JSON.stringify(e.payload ?? {}, null, 0)) },
      ],
      currentEvents,
      { emptyState: empty({ iconName: 'history', title: t('暂无事件记录') }) },
    )
    if (node instanceof Node) eventsHost.replaceChildren(node)
  }

  const loadChannelEvents = async (channel: string): Promise<void> => {
    const mySeq = ++loadSeq
    const query = channel === 'all' ? '' : `?channel=${encodeURIComponent(channel)}`
    try {
      const next = await api<TaskRunDetailResponse>('GET', `/admin/api/runs/${encodeURIComponent(runId)}${query}`, undefined, reqOpts)
      if (mySeq !== loadSeq || ctx.signal?.aborted) return
      currentEvents = next.events
      drawEvents()
    } catch (error) {
      if (mySeq !== loadSeq || ctx.signal?.aborted) return
      toast(errorMessage(error), 'bad')
    }
  }

  const drawFilter = (restoreFocus = false): void => {
    filterHost.replaceChildren(segmentedControl(
      [
        { id: 'all', label: t('全部') },
        { id: 'ledger', label: t('任务日志') },
        { id: 'ops', label: t('系统事件') },
      ],
      channelFilter,
      {
        small: true,
        ariaLabel: t('事件通道'),
        onchange: (val) => {
          channelFilter = val
          drawFilter(true)
          void loadChannelEvents(val)
        },
      },
    ))
    if (restoreFocus) {
      const activeBtn = filterHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')
      activeBtn?.focus()
    }
  }
  if (!isPrivateMemberRun) {
    drawFilter(false)
    drawEvents()
  }

  const downloadArtifact = async (art: TaskRunArtifactRecord, btn: HTMLButtonElement): Promise<void> => {
    const fileName = art.rel_path.split('/').at(-1) || art.id
    await guardDownload(btn, async () => {
      await busy(btn, async () => {
        try {
          await verifiedDownload(art.downloadUrl, fileName)
        } catch (error) {
          if (!isApiError(error) || error.status !== 401) throw error
        }
      })
    })
  }

  const cancelRun = async (): Promise<void> => {
    const ok = await confirmAction({
      title: t('取消运行'),
      text: tf('确定取消运行「{id}」？', { id: run.id }),
      confirmLabel: t('确认取消'),
      danger: true,
    })
    if (!ok) return
    await api('POST', `/admin/api/runs/${encodeURIComponent(run.id)}/cancel`, { reason: 'admin_cancelled' })
    toast(t('已发送取消指令'))
    await ctx.refresh()
  }

  const parentRunId = run.parentRunId ?? run.parent_run_id ?? null
  const handedOffToRunId = run.handedOffToRunId ?? run.handed_off_to_run_id ?? null

  const summaryPanel = panel({
    title: t('运行摘要'),
    body: h('dl', { class: 'props' },
      h('dt', {}, t('状态')), h('dd', {}, formatRunStatusBadge(run)),
      h('dt', {}, t('所属任务')), h('dd', {}, run.jobName ?? t('手动运行')),
      h('dt', {}, t('触发方式')), h('dd', {}, triggerKindLabel(run.trigger_kind)),
      h('dt', {}, t('执行身份')), h('dd', {}, run.userName ?? run.user_id),
      h('dt', {}, t('运行节点')), h('dd', {}, run.deviceName ?? run.runnerName ?? run.device_id ?? run.target_device_id ?? '—'),
      h('dt', {}, t('会话 ID')), h('dd', { class: 'mono' }, run.dsh_session_id ?? '—'),
      ...(parentRunId !== null
        ? [h('dt', {}, t('原任务')), h('dd', {}, h('a', { class: 'mono', href: `#/runs/${encodeURIComponent(parentRunId)}` }, parentRunId))]
        : []),
      ...(handedOffToRunId !== null
        ? [h('dt', {}, t('续跑任务')), h('dd', {}, h('a', { class: 'mono', href: `#/runs/${encodeURIComponent(handedOffToRunId)}` }, handedOffToRunId))]
        : []),
      h('dt', {}, t('退出码 / 信号')), h('dd', { class: 'mono' }, `${run.exit_code ?? '—'} / ${run.exit_signal ?? '—'}`),
      h('dt', {}, t('超时 / 取消')), h('dd', {}, `${run.timedOut ? t('是') : t('否')} / ${run.cancelled ? t('是') : t('否')}`),
      h('dt', {}, t('结束原因')), h('dd', {}, finalReasonLabel(run.final_reason)),
      h('dt', {}, t('错误摘要')), h('dd', {}, isPrivateMemberRun ? t('按隐私策略隐藏') : (run.error_summary ?? '—'))),
  })

  const kpis = h('div', { class: 'kpis' },
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('输入 Token')), h('div', { class: 'kpi-value num' }, full(run.input_tokens))),
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('缓存读取 Token')), h('div', { class: 'kpi-value num' }, full(run.cache_read_tokens))),
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('输出 Token')), h('div', { class: 'kpi-value num' }, full(run.output_tokens))),
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('策略拦截')), h('div', { class: 'kpi-value num' }, full(run.denial_count))))

  const artifactsTable = table<TaskRunArtifactRecord>(
    [
      { label: t('相对路径'), cell: (a) => h('span', { class: 'mono' }, a.rel_path) },
      { label: t('摘要'), cell: (a) => h('span', { class: 'mono' }, a.sha256.slice(0, 12)) },
      { label: t('大小'), cell: (a) => h('span', { class: 'num' }, formatBytes(a.sizeBytes)) },
      { label: t('归档状态'), cell: (a) => a.kb_document_id ? badge(t('已归档'), 'ok') : badge(t('未归档'), 'plain') },
      {
        label: t('操作'),
        className: 'right',
        cell: (a) => isSecadmin
          ? h('span', { class: 'cell-sub' }, t('按三员隔离不可下载'))
          : button(t('下载'), {
            kind: 'small',
            iconName: 'download',
            onclick: (ev) => { void downloadArtifact(a, ev.currentTarget as HTMLButtonElement) },
          }),
      },
    ],
    artifacts,
    { emptyState: empty({ iconName: 'file', title: t('暂无输出文件') }) },
  )

  const approvalsTable = table<ConsoleApprovalRecord>(
    [
      { label: t('类型'), cell: (a) => badge(approvalKindLabel(a.kind), a.kind === 'desktop_takeover' ? 'warn' : 'plain') },
      { label: t('工具 / 原因'), cell: (a) => h('div', {}, a.toolName ? h('div', { class: 'mono' }, a.toolName) : null, h('div', { class: 'cell-sub' }, a.reason)) },
      { label: t('状态'), cell: (a) => { const m = approvalStatusMeta(a.status); return badge(m.label, m.tone) } },
      { label: t('发起时间'), cell: (a) => timestamp(a.createdAt) },
    ],
    runApprovals,
    { emptyState: empty({ iconName: 'shield', title: t('暂无关联审批记录') }) },
  )

  ctx.render(
    [{ label: t('运行记录'), href: '#/runs' }, { label: run.id }],
    [
      pageHead({
        title: run.id,
        badges: [formatRunStatusBadge(run)],
        actions: canCancel && ACTIVE_STATUSES.has(run.status) && !run.cancelled
          ? [button(t('取消运行'), { kind: 'danger-outline', onclick: (ev) => { void busy(ev.currentTarget as HTMLButtonElement, cancelRun) } })]
          : [],
      }),
      kpis,
      isPrivateMemberRun
        ? callout('info', t('该记录为员工个人任务：按隐私隔离策略，控制台仅展示状态、资源消耗与合规拦截元数据，任务指令、执行事件与输出文件仅对所属成员本人在工作台开放。'))
        : null,
      summaryPanel,
      ...(runApprovals.length > 0 ? [panel({ title: t('关联审批与接管'), body: approvalsTable, flush: true })] : []),
      isPrivateMemberRun
        ? panel({
          title: t('输出文件'),
          body: empty({
            iconName: 'shield',
            title: t('内容已按隐私策略隐藏'),
            text: typeof detail.artifactCount === 'number' && detail.artifactCount > 0
              ? tf('该个人任务共生成 {n} 个输出文件，仅所属成员本人可在工作台下载', { n: detail.artifactCount })
              : t('员工个人任务的输出文件仅对所属成员本人开放'),
          }),
          flush: true,
        })
        : panel({ title: t('输出文件'), body: artifactsTable, flush: true }),
      isPrivateMemberRun
        ? panel({
          title: t('运行事件'),
          body: empty({
            iconName: 'shield',
            title: t('内容已按隐私策略隐藏'),
            text: t('员工个人任务的执行日志与事件仅对所属成员本人开放'),
          }),
          flush: true,
        })
        : panel({ title: t('运行事件'), actions: [filterHost], body: eventsHost, flush: true }),
    ].filter(Boolean),
  )
}
