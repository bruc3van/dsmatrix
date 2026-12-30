import { encodeQrMatrix, qrMatrixToSvgPath } from '@dsmatrix/protocol/qr-matrix'
import { t } from './i18n.ts'
import { badge } from './ui.ts'
import type { ImChannelAccountRecord } from './types.ts'

export function providerLabel(provider: string): string {
  switch (provider) {
    case 'feishu': return t('飞书')
    case 'dingtalk': return t('钉钉')
    case 'wecom': return t('企业微信')
    case 'weixin': return t('微信')
    default: return provider
  }
}

export function targetKindLabel(kind: string): string {
  switch (kind) {
    case 'service_job': return t('企业定时任务')
    case 'web_workspace': return t('云端工作区')
    case 'computer_node': return t('电脑节点')
    default: return kind
  }
}

export function accountStatusBadge(status: string): HTMLSpanElement {
  switch (status) {
    case 'connected': return badge(t('已连接'), 'ok')
    case 'connecting': return badge(t('连接中'), 'warn')
    case 'error': return badge(t('连接异常'), 'bad')
    case 'disconnected': return badge(t('已断开'), 'plain')
    default: return badge(t('待初始化'), 'plain')
  }
}

export function renderLocalQrSvg(content: string): SVGSVGElement {
  const matrix = encodeQrMatrix(content)
  const { size, pathData } = qrMatrixToSvgPath(matrix)
  const svgNs = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(svgNs, 'svg')
  svg.setAttribute('viewBox', `0 0 ${String(size)} ${String(size)}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', t('扫码二维码'))
  svg.classList.add('im-qr-svg')
  const path = document.createElementNS(svgNs, 'path')
  path.setAttribute('d', pathData)
  path.setAttribute('fill', 'currentColor')
  svg.appendChild(path)
  return svg
}

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch (_badUrl) {
    // Reject non-HTTP(S) links inside diagnostic dialogs.
    return false
  }
}

export interface ProviderChannelBadge {
  readonly label: string
  readonly tone: 'ok' | 'warn' | 'bad' | 'plain'
}

export function summarizeProviderChannelBadge(
  provider: 'feishu' | 'dingtalk',
  tenantAccounts: readonly ImChannelAccountRecord[],
  reusableConfigured: boolean,
  webhookConfigured: boolean,
): ProviderChannelBadge {
  const enabled = tenantAccounts.filter((a) => a.provider === provider && a.enabled)
  const isFeishu = provider === 'feishu'
  if (enabled.some((a) => a.status === 'connected')) {
    return { label: isFeishu ? '飞书：长连接已接入' : '钉钉：长连接已接入', tone: 'ok' }
  }
  if (enabled.some((a) => a.status === 'error')) {
    return { label: isFeishu ? '飞书：长连接异常' : '钉钉：长连接异常', tone: 'bad' }
  }
  if (enabled.length > 0) {
    return { label: isFeishu ? '飞书：长连接未就绪' : '钉钉：长连接未就绪', tone: 'warn' }
  }
  if (reusableConfigured) {
    return { label: isFeishu ? '飞书：可复用身份源' : '钉钉：可复用身份源', tone: 'ok' }
  }
  if (webhookConfigured) {
    return { label: isFeishu ? '飞书：Webhook 已配置' : '钉钉：Webhook 已配置', tone: 'ok' }
  }
  return { label: isFeishu ? '飞书：待配置' : '钉钉：待配置', tone: 'plain' }
}

function buildAccountStatusSignature(accounts: readonly ImChannelAccountRecord[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const acc of accounts) {
    map.set(acc.id, `${acc.status}|${acc.lastError ?? ''}`)
  }
  return map
}

function hasPendingEnabledAccount(accounts: readonly ImChannelAccountRecord[]): boolean {
  return accounts.some((a) => a.enabled && (a.status === 'connecting' || a.status === 'disconnected'))
}

export interface ImChannelStatusAutoRefreshParams {
  readonly accounts: readonly ImChannelAccountRecord[]
  readonly gatewayConfigured: boolean
  readonly signal?: AbortSignal
  readonly isCurrent: () => boolean
  readonly hasOpenDialog: () => boolean
  readonly fetchChannels: () => Promise<{ accounts: readonly ImChannelAccountRecord[] }>
  readonly onChanged: () => void
}

export function startImChannelStatusAutoRefresh(params: ImChannelStatusAutoRefreshParams): () => void {
  if (!params.gatewayConfigured || !hasPendingEnabledAccount(params.accounts)) {
    return () => undefined
  }
  const initialSig = buildAccountStatusSignature(params.accounts)
  let stopped = false
  let ticks = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const stop = (): void => {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    params.signal?.removeEventListener('abort', stop)
  }

  const scheduleNext = (): void => {
    if (stopped || ticks >= 12) return
    const delayMs = ticks < 4 ? 1500 : 3000
    timer = setTimeout(() => {
      timer = undefined
      void tick()
    }, delayMs)
  }

  const isAborted = (): boolean => params.signal?.aborted === true

  const tick = async (): Promise<void> => {
    if (stopped || isAborted() || !params.isCurrent()) {
      stop()
      return
    }
    if (params.hasOpenDialog()) {
      scheduleNext()
      return
    }
    ticks += 1
    let resp: { accounts: readonly ImChannelAccountRecord[] } | undefined
    try {
      resp = await params.fetchChannels()
    } catch (_pollErr) {
      // Transient status poll failure retries within the bounded tick budget.
    }
    if (resp === undefined) {
      scheduleNext()
      return
    }
    if (stopped || isAborted() || !params.isCurrent()) {
      stop()
      return
    }
    const nextAccounts = Array.isArray(resp.accounts) ? resp.accounts : []
    const nextSig = buildAccountStatusSignature(nextAccounts)
    let changed = nextSig.size !== initialSig.size
    if (!changed) {
      for (const [id, sig] of nextSig.entries()) {
        if (initialSig.get(id) !== sig) {
          changed = true
          break
        }
      }
    }
    if (changed) {
      stop()
      params.onChanged()
      return
    }
    if (!hasPendingEnabledAccount(nextAccounts)) {
      stop()
      return
    }
    scheduleNext()
  }

  params.signal?.addEventListener('abort', stop, { once: true })
  scheduleNext()
  return stop
}
