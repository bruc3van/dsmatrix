import type {
  DlpPolicyConfig,
  EffectivePtcNodeApiLock,
  PtcNodeApiLockReason,
} from '@dsmatrix/security-policy/catalog'
import { t, tf } from './i18n.ts'
import { button, callout, h } from './ui.ts'

export function splitCsvLines(raw: string | null | undefined): string[] {
  return String(raw ?? '')
    .split(/[\r\n,]+/)
    .map(item => item.trim())
    .filter(Boolean)
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export function validateDomainRuleList(domains: readonly string[] | undefined): string {
  for (const raw of domains ?? []) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (trimmed.length > 255) {
      return tf('域名规则「{domain}」长度超过 255 字符', { domain: trimmed })
    }
    if (/\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes(':')) {
      return tf('域名「{domain}」仅填写主机名或 *.domain.com，请勿包含协议头、端口或路径', { domain: trimmed })
    }
    const normalized = trimmed.toLowerCase().replace(/\.+$/, '')
    const body = normalized.startsWith('*.') ? normalized.slice(2) : normalized
    const labels = body.split('.')
    if (body.includes('*') || (normalized.startsWith('*.') && labels.length < 2) || !labels.every(label => HOSTNAME_LABEL_RE.test(label))) {
      return tf('域名「{domain}」格式无效，仅支持精确域名或 *.domain.com 通配', { domain: trimmed })
    }
  }
  return ''
}

export function effectiveFieldLabel(fieldName: string): string {
  if (fieldName === 'clientGuardrails') return t('客户端安全规则')
  if (fieldName === 'securityProfile') return t('安全防护级别')
  if (fieldName === 'gatewayDlp') return t('云端防泄漏')
  if (fieldName === 'mcpPolicy') return t('自定义 MCP 策略')
  return fieldName
}

export function effectiveLayerLabel(layer: string): string {
  if (layer === 'tenant') return t('组织默认')
  if (layer === 'department') return t('部门覆盖')
  if (layer === 'user') return t('成员覆盖')
  if (layer === 'profile') return t('场景包')
  return layer
}

function ptcLockReasonLabel(reason: PtcNodeApiLockReason): string {
  if (reason === 'file-guardrails') return t('文件访问防护')
  if (reason === 'network-guardrails') return t('出站网络限制')
  if (reason === 'tool-deny') return t('工具禁用策略')
  if (reason === 'managed-runtime') return t('受管运行形态')
  return t('显式策略开启')
}

export function formatPtcLockDescription(lock: EffectivePtcNodeApiLock): string {
  if (!lock.impliedByOtherPolicies) {
    return t('开启后限制代码执行工具直接访问本机文件系统与网络，强制通过受控工具调用')
  }
  const implied = lock.reasons
    .filter((reason) => reason !== 'explicit')
    .map(ptcLockReasonLabel)
  const reasonText = implied.join('、')
  return tf('已因开启{reasons}自动联动启用，以防脚本绕过受控工具；关闭相关护栏后可手动关闭', { reasons: reasonText })
}

export function buildGatewayDlpGuidanceCallout(options: {
  gatewayKind: string
  gw: DlpPolicyConfig
  canEdit: boolean
  onUpgradeToRedact: () => void
}): HTMLElement | null {
  const { gatewayKind, gw, canEdit, onUpgradeToRedact } = options
  if (gatewayKind !== 'direct') return null
  if (!gw.enabled) {
    return callout('warn', t('服务端网关防泄漏当前已关闭，员工直接输入至模型的敏感信息不会被云端检测或记录。'))
  }
  if (gw.action === 'audit') {
    return callout('info', h('div', { class: 'title-line' },
      h('span', {}, t('当前处于仅记录观察态，不会阻断或改写请求；可结合近 7 天命中统计确认无误报后升级为自动脱敏或直接拦截。')),
      canEdit ? button(t('切换为自动脱敏'), {
        kind: 'small',
        onclick: () => { onUpgradeToRedact() },
      }) : null,
    ))
  }
  return null
}
