import { api, DEVICE_STATE, deviceState, errorMessage, workspaceStatusMeta } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  absolute, badge, busy, button, callout, checkboxCard, confirmAction, copyButton, deviceNavTabs, empty, field, h, icon, openDialog, pageHead, panel, pill, readOnlyBanner, segmentedControl, select, setFieldError, table, timestamp, toast,
} from './ui.ts'
import type { ConsoleContext, ConsoleUserRecord, WebWorkspaceConsoleRecord, WebWorkspaceListResponse, WebWorkspaceStatus } from './types.ts'

export function workspaceSyncMeta(row: WebWorkspaceConsoleRecord): { label: string; tone: string } {
  const sync = row.deviceSync ?? null
  if (!sync) return { label: t('未初始化'), tone: 'plain' }
  if (sync.status !== 'active') {
    return DEVICE_STATE[deviceState({
      status: sync.status,
      mode: 'organization',
      applied_result: sync.appliedResult,
      last_seen_at: sync.lastSeenAt,
      in_sync: sync.inSync,
    })]
  }
  if (sync.appliedResult === 'failed' || sync.appliedResult === 'partial') {
    return { label: t('配置异常'), tone: 'bad' }
  }
  if (sync.inSync === true) {
    return { label: t('已生效'), tone: 'ok' }
  }
  if (row.status === 'sleeping') {
    return { label: t('休眠待同步'), tone: 'plain' }
  }
  return DEVICE_STATE[deviceState({
    status: sync.status,
    mode: 'organization',
    applied_result: sync.appliedResult,
    last_seen_at: sync.lastSeenAt,
    in_sync: sync.inSync,
  })]
}

export function workspaceSyncBadge(row: WebWorkspaceConsoleRecord): HTMLSpanElement {
  const syncMeta = workspaceSyncMeta(row)
  const problemTip = row.deviceSync && row.deviceSync.appliedProblems.length > 0
    ? row.deviceSync.appliedProblems.join('；')
    : null
  const el = badge(syncMeta.label, syncMeta.tone)
  if (problemTip) el.setAttribute('data-tooltip', problemTip)
  return el
}

function formatBytesGiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  const gib = bytes / (1024 * 1024 * 1024)
  if (gib >= 1) return `${gib.toFixed(1)} GiB`
  const mib = bytes / (1024 * 1024)
  return `${Math.round(mib)} MiB`
}

const VALID_FILTERS = new Set<string>(['running', 'starting', 'sleeping', 'error'])
const PAGE_SIZE = 100

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canSystem = ctx.canManageSystem()
  const canSecurity = ctx.canManageSecurity()
  const canSleep = canSystem || canSecurity
  const revision = ctx.me.organization?.revision ?? 0

  const rawStatus = ctx.query.get('status') ?? 'all'
  const activeFilter: 'all' | WebWorkspaceStatus = VALID_FILTERS.has(rawStatus)
    ? rawStatus as WebWorkspaceStatus
    : 'all'
  const rawPage = Number.parseInt(ctx.query.get('page') ?? '1', 10)
  let currentPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1

  const buildQuery = (pageNum: number): string => {
    const params = new URLSearchParams()
    if (activeFilter !== 'all') params.set('status', activeFilter)
    params.set('limit', String(PAGE_SIZE))
    const offset = (pageNum - 1) * PAGE_SIZE
    if (offset > 0) params.set('offset', String(offset))
    return '?' + params.toString()
  }
  const buildHash = (filterVal: 'all' | WebWorkspaceStatus, pageNum: number): string => {
    const params = new URLSearchParams()
    if (filterVal !== 'all') params.set('status', filterVal)
    if (pageNum > 1) params.set('page', String(pageNum))
    const qs = params.toString()
    return qs !== '' ? `#/workspaces?${qs}` : '#/workspaces'
  }

  const [initialResp, users] = await Promise.all([
    api<WebWorkspaceListResponse>('GET', `/admin/api/workspaces${buildQuery(currentPage)}`, undefined, reqOpts),
    canSystem
      ? api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[])
      : Promise.resolve([] as ConsoleUserRecord[]),
  ])
  let resp = initialResp
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  let workspaces = Array.isArray(resp.workspaces) ? resp.workspaces : []
  let totalCount = typeof resp.total === 'number' && Number.isFinite(resp.total) ? resp.total : workspaces.length
  const totalPagesInitial = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))
  if (currentPage > totalPagesInitial && totalCount > 0) {
    currentPage = totalPagesInitial
    ctx.replaceHash(buildHash(activeFilter, currentPage))
    resp = await api<WebWorkspaceListResponse>('GET', `/admin/api/workspaces${buildQuery(currentPage)}`, undefined, reqOpts)
    if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return
    workspaces = Array.isArray(resp.workspaces) ? resp.workspaces : []
    totalCount = typeof resp.total === 'number' && Number.isFinite(resp.total) ? resp.total : workspaces.length
  }
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))
  const hasMore = resp.hasMore === true || currentPage < totalPages
  const basePublicUrl = (resp.publicUrl ?? ctx.me.publicUrl ?? location.origin).replace(/\/+$/u, '')
  const orchestratorConfigured = resp.orchestratorConfigured === true
  const virtualDesktopConfigured = resp.virtualDesktopConfigured === true
  const diskQuotaAdvisory = orchestratorConfigured && resp.diskQuotaEnforced === false
  const tierSummary = resp.tierSummary
  const deletingIds = new Set<string>()
  const activeHumanUsers = users.filter((u) => u.status === 'active')

  const setFilter = (next: 'all' | WebWorkspaceStatus): void => {
    ctx.replaceHash(buildHash(next, 1))
    void ctx.refresh()
  }
  const setPage = (nextPage: number): void => {
    const clamped = Math.max(1, Math.min(totalPages, nextPage))
    if (clamped === currentPage) return
    ctx.replaceHash(buildHash(activeFilter, clamped))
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
      title: t('创建云端工作区'),
      isDirty: () => selectedUserId !== initialUserId || workspaceKind !== 'web',
      build: (close) => ({
        body: [
          field(t('目标成员'), memberSelect, null, userErr),
          field(
            t('工作区类型'),
            kindHost,
            virtualDesktopConfigured
              ? t('云端虚拟桌面内置图形桌面环境、桌面操控与限时远程接管能力')
              : t('服务端尚未启用云端虚拟桌面镜像，当前仅支持创建 Web 工作区'),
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
                  toast(t('云端工作区已创建'))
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

  const openWorkspaceSettingsDialog = (row: WebWorkspaceConsoleRecord): void => {
    const initialKind: 'web' | 'virtual_desktop' = row.workspaceKind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    const initialLocked = row.kindLockedByAdmin === true
    let nextKind: 'web' | 'virtual_desktop' = initialKind
    let nextLocked = initialLocked
    const isRunning = row.status === 'running' || row.status === 'starting'
    const kindHost = h('div')
    const memberLabel = row.userName || row.userEmail || row.userId

    const drawKind = (restoreFocus = false): void => {
      kindHost.replaceChildren(segmentedControl(
        [
          { id: 'web', label: t('Web 工作区'), disabled: isRunning },
          { id: 'virtual_desktop', label: t('虚拟桌面'), disabled: isRunning || (!virtualDesktopConfigured && initialKind !== 'virtual_desktop') },
        ],
        nextKind,
        {
          ariaLabel: t('工作区类型'),
          onchange: (val) => {
            nextKind = val === 'virtual_desktop' ? 'virtual_desktop' : 'web'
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
      title: tf('云端工作区设置：{name}', { name: memberLabel }),
      compact: true,
      isDirty: () => nextKind !== initialKind || nextLocked !== initialLocked,
      build: (close) => ({
        body: [
          field(
            t('工作区类型'),
            kindHost,
            isRunning
              ? t('工作区运行中，如需切换类型请先执行休眠')
              : virtualDesktopConfigured
                ? t('云端虚拟桌面内置图形桌面环境、桌面操控与限时远程接管能力')
                : t('服务端尚未启用云端虚拟桌面镜像，当前仅支持 Web 工作区'),
          ),
          field(
            t('类型锁定'),
            checkboxCard({
              checked: nextLocked,
              title: t('锁定工作区类型'),
              description: t('锁定后该工作区不会随场景包策略自动升档至虚拟桌面或闲置自动切回'),
              onchange: (checked) => { nextLocked = checked },
            }),
          ),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              const payload: { workspaceKind?: 'web' | 'virtual_desktop'; kindLockedByAdmin?: boolean } = {}
              if (!isRunning && nextKind !== initialKind) payload.workspaceKind = nextKind
              if (nextLocked !== initialLocked) payload.kindLockedByAdmin = nextLocked
              if (Object.keys(payload).length === 0) {
                close()
                return
              }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  await api('PATCH', `/admin/api/workspaces/${encodeURIComponent(row.id)}`, payload)
                  toast(t('云端工作区设置已更新'))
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

  const openWorkspaceDrawer = (row: WebWorkspaceConsoleRecord): void => {
    const memberLabel = row.userName || row.userEmail || row.userId
    const statusMeta = workspaceStatusMeta(row.status)
    const pathLabel = `/app/${row.id}/`
    const fullUrl = `${basePublicUrl}${pathLabel}`
    const sync = row.deviceSync ?? null
    const syncState = sync ? workspaceSyncMeta(row) : null
    const profileText = sync && sync.profiles.length > 0
      ? sync.profiles.map(p => `${p.name} v${String(p.version)}`).join('、')
      : ''
    const profileDisplay = profileText === ''
      ? '—'
      : sync?.inSync === true
        ? profileText
        : profileText + t('（待同步）')

    void openDialog({
      title: tf('{name} 的云端工作区', { name: memberLabel }),
      drawer: true,
      build: (close) => {
        let revokeBtn: HTMLButtonElement | null = null
        const linkedDeviceId = row.deviceId
        if (canSecurity && linkedDeviceId !== null && linkedDeviceId !== '' && sync?.status === 'active') {
          const btnLabel = orchestratorConfigured ? t('重置凭据并休眠') : t('重置凭据')
          const confirmTitle = orchestratorConfigured
            ? tf('重置「{name}」云端工作区凭据并休眠？', { name: memberLabel })
            : tf('重置「{name}」云端工作区凭据？', { name: memberLabel })
          const confirmText = orchestratorConfigured
            ? t('将吊销该工作区当前绑定的设备访问密钥并强制休眠；成员下次打开工作区时会自动重新初始化凭据')
            : t('将吊销该工作区当前绑定的设备访问密钥（容器编排未连接，不会自动休眠容器）；成员下次打开工作区时会自动重新初始化凭据')
          const doneMsg = orchestratorConfigured ? t('已重置工作区凭据并休眠') : t('已重置工作区凭据')
          revokeBtn = button(btnLabel, {
            kind: 'danger-outline',
            onclick: () => {
              void (async () => {
                const ok = await confirmAction({
                  title: confirmTitle,
                  text: confirmText,
                  confirmLabel: t('确认重置'),
                  danger: true,
                })
                if (!ok) return
                await busy(revokeBtn, async () => {
                  await api('POST', '/admin/api/devices/' + encodeURIComponent(linkedDeviceId) + '/revoke')
                  toast(doneMsg)
                  close(true)
                  await ctx.refresh()
                })
              })()
            },
          })
        }
        return {
          body: [
            sync && sync.appliedProblems.length > 0 && callout('bad', sync.appliedProblems.join('；')),
            h('div', { class: 'section-title' }, t('运行状态与配额')),
            h('dl', { class: 'props' },
              h('dt', {}, t('所属成员')),
              h('dd', {}, row.userAccountKind === 'service'
                ? h('div', { class: 'title-line' },
                    h('a', { href: '#/service-accounts', onclick: () => { close() } }, memberLabel),
                    badge(t('服务账号'), 'plain'))
                : h('a', { href: '#/members/' + encodeURIComponent(row.userId), onclick: () => { close() } }, memberLabel)),
              h('dt', {}, t('运行状态')),
              h('dd', {}, badge(statusMeta.label, statusMeta.tone)),
              h('dt', {}, t('工作区类型')),
              h('dd', {}, h('div', { class: 'title-line' },
                badge(row.workspaceKind === 'virtual_desktop' ? t('云端虚拟桌面') : t('Web 工作区'), 'plain'),
                row.kindLockedByAdmin === true ? badge(t('类型已锁定'), 'warn') : null,
                row.vncAvailable === true ? badge(t('支持远程接管'), 'ok') : null)),
              h('dt', {}, t('资源配额')),
              h('dd', { class: 'mono' }, tf('内存 {mem} · 磁盘 {disk}', { mem: formatBytesGiB(row.memoryLimitBytes), disk: formatBytesGiB(row.diskQuotaBytes) })),
              h('dt', {}, t('工作区地址')),
              h('dd', {}, h('div', { class: 'title-line' }, h('code', { class: 'mono' }, pathLabel), copyButton(fullUrl, { iconOnly: true }))),
              h('dt', {}, t('最近活跃')),
              h('dd', {}, row.lastActiveAt ? timestamp(row.lastActiveAt) : '—'),
              h('dt', {}, t('数据卷')),
              h('dd', { class: 'mono' }, row.volumeRef),
              h('dt', {}, t('工作区 ID')),
              h('dd', { class: 'mono' }, row.id)),
            h('div', { class: 'section-title' }, t('配置同步')),
            sync && syncState
              ? h('dl', { class: 'props' },
                  h('dt', {}, t('同步状态')), h('dd', {}, badge(syncState.label, syncState.tone)),
                  h('dt', {}, t('生效版本')), h('dd', { class: 'num' }, sync.appliedRevision === null ? t('尚未上报') : tf('r{applied}（最新 r{current}）', { applied: sync.appliedRevision, current: revision })),
                  h('dt', {}, t('已分配场景包')), h('dd', {}, profileDisplay),
                  h('dt', {}, t('最近拉取')), h('dd', { class: 'num' }, sync.servedRevision === null ? '—' : 'r' + String(sync.servedRevision)),
                  h('dt', {}, t('上报时间')), h('dd', {}, absolute(sync.appliedAt)),
                  h('dt', {}, t('绑定设备 ID')), h('dd', { class: 'mono' }, sync.deviceId))
              : h('p', { class: 'muted' }, t('尚未初始化（成员首次打开工作区后自动同步组织配置）')),
          ].filter(Boolean),
          actions: [revokeBtn, button(t('关闭'), { onclick: () => close() })].filter(Boolean),
        }
      },
    })
  }

  const wakeWorkspace = async (row: WebWorkspaceConsoleRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      try {
        await api('POST', `/admin/api/workspaces/${encodeURIComponent(row.id)}/wake`, {})
        toast(t('已唤醒云端工作区'))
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
        toast(t('已休眠云端工作区'))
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
        title: t('删除云端工作区'),
        text: tf('确定删除「{name}」的云端工作区及其数据？删除后不可恢复。', { name: memberLabel }),
        confirmLabel: t('确认删除'),
        danger: true,
      })
      if (!ok) return
      await busy(btn, async () => {
        try {
          await api('DELETE', `/admin/api/workspaces/${encodeURIComponent(row.id)}?removeVolume=1`)
          toast(t('云端工作区已删除'))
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
    ['error', t('运行异常')],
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
        label: t('所属成员'),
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
            badge(row.workspaceKind === 'virtual_desktop' ? t('云端虚拟桌面') : t('Web 工作区'), 'plain'),
            row.pendingWorkspaceKind === 'virtual_desktop' ? badge(t('升级中'), 'warn') : null,
            row.kindLockedByAdmin === true ? badge(t('类型已锁定'), 'warn') : null,
            row.vncAvailable === true ? badge(t('支持远程接管'), 'ok') : null)
        },
      },
      {
        label: t('配置同步'),
        cell: (row) => {
          const rev = row.deviceSync?.appliedRevision
          return h('div', {},
            workspaceSyncBadge(row),
            rev !== null && rev !== undefined && h('div', { class: 'cell-sub num' }, 'r' + String(rev)))
        },
      },
      {
        label: t('资源配额'),
        cell: (row) => h('div', {},
          h('div', { class: 'mono' }, tf('内存 {size}', { size: formatBytesGiB(row.memoryLimitBytes) })),
          h('div', { class: 'cell-sub mono' }, diskQuotaAdvisory
            ? tf('磁盘 {size}（规划值）', { size: formatBytesGiB(row.diskQuotaBytes) })
            : tf('磁盘 {size}', { size: formatBytesGiB(row.diskQuotaBytes) }))),
      },
      {
        label: t('工作区地址'),
        cell: (row) => {
          const pathLabel = `/app/${row.id}/`
          const fullUrl = `${basePublicUrl}${pathLabel}`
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
            actions.push(button(t('设置'), {
              kind: 'small',
              onclick: () => { openWorkspaceSettingsDialog(row) },
            }))
            actions.push(button(t('删除'), {
              kind: 'small danger-outline',
              onclick: (ev) => { void deleteWorkspace(row, ev.currentTarget as HTMLButtonElement) },
            }))
          }
          return actions.length > 0 ? h('div', { class: 'row-actions' }, actions) : '—'
        },
      },
      { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
    ],
    workspaces,
    {
      onRow: (row) => { openWorkspaceDrawer(row) },
      emptyState: empty({
        iconName: 'gateway',
        title: t('暂无云端工作区'),
        text: activeFilter !== 'all'
          ? t('当前筛选条件下没有匹配的记录')
          : t('成员访问企业云端工作区入口后，系统将自动为其创建并托管隔离工作区'),
        action: activeFilter !== 'all'
          ? button(t('清空筛选'), { kind: 'small', onclick: () => setFilter('all') })
          : null,
      }),
    },
  )

  const readOnlyNote = !canSystem && !canSecurity
    ? readOnlyBanner(t('当前角色仅可只读查看云端工作区；唤醒或删除需由系统管理员操作，应急休眠可由安全保密管理员操作'))
    : (!canSystem && canSecurity
      ? readOnlyBanner(t('安全保密管理员可查看云端工作区并在应急处置时强制休眠；唤醒与删除需由系统管理员操作'))
      : null)

  const tierKpis = tierSummary !== undefined
    ? h('div', { class: 'kpis' },
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('Web 工作区活跃')),
        h('div', { class: 'kpi-value num' }, String(tierSummary.webActive))),
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('云端虚拟桌面活跃 / 上限')),
        h('div', { class: 'kpi-value num' }, `${String(tierSummary.virtualDesktopActive)} / ${String(tierSummary.virtualDesktopMaxActive)}`)),
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('总活跃 / 上限')),
        h('div', { class: 'kpi-value num' }, `${String(tierSummary.totalActive)} / ${String(tierSummary.totalMaxActive)}`)),
      h('div', { class: 'kpi' },
        h('div', { class: 'kpi-label' }, t('虚拟桌面闲置切回时长')),
        h('div', { class: 'kpi-value num' }, tf('{n} 分钟', { n: resp.vdIdleDemoteMinutes ?? 15 }))))
    : null

  const memberPortalUrl = `${basePublicUrl}/app/`

  const pager = totalPages > 1
    ? h('div', { class: 'toolbar' },
      h('span', { class: 'muted' }, tf('第 {page} / {total} 页（共 {n} 项）', { page: currentPage, total: totalPages, n: totalCount })),
      h('span', { class: 'spacer' }),
      button(t('上一页'), { kind: 'small', disabled: currentPage <= 1, onclick: () => setPage(currentPage - 1) }),
      button(t('下一页'), { kind: 'small', disabled: !hasMore, onclick: () => setPage(currentPage + 1) }))
    : null

  ctx.render([{ label: t('终端与工作区') }], [
    pageHead({
      title: t('终端与工作区'),
      actions: canSystem && activeHumanUsers.length > 0
        ? [button(t('创建工作区'), { kind: 'primary', iconName: 'plus', onclick: openProvisionDialog })]
        : [],
    }),
    deviceNavTabs('workspaces'),
    tierKpis,
    orchestratorConfigured
      ? h('div', { class: 'portal-inline-status' },
        h('span', {}, t('成员云端工作区统一访问入口：')),
        h('code', { class: 'mono' }, memberPortalUrl),
        copyButton(memberPortalUrl))
      : null,
    !orchestratorConfigured
      ? callout('warn', t('服务端尚未连接云端工作区容器编排服务，工作区自动唤醒与休眠编排暂不可用'))
      : null,
    diskQuotaAdvisory
      ? callout('info', t('当前默认本地存储卷不强制限制磁盘上限，列表中的磁盘配额仅作容量规划参考；如需硬配额限制，请改用 Kubernetes 持久卷或配置支持容量配额的存储驱动'))
      : null,
    readOnlyNote,
    panel({ title: t('工作区列表'), body: [h('div', { class: 'toolbar' }, filterBar), wsTable, pager].filter(Boolean), flush: true }),
  ].filter(Boolean))
}
