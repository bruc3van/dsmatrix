/**
 * Pure formatting helpers for employee-facing quota limits and reset times.
 * Keep zero external imports so standalone Settings (`Function.toString()`) and
 * preload UI share the exact same wording without duplicating logic.
 * @module dsmatrix/quota-format
 */

export interface QuotaShape {
  scopeType: 'tenant' | 'department' | 'member_default' | 'user'
  targetType: 'llm' | 'mcp'
  targetId: string | null
  period: 'minute' | '5h' | 'day' | 'week' | 'month'
  metric: 'tokens' | 'cost' | 'requests'
  amount: number
  used: number
  resetAt: string | null
  spent: boolean
  action: 'block' | 'fallback'
}

export function formatQuotaRuleLine(quota: QuotaShape, timeZone: string, english: boolean): { title: string; detail: string } {
  const periodLabel = ({
    minute: english ? 'per minute' : '每分钟',
    '5h': english ? 'per 5h' : '每 5 小时',
    day: english ? 'per day' : '每天',
    week: english ? 'per week' : '每周',
    month: english ? 'per month' : '每月',
  } as Record<string, string>)[quota.period] ?? quota.period

  const fmtVal = (val: number): string => {
    if (quota.metric === 'cost') return '¥' + (val / 1_000_000).toFixed(2)
    if (quota.metric === 'tokens') return val.toLocaleString('en-US') + ' tokens'
    return String(val) + (english ? ' requests' : ' 次')
  }

  let resetLabel = english ? 'Rolling' : '动态统计'
  if (quota.resetAt !== null) {
    try {
      const date = new Date(quota.resetAt)
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      }).formatToParts(date)
      const get = (type: string): string => parts.find(p => p.type === type)?.value ?? ''
      const dateStr = get('year') + '-' + get('month') + '-' + get('day')
      const timeStr = (get('hour') === '24' ? '00' : get('hour')) + ':' + get('minute')
      resetLabel = english
        ? 'Resets ' + dateStr + ' ' + timeStr + ' (' + timeZone + ')'
        : dateStr + ' ' + timeStr + '（' + timeZone + '）重置'
    } catch {
      resetLabel = english ? 'Resets ' + quota.resetAt : quota.resetAt + ' 重置'
    }
  }

  const scope = ({
    tenant: english ? 'Company' : '全公司',
    department: english ? 'Department' : '部门',
    member_default: english ? 'Each member' : '每位成员',
    user: english ? 'Personal' : '个人',
  } as Record<string, string>)[quota.scopeType] ?? quota.scopeType
  const target = quota.targetType === 'mcp' ? 'MCP' + (quota.targetId !== null ? ' · ' + quota.targetId : '') : (english ? 'Model' : '模型')
  const title = scope + ' · ' + target + ' · ' + periodLabel + ' ' + fmtVal(quota.amount)
  const usedPart = (english ? 'Used ' : '已用 ') + fmtVal(quota.used)
  const spentTag = quota.spent ? (quota.action === 'fallback' ? (english ? ' · Switched' : ' · 已降级') : (english ? ' · Reached' : ' · 已用完')) : ''
  return { title, detail: usedPart + spentTag + ' · ' + resetLabel }
}
