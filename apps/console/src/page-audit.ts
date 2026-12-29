import { t, tf } from './i18n.ts'
import { ACTION_GROUPS, actionLabel, actionTone, api, apiDownload, isAbortError, isApiError } from './api.ts'
import { eventTargetText, type EventTargetLookup, type OverviewAuditEvent } from './page-overview.ts'
import { orgTreePopover } from './org-tree.ts'
import {
  auditEventDrawer, badge, busy, button, callout, empty, h, icon, orgDisplayName, pageHead, panel, searchBox, select,
  table, tableRow, timeCell, toast, type Child, type TableColumn,
} from './ui.ts'
import type {
  BindingRecord,
  ConsoleContext,
  ConsoleUserRecord,
  DepartmentRecord,
  ModelCatalogData,
  ProfileRecord,
  ServiceAccountRecord,
} from './types.ts'

const PAGE = 100
const MAX_AUDIT_EVENTS = 2_000

export interface AuditCrumb {
  label: string
  href?: string
}

export interface AuditPageContext extends Omit<ConsoleContext, 'query' | 'signal' | 'refresh'> {
  signal?: AbortSignal
  query?: URLSearchParams | string
  refresh: () => void | Promise<void>
  render: (crumbs: readonly AuditCrumb[], content: Child) => void
}

interface MarketSourceSummary {
  id: string
  name?: string | null
  url?: string | null
}

interface MarketSummaryResponse {
  sources?: MarketSourceSummary[]
}

interface SkillSummaryRecord {
  id: string
  title?: string | null
}

interface McpSummaryRecord {
  id: string
  title?: string | null
}

interface KbSpaceSummaryRecord {
  id: string
  name: string
}

interface AuditVerifyResponse {
  ok: boolean
  events?: number
  brokenAt?: number
}

interface AuditFilters {
  action: string
  actor: string
  source: string
  q: string
  days: string
  from: string
  to: string
  preset: 'all' | 'risk' | 'denied'
}

export async function render(ctx: AuditPageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [users, serviceAccounts, departments, profiles, bindings, catalog, market, skills, mcps, kbSpaces] = await Promise.all([
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<ServiceAccountRecord[]>('GET', '/admin/api/service-accounts', undefined, reqOpts).catch((): ServiceAccountRecord[] => []),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch((): DepartmentRecord[] => []),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts).catch((): ProfileRecord[] => []),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts).catch((): BindingRecord[] => []),
    api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts).catch((): ModelCatalogData => ({ upstreams: [], models: [] })),
    api<MarketSummaryResponse>('GET', '/admin/api/market', undefined, reqOpts).catch((): MarketSummaryResponse => ({ sources: [] })),
    api<SkillSummaryRecord[]>('GET', '/admin/api/skills', undefined, reqOpts).catch((): SkillSummaryRecord[] => []),
    api<McpSummaryRecord[]>('GET', '/admin/api/mcps', undefined, reqOpts).catch((): McpSummaryRecord[] => []),
    api<KbSpaceSummaryRecord[]>('GET', '/admin/api/kb/spaces', undefined, reqOpts).catch((): KbSpaceSummaryRecord[] => []),
  ])
  const names = new Map(users.map((user) => [user.id, user.name]))
  const targetUserNames = new Map(names)
  for (const sa of serviceAccounts) {
    if (!targetUserNames.has(sa.id)) targetUserNames.set(sa.id, tf('{name}（服务账号）', { name: sa.name }))
  }
  const lookup: EventTargetLookup = {
    users: targetUserNames,
    departments: new Map(departments.map((dep) => [dep.id, dep.name])),
    profiles: new Map(profiles.map((profile) => [profile.id, profile.name])),
    bindingProfile: new Map(bindings.map((binding) => [binding.id, binding.profile_id])),
    models: new Map((catalog.models ?? []).flatMap((model): [string, string][] => (model.name ? [[model.id, model.name]] : []))),
    upstreams: new Map((catalog.upstreams ?? []).map((up) => [up.id, up.builtin ? t('默认服务商') : up.name])),
    skills: new Map((skills ?? []).flatMap((skill): [string, string][] => (skill.title ? [[skill.id, skill.title]] : []))),
    mcps: new Map((mcps ?? []).flatMap((item): [string, string][] => (item.title ? [[item.id, item.title]] : []))),
    kbSpaces: new Map((kbSpaces ?? []).map((item) => [item.id, item.name])),
    sources: new Map((market.sources ?? []).flatMap((source): [string, string][] => {
      const label = source.name || source.url
      return label ? [[source.id, label]] : []
    })),
  }
  const queryParams = typeof ctx.query === 'string'
    ? new URLSearchParams(ctx.query)
    : (ctx.query ?? new URLSearchParams())
  const initPresetRaw = queryParams.get('preset') ?? ''
  const initPreset: AuditFilters['preset'] = initPresetRaw === 'risk' || initPresetRaw === 'denied' ? initPresetRaw : 'all'
  const initQ = queryParams.get('q') ?? ''
  const initDaysRaw = queryParams.get('days')
  const defaultDays = initQ.trim() !== '' ? '' : '30'
  const initDays = initDaysRaw !== null && ['1', '7', '30', ''].includes(initDaysRaw) ? initDaysRaw : defaultDays
  const initSourceRaw = queryParams.get('source') ?? ''
  const initSource = initSourceRaw === 'server' || initSourceRaw === 'client' ? initSourceRaw : ''
  const validActionValues = new Set(ACTION_GROUPS.map(([val]) => val))
  const initActionRaw = queryParams.get('action') ?? ''
  const initAction = initPreset === 'all' && validActionValues.has(initActionRaw) ? initActionRaw : ''
  const filters: AuditFilters = {
    action: initAction,
    actor: queryParams.get('actor') ?? '',
    source: initSource,
    q: initQ,
    days: initDays,
    from: '',
    to: '',
    preset: initPreset,
  }
  let events: OverviewAuditEvent[] = []
  let filterVersion = 0
  let loadController: AbortController | undefined
  let moreController: AbortController | undefined
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  let tbody: HTMLTableSectionElement | null = null
  let hasMore = false
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => {
      clearTimeout(searchTimer)
      loadController?.abort()
      moreController?.abort()
    }, { once: true })
  }
  let since: number | undefined
  let until: number | undefined
  const tableHost = h('div')
  const result = h('span', { class: 'result' })
  const more = button(t('加载更早的记录'), { kind: 'small' })
  const integrity = h('div', { class: 'title-line integrity' })
  const customRangeHost = h('div', { class: 'title-line hidden' })

  const actorName = (event: OverviewAuditEvent): string => (
    event.actorId === 'bootstrap'
      ? t('初始管理员')
      : event.actorId
        ? names.get(event.actorId) ?? event.actorId
        : event.actorType === 'system'
          ? t('系统')
          : '—'
  )
  const getBounds = (): { since: number | undefined; until: number | undefined } => {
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
  const buildFilterParams = (
    extra: Record<string, string | number | undefined> = {},
    bounds: { since: number | undefined; until: number | undefined } = { since, until },
  ): URLSearchParams => {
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
  const query = (before?: number): string => '/admin/api/audit?' + buildFilterParams({ limit: PAGE, before }).toString()
  const exportUrl = (format: 'csv' | 'json'): string => '/admin/api/audit/export?' + buildFilterParams({ format }, getBounds()).toString()
  const columns: TableColumn<OverviewAuditEvent>[] = [
    { label: t('时间'), cell: (event) => timeCell(event.at) },
    {
      label: t('操作人'),
      cell: (event) => (
        event.actorId && names.has(event.actorId)
          ? h('a', { href: '#/members/' + event.actorId }, actorName(event))
          : actorName(event)
      ),
    },
    {
      label: t('事件'),
      cell: (event) => {
        const tone = actionTone(event.action)
        return h(
          'div',
          { class: 'title-line' },
          tone && h('span', { class: 'badge plain ' + tone }, tone === 'bad' ? t('异常') : tone === 'warn' ? t('警告') : t('成功')),
          actionLabel(event.action),
        )
      },
    },
    {
      label: t('对象'),
      className: 'cell-clip',
      cell: (event) => {
        const text = eventTargetText(event, lookup)
        return text ? h('span', { 'data-tooltip': text }, text) : h('span', { class: 'faint' }, '—')
      },
    },
    { label: t('来源'), cell: (event) => (event.source === 'client' ? badge(t('客户端'), 'plain') : badge(t('服务端'), 'plain')) },
    { label: t('序号'), className: 'right', cell: (event) => h('span', { class: 'num faint' }, '#' + String(event.seq ?? '')) },
    { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
  ]
  const onRow = (event: OverviewAuditEvent): void => {
    void detail(event, actorName(event), eventTargetText(event, lookup))
  }
  const draw = (): void => {
    result.textContent = tf('{n} 条', { n: events.length })
    const renderedTable = table(columns, events, {
      onRow,
      emptyState: empty({ iconName: 'shield', title: t('没有符合条件的记录'), text: t('尝试放宽时间范围或调整筛选条件') }),
    })
    if (renderedTable instanceof Node) tableHost.replaceChildren(renderedTable)
    else tableHost.replaceChildren()
    tbody = tableHost.querySelector('tbody')
    more.classList.toggle('hidden', !hasMore)
  }
  const load = async (): Promise<void> => {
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
      const rows = await api<OverviewAuditEvent[]>('GET', query(), undefined, { signal: controller.signal })
      if (version !== filterVersion || controller.signal.aborted || ctx.signal?.aborted) return
      events = rows
      hasMore = rows.length === PAGE
      draw()
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted || ctx.signal?.aborted) return
      if (version === filterVersion && (!isApiError(error) || error.status !== 401)) {
        tableHost.replaceChildren(callout('bad', error instanceof Error ? error.message : String(error)))
      }
    } finally {
      if (loadController === controller) loadController = undefined
    }
  }
  more.addEventListener('click', () => {
    void busy(more, async () => {
      if (!hasMore || ctx.signal?.aborted) return
      const version = filterVersion
      moreController?.abort()
      const controller = new AbortController()
      moreController = controller
      try {
        const older = await api<OverviewAuditEvent[]>('GET', query(events.at(-1)?.seq), undefined, { signal: controller.signal })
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
    })
  })
  const verify = button(t('校验日志完整性'), {
    iconName: 'shield',
    onclick: () => {
      void busy(verify, async () => {
        const res = await api<AuditVerifyResponse>('GET', '/admin/api/audit/verify', undefined, { timeoutMs: 120_000 })
        integrity.replaceChildren(res.ok
          ? badge(tf('校验通过：共 {n} 条记录，链路完整', { n: res.events ?? 0 }), 'ok')
          : badge(tf('完整性校验失败：第 {n} 条记录起数据异常', { n: res.brokenAt ?? 0 }), 'bad'))
      })
    },
  })
  const runAuditExport = (btn: HTMLButtonElement, format: 'csv' | 'json', filename: string): void => {
    void busy(btn, async () => {
      try {
        await apiDownload(exportUrl(format), filename)
      } catch (error) {
        if (!isApiError(error) || error.status !== 401) {
          toast(error instanceof Error && error.message ? error.message : t('导出失败'), 'bad')
        }
      }
    })
  }
  const exportCsvBtn = button(t('导出 CSV'), {
    iconName: 'download',
    onclick: () => {
      runAuditExport(exportCsvBtn, 'csv', 'audit-log.csv')
    },
  })
  const exportJsonBtn = button(t('导出 JSON（含防篡改校验）'), {
    iconName: 'download',
    onclick: () => {
      runAuditExport(exportJsonBtn, 'json', 'audit-log.json')
    },
  })

  const fromInput = h('input', {
    type: 'date',
    'aria-label': t('开始日期'),
    onchange: (e: Event) => {
      filters.from = (e.target as HTMLInputElement).value
      void load()
    },
  })
  const toInput = h('input', {
    type: 'date',
    'aria-label': t('结束日期'),
    onchange: (e: Event) => {
      filters.to = (e.target as HTMLInputElement).value
      void load()
    },
  })
  customRangeHost.append(fromInput, h('span', { class: 'muted' }, '—'), toInput)

  const actionSelectNode = select(ACTION_GROUPS, filters.action, (value) => {
    filters.action = value
    if (filters.preset !== 'all') {
      filters.preset = 'all'
      renderPresets()
    }
    void load()
  }, t('事件类型'))

  const presetHost = h('div', { class: 'segmented small', role: 'group', 'aria-label': t('快捷筛选') })
  const renderPresets = (): void => {
    const items: Array<['all' | 'risk' | 'denied', string]> = [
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

  const actorPicker = orgTreePopover({
    orgName: orgDisplayName(ctx.me.organization?.name ?? ''),
    departments,
    users,
    value: filters.actor ? { type: 'user', id: filters.actor } : { type: 'tenant', id: '' },
    allowTenant: true,
    allowDepartment: false,
    allowUser: true,
    placeholder: t('全部人员'),
    onSelect: (picked) => {
      filters.actor = picked?.type === 'user' ? picked.id : ''
      void load()
    },
  })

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
          searchBox(t('按关键词、对象或详情搜索'), (value) => {
            filters.q = value
            clearTimeout(searchTimer)
            searchTimer = setTimeout(() => { void load() }, 250)
          }, filters.q),
          select([['1', t('最近 24 小时')], ['7', t('最近 7 天')], ['30', t('最近 30 天')], ['custom', t('自定义日期')], ['', t('全部时间')]], filters.days, (value) => {
            filters.days = value
            customRangeHost.classList.toggle('hidden', value !== 'custom')
            void load()
          }, t('时间范围')),
          customRangeHost,
          h('span', { class: 'spacer' }),
          result),
        h('div', { class: 'toolbar toolbar-secondary' },
          actionSelectNode,
          actorPicker,
          select([['', t('全部来源')], ['server', t('服务端')], ['client', t('客户端')]], filters.source, (value) => { filters.source = value; void load() }, t('来源'))),
        tableHost,
      ],
      foot: more,
    }),
  ])
  await load()
}

function detail(event: OverviewAuditEvent, actor: string, targetText = ''): Promise<unknown> {
  return auditEventDrawer(event, {
    title: actionLabel(event.action),
    actor,
    targetLabel: targetText || event.target || '—',
    sourceLabel: event.source === 'client' ? t('客户端上报') : t('服务端记录'),
    showAuditLink: false,
  })
}
