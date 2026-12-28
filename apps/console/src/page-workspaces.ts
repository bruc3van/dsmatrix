import { api, errorMessage, workspaceStatusMeta } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, callout, confirmAction, copyButton, empty, field, h, openDialog, pageHead, panel, pill, readOnlyBanner, segmentedControl, select, setFieldError, switchControl, table, timestamp, toast,
} from './ui.ts'
import type { ConsoleContext, ConsoleUserRecord, WebWorkspaceConsoleRecord, WebWorkspaceListResponse, WebWorkspaceStatus } from './types.ts'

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
  const [resp, users] = await Promise.all([
    api<WebWorkspaceListResponse>('GET', `/admin/api/workspaces${query}`, undefined, reqOpts),
    canSystem
      ? api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[])
      : Promise.resolve([] as ConsoleUserRecord[]),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const workspaces = Array.isArray(resp.workspaces) ? resp.workspaces : []
  const orchestratorConfigured = resp.orchestratorConfigured === true
  const virtualDesktopConfigured = resp.virtualDesktopConfigured === true
  const diskQuotaAdvisory = orchestratorConfigured && resp.diskQuotaEnforced === false
  const tierSummary = resp.tierSummary
  const deletingIds = new Set<string>()
  const togglingLockIds = new Set<string>()
  const activeHumanUsers = users.filter((u) => u.status === 'active')

  const setFilter = (next: 'all' | WebWorkspaceStatus): void => {
    const hash = next === 'all' ? '#/workspaces' : `#/workspaces?status=${encodeURIComponent(next)}`
    ctx.replaceHash(hash)
    void ctx.refresh()
  }

  const openProvisionDialog = (): void => {
    const initialUserId = activeHumanUsers[0]?.id ?? ''
    let selectedUserId = initialUserId
    let workspaceKind: 'web' | 'virtual_desktop' = 'web'
    const userErr = h('div', { class: 'error', role: 'alert' })
    const kindHost = h('div')
    const userOptions: Array<[string, string]> = activeHumanUsers.map((u) => [u.id, u.email ? `${u.name} (${u.email})` : u.name])
    const memberSelect = select(userOptions, selectedUserId, (val) => {
      selectedUserId = val
      setFieldError(memberSelect, userErr, '')
    }, t('目标成员'))
    memberSelect.setAttribute('data-modal-autofocus', '')

    const drawKind = (restoreFocus = false): void => {
      kindHost.replaceChildren(segmentedControl(
        [
          { id: 'web', label: t('Web 工作区') },
          { id: 'virtual_desktop', label: t('虚拟桌面'), disabled: !virtualDesktopConfigured },
        ],
        workspaceKind,
        {
          ariaLabel: t('工作区类型'),
          onchange: (val) => {
            workspaceKind = val === 'virtual_desktop' ? 'virtual_desktop' : 'web'
            drawKind(true)
          },
        },
      ))
      if (restoreFocus) {
        kindHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }
    drawKind(false)

    void openDialog({
      title: t('创建托管工作区'),
      isDirty: () => selectedUserId !== initialUserId || workspaceKind !== 'web',
      build: (close) => ({
        body: [
          field(t('目标成员'), memberSelect, null, userErr),
          field(
            t('工作区类型'),
            kindHost,
            virtualDesktopConfigured
              ? t('虚拟桌面内置 Xvfb、CUA 驱动与限时 noVNC 接管能力')
              : t('服务端未配置 DSMATRIX_VIRTUAL_DESKTOP_IMAGE，暂仅支持创建 Web 工作区'),
          ),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('创建'), {
            kind: 'primary',
            onclick: (ev) => {
              if (setFieldError(memberSelect, userErr, selectedUserId === '' ? t('请选择目标成员') : '')) {
                memberSelect.focus()
                return
              }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  await api('POST', '/admin/api/workspaces', { userId: selectedUserId, workspaceKind })
                  toast(t('托管工作区已创建'))
                  close(true)
                  await ctx.refresh()
                } catch (err) {
                  toast(errorMessage(err), 'bad')
                }
              })
            },
          }),
        ],
      }),
    })
  }

  const toggleWorkspaceLock = async (
    row: WebWorkspaceConsoleRecord,
    nextLocked: boolean,
    swEl: HTMLButtonElement,
    setVisual: (val: boolean) => void,
  ): Promise<void> => {
    if (togglingLockIds.has(row.id)) return
    togglingLockIds.add(row.id)
    swEl.disabled = true
    try {
      await api('PATCH', `/admin/api/workspaces/${encodeURIComponent(row.id)}`, { kindLockedByAdmin: nextLocked })
      setVisual(nextLocked)
      toast(nextLocked ? t('已锁定该工作区档位') : t('已解除该工作区档位锁定'))
      void ctx.refresh().catch(() => undefined)
    } catch (err) {
      toast(errorMessage(err), 'bad')
    } finally {
      swEl.disabled = false
      togglingLockIds.delete(row.id)
    }
  }

  const switchWorkspaceKind = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    const nextKind: 'web' | 'virtual_desktop' = row.workspaceKind === 'virtual_desktop' ? 'web' : 'virtual_desktop'
    await busy(btn, async () => {
      try {
        await api('PATCH', `/admin/api/workspaces/${encodeURIComponent(row.id)}`, { workspaceKind: nextKind })
        toast(nextKind === 'virtual_desktop' ? t('已切换为虚拟桌面工作区') : t('已切换为 Web 工作区'))
        await ctx.refresh()
      } catch (err) {
        toast(errorMessage(err), 'bad')
      }
    })
  }

  const wakeWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      try {
        await api('POST', `/admin/api/workspaces/${encodeURIComponent(row.id)}/wake`, {})
        toast(t('已唤醒托管工作区'))
        await ctx.refresh()
      } catch (err) {
        toast(errorMessage(err), 'bad')
      }
    })
  }

  const sleepWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      try {
        await api('POST', `/admin/api/workspaces/${encodeURIComponent(row.id)}/sleep`, {})
        toast(t('已休眠托管工作区'))
        await ctx.refresh()
      } catch (err) {
        toast(errorMessage(err), 'bad')
      }
    })
  }

  const deleteWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    if (deletingIds.has(row.id)) return
    deletingIds.add(row.id)
    try {
      const memberLabel = row.userName || row.userEmail || row.userId
      const ok = await confirmAction({
        title: t('删除托管工作区'),
        text: tf('确定删除「{name}」的托管工作区及其持久化数据卷？该操作不可撤销', { name: memberLabel }),
        confirmLabel: t('确认删除'),
        danger: true,
      })
      if (!ok) return
      await busy(btn, async () => {
        try {
          await api('DELETE', `/admin/api/workspaces/${encodeURIComponent(row.id)}?removeVolume=1`)
          toast(t('托管工作区已删除'))
          await ctx.refresh()
        } catch (err) {
          toast(errorMessage(err), 'bad')
        }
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
          return h('div', { class: 'title-line' },
            badge(meta.label, meta.tone),
            badge(row.workspaceKind === 'virtual_desktop' ? t('虚拟桌面') : t('Web 工作区'), 'plain'),
            row.pendingWorkspaceKind === 'virtual_desktop' ? badge(t('升档中'), 'warn') : null,
            row.kindLockedByAdmin === true ? badge(t('档位已锁定'), 'warn') : null,
            row.vncAvailable === true ? badge('noVNC', 'ok') : null)
        },
      },
      {
        label: t('资源配额'),
        cell: (row) => h('div', {},
          h('div', { class: 'mono' }, `${formatBytesGiB(row.memoryLimitBytes)} RAM`),
          h('div', { class: 'cell-sub mono' }, diskQuotaAdvisory
            ? tf('{size} Disk（规划值）', { size: formatBytesGiB(row.diskQuotaBytes) })
            : `${formatBytesGiB(row.diskQuotaBytes)} Disk`)),
      },
      {
        label: t('访问地址'),
        cell: (row) => {
          const pathLabel = `/app/${row.id}/`
          const fullUrl = `${location.origin}${pathLabel}`
          return h('div', {},
            h('div', { class: 'workspace-url-cell' },
              h('code', { class: 'mono workspace-url-code', 'data-tooltip': fullUrl }, pathLabel),
              copyButton(fullUrl, { iconOnly: true })),
            h('div', { class: 'cell-sub' }, t('仅成员本人可访问')))
        },
      },
      {
        label: t('最近活跃'),
        className: 'num',
        cell: (row) => row.lastActiveAt ? timestamp(row.lastActiveAt) : '—',
      },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => {
          const actions: Array<HTMLElement> = []
          if (canSystem) {
            const memberLabel = row.userName || row.userEmail || row.userId
            actions.push(h('div', { class: 'title-line' },
              h('span', { class: 'cell-sub' }, t('锁定档位')),
              switchControl({
                checked: row.kindLockedByAdmin === true,
                label: tf('锁定 {name} 档位', { name: memberLabel }),
                onchange: (checked, ev, setVisual) => {
                  void toggleWorkspaceLock(row, checked, ev.currentTarget as HTMLButtonElement, setVisual)
                },
              })))
          }
          if (canSystem && row.status !== 'running' && row.status !== 'starting') {
            actions.push(button(t('唤醒'), {
              kind: 'small',
              disabled: !orchestratorConfigured,
              onclick: (ev) => { void wakeWorkspace(row, ev.currentTarget as HTMLButtonElement) },
            }))
            if (row.workspaceKind === 'virtual_desktop' || virtualDesktopConfigured) {
              actions.push(button(row.workspaceKind === 'virtual_desktop' ? t('切为 Web') : t('切为虚拟桌面'), {
                kind: 'small',
                onclick: (ev) => { void switchWorkspaceKind(row, ev.currentTarget as HTMLButtonElement) },
              }))
            }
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
        text: activeFilter !== 'all'
          ? t('当前筛选条件下没有匹配的记录')
          : t('成员访问企业 Web 工作区入口后，系统将自动为其创建并托管隔离容器工作区'),
        action: activeFilter !== 'all'
          ? button(t('清空筛选'), { kind: 'small', onclick: () => setFilter('all') })
          : null,
      }),
    },
  )

  const readOnlyNote = !canSystem && !canSecurity
    ? readOnlyBanner(t('当前角色仅可只读查看托管工作区；唤醒或删除需由系统管理员操作，应急休眠可由安全保密管理员操作'))
    : (!canSystem && canSecurity
      ? readOnlyBanner(t('安全保密管理员可查看工作区并在应急处置时强制休眠；唤醒与删除需由系统管理员操作'))
      : null)

  const tierKpis = tierSummary !== undefined
    ? h('div', { class: 'kpis' },
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('Web 工作区活跃')),
        h('div', { class: 'kpi-value num' }, String(tierSummary.webActive))),
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('虚拟桌面活跃 / 上限')),
        h('div', { class: 'kpi-value num' }, `${String(tierSummary.virtualDesktopActive)} / ${String(tierSummary.virtualDesktopMaxActive)}`)),
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('总活跃 / 上限')),
        h('div', { class: 'kpi-value num' }, `${String(tierSummary.totalActive)} / ${String(tierSummary.totalMaxActive)}`)),
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('GUI 闲置降档阈值')),
        h('div', { class: 'kpi-value num' }, tf('{n} 分钟', { n: resp.vdIdleDemoteMinutes ?? 15 }))))
    : null

  ctx.render([{ label: t('托管工作区') }], [
    pageHead({
      title: t('托管工作区'),
      actions: canSystem && activeHumanUsers.length > 0
        ? [button(t('创建工作区'), { kind: 'primary', iconName: 'plus', onclick: openProvisionDialog })]
        : [],
    }),
    tierKpis,
    !orchestratorConfigured
      ? callout('warn', t('尚未连接独立容器编排服务（DSMATRIX_ORCHESTRATOR_URL），工作区自动唤醒与休眠编排暂不可用'))
      : null,
    diskQuotaAdvisory
      ? callout('info', t('当前 Docker 默认 local 存储卷不强制限制磁盘上限，列表中的磁盘配额仅作容量规划参考；如需硬配额限制，请改用 Kubernetes PVC 或配置支持容量参数的 Docker 存储驱动（DSMATRIX_DOCKER_VOLUME_DRIVER / DSMATRIX_DOCKER_VOLUME_SIZE_OPT）'))
      : null,
    readOnlyNote,
    panel({ title: t('工作区列表'), body: [h('div', { class: 'toolbar' }, filterBar), wsTable], flush: true }),
  ].filter(Boolean))
}
