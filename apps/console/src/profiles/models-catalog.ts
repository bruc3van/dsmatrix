import { t, tf } from '../i18n.ts'
import { contextTokens } from '../format.ts'
import {
  badge, busy, button, callout, empty, h, openDialog, panel, table, } from '../ui.ts'
import type { ModelEntry, ModelRoute } from '@dsmatrix/protocol/desired-state'
import type { ProfileSpec } from '@dsmatrix/protocol/profile'
import type { CatalogModelRecord, ModelCatalogData } from '../types.ts'
import { sameMembers } from './resolver.ts'
import type {
  CompanyModelRouteResult,
  GatewayContextLike,
  ProfilePageContext,
  ProfileCatalogModel,
  ProfileDraft,
} from './types.ts'

export function modelsTab(
  ctx: ProfilePageContext,
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  catalog: ModelCatalogData,
): HTMLDivElement {
  const spec = draft.spec
  const host = h('div')
  const gatewayCredential = ctx.me.gatewayCredential ?? 'DSMATRIX_ORG_GATEWAY_KEY'
  const catalogById = new Map<string, ProfileCatalogModel>(catalog.models.map(model => [model.id, model as ProfileCatalogModel]))
  const providerNames = catalogProviderNames(catalog)
  const redraw = (focusSelector?: string) => {
    changed()
    host.replaceChildren(content())
    if (focusSelector !== undefined) host.querySelector<HTMLElement>(focusSelector)?.focus()
  }

  const content = () => {
    const rows = Object.entries(spec.models?.providers ?? {}).flatMap(([key, route]) => route.models.map(model => {
      const entry = isCatalogRoute(ctx, route, gatewayCredential) ? catalogById.get(model.id) : undefined
      return { key, route, model, entry }
    }))
    const defaultValue = spec.models?.default
    return panel({
      title: t('模型'),
      description: t('选择员工可用的模型，并可在列表中直接指定新会话默认模型'),
      actions: writable && ctx.me.gateway === 'direct'
        ? [button(t('选择模型'), { kind: 'small', iconName: 'cpu', onclick: () => { void busy(null, () => pickFromCatalog(ctx, spec, gatewayCredential, catalog, redraw)) } })]
        : [],
      body: [
        ctx.me.gateway !== 'direct' && callout('info', t('从模型库选择模型需启用服务端内置托管（DSMATRIX_GATEWAY=direct）；现有模型配置仍可查看或移除')),
        rows.length === 0
          ? h('p', { class: 'muted' }, t('未指定模型。员工需在客户端自行配置模型与 API Key'))
          : table([
              { label: t('模型'), cell: ({ key, model, entry }) => {
                const effective = entry ?? model
                const input = effective.input ?? []
                const hasReasoning = effective.reasoningEfforts != null && effective.reasoningEfforts !== false
                const isDefault = defaultValue?.provider === key && defaultValue?.model === model.id
                return h('div', {},
                  h('div', { class: 'title-line' },
                    effective.name ?? model.id,
                    isDefault && badge(t('默认'), 'ok'),
                    input.includes('image') && badge(t('图片'), 'plain'),
                    hasReasoning && badge(t('推理'), 'plain')),
                  h('div', { class: 'cell-sub mono' }, model.id))
              } },
              { label: t('服务商'), cell: ({ entry, route, key }) => entry
                ? ((entry.upstreamId !== undefined ? providerNames.get(entry.upstreamId) : undefined) ?? entry.upstreamId ?? key)
                : h('div', {}, route.displayName ?? key, h('div', { class: 'cell-sub' }, t('自定义路由'))) },
              { label: t('上下文'), className: 'num', cell: ({ model, entry }) => {
                const effective = entry ?? model
                return h('div', {},
                  effective.contextWindow ? contextTokens(effective.contextWindow) : '—',
                  effective.maxTokens ? h('div', { class: 'cell-sub' }, tf('输出 {n}', { n: contextTokens(effective.maxTokens) })) : null)
              } },
              { label: '', className: 'right', cell: ({ key, model }) => {
                if (!writable) return null
                const isDefault = defaultValue?.provider === key && defaultValue?.model === model.id
                const defKey = `${key}:${model.id}`
                const toggleBtn = isDefault
                  ? button(t('取消默认'), {
                      kind: 'small ghost',
                      onclick: () => {
                        if (spec.models) delete spec.models.default
                        redraw(`[data-model-default="${CSS.escape(defKey)}"]`)
                      },
                    })
                  : button(t('设为默认'), {
                      kind: 'small ghost',
                      onclick: () => {
                        if (spec.models) spec.models.default = { provider: key, model: model.id }
                        redraw(`[data-model-default="${CSS.escape(defKey)}"]`)
                      },
                    })
                toggleBtn.setAttribute('data-model-default', defKey)
                return h('div', { class: 'row-actions' },
                  toggleBtn,
                  button(t('移除'), { kind: 'small ghost', onclick: () => {
                    const currentModels = spec.models?.providers[key]?.models ?? []
                    replaceRouteModels(spec, key, currentModels.filter(item => item.id !== model.id))
                    redraw()
                  } }))
              } },
            ], rows),
      ],
    })
  }
  host.append(content())
  return host
}

export function catalogProviderNames(catalog: ModelCatalogData): Map<string, string> {
  return new Map<string, string>(catalog.upstreams.map(upstream => [upstream.id, upstream.builtin ? t('默认服务商') : upstream.name]))
}

/** Same display names from different upstreams must be distinguishable in the Agent's picker. */
export function profileCatalogModel(catalog: ModelCatalogData, model: ProfileCatalogModel): ProfileCatalogModel {
  if (!catalog.models.some(other => other.name === model.name && other.upstreamId !== model.upstreamId)) return model
  const upstreamId = model.upstreamId ?? ''
  const name = catalogProviderNames(catalog).get(upstreamId) ?? upstreamId
  return { ...model, name: (model.name ?? '') + ' / ' + name }
}

/** Build a DesiredState/ProfileSpec ModelEntry aligned with DSH pi-ai fields from a catalog model. */
export function modelEntryFromCatalog(catalog: ModelCatalogData, item: CatalogModelRecord): ModelEntry {
  const model = profileCatalogModel(catalog, item as ProfileCatalogModel)
  const entry: ModelEntry = {
    id: model.id,
    ...(model.name ? { name: model.name } : {}),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
  }
  if (Array.isArray(model.input) && model.input.length > 0) entry.input = [...model.input]
  if (model.reasoningEfforts === false) entry.reasoningEfforts = false
  else if (model.reasoningEfforts && typeof model.reasoningEfforts === 'object') entry.reasoningEfforts = { ...model.reasoningEfforts }
  return entry
}

export function catalogModelChoices(
  catalog: ModelCatalogData,
  selectable: readonly ProfileCatalogModel[],
  chosen: Set<string>,
): HTMLFieldSetElement[] {
  const upstreamNames = catalogProviderNames(catalog)
  const byUpstream = new Map<string, ProfileCatalogModel[]>()
  for (const model of selectable) {
    const upstreamId = model.upstreamId ?? ''
    let list = byUpstream.get(upstreamId)
    if (!list) {
      list = []
      byUpstream.set(upstreamId, list)
    }
    list.push(model)
  }
  const groups: [string, ProfileCatalogModel[]][] = [...byUpstream].map(([id, models]) => [upstreamNames.get(id) ?? id, models])
  return groups.map(([name, models]) => h('fieldset', { class: 'provider-model-group' },
    h('legend', { class: 'section-title' }, name),
    h('div', { class: 'checks' }, models.map(model => {
      return h('label', { class: 'check' + (chosen.has(model.id) ? ' on' : '') },
        h('input', { type: 'checkbox', checked: chosen.has(model.id), onchange: (event: Event) => {
          const target = event.target as HTMLInputElement
          if (target.checked) chosen.add(model.id); else chosen.delete(model.id)
          target.closest('.check')?.classList.toggle('on', target.checked)
        } }),
        h('div', {}, h('div', { class: 'check-title' }, model.name ?? model.id, model.recommended ? ' / ' + t('推荐') : ''),
          h('div', { class: 'check-desc mono' }, model.upstreamModel ?? model.id)))
    }))))
}

export function isCatalogRoute(ctx: GatewayContextLike, route: ModelRoute, credential: string): boolean {
  return ctx.me.gatewayUrl !== undefined
    && route.credential === credential && route.baseURL.replace(/\/+$/, '') === ctx.me.gatewayUrl.replace(/\/+$/, '')
}

export function replaceRouteModels(spec: ProfileSpec, key: string, models: ModelEntry[]): void {
  if (!spec.models) return
  const existingRoute = spec.models.providers[key]
  if (models.length > 0 && existingRoute) existingRoute.models = models
  else spec.models.providers = Object.fromEntries(Object.entries(spec.models.providers).filter(([name]) => name !== key))
  if (spec.models.default?.provider === key && !models.some(model => model.id === spec.models?.default?.model)) delete spec.models.default
  if (Object.keys(spec.models.providers).length === 0) delete spec.models
}

/** Build a shared company gateway provider route from enabled catalog models, reusing an existing route key if present. */
export function companyModelRoute(
  ctx: GatewayContextLike,
  catalog: ModelCatalogData,
  profiles: readonly { spec?: ProfileSpec }[] = [],
): CompanyModelRouteResult | undefined {
  if (ctx.me.gateway !== 'direct' || !ctx.me.gatewayUrl) return undefined
  const gatewayCredential = ctx.me.gatewayCredential ?? 'DSMATRIX_ORG_GATEWAY_KEY'
  const upstreamNames = catalogProviderNames(catalog)
  const catalogModels = Array.isArray(catalog?.models) ? catalog.models : []
  const available = catalogModels.filter(model => Boolean(model.enabled) && model.upstreamId !== undefined && upstreamNames.has(model.upstreamId))
  if (available.length === 0) return undefined
  let key: string | undefined
  for (const profile of profiles) {
    const hit = Object.entries(profile.spec?.models?.providers ?? {}).find(([, route]) => isCatalogRoute(ctx, route, gatewayCredential))
    if (hit) { key = hit[0]; break }
  }
  key ??= 'org-gateway-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')
  const models = available.map(item => modelEntryFromCatalog(catalog, item))
  return {
    key,
    route: { displayName: t('公司模型'), api: 'openai-completions', baseURL: ctx.me.gatewayUrl, credential: gatewayCredential, models },
  }
}

async function pickFromCatalog(
  ctx: ProfilePageContext,
  spec: ProfileSpec,
  gatewayCredential: string,
  catalog: ModelCatalogData,
  redraw: () => void,
): Promise<void> {
  const upstreamNames = catalogProviderNames(catalog)
  const available = catalog.models.filter((model): model is ProfileCatalogModel =>
    Boolean(model.enabled) && model.upstreamId !== undefined && upstreamNames.has(model.upstreamId),
  )
  const routes = Object.entries(spec.models?.providers ?? {})
  const existing = routes.find(([, route]) => isCatalogRoute(ctx, route, gatewayCredential))
  const selectedElsewhere = new Set<string>(routes.filter(([key, route]) => key !== existing?.[0] && isCatalogRoute(ctx, route, gatewayCredential))
    .flatMap(([, route]) => route.models.map(model => model.id)))
  const selectable = available.filter(model => !selectedElsewhere.has(model.id))
  const selectableIds = new Set<string>(selectable.map(model => model.id))
  const oldModels = existing?.[1].models ?? []
  const chosen = new Set<string>(oldModels.filter(model => selectableIds.has(model.id)).map(model => model.id))
  const initial = new Set<string>(chosen)
  const choices = catalogModelChoices(catalog, selectable, chosen)
  const picked = await openDialog<boolean>({
    title: t('按服务商选择模型'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => ({
      body: choices.length === 0
        ? empty({ iconName: 'cpu', title: t('暂无可选模型'), text: t('请先在「模型库」中添加并启用模型'), action: h('a', { class: 'btn', href: '#/models', onclick: () => { close() } }, t('前往模型库')) })
        : [h('p', { class: 'muted' }, t('勾选的模型将显示在员工的模型列表中，并按模型库单价统计费用')), choices],
      actions: choices.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('使用这些模型'), { kind: 'primary', onclick: () => { close(true) } })],
    }),
  })
  if (!picked || sameMembers(chosen, initial)) return

  const selectableById = new Map<string, ProfileCatalogModel>(selectable.map(item => [item.id, item]))
  const models: ModelEntry[] = oldModels
    .filter(model => !selectableIds.has(model.id) || chosen.has(model.id))
    .map(model => {
      const matched = selectableById.get(model.id)
      return matched ? modelEntryFromCatalog(catalog, matched) : model
    })
  for (const item of selectable) {
    if (!chosen.has(item.id) || initial.has(item.id)) continue
    models.push(modelEntryFromCatalog(catalog, item))
  }
  if (existing) replaceRouteModels(spec, existing[0], models)
  else if (ctx.me.gatewayUrl) {
    const key = 'org-gateway-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')
    spec.models ??= { providers: {} }
    spec.models.providers[key] = { displayName: t('公司模型'), api: 'openai-completions', baseURL: ctx.me.gatewayUrl, credential: gatewayCredential, models }
  }
  redraw()
}
