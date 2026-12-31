import { t, tf } from './i18n.ts'
import { api, DEVICE_STATE, deviceState, isAbortError, isApiError } from './api.ts'
import { rolloutPanel } from './rollout.ts'
import type { RolloutCounts } from './rollout.ts'
import {
  absolute, badge, busy, button, callout, confirmAction, deviceNavTabs, empty, h, icon, openDialog, pageHead, panel, searchBox, select, table, timeCell, toast,
} from './ui.ts'
import type { Child } from './ui.ts'

export interface DeviceProfileRef {
  id?: string
  name: string
  version: number | string
}

export interface AgentRuntimeInfo {
  integrity?: string
  corruptReason?: string
  hardened?: boolean
  installedVersion?: string
  pythonVersion?: string
  pythonKind?: string
  mode?: 'bundled' | 'local-first'
  officeLibraries?: 'ready' | 'partial' | 'unavailable' | 'unknown'
  belowMinAllowed?: boolean
  trust?: string
}

export interface DeviceRecord {
  id: string
  user_id?: string
  user_name?: string | null
  user_email?: string | null
  status: string
  mode?: string | null
  device_kind?: string | null
  remote_dispatch_enabled?: number | null
  applied_result?: string | null
  applied_revision?: number | null
  served_revision?: number | null
  applied_at?: number | null
  created_at?: number | null
  last_seen_at: number
  in_sync?: boolean
  hostname?: string | null
  platform?: string | null
  arch?: string | null
  client_version?: string | null
  dsh_version?: string | null
  problems?: string[]
  profiles?: readonly DeviceProfileRef[]
  applied_problems?: readonly string[]
  agent_runtime?: AgentRuntimeInfo | null
  [key: string]: unknown
}

interface PagedDevicesResponse {
  items?: DeviceRecord[]
  total?: number
  rolloutSummary?: RolloutCounts | null
}

type DevicesApiResponse = DeviceRecord[] | PagedDevicesResponse

interface DirectoryLookupResponse {
  users?: Record<string, string>
}

interface DevicesPageContext {
  me: {
    organization?: {
      revision?: number
    } | null
  }
  query: URLSearchParams
  signal?: AbortSignal
  canManageSecurity: () => boolean
  refresh: () => Promise<void>
  render: (crumbs: readonly { label: string; href?: string }[], content: Child) => void
}

interface DeviceDrawerContext {
  canManageSecurity: () => boolean
  refresh: () => Promise<void>
}

const OS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

const LOCAL_DEVICE_KINDS = new Set(['desktop', 'computer_node', 'web_cli'])

export function deviceKindLabel(kind: string | null | undefined): string {
  if (kind === 'computer_node') return t('电脑节点')
  if (kind === 'web_cli') return t('命令行终端')
  if (kind === 'web_managed') return t('云端工作区')
  return t('桌面客户端')
}

export function deviceKindBadge(kind: string | null | undefined): HTMLSpanElement | null {
  if (kind === 'computer_node') return badge(t('电脑节点'), 'accent plain')
  if (kind === 'web_cli') return badge(t('命令行'), 'plain')
  if (kind === 'web_managed') return badge(t('云端工作区'), 'plain')
  return null
}

function replaceWithChild(host: Element, ...children: Child[]): void {
  const nodes: (Node | string)[] = []
  const collect = (items: readonly Child[]): void => {
    for (const item of items) {
      if (Array.isArray(item)) {
        collect(item)
        continue
      }
      if (item === null || item === undefined || item === false || item === true) continue
      nodes.push(item instanceof Node ? item : String(item))
    }
  }
  collect(children)
  host.replaceChildren(...nodes)
}

function formatPlatform(device: Pick<DeviceRecord, 'platform' | 'arch'>): string {
  const platform = device.platform ?? ''
  const arch = device.arch ?? ''
  return (OS[platform] ?? platform) + ' ' + arch
}

function formatProfiles(device: DeviceRecord): string {
  if (device.status !== 'active' || device.mode === 'personal') return ''
  if (!Array.isArray(device.profiles) || device.profiles.length === 0) return ''
  return device.profiles.map(p => `${p.name} v${String(p.version)}`).join('、')
}

function runtimeSummaryBadge(ar: AgentRuntimeInfo | null | undefined): HTMLSpanElement {
  if (!ar) return h('span', { class: 'cell-sub' }, '—')
  if (ar.integrity === 'corrupted') return badge(t('已损坏'), 'bad')
  if (ar.hardened) return badge(tf('加固 {ver}', { ver: ar.installedVersion || ar.pythonVersion || '' }).trim(), ar.belowMinAllowed ? 'warn' : 'ok')
  if (ar.pythonKind === 'bundled') return badge(tf('内置 {ver}', { ver: ar.pythonVersion || ar.installedVersion || '' }).trim(), ar.belowMinAllowed ? 'warn' : 'ok')
  if (ar.pythonKind === 'local') {
    if (ar.officeLibraries === 'partial') return badge(tf('本机 {ver} · 部分就绪', { ver: ar.pythonVersion || '' }).trim(), 'warn')
    if (ar.officeLibraries === 'unavailable') return badge(tf('本机 {ver} · 缺办公库', { ver: ar.pythonVersion || '' }).trim(), 'warn')
    return badge(tf('本机 {ver}', { ver: ar.pythonVersion || '' }).trim(), 'plain')
  }
  if (ar.pythonKind === 'installing') return badge(t('安装中'), 'plain')
  if (ar.pythonKind === 'placeholder') return badge(t('仅占位符'), 'warn')
  if (ar.pythonKind === 'missing') return badge(t('未就绪'), 'warn')
  if (ar.pythonKind === 'unsupported') return badge(t('不支持'), 'plain')
  return badge(ar.pythonKind || '—', 'plain')
}

function runtimeTrustLabel(trust: string | undefined): string {
  if (trust === 'official-signed') return t('官方签名')
  if (trust === 'org-pinned') return t('组织指定')
  return '—'
}

function runtimeIntegrityLabel(ar: AgentRuntimeInfo): string {
  if (ar.integrity === 'ok') return t('正常')
  if (ar.integrity === 'corrupted') return t('已损坏')
  if (ar.integrity === 'checking') return t('核对中')
  return t('未安装')
}

function runtimeModeLabel(mode: AgentRuntimeInfo['mode']): string {
  if (mode === 'bundled') return t('内置运行时优先')
  if (mode === 'local-first') return t('自动（本机 Python 优先）')
  return '—'
}

function runtimeOfficeBadge(officeLibraries: AgentRuntimeInfo['officeLibraries']): HTMLSpanElement | string {
  if (officeLibraries === 'ready') return badge(t('已就绪'), 'ok')
  if (officeLibraries === 'partial') return badge(t('部分就绪'), 'warn')
  if (officeLibraries === 'unavailable') return badge(t('不可用'), 'warn')
  return '—'
}

export async function render(ctx: DevicesPageContext): Promise<void> {
  const PAGE_SIZE = 100
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const revision = ctx.me.organization?.revision ?? 0
  const rawKind = ctx.query.get('kind') ?? ''
  const filters = {
    text: '',
    state: ctx.query.get('state') ?? '',
    kind: LOCAL_DEVICE_KINDS.has(rawKind) ? rawKind : '',
    user: ctx.query.get('user') ?? '',
  }
  let offset = 0
  let total = 0
  let items: DeviceRecord[] = []
  let rolloutSummary: RolloutCounts | null = null
  let resolvedUserName = ''
  let loading = false
  let loadController: AbortController | undefined
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => {
      if (searchTimer !== null) clearTimeout(searchTimer)
      loadController?.abort()
    }, { once: true })
  }
  const tableHost = h('div')
  const pagerHost = h('div', { class: 'toolbar hidden' })
  const result = h('span', { class: 'result' })
  const userFilterHost = h('span')
  const rolloutHost = h('div')

  const buildParams = (targetOffset: number): URLSearchParams => {
    const params = new URLSearchParams({
      paged: '1',
      limit: String(PAGE_SIZE),
      offset: String(targetOffset),
      includeSummary: '1',
    })
    if (filters.state !== '') {
      params.set('state', filters.state)
    } else {
      params.set('status', 'active')
    }
    if (filters.kind !== '') params.set('deviceKind', filters.kind)
    if (filters.user !== '') params.set('userId', filters.user)
    if (filters.text.trim() !== '') params.set('q', filters.text.trim())
    return params
  }

  const resolveFilterUserName = async (): Promise<void> => {
    if (filters.user === '') { resolvedUserName = ''; return }
    const hit = items.find(d => d.user_id === filters.user)?.user_name
    if (hit) { resolvedUserName = hit; return }
    try {
      const lookup = await api<DirectoryLookupResponse | null>('GET', '/admin/api/directory/lookup?userIds=' + encodeURIComponent(filters.user), undefined, reqOpts)
      if (!ctx.signal?.aborted) {
        resolvedUserName = lookup?.users?.[filters.user] ?? filters.user
      }
    } catch (_lookupFailed) {
      // Directory lookup is best-effort for filter chip labels; fall back to raw user ID.
      resolvedUserName = filters.user
    }
  }

  const initialRes = await api<DevicesApiResponse>('GET', '/admin/api/devices?' + buildParams(0).toString(), undefined, reqOpts)

  const draw = (): void => {
    result.textContent = tf('{n} 台', { n: total })
    const filteredPerson = filters.user ? (items.find(d => d.user_id === filters.user)?.user_name ?? (resolvedUserName || filters.user)) : ''
    userFilterHost.replaceChildren(...(filters.user
      ? [button(tf('成员：{name}', { name: filteredPerson }), { kind: 'small', iconName: 'x', onclick: () => { filters.user = ''; resolvedUserName = ''; void loadPage(0) } })]
      : []))
    const summary = rolloutSummary
    const summaryTotal = summary
      ? (summary.current + summary.pending + summary.attention + summary.offline + summary.personal)
      : 0
    const showRollout = summary !== null && summaryTotal > 0 && offset === 0 && filters.text === '' && filters.user === '' && filters.kind === ''
    if (showRollout && summary !== null) {
      rolloutHost.replaceChildren(panel({
        title: t('本机配置下发进度'),
        flush: true,
        body: rolloutPanel(summary, revision, { compact: true }),
      }))
    } else {
      rolloutHost.replaceChildren()
    }

    const isUnfilteredEmpty = total === 0 && filters.text === '' && filters.state === '' && filters.user === '' && filters.kind === ''
    replaceWithChild(tableHost, table([
      {
        label: t('设备'),
        cell: device => {
          const kindTag = deviceKindBadge(device.device_kind)
          return h('div', {},
            h('div', { class: 'title-line' },
              h('span', { class: 'cell-title' }, device.hostname || t('未命名设备')),
              kindTag),
            h('div', { class: 'cell-sub' }, formatPlatform(device)))
        },
      },
      { label: t('成员'), cell: device => h('a', { href: '#/members/' + (device.user_id ?? '') }, device.user_name ?? device.user_id ?? '') },
      { label: t('同步状态'), cell: device => { const state = DEVICE_STATE[deviceState(device)]; return badge(state.label, state.tone) } },
      { label: t('配置版本'), cell: device => {
        const profileText = formatProfiles(device)
        const hasRevision = device.applied_revision !== null && device.applied_revision !== undefined
        const revisionLabel = hasRevision ? 'r' + String(device.applied_revision) : '—'
        return h('div', {},
          h('span', { class: 'num', 'data-tooltip': hasRevision ? revisionLabel : null }, revisionLabel),
          profileText !== '' && h('div', { class: 'cell-sub cell-profiles', 'data-tooltip': profileText }, profileText))
      } },
      { label: t('客户端'), cell: device => h('span', { class: 'num' }, device.client_version || '—') },
      { label: t('Agent 运行时'), cell: device => runtimeSummaryBadge(device.agent_runtime) },
      { label: t('最后在线'), cell: device => timeCell(device.last_seen_at) },
      { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
    ], items, {
      onRow: device => { void deviceDrawer(ctx, device, revision) },
      emptyState: empty({
        iconName: 'device',
        title: isUnfilteredEmpty ? t('暂无已接入本机设备') : t('没有符合条件的设备'),
        text: isUnfilteredEmpty ? t('员工在客户端登录企业账号后，设备将自动显示在此') : t('尝试调整筛选条件'),
        action: isUnfilteredEmpty ? h('a', { class: 'btn primary', href: '#/distribution' }, t('配置员工接入')) : null,
      }),
    }))
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    const currentPage = Math.min(Math.floor(offset / PAGE_SIZE), totalPages - 1)
    if (totalPages > 1) {
      pagerHost.replaceChildren(
        h('span', { class: 'muted' }, tf('第 {page} / {total} 页（共 {n} 台）', { page: currentPage + 1, total: totalPages, n: total })),
        h('span', { class: 'spacer' }),
        button(t('上一页'), { kind: 'small', disabled: loading || offset <= 0, onclick: () => { void loadPage(Math.max(0, offset - PAGE_SIZE)) } }),
        button(t('下一页'), { kind: 'small', disabled: loading || offset + items.length >= total, onclick: () => { void loadPage(offset + PAGE_SIZE) } }),
      )
      pagerHost.classList.remove('hidden')
    } else {
      pagerHost.replaceChildren()
      pagerHost.classList.add('hidden')
    }
  }

  const applyResponse = (res: DevicesApiResponse, targetOffset: number): void => {
    if (Array.isArray(res)) {
      items = res
      total = res.length
      offset = 0
      rolloutSummary = null
      return
    }
    items = res.items ?? []
    total = Number(res.total ?? items.length)
    offset = targetOffset
    if (res.rolloutSummary) rolloutSummary = res.rolloutSummary
  }

  const loadPage = async (targetOffset = offset, allowClampRetry = true): Promise<void> => {
    if (ctx.signal?.aborted) return
    loadController?.abort()
    const controller = new AbortController()
    loadController = controller
    loading = true
    draw()
    try {
      const res = await api<DevicesApiResponse>('GET', '/admin/api/devices?' + buildParams(targetOffset).toString(), undefined, { signal: controller.signal })
      if (controller.signal.aborted || ctx.signal?.aborted) return
      const nextTotal = Array.isArray(res) ? res.length : Number(res.total ?? 0)
      if (allowClampRetry && nextTotal > 0 && targetOffset >= nextTotal) {
        const clampedOffset = Math.floor((nextTotal - 1) / PAGE_SIZE) * PAGE_SIZE
        await loadPage(clampedOffset, false)
        return
      }
      applyResponse(res, targetOffset)
      if (filters.user !== '' && !items.some(d => d.user_id === filters.user)) {
        await resolveFilterUserName()
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || ctx.signal?.aborted || (isApiError(err) && err.status === 401)) return
      toast((err instanceof Error && err.message) || t('加载失败'), 'bad')
    } finally {
      if (loadController === controller) {
        loading = false
        if (!ctx.signal?.aborted) draw()
      }
    }
  }

  applyResponse(initialRes, 0)
  if (filters.user !== '' && !items.some(d => d.user_id === filters.user)) {
    await resolveFilterUserName()
  }

  ctx.render([{ label: t('终端与工作区') }], [
    pageHead({ title: t('终端与工作区') }),
    deviceNavTabs('devices'),
    rolloutHost,
    panel({
      flush: true,
      body: [
        h('div', { class: 'toolbar' },
          searchBox(t('按设备名或成员搜索'), value => {
            filters.text = value
            if (searchTimer !== null) clearTimeout(searchTimer)
            searchTimer = setTimeout(() => { searchTimer = null; void loadPage(0) }, 200)
          }),
          select([['', t('全部在用设备')], ...Object.entries(DEVICE_STATE).map(([key, state]): [string, string] => [key, state.label])], filters.state, value => {
            filters.state = value
            void loadPage(0)
          }, t('同步状态')),
          select([
            ['', t('全部形态')],
            ['desktop', t('桌面客户端')],
            ['computer_node', t('电脑节点')],
            ['web_cli', t('命令行终端')],
          ], filters.kind, value => {
            filters.kind = value
            void loadPage(0)
          }, t('终端形态')),
          userFilterHost,
          h('span', { class: 'spacer' }), result),
        tableHost,
        pagerHost,
      ],
    }),
  ].filter(Boolean))
  draw()
}

export function deviceDrawer(ctx: DeviceDrawerContext, device: DeviceRecord, revision: number | string): Promise<boolean | undefined> {
  const state = DEVICE_STATE[deviceState(device)]
  return openDialog<boolean>({
    title: device.hostname || t('未命名设备'),
    drawer: true,
    build: (close) => {
      let revoke: HTMLButtonElement | null = null
      if (device.status === 'active' && ctx.canManageSecurity()) {
        revoke = button(t('吊销设备'), {
          kind: 'danger-outline',
          onclick: () => {
            void (async () => {
              if (!await confirmAction({ title: tf('吊销「{name}」？', { name: device.hostname || t('该设备') }), text: t('该设备将在下次联网时清除组织凭据与配置并退出登录。员工重新登录后将作为新设备接入'), confirmLabel: t('吊销') })) return
              await busy(revoke, async () => {
                await api('POST', '/admin/api/devices/' + device.id + '/revoke')
                toast(t('已吊销'))
                close(true)
                void ctx.refresh()
              })
            })()
          },
        })
      }
      const profileText = formatProfiles(device)
      const profileDisplay = profileText === ''
        ? '—'
        : device.in_sync === true
          ? profileText
          : profileText + t('（待同步）')
      const appliedProblems = device.applied_problems && device.applied_problems.length > 0 ? device.applied_problems : null
      const runtime = device.agent_runtime ?? null
      const localMissingOffice = runtime?.pythonKind === 'local'
        && (runtime.officeLibraries === 'partial' || runtime.officeLibraries === 'unavailable')
      const targetProfileWithId = Array.isArray(device.profiles)
        ? [...device.profiles].reverse().find(p => typeof p.id === 'string' && p.id !== '')
        : undefined
      const profileHref = targetProfileWithId?.id
        ? '#/profiles/' + encodeURIComponent(targetProfileWithId.id) + '/advanced'
        : '#/profiles'
      const hasAppliedRevision = device.applied_revision !== null && device.applied_revision !== undefined
      const hasServedRevision = device.served_revision !== null && device.served_revision !== undefined
      return {
        body: [
          appliedProblems && callout('bad', appliedProblems.join('；')),
          runtime?.integrity === 'corrupted'
            && callout('bad', tf('Agent 运行时完整性异常：{reason}', { reason: runtime.corruptReason || t('未知原因') })),
          localMissingOffice
            && callout('warn', h('span', {},
              t('该设备当前使用本机 Python 且缺少办公与数据分析依赖。可在场景包「版本与运维 → Python 运行环境」切换为内置运行时：'),
              ' ',
              h('a', { href: profileHref, onclick: () => { close() } }, t('前往场景包配置')),
            )),
          h('div', { class: 'section-title' }, t('配置同步')),
          h('dl', { class: 'props' },
            h('dt', {}, t('同步状态')), h('dd', {}, badge(state.label, state.tone)),
            h('dt', {}, t('生效版本')), h('dd', { class: 'num' }, !hasAppliedRevision ? t('尚未上报') : tf('r{applied}（最新 r{current}）', { applied: device.applied_revision, current: revision })),
            h('dt', {}, t('已分配场景包')), h('dd', {}, profileDisplay),
            h('dt', {}, t('最近拉取')), h('dd', { class: 'num' }, !hasServedRevision ? '—' : 'r' + String(device.served_revision)),
            h('dt', {}, t('上报时间')), h('dd', {}, absolute(device.applied_at))),
          h('div', { class: 'section-title' }, t('设备与系统')),
          h('dl', { class: 'props' },
            h('dt', {}, t('成员')), h('dd', {}, h('a', { href: '#/members/' + (device.user_id ?? ''), onclick: () => { close() } }, device.user_name ?? device.user_id ?? '')),
            h('dt', {}, t('终端形态')), h('dd', {}, deviceKindLabel(device.device_kind)),
            h('dt', {}, t('系统')), h('dd', {}, formatPlatform(device)),
            h('dt', {}, t('客户端')), h('dd', {}, device.client_version || '—'),
            h('dt', {}, t('DSH 运行时')), h('dd', {}, device.dsh_version || '—'),
            h('dt', {}, t('接入时间')), h('dd', {}, absolute(device.created_at)),
            h('dt', {}, t('最后在线')), h('dd', {}, absolute(device.last_seen_at)),
            h('dt', {}, t('设备 ID')), h('dd', { class: 'mono' }, device.id)),
          h('div', { class: 'section-title' }, t('Agent 运行时')),
          h('dl', { class: 'props' },
            h('dt', {}, t('运行时状态')), h('dd', {}, runtimeSummaryBadge(runtime)),
            runtime && h('dt', {}, t('策略模式')),
            runtime && h('dd', {}, runtimeModeLabel(runtime.mode)),
            runtime && h('dt', {}, t('办公与数据分析库')),
            runtime && h('dd', {}, runtimeOfficeBadge(runtime.officeLibraries)),
            runtime && h('dt', {}, t('运行时包版本')),
            runtime && h('dd', { class: 'num' },
              (runtime.installedVersion || '—')
              + (runtime.belowMinAllowed ? ' · ' + t('低于最低允许版本') : '')),
            runtime && h('dt', {}, t('部署与信任')),
            runtime && h('dd', {},
              (!runtime.hardened && !runtime.installedVersion && runtime.integrity === 'none')
                ? '—'
                : (runtime.hardened ? t('加固部署（只读系统目录）') : t('用户数据目录'))
                  + ' · ' + runtimeTrustLabel(runtime.trust)),
            runtime && h('dt', {}, t('完整性')),
            runtime && h('dd', {}, runtimeIntegrityLabel(runtime))),
        ],
        actions: [revoke, button(t('关闭'), { onclick: () => { close() } })],
      }
    },
  })
}
