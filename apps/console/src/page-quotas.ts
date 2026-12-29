// Limits on the built-in gateway: company, department and per-person budgets, and what happens when one is spent.
import { lang, t, tf } from './i18n.ts'
import { api } from './api.ts'
import { METRIC_LABEL, PERIOD_LABEL, meter, quotaAmount } from './format.ts'
import { badge, busy, button, callout, confirmAction, empty, field, h, openDialog, orgDisplayName, pageHead, panel, select, setFieldError, table, toast, usageNavTabs } from './ui.ts'
import type { Child } from './ui.ts'
import { orgTreePicker } from './org-tree.ts'
import type { CatalogModelRecord, ConsoleContext, ConsoleMe, ConsoleUserRecord, DepartmentRecord, ModelCatalogData } from './types.ts'

export type QuotaTargetType = 'llm' | 'mcp'
export type QuotaScopeType = 'tenant' | 'department' | 'member_default' | 'user'
export type QuotaPeriod = 'minute' | '5h' | 'day' | 'week' | 'month'
export type QuotaMetric = 'tokens' | 'cost' | 'requests'
export type QuotaAction = 'block' | 'fallback'

export interface QuotaRecord {
  id: string
  targetType?: QuotaTargetType
  targetId?: string | null
  scopeType: QuotaScopeType
  scopeId: string | null
  period: QuotaPeriod
  metric: QuotaMetric
  amount: number
  action: QuotaAction
  fallbackModel: string | null
}

export interface QuotaWatchPerson {
  userId: string
  used: number
}

export interface QuotaOverviewItem {
  quota: QuotaRecord
  used: number | null
  reset: number | string | null
  people: QuotaWatchPerson[]
  totalPeople?: number
}

export interface QuotaMcpItem {
  id: string
  title: string
  proxy?: boolean
  config?: {
    transport?: string
  } | null
}

export interface QuotaDialogResources {
  users: readonly ConsoleUserRecord[]
  departments: readonly DepartmentRecord[]
  catalog: {
    models: readonly CatalogModelRecord[]
  }
  mcps?: readonly QuotaMcpItem[]
  existingQuotas?: readonly QuotaRecord[]
}

export function countQuotaAlerts(overview: readonly Pick<QuotaOverviewItem, 'quota' | 'used' | 'people' | 'totalPeople'>[]): number {
  let alerts = 0
  for (const item of overview) {
    if (item.quota.scopeType === 'member_default') {
      alerts += item.totalPeople ?? item.people.length
    } else if (item.used !== null && item.quota.amount > 0 && item.used >= item.quota.amount * 0.8) {
      alerts += 1
    }
  }
  return alerts
}

export interface QuotaDraft {
  targetType: QuotaTargetType
  targetId: string | null
  scopeType: QuotaScopeType
  scopeId: string | null
  period: QuotaPeriod
  metric: QuotaMetric
  amount: number | string
  action: QuotaAction
  fallbackModel: string | null
}

export type QuotaDialogPreset = Partial<QuotaDraft>

export interface QuotaCrumb {
  label: string
  href?: string
}

export interface QuotaDialogContext {
  me: Pick<ConsoleMe, 'organization'>
  refresh: () => void | Promise<void>
}

export interface QuotaPageContext extends Omit<ConsoleContext, 'me' | 'signal' | 'query'> {
  me: ConsoleMe & { timeZone?: string }
  signal?: AbortSignal
  query?: URLSearchParams | string
  render: (crumbs: readonly QuotaCrumb[], content: Child) => void
}

interface QuotaWatchRow {
  userId?: string
  used: number
  quota: QuotaRecord
  reset: number | string | null
}

export const SCOPE_LABEL: Record<QuotaScopeType, string> = {
  tenant: t('全公司合计'),
  department: t('部门合计'),
  member_default: t('每位成员（默认）'),
  user: t('指定成员'),
}

function asTargetType(value: string): QuotaTargetType {
  return value === 'mcp' ? 'mcp' : 'llm'
}

function asScopeType(value: string): QuotaScopeType {
  if (value === 'tenant' || value === 'department' || value === 'member_default' || value === 'user') return value
  return 'member_default'
}

function asPeriod(value: string): QuotaPeriod {
  if (value === 'minute' || value === '5h' || value === 'day' || value === 'week' || value === 'month') return value
  return 'month'
}

function asMetric(value: string): QuotaMetric {
  if (value === 'tokens' || value === 'cost' || value === 'requests') return value
  return 'cost'
}

function asAction(value: string): QuotaAction {
  return value === 'fallback' ? 'fallback' : 'block'
}

export function quotaTargetLabel(
  quota: Pick<QuotaRecord, 'targetType' | 'targetId'>,
  mcpName?: ReadonlyMap<string, string> | null,
): string {
  if (quota.targetType === 'mcp') {
    return quota.targetId ? 'MCP · ' + (mcpName?.get(quota.targetId) ?? quota.targetId) : t('全部代理 MCP')
  }
  return t('模型')
}

export function scopeName(
  quota: Pick<QuotaRecord, 'scopeType' | 'scopeId'>,
  people: ReadonlyMap<string, Pick<ConsoleUserRecord, 'name'>>,
  departments: ReadonlyMap<string, string>,
): string {
  const scopeId = quota.scopeId ?? ''
  if (quota.scopeType === 'department') return tf('{d}（部门合计）', { d: departments.get(scopeId) ?? scopeId })
  if (quota.scopeType === 'user') return people.get(scopeId)?.name ?? scopeId
  return SCOPE_LABEL[quota.scopeType]
}

export function actionText(
  quota: Pick<QuotaRecord, 'action' | 'fallbackModel'>,
  modelName: ReadonlyMap<string, string>,
): string {
  if (quota.action === 'fallback') {
    const fallback = quota.fallbackModel ?? ''
    return tf('切换至 {m}', { m: modelName.get(fallback) ?? fallback })
  }
  return t('暂停使用')
}

const quotaTimePartsFormatters = new Map<string, Intl.DateTimeFormat>()
const quotaResetFormatters = new Map<string, Intl.DateTimeFormat>()

function getQuotaTimePartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = quotaTimePartsFormatters.get(timeZone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
    quotaTimePartsFormatters.set(timeZone, fmt)
  }
  return fmt
}

function tryFormatQuotaTimeParts(timeZone: string, at: Date): Intl.DateTimeFormatPart[] | null {
  try {
    return getQuotaTimePartsFormatter(timeZone).formatToParts(at)
  } catch (_invalidTimeZone) {
    // Invalid IANA time zone falls back to local hours/minutes midnight detection.
    return null
  }
}

function getQuotaResetFormatter(locale: string, timeZone: string | undefined, midnight: boolean): Intl.DateTimeFormat {
  const key = locale + '|' + (timeZone || '') + '|' + (midnight ? 'd' : 'dt')
  let fmt = quotaResetFormatters.get(key)
  if (fmt === undefined) {
    const baseOptions: Intl.DateTimeFormatOptions = midnight
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
    const options: Intl.DateTimeFormatOptions = timeZone ? { ...baseOptions, timeZone } : baseOptions
    try {
      fmt = new Intl.DateTimeFormat(locale, options)
    } catch (_invalidTimeZone) {
      fmt = new Intl.DateTimeFormat(locale, baseOptions)
    }
    quotaResetFormatters.set(key, fmt)
  }
  return fmt
}

export function resetText(reset: number | string | null | undefined, timeZone?: string | null): string {
  if (!reset) return t('动态统计')
  const at = new Date(reset)
  let midnight = at.getHours() === 0 && at.getMinutes() === 0
  if (timeZone) {
    const parts = tryFormatQuotaTimeParts(timeZone, at)
    if (parts !== null) {
      const hh = parts.find(p => p.type === 'hour')?.value
      const mm = parts.find(p => p.type === 'minute')?.value
      midnight = (hh === '00' || hh === '24') && mm === '00'
    }
  }
  const locale = lang === 'en' ? 'en' : 'zh-CN'
  return tf('{at} 重置', { at: getQuotaResetFormatter(locale, timeZone ?? undefined, midnight).format(at) })
}

export async function render(ctx: QuotaPageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [overview, users, departments, catalog, mcps] = await Promise.all([
    api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts),
    api<QuotaMcpItem[]>('GET', '/admin/api/mcps', undefined, reqOpts),
  ])
  const people = new Map(users.map(user => [user.id, user]))
  const deptName = new Map(departments.map(dep => [dep.id, dep.name]))
  const modelName = new Map(catalog.models.map(model => [model.id, model.name ?? model.id]))
  const mcpName = new Map(mcps.map(item => [item.id, item.title]))
  const writable = ctx.canWrite()
  const order: Record<QuotaScopeType, number> = { tenant: 0, department: 1, member_default: 2, user: 3 }
  const rows = [...overview].sort((a, b) => order[a.quota.scopeType] - order[b.quota.scopeType])
  const watch: QuotaWatchRow[] = []
  for (const item of overview) {
    if (item.quota.scopeType === 'member_default') {
      for (const person of item.people) watch.push({ userId: person.userId, used: person.used, quota: item.quota, reset: item.reset })
    } else if (item.used !== null && item.quota.amount > 0 && item.used >= item.quota.amount * 0.8) {
      if (item.quota.scopeType === 'user' && item.quota.scopeId) {
        watch.push({ userId: item.quota.scopeId, used: item.used, quota: item.quota, reset: item.reset })
      } else if (item.quota.scopeType === 'tenant' || item.quota.scopeType === 'department') {
        watch.push({ used: item.used, quota: item.quota, reset: item.reset })
      }
    }
  }
  watch.sort((a, b) => b.used / b.quota.amount - a.used / a.quota.amount)

  const remove = async (quota: QuotaRecord): Promise<void> => {
    if (!await confirmAction({ title: t('删除额度规则？'), text: t('删除后规则将立即失效，已记录的用量数据不受影响'), confirmLabel: t('删除') })) return
    await busy(null, async () => {
      await api('DELETE', '/admin/api/quotas/' + quota.id)
      toast(t('已删除额度'))
      void ctx.refresh()
    })
  }

  const hasCostQuota = rows.some(item => item.quota.metric === 'cost')
  const unpricedEnabled = catalog.models.filter(model => Boolean(model.enabled) && (model.prices?.input == null || model.prices.output == null))
  const scopeLink = (quota: QuotaRecord): HTMLElement => {
    const label = scopeName(quota, people, deptName)
    if (quota.scopeType === 'department' && quota.scopeId) return h('a', { class: 'cell-title', href: '#/members?department=' + encodeURIComponent(quota.scopeId) }, label)
    if (quota.scopeType === 'user' && quota.scopeId) return h('a', { class: 'cell-title', href: '#/members/' + encodeURIComponent(quota.scopeId) }, label)
    return h('div', { class: 'cell-title' }, label)
  }
  const existingQuotas = overview.map(item => item.quota)
  const alertCount = countQuotaAlerts(overview)
  const quotaPresets = writable && ctx.me.gateway === 'direct' && rows.length === 0 && h('div', { class: 'flow-banner' },
    h('div', { class: 'flow-banner-text' },
      h('div', { class: 'flow-banner-title' }, t('推荐起步配置')),
      h('div', { class: 'flow-banner-sub' }, t('建议先设置人均月度预算，再按需添加全公司预算或请求频率限制'))),
    h('div', { class: 'flow-banner-actions' },
      button(t('人均 ¥100 / 月'), { kind: 'small', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, undefined, { scopeType: 'member_default', period: 'month', metric: 'cost', amount: 100, action: 'block' }) } }),
      button(t('全公司 ¥5,000 / 月'), { kind: 'small', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, undefined, { scopeType: 'tenant', period: 'month', metric: 'cost', amount: 5000, action: 'block' }) } }),
      button(t('限流 30 次 / 分钟'), { kind: 'small', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, undefined, { scopeType: 'member_default', period: 'minute', metric: 'requests', amount: 30, action: 'block' }) } })))

  ctx.render([{ label: t('用量与额度') }], [
    pageHead({
      title: t('用量与额度'),
      actions: writable && rows.length > 0 ? [button(t('新建额度'), { kind: 'primary', iconName: 'plus', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }) } })] : [],
    }),
    usageNavTabs('quotas', alertCount),
    ctx.me.gateway !== 'direct' && callout('warn', t('额度管控仅在内置托管模式下生效（DSMATRIX_GATEWAY=direct）')),
    ctx.me.gateway === 'direct' && hasCostQuota && unpricedEnabled.length > 0 && callout('warn', h('span', {},
      tf('模型库中有 {n} 个已启用模型尚未设置单价，它们的调用不会计入费用额度', { n: unpricedEnabled.length }), ' ',
      h('a', { href: '#/models' }, t('前往设置单价')))),
    quotaPresets,
    panel({
      title: t('额度规则'),
      flush: true,
      body: table([
        { label: t('适用范围'), cell: item => h('div', {},
          h('div', { class: 'title-line' }, scopeLink(item.quota), badge(quotaTargetLabel(item.quota, mcpName), item.quota.targetType === 'mcp' ? 'ok' : 'plain')),
          h('div', { class: 'cell-sub' }, (PERIOD_LABEL[item.quota.period] ?? item.quota.period) + ' / ' + (METRIC_LABEL[item.quota.metric] ?? item.quota.metric))) },
        { label: t('上限'), className: 'num', cell: item => quotaAmount(item.quota.metric, item.quota.amount) },
        { label: t('当前用量'), cell: item => {
          if (item.used === null) {
            const hitCount = item.totalPeople ?? item.people.length
            return h('div', { class: 'cell-sub' }, hitCount === 0 ? t('无人超过 80%') : tf('{n} 人超过 80%', { n: hitCount }))
          }
          return h('div', { class: 'quota-use' }, meter(item.used, item.quota.amount), h('div', { class: 'cell-sub' }, quotaAmount(item.quota.metric, item.used)))
        } },
        { label: t('下次重置'), cell: item => h('div', { class: 'cell-sub' }, resetText(item.reset, ctx.me.timeZone)) },
        { label: t('超限处理'), cell: item => badge(actionText(item.quota, modelName), item.quota.action === 'fallback' ? 'plain' : 'bad') },
        { label: '', className: 'right', cell: item => writable && h('div', { class: 'row-actions' },
          button(t('编辑'), { kind: 'small ghost', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, item.quota) } }),
          button(t('删除'), { kind: 'small ghost', onclick: () => { void remove(item.quota) } })) },
      ], rows, { emptyState: empty({ iconName: 'gauge', title: t('暂无额度规则'), text: t('未设置额度时不限制用量，可按公司、部门或成员设定预算上限'), action: writable && button(t('新建额度'), { kind: 'primary', iconName: 'plus', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }) } }) }) }),
    }),
    panel({
      title: t('额度预警'),
      description: t('用量达到 80% 及以上的全公司、部门或成员'),
      flush: true,
      body: table([
        { label: t('对象'), cell: row => row.userId
          ? h('a', { href: '#/members/' + row.userId }, people.get(row.userId)?.name ?? row.userId)
          : scopeLink(row.quota) },
        { label: t('额度'), cell: row => h('div', { class: 'title-line' }, badge(quotaTargetLabel(row.quota, mcpName), row.quota.targetType === 'mcp' ? 'ok' : 'plain'), h('span', {}, (PERIOD_LABEL[row.quota.period] ?? row.quota.period) + ' ' + quotaAmount(row.quota.metric, row.quota.amount))) },
        { label: t('当前用量'), cell: row => h('div', { class: 'quota-use' }, meter(row.used, row.quota.amount), h('div', { class: 'cell-sub' }, quotaAmount(row.quota.metric, row.used))) },
        { label: t('状态'), cell: row => row.used >= row.quota.amount ? badge(row.quota.action === 'fallback' ? t('已降级') : t('已达上限'), row.quota.action === 'fallback' ? 'warn' : 'bad') : badge(t('接近上限'), 'warn') },
      ], watch, { emptyState: empty({ iconName: 'check', title: t('暂无预警项') }) }),
    }),
  ])
}

function departmentChain(departmentId: string | null | undefined, departments: readonly DepartmentRecord[]): Set<string> {
  const byId = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  const chain = new Set<string>()
  let current = departmentId ?? null
  for (let guard = 0; current && guard < 50; guard += 1) {
    if (chain.has(current)) break
    chain.add(current)
    current = byId.get(current)?.parent_id ?? null
  }
  return chain
}

function describeQuotaRule(
  rule: QuotaRecord,
  deptName: ReadonlyMap<string, string>,
  mcpName: ReadonlyMap<string, string>,
): string {
  const scope = rule.scopeType === 'department' && rule.scopeId
    ? tf('{d}（部门合计）', { d: deptName.get(rule.scopeId) ?? rule.scopeId })
    : rule.scopeType === 'user'
      ? t('个人规则')
      : SCOPE_LABEL[rule.scopeType]
  const targetPrefix = rule.targetType === 'mcp' ? quotaTargetLabel(rule, mcpName) + ' · ' : ''
  return targetPrefix + scope + ' · ' + (PERIOD_LABEL[rule.period] ?? rule.period) + ' ' + quotaAmount(rule.metric, rule.amount)
}

export interface UserQuotaInteractionResult {
  sameDefaults: QuotaRecord[]
  otherRules: QuotaRecord[]
}

function sameQuotaDimension(
  a: Pick<QuotaRecord, 'targetType' | 'targetId' | 'period' | 'metric'>,
  b: Pick<QuotaRecord, 'targetType' | 'targetId' | 'period' | 'metric'>,
): boolean {
  const aTarget = a.targetType ?? 'llm'
  const bTarget = b.targetType ?? 'llm'
  const aTargetId = aTarget === 'mcp' ? (a.targetId ?? null) : null
  const bTargetId = bTarget === 'mcp' ? (b.targetId ?? null) : null
  return aTarget === bTarget && aTargetId === bTargetId && a.period === b.period && a.metric === b.metric
}

export function analyzeUserQuotaInteractions(
  draft: Pick<QuotaDraft, 'targetType' | 'targetId' | 'scopeType' | 'scopeId' | 'period' | 'metric'>,
  editingId: string | undefined,
  users: readonly Pick<ConsoleUserRecord, 'id' | 'department_id'>[],
  departments: readonly Pick<DepartmentRecord, 'id' | 'parent_id'>[],
  existingQuotas: readonly QuotaRecord[],
): UserQuotaInteractionResult {
  if (draft.scopeType !== 'user' || !draft.scopeId || existingQuotas.length === 0) {
    return { sameDefaults: [], otherRules: [] }
  }
  const targetUser = users.find(u => u.id === draft.scopeId)
  const deptIds = departmentChain(targetUser?.department_id, departments as readonly DepartmentRecord[])
  const normalizedDraft = {
    targetType: draft.targetType,
    targetId: draft.targetType === 'mcp' ? (draft.targetId || null) : null,
    period: draft.period,
    metric: draft.targetType === 'mcp' ? 'requests' as const : draft.metric,
  }
  const activeQuotas = existingQuotas.filter(q => q.id !== editingId)
  const ownUserRules = activeQuotas.filter(q => q.scopeType === 'user' && q.scopeId === draft.scopeId)
  const sameDefaults = activeQuotas.filter(q => q.scopeType === 'member_default' && sameQuotaDimension(q, normalizedDraft))
  const remainingDefaults = activeQuotas.filter(q => (
    q.scopeType === 'member_default'
    && !sameQuotaDimension(q, normalizedDraft)
    && !ownUserRules.some(own => sameQuotaDimension(own, q))
  ))
  const deptRules = activeQuotas.filter(q => q.scopeType === 'department' && q.scopeId !== null && deptIds.has(q.scopeId))
  const tenantRules = activeQuotas.filter(q => q.scopeType === 'tenant')
  return {
    sameDefaults,
    otherRules: [...ownUserRules, ...remainingDefaults, ...deptRules, ...tenantRules],
  }
}

function describeUserQuotaInteractions(
  draft: QuotaDraft,
  editingId: string | undefined,
  users: readonly ConsoleUserRecord[],
  departments: readonly DepartmentRecord[],
  mcpName: ReadonlyMap<string, string>,
  existingQuotas: readonly QuotaRecord[],
): HTMLElement | null {
  const { sameDefaults, otherRules } = analyzeUserQuotaInteractions(draft, editingId, users, departments, existingQuotas)
  if (sameDefaults.length === 0 && otherRules.length === 0) return null
  const deptName = new Map(departments.map(dep => [dep.id, dep.name]))
  const sep = lang === 'en' ? ', ' : '、'
  const sample = otherRules.slice(0, 2).map(q => describeQuotaRule(q, deptName, mcpName)).join(sep)
  if (sameDefaults.length > 0 && otherRules.length === 0) {
    if (sameDefaults.length === 1 && sameDefaults[0]) {
      return callout('info', tf('保存后将覆盖「{rule}」，仅对该成员生效', { rule: describeQuotaRule(sameDefaults[0], deptName, mcpName) }))
    }
    return callout('info', tf('保存后将覆盖 {n} 条同维度默认规则，仅对该成员生效', { n: sameDefaults.length }))
  }
  if (sameDefaults.length > 0) {
    return callout('info', otherRules.length > 2
      ? tf('保存后将覆盖同维度默认规则；该成员仍同时受「{sample}」等 {n} 条规则约束', { sample, n: otherRules.length })
      : tf('保存后将覆盖同维度默认规则；该成员仍同时受「{sample}」约束', { sample }))
  }
  return callout('info', otherRules.length > 2
    ? tf('该成员仍同时受「{sample}」等 {n} 条规则约束；个人额度仅覆盖同对象、同周期、同指标的「每位成员（默认）」规则', { sample, n: otherRules.length })
    : tf('该成员仍同时受「{sample}」约束；个人额度仅覆盖同对象、同周期、同指标的「每位成员（默认）」规则', { sample }))
}

export function quotaDialog(
  ctx: QuotaDialogContext,
  { users, departments, catalog, mcps = [], existingQuotas = [] }: QuotaDialogResources,
  quota?: QuotaRecord,
  preset: QuotaDialogPreset = {},
): Promise<boolean | undefined> {
  const focusAmountInitially = !quota && preset.scopeType === 'user' && Boolean(preset.scopeId) && Boolean(preset.period) && Boolean(preset.metric)
  const draft: QuotaDraft = quota
    ? { ...quota, targetType: quota.targetType ?? 'llm', targetId: quota.targetId ?? null, amount: quota.metric === 'cost' ? quota.amount / 1e6 : quota.amount }
    : { targetType: 'llm', targetId: null, scopeType: 'member_default', scopeId: null, period: 'month', metric: 'cost', amount: '', action: 'block', fallbackModel: null, ...preset }
  const mcpNameMap = new Map(mcps.map(item => [item.id, item.title]))
  const pristine = JSON.stringify(draft)
  const scopeHelp: Record<QuotaScopeType, string> = {
    tenant: t('全公司所有人的用量合并计算'),
    department: t('该部门及下级部门所有人的用量合并计算'),
    member_default: t('每位成员分别计算，适合设置人均上限'),
    user: t('仅对该成员生效，优先于人均默认上限'),
  }
  return openDialog<boolean>({
    title: quota ? t('编辑额度') : t('新建额度'),
    isDirty: () => JSON.stringify(draft) !== pristine,
    build: (close) => {
      const host = h('div')
      const interactionHintHost = h('div')
      const drawInteractionHint = (): void => {
        const hint = describeUserQuotaInteractions(draft, quota?.id, users, departments, mcpNameMap, existingQuotas)
        if (hint) interactionHintHost.replaceChildren(hint)
        else interactionHintHost.replaceChildren()
      }
      const scopeError = h('div', { class: 'error', role: 'alert' })
      const amountError = h('div', { class: 'error', role: 'alert' })
      const fallbackError = h('div', { class: 'error', role: 'alert' })
      let amountInput: HTMLInputElement | null = null
      let fallbackSelect: HTMLSelectElement | null = null
      const save = button(t('保存'), {
        kind: 'primary',
        onclick: () => {
          void busy(save, async () => {
            const parsedAmount = draft.amount === '' ? Number.NaN : Number(draft.amount)
            const isMcp = draft.targetType === 'mcp'
            const body = {
              targetType: draft.targetType,
              targetId: isMcp ? (draft.targetId || null) : null,
              scopeType: draft.scopeType,
              scopeId: draft.scopeId,
              period: draft.period,
              metric: isMcp ? 'requests' : draft.metric,
              amount: parsedAmount,
              action: isMcp ? 'block' : draft.action,
              fallbackModel: isMcp ? null : draft.fallbackModel,
            }
            let firstInvalid: HTMLElement | null = null
            const scopeMissing = (body.scopeType === 'department' || body.scopeType === 'user') && !body.scopeId
            setFieldError(null, scopeError, scopeMissing ? (body.scopeType === 'department' ? t('请选择部门') : t('请选择成员')) : '')
            if (scopeMissing) firstInvalid ??= host.querySelector<HTMLElement>('.org-picker input, .org-picker-row')
            let amountMsg = ''
            if (!Number.isFinite(body.amount) || body.amount <= 0) amountMsg = t('请填写大于 0 的上限')
            else if (body.metric !== 'cost' && !Number.isInteger(body.amount)) amountMsg = t('请填写正整数')
            if (setFieldError(amountInput, amountError, amountMsg)) firstInvalid ??= amountInput
            const missingFallback = body.action === 'fallback' && !body.fallbackModel
            if (setFieldError(fallbackSelect, fallbackError, missingFallback ? t('请选择备用模型') : '')) firstInvalid ??= fallbackSelect
            if (firstInvalid) { firstInvalid.focus(); return }
            if (quota) await api('PATCH', '/admin/api/quotas/' + quota.id, body)
            else await api('POST', '/admin/api/quotas', body)
            toast(t('已保存额度'))
            close(true)
            void ctx.refresh()
          })
        },
      })
      const unit = (): string => (draft.targetType === 'mcp' ? t('次') : draft.metric === 'cost' ? t('元') : draft.metric === 'tokens' ? 'Token' : t('次'))
      const activeUsers = users.filter(user => user.status === 'active')
      const proxiedMcps = mcps.filter(item => Boolean(item.proxy) && item.config?.transport === 'streamable-http')
      const mcpOptions: [string, string][] = [['', t('全部代理 MCP（合并计算）')], ...proxiedMcps.map((item): [string, string] => [item.id, item.title + ' / ' + item.id])]
      if (draft.targetId && !proxiedMcps.some(item => item.id === draft.targetId)) {
        const existingMcp = mcps.find(item => item.id === draft.targetId)
        mcpOptions.push([draft.targetId, (existingMcp ? existingMcp.title + ' / ' : '') + draft.targetId])
      }
      const draw = (): void => {
        const isMcp = draft.targetType === 'mcp'
        amountInput = h('input', {
          type: 'number',
          min: '0',
          step: !isMcp && draft.metric === 'cost' ? '0.01' : '1',
          value: draft.amount,
          ...(focusAmountInitially ? { 'data-modal-autofocus': '' } : {}),
          oninput: (event: Event) => {
            if (!(event.target instanceof HTMLInputElement)) return
            draft.amount = event.target.value
            setFieldError(amountInput, amountError, '')
          },
        })
        fallbackSelect = !isMcp && draft.action === 'fallback'
          ? select(
            [['', t('选择模型')], ...catalog.models.filter(model => Boolean(model.enabled)).map((model): [string, string] => [model.id, (model.name ?? model.id) + ' / ' + model.id])],
            draft.fallbackModel ?? '',
            (value) => { draft.fallbackModel = value || null; setFieldError(fallbackSelect, fallbackError, '') },
            t('备用模型'),
          )
          : null
        const nodes: HTMLElement[] = [
          field(t('管控对象'), select([['llm', t('模型调用')], ['mcp', t('MCP 调用')]], draft.targetType, (value) => {
            draft.targetType = asTargetType(value)
            if (draft.targetType === 'mcp') {
              draft.metric = 'requests'
              draft.action = 'block'
              draft.fallbackModel = null
            } else {
              draft.targetId = null
            }
            setFieldError(amountInput, amountError, '')
            setFieldError(fallbackSelect, fallbackError, '')
            draw()
          }, t('管控对象'))),
        ]
        if (isMcp) {
          nodes.push(field(t('目标 MCP'), select(mcpOptions, draft.targetId ?? '', (value) => { draft.targetId = value || null; drawInteractionHint() }, t('目标 MCP')),
            proxiedMcps.length === 0
              ? h('span', {}, t('当前暂无开启服务端代理的 MCP，'), h('a', { href: '#/mcps', onclick: () => { close() } }, t('前往 MCP 库开启')))
              : t('仅统计工具调用（tools/call），查询工具列表不计入额度')))
        }
        nodes.push(field(t('适用范围'), select(Object.entries(SCOPE_LABEL), draft.scopeType, (value) => {
          draft.scopeType = asScopeType(value)
          draft.scopeId = null
          setFieldError(null, scopeError, '')
          draw()
        }, t('适用范围')), scopeHelp[draft.scopeType]))
        if (draft.scopeType === 'department') {
          nodes.push(field(t('部门'), orgTreePicker({
            orgName: orgDisplayName(ctx.me.organization?.name),
            departments,
            users: [],
            mode: 'single',
            allowTenant: false,
            allowDepartment: true,
            allowUser: false,
            compact: true,
            selected: draft.scopeId ? [{ type: 'department', id: draft.scopeId }] : [],
            onChange: (items) => { draft.scopeId = items[0]?.id || null; setFieldError(null, scopeError, '') },
          }).element, null, scopeError))
        }
        if (draft.scopeType === 'user') {
          nodes.push(field(t('成员'), orgTreePicker({
            orgName: orgDisplayName(ctx.me.organization?.name),
            departments,
            users: activeUsers,
            mode: 'single',
            allowTenant: false,
            allowDepartment: false,
            allowUser: true,
            compact: true,
            selected: draft.scopeId ? [{ type: 'user', id: draft.scopeId }] : [],
            onChange: (items) => { draft.scopeId = items[0]?.id || null; setFieldError(null, scopeError, ''); drawInteractionHint() },
          }).element, null, scopeError))
        }
        nodes.push(isMcp
          ? field(t('统计周期'), select(Object.entries(PERIOD_LABEL), draft.period, (value) => { draft.period = asPeriod(value); drawInteractionHint() }, t('统计周期')))
          : h('div', { class: 'field-row' },
            field(t('统计指标'), select(Object.entries(METRIC_LABEL), draft.metric, (value) => {
              draft.metric = asMetric(value)
              setFieldError(amountInput, amountError, '')
              draw()
            }, t('统计指标'))),
            field(t('统计周期'), select(Object.entries(PERIOD_LABEL), draft.period, (value) => {
              draft.period = asPeriod(value)
              if (draft.metric === 'requests') draw()
              else drawInteractionHint()
            }, t('统计周期')))))
        nodes.push(field(tf('上限（{u}）', { u: unit() }), amountInput,
          isMcp
            ? t('达到上限后将拦截工具调用，并向模型返回超限提示')
            : draft.metric === 'cost'
              ? t('按模型库单价计算；未定价模型不计入费用')
              : draft.metric === 'tokens'
                ? t('输入（含缓存命中）加输出的 Token 总量')
                : draft.period === 'minute'
                  ? t('按分钟限制请求次数，适合防范脚本高频调用')
                  : t('按所选周期内的模型请求总次数统计'), amountError))
        if (!isMcp) {
          nodes.push(field(t('超限处理'), select([['block', t('拦截请求并提示超限')], ['fallback', t('自动切换为备用模型')]], draft.action, (value) => {
            draft.action = asAction(value)
            setFieldError(fallbackSelect, fallbackError, '')
            draw()
          }, t('超限处理'))))
          if (draft.action === 'fallback') {
            nodes.push(field(t('备用模型'), fallbackSelect,
              catalog.models.length === 0 ? t('请先在「模型库」中添加模型') : t('建议选择更经济的模型，让员工达到上限后仍可继续工作'), fallbackError))
          }
        }
        host.replaceChildren(...nodes)
        drawInteractionHint()
      }
      draw()
      return { body: h('div', {}, host, interactionHintHost), actions: [button(t('取消'), { onclick: () => { close() } }), save] }
    },
  })
}
