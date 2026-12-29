// Usage: requests, tokens and cost through the built-in gateway, by person, department, model and client.
import { t, tf } from './i18n.ts'
import { api, apiDownload, guardDownload, isApiError } from './api.ts'
import { compact, duration, full, percent, shareBar, shiftDay, yuan } from './format.ts'
import { badge, busy, button, empty, h, icon, orgDisplayName, pageHead, panel, select, table, tableRow, tabs, timestampCell, toast, usageNavTabs } from './ui.ts'
import type { Child, TableColumn } from './ui.ts'
import { orgTreePopover } from './org-tree.ts'
import { countQuotaAlerts, type QuotaOverviewItem } from './page-quotas.ts'
import type { ConsoleUserRecord, DepartmentRecord, ModelCatalogData, TargetRef } from './types.ts'

export interface UsageQueryContext {
  me: {
    today?: string
  }
  query: URLSearchParams
}

export interface UsagePageContext extends UsageQueryContext {
  me: {
    today?: string
    timeZone?: string
    gateway?: string
    organization?: {
      name: string
    } | null
  }
  signal?: AbortSignal
  replaceHash: (nextHash: string) => void
  render: (crumbs: readonly { label: string; href?: string }[], content: Child) => void
}

type UsageMeasure = 'cost' | 'tokens' | 'requests'
type ModelBreakdownKey = 'user' | 'department' | 'model' | 'client'
type McpBreakdownKey = 'mcp' | 'tool' | 'user' | 'department'

interface ModelUsageTotals {
  requests: number
  ok: number
  errors: number
  refused: number
  ttftP50: number | null
  tokens: number
  input: number
  output: number
  cacheRead: number
  costMicros: number
  unpriced: number
  people: number
}

interface ModelUsageBucket {
  key: string | null
  requests: number
  tokens: number
  costMicros: number
  errors: number
  refused: number
}

interface ModelUsageSummary {
  from: string
  to: string
  totals: ModelUsageTotals
  series: ModelUsageBucket[]
  byUser: ModelUsageBucket[]
  byDepartment: ModelUsageBucket[]
  byModel: ModelUsageBucket[]
  byClient: ModelUsageBucket[]
}

interface ModelUsageRequestRow {
  id: string
  started_at: number
  user_id: string
  model: string
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cost_micros: number
  ttft_ms: number | null
  duration_ms: number | null
  status: string
  fallback_from?: string | null
  error?: string | null
  http_status?: number | null
}

interface McpUsageTotals {
  calls: number
  ok: number
  errors: number
  refused: number
  avgDurationMs: number | null
  p50DurationMs: number | null
  p95DurationMs: number | null
  people: number
}

interface McpUsageBucket {
  key?: string | null
  toolName?: string
  mcpId?: string
  calls: number
  ok: number
  errors: number
  refused: number
  avgDurationMs: number | null
}

interface McpUsageSummary {
  from: string
  to: string
  totals: McpUsageTotals
  series: McpUsageBucket[]
  byMcp: McpUsageBucket[]
  byTool: McpUsageBucket[]
  byUser: McpUsageBucket[]
  byDepartment: McpUsageBucket[]
}

interface McpUsageRequestRow {
  id: string
  started_at: number
  user_id: string
  mcp_id: string
  tool_name?: string | null
  method: string
  duration_ms: number | null
  status: string
  error?: string | null
  http_status?: number | null
}

interface McpDirectoryEntry {
  id: string
  title?: string | null
}

const RANGES: readonly (readonly [string, string])[] = [['1', t('今天')], ['7', t('7 天')], ['30', t('30 天')], ['90', t('90 天')]]
const MEASURES: Record<UsageMeasure, string> = { cost: t('费用'), tokens: 'Token', requests: t('请求') }
const MEASURE_ENTRIES: readonly (readonly [UsageMeasure, string])[] = [
  ['cost', MEASURES.cost],
  ['tokens', MEASURES.tokens],
  ['requests', MEASURES.requests],
]
export const MODEL_USAGE_STATUS_FILTERS: readonly [string, string][] = [['', t('全部状态')], ['ok', t('成功')], ['error', t('失败')], ['refused', t('被拦截')], ['fallback', t('已降级')]]
export const MCP_USAGE_STATUS_FILTERS: readonly [string, string][] = [['', t('全部状态')], ['ok', t('成功')], ['error', t('失败')], ['refused', t('被拦截')]]

function isUsageMeasure(value: string | null): value is UsageMeasure {
  return value === 'cost' || value === 'tokens' || value === 'requests'
}

function isModelBreakdown(value: string | null): value is ModelBreakdownKey {
  return value === 'user' || value === 'department' || value === 'model' || value === 'client'
}

function isMcpBreakdown(value: string | null): value is McpBreakdownKey {
  return value === 'mcp' || value === 'tool' || value === 'user' || value === 'department'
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

function cursorOf(list: readonly { started_at: number; id: string }[]): string {
  const last = list.at(-1)
  return last === undefined ? '' : String(last.started_at) + ':' + last.id
}

/** The usage filter from the page's query: range plus optional person, department, model and outcome. */
export function usageQuery(ctx: UsageQueryContext): { range: string; params: URLSearchParams } {
  const rawRange = ctx.query.get('range')
  const range = rawRange !== null && RANGES.some(([value]) => value === rawRange) ? rawRange : '30'
  const to = ctx.me.today ?? new Date().toISOString().slice(0, 10)
  const params = new URLSearchParams({ from: shiftDay(to, -(Number(range) - 1)), to })
  for (const key of ['user', 'department', 'model']) {
    const val = ctx.query.get(key)
    if (val) params.set(key, val)
  }
  const status = ctx.query.get('status') ?? ''
  if (status && MODEL_USAGE_STATUS_FILTERS.some(([value]) => value === status)) params.set('status', status)
  return { range, params }
}

export async function render(ctx: UsagePageContext): Promise<void> {
  if (ctx.me.gateway !== 'direct') {
    ctx.render([{ label: t('用量与额度') }], [
      pageHead({ title: t('用量与额度') }),
      usageNavTabs('usage'),
      panel({ body: empty({ iconName: 'chart', title: t('需要启用服务端内置托管'), text: t('在服务端启用内置托管（DSMATRIX_GATEWAY=direct）后，所有模型请求与费用将记录在此。若使用 LiteLLM，请在 LiteLLM 控制台查看用量'), action: h('a', { class: 'btn', href: '#/models?section=gateway' }, t('查看配置')) }) }),
    ])
    return
  }
  const { range, params } = usageQuery(ctx)
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [summary, users, departments, catalog, quotas] = await Promise.all([
    api<ModelUsageSummary>('GET', '/admin/api/usage/summary?' + params.toString(), undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts),
    api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts).catch((): QuotaOverviewItem[] => []),
  ])
  const usageTabs = usageNavTabs('usage', countQuotaAlerts(quotas))
  const people = new Map(users.map(user => [user.id, user]))
  const deptName = new Map(departments.map(dep => [dep.id, dep.name]))
  const modelName = new Map<string, string>(
    catalog.models.flatMap((model): [string, string][] => (model.name ? [[model.id, model.name]] : [])),
  )
  const totals = summary.totals
  const viewQuery = new URLSearchParams(ctx.query)
  const here = (changes: Record<string, string | null>): string => {
    const next = new URLSearchParams(viewQuery)
    for (const [key, value] of Object.entries(changes)) {
      if (value === '' || value === null) next.delete(key)
      else next.set(key, value)
    }
    return '#/usage' + (next.toString() ? '?' + next.toString() : '')
  }
  const go = (changes: Record<string, string | null>): void => { location.hash = here(changes) }
  const initialMeasure = viewQuery.get('measure')
  let measure: UsageMeasure = isUsageMeasure(initialMeasure) ? initialMeasure : 'cost'
  const initialBreakdown = viewQuery.get('by')
  let breakdown: ModelBreakdownKey = isModelBreakdown(initialBreakdown) ? initialBreakdown : 'user'
  const filtered = ['user', 'department', 'model', 'status'].some(key => params.has(key))

  const queryUser = ctx.query.get('user')
  const queryDepartment = ctx.query.get('department')
  const orgFilterValue: TargetRef = queryUser
    ? { type: 'user', id: queryUser }
    : queryDepartment
      ? { type: 'department', id: queryDepartment }
      : { type: 'tenant', id: '' }

  const rangeLinks = RANGES.map(([value, label]) => h('a', { href: here({ range: value }), class: value === range ? 'active' : null, 'aria-current': value === range ? 'true' : null }, label))
  const clearLink = filtered ? h('a', { class: 'btn ghost', href: here({ user: '', department: '', model: '', status: '' }) }, icon('x'), t('清除筛选')) : null
  const modelOptions: [string, string][] = [
    ['', t('全部模型')],
    ...[...new Set([
      ...catalog.models.map(model => model.id),
      ...summary.byModel.map(row => row.key).filter((key): key is string => Boolean(key)),
    ])].map((id): [string, string] => [id, modelName.get(id) ?? id]),
  ]
  const filters = h('div', { class: 'filters' },
    h('div', { class: 'segmented', role: 'group', 'aria-label': t('时间范围') }, rangeLinks),
    orgTreePopover({
      orgName: orgDisplayName(ctx.me.organization?.name),
      departments,
      users,
      value: orgFilterValue,
      onSelect: (item) => {
        if (item?.type === 'department') go({ department: item.id, user: '' })
        else if (item?.type === 'user') go({ user: item.id, department: '' })
        else go({ department: '', user: '' })
      },
    }),
    select(modelOptions, ctx.query.get('model') ?? '', (value) => { go({ model: value }) }, t('模型')),
    clearLink,
    h('span', { class: 'spacer' }),
    h('span', { class: 'faint' }, summary.from === summary.to ? summary.to : summary.from + ' — ' + summary.to))

  const kpi = (label: string, value: string, sub?: string, tone?: string): HTMLDivElement =>
    h('div', { class: 'kpi' + (tone ? ' ' + tone : '') }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), sub && h('div', { class: 'kpi-sub' }, sub))
  const kpis = h('div', { class: 'kpis' },
    kpi(t('请求'), full(totals.requests), tf('成功率 {p}', { p: percent(totals.ok, totals.requests) }) + ' / ' + t('首字延迟') + ' ' + duration(totals.ttftP50)),
    kpi('Token', compact(totals.tokens), tf('输入 {i} / 输出 {o}', { i: compact(totals.input + totals.cacheRead), o: compact(totals.output) })),
    kpi(t('费用'), yuan(totals.costMicros), totals.unpriced > 0 ? tf('{n} 次请求使用了未定价模型', { n: full(totals.unpriced) }) : t('按模型库单价估算'), totals.unpriced > 0 ? 'warn' : ''),
    kpi(t('活跃成员'), full(totals.people), totals.refused > 0 ? tf('被拦截 {n} 次', { n: full(totals.refused) }) : t('无拦截请求')))

  const chartHost = h('div')
  const breakdownTableHost = h('div')
  const breakdownTabItems: readonly { id: ModelBreakdownKey; label: string }[] = [
    { id: 'user', label: t('按成员') },
    { id: 'department', label: t('按部门') },
    { id: 'model', label: t('按模型') },
    { id: 'client', label: t('按客户端') },
  ]
  const measureLinks = MEASURE_ENTRIES.map(([value, label]) => h('a', { href: here({ measure: value }), class: value === measure ? 'active' : null }, label))
  const breakdownTabsNav = tabs(breakdownTabItems.map(item => ({ ...item, href: here({ by: item.id }) })), breakdown)
  const breakdownTabLinks = [...breakdownTabsNav.querySelectorAll<HTMLAnchorElement>('a')]

  const drawTrendAndBreakdown = (): void => {
    chartHost.replaceChildren(trendChart(summary, measure))
    const breakdownRows = { user: summary.byUser, department: summary.byDepartment, model: summary.byModel, client: summary.byClient }[breakdown]
    const nameOf = (row: ModelUsageBucket): Child => {
      if (breakdown === 'user') {
        const key = row.key ?? ''
        return h('a', { href: '#/members/' + key }, people.get(key)?.name ?? key)
      }
      if (breakdown === 'department') {
        return row.key === null ? h('span', { class: 'faint' }, t('未分配部门')) : h('a', { href: here({ department: row.key }) }, deptName.get(row.key) ?? row.key)
      }
      if (breakdown === 'model') {
        const key = row.key ?? ''
        return h('a', { href: here({ model: key }) }, h('div', { class: 'cell-title' }, modelName.get(key) ?? key), modelName.has(key) && h('div', { class: 'cell-sub mono' }, key))
      }
      return row.key === null ? h('span', { class: 'faint' }, t('未知')) : row.key
    }
    const shareBase = measure === 'cost' ? totals.costMicros : measure === 'tokens' ? totals.tokens : totals.requests
    const shareOf = (row: ModelUsageBucket): number => (measure === 'cost' ? row.costMicros : measure === 'tokens' ? row.tokens : row.requests)
    replaceWithChild(breakdownTableHost, table([
      { label: { user: t('成员'), department: t('部门'), model: t('模型'), client: t('客户端') }[breakdown], cell: nameOf },
      { label: t('请求'), className: 'num', cell: row => full(row.requests) },
      { label: 'Token', className: 'num', cell: row => compact(row.tokens) },
      { label: t('费用'), className: 'num', cell: row => yuan(row.costMicros) },
      { label: t('失败 / 拦截'), className: 'num', cell: row => (row.errors + row.refused > 0 ? h('span', { class: 'bad-text' }, full(row.errors) + ' / ' + full(row.refused)) : h('span', { class: 'faint' }, '0 / 0')) },
      { label: tf('占比（{m}）', { m: MEASURES[measure] }), cell: row => shareBar(shareOf(row), shareBase, percent(shareOf(row), shareBase)) },
    ], breakdownRows.slice(0, 20)))
  }

  const syncViewLinks = (): void => {
    RANGES.forEach(([value], idx) => rangeLinks[idx]?.setAttribute('href', here({ range: value })))
    clearLink?.setAttribute('href', here({ user: '', department: '', model: '', status: '' }))
    MEASURE_ENTRIES.forEach(([value], idx) => {
      const link = measureLinks[idx]
      if (!link) return
      link.setAttribute('href', here({ measure: value }))
      link.classList.toggle('active', value === measure)
    })
    breakdownTabItems.forEach((item, idx) => {
      const link = breakdownTabLinks[idx]
      if (!link) return
      link.setAttribute('href', here({ by: item.id }))
      const active = item.id === breakdown
      link.classList.toggle('active', active)
      if (active) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    })
  }

  MEASURE_ENTRIES.forEach(([value], idx) => {
    measureLinks[idx]?.addEventListener('click', (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      if (measure === value) return
      measure = value
      viewQuery.set('measure', value)
      syncViewLinks()
      drawTrendAndBreakdown()
      ctx.replaceHash(here({}))
    })
  })
  breakdownTabItems.forEach((item, idx) => {
    breakdownTabLinks[idx]?.addEventListener('click', (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      if (breakdown === item.id) return
      breakdown = item.id
      viewQuery.set('by', item.id)
      syncViewLinks()
      drawTrendAndBreakdown()
      ctx.replaceHash(here({}))
    })
  })
  drawTrendAndBreakdown()

  const emptyContent: Child[] = [
    panel({ body: empty({ iconName: 'chart', title: t('暂无请求记录'), text: t('调整时间范围或筛选条件') }) }),
  ]
  if (totals.requests === 0 && filtered) {
    emptyContent.push(await requestsPanel(ctx, params, people, modelName, here))
  }

  ctx.render([{ label: t('用量与额度') }], [
    pageHead({
      title: t('用量与额度'),
      actions: totals.requests > 0 ? [h('a', {
        class: 'btn',
        href: '/admin/api/usage/export?' + params.toString(),
        download: 'usage.csv',
        onclick: (event: MouseEvent) => {
          event.preventDefault()
          const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
          void guardDownload(target, () => apiDownload('/admin/api/usage/export?' + params.toString(), 'usage.csv')).catch((error: unknown) => {
            if (!isApiError(error) || error.status !== 401) {
              toast((error instanceof Error && error.message) || t('导出失败'), 'bad')
            }
          })
        },
      }, icon('download'), t('导出 CSV'))] : [],
    }),
    usageTabs,
    filters,
    totals.requests === 0
      ? emptyContent
      : [
        kpis,
        panel({
          title: t('趋势'),
          actions: [h('div', { class: 'segmented small', role: 'group', 'aria-label': t('指标') }, measureLinks)],
          body: chartHost,
        }),
        panel({
          title: t('分布'),
          flush: true,
          body: [
            h('div', { class: 'toolbar' }, breakdownTabsNav),
            breakdownTableHost,
          ],
        }),
        await requestsPanel(ctx, params, people, modelName, here),
      ],
  ])
}

/** Daily bars for the chosen measure; missing days show as empty. */
function trendChart(summary: ModelUsageSummary, measure: UsageMeasure): HTMLDivElement {
  const byDay = new Map(summary.series.map(row => [row.key ?? '', row]))
  const days: string[] = []
  for (let day = summary.from; day <= summary.to; day = shiftDay(day, 1)) days.push(day)
  const value = (row: ModelUsageBucket | undefined): number => (row === undefined ? 0 : measure === 'cost' ? row.costMicros : measure === 'tokens' ? row.tokens : row.requests)
  const max = Math.max(1, ...days.map(day => value(byDay.get(day))))
  const formatAxis = (v: number): string => (measure === 'cost' ? yuan(v) : measure === 'tokens' ? compact(v) + ' Token' : full(Math.round(v)) + ' ' + t('次'))
  const columns = days.map(day => {
    const row = byDay.get(day)
    const bar = h('span', { class: 'chart-bar' })
    bar.style.height = String(value(row) / max * 100) + '%'
    return h('div', { class: 'chart-col', 'data-tooltip': day + '\n' + t('请求') + ' ' + full(row?.requests ?? 0) + '\nToken ' + full(row?.tokens ?? 0) + '\n' + t('费用') + ' ' + yuan(row?.costMicros ?? 0) }, bar)
  })
  const firstDay = days[0]
  const midDay = days[Math.floor((days.length - 1) / 2)]
  const lastDay = days[days.length - 1]
  const ticks: string[] = days.length <= 1
    ? days
    : [firstDay, midDay, lastDay].filter((day): day is string => day !== undefined)
  return h('div', { class: 'chart', role: 'img', 'aria-label': t('每日用量趋势') },
    h('div', { class: 'chart-scale' }, h('span', {}, formatAxis(max)), h('span', {}, formatAxis(max / 2)), h('span', {}, measure === 'cost' ? yuan(0) : '0')),
    h('div', { class: 'chart-plot' }, h('div', { class: 'chart-grid' }, h('i'), h('i'), h('i')), h('div', { class: 'chart-cols' }, columns)),
    h('div', { class: 'chart-axis' }, ticks.map(day => h('span', {}, day.slice(5)))))
}

export function usageStatusMeta(status: string | null | undefined): { label: string; tone: string } {
  if (status === 'ok') return { label: t('成功'), tone: 'ok' }
  if (status === 'refused') return { label: t('被拦截'), tone: 'warn' }
  if (status === 'error') return { label: t('失败'), tone: 'bad' }
  return { label: status || t('未知'), tone: 'plain' }
}

const ERROR_TEXT: Record<string, string> = {
  model_not_allowed: t('未授权该模型'),
  model_disabled: t('模型已停用'),
  quota_exceeded: t('已达额度上限'),
  no_upstream: t('未配置模型服务商'),
  upstream_unreachable: t('无法连接服务商'),
  stream_interrupted: t('响应流中断'),
}

function detailFilterControls(
  ctx: UsagePageContext,
  people: ReadonlyMap<string, ConsoleUserRecord>,
  here: (changes: Record<string, string | null>) => string,
  statusOptions: readonly [string, string][],
  status: string,
): Child[] {
  const go = (changes: Record<string, string | null>): void => { location.hash = here(changes) }
  const currentUserId = ctx.query.get('user') ?? ''
  const currentUser = currentUserId ? people.get(currentUserId) ?? null : null
  const controls: Child[] = [
    select(statusOptions, status, value => { go({ status: value }) }, t('状态'), 'small'),
  ]
  if (currentUser) {
    controls.push(button(tf('成员：{name}', { name: currentUser.name }), {
      kind: 'small',
      iconName: 'x',
      onclick: () => { go({ user: '' }) },
    }))
  }
  return controls
}

async function requestsPanel(
  ctx: UsagePageContext,
  params: URLSearchParams,
  people: ReadonlyMap<string, ConsoleUserRecord>,
  modelName: ReadonlyMap<string, string>,
  here: (changes: Record<string, string | null>) => string,
): Promise<HTMLElement> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const rawStatus = ctx.query.get('status')
  const status = rawStatus !== null && MODEL_USAGE_STATUS_FILTERS.some(([value]) => value === rawStatus) ? rawStatus : ''
  const query = new URLSearchParams(params)
  query.set('limit', '12')
  const rows = await api<ModelUsageRequestRow[]>('GET', '/admin/api/usage/requests?' + query.toString(), undefined, reqOpts)
  const host = h('div')
  const result = h('span', { class: 'result' })
  const columns: TableColumn<ModelUsageRequestRow>[] = [
    { label: t('时间'), cell: row => timestampCell(row.started_at, ctx.me.timeZone) },
    { label: t('成员'), cell: row => h('a', { href: '#/members/' + row.user_id }, people.get(row.user_id)?.name ?? row.user_id) },
    { label: t('模型'), cell: row => h('div', { class: 'cell-title' }, modelName.get(row.model) ?? row.model) },
    { label: t('输入 / 输出（Token）'), className: 'num', cell: row => compact(row.input_tokens + row.cache_read_tokens) + ' / ' + compact(row.output_tokens) },
    { label: t('费用'), className: 'num', cell: row => yuan(row.cost_micros) },
    { label: t('首字 / 总耗时'), className: 'num', cell: row => duration(row.ttft_ms) + ' / ' + duration(row.duration_ms) },
    { label: t('状态'), cell: row => {
      const meta = usageStatusMeta(row.status)
      const errKey = row.error
      const detail = row.status === 'ok'
        ? (row.fallback_from ? tf('从 {m} 降级', { m: modelName.get(row.fallback_from) ?? row.fallback_from }) : '')
        : (errKey !== null && errKey !== undefined ? (ERROR_TEXT[errKey] ?? errKey) : 'HTTP ' + String(row.http_status ?? ''))
      return h('div', {},
        h('div', { class: 'title-line' }, badge(meta.label, meta.tone), row.fallback_from && badge(t('已降级'), 'warn')),
        detail && h('div', { class: 'cell-sub' }, detail))
    } },
  ]
  let tbody: HTMLTableSectionElement | null = null
  const moreWrap = h('div', { class: 'panel-more' })
  let cursor = cursorOf(rows)
  const more: HTMLButtonElement = button(t('加载更多'), {
    kind: 'small',
    onclick: () => {
      void busy(more, async () => {
        const next = await api<ModelUsageRequestRow[]>('GET', '/admin/api/usage/requests?' + query.toString() + '&cursor=' + encodeURIComponent(cursor), undefined, reqOpts)
        rows.push(...next)
        cursor = cursorOf(rows)
        if (tbody && next.length > 0) {
          const frag = document.createDocumentFragment()
          for (const row of next) frag.append(tableRow(columns, row))
          tbody.append(frag)
          result.textContent = tf('{n} 条', { n: rows.length })
          moreWrap.classList.toggle('hidden', next.length !== 12)
        } else if (tbody) {
          moreWrap.classList.toggle('hidden', next.length !== 12)
        } else {
          draw(next.length === 12)
        }
      })
    },
  })
  moreWrap.append(more)
  const draw = (hasMore: boolean): void => {
    result.textContent = tf('{n} 条', { n: rows.length })
    replaceWithChild(host, table(columns, rows, { emptyState: empty({ iconName: 'check', title: t('没有符合条件的请求') }) }), moreWrap)
    tbody = host.querySelector('tbody')
    moreWrap.classList.toggle('hidden', !hasMore)
  }
  draw(rows.length === 12)
  return panel({
    title: t('请求明细'),
    flush: true,
    body: [h('div', { class: 'toolbar' }, ...detailFilterControls(ctx, people, here, MODEL_USAGE_STATUS_FILTERS, status), h('span', { class: 'spacer' }), result), host],
  })
}

// ---------- MCP usage ----------

const MCP_ERROR_TEXT: Record<string, string> = {
  mcp_not_allowed: t('未授权该 MCP'),
  mcp_disabled: t('MCP 服务已停用'),
  quota_exceeded: t('已达调用次数上限'),
  upstream_unreachable: t('无法连接目标服务'),
  stream_interrupted: t('响应流中断'),
  tool_error: t('工具返回错误'),
  metering_unavailable: t('计量服务暂不可用'),
}

function mcpUsageQuery(ctx: UsageQueryContext): { range: string; params: URLSearchParams } {
  const rawRange = ctx.query.get('range')
  const range = rawRange !== null && RANGES.some(([value]) => value === rawRange) ? rawRange : '30'
  const to = ctx.me.today ?? new Date().toISOString().slice(0, 10)
  const params = new URLSearchParams({ from: shiftDay(to, -(Number(range) - 1)), to })
  for (const key of ['user', 'department', 'mcp']) {
    const val = ctx.query.get(key)
    if (val) params.set(key, val)
  }
  const status = ctx.query.get('status') ?? ''
  if (status && MCP_USAGE_STATUS_FILTERS.some(([value]) => value === status)) params.set('status', status)
  return { range, params }
}

export async function renderMcp(ctx: UsagePageContext): Promise<void> {
  if (ctx.me.gateway !== 'direct') {
    ctx.render([{ label: t('用量与额度') }], [
      pageHead({ title: t('用量与额度') }),
      usageNavTabs('mcp'),
      panel({ body: empty({ iconName: 'chart', title: t('需要启用服务端内置托管'), text: t('在服务端启用内置托管（DSMATRIX_GATEWAY=direct）并为 MCP 开启服务端代理后，工具调用次数、耗时与成功率将记录在此'), action: h('a', { class: 'btn', href: '#/mcps' }, t('前往 MCP 库')) }) }),
    ])
    return
  }
  const { range, params } = mcpUsageQuery(ctx)
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [summary, users, departments, mcps, quotas] = await Promise.all([
    api<McpUsageSummary>('GET', '/admin/api/usage/mcp/summary?' + params.toString(), undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<McpDirectoryEntry[]>('GET', '/admin/api/mcps', undefined, reqOpts),
    api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts).catch((): QuotaOverviewItem[] => []),
  ])
  const usageTabs = usageNavTabs('mcp', countQuotaAlerts(quotas))
  const people = new Map(users.map(user => [user.id, user]))
  const deptName = new Map(departments.map(dep => [dep.id, dep.name]))
  const mcpTitle = new Map<string, string>(
    mcps.flatMap((item): [string, string][] => (item.title ? [[item.id, item.title]] : [])),
  )
  const totals = summary.totals
  const viewQuery = new URLSearchParams(ctx.query)
  const here = (changes: Record<string, string | null>): string => {
    const next = new URLSearchParams(viewQuery)
    for (const [key, value] of Object.entries(changes)) {
      if (value === '' || value === null) next.delete(key)
      else next.set(key, value)
    }
    return '#/usage/mcp' + (next.toString() ? '?' + next.toString() : '')
  }
  const go = (changes: Record<string, string | null>): void => { location.hash = here(changes) }
  const initialBreakdown = viewQuery.get('by')
  let breakdown: McpBreakdownKey = isMcpBreakdown(initialBreakdown) ? initialBreakdown : 'mcp'
  const filtered = ['user', 'department', 'mcp', 'status'].some(key => params.has(key))
  const queryUser = ctx.query.get('user')
  const queryDepartment = ctx.query.get('department')
  const orgFilterValue: TargetRef = queryUser
    ? { type: 'user', id: queryUser }
    : queryDepartment
      ? { type: 'department', id: queryDepartment }
      : { type: 'tenant', id: '' }

  const rangeLinks = RANGES.map(([value, label]) => h('a', { href: here({ range: value }), class: value === range ? 'active' : null, 'aria-current': value === range ? 'true' : null }, label))
  const clearLink = filtered ? h('a', { class: 'btn ghost', href: here({ user: '', department: '', mcp: '', status: '' }) }, icon('x'), t('清除筛选')) : null
  const mcpOptions: [string, string][] = [
    ['', t('全部 MCP')],
    ...[...new Set([
      ...mcps.map(item => item.id),
      ...summary.byMcp.map(row => row.key).filter((key): key is string => Boolean(key)),
    ])].map((id): [string, string] => [id, mcpTitle.get(id) ?? id]),
  ]
  const filters = h('div', { class: 'filters' },
    h('div', { class: 'segmented', role: 'group', 'aria-label': t('时间范围') }, rangeLinks),
    orgTreePopover({
      orgName: orgDisplayName(ctx.me.organization?.name),
      departments,
      users,
      value: orgFilterValue,
      onSelect: (item) => {
        if (item?.type === 'department') go({ department: item.id, user: '' })
        else if (item?.type === 'user') go({ user: item.id, department: '' })
        else go({ department: '', user: '' })
      },
    }),
    select(mcpOptions, ctx.query.get('mcp') ?? '', (value) => { go({ mcp: value }) }, 'MCP'),
    clearLink,
    h('span', { class: 'spacer' }),
    h('span', { class: 'faint' }, summary.from === summary.to ? summary.to : summary.from + ' — ' + summary.to))

  const kpi = (label: string, value: string, sub?: string, tone?: string): HTMLDivElement =>
    h('div', { class: 'kpi' + (tone ? ' ' + tone : '') }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), sub && h('div', { class: 'kpi-sub' }, sub))
  const kpis = h('div', { class: 'kpis' },
    kpi(t('工具调用'), full(totals.calls), tf('成功率 {p}', { p: percent(totals.ok, totals.calls) })),
    kpi(t('平均耗时'), duration(totals.avgDurationMs), 'P50 ' + duration(totals.p50DurationMs) + ' / P95 ' + duration(totals.p95DurationMs)),
    kpi(t('活跃成员'), full(totals.people), totals.ok > 0 ? tf('成功 {n} 次', { n: full(totals.ok) }) : t('暂无成功调用')),
    kpi(t('失败 / 拦截'), full(totals.errors) + ' / ' + full(totals.refused), totals.refused > 0 ? tf('含限额或权限拦截 {n} 次', { n: full(totals.refused) }) : t('无失败或拦截'), totals.errors + totals.refused > 0 ? 'warn' : ''))

  const breakdownTableHost = h('div')
  const breakdownTabItems: readonly { id: McpBreakdownKey; label: string }[] = [
    { id: 'mcp', label: t('按 MCP') },
    { id: 'tool', label: t('按工具') },
    { id: 'user', label: t('按成员') },
    { id: 'department', label: t('按部门') },
  ]
  const breakdownTabsNav = tabs(breakdownTabItems.map(item => ({ ...item, href: here({ by: item.id }) })), breakdown)
  const breakdownTabLinks = [...breakdownTabsNav.querySelectorAll<HTMLAnchorElement>('a')]

  const drawBreakdown = (): void => {
    const breakdownRows = { mcp: summary.byMcp, tool: summary.byTool, user: summary.byUser, department: summary.byDepartment }[breakdown]
    const nameOf = (row: McpUsageBucket): Child => {
      if (breakdown === 'mcp') {
        const key = row.key ?? ''
        return h('a', { href: here({ mcp: key }) }, h('div', { class: 'cell-title' }, mcpTitle.get(key) ?? key), mcpTitle.has(key) && h('div', { class: 'cell-sub mono' }, key))
      }
      if (breakdown === 'tool') {
        const mcpId = row.mcpId ?? ''
        return h('div', {}, h('div', { class: 'cell-title mono' }, row.toolName ?? ''), h('div', { class: 'cell-sub' }, mcpTitle.get(mcpId) ?? mcpId))
      }
      if (breakdown === 'user') {
        const key = row.key ?? ''
        return h('a', { href: '#/members/' + key }, people.get(key)?.name ?? key)
      }
      return row.key === null || row.key === undefined ? h('span', { class: 'faint' }, t('未分配部门')) : h('a', { href: here({ department: row.key }) }, deptName.get(row.key) ?? row.key)
    }
    replaceWithChild(breakdownTableHost, table([
      { label: { mcp: 'MCP', tool: t('工具'), user: t('成员'), department: t('部门') }[breakdown], cell: nameOf },
      { label: t('调用次数'), className: 'num', cell: row => full(row.calls) },
      { label: t('成功率'), className: 'num', cell: row => percent(row.ok, row.calls) },
      { label: t('失败 / 拦截'), className: 'num', cell: row => (row.errors + row.refused > 0 ? h('span', { class: 'bad-text' }, full(row.errors) + ' / ' + full(row.refused)) : h('span', { class: 'faint' }, '0 / 0')) },
      { label: t('平均耗时'), className: 'num', cell: row => duration(row.avgDurationMs) },
      { label: t('占比'), cell: row => shareBar(row.calls, totals.calls, percent(row.calls, totals.calls)) },
    ], breakdownRows.slice(0, 20)))
  }

  breakdownTabItems.forEach((item, idx) => {
    breakdownTabLinks[idx]?.addEventListener('click', (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      if (breakdown === item.id) return
      breakdown = item.id
      viewQuery.set('by', item.id)
      RANGES.forEach(([value], rIdx) => rangeLinks[rIdx]?.setAttribute('href', here({ range: value })))
      clearLink?.setAttribute('href', here({ user: '', department: '', mcp: '', status: '' }))
      breakdownTabItems.forEach((entry, tIdx) => {
        const link = breakdownTabLinks[tIdx]
        if (!link) return
        link.setAttribute('href', here({ by: entry.id }))
        const active = entry.id === breakdown
        link.classList.toggle('active', active)
        if (active) link.setAttribute('aria-current', 'page')
        else link.removeAttribute('aria-current')
      })
      drawBreakdown()
      ctx.replaceHash(here({}))
    })
  })
  drawBreakdown()

  const emptyContent: Child[] = [
    panel({ body: empty({
      iconName: 'chart',
      title: t('暂无 MCP 调用记录'),
      text: filtered ? t('调整时间范围或筛选条件') : t('在「MCP 库」中为远程 MCP 开启服务端代理后，工具调用记录将显示在此'),
      action: filtered ? null : h('a', { class: 'btn', href: '#/mcps' }, t('前往 MCP 库')),
    }) }),
  ]
  if (totals.calls === 0 && filtered) {
    emptyContent.push(await mcpRequestsPanel(ctx, params, people, mcpTitle, here))
  }

  ctx.render([{ label: t('用量与额度') }], [
    pageHead({
      title: t('用量与额度'),
      actions: totals.calls > 0 ? [h('a', {
        class: 'btn',
        href: '/admin/api/usage/mcp/export?' + params.toString(),
        download: 'mcp-usage.csv',
        onclick: (event: MouseEvent) => {
          event.preventDefault()
          const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
          void guardDownload(target, () => apiDownload('/admin/api/usage/mcp/export?' + params.toString(), 'mcp-usage.csv')).catch((error: unknown) => {
            if (!isApiError(error) || error.status !== 401) {
              toast((error instanceof Error && error.message) || t('导出失败'), 'bad')
            }
          })
        },
      }, icon('download'), t('导出 CSV'))] : [],
    }),
    usageTabs,
    filters,
    totals.calls === 0
      ? emptyContent
      : [
        kpis,
        panel({ title: t('调用趋势'), body: mcpTrendChart(summary) }),
        panel({
          title: t('分布'),
          flush: true,
          body: [
            h('div', { class: 'toolbar' }, breakdownTabsNav),
            breakdownTableHost,
          ],
        }),
        await mcpRequestsPanel(ctx, params, people, mcpTitle, here),
      ],
  ])
}

function mcpTrendChart(summary: McpUsageSummary): HTMLDivElement {
  const byDay = new Map(summary.series.map(row => [row.key ?? '', row]))
  const days: string[] = []
  for (let day = summary.from; day <= summary.to; day = shiftDay(day, 1)) days.push(day)
  const max = Math.max(1, ...days.map(day => byDay.get(day)?.calls ?? 0))
  const formatAxis = (v: number): string => full(Math.round(v)) + ' ' + t('次')
  const columns = days.map(day => {
    const row = byDay.get(day)
    const bar = h('span', { class: 'chart-bar' })
    bar.style.height = String((row?.calls ?? 0) / max * 100) + '%'
    return h('div', { class: 'chart-col', 'data-tooltip': day + '\n' + t('调用次数') + ' ' + full(row?.calls ?? 0) + '\n' + t('成功') + ' ' + full(row?.ok ?? 0) }, bar)
  })
  const firstDay = days[0]
  const midDay = days[Math.floor((days.length - 1) / 2)]
  const lastDay = days[days.length - 1]
  const ticks: string[] = days.length <= 1
    ? days
    : [firstDay, midDay, lastDay].filter((day): day is string => day !== undefined)
  return h('div', { class: 'chart', role: 'img', 'aria-label': t('每日 MCP 调用趋势') },
    h('div', { class: 'chart-scale' }, h('span', {}, formatAxis(max)), h('span', {}, formatAxis(max / 2)), h('span', {}, '0')),
    h('div', { class: 'chart-plot' }, h('div', { class: 'chart-grid' }, h('i'), h('i'), h('i')), h('div', { class: 'chart-cols' }, columns)),
    h('div', { class: 'chart-axis' }, ticks.map(day => h('span', {}, day.slice(5)))))
}

async function mcpRequestsPanel(
  ctx: UsagePageContext,
  params: URLSearchParams,
  people: ReadonlyMap<string, ConsoleUserRecord>,
  mcpTitle: ReadonlyMap<string, string>,
  here: (changes: Record<string, string | null>) => string,
): Promise<HTMLElement> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const rawStatus = ctx.query.get('status')
  const status = rawStatus !== null && MCP_USAGE_STATUS_FILTERS.some(([value]) => value === rawStatus) ? rawStatus : ''
  const query = new URLSearchParams(params)
  query.set('limit', '12')
  const rows = await api<McpUsageRequestRow[]>('GET', '/admin/api/usage/mcp/requests?' + query.toString(), undefined, reqOpts)
  const host = h('div')
  const result = h('span', { class: 'result' })
  const columns: TableColumn<McpUsageRequestRow>[] = [
    { label: t('时间'), cell: row => timestampCell(row.started_at, ctx.me.timeZone) },
    { label: t('成员'), cell: row => h('a', { href: '#/members/' + row.user_id }, people.get(row.user_id)?.name ?? row.user_id) },
    { label: 'MCP', cell: row => h('div', {},
      h('div', { class: 'cell-title' }, mcpTitle.get(row.mcp_id) ?? row.mcp_id),
      mcpTitle.has(row.mcp_id) && h('div', { class: 'cell-sub mono' }, row.mcp_id)) },
    { label: t('工具'), cell: row => (row.tool_name ? h('span', { class: 'mono' }, row.tool_name) : h('span', { class: 'faint' }, row.method)) },
    { label: t('耗时'), className: 'num', cell: row => (row.status === 'refused' ? '—' : duration(row.duration_ms)) },
    { label: t('状态'), cell: row => {
      const meta = usageStatusMeta(row.status)
      const errKey = row.error
      const detail = row.status === 'ok'
        ? ''
        : (errKey !== null && errKey !== undefined ? (MCP_ERROR_TEXT[errKey] ?? errKey) : 'HTTP ' + String(row.http_status ?? ''))
      return h('div', {}, badge(meta.label, meta.tone), detail && h('div', { class: 'cell-sub' }, detail))
    } },
  ]
  let tbody: HTMLTableSectionElement | null = null
  const moreWrap = h('div', { class: 'panel-more' })
  let cursor = cursorOf(rows)
  const more: HTMLButtonElement = button(t('加载更多'), {
    kind: 'small',
    onclick: () => {
      void busy(more, async () => {
        const next = await api<McpUsageRequestRow[]>('GET', '/admin/api/usage/mcp/requests?' + query.toString() + '&cursor=' + encodeURIComponent(cursor), undefined, reqOpts)
        rows.push(...next)
        cursor = cursorOf(rows)
        if (tbody && next.length > 0) {
          const frag = document.createDocumentFragment()
          for (const row of next) frag.append(tableRow(columns, row))
          tbody.append(frag)
          result.textContent = tf('{n} 条', { n: rows.length })
          moreWrap.classList.toggle('hidden', next.length !== 12)
        } else if (tbody) {
          moreWrap.classList.toggle('hidden', next.length !== 12)
        } else {
          draw(next.length === 12)
        }
      })
    },
  })
  moreWrap.append(more)
  const draw = (hasMore: boolean): void => {
    result.textContent = tf('{n} 条', { n: rows.length })
    replaceWithChild(host, table(columns, rows, { emptyState: empty({ iconName: 'check', title: t('没有符合条件的调用') }) }), moreWrap)
    tbody = host.querySelector('tbody')
    moreWrap.classList.toggle('hidden', !hasMore)
  }
  draw(rows.length === 12)
  return panel({
    title: t('调用明细'),
    flush: true,
    body: [h('div', { class: 'toolbar' }, ...detailFilterControls(ctx, people, here, MCP_USAGE_STATUS_FILTERS, status), h('span', { class: 'spacer' }), result), host],
  })
}
