import {
  api, approvalKindLabel, approvalStatusMeta, errorMessage, eventChannelLabel, eventSeverityMeta, guardDownload, isApiError, queueDiagnosticMeta, runStatusMeta, triggerKindLabel, verifiedDownload,
} from './api.ts'
import { full } from './format.ts'
import { t, tf } from './i18n.ts'
import {
  automationNavTabs, badge, busy, button, callout, confirmAction, empty, h, hasOpenDialog, pageHead, panel, pill, readOnlyBanner, segmentedControl, select, table, timeCell, timestamp, toast,
} from './ui.ts'
import type {
  ConsoleApprovalRecord,
  ConsoleContext,
  RunnerRecord,
  ScheduledJobRecord,
  TaskRunArtifactRecord,
  TaskRunDetailResponse,
  TaskRunEventRecord,
  TaskRunEventsMeta,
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
    case 'host_session_corrupt': return t('历史会话日志损坏')
    case 'host_session_not_found': return t('历史会话不存在')
    default: return reason
  }
}

const CONSOLE_TIMELINE_NOISE_TYPES = new Set([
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

function asObj(val: unknown): Record<string, unknown> | undefined {
  if (val === null || val === undefined || typeof val !== 'object' || Array.isArray(val)) return undefined
  return val as Record<string, unknown>
}

function compactText(text: string, maxChars = 160): string {
  const first = text.replace(/\r\n/gu, '\n').trim().split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''
  if (first.length <= maxChars) return first
  return `${first.slice(0, maxChars - 1)}…`
}

function extractBlocksText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const rec = asObj(item)
    if (rec?.['type'] === 'text' && typeof rec['text'] === 'string' && rec['text'].trim() !== '') {
      parts.push(rec['text'])
    }
  }
  return parts.join('\n').trim()
}

function eventFriendlyTitle(eventType: string): string {
  const key = eventType.trim().toLowerCase()
  switch (key) {
    case 'tool/call':
    case 'tool_call':
    case 'tool/ptc-dispatch-start':
      return t('工具调用')
    case 'tool/result':
    case 'tool_result':
    case 'tool/ptc-dispatch':
      return t('工具返回结果')
    case 'assistant/message':
      return t('助手回复')
    case 'job/registered':
      return t('后台任务启动')
    case 'job/settled':
      return t('后台任务结束')
    case 'deliverables/presented':
      return t('产出交付物')
    case 'schedule/change':
      return t('定时任务变更')
    case 'todo/write':
      return t('更新执行清单')
    case 'compaction/summary':
      return t('上下文压缩')
    case 'llm/retry':
    case 'llm/retry-started':
      return t('模型请求重试')
    case 'step/start':
      return t('步骤开始')
    case 'step/end':
      return t('步骤结束')
    case 'turn/start':
      return t('回合开始')
    case 'turn/end':
      return t('回合结束')
    case 'session.created':
      return t('创建会话')
    case 'command/run':
    case 'command/done':
      return t('快捷命令')
    default:
      break
  }
  if (key.includes('denied') || key.includes('blocked')) return t('策略拦截')
  if (key.includes('approval') || key.includes('takeover')) return t('审批与接管')
  if (key.includes('deliverable') || key.includes('artifact') || key.includes('present')) return t('产出交付物')
  if (key.includes('tool')) return t('工具调用')
  if (key.includes('error') || key.includes('fail')) return t('执行异常')
  if (key.includes('complete') || key.includes('finish')) return t('任务结束')
  if (key.includes('lease') || key === 'started' || key === 'run.started') return t('任务启动')
  return eventType
}

function summarizeEventPayload(eventType: string, payload: unknown): string {
  const rec = asObj(payload)
  if (rec === undefined) return ''
  if (rec['_truncated'] === true && typeof rec['preview'] === 'string' && rec['preview'].trim() !== '') {
    return compactText(rec['preview'], 120)
  }
  const key = eventType.trim().toLowerCase()

  if (key === 'tool/call' || key === 'tool_call' || key === 'tool/ptc-dispatch-start') {
    const toolName = typeof rec['name'] === 'string'
      ? rec['name']
      : typeof rec['toolName'] === 'string'
        ? rec['toolName']
        : typeof rec['tool'] === 'string'
          ? rec['tool']
          : ''
    let argHint = ''
    const rawArgs = rec['arguments']
    let argsObj = asObj(rawArgs)
    if (argsObj === undefined && typeof rawArgs === 'string' && rawArgs.trim() !== '') {
      try {
        argsObj = asObj(JSON.parse(rawArgs))
      } catch (_badToolArgs) {
        // Non-JSON tool arguments fall back to raw string snippet.
        argHint = compactText(rawArgs, 120)
      }
    }
    if (argsObj !== undefined) {
      for (const k of ['query', 'url', 'command', 'cmd', 'path', 'file_path', 'filePath', 'description', 'name', 'prompt', 'action']) {
        const v = argsObj[k]
        if (typeof v === 'string' && v.trim() !== '') {
          argHint = compactText(v, 120)
          break
        }
      }
    }
    return [toolName !== '' ? `${t('工具')}: ${toolName}` : '', argHint].filter(Boolean).join(' · ')
  }

  if (key === 'tool/result' || key === 'tool_result' || key === 'tool/ptc-dispatch') {
    const msg = asObj(rec['message'])
    const errObj = asObj(rec['error'])
    const errReason = typeof errObj?.['reason'] === 'string' && errObj['reason'].trim() !== ''
      ? compactText(errObj['reason'])
      : typeof errObj?.['message'] === 'string' && errObj['message'].trim() !== ''
        ? compactText(errObj['message'])
        : ''
    const contentText = extractBlocksText(msg?.['content'] ?? rec['content'])
    const snippet = contentText !== '' ? compactText(contentText) : ''
    return [errReason, snippet].filter(Boolean).join(' · ')
  }

  if (key === 'assistant/message') {
    const msg = asObj(rec['message'])
    const text = extractBlocksText(msg?.['content'])
    return text !== '' ? compactText(text) : ''
  }

  if (key === 'deliverables/presented') {
    const files = Array.isArray(rec['files']) ? rec['files'] : []
    const paths = files
      .map((f) => {
        const fObj = asObj(f)
        return typeof fObj?.['path'] === 'string' ? fObj['path'].trim() : ''
      })
      .filter(Boolean)
    if (paths.length > 0) return `${t('文件')}: ${compactText(paths.join('、'))}`
  }

  if (key === 'job/registered' || key === 'job/settled') {
    const label = typeof rec['label'] === 'string' ? compactText(rec['label'], 100) : ''
    const status = typeof rec['status'] === 'string' ? rec['status'] : ''
    const detail = typeof rec['detail'] === 'string' ? compactText(rec['detail'], 100) : ''
    return [label, status, detail].filter(Boolean).join(' · ')
  }

  if (key === 'turn/end') {
    const reasonObj = asObj(rec['reason'])
    const kind = typeof reasonObj?.['kind'] === 'string' ? reasonObj['kind'] : ''
    const errObj = asObj(reasonObj?.['error'])
    const errMsg = typeof errObj?.['message'] === 'string' ? compactText(errObj['message']) : ''
    return [kind, errMsg].filter(Boolean).join(' · ')
  }

  if (key === 'todo/write') {
    const todos = Array.isArray(rec['todos']) ? rec['todos'] : []
    if (todos.length > 0) {
      const done = todos.filter((item) => {
        const st = asObj(item)?.['status']
        return st === 'completed' || st === 'done'
      }).length
      return tf('已完成 {done}/{total} 项', { done, total: todos.length })
    }
  }

  const parts: string[] = []
  const pick = (keys: readonly string[], prefix?: string): void => {
    for (const k of keys) {
      const val = rec[k]
      if (typeof val === 'string' && val.trim() !== '') {
        const text = compactText(val)
        parts.push(prefix ? `${prefix}: ${text}` : text)
        return
      }
    }
  }
  pick(['toolName', 'tool', 'name'], t('工具'))
  pick(['rule', 'ruleId', 'policy'], t('规则'))
  pick(['relPath', 'path', 'file'], t('文件'))
  pick(['reason', 'message', 'error', 'summary', 'outcome'])
  return parts.join(' · ')
}

function filterConsoleTimelineEvents(
  events: readonly TaskRunEventRecord[],
  resolvePayload?: (e: TaskRunEventRecord) => { payload: unknown; truncated: boolean },
): {
  visible: TaskRunEventRecord[]
  hiddenCount: number
} {
  const resolveOne = resolvePayload ?? ((e: TaskRunEventRecord) => ({ payload: e.payload, truncated: e.payloadTruncated === true }))
  const toolCallIds = new Set<string>()
  for (const e of events) {
    if (e.event_type === 'tool/call' || e.event_type === 'tool_call') {
      const cid = asObj(resolveOne(e).payload)?.['callId']
      if (typeof cid === 'string' && cid !== '') toolCallIds.add(cid)
    }
  }
  const visible: TaskRunEventRecord[] = []
  let hiddenCount = 0
  for (const e of events) {
    const type = e.event_type
    const resolved = resolveOne(e)
    const rec = asObj(resolved.payload)
    const isTruncated = resolved.truncated || rec?.['_truncated'] === true
    if (CONSOLE_TIMELINE_NOISE_TYPES.has(type)) {
      hiddenCount += 1
      continue
    }
    if (type === 'turn/end') {
      if (!isTruncated) {
        const kind = asObj(rec?.['reason'])?.['kind']
        if (kind === undefined || kind === 'completed') {
          hiddenCount += 1
          continue
        }
      }
    }
    if (type === 'assistant/message') {
      if (!isTruncated) {
        const text = extractBlocksText(asObj(rec?.['message'])?.['content'])
        if (text === '') {
          hiddenCount += 1
          continue
        }
      }
    }
    if (type === 'job/registered' || type === 'job/settled') {
      if (!isTruncated) {
        const tc = asObj(rec?.['toolCall'])
        const callId = typeof tc?.['callId'] === 'string' ? tc['callId'] : ''
        const rootCallId = typeof tc?.['rootCallId'] === 'string' ? tc['rootCallId'] : ''
        if ((callId !== '' && toolCallIds.has(callId)) || (rootCallId !== '' && toolCallIds.has(rootCallId))) {
          hiddenCount += 1
          continue
        }
      }
    }
    visible.push(e)
  }
  if (visible.length === 0 && events.length > 0) {
    return { visible: [...events], hiddenCount: 0 }
  }
  return { visible, hiddenCount }
}

function encodeRunEventCursorClient(ev: TaskRunEventRecord): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ t: Number(ev.occurred_at), s: Number(ev.seq), i: ev.id }))
  let bin = ''
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '')
}

function isEditableElementFocused(): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return false
  return active.tagName === 'INPUT' || active.tagName === 'SELECT' || active.tagName === 'TEXTAREA' || active.isContentEditable
}

function startIncrementalPoll(
  ctx: ConsoleContext,
  intervalMs: number,
  tick: () => Promise<boolean>,
  shouldPause?: () => boolean,
): void {
  let inFlight = false
  let stopped = false
  const stop = (): void => {
    stopped = true
    clearInterval(timer)
    ctx.signal?.removeEventListener('abort', stop)
  }
  const timer = setInterval(() => {
    if (stopped || inFlight) return
    if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) {
      stop()
      return
    }
    if (document.visibilityState === 'hidden' || hasOpenDialog() || isEditableElementFocused() || shouldPause?.() === true) return
    inFlight = true
    void tick()
      .then((keepGoing) => {
        if (!keepGoing) stop()
      }, () => {
        // Ignore transient poll error; next tick retries.
      })
      .finally(() => {
        inFlight = false
      })
  }, intervalMs)
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', stop, { once: true })
  }
}

export async function renderList(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canCancel = ctx.canManageSystem() || ctx.canManageSecurity()
  const statusFilter = ctx.query.get('status') ?? ''
  const jobFilter = ctx.query.get('jobId') ?? ''
  const runnerFilter = ctx.query.get('runnerId') ?? ''
  const onlyDenied = ctx.query.get('denied') === '1'

  const buildRunParams = (cursor: string | null): URLSearchParams => {
    const p = new URLSearchParams()
    if (statusFilter) p.set('status', statusFilter)
    if (jobFilter) p.set('jobId', jobFilter)
    if (runnerFilter) p.set('runnerId', runnerFilter)
    if (onlyDenied) p.set('deniedOnly', '1')
    p.set('limit', '100')
    p.set('paginated', '1')
    if (cursor !== null && cursor !== '') p.set('cursor', cursor)
    return p
  }

  interface RunsPageResponse {
    runs: TaskRunRecord[]
    hasMore?: boolean
    nextCursor?: string | null
  }

  const [initialRunsResp, jobs, runnerResp] = await Promise.all([
    api<RunsPageResponse | TaskRunRecord[]>('GET', `/admin/api/runs?${buildRunParams(null).toString()}`, undefined, reqOpts),
    api<ScheduledJobRecord[]>('GET', '/admin/api/schedules', undefined, reqOpts).catch(() => [] as ScheduledJobRecord[]),
    api<{ runners: RunnerRecord[] }>('GET', '/admin/api/runners', undefined, reqOpts).catch(() => ({ runners: [] as RunnerRecord[] })),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const unpackRunsResp = (res: RunsPageResponse | TaskRunRecord[]): { runs: TaskRunRecord[]; hasMore: boolean; nextCursor: string | null } => {
    if (Array.isArray(res)) return { runs: res, hasMore: false, nextCursor: null }
    return {
      runs: Array.isArray(res.runs) ? res.runs : [],
      hasMore: res.hasMore === true,
      nextCursor: typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null,
    }
  }
  const initialPage = unpackRunsResp(initialRunsResp)
  const initialRuns = initialPage.runs
  const cursorStack: Array<string | null> = [null]
  let pageIndex = 0
  let currentHasMore = initialPage.hasMore
  let currentNextCursor = initialPage.nextCursor
  let pageLoading = false

  const updateFilter = (key: string, value: string): void => {
    const next = new URLSearchParams(ctx.query)
    if (value) next.set(key, value)
    else next.delete(key)
    const qs = next.toString()
    location.hash = qs ? `#/runs?${qs}` : '#/runs'
  }

  let pendingActions = 0

  const cancelRun = async (run: TaskRunRecord): Promise<void> => {
    const ok = await confirmAction({
      title: t('取消运行'),
      text: tf('确定取消运行「{id}」？正在执行的节点将在下次心跳收到取消信号。', { id: run.id }),
      confirmLabel: t('确认取消'),
      danger: true,
    })
    if (!ok) return
    pendingActions += 1
    try {
      await api('POST', `/admin/api/runs/${encodeURIComponent(run.id)}/cancel`, { reason: 'admin_cancelled' })
      toast(t('已发送取消指令'))
      await ctx.refresh()
    } finally {
      pendingActions = Math.max(0, pendingActions - 1)
    }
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
    select(runnerOptions, runnerFilter, (val) => updateFilter('runnerId', val), t('筛选节点')),
    pill(t('仅看策略拦截'), {
      active: onlyDenied,
      onclick: () => updateFilter('denied', onlyDenied ? '' : '1'),
    }))

  const tableHost = h('div')
  const pagerHost = h('div', { class: 'title-line' })
  const autoRefreshBadge = badge(t('自动刷新中'), 'accent')

  const drawRunsTable = (runs: TaskRunRecord[]): boolean => {
    const visibleRuns = onlyDenied ? runs.filter((r) => r.denial_count > 0) : runs
    const hasActive = visibleRuns.some((r) => ACTIVE_STATUSES.has(r.status))
    autoRefreshBadge.classList.toggle('hidden', !hasActive)
    const node = table<TaskRunRecord>(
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
        {
          label: t('状态'),
          cell: (row) => {
            const diag = row.status === 'queued' && !row.cancelled ? row.queueDiagnostic : null
            if (!diag || diag.code === 'ready') return formatRunStatusBadge(row)
            const meta = queueDiagnosticMeta(diag)
            return h('div', { class: 'title-line' },
              formatRunStatusBadge(row),
              h('span', { class: 'badge ' + meta.tone, 'data-tooltip': meta.detail }, meta.shortLabel))
          },
        },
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
              onclick: (ev) => {
                ev.stopPropagation()
                void busy(ev.currentTarget as HTMLButtonElement, () => cancelRun(row))
              },
            })
            : h('a', { class: 'btn small ghost', href: `#/runs/${encodeURIComponent(row.id)}`, onclick: (ev: MouseEvent) => { ev.stopPropagation() } }, t('详情')),
        },
      ],
      visibleRuns,
      {
        onRow: (row) => { location.hash = `#/runs/${encodeURIComponent(row.id)}` },
        emptyState: empty({
          iconName: 'play',
          title: t('暂无运行记录'),
          text: statusFilter || jobFilter || runnerFilter || onlyDenied
            ? t('当前筛选条件下没有匹配的记录')
            : t('在定时任务页触发任务或到达预定执行时间后，运行记录将显示在此处'),
          action: statusFilter || jobFilter || runnerFilter || onlyDenied
            ? button(t('清空筛选'), { kind: 'small', onclick: () => { location.hash = '#/runs' } })
            : null,
        }),
      },
    )
    if (node instanceof Node) tableHost.replaceChildren(node)
    return hasActive
  }

  const loadRunsPage = async (targetIndex: number): Promise<void> => {
    if (pageLoading || targetIndex < 0 || targetIndex >= cursorStack.length) return
    pageLoading = true
    drawPager()
    try {
      const targetCursor = cursorStack[targetIndex] ?? null
      const res = await api<RunsPageResponse | TaskRunRecord[]>('GET', `/admin/api/runs?${buildRunParams(targetCursor).toString()}`, undefined, reqOpts)
      if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return
      const page = unpackRunsResp(res)
      pageIndex = targetIndex
      currentHasMore = page.hasMore
      currentNextCursor = page.nextCursor
      drawRunsTable(page.runs)
    } catch (error) {
      toast(errorMessage(error), 'bad')
    } finally {
      pageLoading = false
      drawPager()
    }
  }

  const drawPager = (): void => {
    const showPager = pageIndex > 0 || currentHasMore
    pagerHost.classList.toggle('hidden', !showPager)
    if (!showPager) {
      pagerHost.replaceChildren()
      return
    }
    pagerHost.replaceChildren(
      button(t('上一页'), {
        kind: 'small',
        disabled: pageLoading || pageIndex <= 0,
        onclick: () => { void loadRunsPage(pageIndex - 1) },
      }),
      h('span', { class: 'cell-sub num' }, tf('第 {page} 页', { page: pageIndex + 1 })),
      button(t('下一页'), {
        kind: 'small',
        disabled: pageLoading || !currentHasMore || currentNextCursor === null,
        onclick: () => {
          if (currentNextCursor === null) return
          cursorStack.splice(pageIndex + 1, cursorStack.length - (pageIndex + 1), currentNextCursor)
          void loadRunsPage(pageIndex + 1)
        },
      }),
    )
  }

  const initialHasActive = drawRunsTable(initialRuns)
  drawPager()
  if (initialHasActive || currentHasMore) {
    startIncrementalPoll(ctx, 4_000, async () => {
      const activeCursor = cursorStack[pageIndex] ?? null
      const latestResp = await api<RunsPageResponse | TaskRunRecord[]>('GET', `/admin/api/runs?${buildRunParams(activeCursor).toString()}`, undefined, reqOpts)
      if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return false
      if (pendingActions > 0 || pageLoading || (cursorStack[pageIndex] ?? null) !== activeCursor) return true
      const page = unpackRunsResp(latestResp)
      currentHasMore = page.hasMore
      currentNextCursor = page.nextCursor
      drawPager()
      const pageHasActive = drawRunsTable(page.runs)
      const keepPolling = pageHasActive || pageIndex > 0
      autoRefreshBadge.classList.toggle('hidden', !keepPolling)
      return keepPolling
    }, () => pendingActions > 0 || pageLoading)
  }

  ctx.render([{ label: t('任务与审批') }], [
    pageHead({
      title: t('任务与审批'),
      badges: [autoRefreshBadge],
      actions: [button(t('刷新'), { iconName: 'refresh', onclick: () => { void ctx.refresh() } })],
    }),
    automationNavTabs('runs', ctx.counts),
    !canCancel ? readOnlyBanner(t('当前角色仅可只读查看运行记录、事件与输出文件')) : null,
    panel({ title: t('执行历史'), body: [toolbar, tableHost], foot: pagerHost, flush: true }),
  ].filter(Boolean))
}

export async function renderDetail(ctx: ConsoleContext, runId: string): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canCancel = ctx.canManageSystem() || ctx.canManageSecurity()
  const isSecadmin = ctx.me.role === 'secadmin'
  const initialDetail = await api<TaskRunDetailResponse>('GET', `/admin/api/runs/${encodeURIComponent(runId)}`, undefined, reqOpts)
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  let currentRun = initialDetail.run
  let currentArtifacts = initialDetail.artifacts
  let currentApprovals: ConsoleApprovalRecord[] = Array.isArray(initialDetail.approvals) ? initialDetail.approvals : []
  let currentEvents: TaskRunEventRecord[] = initialDetail.events
  let currentEventsMeta: TaskRunEventsMeta | null = initialDetail.eventsMeta ?? null
  const isPrivateMemberRun = currentRun.contentPrivate === true
  let channelFilter = 'all'
  let eventOrder: 'asc' | 'desc' = initialDetail.eventsMeta?.order ?? 'asc'
  let eventViewMode: 'timeline' | 'table' = 'timeline'
  let loadSeq = 0
  let pendingActions = 0
  let extraPagesLoaded = false
  let loadingMoreEvents = false
  const openEventIds = new Set<string>()
  const loadedFullPayloads = new Map<string, unknown>()
  const loadingFullPayloadIds = new Set<string>()

  const headStatusHost = h('span')
  const autoRefreshBadge = badge(t('自动刷新中'), 'accent')
  const cancelBtnHost = h('span')
  const kpisHost = h('div')
  const queueDiagHost = h('div')
  const summaryHost = h('div')
  const approvalsPanelHost = h('div')
  const artifactsHost = h('div')
  const eventsHost = h('div')
  const eventsFootHost = h('div', { class: 'title-line' })
  const filterHost = h('div', { class: 'title-line' })

  const downloadArtifact = async (art: TaskRunArtifactRecord, btn: HTMLButtonElement): Promise<void> => {
    const fileName = art.rel_path.split('/').at(-1) || art.id
    await guardDownload(btn, async () => {
      pendingActions += 1
      try {
        await busy(btn, async () => {
          try {
            await verifiedDownload(art.downloadUrl, fileName)
          } catch (error) {
            if (!isApiError(error) || error.status !== 401) throw error
          }
        })
      } finally {
        pendingActions = Math.max(0, pendingActions - 1)
      }
    })
  }

  const cancelRun = async (): Promise<void> => {
    const ok = await confirmAction({
      title: t('取消运行'),
      text: tf('确定取消运行「{id}」？', { id: currentRun.id }),
      confirmLabel: t('确认取消'),
      danger: true,
    })
    if (!ok) return
    pendingActions += 1
    try {
      await api('POST', `/admin/api/runs/${encodeURIComponent(currentRun.id)}/cancel`, { reason: 'admin_cancelled' })
      toast(t('已发送取消指令'))
      await ctx.refresh()
    } finally {
      pendingActions = Math.max(0, pendingActions - 1)
    }
  }

  const loadFullEventPayload = async (eventId: string, btn: HTMLButtonElement): Promise<void> => {
    if (loadingFullPayloadIds.has(eventId)) return
    loadingFullPayloadIds.add(eventId)
    await busy(btn, async () => {
      try {
        const res = await api<{ event?: TaskRunEventRecord; payload?: unknown }>(
          'GET',
          `/admin/api/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}`,
          undefined,
          reqOpts,
        )
        if (ctx.signal?.aborted) return
        const fullPayload = res.event !== undefined ? res.event.payload : res.payload
        loadedFullPayloads.set(eventId, fullPayload ?? {})
        openEventIds.add(eventId)
        drawEvents()
      } catch (error) {
        toast(errorMessage(error), 'bad')
      } finally {
        loadingFullPayloadIds.delete(eventId)
      }
    })
  }

  const loadMoreEvents = async (): Promise<void> => {
    if (loadingMoreEvents || !currentEventsMeta?.hasMore || !currentEventsMeta.nextCursor) return
    loadingMoreEvents = true
    drawEventsFoot()
    const mySeq = ++loadSeq
    const params = new URLSearchParams()
    params.set('order', eventOrder)
    params.set('cursor', currentEventsMeta.nextCursor)
    params.set('limit', '200')
    if (channelFilter !== 'all') params.set('channel', channelFilter)
    try {
      const res = await api<{ events: TaskRunEventRecord[]; eventsMeta?: TaskRunEventsMeta }>(
        'GET',
        `/admin/api/runs/${encodeURIComponent(runId)}/events?${params.toString()}`,
        undefined,
        reqOpts,
      )
      if (mySeq !== loadSeq || ctx.signal?.aborted) return
      const existingIds = new Set(currentEvents.map((ev) => ev.id))
      const appended = (Array.isArray(res.events) ? res.events : []).filter((ev) => !existingIds.has(ev.id))
      currentEvents = [...currentEvents, ...appended]
      if (res.eventsMeta !== undefined) {
        currentEventsMeta = res.eventsMeta
      } else {
        currentEventsMeta = {
          order: eventOrder,
          returnedCount: appended.length,
          totalCount: currentEvents.length,
          hasMore: false,
          nextCursor: null,
          truncatedByBytes: false,
        }
      }
      extraPagesLoaded = true
      drawEvents()
    } catch (error) {
      if (mySeq === loadSeq && !ctx.signal?.aborted) toast(errorMessage(error), 'bad')
    } finally {
      loadingMoreEvents = false
      drawEventsFoot()
    }
  }

  const drawEventsFoot = (): void => {
    if (isPrivateMemberRun || (currentEvents.length === 0 && !currentEventsMeta?.hasMore)) {
      eventsFootHost.classList.add('hidden')
      eventsFootHost.replaceChildren()
      return
    }
    const total = currentEventsMeta?.totalCount ?? currentEvents.length
    const hasMore = currentEventsMeta?.hasMore === true && currentEventsMeta.nextCursor !== null
    const showFoot = hasMore || total > currentEvents.length || currentEventsMeta?.truncatedByBytes === true
    eventsFootHost.classList.toggle('hidden', !showFoot)
    if (!showFoot) {
      eventsFootHost.replaceChildren()
      return
    }
    const statusText = total > 0
      ? tf('已展示 {shown} / {total} 条事件', { shown: currentEvents.length, total })
      : tf('已展示 {shown} 条事件', { shown: currentEvents.length })
    const footNodes: Node[] = [h('span', { class: 'cell-sub num' }, statusText)]
    if (currentEventsMeta?.truncatedByBytes === true) {
      footNodes.push(badge(t('当前响应受体积上限裁剪，可继续分页加载'), 'warn'))
    }
    if (hasMore) {
      footNodes.push(button(t('加载更多事件'), {
        kind: 'small',
        disabled: loadingMoreEvents,
        onclick: () => { void loadMoreEvents() },
      }))
    }
    eventsFootHost.replaceChildren(...footNodes)
  }

  const resolveEventPayload = (e: TaskRunEventRecord): { payload: unknown; truncated: boolean } => {
    if (loadedFullPayloads.has(e.id)) {
      return { payload: loadedFullPayloads.get(e.id), truncated: false }
    }
    return { payload: e.payload, truncated: e.payloadTruncated === true }
  }

  const drawEvents = (): void => {
    drawEventsFoot()
    if (eventViewMode === 'timeline') {
      if (currentEvents.length === 0) {
        eventsHost.replaceChildren(empty({ iconName: 'history', title: t('暂无事件记录') }))
        return
      }
      const { visible, hiddenCount } = filterConsoleTimelineEvents(currentEvents, resolveEventPayload)
      eventsHost.replaceChildren(h('div', { class: 'run-timeline' }, [
        ...visible.map((e) => {
          const sev = eventSeverityMeta(e.severity)
          const resolved = resolveEventPayload(e)
          const summaryText = summarizeEventPayload(e.event_type, resolved.payload)
          const rawJson = JSON.stringify(resolved.payload ?? {}, null, 2)
          const loadFullBtn = resolved.truncated
            ? button(t('加载完整载荷'), {
              kind: 'small',
              onclick: (ev) => { void loadFullEventPayload(e.id, ev.currentTarget as HTMLButtonElement) },
            })
            : null
          const detailsEl = rawJson !== '{}' || resolved.truncated
            ? h('details', {
              class: 'approval-raw',
              ...(openEventIds.has(e.id) ? { open: '' } : {}),
              ontoggle: (ev: Event) => {
                const target = ev.currentTarget as HTMLDetailsElement
                if (target.open) openEventIds.add(e.id)
                else openEventIds.delete(e.id)
              },
            },
            h('summary', {}, t('原始载荷')),
            loadFullBtn ? h('div', { class: 'row-actions' }, loadFullBtn) : null,
            h('pre', { class: 'code run-event-payload' }, rawJson))
            : null
          const friendly = eventFriendlyTitle(e.event_type)
          return h('div', { class: 'run-timeline-item' },
            h('div', { class: 'run-timeline-head' },
              h('div', { class: 'title-line' },
                badge(eventChannelLabel(e.channel), e.channel === 'ops' ? 'warn' : 'plain'),
                e.severity !== 'info' ? badge(sev.label, sev.tone) : null,
                resolved.truncated ? badge(t('载荷已截断'), 'warn') : null,
                h('span', { class: 'cell-title' }, friendly),
                friendly !== e.event_type ? h('span', { class: 'cell-sub mono' }, e.event_type) : null),
              h('div', { class: 'cell-sub num' }, `#${String(e.seq)} · ${timestamp(e.occurred_at)}`)),
            summaryText !== '' ? h('div', { class: 'run-timeline-summary' }, summaryText) : null,
            detailsEl)
        }),
        hiddenCount > 0
          ? h('div', { class: 'cell-sub' }, tf('已过滤 {n} 条内部协议事件，切换至「原始表格」可查看全部', { n: hiddenCount }))
          : null,
      ].filter(Boolean)))
      return
    }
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
        {
          label: t('事件详情'),
          cell: (e) => {
            const resolved = resolveEventPayload(e)
            return h('div', {},
              resolved.truncated
                ? h('div', { class: 'title-line' },
                  badge(t('载荷已截断'), 'warn'),
                  button(t('加载完整载荷'), {
                    kind: 'small',
                    onclick: (ev) => { void loadFullEventPayload(e.id, ev.currentTarget as HTMLButtonElement) },
                  }))
                : null,
              h('pre', { class: 'code run-event-payload' }, JSON.stringify(resolved.payload ?? {}, null, 0)))
          },
        },
      ],
      currentEvents,
      { emptyState: empty({ iconName: 'history', title: t('暂无事件记录') }) },
    )
    if (node instanceof Node) eventsHost.replaceChildren(node)
  }

  const drawDetailSections = (
    detail: TaskRunDetailResponse,
    opts?: { fromPoll?: boolean; appendedTail?: { events: TaskRunEventRecord[]; eventsMeta?: TaskRunEventsMeta } },
  ): boolean => {
    currentRun = detail.run
    currentArtifacts = detail.artifacts
    currentApprovals = Array.isArray(detail.approvals) ? detail.approvals : []
    if (opts?.fromPoll === true && extraPagesLoaded) {
      const existingById = new Map(currentEvents.map((ev) => [ev.id, ev]))
      if (eventOrder === 'asc' && opts.appendedTail !== undefined) {
        const freshTail = opts.appendedTail.events.filter((ev) => !existingById.has(ev.id))
        if (freshTail.length > 0) {
          currentEvents = [...currentEvents, ...freshTail]
        }
        if (opts.appendedTail.eventsMeta !== undefined) {
          currentEventsMeta = opts.appendedTail.eventsMeta
        } else if (detail.eventsMeta !== undefined && currentEventsMeta !== null) {
          currentEventsMeta = { ...currentEventsMeta, totalCount: detail.eventsMeta.totalCount }
        }
      } else {
        const freshItems = detail.events.filter((ev) => !existingById.has(ev.id))
        if (freshItems.length > 0) {
          currentEvents = eventOrder === 'desc'
            ? [...freshItems, ...currentEvents]
            : [...currentEvents, ...freshItems]
        }
        if (detail.eventsMeta !== undefined && currentEventsMeta !== null) {
          currentEventsMeta = { ...currentEventsMeta, totalCount: detail.eventsMeta.totalCount }
        }
      }
    } else {
      currentEvents = detail.events
      currentEventsMeta = detail.eventsMeta ?? null
    }
    const run = currentRun
    const isActive = ACTIVE_STATUSES.has(run.status)

    headStatusHost.replaceChildren(formatRunStatusBadge(run))
    autoRefreshBadge.classList.toggle('hidden', !isActive)
    if (canCancel && isActive && !run.cancelled) {
      cancelBtnHost.replaceChildren(button(t('取消运行'), { kind: 'danger-outline', onclick: (ev) => { void busy(ev.currentTarget as HTMLButtonElement, cancelRun) } }))
    } else {
      cancelBtnHost.replaceChildren()
    }

    kpisHost.replaceChildren(h('div', { class: 'kpis' },
      h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('输入 Token')), h('div', { class: 'kpi-value num' }, full(run.input_tokens))),
      h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('缓存读取 Token')), h('div', { class: 'kpi-value num' }, full(run.cache_read_tokens))),
      h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('输出 Token')), h('div', { class: 'kpi-value num' }, full(run.output_tokens))),
      h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('策略拦截')), h('div', { class: 'kpi-value num' }, full(run.denial_count)))))

    if (run.status === 'queued' && !run.cancelled && run.queueDiagnostic) {
      const meta = queueDiagnosticMeta(run.queueDiagnostic)
      queueDiagHost.replaceChildren(callout(meta.tone === 'ok' ? 'info' : meta.tone, h('div', { class: 'title-line' },
        h('span', {}, meta.detail),
        meta.actionHref && meta.actionLabel
          ? h('a', { class: 'btn small', href: meta.actionHref }, meta.actionLabel)
          : null)))
    } else {
      queueDiagHost.replaceChildren()
    }

    const parentRunId = run.parentRunId ?? run.parent_run_id ?? null
    const handedOffToRunId = run.handedOffToRunId ?? run.handed_off_to_run_id ?? null
    summaryHost.replaceChildren(panel({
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
        h('dt', {}, t('错误摘要')), h('dd', {}, isPrivateMemberRun ? t('按隐私策略隐藏') : (run.error_summary ?? '—')),
        ...(!isPrivateMemberRun && typeof run.prompt === 'string' && run.prompt.trim() !== ''
          ? [h('dt', {}, t('任务指令')), h('dd', { class: 'run-summary-pre' }, run.prompt)]
          : []),
        ...(!isPrivateMemberRun && typeof run.final_reply_text === 'string' && run.final_reply_text.trim() !== ''
          ? [h('dt', {}, t('执行结果')), h('dd', { class: 'run-summary-pre' }, run.final_reply_text)]
          : [])),
    }))

    if (currentApprovals.length > 0) {
      const approvalsTable = table<ConsoleApprovalRecord>(
        [
          { label: t('类型'), cell: (a) => badge(approvalKindLabel(a.kind), a.kind === 'desktop_takeover' ? 'warn' : 'plain') },
          { label: t('工具 / 原因'), cell: (a) => h('div', {}, a.toolName ? h('div', { class: 'mono' }, a.toolName) : null, h('div', { class: 'cell-sub' }, a.reason)) },
          { label: t('状态'), cell: (a) => { const m = approvalStatusMeta(a.status); return badge(m.label, m.tone) } },
          { label: t('发起时间'), cell: (a) => timestamp(a.createdAt) },
        ],
        currentApprovals,
        { emptyState: empty({ iconName: 'shield', title: t('暂无关联审批记录') }) },
      )
      approvalsPanelHost.replaceChildren(panel({ title: t('关联审批与接管'), body: approvalsTable, flush: true }))
    } else {
      approvalsPanelHost.replaceChildren()
    }

    if (isPrivateMemberRun) {
      artifactsHost.replaceChildren(panel({
        title: t('输出文件'),
        body: empty({
          iconName: 'shield',
          title: t('内容已按隐私策略隐藏'),
          text: typeof detail.artifactCount === 'number' && detail.artifactCount > 0
            ? tf('该个人任务共生成 {n} 个输出文件，仅所属成员本人可在工作台下载', { n: detail.artifactCount })
            : t('员工个人任务的输出文件仅对所属成员本人开放'),
        }),
        flush: true,
      }))
    } else {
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
        currentArtifacts,
        { emptyState: empty({ iconName: 'file', title: t('暂无输出文件') }) },
      )
      artifactsHost.replaceChildren(panel({ title: t('输出文件'), body: artifactsTable, flush: true }))
      drawEvents()
    }
    return isActive
  }

  const buildDetailQuery = (channel: string, order: 'asc' | 'desc'): string => {
    const p = new URLSearchParams()
    if (channel !== 'all') p.set('channel', channel)
    p.set('eventOrder', order)
    return `?${p.toString()}`
  }

  const loadFilteredEvents = async (channel: string, order: 'asc' | 'desc'): Promise<void> => {
    const mySeq = ++loadSeq
    extraPagesLoaded = false
    const query = buildDetailQuery(channel, order)
    try {
      const next = await api<TaskRunDetailResponse>('GET', `/admin/api/runs/${encodeURIComponent(runId)}${query}`, undefined, reqOpts)
      if (mySeq !== loadSeq || ctx.signal?.aborted) return
      drawDetailSections(next)
    } catch (error) {
      if (mySeq !== loadSeq || ctx.signal?.aborted) return
      toast(errorMessage(error), 'bad')
    }
  }

  const drawFilter = (restoreFocus?: 'channel' | 'order' | 'view'): void => {
    const channelCtrl = segmentedControl(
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
          drawFilter('channel')
          void loadFilteredEvents(val, eventOrder)
        },
      },
    )
    const orderCtrl = segmentedControl(
      [
        { id: 'asc', label: t('最早优先') },
        { id: 'desc', label: t('最新优先') },
      ],
      eventOrder,
      {
        small: true,
        ariaLabel: t('事件排序'),
        onchange: (val) => {
          eventOrder = val === 'desc' ? 'desc' : 'asc'
          drawFilter('order')
          void loadFilteredEvents(channelFilter, eventOrder)
        },
      },
    )
    const viewCtrl = segmentedControl(
      [
        { id: 'timeline', label: t('时间线') },
        { id: 'table', label: t('原始表格') },
      ],
      eventViewMode,
      {
        small: true,
        ariaLabel: t('事件视图'),
        onchange: (val) => {
          eventViewMode = val === 'table' ? 'table' : 'timeline'
          drawFilter('view')
          drawEvents()
        },
      },
    )
    filterHost.replaceChildren(channelCtrl, orderCtrl, viewCtrl)
    if (restoreFocus === 'channel') {
      channelCtrl.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
    } else if (restoreFocus === 'order') {
      orderCtrl.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
    } else if (restoreFocus === 'view') {
      viewCtrl.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
    }
  }
  if (!isPrivateMemberRun) {
    drawFilter()
  }

  const initialActive = drawDetailSections(initialDetail)
  if (initialActive) {
    startIncrementalPoll(ctx, 4_000, async () => {
      const mySeq = ++loadSeq
      const query = buildDetailQuery(channelFilter, eventOrder)
      const tailCursor = extraPagesLoaded && eventOrder === 'asc' && currentEvents.length > 0
        ? (currentEventsMeta?.hasMore === true && currentEventsMeta.nextCursor !== null
            ? currentEventsMeta.nextCursor
            : encodeRunEventCursorClient(currentEvents[currentEvents.length - 1] as TaskRunEventRecord))
        : null
      const tailPromise = tailCursor !== null && !isPrivateMemberRun
        ? (() => {
            const tp = new URLSearchParams()
            tp.set('order', 'asc')
            tp.set('cursor', tailCursor)
            tp.set('limit', '200')
            if (channelFilter !== 'all') tp.set('channel', channelFilter)
            return api<{ events: TaskRunEventRecord[]; eventsMeta?: TaskRunEventsMeta }>(
              'GET',
              `/admin/api/runs/${encodeURIComponent(runId)}/events?${tp.toString()}`,
              undefined,
              reqOpts,
            )
          })()
        : Promise.resolve(undefined)
      const [next, appendedTail] = await Promise.all([
        api<TaskRunDetailResponse>('GET', `/admin/api/runs/${encodeURIComponent(runId)}${query}`, undefined, reqOpts),
        tailPromise,
      ])
      if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return false
      if (mySeq !== loadSeq || pendingActions > 0 || loadingMoreEvents) return ACTIVE_STATUSES.has(currentRun.status)
      return drawDetailSections(next, { fromPoll: true, ...(appendedTail !== undefined ? { appendedTail } : {}) })
    }, () => pendingActions > 0 || loadingMoreEvents)
  }

  ctx.render(
    [{ label: t('任务与审批'), href: '#/schedules' }, { label: t('运行记录'), href: '#/runs' }, { label: currentRun.id }],
    [
      pageHead({
        title: currentRun.id,
        badges: [headStatusHost, autoRefreshBadge],
        actions: [
          ...(ctx.canViewAudit()
            ? [h('a', { class: 'btn ghost', href: `#/audit?q=${encodeURIComponent(currentRun.id)}&days=` }, t('查看审计日志'))]
            : []),
          button(t('刷新'), { iconName: 'refresh', onclick: () => { void ctx.refresh() } }),
          cancelBtnHost,
        ],
      }),
      kpisHost,
      queueDiagHost,
      isPrivateMemberRun
        ? callout('info', t('该记录为员工个人任务：按隐私隔离策略，控制台仅展示状态、资源消耗与合规拦截元数据，任务指令、执行事件与输出文件仅对所属成员本人在工作台开放。'))
        : null,
      summaryHost,
      approvalsPanelHost,
      artifactsHost,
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
        : panel({ title: t('运行事件'), actions: [filterHost], body: eventsHost, foot: eventsFootHost, flush: true }),
    ].filter(Boolean),
  )
}
