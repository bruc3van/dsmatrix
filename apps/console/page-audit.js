import { t, tf } from './i18n.js'
import { ACTION_GROUPS, actionLabel, actionTone, api, apiDownload } from './api.js'
import { eventTargetText } from './page-overview.js'
import { absolute, badge, busy, button, callout, empty, h, icon, openDialog, pageHead, panel, searchBox, select, table, tableRow, timeCell, toast } from './ui.js'

const PAGE = 100
const MAX_AUDIT_EVENTS = 2_000

export async function render(ctx) {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [users, departments, profiles, bindings, catalog, market, skills, mcps, kbSpaces] = await Promise.all([
    api('GET', '/admin/api/users', undefined, reqOpts),
    api('GET', '/admin/api/departments', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/profiles', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/bindings', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/catalog', undefined, reqOpts).catch(() => ({ upstreams: [], models: [] })),
    api('GET', '/admin/api/market', undefined, reqOpts).catch(() => ({ sources: [] })),
    api('GET', '/admin/api/skills', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/mcps', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/kb/spaces', undefined, reqOpts).catch(() => []),
  ])
  const names = new Map(users.map(user => [user.id, user.name]))
  const lookup = {
    users: names,
    departments: new Map(departments.map(dep => [dep.id, dep.name])),
    profiles: new Map(profiles.map(profile => [profile.id, profile.name])),
    bindingProfile: new Map(bindings.map(binding => [binding.id, binding.profile_id])),
    models: new Map((catalog.models ?? []).map(model => [model.id, model.name])),
    upstreams: new Map((catalog.upstreams ?? []).map(up => [up.id, up.builtin ? t('默认服务商') : up.name])),
    skills: new Map((skills ?? []).map(skill => [skill.id, skill.title])),
    mcps: new Map((mcps ?? []).map(item => [item.id, item.title])),
    kbSpaces: new Map((kbSpaces ?? []).map(item => [item.id, item.name])),
    sources: new Map((market.sources ?? []).map(source => [source.id, source.name || source.url])),
  }
  const filters = { action: '', actor: '', source: '', q: '', days: '30', from: '', to: '', preset: 'all' }
  let events = []
  let filterVersion = 0
  let loadController
  let moreController
  let searchTimer
  let tbody = null
  let hasMore = false
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => {
      clearTimeout(searchTimer)
      loadController?.abort()
      moreController?.abort()
    }, { once: true })
  }
  let since
  let until
  const tableHost = h('div')
  const result = h('span', { class: 'result' })
  const more = button(t('加载更早的记录'), { kind: 'small' })
  const integrity = h('div', { class: 'title-line integrity' })
  const customRangeHost = h('div', { class: 'title-line hidden' })

  const actorName = (event) => (event.actorId === 'bootstrap' ? t('初始管理员') : event.actorId ? names.get(event.actorId) ?? event.actorId : event.actorType === 'system' ? t('系统') : '—')
  const getBounds = () => {
    if (filters.days === 'custom') {
      const s = filters.from ? new Date(filters.from + 'T00:00:00').getTime() : undefined
      const u = filters.to ? new Date(filters.to + 'T23:59:59.999').getTime() : undefined
      return {
        since: s !== undefined && !Number.isNaN(s) ? s : undefined,
        until: u !== undefined && !Number.isNaN(u) ? u : undefined,
      }
    }
    return {
      since: filters.days ? Date.now() - Number(filters.days) * 86_400_000 : undefined,
      until: undefined,
    }
  }
  const buildFilterParams = (extra = {}, bounds = { since, until }) => {
    const params = new URLSearchParams()
    const effectiveAction = filters.preset === 'denied' ? 'client.tool.denied' : filters.action
    if (effectiveAction) params.set('action', effectiveAction)
    if (filters.actor) params.set('actor', filters.actor)
    if (filters.source) params.set('source', filters.source)
    if (filters.q.trim()) params.set('q', filters.q.trim())
    if (filters.preset === 'risk') params.set('risk', '1')
    if (bounds.since !== undefined) params.set('since', String(bounds.since))
    if (bounds.until !== undefined) params.set('until', String(bounds.until))
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== '') params.set(k, String(v))
    }
    return params
  }
  const query = (before) => '/admin/api/audit?' + buildFilterParams({ limit: PAGE, before }).toString()
  const exportUrl = (format) => '/admin/api/audit/export?' + buildFilterParams({ format }, getBounds()).toString()
  const columns = [
    { label: t('时间'), cell: event => timeCell(event.at) },
    { label: t('操作人'), cell: event => event.actorId && names.has(event.actorId) ? h('a', { href: '#/members/' + event.actorId }, actorName(event)) : actorName(event) },
    { label: t('事件'), cell: event => h('div', { class: 'title-line' }, actionTone(event.action) && h('span', { class: 'badge plain ' + actionTone(event.action) }, actionTone(event.action) === 'bad' ? t('异常') : actionTone(event.action) === 'warn' ? t('警告') : t('成功')), actionLabel(event.action)) },
    { label: t('对象'), className: 'cell-clip', cell: event => {
      const text = eventTargetText(event, lookup)
      return text ? h('span', { 'data-tooltip': text }, text) : h('span', { class: 'faint' }, '—')
    } },
    { label: t('来源'), cell: event => (event.source === 'client' ? badge(t('客户端'), 'plain') : badge(t('服务端'), 'plain')) },
    { label: t('序号'), className: 'right', cell: event => h('span', { class: 'num faint' }, '#' + event.seq) },
    { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
  ]
  const onRow = event => detail(event, actorName(event), eventTargetText(event, lookup))
  const draw = () => {
    result.textContent = tf('{n} 条', { n: events.length })
    tableHost.replaceChildren(table(columns, events, {
      onRow,
      emptyState: empty({ iconName: 'shield', title: t('没有符合条件的记录'), text: t('尝试放宽时间范围或调整筛选条件') }),
    }))
    tbody = tableHost.querySelector('tbody')
    more.classList.toggle('hidden', !hasMore)
  }
  const load = async () => {
    if (ctx.signal?.aborted) return
    const version = ++filterVersion
    loadController?.abort()
    moreController?.abort()
    moreController = undefined
    const controller = new AbortController()
    loadController = controller
    const bounds = getBounds()
    since = bounds.since
    until = bounds.until
    events = []
    tbody = null
    hasMore = false
    more.classList.add('hidden')
    result.textContent = ''
    tableHost.replaceChildren(h('p', { class: 'muted' }, t('正在读取…')))
    try {
      const rows = await api('GET', query(), undefined, { signal: controller.signal })
      if (version !== filterVersion || controller.signal.aborted || ctx.signal?.aborted) return
      events = rows
      hasMore = rows.length === PAGE
      draw()
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted || ctx.signal?.aborted) return
      if (version === filterVersion && error.status !== 401) tableHost.replaceChildren(callout('bad', error.message))
    } finally {
      if (loadController === controller) loadController = undefined
    }
  }
  more.addEventListener('click', () => busy(more, async () => {
    if (!hasMore || ctx.signal?.aborted) return
    const version = filterVersion
    moreController?.abort()
    const controller = new AbortController()
    moreController = controller
    try {
      const older = await api('GET', query(events.at(-1)?.seq), undefined, { signal: controller.signal })
      if (version !== filterVersion || controller.signal.aborted || ctx.signal?.aborted) return
      const room = Math.max(0, MAX_AUDIT_EVENTS - events.length)
      const accepted = older.slice(0, room)
      events.push(...accepted)
      hasMore = older.length === PAGE && events.length < MAX_AUDIT_EVENTS
      if (tbody && accepted.length > 0) {
        const frag = document.createDocumentFragment()
        for (const event of accepted) frag.append(tableRow(columns, event, { onRow }))
        tbody.append(frag)
        const capped = events.length >= MAX_AUDIT_EVENTS && (older.length > room || older.length === PAGE)
        result.textContent = capped
          ? tf('{n} 条（已达页面上限，请缩小时间范围或导出 CSV）', { n: events.length })
          : tf('{n} 条', { n: events.length })
        more.classList.toggle('hidden', !hasMore)
      } else if (tbody) {
        more.classList.toggle('hidden', !hasMore)
      } else {
        draw()
      }
    } finally {
      if (moreController === controller) moreController = undefined
    }
  }))
  const verify = button(t('校验日志完整性'), { iconName: 'shield', onclick: () => busy(verify, async () => {
    const res = await api('GET', '/admin/api/audit/verify', undefined, { timeoutMs: 120_000 })
    integrity.replaceChildren(res.ok
      ? badge(tf('校验通过：共 {n} 条记录，链路完整', { n: res.events }), 'ok')
      : badge(tf('完整性校验失败：第 {n} 条记录起数据异常', { n: res.brokenAt }), 'bad'))
  }) })
  const runAuditExport = (btn, format, filename) => {
    void busy(btn, async () => {
      try {
        await apiDownload(exportUrl(format), filename)
      } catch (error) {
        if (error?.status !== 401) toast(error?.message || t('导出失败'), 'bad')
      }
    })
  }
  const exportCsvBtn = button(t('导出 CSV'), { iconName: 'download', onclick: () => {
    runAuditExport(exportCsvBtn, 'csv', 'audit-log.csv')
  } })
  const exportJsonBtn = button(t('导出 JSON（含防篡改校验）'), { iconName: 'download', onclick: () => {
    runAuditExport(exportJsonBtn, 'json', 'audit-log.json')
  } })

  const fromInput = h('input', { type: 'date', 'aria-label': t('开始日期'), onchange: (e) => { filters.from = e.target.value; void load() } })
  const toInput = h('input', { type: 'date', 'aria-label': t('结束日期'), onchange: (e) => { filters.to = e.target.value; void load() } })
  customRangeHost.append(fromInput, h('span', { class: 'muted' }, '—'), toInput)

  const actionSelectNode = select(ACTION_GROUPS, '', value => {
    filters.action = value
    if (filters.preset !== 'all') {
      filters.preset = 'all'
      renderPresets()
    }
    void load()
  }, t('事件类型'))

  const presetHost = h('div', { class: 'segmented small', role: 'group', 'aria-label': t('快捷筛选') })
  const renderPresets = () => {
    const items = [
      ['all', t('全部事件')],
      ['risk', t('高危与异常')],
      ['denied', t('工具调用拦截')],
    ]
    presetHost.replaceChildren(...items.map(([id, label]) => h('button', {
      type: 'button',
      class: filters.preset === id ? 'active' : null,
      'aria-pressed': filters.preset === id ? 'true' : 'false',
      onclick: () => {
        if (filters.preset === id) return
        filters.preset = id
        if (id !== 'all') {
          filters.action = ''
          actionSelectNode.value = ''
        }
        renderPresets()
        void load()
      },
    }, label)))
  }
  renderPresets()

  ctx.render([{ label: t('审计日志') }], [
    pageHead({
      title: t('审计日志'),
      actions: [exportCsvBtn, exportJsonBtn, verify],
    }),
    integrity,
    panel({
      flush: true,
      body: [
        h('div', { class: 'toolbar' },
          presetHost,
          searchBox(t('按关键词、对象或详情搜索'), value => {
            filters.q = value
            clearTimeout(searchTimer)
            searchTimer = setTimeout(() => { void load() }, 250)
          }),
          actionSelectNode,
          select([['', t('全部人员')], ...users.map(user => [user.id, user.name])], '', value => { filters.actor = value; void load() }, t('操作人')),
          select([['', t('全部来源')], ['server', t('服务端')], ['client', t('客户端')]], '', value => { filters.source = value; void load() }, t('来源')),
          select([['1', t('最近 24 小时')], ['7', t('最近 7 天')], ['30', t('最近 30 天')], ['custom', t('自定义日期')], ['', t('全部时间')]], '30', value => {
            filters.days = value
            customRangeHost.classList.toggle('hidden', value !== 'custom')
            void load()
          }, t('时间范围')),
          customRangeHost,
          h('span', { class: 'spacer' }),
          result),
        tableHost,
      ],
      foot: more,
    }),
  ])
  await load()
}

function detail(event, actor, targetText = '') {
  return openDialog({
    title: actionLabel(event.action),
    drawer: true,
    build: (close) => ({
      body: [
        h('dl', { class: 'props' },
          h('dt', {}, t('时间')), h('dd', {}, absolute(event.at)),
          h('dt', {}, t('操作人')), h('dd', {}, actor),
          h('dt', {}, t('对象')), h('dd', { 'data-tooltip': event.target || null }, targetText || event.target || '—'),
          h('dt', {}, t('来源')), h('dd', {}, event.source === 'client' ? t('客户端上报') : t('服务端记录')),
          h('dt', {}, t('序号')), h('dd', { class: 'num' }, '#' + event.seq)),
        h('details', { class: 'details-box' },
          h('summary', {}, t('技术明细')),
          h('dl', { class: 'props state-tech-props' },
            h('dt', {}, t('动作标识')), h('dd', { class: 'mono' }, event.action),
            h('dt', {}, t('链式哈希')), h('dd', { class: 'mono faint' }, event.hash)),
          event.detail !== undefined && h('pre', { class: 'code' }, JSON.stringify(event.detail, null, 2))),
      ],
      actions: [button(t('关闭'), { onclick: () => close() })],
    }),
  })
}
