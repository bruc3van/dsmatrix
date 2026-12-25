// Limits on the built-in gateway: company, department and per-person budgets, and what happens when one is spent.
import { lang, t, tf } from './i18n.js'
import { api } from './api.js'
import { METRIC_LABEL, PERIOD_LABEL, meter, quotaAmount } from './format.js'
import { badge, busy, button, callout, confirmAction, empty, field, h, openDialog, orgDisplayName, pageHead, panel, select, setFieldError, table, toast } from './ui.js'
import { orgTreePicker } from './org-tree.js'
import { usageNavTabs } from './page-usage.js'

export const SCOPE_LABEL = { tenant: t('全公司合计'), department: t('部门合计'), member_default: t('每位成员（默认）'), user: t('指定成员') }

export function quotaTargetLabel(quota, mcpName) {
  if (quota.targetType === 'mcp') {
    return quota.targetId ? 'MCP · ' + (mcpName?.get(quota.targetId) ?? quota.targetId) : t('全部代理 MCP')
  }
  return t('模型')
}

export function scopeName(quota, people, departments) {
  if (quota.scopeType === 'department') return tf('{d}（部门合计）', { d: departments.get(quota.scopeId) ?? quota.scopeId })
  if (quota.scopeType === 'user') return people.get(quota.scopeId)?.name ?? quota.scopeId
  return SCOPE_LABEL[quota.scopeType]
}

export function actionText(quota, modelName) {
  return quota.action === 'fallback'
    ? tf('切换至 {m}', { m: modelName.get(quota.fallbackModel) ?? quota.fallbackModel })
    : t('暂停使用')
}

const quotaTimePartsFormatters = new Map()
const quotaResetFormatters = new Map()

function getQuotaTimePartsFormatter(timeZone) {
  let fmt = quotaTimePartsFormatters.get(timeZone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
    quotaTimePartsFormatters.set(timeZone, fmt)
  }
  return fmt
}

function getQuotaResetFormatter(locale, timeZone, midnight) {
  const key = locale + '|' + (timeZone || '') + '|' + (midnight ? 'd' : 'dt')
  let fmt = quotaResetFormatters.get(key)
  if (fmt === undefined) {
    const options = midnight
      ? { month: 'short', day: 'numeric', ...(timeZone ? { timeZone } : {}) }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) }
    try {
      fmt = new Intl.DateTimeFormat(locale, options)
    } catch {
      fmt = new Intl.DateTimeFormat(locale, midnight ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }
    quotaResetFormatters.set(key, fmt)
  }
  return fmt
}

export function resetText(reset, timeZone) {
  if (!reset) return t('动态统计')
  const at = new Date(reset)
  let midnight = at.getHours() === 0 && at.getMinutes() === 0
  if (timeZone) {
    try {
      const parts = getQuotaTimePartsFormatter(timeZone).formatToParts(at)
      const hh = parts.find(p => p.type === 'hour')?.value
      const mm = parts.find(p => p.type === 'minute')?.value
      midnight = (hh === '00' || hh === '24') && mm === '00'
    } catch {}
  }
  const locale = lang === 'en' ? 'en' : 'zh-CN'
  return tf('{at} 重置', { at: getQuotaResetFormatter(locale, timeZone, midnight).format(at) })
}

export async function render(ctx) {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [overview, users, departments, catalog, mcps] = await Promise.all([
    api('GET', '/admin/api/quotas', undefined, reqOpts), api('GET', '/admin/api/users', undefined, reqOpts), api('GET', '/admin/api/departments', undefined, reqOpts), api('GET', '/admin/api/catalog', undefined, reqOpts), api('GET', '/admin/api/mcps', undefined, reqOpts),
  ])
  const people = new Map(users.map(user => [user.id, user]))
  const deptName = new Map(departments.map(dep => [dep.id, dep.name]))
  const modelName = new Map(catalog.models.map(model => [model.id, model.name]))
  const mcpName = new Map(mcps.map(item => [item.id, item.title]))
  const writable = ctx.canWrite()
  const order = { tenant: 0, department: 1, member_default: 2, user: 3 }
  const rows = [...overview].sort((a, b) => order[a.quota.scopeType] - order[b.quota.scopeType])
  const watch = []
  for (const item of overview) {
    if (item.quota.scopeType === 'member_default') for (const person of item.people) watch.push({ userId: person.userId, used: person.used, quota: item.quota, reset: item.reset })
    if (item.quota.scopeType === 'user' && item.used >= item.quota.amount * 0.8) watch.push({ userId: item.quota.scopeId, used: item.used, quota: item.quota, reset: item.reset })
  }
  watch.sort((a, b) => b.used / b.quota.amount - a.used / a.quota.amount)

  const remove = async (quota) => {
    if (!await confirmAction({ title: t('删除额度规则？'), text: t('删除后规则将立即失效，已记录的用量数据不受影响'), confirmLabel: t('删除') })) return
    await busy(null, async () => { await api('DELETE', '/admin/api/quotas/' + quota.id); toast(t('已删除额度')); ctx.refresh() })
  }

  const hasCostQuota = rows.some(item => item.quota.metric === 'cost')
  const unpricedEnabled = catalog.models.filter(model => model.enabled && (model.prices.input === null || model.prices.output === null))
  const scopeLink = (quota) => {
    const label = scopeName(quota, people, deptName)
    if (quota.scopeType === 'department' && quota.scopeId) return h('a', { class: 'cell-title', href: '#/members?department=' + encodeURIComponent(quota.scopeId) }, label)
    if (quota.scopeType === 'user' && quota.scopeId) return h('a', { class: 'cell-title', href: '#/members/' + encodeURIComponent(quota.scopeId) }, label)
    return h('div', { class: 'cell-title' }, label)
  }
  const quotaPresets = writable && ctx.me.gateway === 'direct' && rows.length === 0 && h('div', { class: 'flow-banner' },
    h('div', { class: 'flow-banner-text' },
      h('div', { class: 'flow-banner-title' }, t('推荐起步配置')),
      h('div', { class: 'flow-banner-sub' }, t('建议先设置人均月度预算，再按需添加全公司预算或请求频率限制'))),
    h('div', { class: 'flow-banner-actions' },
    button(t('人均 ¥100 / 月'), { kind: 'small', onclick: () => quotaDialog(ctx, { users, departments, catalog, mcps }, undefined, { scopeType: 'member_default', period: 'month', metric: 'cost', amount: 100, action: 'block' }) }),
    button(t('全公司 ¥5,000 / 月'), { kind: 'small', onclick: () => quotaDialog(ctx, { users, departments, catalog, mcps }, undefined, { scopeType: 'tenant', period: 'month', metric: 'cost', amount: 5000, action: 'block' }) }),
    button(t('限流 30 次 / 分钟'), { kind: 'small', onclick: () => quotaDialog(ctx, { users, departments, catalog, mcps }, undefined, { scopeType: 'member_default', period: 'minute', metric: 'requests', amount: 30, action: 'block' }) })))

  ctx.render([{ label: t('用量与额度') }], [
    pageHead({
      title: t('用量与额度'),
      actions: writable && rows.length > 0 ? [button(t('新建额度'), { kind: 'primary', iconName: 'plus', onclick: () => quotaDialog(ctx, { users, departments, catalog, mcps }) })] : [],
    }),
    usageNavTabs('quotas'),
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
          h('div', { class: 'cell-sub' }, PERIOD_LABEL[item.quota.period] + ' / ' + METRIC_LABEL[item.quota.metric])) },
        { label: t('上限'), className: 'num', cell: item => quotaAmount(item.quota.metric, item.quota.amount) },
        { label: t('当前用量'), cell: item => item.used === null
          ? h('div', { class: 'cell-sub' }, item.people.length === 0 ? t('无人超过 80%') : tf('{n} 人超过 80%', { n: item.people.length }))
          : h('div', { class: 'quota-use' }, meter(item.used, item.quota.amount), h('div', { class: 'cell-sub' }, quotaAmount(item.quota.metric, item.used))) },
        { label: t('下次重置'), cell: item => h('div', { class: 'cell-sub' }, resetText(item.reset, ctx.me?.timeZone)) },
        { label: t('超限处理'), cell: item => badge(actionText(item.quota, modelName), item.quota.action === 'fallback' ? 'plain' : 'bad') },
        { label: '', className: 'right', cell: item => writable && h('div', { class: 'row-actions' },
          button(t('编辑'), { kind: 'small ghost', onclick: () => quotaDialog(ctx, { users, departments, catalog, mcps }, item.quota) }),
          button(t('删除'), { kind: 'small ghost', onclick: () => remove(item.quota) })) },
      ], rows, { emptyState: empty({ iconName: 'gauge', title: t('暂无额度规则'), text: t('未设置额度时不限制用量，可按公司、部门或成员设定预算上限'), action: writable && button(t('新建额度'), { kind: 'primary', iconName: 'plus', onclick: () => quotaDialog(ctx, { users, departments, catalog, mcps }) }) }) }),
    }),
    panel({
      title: t('额度预警'),
      description: t('个人用量达到 80% 及以上'),
      flush: true,
      body: table([
        { label: t('成员'), cell: row => h('a', { href: '#/members/' + row.userId }, people.get(row.userId)?.name ?? row.userId) },
        { label: t('额度'), cell: row => h('div', { class: 'title-line' }, badge(quotaTargetLabel(row.quota, mcpName), row.quota.targetType === 'mcp' ? 'ok' : 'plain'), h('span', {}, PERIOD_LABEL[row.quota.period] + ' ' + quotaAmount(row.quota.metric, row.quota.amount))) },
        { label: t('当前用量'), cell: row => h('div', { class: 'quota-use' }, meter(row.used, row.quota.amount), h('div', { class: 'cell-sub' }, quotaAmount(row.quota.metric, row.used))) },
        { label: t('状态'), cell: row => row.used >= row.quota.amount ? badge(row.quota.action === 'fallback' ? t('已降级') : t('已达上限'), row.quota.action === 'fallback' ? 'warn' : 'bad') : badge(t('接近上限'), 'warn') },
      ], watch, { emptyState: empty({ iconName: 'check', title: t('暂无预警成员') }) }),
    }),
  ])
}

export function quotaDialog(ctx, { users, departments, catalog, mcps = [] }, quota, preset = {}) {
  const draft = quota
    ? { ...quota, targetType: quota.targetType ?? 'llm', targetId: quota.targetId ?? null, amount: quota.metric === 'cost' ? quota.amount / 1e6 : quota.amount }
    : { targetType: 'llm', targetId: null, scopeType: 'member_default', scopeId: null, period: 'month', metric: 'cost', amount: '', action: 'block', fallbackModel: null, ...preset }
  const pristine = JSON.stringify(draft)
  return openDialog({
    title: quota ? t('编辑额度') : t('新建额度'),
    isDirty: () => JSON.stringify(draft) !== pristine,
    build: (close) => {
      const host = h('div')
      const scopeError = h('div', { class: 'error', role: 'alert' })
      const amountError = h('div', { class: 'error', role: 'alert' })
      const fallbackError = h('div', { class: 'error', role: 'alert' })
      let amountInput = null
      let fallbackSelect = null
      const save = button(t('保存'), { kind: 'primary', onclick: () => busy(save, async () => {
        const parsedAmount = draft.amount === '' ? NaN : Number(draft.amount)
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
        let firstInvalid = null
        const scopeMissing = (body.scopeType === 'department' || body.scopeType === 'user') && !body.scopeId
        setFieldError(null, scopeError, scopeMissing ? (body.scopeType === 'department' ? t('请选择部门') : t('请选择成员')) : '')
        if (scopeMissing) firstInvalid ??= host.querySelector('.org-picker input, .org-picker-row')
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
        ctx.refresh()
      }) })
      const unit = () => (draft.targetType === 'mcp' ? t('次') : draft.metric === 'cost' ? t('元') : draft.metric === 'tokens' ? 'Token' : t('次'))
      const activeUsers = users.filter(user => user.status === 'active')
      const proxiedMcps = mcps.filter(item => item.proxy && item.config?.transport === 'streamable-http')
      const mcpOptions = [['', t('全部代理 MCP（合并计算）')], ...proxiedMcps.map(item => [item.id, item.title + ' / ' + item.id])]
      if (draft.targetId && !proxiedMcps.some(item => item.id === draft.targetId)) {
        const existingMcp = mcps.find(item => item.id === draft.targetId)
        mcpOptions.push([draft.targetId, (existingMcp ? existingMcp.title + ' / ' : '') + draft.targetId])
      }
      const draw = () => {
        const isMcp = draft.targetType === 'mcp'
        amountInput = h('input', {
          type: 'number', min: '0', step: !isMcp && draft.metric === 'cost' ? '0.01' : '1', value: draft.amount,
          oninput: (event) => { draft.amount = event.target.value; setFieldError(amountInput, amountError, '') },
        })
        fallbackSelect = !isMcp && draft.action === 'fallback'
          ? select([['', t('选择模型')], ...catalog.models.filter(model => model.enabled).map(model => [model.id, model.name + ' / ' + model.id])], draft.fallbackModel ?? '', (value) => { draft.fallbackModel = value || null; setFieldError(fallbackSelect, fallbackError, '') }, t('备用模型'))
          : null
        host.replaceChildren(...[
          field(t('管控对象'), select([['llm', t('模型调用')], ['mcp', t('MCP 调用')]], draft.targetType, (value) => {
            draft.targetType = value
            if (value === 'mcp') {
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
          isMcp && field(t('目标 MCP'), select(mcpOptions, draft.targetId ?? '', (value) => { draft.targetId = value || null }, t('目标 MCP')),
            proxiedMcps.length === 0
              ? h('span', {}, t('当前暂无开启服务端代理的 MCP，'), h('a', { href: '#/mcps', onclick: () => close() }, t('前往 MCP 库开启')))
              : t('仅统计工具调用（tools/call），查询工具列表不计入额度')),
          field(t('适用范围'), select(Object.entries(SCOPE_LABEL), draft.scopeType, (value) => { draft.scopeType = value; draft.scopeId = null; setFieldError(null, scopeError, ''); draw() }, t('适用范围')),
            { tenant: t('全公司所有人的用量合并计算'), department: t('该部门及下级部门所有人的用量合并计算'), member_default: t('每位成员分别计算，适合设置人均上限'), user: t('仅对该成员生效，优先于人均默认上限') }[draft.scopeType]),
          draft.scopeType === 'department' && field(t('部门'), orgTreePicker({
            orgName: orgDisplayName(ctx.me.organization.name),
            departments,
            users: [],
            mode: 'single',
            allowTenant: false,
            allowDepartment: true,
            allowUser: false,
            compact: true,
            selected: draft.scopeId ? [{ type: 'department', id: draft.scopeId }] : [],
            onChange: (items) => { draft.scopeId = items[0]?.id || null; setFieldError(null, scopeError, '') },
          }).element, null, scopeError),
          draft.scopeType === 'user' && field(t('成员'), orgTreePicker({
            orgName: orgDisplayName(ctx.me.organization.name),
            departments,
            users: activeUsers,
            mode: 'single',
            allowTenant: false,
            allowDepartment: false,
            allowUser: true,
            compact: true,
            selected: draft.scopeId ? [{ type: 'user', id: draft.scopeId }] : [],
            onChange: (items) => { draft.scopeId = items[0]?.id || null; setFieldError(null, scopeError, '') },
          }).element, null, scopeError),
          isMcp
            ? field(t('统计周期'), select(Object.entries(PERIOD_LABEL), draft.period, (value) => { draft.period = value }, t('统计周期')))
            : h('div', { class: 'field-row' },
              field(t('统计指标'), select(Object.entries(METRIC_LABEL), draft.metric, (value) => { draft.metric = value; setFieldError(amountInput, amountError, ''); draw() }, t('统计指标'))),
              field(t('统计周期'), select(Object.entries(PERIOD_LABEL), draft.period, (value) => { draft.period = value; draw() }, t('统计周期')))),
          field(tf('上限（{u}）', { u: unit() }), amountInput,
            isMcp
              ? t('达到上限后将拦截工具调用，并向模型返回超限提示')
              : draft.metric === 'cost'
                ? t('按模型库单价计算；未定价模型不计入费用')
                : draft.metric === 'tokens'
                  ? t('输入（含缓存命中）加输出的 Token 总量')
                  : draft.period === 'minute'
                    ? t('按分钟限制请求次数，适合防范脚本高频调用')
                    : t('按所选周期内的模型请求总次数统计'), amountError),
          !isMcp && field(t('超限处理'), select([['block', t('拦截请求并提示超限')], ['fallback', t('自动切换为备用模型')]], draft.action, (value) => { draft.action = value; setFieldError(fallbackSelect, fallbackError, ''); draw() }, t('超限处理'))),
          !isMcp && draft.action === 'fallback' && field(t('备用模型'), fallbackSelect,
            catalog.models.length === 0 ? t('请先在「模型库」中添加模型') : t('建议选择更经济的模型，让员工达到上限后仍可继续工作'), fallbackError),
        ].filter(Boolean))
      }
      draw()
      return { body: host, actions: [button(t('取消'), { onclick: () => close() }), save] }
    },
  })
}
