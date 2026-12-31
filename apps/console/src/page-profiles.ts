import { t, tf } from './i18n.ts'
import { api, errorMessage, isAbortError, isApiError } from './api.ts'
import {
  badge, busy, button, callout, confirmAction, empty, h, icon, openDialog, pageHead, panel, searchBox, stableJson, table, tabs, timeCell, toast, type Child,
} from './ui.ts'
import type { ProtocolSecurityProfileTier } from '@dsmatrix/protocol/desired-state'
import type { ProfileSpec } from '@dsmatrix/protocol/profile'
import type { DesiredSecurityPolicy } from '@dsmatrix/security-policy/catalog'
import type {
  BindingRecord,
  ConsoleDeviceRecord,
  ConsoleUserRecord,
  DepartmentRecord,
  ModelCatalogData,
} from './types.ts'
import { advancedTab } from './profiles/advanced-tab.ts'
import { capabilitiesTab } from './profiles/capabilities-tab.ts'
import {
  assignDialog,
  assignTab,
  assignTargetProfilesDialog,
  copyProfileDialog,
  createProfileDialog,
  renameDialog,
} from './profiles/dialogs.ts'
import {
  buildKnowledgeSelectionMap,
  extensionsTab,
  formatPluginSpecVersion,
  installSpec,
  mergeMarketPluginSelection,
  pluginRegistryMismatchWarning,
  serializeKnowledgeSelectionMap,
} from './profiles/extensions-tab.ts'
import {
  companyModelRoute,
  isCatalogRoute,
  modelEntryFromCatalog,
  modelsTab,
} from './profiles/models-catalog.ts'
import {
  detectPermissionMode,
  permissionModeLabelKey,
  summarizeProfileChanges,
} from './profiles/policy-model.ts'
import {
  openChangesSummaryDialog,
  openMemberEffectivePreviewDrawer,
} from './profiles/preview-drawer.ts'
import {
  assetCountSummaryText,
  clearStoredDraft,
  contentSummary,
  createProfileResolver,
  drafts,
  effectiveProfilesForUser,
  inDepartment,
  loadStoredDraft,
  mergeServiceAccountUsers,
  saveStoredDraft,
  setDraft,
  targetLabel,
  toolLabel,
} from './profiles/resolver.ts'
import { toolsTab } from './profiles/tools-tab.ts'
import type {
  ApprovedMarketPlugin,
  AssignTargetProfilesOptions,
  CompanyModelRouteResult,
  CreateProfileDialogOptions,
  EffectiveProfileEntry,
  GatewayContextLike,
  KnowledgeSelectionRef,
  KnowledgeSpaceSummary,
  LibraryMcpSummary,
  LibrarySkillSummary,
  MarketData,
  MarketPluginGitSource,
  MarketPluginHostedSource,
  MarketPluginNpmSource,
  MarketPluginRecord,
  MarketPluginSource,
  MarketPluginVersion,
  ProfileCrumb,
  ProfileDetailRecord,
  ProfileListItem,
  ProfilePageContext,
  ProfileSecurityContext,
  ProfileVersionRecord,
  ResolvableProfile,
  ResolvableUser,
  ServiceAccountSummary,
  ValidateProfileResponse,
} from './profiles/types.ts'

export {
  assignTargetProfilesDialog,
  buildKnowledgeSelectionMap,
  companyModelRoute,
  createProfileDialog,
  createProfileResolver,
  effectiveProfilesForUser,
  extensionsTab,
  formatPluginSpecVersion,
  installSpec,
  isCatalogRoute,
  mergeMarketPluginSelection,
  modelEntryFromCatalog,
  modelsTab,
  pluginRegistryMismatchWarning,
  serializeKnowledgeSelectionMap,
  toolLabel,
  type ApprovedMarketPlugin,
  type AssignTargetProfilesOptions,
  type CompanyModelRouteResult,
  type CreateProfileDialogOptions,
  type EffectiveProfileEntry,
  type GatewayContextLike,
  type KnowledgeSelectionRef,
  type MarketData,
  type MarketPluginGitSource,
  type MarketPluginHostedSource,
  type MarketPluginNpmSource,
  type MarketPluginRecord,
  type MarketPluginSource,
  type MarketPluginVersion,
  type ProfileCrumb,
  type ProfileDetailRecord,
  type ProfilePageContext,
  type ProfileVersionRecord,
  type ResolvableProfile,
  type ResolvableUser,
}

interface SecurityPolicyBriefResponse {
  policy?: {
    clientGuardrails?: {
      profile?: ProtocolSecurityProfileTier | null
    } | null
  } | null
  profilePresets?: Partial<Record<ProtocolSecurityProfileTier, DesiredSecurityPolicy>>
}

export async function renderList(ctx: ProfilePageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [allProfiles, bindings, departments, humanUsers, serviceAccounts] = await Promise.all([
    api<ProfileListItem[]>('GET', '/admin/api/profiles?includeArchived=1', undefined, reqOpts),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<ServiceAccountSummary[]>('GET', '/admin/api/service-accounts', undefined, reqOpts).catch(() => []),
  ])
  const users = mergeServiceAccountUsers(humanUsers, serviceAccounts)
  if (ctx.signal?.aborted) return
  const profiles = allProfiles.filter(profile => !profile.archived_at)
  const archived = allProfiles.filter(profile => Boolean(profile.archived_at))
  const specs = new Map<string, ProfileSpec>(allProfiles.map(profile => [profile.id, profile.spec]))
  const writable = ctx.canWrite()
  const restore = async (profile: ProfileListItem, node: HTMLButtonElement | null) => {
    await busy(node, async () => {
      await api('POST', '/admin/api/profiles/' + profile.id + '/restore', {})
      toast(tf('已恢复场景包「{name}」', { name: profile.name }))
      await ctx.refresh()
    })
  }

  let query = ''
  const listPanelHost = h('div')
  const drawTable = () => {
    const q = query.trim().toLowerCase()
    const filtered = q === ''
      ? profiles
      : profiles.filter((profile) => {
          const scopeText = bindings
            .filter(b => b.profile_id === profile.id)
            .map(b => targetLabel(b, departments, users))
            .join(' ')
            .toLowerCase()
          return profile.name.toLowerCase().includes(q)
            || (profile.description ?? '').toLowerCase().includes(q)
            || scopeText.includes(q)
        })
    listPanelHost.replaceChildren(panel({
      flush: true,
      body: table([
        { label: t('场景包'), cell: profile => h('div', {}, h('div', { class: 'cell-title' }, profile.name), profile.description && h('div', { class: 'cell-sub' }, profile.description)) },
        { label: t('生效范围'), cell: profile => {
          const mine = bindings.filter(binding => binding.profile_id === profile.id)
          return mine.length === 0 ? badge(t('未分配'), 'warn') : mine.map(binding => targetLabel(binding, departments, users)).join('、')
        } },
        { label: t('配置摘要'), cell: profile => contentSummary(specs.get(profile.id) ?? {}) },
        { label: t('版本'), cell: profile => h('span', { class: 'num' }, 'v' + String(profile.current_version)) },
        { label: t('更新时间'), cell: profile => timeCell(profile.updated_at) },
        { label: '', className: 'right', cell: profile => writable && h('div', { class: 'row-actions' },
          button(t('分配'), { kind: 'small ghost', onclick: () => { void assignDialog(ctx, profile, departments, users, bindings.filter(b => b.profile_id === profile.id)) } }),
          button(t('复制'), { kind: 'small ghost', onclick: () => { void copyProfileDialog(ctx, profile) } })) },
      ], filtered, {
        onRow: profile => { location.hash = '#/profiles/' + profile.id },
        emptyState: q !== ''
          ? empty({ iconName: 'search', title: t('没有匹配的场景包'), text: t('尝试调整搜索关键词') })
          : empty({
              iconName: 'layers',
              title: t('暂无场景包'),
              text: t('将模型、工具策略、插件与扩展打包分配给全员或部门，客户端将自动同步'),
              action: writable ? h('div', { class: 'title-line' },
                h('a', { class: 'btn primary', href: '#/profiles/templates' }, icon('layers'), t('使用预置场景模板')),
                button(t('空白新建'), { iconName: 'plus', onclick: () => { void createProfileDialog(ctx) } })) : null,
            }),
      }),
    }))
  }
  drawTable()

  ctx.render([{ label: t('场景包') }], [
    pageHead({
      title: t('场景包'),
      actions: writable && profiles.length > 0
        ? [
          h('a', { class: 'btn', href: '#/profiles/templates' }, icon('layers'), t('从模板创建')),
          button(t('新建场景包'), { kind: 'primary', iconName: 'plus', onclick: () => { void createProfileDialog(ctx) } }),
        ]
        : [],
    }),
    profiles.length > 5 && h('div', { class: 'filters' }, searchBox(t('搜索场景包名称、说明或生效范围'), (v) => { query = v; drawTable() })),
    listPanelHost,
    archived.length > 0 && h('details', { class: 'panel-details' },
      h('summary', { class: 'section-title' }, tf('已归档场景包（{n}）', { n: archived.length })),
      panel({
        flush: true,
        body: table([
          { label: t('场景包'), cell: profile => h('div', {}, h('div', { class: 'cell-title' }, profile.name), profile.description && h('div', { class: 'cell-sub' }, profile.description)) },
          { label: t('配置摘要'), cell: profile => contentSummary(specs.get(profile.id) ?? {}) },
          { label: t('版本'), cell: profile => h('span', { class: 'num' }, 'v' + String(profile.current_version)) },
          { label: t('归档时间'), cell: profile => timeCell(profile.archived_at) },
          { label: '', className: 'right', cell: profile => h('div', { class: 'row-actions' },
            writable && button(t('恢复'), { kind: 'small', onclick: (event) => { void restore(profile, event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null) } })) },
        ], archived, { onRow: profile => { location.hash = '#/profiles/' + profile.id } }),
      }),
    ),
  ].filter(Boolean))
}

export async function renderDetail(ctx: ProfilePageContext, id: string, tab = 'capabilities'): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [profile, allProfiles, bindings, departments, humanUsers, devices, serviceAccounts, securityBrief] = await Promise.all([
    api<ProfileDetailRecord>('GET', '/admin/api/profiles/' + id, undefined, reqOpts),
    api<ProfileListItem[]>('GET', '/admin/api/profiles', undefined, reqOpts).catch(() => [] as ProfileListItem[]),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<ConsoleDeviceRecord[]>('GET', '/admin/api/devices', undefined, reqOpts),
    api<ServiceAccountSummary[]>('GET', '/admin/api/service-accounts', undefined, reqOpts).catch(() => []),
    api<SecurityPolicyBriefResponse | null>('GET', '/admin/api/security/policy', undefined, reqOpts).catch(() => null),
  ])
  if (ctx.signal?.aborted) return
  const serviceAccountIds = new Set(serviceAccounts.map((sa) => sa.id))
  const users = mergeServiceAccountUsers(humanUsers, serviceAccounts)
  const saved: ProfileSpec = profile.versions[0]?.spec ?? {}
  const savedMeta = { name: profile.name, description: profile.description ?? '' }
  const writable = ctx.canWrite()
  const archived = Boolean(profile.archived_at)
  const editable = writable && !archived
  let draft = editable ? drafts.get(id) : undefined
  if (draft === undefined || draft.base !== profile.current_version) {
    const stored = editable ? loadStoredDraft(id) : undefined
    draft = stored !== undefined && stored.base === profile.current_version
      ? stored
      : { base: profile.current_version, spec: structuredClone(saved), name: profile.name, description: profile.description ?? '' }
    if (editable) setDraft(id, draft)
  }
  const securityContext: ProfileSecurityContext = {
    tenantDefaultTier: securityBrief?.policy?.clientGuardrails?.profile ?? 'standard',
    profilePresets: securityBrief?.profilePresets,
  }
  const mine = bindings.filter(binding => binding.profile_id === id)
  const scope = '#/profiles/' + id
  const isDirty = () => !archived && (stableJson(draft.spec) !== stableJson(saved) || draft.name !== profile.name || draft.description !== (profile.description ?? ''))
  const capabilitiesDirty = () => stableJson({
    m: draft.spec.models ?? null,
    p: draft.spec.plugins ?? null,
    s: draft.spec.skills ?? null,
    sl: draft.spec.skillLibrary ?? null,
    mc: draft.spec.mcp ?? null,
    ml: draft.spec.mcpLibrary ?? null,
    kl: draft.spec.knowledgeLibrary ?? null,
  }) !== stableJson({
    m: saved.models ?? null,
    p: saved.plugins ?? null,
    s: saved.skills ?? null,
    sl: saved.skillLibrary ?? null,
    mc: saved.mcp ?? null,
    ml: saved.mcpLibrary ?? null,
    kl: saved.knowledgeLibrary ?? null,
  })
  const toolsDirty = () => stableJson({
    t: draft.spec.tools ?? null,
    mp: draft.spec.mcpPolicy ?? null,
    sp: draft.spec.securityProfile ?? null,
    cua: draft.spec.cua ?? null,
    sch: draft.spec.schedule ?? null,
    ws: draft.spec.workspace ?? null,
    im: draft.spec.im ?? null,
  }) !== stableJson({
    t: saved.tools ?? null,
    mp: saved.mcpPolicy ?? null,
    sp: saved.securityProfile ?? null,
    cua: saved.cua ?? null,
    sch: saved.schedule ?? null,
    ws: saved.workspace ?? null,
    im: saved.im ?? null,
  })
  const advancedDirty = () => stableJson({ u: draft.spec.updates ?? null, o: draft.spec.offline ?? null, ar: draft.spec.agentRuntime ?? null })
    !== stableJson({ u: saved.updates ?? null, o: saved.offline ?? null, ar: saved.agentRuntime ?? null })

  const saveNote = h('input', { placeholder: t('备注本次修改（选填，记入版本历史）'), autocomplete: 'off' })
  const validity = h('span', { class: 'muted' })
  let validateTimer: ReturnType<typeof setTimeout> | undefined
  let validateController: AbortController | undefined
  let validateSeq = 0
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => {
      clearTimeout(validateTimer)
      validateController?.abort()
    }, { once: true })
  }
  const dirtyBadge = badge(t('未保存'), 'warn')
  dirtyBadge.classList.add('hidden')
  const viewChangesBtn = button(t('查看变更'), {
    kind: 'small ghost',
    onclick: () => {
      const changes = summarizeProfileChanges(saved, draft.spec, savedMeta, { name: draft.name, description: draft.description }, t, tf)
      void openChangesSummaryDialog(changes, profile.current_version + 1)
    },
  })
  const savebar = h('div', { class: 'savebar hidden', role: 'region', 'aria-label': t('未保存的修改') },
    h('span', { class: 'savebar-dot', 'aria-hidden': 'true' }),
    h('span', { class: 'savebar-msg' }, t('有未保存的修改')),
    viewChangesBtn,
    validity,
    h('span', { class: 'spacer' }),
    saveNote,
    button(t('放弃修改'), { onclick: () => { drafts.delete(id); clearStoredDraft(id); ctx.setDirty(false); void ctx.refresh() } }),
    button(tf('保存为 v{n}', { n: profile.current_version + 1 }), { kind: 'primary', onclick: (event) => {
      const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
      void busy(btn, async () => {
        let savedProfile: ProfileListItem
        try {
          savedProfile = await api<ProfileListItem>('PUT', '/admin/api/profiles/' + id, {
            baseVersion: profile.current_version,
            spec: draft.spec,
            note: saveNote.value,
            name: draft.name,
            description: draft.description,
          })
        } catch (error) {
          if (isApiError(error) && error.code === 'profile_conflict') {
            const latestVersion = error.currentVersion ?? (profile.current_version + 1)
            void openDialog<boolean>({
              title: t('场景包已被其他管理员更新'),
              compact: true,
              build: (close) => ({
                body: [h('p', {}, tf('你正在基于 v{base} 编辑，当前最新版本为 v{latest}。重新载入将放弃当前未保存的修改；你也可以保留草稿后手动核对。', { base: profile.current_version, latest: latestVersion }))],
                actions: [
                  button(t('保留当前修改'), { onclick: () => { close() } }),
                  button(t('重新载入最新内容'), { kind: 'primary', onclick: () => { drafts.delete(id); clearStoredDraft(id); ctx.setDirty(false); close(true); void ctx.refresh() } }),
                ],
              }),
            })
            return
          }
          throw error
        }
        drafts.delete(id)
        clearStoredDraft(id)
        ctx.setDirty(false)
        toast(
          mine.length === 0
            ? tf('已保存为 v{n}，分配后将自动同步至客户端', { n: savedProfile.current_version })
            : tf('已保存为 v{n}，在线设备将自动同步', { n: savedProfile.current_version }),
          '',
          mine.length === 0 && location.hash !== scope + '/assign' ? { label: t('去分配'), href: scope + '/assign' } : null,
        )
        await ctx.refresh()
      })
    } }))

  const tabsHost = h('div')
  const normalizeProfileTab = (raw: string): 'capabilities' | 'tools' | 'assign' | 'advanced' => {
    if (raw === 'tools' || raw === 'security') return 'tools'
    if (raw === 'assign') return 'assign'
    if (raw === 'advanced' || raw === 'history' || raw === 'json') return 'advanced'
    return 'capabilities'
  }
  const normalizedTab = normalizeProfileTab(tab)

  const tierShortLabel = (tier: ProtocolSecurityProfileTier | undefined): string => {
    const resolved = tier ?? securityContext.tenantDefaultTier ?? 'standard'
    const base = resolved === 'strict' ? t('严格') : resolved === 'relaxed' ? t('宽松') : t('标准')
    return tier ? base : tf('{tier}（默认）', { tier: base })
  }

  let assetsMetricNode: HTMLAnchorElement | null = null
  let policyMetricNode: HTMLAnchorElement | null = null
  const updateLiveMetrics = () => {
    if (assetsMetricNode) {
      assetsMetricNode.textContent = assetCountSummaryText(draft.spec) || t('未配置')
    }
    if (policyMetricNode) {
      const mode = detectPermissionMode(draft.spec).mode
      policyMetricNode.textContent = tf('{mode} · 安全：{tier}', {
        mode: t(permissionModeLabelKey(mode)),
        tier: tierShortLabel(draft.spec.securityProfile),
      })
    }
  }

  const drawTabs = () => {
    const tabItems = [
      { id: 'capabilities', label: t('能力配置'), href: scope + '/capabilities', dirty: capabilitiesDirty() },
      { id: 'tools', label: t('权限与安全'), href: scope + '/tools', dirty: toolsDirty() },
      { id: 'assign', label: t('分配与生效'), href: scope + '/assign', count: mine.length },
      { id: 'advanced', label: t('版本与运维'), href: scope + '/advanced', count: profile.versions.length, dirty: advancedDirty() },
    ]
    tabsHost.replaceChildren(tabs(tabItems, normalizedTab))
  }

  const changed = () => {
    if (ctx.signal?.aborted) return
    const value = isDirty()
    if (value) saveStoredDraft(id, draft)
    else clearStoredDraft(id)
    savebar.classList.toggle('hidden', !value || !editable)
    dirtyBadge.classList.toggle('hidden', !value || !editable)
    ctx.setDirty(value, scope)
    updateLiveMetrics()
    if (value) {
      const changeCount = summarizeProfileChanges(saved, draft.spec, savedMeta, { name: draft.name, description: draft.description }, t, tf).length
      viewChangesBtn.textContent = changeCount > 0 ? tf('查看变更（{n}）', { n: changeCount }) : t('查看变更')
    }
    drawTabs()
    clearTimeout(validateTimer)
    validateController?.abort()
    if (!editable || !value) {
      validity.textContent = ''
      validity.className = 'muted'
      return
    }
    const seq = ++validateSeq
    validateTimer = setTimeout(() => {
      void (async () => {
        if (!savebar.isConnected || ctx.signal?.aborted) return
        const controller = new AbortController()
        validateController = controller
        try {
          const result = await api<ValidateProfileResponse>('POST', '/admin/api/profiles/validate', draft.spec, { signal: controller.signal })
          if (seq !== validateSeq || !savebar.isConnected || controller.signal.aborted) return
          validity.textContent = result.ok ? '' : tf('有问题：{path} {reason}', { path: result.path, reason: result.reason })
          validity.className = result.ok ? 'muted' : 'bad-text'
        } catch (error) {
          if (seq !== validateSeq || isAbortError(error) || !savebar.isConnected || (isApiError(error) && error.status === 401)) return
          validity.textContent = tf('有问题：{path} {reason}', { path: '', reason: errorMessage(error) })
          validity.className = 'bad-text'
        } finally {
          if (validateController === controller) validateController = undefined
        }
      })()
    }, 300)
  }

  const activeUsers = users.filter(item => item.status === 'active')
  const deptById = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  const reach = mine.reduce((set, binding) => {
    for (const user of activeUsers) {
      if (binding.target_type === 'tenant' || (binding.target_type === 'user' && user.id === binding.target_id)
        || (binding.target_type === 'department' && binding.target_id !== null && inDepartment(user.department_id, binding.target_id, departments, deptById))) set.add(user.id)
    }
    return set
  }, new Set<string>())

  const openPreview = () => {
    void openMemberEffectivePreviewDrawer(ctx, {
      profile,
      allProfiles,
      bindings,
      departments,
      users,
      serviceAccountIds,
      reach,
      hasUnsavedDraft: isDirty(),
      browserPoolFeatureEnabled: ctx.me.features?.browserPool !== false,
    })
  }

  let body: Child
  if (normalizedTab === 'assign') {
    body = assignTab(ctx, profile, mine, departments, users, serviceAccountIds, devices, reach, openPreview)
  } else if (normalizedTab === 'tools') {
    body = toolsTab(draft, changed, editable, ctx.me.features, securityContext)
  } else if (normalizedTab === 'advanced') {
    body = advancedTab(ctx, profile, users, draft, changed, editable, tab === 'json', {
      hasUnsavedDraft: isDirty,
      onAfterRollback: () => {
        drafts.delete(id)
        clearStoredDraft(id)
        ctx.setDirty(false)
      },
    })
  } else {
    const [catalog, librarySkills, libraryMcps, marketData, libraryKbSpaces] = await Promise.all([
      ctx.me.gateway === 'direct'
        ? api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts).catch((): ModelCatalogData => ({ upstreams: [], models: [] }))
        : Promise.resolve<ModelCatalogData>({ upstreams: [], models: [] }),
      api<LibrarySkillSummary[]>('GET', '/admin/api/skills', undefined, reqOpts).catch(() => [] as LibrarySkillSummary[]),
      api<LibraryMcpSummary[]>('GET', '/admin/api/mcps', undefined, reqOpts).catch(() => [] as LibraryMcpSummary[]),
      api<MarketData>('GET', '/admin/api/market', undefined, reqOpts).catch(() => null),
      api<KnowledgeSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=0', undefined, reqOpts).catch(() => [] as KnowledgeSpaceSummary[]),
    ])
    if (ctx.signal?.aborted) return
    body = capabilitiesTab(ctx, draft, changed, editable, catalog, librarySkills, libraryMcps, marketData, libraryKbSpaces)
  }

  const archiveProfile = async () => {
    if (mine.length > 0) {
      toast(t('该场景包仍有生效分配，请先在「分配与生效」中移除所有分配后再归档'), 'bad')
      return
    }
    if (!await confirmAction({ title: tf('归档「{name}」？', { name: profile.name }), text: t('归档后将从列表隐藏，并锁定编辑与分配。历史版本与审计记录会保留，可随时恢复'), confirmLabel: t('归档') })) return
    await busy(null, async () => {
      await api('POST', '/admin/api/profiles/' + id + '/archive', {})
      drafts.delete(id)
      clearStoredDraft(id)
      ctx.setDirty(false)
      toast(tf('已归档场景包「{name}」', { name: profile.name }))
      await ctx.refresh()
    })
  }
  const restoreCurrent = async (node: HTMLButtonElement | null) => {
    await busy(node, async () => {
      await api('POST', '/admin/api/profiles/' + id + '/restore', {})
      toast(tf('已恢复场景包「{name}」', { name: profile.name }))
      await ctx.refresh()
    })
  }

  const subNode = h('p', { class: 'profile-sub' + (draft.description ? '' : ' hidden') }, draft.description)
  const statusBadge = archived
    ? badge(t('已归档'), 'warn')
    : mine.length === 0
      ? badge(t('未分配'), 'warn')
      : badge(tf('覆盖 {n} 人', { n: reach.size }), 'plain')
  const head = pageHead({
    title: draft.name,
    badges: [
      badge('v' + String(profile.current_version), 'plain'),
      statusBadge,
      dirtyBadge,
    ],
    actions: writable
      ? (archived
        ? [button(t('恢复场景包'), { kind: 'primary', onclick: (event) => { void restoreCurrent(event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null) } })]
        : [
            button(t('编辑名称'), { iconName: 'edit', onclick: () => {
              void renameDialog(draft, () => {
                const h1 = head.querySelector('h1')
                if (h1) h1.textContent = draft.name
                subNode.textContent = draft.description
                subNode.classList.toggle('hidden', draft.description === '')
                ctx.setCrumbs([{ label: t('场景包'), href: '#/profiles' }, { label: draft.name }])
                changed()
              })
            } }),
            button(t('复制'), { iconName: 'copy', onclick: () => { void copyProfileDialog(ctx, { id: profile.id, name: profile.name, description: profile.description }, { hasUnsavedDraft: isDirty(), version: profile.current_version }) } }),
            button(t('归档'), { kind: 'ghost', onclick: () => { void archiveProfile() } }),
          ])
      : [],
  })
  const reachedDevices = devices.filter(device => device.status === 'active' && device.user_id !== undefined && reach.has(device.user_id))
  const syncedReachedDevices = reachedDevices.filter(device => device.in_sync === true).length
  assetsMetricNode = h('a', { class: 'kb-quota-metric-value', href: scope + '/capabilities' }, '')
  policyMetricNode = h('a', { class: 'kb-quota-metric-value', href: scope + '/tools' }, '')
  updateLiveMetrics()
  const metaStrip = h('section', { class: 'kb-quota-strip profile-meta-strip', 'aria-label': t('场景包摘要') },
    h('div', { class: 'kb-quota-strip-metrics' },
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('能力资产')),
        assetsMetricNode),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('权限与安全')),
        policyMetricNode),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('覆盖范围')),
        h('a', { class: 'kb-quota-metric-value num', href: scope + '/assign' }, mine.length === 0 ? t('未分配') : tf('{n} 人（{b} 条分配）', { n: reach.size, b: mine.length }))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('设备同步')),
        h('a', { class: 'kb-quota-metric-value num', href: scope + '/assign' }, reachedDevices.length === 0 ? t('暂无在线设备') : tf('{s} / {t} 台已同步', { s: syncedReachedDevices, t: reachedDevices.length })))))

  ctx.render([{ label: t('场景包'), href: '#/profiles' }, { label: draft.name }], [
    head,
    subNode,
    archived && callout('warn', t('该场景包已归档，当前仅支持查看。点击「恢复场景包」可重新启用编辑与分配')),
    metaStrip,
    tabsHost,
    body,
    savebar,
  ].filter(Boolean))
  if (ctx.signal?.aborted) return
  changed()
}
