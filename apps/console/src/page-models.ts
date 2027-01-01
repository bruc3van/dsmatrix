// Providers and model catalog: official presets, smart paste import, batch model import and reference pricing.
import { t, tf } from './i18n.ts'
import { api, errorMessage } from './api.ts'
import { formatUpstreamProbeError, renderOutboundPolicyMetric, type UpstreamTestResult } from './models-outbound-policy.ts'
import { contextTokens, price } from './format.ts'
import { createProfileResolver } from './page-profiles.ts'
import { parsePastedConfig, type ParsedPastedConfig } from './paste.ts'
import {
  addReasoningLevel, CATALOG_MODEL_ID, findPresetByUrl, guessModelSpec, INPUT_MODALITIES, PRESET_GROUPS, presetText, PROVIDER_PRESETS,
  REASONING_LEVELS, removeReasoningLevel, renameReasoningLevel, setReasoningWire,
  type ProviderPreset, type ProviderPresetRegion,
} from './presets.ts'
import { openAssetProfilesDialog } from './asset-profiles.ts'
import { countQuotaAlerts, type QuotaOverviewItem } from './page-quotas.ts'
import {
  badge, busy, button, callout, confirmAction, copyButton, empty, field, h, openDialog, pageHead, panel, pill, readOnlyBanner, searchBox, select, setFieldError, switchControl, table, toast,
  type Child,
} from './ui.ts'
import type {
  BindingRecord,
  CatalogModelRecord,
  CatalogUpstreamRecord,
  ConsoleContext,
  ConsoleUserRecord,
  DepartmentRecord,
  ModelCatalogData,
  ModelInputModality,
  ModelReasoningEfforts,
  ModelReasoningLevel,
  ProfileRecord,
} from './types.ts'

export interface ModelsCrumb {
  label: string
  href?: string
}

export interface ModelsPageContext extends Omit<ConsoleContext, 'query' | 'signal' | 'refresh'> {
  signal?: AbortSignal
  query?: URLSearchParams | string
  refresh: () => void | Promise<void>
  render: (crumbs: readonly ModelsCrumb[], content: Child) => void
}

interface CatalogModelPrices {
  input: number | null
  output: number | null
  cacheRead: number | null
}

interface PageCatalogUpstream extends CatalogUpstreamRecord {
  id: string
  name: string
  baseUrl?: string
  builtin?: boolean
  hasKey?: boolean
  unavailable?: boolean
}

interface PageCatalogModel extends CatalogModelRecord {
  id: string
  name: string
  upstreamId: string
  upstreamModel: string
  prices: CatalogModelPrices
  contextWindow: number | null
  maxTokens?: number | null
  input?: ModelInputModality[]
  reasoningEfforts?: false | ModelReasoningEfforts | null
  recommended: boolean
  enabled: boolean
}

interface PageCatalogData extends ModelCatalogData {
  upstreams: PageCatalogUpstream[]
  models: PageCatalogModel[]
}

interface UpstreamDialogOptions {
  upstream?: PageCatalogUpstream
  preset?: ProviderPreset
  pasted?: ParsedPastedConfig | null
  catalog?: PageCatalogData
}

interface ModelDraft {
  id: string
  name: string
  upstreamId: string
  upstreamModel: string
  prices: CatalogModelPrices
  contextWindow: number | null
  maxTokens: number | null
  input: ModelInputModality[]
  reasoningEfforts: ModelReasoningEfforts | null
  recommended: boolean
  enabled: boolean
}

const INPUT_MODALITY_LABELS: Record<ModelInputModality, string> = { text: t('文本'), image: t('图片') }
const INITIAL_REASONING_EFFORTS: ModelReasoningEfforts = { off: null, low: 'low', medium: 'medium', high: 'high' }
const HTTP_URL_RE = /^https?:\/\/[^\s#]+$/i

function getQueryParam(query: URLSearchParams | string | undefined, key: string): string | null {
  if (query === undefined) return null
  if (typeof query === 'string') return new URLSearchParams(query).get(key)
  return query.get(key)
}

function asButton(target: EventTarget | null): HTMLButtonElement | null {
  return target instanceof HTMLButtonElement ? target : null
}

function findReasoningLevel(value: string): ModelReasoningLevel | undefined {
  return REASONING_LEVELS.find(candidate => candidate === value)
}

export async function render(ctx: ModelsPageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [catalog, profileList, bindings, users, departments, quotas] = await Promise.all([
    api<PageCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    ctx.me.gateway === 'direct'
      ? api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts).catch((): QuotaOverviewItem[] | null => null)
      : Promise.resolve<QuotaOverviewItem[] | null>(null),
  ])
  const specs = new Map(profileList.map(profile => [profile.id, profile.spec]))
  const referencedBy = new Map<string, ProfileRecord[]>()
  for (const profile of profileList) {
    const ids = new Set(Object.values(specs.get(profile.id)?.models?.providers ?? {}).flatMap(route => (route.models ?? []).map(model => model.id)))
    for (const id of ids) {
      let list = referencedBy.get(id)
      if (!list) {
        list = []
        referencedBy.set(id, list)
      }
      list.push(profile)
    }
  }
  const activeUsers = users.filter(user => user.status === 'active')
  const resolveProfiles = createProfileResolver(profileList, bindings, departments)
  const effectiveByUser = new Map(activeUsers.map(user => [user.id, new Set(resolveProfiles(user).map(item => item.profile.id))]))
  const affectedCount = (modelId: string): number => {
    const usedProfiles = referencedBy.get(modelId) ?? []
    if (usedProfiles.length === 0) return 0
    const profileIds = new Set(usedProfiles.map(profile => profile.id))
    let count = 0
    for (const ids of effectiveByUser.values()) {
      for (const pid of profileIds) {
        if (ids.has(pid)) { count += 1; break }
      }
    }
    return count
  }
  const writable = ctx.canWrite()
  const listedUpstreams = new Set(catalog.upstreams.map(upstream => upstream.id))
  const missingUpstreams = new Set(catalog.models.map(model => model.upstreamId).filter(id => !listedUpstreams.has(id)))
  const providers: PageCatalogUpstream[] = [
    ...catalog.upstreams,
    ...[...missingUpstreams].map((id): PageCatalogUpstream => ({ id, name: id, unavailable: true })),
  ]

  const test = async (upstream: PageCatalogUpstream, node: HTMLButtonElement | null): Promise<void> => {
    await busy(node, async () => {
      const result = await api<UpstreamTestResult>('POST', '/admin/api/catalog/upstreams/' + encodeURIComponent(upstream.id) + '/test', undefined, { timeoutMs: 120_000 })
      if (result.ok) toast(tf('连接正常，用时 {ms} ms，发现 {n} 个模型', { ms: result.ms, n: result.models.length }))
      else toast(tf('连接失败：{reason}', { reason: formatUpstreamProbeError(result) }), 'bad')
    })
  }
  const removeUpstream = async (upstream: PageCatalogUpstream): Promise<void> => {
    if (!await confirmAction({ title: tf('删除服务商「{name}」？', { name: upstream.name }), text: t('删除后其加密保存的 API Key 将一并清除；若仍有模型归属该服务商，需先移除相关模型'), confirmLabel: t('删除') })) return
    await busy(null, async () => {
      await api('DELETE', '/admin/api/catalog/upstreams/' + encodeURIComponent(upstream.id))
      toast(t('已删除服务商'))
      void ctx.refresh()
    })
  }
  const removeModel = async (model: PageCatalogModel): Promise<void> => {
    const refs = referencedBy.get(model.id) ?? []
    if (refs.length > 0) {
      void openDialog({
        title: tf('无法删除「{name}」', { name: model.name }),
        compact: true,
        build: (close) => ({
          body: h('p', {}, tf('场景包「{names}」正在使用该模型，请先将其移除后再删除。若仅需暂停调用，可选择「停用」', { names: refs.map(p => p.name).join('、') })),
          actions: [button(t('知道了'), { kind: 'primary', onclick: () => { close() } })],
        }),
      })
      return
    }
    if (!await confirmAction({ title: tf('删除模型「{name}」？', { name: model.name }), text: t('删除后将从模型库移除，员工无法再调用该模型'), confirmLabel: t('删除') })) return
    await busy(null, async () => {
      await api('DELETE', '/admin/api/catalog/models/' + encodeURIComponent(model.id))
      toast(t('已删除模型'))
      void ctx.refresh()
    })
  }
  const toggle = async (
    model: PageCatalogModel,
    node: HTMLButtonElement | null,
    setChecked?: (value: boolean) => void,
  ): Promise<void> => {
    if (model.enabled) {
      const used = referencedBy.get(model.id) ?? []
      const affected = affectedCount(model.id)
      const text = used.length > 0
        ? tf('停用后，场景包「{profiles}」将无法继续使用该模型，预计影响 {n} 位在职成员', {
          profiles: used.map(profile => profile.name).join('、'),
          n: affected,
        })
        : t('停用后，员工将无法继续调用该模型')
      if (!await confirmAction({ title: tf('停用模型「{name}」？', { name: model.name }), text, confirmLabel: t('停用') })) return
    }
    await busy(node, async () => {
      const next = !model.enabled
      await api('PUT', '/admin/api/catalog/models/' + encodeURIComponent(model.id), { enabled: next })
      model.enabled = next
      setChecked?.(next)
      toast(next ? tf('已启用 {name}', { name: model.name }) : tf('已停用 {name}', { name: model.name }))
      void ctx.refresh()
    })
  }

  const hasProviders = catalog.upstreams.length > 0
  const unlinkedEnabled = catalog.models.filter(m => m.enabled && (referencedBy.get(m.id)?.length ?? 0) === 0)
  const quotaAlertCount = quotas ? countQuotaAlerts(quotas) : 0
  const gatewayStrip = ctx.me.gateway === 'direct'
    ? h('section', { class: 'kb-quota-strip', 'aria-label': t('内置网关状态') },
      h('div', { class: 'kb-quota-strip-head' },
        badge(t('内置直连网关运行中'), 'ok')),
      h('div', { class: 'kb-quota-strip-metrics' },
        ctx.me.gatewayUrl && h('div', { class: 'kb-quota-metric' },
          h('span', { class: 'kb-quota-metric-label' }, t('网关入口')),
          h('span', { class: 'kb-quota-metric-value mono' }, ctx.me.gatewayUrl)),
        ctx.me.gatewayCredential && h('div', { class: 'kb-quota-metric' },
          h('span', { class: 'kb-quota-metric-label' }, t('下发凭据名')),
          h('span', { class: 'kb-quota-metric-value mono' }, ctx.me.gatewayCredential)),
        h('div', { class: 'kb-quota-metric' },
          h('span', { class: 'kb-quota-metric-label' }, t('已启用模型')),
          h('span', { class: 'kb-quota-metric-value num' }, tf('{n} 个', { n: catalog.models.filter(m => m.enabled).length }))),
        h('div', { class: 'kb-quota-metric' },
          h('span', { class: 'kb-quota-metric-label' }, t('生效额度')),
          h('a', { class: 'kb-quota-metric-value num', href: '#/quotas' }, quotas === null ? '—' : quotas.length === 0 ? t('未设置') : tf('{n} 条', { n: quotas.length })),
          quotaAlertCount > 0 && badge(tf('{n} 项预警', { n: quotaAlertCount }), 'plain warn')),
        renderOutboundPolicyMetric(catalog.outboundPolicy)),
      h('div', { class: 'kb-quota-strip-action' },
        h('a', { class: 'btn small ghost', href: '#/quotas' }, t('额度管控')),
        ctx.me.gatewayUrl && copyButton(ctx.me.gatewayUrl, { iconOnly: true })))
    : null

  ctx.render([{ label: t('模型与网关') }], [
    pageHead({
      title: t('模型与网关'),
      actions: writable && hasProviders ? [button(t('添加服务商'), { kind: 'primary', iconName: 'plus', onclick: () => { void providerPickerDialog(ctx, catalog) } })] : [],
    }),
    !writable && readOnlyBanner(t('模型与网关由系统管理员维护，当前为只读视图')),
    gatewayStrip,
    ctx.me.gateway !== 'direct' && callout('warn', t('模型库仅在内置托管模式下生效（DSMATRIX_GATEWAY=direct）')),
    writable && unlinkedEnabled.length > 0 && callout('info', tf('有 {n} 个已启用模型尚未关联到任何场景包，可在下方「场景包」列直接勾选分发给员工', { n: unlinkedEnabled.length })),
    !hasProviders && panel({ body: empty({
      iconName: 'gateway',
      title: t('暂无模型服务商'),
      text: t('选择 DeepSeek、百炼、Kimi、智谱等内置预设，或粘贴配置文本自动识别'),
      action: writable ? button(t('添加服务商'), { kind: 'primary', iconName: 'plus', onclick: () => { void providerPickerDialog(ctx, catalog) } }) : null,
    }) }),
    providers.length > 0 && h('section', { class: 'provider-catalog' }, providers.map(upstream => panel({
      title: upstream.builtin ? t('默认服务商') : upstream.name,
      description: upstream.baseUrl,
      actions: [
        upstream.unavailable
          ? badge(t('服务商已移除'), 'warn')
          : badge(upstream.hasKey ? t('已配置 API Key') : t('未配置 API Key'), upstream.hasKey ? 'ok' : 'plain'),
        writable && !upstream.unavailable && button(t('配置与模型'), { kind: 'small', onclick: () => { void upstreamDialog(ctx, { upstream, catalog }) } }),
        writable && !upstream.unavailable && button(t('添加模型'), { kind: 'small ghost', onclick: () => { void modelDialog(ctx, catalog, undefined, upstream.id) } }),
        writable && !upstream.unavailable && button(t('测试连接'), { kind: 'small ghost', onclick: (event) => { void test(upstream, asButton(event.currentTarget)) } }),
        writable && !upstream.unavailable && !upstream.builtin && button(t('删除'), { kind: 'small ghost', onclick: () => { void removeUpstream(upstream) } }),
      ].filter(Boolean),
      flush: true,
      body: table([
        { label: t('模型'), cell: (model: PageCatalogModel) => h('div', {},
          h('div', { class: 'title-line' },
            h('span', { class: 'cell-title' }, model.name),
            model.recommended && badge(t('推荐'), 'plain'),
            (model.input ?? []).includes('image') && badge(t('图片'), 'plain'),
            model.reasoningEfforts != null && model.reasoningEfforts !== false && badge(t('推理'), 'plain')),
          h('div', { class: 'cell-sub mono' }, model.id, model.upstreamModel !== model.id && ' → ' + model.upstreamModel)) },
        { label: t('场景包'), className: 'wrap', cell: (model: PageCatalogModel) => {
          const used = referencedBy.get(model.id) ?? []
          const linkBtn = writable && model.enabled
            ? button(used.length > 0 ? tf('关联 ({n})', { n: used.length }) : t('关联场景包'), {
              kind: 'small ghost',
              iconName: 'layers',
              onclick: () => { void openAssetProfilesDialog(ctx, { kind: 'model', asset: model, profiles: profileList, catalog }) },
            })
            : null
          if (used.length === 0) return linkBtn ?? h('span', { class: 'faint' }, '—')
          return h('div', { class: 'title-line' },
            h('span', {}, used.map((profile, index) => [index > 0 && '、', h('a', { href: '#/profiles/' + profile.id }, profile.name)])),
            linkBtn)
        } },
        { label: t('输入 / 输出（元 / 百万 Token）'), className: 'num', cell: (model: PageCatalogModel) => model.prices.input === null
          ? (writable
            ? h('div', { class: 'title-line' }, badge(t('未定价'), 'warn'), button(t('设置单价'), { kind: 'small ghost', onclick: () => { void modelDialog(ctx, catalog, model) } }))
            : badge(t('未定价'), 'warn'))
          : h('div', {}, price(model.prices.input) + ' / ' + price(model.prices.output), model.prices.cacheRead !== null && h('div', { class: 'cell-sub' }, tf('缓存命中 {p}', { p: price(model.prices.cacheRead) }))) },
        { label: t('上下文'), className: 'num', cell: (model: PageCatalogModel) => h('div', {},
          model.contextWindow ? contextTokens(model.contextWindow) : '—',
          model.maxTokens ? h('div', { class: 'cell-sub' }, tf('输出 {n}', { n: contextTokens(model.maxTokens) })) : null) },
        { label: t('状态'), cell: (model: PageCatalogModel) => writable
          ? h('div', { class: 'switch-inline' },
            switchControl({
              checked: model.enabled,
              label: tf('启用模型 {name}', { name: model.name }),
              tooltip: model.enabled ? t('停用模型') : t('启用模型'),
              onchange: (_next, event, setChecked) => { void toggle(model, asButton(event.currentTarget), setChecked) },
            }),
            h('span', { class: model.enabled ? 'switch-state' : 'switch-state off' }, model.enabled ? t('已启用') : t('已停用')))
          : badge(model.enabled ? t('已启用') : t('已停用'), model.enabled ? 'ok' : '') },
        { label: '', className: 'right', cell: (model: PageCatalogModel) => writable && h('div', { class: 'row-actions' },
          button(t('编辑'), { kind: 'small ghost', onclick: () => { void modelDialog(ctx, catalog, model) } }),
          button(t('删除'), { kind: 'small ghost', onclick: () => { void removeModel(model) } })) },
      ], catalog.models.filter(model => model.upstreamId === upstream.id),
      { emptyState: h('div', { class: 'panel-body muted' }, t('尚未添加模型，点击上方「配置与模型」即可快速勾选')) }),
    }))),
    ctx.me.gateway !== 'direct' && gatewayAccess(ctx),
  ].filter(Boolean))
}

/** Setup note shown only when the built-in gateway is not active. */
function gatewayAccess(ctx: ModelsPageContext): HTMLDetailsElement {
  const { gateway, gatewayCredential } = ctx.me
  const body = gateway === 'litellm'
    ? h('dl', { class: 'props' },
      h('dt', {}, t('凭据名称')), h('dd', {}, h('code', { class: 'mono' }, gatewayCredential)),
      h('dt', {}, t('签发与吊销')), h('dd', {}, t('首次同步配置时自动签发并续期，停用成员时通过 /key/delete 立即吊销')))
    : [
      h('p', { class: 'muted' }, t('在服务端环境变量中设置 DSMATRIX_GATEWAY=direct 并重启后，即可在本页添加模型服务商')),
      h('p', { class: 'muted' }, t('如需对接 LiteLLM，请设置 DSMATRIX_GATEWAY=litellm，并配置 LITELLM_URL 与 LITELLM_MASTER_KEY')),
      h('p', { class: 'muted' }, t('未启用服务端托管时，可由员工在客户端自行配置模型与 API Key')),
    ]
  return h('details', { class: 'panel gateway-access', open: getQueryParam(ctx.query, 'section') === 'gateway' },
    h('summary', { class: 'panel-head' }, h('h2', {}, t('服务端部署配置'))),
    h('div', { class: 'panel-body' }, body))
}

function providerPickerDialog(ctx: ModelsPageContext, catalog: PageCatalogData): Promise<unknown> {
  let query = ''
  const listHost = h('div')
  return openDialog({
    title: t('添加模型服务商'),
    wide: true,
    build: (close) => {
      const openCustom = (pasted: ParsedPastedConfig | null): void => {
        close()
        void upstreamDialog(ctx, { catalog, pasted })
      }
      const openPreset = (preset: ProviderPreset): void => {
        close()
        void upstreamDialog(ctx, { catalog, preset })
      }
      const search = searchBox(t('搜索服务商，或直接粘贴 curl、.env、JSON 配置'), (value) => {
        query = value
        draw()
      })
      const searchInput = search.querySelector('input')
      searchInput?.addEventListener('paste', (event) => {
        const text = event.clipboardData?.getData('text') ?? ''
        const parsed = parsePastedConfig(text)
        if (!parsed) return
        event.preventDefault()
        openCustom(parsed)
      })
      const draw = (): void => {
        const q = query.trim().toLowerCase()
        const matched = PROVIDER_PRESETS.filter(preset => {
          if (q === '') return true
          return preset.id.includes(q)
            || presetText(preset.name).toLowerCase().includes(q)
            || presetText(preset.note).toLowerCase().includes(q)
            || preset.baseUrl.toLowerCase().includes(q)
        })
        const groups = PRESET_GROUPS.map(group => {
          const items = matched.filter(preset => preset.kind === group.id)
          if (items.length === 0) return null
          return h('div', { class: 'preset-group' },
            h('div', { class: 'preset-group-title' }, group.label()),
            h('div', { class: 'preset-grid' }, items.map(preset => h('button', { type: 'button', class: 'preset-tile', onclick: () => { openPreset(preset) } },
              h('span', { class: 'preset-tile-name' }, presetText(preset.name)),
              h('span', { class: 'preset-tile-note' }, presetText(preset.note) || preset.baseUrl)))))
        }).filter((node): node is HTMLDivElement => node !== null)
        listHost.replaceChildren(...(groups.length > 0 ? groups : [empty({ iconName: 'search', title: t('没有匹配的预设'), text: t('可直接作为自定义兼容服务添加，或粘贴配置自动识别') })]))
      }
      draw()
      return {
        body: [
          h('div', { class: 'paste-bar' },
            search,
            button(t('粘贴配置'), { iconName: 'copy', onclick: () => { void pasteConfigDialog(ctx, catalog, () => { close() }) } }),
            button(t('自定义服务商'), { iconName: 'plus', onclick: () => { openCustom(null) } })),
          listHost,
        ],
        actions: [button(t('取消'), { onclick: () => { close() } })],
      }
    },
  })
}

/** Dedicated multi-line paste modal for curl / .env / JSON / plain "URL + Key" snippets. */
function pasteConfigDialog(
  ctx: ModelsPageContext,
  catalog: PageCatalogData,
  closeParent?: () => void,
): Promise<unknown> {
  const input = h('textarea', { class: 'paste-area', rows: 6, placeholder: t('粘贴任意格式：curl 命令、OPENAI_BASE_URL / API_KEY 环境变量、JSON 或「地址 + Key」文本…') })
  const feedback = h('div')
  let parsed: ParsedPastedConfig | null = null
  return openDialog({
    title: t('从配置文本识别'),
    isDirty: () => input.value.trim() !== '',
    build: (close) => {
      const next = button(t('识别并继续'), { kind: 'primary', disabled: true, onclick: () => {
        if (!parsed) return
        close()
        closeParent?.()
        void upstreamDialog(ctx, { catalog, pasted: parsed })
      } })
      const parse = (): void => {
        parsed = parsePastedConfig(input.value)
        next.disabled = !parsed
        if (input.value.trim() === '') { feedback.replaceChildren(); return }
        if (!parsed) {
          feedback.replaceChildren(callout('warn', t('未识别出接口地址或 API Key，请检查粘贴内容')))
          return
        }
        const found: string[] = []
        if (parsed.name) found.push(parsed.name)
        if (parsed.baseUrl) found.push(parsed.baseUrl)
        if (parsed.apiKey) found.push(t('已提取 API Key'))
        else if (parsed.placeholderKey) found.push(tf('示例占位 Key（{k}）需替换', { k: parsed.placeholderKey }))
        if (parsed.models.length > 0) found.push(tf('{n} 个模型', { n: parsed.models.length }))
        feedback.replaceChildren(callout('ok', found.join(' · ')))
      }
      input.addEventListener('input', parse)
      return {
        body: [field(t('配置文本'), input, t('仅在浏览器本地解析，保存前不会上传任何密钥')), feedback],
        actions: [button(t('取消'), { onclick: () => { close() } }), next],
      }
    },
  })
}

function upstreamDialog(ctx: ModelsPageContext, { upstream, preset, pasted, catalog }: UpstreamDialogOptions = {}): Promise<boolean | undefined> {
  const candidateUrl = pasted?.baseUrl || upstream?.baseUrl
  const matchedFromUrl = !preset && candidateUrl ? findPresetByUrl(candidateUrl) : null
  const activePreset = preset ?? matchedFromUrl?.preset ?? null
  const regions: ProviderPresetRegion[] = activePreset?.regions ?? []
  let activeRegion: ProviderPresetRegion | null = matchedFromUrl?.region ?? regions[0] ?? null

  const draft = {
    name: upstream?.name ?? pasted?.name ?? (activePreset ? presetText(activePreset.name) : ''),
    baseUrl: upstream?.baseUrl ?? pasted?.baseUrl ?? activeRegion?.baseUrl ?? activePreset?.baseUrl ?? '',
    apiKey: pasted?.apiKey ?? '',
  }
  const pastedModels = pasted?.models ?? []
  const registered = new Map<string, PageCatalogModel>((catalog?.models ?? []).filter(model => model.upstreamId === upstream?.id).map(model => [model.upstreamModel, model]))
  const selected = new Set<string>(pastedModels.filter(id => !registered.has(id)))
  const initialModels = [...new Set([...registered.keys(), ...pastedModels, ...(activePreset?.models ?? [])])]
  const pristine = JSON.stringify(draft)

  return openDialog<boolean>({
    title: upstream ? tf('编辑服务商：{name}', { name: upstream.builtin ? t('默认服务商') : upstream.name }) : (activePreset ? tf('添加 {name}', { name: presetText(activePreset.name) }) : t('添加自定义服务商')),
    wide: true,
    isDirty: () => JSON.stringify(draft) !== pristine || selected.size > 0,
    build: (close) => {
      const nameError = h('div', { class: 'error', role: 'alert' })
      const urlError = h('div', { class: 'error', role: 'alert' })
      const nameInput = h('input', {
        value: draft.name,
        placeholder: t('例如：DeepSeek 官方'),
        oninput: (event: Event) => {
          draft.name = (event.target as HTMLInputElement).value
          setFieldError(nameInput, nameError, '')
        },
      })
      const urlInput = h('input', {
        value: draft.baseUrl,
        class: 'mono',
        placeholder: 'https://api.deepseek.com/v1',
        oninput: (event: Event) => {
          draft.baseUrl = (event.target as HTMLInputElement).value
          setFieldError(urlInput, urlError, '')
        },
      })
      const keyInputId = 'upstream-api-key-' + String(Math.random()).slice(2, 8)
      const keyInput = h('input', {
        id: keyInputId,
        type: 'password',
        autocomplete: 'off',
        value: draft.apiKey,
        placeholder: upstream?.hasKey ? t('已设置，留空则不修改') : (activePreset?.noKey ? t('本地服务可留空') : 'sk-…'),
        oninput: (event: Event) => { draft.apiKey = (event.target as HTMLInputElement).value },
      })
      const noticeHost = h('div')
      const regionHost = h('div')
      const keysLinkHost = h('span')

      const paintNotice = (text: string, tone = 'ok'): void => {
        noticeHost.replaceChildren(text ? callout(tone, text) : '')
      }
      if (pasted) {
        const items: string[] = []
        if (pasted.baseUrl) items.push(t('接口地址'))
        if (pasted.apiKey) items.push('API Key')
        if (pasted.models.length > 0) items.push(tf('{n} 个模型', { n: pasted.models.length }))
        const msg = items.length > 0 ? tf('已自动填充：{items}', { items: items.join('、') }) : ''
        if (pasted.placeholderKey) paintNotice(tf('粘贴内容中的「{k}」为占位符，请填写你的真实 API Key', { k: pasted.placeholderKey }), 'warn')
        else if (pasted.urlHole) paintNotice(tf('请替换接口地址中的占位符：{part}', { part: pasted.urlHole }), 'warn')
        else if (msg) paintNotice(msg, 'ok')
      }

      const paintKeysLink = (): void => {
        const url = activeRegion?.keysUrl ?? activePreset?.keysUrl ?? ''
        keysLinkHost.replaceChildren(url ? h('a', { href: url, target: '_blank', rel: 'noreferrer' }, t('获取 API Key ↗')) : '')
      }
      const paintRegions = (): void => {
        if (regions.length <= 1) { regionHost.replaceChildren(); return }
        regionHost.replaceChildren(h('div', { class: 'field' },
          h('div', { class: 'label' }, t('线路 / 套餐')),
          h('div', { class: 'preset-regions' }, regions.map(region => h('button', {
            type: 'button',
            class: 'preset-region' + (region === activeRegion ? ' on' : ''),
            onclick: () => {
              activeRegion = region
              draft.baseUrl = region.baseUrl
              urlInput.value = region.baseUrl
              paintRegions()
              paintKeysLink()
            },
          }, presetText(region.label))))))
      }
      paintRegions()
      paintKeysLink()

      // Pasting a curl / .env / JSON snippet straight into the URL input fills the whole form.
      urlInput.addEventListener('paste', (event) => {
        const text = event.clipboardData?.getData('text') ?? ''
        const hit = parsePastedConfig(text)
        if (!hit || (!hit.apiKey && hit.source === 'text' && !/\n/.test(text))) return
        event.preventDefault()
        if (hit.baseUrl) { draft.baseUrl = hit.baseUrl; urlInput.value = hit.baseUrl }
        if (hit.name && draft.name.trim() === '') { draft.name = hit.name; nameInput.value = hit.name }
        if (hit.apiKey && draft.apiKey === '') { draft.apiKey = hit.apiKey; keyInput.value = hit.apiKey }
        paintNotice(hit.placeholderKey
          ? tf('已提取地址；「{k}」为占位符，请粘贴真实 API Key', { k: hit.placeholderKey })
          : t('已从粘贴配置自动填充接口地址与密钥'), hit.placeholderKey ? 'warn' : 'ok')
      })

      const modelPicker = upstreamModelPicker(initialModels, registered, selected, async () => {
        const savedConnection = upstream && draft.baseUrl.trim() === upstream.baseUrl && draft.apiKey.trim() === ''
        return savedConnection
          ? api<UpstreamTestResult>('POST', '/admin/api/catalog/upstreams/' + encodeURIComponent(upstream.id) + '/test', undefined, { timeoutMs: 120_000 })
          : api<UpstreamTestResult>('POST', '/admin/api/catalog/upstreams/test', { baseUrl: draft.baseUrl, apiKey: draft.apiKey }, { timeoutMs: 120_000 })
      })

      const save = button(t('保存'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          if (!upstream?.builtin) {
            let firstInvalid: HTMLInputElement | null = null
            if (setFieldError(nameInput, nameError, draft.name.trim() === '' ? t('请填写服务商名称') : '')) firstInvalid ??= nameInput
            if (setFieldError(urlInput, urlError, !HTTP_URL_RE.test(draft.baseUrl.trim()) ? t('请填写以 http:// 或 https:// 开头的接口地址') : '')) firstInvalid ??= urlInput
            if (firstInvalid) { firstInvalid.focus(); return }
          }
          const models = [...selected].map(upstreamModel => ({ ...guessModelSpec(upstreamModel), upstreamModel }))
          const body = upstream?.builtin
            ? { models }
            : { name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), ...(draft.apiKey ? { apiKey: draft.apiKey } : {}), models }
          await (upstream
            ? api('PATCH', '/admin/api/catalog/upstreams/' + encodeURIComponent(upstream.id), body)
            : api('POST', '/admin/api/catalog/upstreams', body))
          toast(models.length > 0 ? t('已保存服务商，接下来可在场景包中启用这些模型') : t('已保存服务商'), '', models.length > 0 ? { label: t('去场景包'), href: '#/profiles' } : null)
          close(true)
          void ctx.refresh()
        })
      } })

      return {
        body: [
          upstream?.builtin
            ? h('p', { class: 'muted' }, upstream.baseUrl)
            : [noticeHost, regionHost, h('div', { class: 'field-row' },
              field(t('名称'), nameInput, null, nameError),
              field(t('接口地址'), urlInput, t('OpenAI 兼容地址（通常以 /v1 结尾），可直接粘贴 curl 或 .env 自动填充'), urlError)),
            h('div', { class: 'field' },
              h('div', { class: 'label-row' }, h('label', { for: keyInputId }, 'API Key'), keysLinkHost),
              keyInput,
              h('div', { class: 'help' }, t('加密保存在服务端，保存后不再显示')))],
          modelPicker,
        ],
        actions: [button(t('取消'), { onclick: () => { close() } }), save],
      }
    },
  })
}

function upstreamModelPicker(
  initialModels: readonly string[],
  registered: ReadonlyMap<string, PageCatalogModel>,
  selected: Set<string>,
  load: () => Promise<UpstreamTestResult>,
): HTMLElement {
  const available = new Set(initialModels)
  let query = ''
  let onlySelected = false
  const list = h('div', { class: 'import-list' })
  const status = h('div', { role: 'status' })
  const count = h('span', { class: 'help' })
  const search = searchBox(t('筛选模型 ID'), value => { query = value.trim().toLowerCase(); draw() })
  const manual = h('input', { 'aria-label': t('手动输入模型 ID'), placeholder: t('手动输入模型 ID'), class: 'mono' })

  const draw = (): void => {
    count.textContent = tf('已选 {n} 个模型', { n: selected.size })
    const shown = [...available].filter(id => (!onlySelected || selected.has(id) || registered.has(id)) && id.toLowerCase().includes(query))
    list.replaceChildren(...shown.map(id => {
      const model = registered.get(id)
      const spec = model ?? guessModelSpec(id)
      const checked = model !== undefined || selected.has(id)
      return h('label', { class: 'import-item' + (checked ? ' on' : '') },
        h('input', { type: 'checkbox', checked, disabled: model !== undefined, onchange: (event: Event) => {
          const target = event.target as HTMLInputElement
          if (target.checked) selected.add(id); else selected.delete(id)
          if (onlySelected) draw()
          else {
            target.closest('.import-item')?.classList.toggle('on', target.checked)
            count.textContent = tf('已选 {n} 个模型', { n: selected.size })
          }
        } }),
        h('div', { class: 'import-item-main' },
          h('div', { class: 'title-line' }, h('span', { class: 'cell-title' }, spec.name || id),
            model && badge(model.enabled ? t('已添加') : t('已停用'), 'plain')),
          h('div', { class: 'cell-sub mono' }, id)),
        h('div', { class: 'import-item-meta' }, spec.prices.input === null ? t('未定价') : price(spec.prices.input) + ' / ' + price(spec.prices.output)))
    }))
    if (shown.length === 0) list.append(h('p', { class: 'help' }, t('点击「获取模型列表」自动拉取，或在下方手动输入模型 ID')))
  }

  const addManual = (): void => {
    const id = manual.value.trim()
    if (!id) return
    available.add(id)
    if (!registered.has(id)) selected.add(id)
    manual.value = ''
    if (query) {
      const searchInput = search.querySelector('input')
      if (searchInput) searchInput.value = ''
      query = ''
    }
    draw()
  }
  manual.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addManual() } })

  const fetchModels = button(t('获取模型列表'), { onclick: () => {
    void busy(fetchModels, async () => {
      status.replaceChildren(h('p', { class: 'help' }, t('正在获取服务商可用模型列表…')))
      try {
        const result = await load()
        if (!result.ok) {
          if (result.status === 401 || result.status === 403) {
            status.replaceChildren(callout('bad', tf('API Key 无效或无权限（HTTP {status}），请检查服务商 Key 后重试', { status: result.status })))
            return
          }
          if (result.errorCode === 'upstream_blocked') {
            status.replaceChildren(callout('bad', formatUpstreamProbeError(result)))
            return
          }
          throw new Error(formatUpstreamProbeError(result))
        }
        for (const id of result.models) if (id.trim()) available.add(id.trim())
        status.replaceChildren(h('p', { class: 'help' }, result.models.length > 0
          ? tf('已获取 {n} 个模型', { n: result.models.length })
          : t('服务商未返回模型列表')))
        draw()
      } catch (error) {
        status.replaceChildren(callout('warn', tf('无法获取模型列表（{reason}），可在下方手动添加', { reason: errorMessage(error) })))
      }
    })
  } })
  draw()
  const onlySelectedPill = pill(t('仅看已选'), {
    active: onlySelected,
    onclick: () => {
      onlySelected = !onlySelected
      onlySelectedPill.classList.toggle('active', onlySelected)
      onlySelectedPill.setAttribute('aria-pressed', onlySelected ? 'true' : 'false')
      draw()
    },
  })
  return h('section', { class: 'provider-model-picker' },
    h('div', { class: 'section-title' }, t('模型')),
    h('p', { class: 'help' }, t('勾选需要启用的模型，保存后即可在场景包中选用；右侧为参考单价（输入 / 输出，元 / 百万 Token）')),
    h('div', { class: 'filters' }, search, fetchModels, onlySelectedPill, count),
    status, list,
    h('div', { class: 'inline-add' }, manual, button(t('添加模型'), { onclick: addManual })))
}

function modelDialog(
  ctx: ModelsPageContext,
  catalog: PageCatalogData,
  model?: PageCatalogModel,
  upstreamId = '',
): Promise<boolean | undefined> {
  const initialInput: ModelInputModality[] = Array.isArray(model?.input) && model.input.length > 0 ? [...model.input] : ['text']
  const initialReasoning: ModelReasoningEfforts | null = model?.reasoningEfforts && typeof model.reasoningEfforts === 'object'
    ? { ...model.reasoningEfforts }
    : null
  const draft: ModelDraft = model ? {
    id: model.id,
    name: model.name,
    upstreamId: model.upstreamId,
    upstreamModel: model.upstreamModel,
    prices: { ...model.prices },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens ?? null,
    input: initialInput,
    reasoningEfforts: initialReasoning,
    recommended: model.recommended,
    enabled: model.enabled,
  } : {
    id: '', name: '', upstreamId, upstreamModel: '',
    prices: { input: null, output: null, cacheRead: null },
    contextWindow: null, maxTokens: null,
    input: ['text'], reasoningEfforts: null,
    recommended: false, enabled: true,
  }
  const idError = h('div', { class: 'error', role: 'alert' })
  const priceError = h('div', { class: 'error', role: 'alert' })
  const ctxError = h('div', { class: 'error', role: 'alert' })
  const maxTokensError = h('div', { class: 'error', role: 'alert' })
  const reasoningError = h('div', { class: 'error', role: 'alert' })
  const idInput = h('input', {
    value: draft.id,
    class: 'mono',
    readonly: Boolean(model),
    oninput: (event: Event) => {
      draft.id = (event.target as HTMLInputElement).value
      setFieldError(idInput, idError, '')
    },
  })
  const nameInput = h('input', { value: draft.name, placeholder: t('比如 DeepSeek Chat') })
  const upstreamModelInput = h('input', { value: draft.upstreamModel, class: 'mono', placeholder: t('留空则与模型 ID 相同') })
  const inputPriceEl = h('input', { type: 'number', min: '0', step: '0.01', value: draft.prices.input ?? '', placeholder: '—' })
  const outputPriceEl = h('input', { type: 'number', min: '0', step: '0.01', value: draft.prices.output ?? '', placeholder: '—' })
  const cachePriceEl = h('input', { type: 'number', min: '0', step: '0.01', value: draft.prices.cacheRead ?? '', placeholder: '—' })
  const ctxInput = h('input', { type: 'number', min: '1', step: '1', value: draft.contextWindow ?? '', placeholder: t('例如：128000') })
  const maxTokensInput = h('input', { type: 'number', min: '1', step: '1', value: draft.maxTokens ?? '', placeholder: t('例如：16384') })
  const num = (value: string): number | null => (value === '' ? null : Number(value))

  const inputCheckboxes = INPUT_MODALITIES.map((value) => h('input', {
    type: 'checkbox',
    value,
    checked: draft.input.includes(value),
    onchange: (event: Event) => {
      const target = event.target as HTMLInputElement
      const next = INPUT_MODALITIES.filter(v => (v === value ? target.checked : draft.input.includes(v)))
      if (next.length === 0) return
      draft.input = next
      syncInputCheckboxes()
    },
  }))
  const syncInputCheckboxes = (): void => {
    for (const cb of inputCheckboxes) {
      const modality = INPUT_MODALITIES.find(v => v === cb.value)
      cb.checked = modality !== undefined && draft.input.includes(modality)
      cb.disabled = draft.input.length === 1 && cb.checked
      cb.closest('.check')?.classList.toggle('on', cb.checked)
    }
  }
  syncInputCheckboxes()

  const reasoningToggle = h('input', {
    type: 'checkbox',
    checked: draft.reasoningEfforts !== null,
    onchange: (event: Event) => {
      const target = event.target as HTMLInputElement
      draft.reasoningEfforts = target.checked ? { ...INITIAL_REASONING_EFFORTS } : null
      target.closest('.check')?.classList.toggle('on', target.checked)
      reasoningError.textContent = ''
      drawReasoning()
    },
  })
  const reasoningRowsHost = h('div', { class: 'reasoning-editor' })
  const drawReasoning = (): void => {
    reasoningToggle.checked = draft.reasoningEfforts !== null
    reasoningToggle.closest('.check')?.classList.toggle('on', reasoningToggle.checked)
    if (draft.reasoningEfforts === null) {
      reasoningRowsHost.replaceChildren()
      return
    }
    const entries = Object.entries(draft.reasoningEfforts)
    const used = entries.map(([level]) => level)
    const choicesFor = (level: string): string[] => [
      ...(REASONING_LEVELS.some(candidate => candidate === level) ? [] : [level]),
      ...REASONING_LEVELS.filter(choice => choice === level || !used.includes(choice)),
    ]
    const rows: HTMLElement[] = []
    if (entries.length > 0) {
      rows.push(h('div', { class: 'reasoning-row reasoning-head', 'aria-hidden': 'true' },
        h('span', { class: 'help' }, t('级别')),
        h('span', { class: 'help' }, t('发送值'))))
    }
    for (const [index, [level, wire]] of entries.entries()) {
      const levelSelect = select(
        choicesFor(level).map((choice): [string, string] => [choice, choice]),
        level,
        (to) => {
          const nextLevel = findReasoningLevel(to)
          if (!nextLevel) return
          draft.reasoningEfforts = renameReasoningLevel(draft.reasoningEfforts, index, nextLevel)
          reasoningError.textContent = ''
          drawReasoning()
        },
        t('推理级别'),
      )
      const valueInput = h('input', {
        type: 'text',
        class: 'mono',
        maxlength: 100,
        value: typeof wire === 'string' ? wire : '',
        placeholder: level === 'off' ? t('不发送（默认）') : level,
        disabled: level === 'off',
        'aria-label': level + ' ' + t('发送值'),
        oninput: (event: Event) => {
          const trimmed = (event.target as HTMLInputElement).value.trim()
          const nextWire = level === 'off' ? null : (trimmed === '' ? '' : trimmed)
          draft.reasoningEfforts = setReasoningWire(draft.reasoningEfforts, index, nextWire)
          reasoningError.textContent = ''
        },
        onblur: (event: FocusEvent) => {
          const target = event.target as HTMLInputElement
          if (level !== 'off' && target.value.trim() === '') {
            target.value = level
            draft.reasoningEfforts = setReasoningWire(draft.reasoningEfforts, index, level)
          }
        },
      })
      rows.push(h('div', { class: 'reasoning-row' },
        levelSelect,
        valueInput,
        button(t('删除'), {
          kind: 'small ghost',
          onclick: () => {
            draft.reasoningEfforts = removeReasoningLevel(draft.reasoningEfforts, index)
            reasoningError.textContent = ''
            drawReasoning()
          },
        })))
    }
    rows.push(h('div', { class: 'reasoning-actions' },
      button(t('添加级别'), {
        kind: 'small',
        iconName: 'plus',
        disabled: REASONING_LEVELS.every(level => used.includes(level)),
        onclick: () => {
          draft.reasoningEfforts = addReasoningLevel(draft.reasoningEfforts)
          reasoningError.textContent = ''
          drawReasoning()
        },
      })))
    reasoningRowsHost.replaceChildren(...rows)
  }
  drawReasoning()

  let manualPrice = draft.prices.input !== null
  const applyGuessed = (modelId: string, force = false): void => {
    const spec = guessModelSpec(modelId)
    if (force) { draft.name = spec.name; nameInput.value = spec.name }
    if ((!manualPrice || force) && spec.prices.input !== null) {
      draft.prices = { ...spec.prices }
      inputPriceEl.value = String(spec.prices.input)
      outputPriceEl.value = spec.prices.output === null ? '' : String(spec.prices.output)
      cachePriceEl.value = spec.prices.cacheRead === null ? '' : String(spec.prices.cacheRead)
    }
    if ((draft.contextWindow === null || force) && spec.contextWindow !== null) {
      draft.contextWindow = spec.contextWindow
      ctxInput.value = String(spec.contextWindow)
    }
    if ((draft.maxTokens === null || force) && spec.maxTokens !== null) {
      draft.maxTokens = spec.maxTokens
      maxTokensInput.value = String(spec.maxTokens)
    }
    if (((draft.input.length === 1 && draft.input[0] === 'text') || force) && spec.input.length > 0) {
      draft.input = [...spec.input]
      syncInputCheckboxes()
    }
    if (force) {
      draft.reasoningEfforts = spec.reasoningEfforts === null ? null : { ...spec.reasoningEfforts }
      drawReasoning()
    } else if (draft.reasoningEfforts === null && spec.reasoningEfforts !== null) {
      draft.reasoningEfforts = { ...spec.reasoningEfforts }
      drawReasoning()
    }
  }
  const fillReferencePrice = (): void => {
    const modelId = draft.upstreamModel || draft.id
    if (guessModelSpec(modelId).prices.input === null) {
      toast(t('暂未收录该模型的参考单价，请按服务商价格手动填写'), 'bad')
      return
    }
    applyGuessed(modelId, true)
  }

  nameInput.addEventListener('input', (event) => { draft.name = (event.target as HTMLInputElement).value })
  upstreamModelInput.addEventListener('input', (event) => { draft.upstreamModel = (event.target as HTMLInputElement).value })
  const clearPriceError = (): void => {
    setFieldError(inputPriceEl, priceError, '')
    outputPriceEl.removeAttribute('aria-invalid')
    cachePriceEl.removeAttribute('aria-invalid')
  }
  inputPriceEl.addEventListener('input', (event) => { manualPrice = true; draft.prices.input = num((event.target as HTMLInputElement).value); clearPriceError() })
  outputPriceEl.addEventListener('input', (event) => { manualPrice = true; draft.prices.output = num((event.target as HTMLInputElement).value); clearPriceError() })
  cachePriceEl.addEventListener('input', (event) => { manualPrice = true; draft.prices.cacheRead = num((event.target as HTMLInputElement).value); clearPriceError() })
  ctxInput.addEventListener('input', (event) => { draft.contextWindow = num((event.target as HTMLInputElement).value); setFieldError(ctxInput, ctxError, '') })
  maxTokensInput.addEventListener('input', (event) => { draft.maxTokens = num((event.target as HTMLInputElement).value); setFieldError(maxTokensInput, maxTokensError, '') })

  const pickerButton = h('button', {}, h('selectedcontent'))
  const picker = h('select', { 'aria-label': t('从服务商选择'), disabled: true, onchange: (event: Event) => {
    const picked = (event.target as HTMLSelectElement).value
    if (picked === '') return
    if (!model && !draft.id) { draft.id = picked; idInput.value = picked }
    draft.upstreamModel = picked
    upstreamModelInput.value = picked
    applyGuessed(picked)
  } }, pickerButton)
  const pickerHelp = document.createTextNode(t('正在获取服务商模型列表…'))
  let offeredGeneration = 0
  const loadOffered = async (): Promise<void> => {
    const generation = ++offeredGeneration
    picker.disabled = true
    picker.replaceChildren(pickerButton, h('option', { value: '' }, t('正在获取服务商模型列表…')))
    pickerHelp.data = t('正在获取服务商模型列表…')
    let result: UpstreamTestResult
    try {
      result = await api<UpstreamTestResult>('POST', '/admin/api/catalog/upstreams/' + encodeURIComponent(draft.upstreamId) + '/test', undefined, { timeoutMs: 120_000 })
    } catch (error) {
      if (generation !== offeredGeneration) return
      picker.replaceChildren(pickerButton, h('option', { value: '' }, t('获取失败，可手动填写')))
      pickerHelp.data = errorMessage(error)
      return
    }
    if (generation !== offeredGeneration) return
    if (result.models.length > 0) {
      picker.replaceChildren(pickerButton, h('option', { value: '' }, t('从服务商提供的模型里选择…')), ...result.models.map(id => h('option', { value: id }, id)))
      picker.disabled = false
      pickerHelp.data = tf('提供 {n} 个模型，选择后自动填充名称与参考单价', { n: result.models.length })
    } else {
      picker.replaceChildren(pickerButton, h('option', { value: '' }, t('获取失败，可手动填写')))
      pickerHelp.data = result.ok ? t('服务商未返回模型列表，请手动填写') : tf('无法连接服务商（{reason}），请手动填写', { reason: result.error ?? 'HTTP ' + String(result.status ?? '') })
    }
  }
  if (draft.upstreamId) void loadOffered()

  const recCheckbox = h('input', {
    type: 'checkbox',
    checked: draft.recommended,
    onchange: (event: Event) => {
      const target = event.target as HTMLInputElement
      draft.recommended = target.checked
      target.closest('.check')?.classList.toggle('on', draft.recommended)
    },
  })
  const pristine = JSON.stringify(draft)

  return openDialog<boolean>({
    title: model ? tf('编辑模型：{name}', { name: model.name }) : t('添加自定义模型'),
    wide: true,
    isDirty: () => JSON.stringify(draft) !== pristine,
    build: (close) => {
      const save = button(t('保存'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          const id = draft.id.trim()
          let firstInvalid: HTMLElement | null = null
          if (!id) {
            setFieldError(idInput, idError, t('请填写模型 ID'))
            firstInvalid ??= idInput
          } else if (!CATALOG_MODEL_ID.test(id)) {
            setFieldError(idInput, idError, t('模型 ID 须以字母或数字开头，仅支持字母、数字和 . _ : / @ -，最长 100 个字符'))
            firstInvalid ??= idInput
          }
          const badPrice = (v: number | null): boolean => v !== null && (!Number.isFinite(v) || v < 0)
          if ((draft.prices.input === null) !== (draft.prices.output === null)) {
            setFieldError(draft.prices.input === null ? inputPriceEl : outputPriceEl, priceError, t('请同时填写输入和输出单价，或同时留空'))
            firstInvalid ??= (draft.prices.input === null ? inputPriceEl : outputPriceEl)
          } else if (badPrice(draft.prices.input) || badPrice(draft.prices.output) || badPrice(draft.prices.cacheRead)) {
            const target = badPrice(draft.prices.input) ? inputPriceEl : badPrice(draft.prices.output) ? outputPriceEl : cachePriceEl
            setFieldError(target, priceError, t('单价必须为 0 或正数'))
            firstInvalid ??= target
          }
          if (draft.contextWindow !== null && (!Number.isInteger(draft.contextWindow) || draft.contextWindow <= 0 || draft.contextWindow > 100_000_000)) {
            setFieldError(ctxInput, ctxError, t('上下文长度必须为正整数'))
            firstInvalid ??= ctxInput
          }
          if (draft.maxTokens !== null && (!Number.isInteger(draft.maxTokens) || draft.maxTokens <= 0 || draft.maxTokens > 100_000_000)) {
            setFieldError(maxTokensInput, maxTokensError, t('最大输出 Token 数必须为正整数'))
            firstInvalid ??= maxTokensInput
          }
          if (draft.reasoningEfforts !== null) {
            const entries = Object.entries(draft.reasoningEfforts)
            if (!entries.some(([level]) => level !== 'off')) {
              reasoningError.textContent = t('开启推理等级时至少需要保留一个非 off 级别')
              firstInvalid ??= reasoningToggle
            } else if (entries.some(([level, wire]) => level !== 'off' && (typeof wire !== 'string' || wire.trim() === ''))) {
              reasoningError.textContent = t('非 off 推理级别的发送值不能为空')
              firstInvalid ??= reasoningToggle
            } else if (entries.some(([level, wire]) => level !== 'off' && typeof wire === 'string' && wire.trim().length > 100)) {
              reasoningError.textContent = t('推理级别发送值不能超过 100 个字符')
              firstInvalid ??= reasoningToggle
            }
          }
          if (firstInvalid) { firstInvalid.focus(); return }
          await api('PUT', '/admin/api/catalog/models/' + encodeURIComponent(id), {
            name: draft.name.trim() || id,
            upstreamId: draft.upstreamId,
            upstreamModel: draft.upstreamModel.trim() || id,
            prices: draft.prices,
            contextWindow: draft.contextWindow,
            maxTokens: draft.maxTokens,
            input: draft.input,
            reasoningEfforts: draft.reasoningEfforts,
            recommended: draft.recommended,
            enabled: draft.enabled,
            ...(model ? {} : { createOnly: true }),
          })
          toast(t('已保存模型'))
          close(true)
          void ctx.refresh()
        })
      } })
      return {
        body: [
          h('div', { class: 'field-row' },
            field(t('服务商'), model
              ? select(
                catalog.upstreams.map((upstream): [string, string] => [upstream.id, upstream.builtin ? t('默认服务商') : upstream.name]),
                draft.upstreamId,
                (value) => { draft.upstreamId = value; void loadOffered() },
                t('服务商'),
              )
              : h('div', {}, upstreamId === 'default' ? t('默认服务商') : catalog.upstreams.find(upstream => upstream.id === upstreamId)?.name)),
            field(t('从服务商选择'), picker, pickerHelp)),
          h('div', { class: 'field-row' },
            field(t('模型 ID'), idInput, t('在场景包与模型调用中使用的标识，保存后不可修改'), idError),
            field(t('显示名称'), nameInput)),
          h('div', { class: 'field-row' },
            field(t('服务商模型 ID'), upstreamModelInput, t('向服务商发起请求时使用的真实模型 ID，留空则与上方一致'))),
          h('div', { class: 'section-title split' }, t('计费单价（元 / 百万 Token）'),
            button(t('填充参考价'), { kind: 'small ghost', onclick: fillReferencePrice })),
          h('div', { class: 'field-row' }, field(t('输入'), inputPriceEl), field(t('输出'), outputPriceEl), field(t('缓存命中'), cachePriceEl)),
          priceError,
          h('p', { class: 'help' }, t('缓存命中留空则按输入单价计算；全部留空将仅统计用量、不计费用')),
          h('div', { class: 'field-row' },
            field(t('上下文窗口（Token）'), ctxInput, null, ctxError),
            field(t('最大输出 Token 数'), maxTokensInput, null, maxTokensError)),
          field(t('输入类型'), h('div', { class: 'checks inline' }, INPUT_MODALITIES.map((value, idx) => h('label', { class: 'check' + (draft.input.includes(value) ? ' on' : '') }, inputCheckboxes[idx], INPUT_MODALITY_LABELS[value])))),
          field(t('推理等级'), [
            h('div', { class: 'checks inline' },
              h('label', { class: 'check' + (draft.reasoningEfforts !== null ? ' on' : '') }, reasoningToggle, t('支持推理（向客户端下发推理等级选项）'))),
            reasoningRowsHost,
          ], null, reasoningError),
          h('div', { class: 'checks inline' },
            h('label', { class: 'check' + (draft.recommended ? ' on' : '') }, recCheckbox, t('推荐给员工')),
            h('label', { class: 'check' + (draft.enabled ? ' on' : '') }, h('input', {
              type: 'checkbox',
              checked: draft.enabled,
              onchange: (event: Event) => {
                const target = event.target as HTMLInputElement
                draft.enabled = target.checked
                target.closest('.check')?.classList.toggle('on', draft.enabled)
              },
            }), t('启用'))),
        ],
        actions: [button(t('取消'), { onclick: () => { close() } }), save],
      }
    },
  })
}
