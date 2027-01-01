import { lang, t, tf } from './i18n.ts'
import { api } from './api.ts'
import {
  badge, busy, button, callout, copyButton, empty, h, pageHead, panel, searchBox, table, toast,
  type Child, type TableColumn,
} from './ui.ts'
import type { ConsoleContext } from './types.ts'

export interface RuntimeConfigItemRecord {
  readonly key: string
  readonly category: string
  readonly labelZh: string
  readonly labelEn: string
  readonly effectiveValue: string
  readonly defaultValue: string
  readonly rangeOrFormat?: string
  readonly isModified: boolean
  readonly sensitive: boolean
  readonly configured?: boolean
  readonly status?: 'ok' | 'warn' | 'bad'
  readonly source: 'env' | 'default' | 'database' | 'derived'
}

export interface RuntimeConfigWarningRecord {
  readonly code: string
  readonly severity: 'warn' | 'bad'
  readonly envKey: string
  readonly messageZh: string
  readonly messageEn: string
}

export interface RuntimeConfigSnapshotResponse {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly summary: {
    readonly serverVersion: string
    readonly protocolVersion: number
    readonly nodeVersion: string
    readonly databaseEngine: 'postgres' | 'sqlite'
    readonly publicUrl: string
    readonly tenantId: string
    readonly timeZone: string
    readonly gatewayKind: 'none' | 'direct' | 'litellm'
    readonly outboundPolicy: 'public' | 'intranet' | 'allow-all'
    readonly allowedPrivateHosts: readonly string[]
    readonly tlsCaConfigured: boolean
    readonly threeAdminMode: boolean
    readonly passwordLoginMode: string
    readonly devLogin: boolean
    readonly bootstrapOpen: boolean
    readonly dlpEmergencyBypass: boolean
    readonly activeIdentityProviders: readonly string[]
    readonly executionPlanes: {
      readonly orchestrator: boolean
      readonly browserPool: boolean
      readonly imGateway: boolean
    }
  }
  readonly warnings: readonly RuntimeConfigWarningRecord[]
  readonly items: readonly RuntimeConfigItemRecord[]
}

const DOCS_ENV_URL = (): string => 'https://github.com/bruc3van/dsmatrix/blob/main/docs/environment-variables.zh.md'

const CATEGORY_TABS: ReadonlyArray<{ id: string; label: () => string }> = [
  { id: 'all', label: () => t('全部') },
  { id: 'core', label: () => t('核心与数据库') },
  { id: 'network_tls', label: () => t('网络与出站策略') },
  { id: 'auth_identity', label: () => t('身份与认证') },
  { id: 'gateway', label: () => t('模型与 MCP 网关') },
  { id: 'storage_knowledge', label: () => t('存储与知识库') },
  { id: 'retention_limits', label: () => t('留存与限流') },
  { id: 'execution', label: () => t('执行平面与 IM') },
]

function categoryMatches(filterId: string, itemCategory: string): boolean {
  if (filterId === 'all') return true
  if (filterId === 'execution') {
    return itemCategory === 'workspaces_orchestrator'
      || itemCategory === 'browser_pool'
      || itemCategory === 'im_gateway'
  }
  return itemCategory === filterId
}

function formatOutboundLabel(mode: 'public' | 'intranet' | 'allow-all'): string {
  if (mode === 'allow-all') return t('允许全部私网')
  if (mode === 'intranet') return t('企业内网模式')
  return t('仅公网（SSRF 防护）')
}

function formatGatewayLabel(kind: 'none' | 'direct' | 'litellm'): string {
  if (kind === 'direct') return t('内置直连网关')
  if (kind === 'litellm') return 'LiteLLM'
  return t('未启用')
}

function formatSourceLabel(source: RuntimeConfigItemRecord['source']): string {
  if (source === 'env') return t('环境变量')
  if (source === 'database') return t('控制台配置')
  if (source === 'derived') return t('派生')
  return t('默认值')
}

function renderEffectiveValue(item: RuntimeConfigItemRecord): Child {
  if (item.sensitive) {
    return item.configured === true
      ? badge(t('已配置（脱敏）'), 'plain ok')
      : badge(t('未配置'), 'plain')
  }
  if (item.key === 'DSMATRIX_TLS_CA_FILE') {
    return item.effectiveValue === 'configured'
      ? badge(t('已加载私有 CA'), 'plain ok')
      : badge(t('未配置'), 'plain')
  }
  const valueText = item.effectiveValue === '' ? t('未设置') : item.effectiveValue
  const tone = item.status === 'bad'
    ? 'bad'
    : item.status === 'warn'
      ? 'warn'
      : ''
  return h('div', { class: 'title-line' },
    h('span', { class: item.effectiveValue === '' ? 'muted' : 'mono' }, valueText),
    tone !== '' && badge(tone === 'bad' ? t('高风险') : t('注意'), tone),
    item.isModified && badge(t('已覆盖'), 'plain'))
}

function buildDiagnosticText(snapshot: RuntimeConfigSnapshotResponse): string {
  const s = snapshot.summary
  const lines = [
    `DSMatrix Runtime Config Snapshot (v${s.serverVersion}, protocol v${String(s.protocolVersion)}, ${s.nodeVersion})`,
    `generatedAt: ${snapshot.generatedAt}`,
    `publicUrl: ${s.publicUrl}`,
    `databaseEngine: ${s.databaseEngine}`,
    `tenantId: ${s.tenantId}`,
    `timeZone: ${s.timeZone}`,
    `gatewayKind: ${s.gatewayKind}`,
    `outboundPolicy: ${s.outboundPolicy}`,
    `allowedPrivateHosts: ${s.allowedPrivateHosts.join(', ') || '(none)'}`,
    `tlsCaConfigured: ${String(s.tlsCaConfigured)}`,
    `threeAdminMode: ${String(s.threeAdminMode)}`,
    `passwordLoginMode: ${s.passwordLoginMode}`,
    `activeIdentityProviders: ${s.activeIdentityProviders.join(', ') || '(none)'}`,
    `executionPlanes: orchestrator=${String(s.executionPlanes.orchestrator)}, browserPool=${String(s.executionPlanes.browserPool)}, imGateway=${String(s.executionPlanes.imGateway)}`,
    '',
    'Modified / Active Items:',
  ]
  for (const item of snapshot.items) {
    if (!item.isModified) continue
    const val = item.sensitive
      ? (item.configured ? '[configured]' : '[unset]')
      : (item.effectiveValue || '(empty)')
    lines.push(`- ${item.key}=${val} (default=${item.defaultValue}, source=${item.source})`)
  }
  return lines.join('\n')
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const snapshot = await api<RuntimeConfigSnapshotResponse>('GET', '/admin/api/runtime-config', undefined, reqOpts)
  const s = snapshot.summary

  let activeCategory = ctx.query.get('category') ?? 'all'
  if (!CATEGORY_TABS.some((tab) => tab.id === activeCategory)) activeCategory = 'all'
  let onlyModified = ctx.query.get('modified') === '1'
  let searchQuery = ''

  const summaryKpis = h('div', { class: 'kpis' },
    h('div', { class: 'kpi' },
      h('div', { class: 'kpi-label' }, t('服务端版本')),
      h('div', { class: 'kpi-value mono' }, 'v' + s.serverVersion),
      h('div', { class: 'kpi-sub' }, tf('协议 v{proto} · {node}', { proto: String(s.protocolVersion), node: s.nodeVersion }))),
    h('div', { class: 'kpi' },
      h('div', { class: 'kpi-label' }, t('数据库与时区')),
      h('div', { class: 'kpi-value' }, s.databaseEngine === 'postgres' ? 'PostgreSQL' : 'SQLite'),
      h('div', { class: 'kpi-sub mono' }, s.timeZone)),
    h('div', { class: 'kpi' + (s.outboundPolicy === 'allow-all' ? ' warn' : '') },
      h('div', { class: 'kpi-label' }, t('网关与出站策略')),
      h('div', { class: 'kpi-value' }, formatGatewayLabel(s.gatewayKind)),
      h('div', { class: 'kpi-sub' }, formatOutboundLabel(s.outboundPolicy))),
    h('div', { class: 'kpi' },
      h('div', { class: 'kpi-label' }, t('执行平面与私有 CA')),
      h('div', { class: 'kpi-value num' }, String(
        Number(s.executionPlanes.orchestrator)
        + Number(s.executionPlanes.browserPool)
        + Number(s.executionPlanes.imGateway),
      ) + ' / 3'),
      h('div', { class: 'kpi-sub' }, [
        s.executionPlanes.orchestrator ? t('云端工作区') : null,
        s.executionPlanes.browserPool ? t('浏览器池') : null,
        s.executionPlanes.imGateway ? t('IM 网关') : null,
        s.tlsCaConfigured ? t('企业私有 CA') : null,
      ].filter((part): part is string => part !== null).join(lang === 'en' ? ' · ' : '、') || t('仅基础管理服务端'))),
  )

  const planeStrip = h('div', { class: 'kb-quota-strip' },
    h('div', { class: 'kb-quota-strip-head' },
      h('span', { class: 'kb-quota-strip-label' }, t('运行态摘要'))),
    h('div', { class: 'kb-quota-strip-metrics' },
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('服务地址')),
        h('span', { class: 'kb-quota-metric-value mono' }, s.publicUrl)),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('租户 ID')),
        h('span', { class: 'kb-quota-metric-value mono' }, s.tenantId)),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('三员分立')),
        h('span', { class: 'kb-quota-metric-value' }, s.threeAdminMode ? t('已开启') : t('未开启'))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('已启用登录方式')),
        h('span', { class: 'kb-quota-metric-value mono' }, s.activeIdentityProviders.join(', ') || t('无')))),
  )

  const warningNodes: Child[] = snapshot.warnings.map((w) =>
    callout(w.severity, lang === 'en' ? w.messageEn : w.messageZh),
  )

  const listHost = h('div')
  const countBadge = h('span', { class: 'muted' })

  const columns: TableColumn<RuntimeConfigItemRecord>[] = [
    {
      label: t('环境变量'),
      cell: (item) => h('div', { class: 'title-line' }, h('code', { class: 'mono' }, item.key), copyButton(item.key)),
    },
    {
      label: t('当前生效值'),
      cell: (item) => renderEffectiveValue(item),
    },
    {
      label: t('默认值'),
      cell: (item) => h('span', { class: 'mono muted' }, item.defaultValue),
    },
    {
      label: t('来源'),
      cell: (item) => badge(formatSourceLabel(item.source), 'plain'),
    },
    {
      label: t('说明'),
      cell: (item) => h('div', {},
        h('div', {}, lang === 'en' ? item.labelEn : item.labelZh),
        item.rangeOrFormat && h('div', { class: 'cell-sub mono' }, item.rangeOrFormat)),
    },
  ]

  const renderTable = (): void => {
    const q = searchQuery.trim().toLowerCase()
    const filtered = snapshot.items.filter((item) => {
      if (!categoryMatches(activeCategory, item.category)) return false
      if (onlyModified && !item.isModified) return false
      if (q === '') return true
      return item.key.toLowerCase().includes(q)
        || item.effectiveValue.toLowerCase().includes(q)
        || item.labelZh.toLowerCase().includes(q)
        || item.labelEn.toLowerCase().includes(q)
    })
    countBadge.textContent = tf('共 {shown} / {total} 项', {
      shown: String(filtered.length),
      total: String(snapshot.items.length),
    })
    const rendered = table(columns, filtered, {
      emptyState: empty({
        title: t('没有匹配的运行配置项'),
        text: t('请调整搜索关键词或清空筛选条件'),
      }),
    })
    if (rendered instanceof Node) listHost.replaceChildren(rendered)
  }

  const categoryButtons: HTMLButtonElement[] = []
  const syncCategoryButtons = (): void => {
    for (const btn of categoryButtons) {
      const isSelf = btn.dataset['cat'] === activeCategory
      btn.classList.toggle('active', isSelf)
      btn.setAttribute('aria-pressed', isSelf ? 'true' : 'false')
    }
  }

  for (const tab of CATEGORY_TABS) {
    const btn = h('button', {
      type: 'button',
      class: 'pill' + (tab.id === activeCategory ? ' active' : ''),
      'data-cat': tab.id,
      'aria-pressed': tab.id === activeCategory ? 'true' : 'false',
      onclick: () => {
        activeCategory = tab.id
        syncCategoryButtons()
        renderTable()
      },
    }, tab.label())
    categoryButtons.push(btn)
  }

  const modifiedPill = h('button', {
    type: 'button',
    class: 'pill' + (onlyModified ? ' active' : ''),
    'aria-pressed': onlyModified ? 'true' : 'false',
    onclick: () => {
      onlyModified = !onlyModified
      modifiedPill.classList.toggle('active', onlyModified)
      modifiedPill.setAttribute('aria-pressed', onlyModified ? 'true' : 'false')
      renderTable()
    },
  }, t('仅看已覆盖项'))

  const searchInput = searchBox(t('搜索环境变量名、值或说明…'), (value) => {
    searchQuery = value
    renderTable()
  })

  renderTable()

  const refreshBtn = button(t('刷新'), {
    iconName: 'refresh',
    onclick: (ev) => {
      const btn = ev.currentTarget instanceof HTMLButtonElement ? ev.currentTarget : null
      void busy(btn, async () => {
        await ctx.refresh()
        toast(t('已刷新运行配置'))
      })
    },
  })

  const copyDiagBtn = button(t('复制脱敏摘要'), {
    iconName: 'copy',
    onclick: () => {
      const summaryText = buildDiagnosticText(snapshot)
      void (async () => {
        try {
          if (typeof navigator.clipboard?.writeText === 'function') {
            await navigator.clipboard.writeText(summaryText)
            toast(t('已复制脱敏运行配置摘要'))
            return
          }
          // Fallback for LAN HTTP contexts where navigator.clipboard is unavailable.
          const area = h('textarea', { readonly: true, tabindex: '-1', 'aria-hidden': 'true' })
          area.value = summaryText
          document.body.append(area)
          area.select()
          const copied = document.execCommand('copy')
          area.remove()
          if (copied) toast(t('已复制脱敏运行配置摘要'))
          else toast(t('复制失败，请检查浏览器剪贴板权限'), 'bad')
        } catch (_clipboardFailed) {
          toast(t('复制失败，请检查浏览器剪贴板权限'), 'bad')
        }
      })()
    },
  })

  const docsLink = h('a', {
    class: 'btn ghost',
    href: DOCS_ENV_URL(),
    target: '_blank',
    rel: 'noreferrer',
  }, t('环境变量参考文档'))

  ctx.render([{ label: t('运行配置') }], [
    pageHead({
      title: t('运行配置'),
      badges: [badge(t('只读'), 'plain')],
      actions: [docsLink, copyDiagBtn, refreshBtn],
    }),
    ...warningNodes,
    summaryKpis,
    planeStrip,
    callout('info', t('只读核对管理服务端当前生效的环境变量与运行态参数；密钥、令牌与数据库凭据仅展示配置状态，不返回明文。环境变量属于部署层只读参数，如需修改请在宿主机 deploy/.env、docker-compose.yml 或 Kubernetes 清单中调整后重启对应容器生效；编排器、浏览器池、IM 网关与 Runner 的独立进程参数请对照参考文档核验。')),
    panel({
      title: t('服务端生效环境变量清单'),
      description: t('展示管理服务端进程当前实际生效值与默认基线，便于排查内网出站策略、限流、配额及存储上限'),
      actions: [countBadge],
      body: [
        h('div', { class: 'filters' },
          searchInput,
          ...categoryButtons,
          modifiedPill),
        listHost,
      ],
    }),
  ])
}
