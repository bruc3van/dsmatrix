import { t, tf } from './i18n.ts'
import type { OutboundPolicySummary } from './types.ts'
import { badge, h } from './ui.ts'

export interface UpstreamTestResult {
  ok: boolean
  ms?: number
  models: string[]
  error?: string
  errorCode?: string
  blockedHost?: string
  status?: number
}

export function formatUpstreamProbeError(result: Pick<UpstreamTestResult, 'error' | 'errorCode' | 'blockedHost' | 'status'>): string {
  if (result.errorCode === 'upstream_blocked') {
    const host = result.blockedHost?.trim() || '<host:port>'
    return tf('私网地址已被服务端出站安全策略拦截；请运维在服务端 .env 中配置 DSMATRIX_ALLOWED_PRIVATE_HOSTS={host}（推荐）或 DSMATRIX_OUTBOUND_POLICY=intranet 后重启服务端', { host })
  }
  return result.error ?? 'HTTP ' + String(result.status ?? '')
}

export function renderOutboundPolicyMetric(policy: OutboundPolicySummary | undefined): HTMLElement | null {
  if (policy === undefined) return null
  if (policy.allowPrivateEndpoints || policy.mode === 'allow-all') {
    return h('div', { class: 'kb-quota-metric' },
      h('span', { class: 'kb-quota-metric-label' }, t('出站策略')),
      h('span', { class: 'kb-quota-metric-value' }, t('允许全部私网')),
      badge(t('高权限'), 'plain warn'))
  }
  if (policy.mode === 'intranet') {
    return h('div', { class: 'kb-quota-metric' },
      h('span', { class: 'kb-quota-metric-label' }, t('出站策略')),
      h('span', { class: 'kb-quota-metric-value' }, t('企业内网模式')))
  }
  if (policy.allowedPrivateHosts.length > 0) {
    const preview = policy.allowedPrivateHosts.slice(0, 2).join(', ')
      + (policy.allowedPrivateHosts.length > 2 ? ` +${String(policy.allowedPrivateHosts.length - 2)}` : '')
    return h('div', { class: 'kb-quota-metric' },
      h('span', { class: 'kb-quota-metric-label' }, t('出站策略')),
      h('span', { class: 'kb-quota-metric-value mono' }, preview))
  }
  return h('div', { class: 'kb-quota-metric' },
    h('span', { class: 'kb-quota-metric-label' }, t('出站策略')),
    h('span', { class: 'kb-quota-metric-value' }, t('仅公网（SSRF 防护）')))
}
