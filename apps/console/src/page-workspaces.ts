import { api, workspaceStatusMeta } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, callout, confirmAction, empty, h, pageHead, panel, pill, readOnlyBanner, safeHttpUrl, table, timestamp, toast,
} from './ui.ts'
import type { ConsoleContext, WebWorkspaceConsoleRecord, WebWorkspaceListResponse, WebWorkspaceStatus } from './types.ts'

function formatBytesGiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  const gib = bytes / (1024 * 1024 * 1024)
  if (gib >= 1) return `${gib.toFixed(1)} GiB`
  const mib = bytes / (1024 * 1024)
  return `${Math.round(mib)} MiB`
}

const VALID_FILTERS = new Set<string>(['running', 'starting', 'sleeping', 'error'])

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canSystem = ctx.canManageSystem()
  const canSecurity = ctx.canManageSecurity()
  const canSleep = canSystem || canSecurity

  const rawStatus = ctx.query.get('status') ?? 'all'
  const activeFilter: 'all' | WebWorkspaceStatus = VALID_FILTERS.has(rawStatus)
    ? rawStatus as WebWorkspaceStatus
    : 'all'

  const query = activeFilter === 'all' ? '' : `?status=${encodeURIComponent(activeFilter)}`
  const resp = await api<WebWorkspaceListResponse>('GET', `/admin/api/workspaces${query}`, undefined, reqOpts)
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const workspaces = Array.isArray(resp.workspaces) ? resp.workspaces : []
  const orchestratorConfigured = resp.orchestratorConfigured === true
  const deletingIds = new Set<string>()

  const setFilter = (next: 'all' | WebWorkspaceStatus): void => {
    const hash = next === 'all' ? '#/workspaces' : `#/workspaces?status=${encodeURIComponent(next)}`
    ctx.replaceHash(hash)
  }

  const wakeWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      await api('POST', `/admin/api/workspaces/${encodeURIComponent(row.id)}/wake`, {})
      toast(t('已唤醒托管工作区'))
      await ctx.refresh()
    })
  }

  const sleepWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      await api('POST', `/admin/api/workspaces/${encodeURIComponent(row.id)}/sleep`, {})
      toast(t('已休眠托管工作区'))
      await ctx.refresh()
    })
  }

  const deleteWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    if (deletingIds.has(row.id)) return
    deletingIds.add(row.id)
    try {
      const memberLabel = row.userName || row.userEmail || row.userId
      const ok = await confirmAction({
        title: t('删除托管工作区'),
        text: tf('确定删除「{name}」的托管工作区及其持久化数据卷？该操作不可撤销。', { name: memberLabel }),
        confirmLabel: t('确认删除'),
        danger: true,
      })
      if (!ok) return
      await busy(btn, async () => {
        await api('DELETE', `/admin/api/workspaces/${encodeURIComponent(row.id)}?removeVolume=1`)
        toast(t('托管工作区已删除'))
        await ctx.refresh()
      })
    } finally {
      deletingIds.delete(row.id)
    }
  }

  const filterItems: Array<['all' | WebWorkspaceStatus, string]> = [
    ['all', t('全部')],
    ['running', t('运行中')],
    ['starting', t('启动中')],
    ['sleeping', t('已休眠')],
    ['error', t('异常')],
  ]
  const filterBar = h('div', { class: 'filter-pills', role: 'group', 'aria-label': t('工作区状态筛选') },
    filterItems.map(([id, label]) => pill(label, {
      active: activeFilter === id,
      onclick: () => {
        if (activeFilter !== id) setFilter(id)
      },
    })))

  const wsTable = table<WebWorkspaceConsoleRecord>(
    [
      {
        label: t('成员'),
        cell: (row) => h('div', {},
          h('div', { class: 'cell-title' }, row.userName || row.userId),
          row.userEmail ? h('div', { class: 'cell-sub' }, row.userEmail) : h('div', { class: 'cell-sub mono' }, row.id)),
      },
      {
        label: t('状态'),
        cell: (row) => {
          const meta = workspaceStatusMeta(row.status)
          return badge(meta.label, meta.tone)
        },
      },
      {
        label: t('资源配额'),
        cell: (row) => h('div', {},
          h('div', { class: 'mono' }, `${formatBytesGiB(row.memoryLimitBytes)} RAM`),
          h('div', { class: 'cell-sub mono' }, `${formatBytesGiB(row.diskQuotaBytes)} Disk`)),
      },
      {
        label: t('访问地址'),
        cell: (row) => {
          const href = safeHttpUrl(row.appUrl)
          if (href === undefined) return h('span', { class: 'mono faint' }, `/app/${row.id}/`)
          return h('a', {
            href,
            target: '_blank',
            rel: 'noopener noreferrer',
            class: 'mono',
          }, `/app/${row.id}/`)
        },
      },
      {
        label: t('最近活跃'),
        cell: (row) => row.lastActiveAt ? timestamp(row.lastActiveAt) : '—',
      },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => {
          const actions: Array<HTMLButtonElement> = []
          if (canSystem && row.status !== 'running' && row.status !== 'starting') {
            actions.push(button(t('唤醒'), {
              kind: 'small',
              disabled: !orchestratorConfigured,
              onclick: (ev) => { void wakeWorkspace(row, ev.currentTarget as HTMLButtonElement) },
            }))
          }
          if (canSleep && (row.status === 'running' || row.status === 'starting')) {
            actions.push(button(t('休眠'), {
              kind: 'small',
              disabled: !orchestratorConfigured,
              onclick: (ev) => { void sleepWorkspace(row, ev.currentTarget as HTMLButtonElement) },
            }))
          }
          if (canSystem) {
            actions.push(button(t('删除'), {
              kind: 'small danger-outline',
              onclick: (ev) => { void deleteWorkspace(row, ev.currentTarget as HTMLButtonElement) },
            }))
          }
          return actions.length > 0 ? h('div', { class: 'row-actions' }, actions) : '—'
        },
      },
    ],
    workspaces,
    {
      emptyState: empty({
        iconName: 'gateway',
        title: t('暂无托管工作区'),
        text: t('成员访问企业 Web 工作区入口后，系统将自动为其创建并托管隔离容器工作区'),
      }),
    },
  )

  const readOnlyNote = !canSystem && !canSecurity
    ? readOnlyBanner(t('当前角色仅可只读查看托管工作区；唤醒或删除需由系统管理员操作，应急休眠可由安全保密管理员操作'))
    : (!canSystem && canSecurity
      ? readOnlyBanner(t('安全保密管理员可查看工作区并在应急处置时强制休眠；唤醒与删除需由系统管理员操作'))
      : null)

  ctx.render([{ label: t('托管工作区') }], [
    pageHead({
      title: t('托管工作区'),
      actions: [filterBar],
    }),
    !orchestratorConfigured
      ? callout('warn', t('尚未连接独立容器编排服务（DSMATRIX_ORCHESTRATOR_URL），工作区自动唤醒与休眠编排暂不可用'))
      : null,
    readOnlyNote,
    panel({ title: t('工作区列表'), body: wsTable, flush: true }),
  ].filter(Boolean))
}
