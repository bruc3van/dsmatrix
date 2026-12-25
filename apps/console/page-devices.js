import { t, tf } from './i18n.js'
import { api, DEVICE_STATE, deviceState } from './api.js'
import { rolloutPanel } from './rollout.js'
import { absolute, badge, busy, button, callout, confirmAction, empty, h, icon, openDialog, pageHead, panel, searchBox, select, table, tabs, timeCell, toast } from './ui.js'

const OS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

function formatProfiles(device) {
  if (device.status !== 'active' || device.mode === 'personal') return ''
  if (!Array.isArray(device.profiles) || device.profiles.length === 0) return ''
  return device.profiles.map(p => `${p.name} v${p.version}`).join('、')
}

function runtimeSummaryBadge(ar) {
  if (!ar) return h('span', { class: 'cell-sub' }, '—')
  if (ar.integrity === 'corrupted') return badge(t('已损坏'), 'bad')
  if (ar.hardened) return badge(tf('加固 {ver}', { ver: ar.installedVersion || ar.pythonVersion || '' }).trim(), ar.belowMinAllowed ? 'warn' : 'ok')
  if (ar.pythonKind === 'bundled') return badge(tf('内置 {ver}', { ver: ar.pythonVersion || ar.installedVersion || '' }).trim(), ar.belowMinAllowed ? 'warn' : 'ok')
  if (ar.pythonKind === 'local') return badge(tf('本机 {ver}', { ver: ar.pythonVersion || '' }).trim(), 'plain')
  if (ar.pythonKind === 'installing') return badge(t('安装中'), 'plain')
  if (ar.pythonKind === 'placeholder') return badge(t('仅占位符'), 'warn')
  if (ar.pythonKind === 'missing') return badge(t('未就绪'), 'warn')
  if (ar.pythonKind === 'unsupported') return badge(t('不支持'), 'plain')
  return badge(ar.pythonKind || '—', 'plain')
}

function runtimeTrustLabel(trust) {
  if (trust === 'official-signed') return t('官方签名')
  if (trust === 'org-pinned') return t('组织指定')
  return '—'
}

function runtimeIntegrityLabel(ar) {
  if (ar.integrity === 'ok') return t('正常')
  if (ar.integrity === 'corrupted') return t('已损坏')
  if (ar.integrity === 'checking') return t('核对中')
  return t('未安装')
}

export async function render(ctx) {
  const PAGE_SIZE = 100
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const revision = ctx.me.organization.revision
  const filters = { text: '', state: ctx.query.get('state') ?? '', user: ctx.query.get('user') ?? '' }
  let offset = 0
  let total = 0
  let items = []
  let rolloutSummary = null
  let resolvedUserName = ''
  let loading = false
  let loadController
  let searchTimer = null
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

  const buildParams = (targetOffset) => {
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
    if (filters.user !== '') params.set('userId', filters.user)
    if (filters.text.trim() !== '') params.set('q', filters.text.trim())
    return params
  }

  const resolveFilterUserName = async () => {
    if (filters.user === '') { resolvedUserName = ''; return }
    const hit = items.find(d => d.user_id === filters.user)?.user_name
    if (hit) { resolvedUserName = hit; return }
    try {
      const lookup = await api('GET', '/admin/api/directory/lookup?userIds=' + encodeURIComponent(filters.user), undefined, reqOpts)
      if (!ctx.signal?.aborted) {
        resolvedUserName = lookup?.users?.[filters.user] ?? filters.user
      }
    } catch {
      resolvedUserName = filters.user
    }
  }

  const draw = () => {
    result.textContent = tf('{n} 台', { n: total })
    const filteredPerson = filters.user ? (items.find(d => d.user_id === filters.user)?.user_name ?? (resolvedUserName || filters.user)) : ''
    userFilterHost.replaceChildren(...(filters.user
      ? [button(tf('成员：{name}', { name: filteredPerson }), { kind: 'small', iconName: 'x', onclick: () => { filters.user = ''; resolvedUserName = ''; void loadPage(0) } })]
      : []))
    const summaryTotal = rolloutSummary
      ? (rolloutSummary.current + rolloutSummary.pending + rolloutSummary.attention + rolloutSummary.offline + rolloutSummary.personal)
      : 0
    rolloutHost.replaceChildren(...(rolloutSummary && summaryTotal > 0 && offset === 0 && filters.text === '' && filters.user === ''
      ? [panel({
        title: t('全组织配置下发进度'),
        flush: true,
        body: rolloutPanel(rolloutSummary, revision, { compact: true }),
      })]
      : []))
    tableHost.replaceChildren(table([
      { label: t('设备'), cell: device => h('div', {}, h('div', { class: 'cell-title' }, device.hostname || t('未命名设备')), h('div', { class: 'cell-sub' }, (OS[device.platform] ?? device.platform) + ' ' + device.arch)) },
      { label: t('成员'), cell: device => h('a', { href: '#/members/' + device.user_id }, device.user_name ?? device.user_id) },
      { label: t('同步状态'), cell: device => { const state = DEVICE_STATE[deviceState(device)]; return badge(state.label, state.tone) } },
      { label: t('配置版本'), cell: device => {
        const profileText = formatProfiles(device)
        return h('div', {},
          h('span', { class: 'num', 'data-tooltip': device.applied_revision === null ? null : 'r' + device.applied_revision }, device.applied_revision === null ? '—' : 'r' + device.applied_revision),
          profileText !== '' && h('div', { class: 'cell-sub cell-profiles', 'data-tooltip': profileText }, profileText))
      } },
      { label: t('客户端'), cell: device => h('span', { class: 'num' }, device.client_version || '—') },
      { label: t('Agent 运行时'), cell: device => runtimeSummaryBadge(device.agent_runtime) },
      { label: t('最后在线'), cell: device => timeCell(device.last_seen_at) },
      { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
    ], items, {
      onRow: device => deviceDrawer(ctx, device, revision),
      emptyState: empty({
        iconName: 'device', title: total === 0 && filters.text === '' && filters.state === '' && filters.user === '' ? t('暂无已接入设备') : t('没有符合条件的设备'),
        text: total === 0 && filters.text === '' && filters.state === '' && filters.user === '' ? t('员工在客户端登录企业账号后，设备将自动显示在此') : t('尝试调整筛选条件'),
        action: total === 0 && filters.text === '' && filters.state === '' && filters.user === '' ? h('a', { class: 'btn primary', href: '#/distribution' }, t('配置员工接入')) : null,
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

  const applyResponse = (res, targetOffset) => {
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

  const loadPage = async (targetOffset = offset, allowClampRetry = true) => {
    if (ctx.signal?.aborted) return
    loadController?.abort()
    const controller = new AbortController()
    loadController = controller
    loading = true
    draw()
    try {
      const res = await api('GET', '/admin/api/devices?' + buildParams(targetOffset).toString(), undefined, { signal: controller.signal })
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
      if (err?.name === 'AbortError' || controller.signal.aborted || ctx.signal?.aborted || err?.status === 401) return
      toast(err?.message || t('加载失败'), 'bad')
    } finally {
      if (loadController === controller) {
        loading = false
        if (!ctx.signal?.aborted) draw()
      }
    }
  }

  const initialRes = await api('GET', '/admin/api/devices?' + buildParams(0).toString(), undefined, reqOpts)
  applyResponse(initialRes, 0)
  if (filters.user !== '' && !items.some(d => d.user_id === filters.user)) {
    await resolveFilterUserName()
  }

  ctx.render([{ label: t('设备与分发') }], [
    pageHead({
      title: t('设备与分发'),
    }),
    tabs([
      { id: 'devices', label: t('已接入设备'), href: '#/devices' },
      { id: 'distribution', label: t('员工接入'), href: '#/distribution' },
      { id: 'updates', label: t('客户端与运行时'), href: '#/updates' },
    ], 'devices'),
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
          select([['', t('全部在用设备')], ...Object.entries(DEVICE_STATE).map(([key, state]) => [key, state.label])], filters.state, value => {
            filters.state = value
            void loadPage(0)
          }, t('同步状态')),
          userFilterHost,
          h('span', { class: 'spacer' }), result),
        tableHost,
        pagerHost,
      ],
    }),
  ].filter(Boolean))
  draw()
}

export function deviceDrawer(ctx, device, revision) {
  const state = DEVICE_STATE[deviceState(device)]
  return openDialog({
    title: device.hostname || t('未命名设备'),
    drawer: true,
    build: (close) => {
      const revoke = device.status === 'active' && ctx.canManageSecurity()
        ? button(t('吊销设备'), { kind: 'danger-outline', onclick: async () => {
          if (!await confirmAction({ title: tf('吊销「{name}」？', { name: device.hostname || t('该设备') }), text: t('该设备将在下次联网时清除组织凭据与配置并退出登录。员工重新登录后将作为新设备接入'), confirmLabel: t('吊销') })) return
          await busy(revoke, async () => { await api('POST', '/admin/api/devices/' + device.id + '/revoke'); toast(t('已吊销')); close(true); ctx.refresh() })
        } })
        : null
      const profileText = formatProfiles(device)
      const profileDisplay = profileText === ''
        ? '—'
        : device.in_sync === true
          ? profileText
          : profileText + t('（待同步）')
      return {
        body: [
          device.applied_problems?.length > 0 && callout('bad', device.applied_problems.join('；')),
          device.agent_runtime?.integrity === 'corrupted'
            && callout('bad', tf('Agent 运行时完整性异常：{reason}', { reason: device.agent_runtime.corruptReason || t('未知原因') })),
          h('div', { class: 'section-title' }, t('配置同步')),
          h('dl', { class: 'props' },
            h('dt', {}, t('同步状态')), h('dd', {}, badge(state.label, state.tone)),
            h('dt', {}, t('生效版本')), h('dd', { class: 'num' }, device.applied_revision === null ? t('尚未上报') : tf('r{applied}（最新 r{current}）', { applied: device.applied_revision, current: revision })),
            h('dt', {}, t('已分配场景包')), h('dd', {}, profileDisplay),
            h('dt', {}, t('最近拉取')), h('dd', { class: 'num' }, device.served_revision === null ? '—' : 'r' + device.served_revision),
            h('dt', {}, t('上报时间')), h('dd', {}, absolute(device.applied_at))),
          h('div', { class: 'section-title' }, t('设备与系统')),
          h('dl', { class: 'props' },
            h('dt', {}, t('成员')), h('dd', {}, h('a', { href: '#/members/' + device.user_id, onclick: () => close() }, device.user_name ?? device.user_id)),
            h('dt', {}, t('系统')), h('dd', {}, (OS[device.platform] ?? device.platform) + ' ' + device.arch),
            h('dt', {}, t('客户端')), h('dd', {}, device.client_version || '—'),
            h('dt', {}, t('DSH 运行时')), h('dd', {}, device.dsh_version || '—'),
            h('dt', {}, t('接入时间')), h('dd', {}, absolute(device.created_at)),
            h('dt', {}, t('最后在线')), h('dd', {}, absolute(device.last_seen_at)),
            h('dt', {}, t('设备 ID')), h('dd', { class: 'mono' }, device.id)),
          h('div', { class: 'section-title' }, t('Agent 运行时')),
          h('dl', { class: 'props' },
            h('dt', {}, t('运行时状态')), h('dd', {}, runtimeSummaryBadge(device.agent_runtime)),
            device.agent_runtime && h('dt', {}, t('运行时包版本')),
            device.agent_runtime && h('dd', { class: 'num' },
              (device.agent_runtime.installedVersion || '—')
              + (device.agent_runtime.belowMinAllowed ? ' · ' + t('低于最低允许版本') : '')),
            device.agent_runtime && h('dt', {}, t('部署与信任')),
            device.agent_runtime && h('dd', {},
              (!device.agent_runtime.hardened && !device.agent_runtime.installedVersion && device.agent_runtime.integrity === 'none')
                ? '—'
                : (device.agent_runtime.hardened ? t('加固部署（只读系统目录）') : t('用户数据目录'))
                  + ' · ' + runtimeTrustLabel(device.agent_runtime.trust)),
            device.agent_runtime && h('dt', {}, t('完整性')),
            device.agent_runtime && h('dd', {}, runtimeIntegrityLabel(device.agent_runtime))),
        ],
        actions: [revoke, button(t('关闭'), { onclick: () => close() })],
      }
    },
  })
}
