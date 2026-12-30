// Shared dialog for linking a library asset (skill, MCP, or catalog model) to one or more profiles in place.
import { t, tf } from './i18n.ts'
import { api, errorMessage, isApiError } from './api.ts'
import { companyModelRoute, isCatalogRoute, modelEntryFromCatalog } from './page-profiles.ts'
import { badge, busy, button, callout, checkboxCard, empty, h, openDialog, toast } from './ui.ts'
import type {
  CatalogModelRecord,
  ConsoleMe,
  ModelCatalogData,
  ModelEntry,
  ModelInputModality,
  ModelReasoningEfforts,
  ModelRoute,
  ProfileRecord,
  ProfileSpec,
} from './types.ts'

export type LinkableAssetKind = 'skill' | 'mcp' | 'model'

export interface LinkableAssetRecord {
  id: string
  title?: string | null
  name?: string | null
  contextWindow?: number | null
  maxTokens?: number | null
  input?: ModelInputModality[]
  reasoningEfforts?: false | ModelReasoningEfforts | null
}

export interface AssetProfilesContext {
  me: ConsoleMe
  refresh: () => Promise<void> | void
}

export interface OpenAssetProfilesDialogOptions {
  kind: LinkableAssetKind
  asset: LinkableAssetRecord
  profiles?: readonly ProfileRecord[] | null
  catalog?: ModelCatalogData | null
  onSaved?: () => Promise<void> | void
}

type BuildUpdatedSpecResult =
  | { ok: true; spec: ProfileSpec }
  | { ok: false; error: string }

function isAssetInProfile(kind: LinkableAssetKind, assetId: string, profile: ProfileRecord): boolean {
  const spec = profile.spec ?? {}
  if (kind === 'skill') {
    return (spec.skillLibrary ?? []).includes(assetId) || (spec.skills ?? []).some((item) => item.name === assetId)
  }
  if (kind === 'mcp') {
    return (spec.mcpLibrary ?? []).includes(assetId) || (spec.mcp ?? []).some((item) => item.name === assetId)
  }
  return Object.values(spec.models?.providers ?? {}).some((route) => (route.models ?? []).some((m) => m.id === assetId))
}

function buildUpdatedSpec(
  ctx: AssetProfilesContext,
  kind: LinkableAssetKind,
  asset: LinkableAssetRecord,
  profile: ProfileRecord,
  include: boolean,
  catalog: ModelCatalogData | null | undefined,
  allProfiles: readonly ProfileRecord[],
): BuildUpdatedSpecResult {
  const next: ProfileSpec = structuredClone(profile.spec ?? {})
  if (kind === 'skill') {
    const list = new Set(next.skillLibrary ?? [])
    if (include) {
      list.add(asset.id)
    } else {
      list.delete(asset.id)
      if (Array.isArray(next.skills)) {
        const remainingSkills = next.skills.filter((item) => item.name !== asset.id)
        if (remainingSkills.length > 0) next.skills = remainingSkills
        else delete next.skills
      }
    }
    if (list.size > 0) next.skillLibrary = [...list]
    else delete next.skillLibrary
    return { ok: true, spec: next }
  }
  if (kind === 'mcp') {
    const list = new Set(next.mcpLibrary ?? [])
    if (include) {
      list.add(asset.id)
    } else {
      list.delete(asset.id)
      if (Array.isArray(next.mcp)) {
        const remainingMcps = next.mcp.filter((item) => item.name !== asset.id)
        if (remainingMcps.length > 0) next.mcp = remainingMcps
        else delete next.mcp
      }
    }
    if (list.size > 0) next.mcpLibrary = [...list]
    else delete next.mcpLibrary
    return { ok: true, spec: next }
  }
  const gatewayCredential = ctx.me.gatewayCredential ?? 'DSMATRIX_ORG_GATEWAY_KEY'
  const effectiveCatalog: ModelCatalogData = catalog ?? { upstreams: [], models: [] }
  const baseRoute = companyModelRoute(ctx, effectiveCatalog, allProfiles)
  const models = next.models ?? { providers: {} }
  next.models = models
  const providers = (models.providers ??= {})
  const providerEntries = Object.entries(providers)
  const targetKey = providerEntries.find(([, route]) => isCatalogRoute(ctx, route, gatewayCredential))?.[0]
    ?? baseRoute?.key
  if (include) {
    if (!targetKey) {
      return { ok: false, error: t('当前未配置公司模型网关，无法直接关联目录模型') }
    }
    if (!providers[targetKey] && baseRoute) {
      providers[targetKey] = { ...structuredClone(baseRoute.route), models: [] }
    }
    const route = providers[targetKey]
    if (!route) {
      return { ok: false, error: t('当前未配置公司模型网关，无法直接关联目录模型') }
    }
    route.models ??= []
    if (!route.models.some((m) => m.id === asset.id)) {
      const entry: ModelEntry = catalog && Array.isArray(catalog.upstreams) && Array.isArray(catalog.models)
        ? modelEntryFromCatalog(catalog, asset as CatalogModelRecord)
        : {
            id: asset.id,
            ...(asset.name ? { name: asset.name } : {}),
            ...(asset.contextWindow ? { contextWindow: asset.contextWindow } : {}),
            ...(asset.maxTokens ? { maxTokens: asset.maxTokens } : {}),
            ...(Array.isArray(asset.input) && asset.input.length > 0 ? { input: [...asset.input] } : {}),
            ...(asset.reasoningEfforts != null ? { reasoningEfforts: asset.reasoningEfforts } : {}),
          }
      route.models.push(entry)
    }
  } else {
    const remainingProviders: Record<string, ModelRoute> = {}
    for (const [key, route] of Object.entries(providers)) {
      if (!Array.isArray(route.models)) {
        remainingProviders[key] = route
        continue
      }
      const filtered = route.models.filter((m) => m.id !== asset.id)
      if (filtered.length > 0) remainingProviders[key] = { ...route, models: filtered }
    }
    if (Object.keys(remainingProviders).length > 0) {
      models.providers = remainingProviders
      if (
        models.default
        && !models.providers[models.default.provider]?.models?.some((m) => m.id === models.default?.model)
      ) {
        delete models.default
      }
    } else {
      delete next.models
    }
  }
  return { ok: true, spec: next }
}

export function openAssetProfilesDialog(
  ctx: AssetProfilesContext,
  { kind, asset, profiles, catalog, onSaved }: OpenAssetProfilesDialogOptions,
): Promise<boolean | undefined> {
  const activeProfiles = (profiles ?? []).filter((p) => !p.archived_at)
  const initialSelected = new Set(activeProfiles.filter((p) => isAssetInProfile(kind, asset.id, p)).map((p) => p.id))
  const currentSelected = new Set(initialSelected)
  const hasChanges = (): boolean => {
    if (currentSelected.size !== initialSelected.size) return true
    for (const id of currentSelected) if (!initialSelected.has(id)) return true
    return false
  }
  const titleLabel = asset.title || asset.name || asset.id
  return openDialog<boolean>({
    title: tf('关联场景包 · {name}', { name: titleLabel }),
    wide: activeProfiles.length > 4,
    isDirty: hasChanges,
    build: (close) => {
      const saveBtn = button(t('保存关联'), {
        kind: 'primary',
        disabled: activeProfiles.length === 0,
        onclick: () => {
          void busy(saveBtn, async () => {
            const changed = activeProfiles.filter((p) => initialSelected.has(p.id) !== currentSelected.has(p.id))
            if (changed.length === 0) {
              close(false)
              return
            }
            const updates: Array<{ profile: ProfileRecord; include: boolean; spec: ProfileSpec }> = []
            for (const profile of changed) {
              const include = currentSelected.has(profile.id)
              const built = buildUpdatedSpec(ctx, kind, asset, profile, include, catalog, activeProfiles)
              if (!built.ok) {
                toast(built.error, 'bad')
                return
              }
              updates.push({ profile, include, spec: built.spec })
            }
            let updatedCount = 0
            for (const { profile, include, spec } of updates) {
              try {
                await api('PUT', '/admin/api/profiles/' + encodeURIComponent(profile.id), {
                  baseVersion: profile.current_version,
                  name: profile.name,
                  description: profile.description ?? '',
                  spec,
                  note: include
                    ? tf('关联 {name}', { name: titleLabel })
                    : tf('移除 {name}', { name: titleLabel }),
                })
                profile.current_version = (profile.current_version ?? 0) + 1
                if (include) initialSelected.add(profile.id)
                else initialSelected.delete(profile.id)
                updatedCount += 1
              } catch (error) {
                const savedPrefix = updatedCount > 0
                  ? tf('已先更新 {n} 个场景包；', { n: updatedCount })
                  : ''
                if (isApiError(error) && error.code === 'profile_conflict') {
                  toast(savedPrefix + tf('场景包「{name}」已被其他管理员更新，请刷新后重试', { name: profile.name }), 'bad')
                } else {
                  toast(savedPrefix + tf('更新场景包「{name}」失败：{detail}', { name: profile.name, detail: errorMessage(error) }), 'bad')
                }
                if (updatedCount > 0) {
                  close(true)
                  if (typeof onSaved === 'function') await onSaved()
                  else await ctx.refresh()
                }
                return
              }
            }
            toast(tf('已更新 {n} 个场景包的关联配置', { n: updatedCount }))
            close(true)
            if (typeof onSaved === 'function') await onSaved()
            else await ctx.refresh()
          })
        },
      })
      return {
        body: activeProfiles.length === 0
          ? empty({
            iconName: 'layers',
            title: t('暂无活跃场景包'),
            text: t('请先在「场景包」中创建或从模板初始化场景包'),
            action: h('a', { class: 'btn primary', href: '#/profiles/templates', onclick: () => close() }, t('前往创建场景包')),
          })
          : [
              callout('info', t('勾选后将直接更新对应场景包配置并递增版本号，在线设备将自动同步。')),
              h('div', { class: 'checks' }, activeProfiles.map((profile) => checkboxCard({
                checked: currentSelected.has(profile.id),
                title: h('span', { class: 'title-line' }, profile.name, badge('v' + String(profile.current_version ?? 1), 'plain')),
                description: profile.description || t('暂无简介'),
                onchange: (checked) => {
                  if (checked) currentSelected.add(profile.id)
                  else currentSelected.delete(profile.id)
                },
              }))),
            ],
        actions: [button(t('取消'), { onclick: () => close(false) }), saveBtn],
      }
    },
  })
}
