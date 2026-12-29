// Plugin market: plugins IT has reviewed for employees' Discover page, blocked plugins, and the public indexes they come from.
import { lang, t, tf } from './i18n.ts'
import { api, apiBinary, isApiError } from './api.ts'
import { loc, type LocalizedText } from './localized.ts'
import { full } from './format.ts'
import {
  badge, busy, button, callout, cardGrid, checkboxCard, confirmAction, empty, extensionNavTabs, field, h, icon, openDialog, panel, readOnlyBanner, resourceCard, safeHttpUrl, searchBox, segmentedControl, select, setFieldError, switchControl, timeCell, toast, type Child,
} from './ui.ts'
import type { ConsoleUserRecord, ProfileRecord } from './types.ts'

/** The community index this client offers to personal users. */
const COMMUNITY_INDEX = 'https://dsh-market-pro.com/index.json'

export const SAFE_PLUGIN_ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,/i

export interface MarketBreadcrumb {
  label: string
  href?: string
}

export interface MarketContext {
  signal?: AbortSignal
  counts?: Record<string, number>
  canWrite: () => boolean
  canManageSystem: () => boolean
  canManageSecurity: () => boolean
  refresh: () => Promise<void> | void
  setDirty: (flag: boolean, scope?: string) => void
  replaceHash: (nextHash: string) => void
  render: (crumbs: readonly MarketBreadcrumb[], content: Child | readonly Child[]) => void
}

type MarketSourceSpec =
  | { type: 'npm'; registry?: string }
  | { type: 'git'; url: string; commit: string; path?: string }
  | { type: 'hosted'; sha256?: string; integrity?: string; sizeBytes?: number; externalDependencies?: string[] }

interface MarketVersion {
  version: string
  publishTimestamp: number
  source: MarketSourceSpec
  engines: { dsh?: string }
}

interface PluginDisplayBase {
  name: string
  title?: LocalizedText
  description?: LocalizedText
  icon?: string
  category?: { id: string; title?: LocalizedText }
}

interface MarketPlugin extends PluginDisplayBase {
  status: 'approved' | 'blocked'
  version?: MarketVersion
  sourceId: string | null
  featured: boolean
  homepage?: string
  note: string | null
  reviewedBy: string | null
  reviewedAt: number
}

interface MarketSourceRecord {
  id: string
  url: string
  title?: LocalizedText
  description?: LocalizedText
  pluginCount: number
  fetchedAt: number | null
  error: string | null
}

interface MarketSettings {
  registry?: string | null
  fallbackRegistries?: string[] | null
}

interface MarketResponse {
  plugins: MarketPlugin[]
  sources: MarketSourceRecord[]
  settings?: MarketSettings | null
  maxPackageBytes?: number
}

interface BrowsePluginEntry extends PluginDisplayBase {
  author?: string
  homepage?: string
  repository?: { url?: string; directory?: string }
  versions?: MarketVersion[]
  company?: { status: 'approved' | 'blocked'; version?: string } | null
}

interface BrowsePageResponse {
  entries: BrowsePluginEntry[]
  total: number
}

interface BrowseInitialState {
  sourceId: string
  query: string
  offset: number
  entries: BrowsePluginEntry[]
  total: number
  selectedVersions: Map<string, string>
  scrollTop: number
  bodyScrollTop: number
}

interface DeletePluginResponse {
  removedFromProfiles?: string[] | null
}

interface RefreshSourceResponse {
  error?: string | null
  pluginCount: number
}

interface UploadPackageResponse {
  plugin: MarketPlugin
  package: {
    name: string
    version: string
    externalDependencies?: string[]
  }
}

interface ProfileRef {
  id?: string
  name: string
}

interface SettingsPanelOptions {
  onDirtyChange?: (dirty: boolean) => void
  onSaved?: () => Promise<void> | void
}

interface SourceDialogOptions {
  onSaved?: () => Promise<void> | void
}

interface ApproveDialogInput {
  sourceId: string
  entry: BrowsePluginEntry
  version: string
}

type ManualDraftStringKey = 'name' | 'version' | 'registry' | 'url' | 'commit' | 'path' | 'title' | 'description' | 'homepage' | 'note'

function buttonTarget(event: Event): HTMLButtonElement | null {
  return event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
}

function isProfileRef(item: unknown): item is ProfileRef {
  return item !== null && typeof item === 'object' && 'name' in item && typeof item.name === 'string'
}

/** An inline icon, or a letter: remote images would tell third parties who is browsing. */
function pluginIcon(plugin: PluginDisplayBase): HTMLElement {
  if (typeof plugin.icon === 'string' && SAFE_PLUGIN_ICON_DATA_URL_RE.test(plugin.icon)) {
    return h('img', { class: 'plugin-icon', src: plugin.icon, alt: '' })
  }
  const letter = (loc(plugin.title) || plugin.name.replace(/^@[^/]+\//, '')).trim().slice(0, 1).toUpperCase()
  return h('span', { class: 'plugin-icon letter', 'aria-hidden': 'true' }, letter)
}

function pluginTitle(plugin: PluginDisplayBase, ...extra: Child[]): HTMLDivElement {
  return h('div', { class: 'plugin-cell' }, pluginIcon(plugin), h('div', { class: 'plugin-text' },
    h('div', { class: 'title-line' }, h('span', { class: 'cell-title' }, loc(plugin.title) || plugin.name), extra),
    h('div', { class: 'cell-sub mono' }, plugin.name)))
}

function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return String(bytes) + ' B'
  if (bytes < 1024 * 1024) return String(Math.round(bytes / 1024)) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

function sourceText(version: MarketVersion | undefined): string {
  if (version === undefined) return ''
  if (version.source.type === 'hosted') {
    const size = formatBytes(version.source.sizeBytes)
    return t('企业托管包') + (size ? ' · ' + size : '')
  }
  if (version.source.type === 'git') return 'Git / ' + version.source.commit.slice(0, 7)
  if (!version.source.registry) return 'npm'
  try {
    return 'npm / ' + new URL(version.source.registry).host
  } catch (_invalidRegistryUrl) {
    return 'npm / ' + version.source.registry
  }
}

export async function render(ctx: MarketContext, section = 'approved'): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [market, users, profiles] = await Promise.all([
    api<MarketResponse>('GET', '/admin/api/market', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
  ])
  const writable = ctx.canManageSystem()
  const secWritable = ctx.canManageSecurity()
  const people = new Map(users.map(user => [user.id, user.name]))
  const reviewer = (id: string | null): string => {
    if (id === 'bootstrap') return t('初始管理员')
    if (id === null) return '—'
    return people.get(id) ?? id
  }
  const approved = market.plugins.filter(plugin => plugin.status === 'approved')
  const blocked = market.plugins.filter(plugin => plugin.status === 'blocked')
  const sourceName = new Map(market.sources.map(source => [source.id, loc(source.title) || source.url]))
  const requiredBy = new Map<string, ProfileRecord[]>()
  for (const profile of profiles) {
    for (const req of profile.spec.plugins?.required ?? []) {
      const list = requiredBy.get(req.name) ?? []
      list.push(profile)
      requiredBy.set(req.name, list)
    }
  }

  const feature = (plugin: MarketPlugin, node: HTMLButtonElement | null, setChecked?: (value: boolean) => void) => busy(node, async () => {
    const next = !plugin.featured
    await api('PATCH', '/admin/api/market/plugins/' + encodeURIComponent(plugin.name), { featured: next })
    plugin.featured = next
    setChecked?.(next)
    toast(next ? t('已设为推荐') : t('已取消推荐'))
    await ctx.refresh()
  })
  const confirmCascadeRemove = (label: string, isHosted: boolean, referencing: readonly ProfileRef[]) => {
    const names = referencing.map(profile => profile.name).join('、')
    return confirmAction({
      title: tf('下架「{name}」并取消必装？', { name: label }),
      text: isHosted
        ? tf('该插件当前在以下场景包中设为必装：{profiles}。下架后将自动从这些场景包移除必装并删除托管安装包，在线员工客户端会在下次同步时自动卸载该插件。', { profiles: names })
        : tf('该插件当前在以下场景包中设为必装：{profiles}。下架后将自动从这些场景包移除必装，在线员工客户端会在下次同步时自动卸载该插件。', { profiles: names }),
      confirmLabel: t('下架并同步卸载'),
    })
  }
  const remove = async (plugin: MarketPlugin, node: HTMLButtonElement | null): Promise<void> => {
    const unblock = plugin.status === 'blocked'
    const isHosted = plugin.version?.source.type === 'hosted'
    const label = loc(plugin.title) || plugin.name
    const referencing = unblock ? [] : (requiredBy.get(plugin.name) ?? [])
    if (referencing.length > 0) {
      if (!await confirmCascadeRemove(label, isHosted, referencing)) return
      await busy(node, async () => {
        const result = await api<DeletePluginResponse>('DELETE', '/admin/api/market/plugins/' + encodeURIComponent(plugin.name) + '?cascade=1')
        const count = Array.isArray(result.removedFromProfiles) ? result.removedFromProfiles.length : 0
        toast(count > 0
          ? tf('已下架并从 {n} 个场景包移除必装，员工客户端将同步卸载', { n: count })
          : t('已下架，已安装员工不受影响'))
        void ctx.refresh()
      })
      return
    }
    if (!await confirmAction({
      title: unblock ? tf('解除禁用「{name}」？', { name: label }) : tf('下架「{name}」？', { name: label }),
      text: unblock
        ? t('解除后，员工将可以重新安装该插件')
        : isHosted
          ? t('下架后将不再显示在员工发现页，同时删除服务端托管的安装包文件；已安装的员工不受影响。如需强制卸载，请使用「禁用插件」')
          : t('下架后将不再显示在员工发现页，已安装的员工不受影响。如需强制卸载，请使用「禁用插件」'),
      confirmLabel: unblock ? t('解除禁用') : t('下架'),
    })) return
    const retryProfiles = await busy<ProfileRef[] | null>(node, async () => {
      try {
        await api('DELETE', '/admin/api/market/plugins/' + encodeURIComponent(plugin.name))
        toast(unblock ? t('已解除禁用') : t('已下架，已安装员工不受影响'))
        void ctx.refresh()
        return null
      } catch (error) {
        if (!unblock && isApiError(error) && error.code === 'plugin_in_use' && Array.isArray(error.profiles) && error.profiles.length > 0) {
          const parsed = error.profiles.filter(isProfileRef)
          if (parsed.length > 0) return parsed
        }
        throw error
      }
    })
    if (retryProfiles !== undefined && retryProfiles !== null && await confirmCascadeRemove(label, isHosted, retryProfiles)) {
      await busy(node, async () => {
        const result = await api<DeletePluginResponse>('DELETE', '/admin/api/market/plugins/' + encodeURIComponent(plugin.name) + '?cascade=1')
        const count = Array.isArray(result.removedFromProfiles) ? result.removedFromProfiles.length : 0
        toast(count > 0
          ? tf('已下架并从 {n} 个场景包移除必装，员工客户端将同步卸载', { n: count })
          : t('已下架，已安装员工不受影响'))
        void ctx.refresh()
      })
    }
  }
  const changeVersion = (plugin: MarketPlugin) => {
    if (plugin.version?.source.type === 'hosted') return uploadPackageDialog(ctx, market, plugin)
    return plugin.sourceId !== null && sourceName.has(plugin.sourceId)
      ? browseDialog(ctx, market, plugin.sourceId, plugin.name)
      : manualDialog(ctx, plugin)
  }

  let statusFilter = section === 'blocked' ? 'blocked' : 'approved'
  let searchQuery = ''
  const isConfigSubView = section === 'sources' || section === 'settings'
  const listHost = h('div')
  const countHost = h('span', { class: 'result' })

  const openSourcesAndSettingsDrawer = (initialSub = 'sources'): void => {
    let activeSub = initialSub === 'settings' ? 'settings' : 'sources'
    let drawerMarket = market
    let settingsDirty = false
    const drawerCtrl: { close: (() => void) | null } = { close: null }
    const drawerBody = h('div')
    const switcherHost = h('div', { class: 'filters' })
    const reloadDrawerMarket = async (): Promise<void> => {
      drawerMarket = await api<MarketResponse>('GET', '/admin/api/market')
      settingsDirty = false
      renderSub()
      void ctx.refresh()
    }
    const openSourceFromDrawer = (): void => {
      drawerCtrl.close?.()
      void sourceDialog(ctx, { onSaved: () => ctx.refresh() })
    }
    const openBrowseFromDrawer = (sourceId: string): void => {
      drawerCtrl.close?.()
      void browseDialog(ctx, drawerMarket, sourceId)
    }
    const renderSub = (): void => {
      switcherHost.replaceChildren(segmentedControl([
        { id: 'sources', label: tf('插件来源 ({n})', { n: drawerMarket.sources.length }) },
        { id: 'settings', label: t('镜像与源设置') },
      ], activeSub, {
        small: true,
        ariaLabel: t('来源与镜像设置'),
        onchange: (next) => {
          void (async () => {
            if (next === activeSub) return
            if (activeSub === 'settings' && settingsDirty) {
              const ok = await confirmAction({
                title: t('放弃未保存的修改？'),
                text: t('当前内容尚未保存，切换后修改将会丢失'),
                confirmLabel: t('放弃修改'),
              })
              if (!ok) { renderSub(); return }
              settingsDirty = false
            }
            activeSub = next
            renderSub()
          })()
        },
      }))
      if (activeSub === 'sources') {
        const subChildren: Node[] = []
        if (writable && drawerMarket.sources.length > 0) {
          subChildren.push(h('div', { class: 'inline-add' }, button(t('添加来源'), {
            kind: 'small primary',
            iconName: 'plus',
            onclick: () => { openSourceFromDrawer() },
          })))
        }
        const gridNode = cardGrid(drawerMarket.sources, source => resourceCard({
          leading: h('span', { class: 'plugin-icon letter' }, icon('book')),
          title: loc(source.title) || source.url,
          subtitle: h('span', { class: 'mono' }, source.url),
          description: loc(source.description),
          meta: [
            { label: t('插件数'), value: tf('{n} 个', { n: full(source.pluginCount) }) },
            { label: t('上次同步'), value: timeCell(source.fetchedAt) },
            ...(source.error ? [{ label: t('状态'), value: tf('上次刷新失败：{reason}', { reason: source.error }), wide: true }] : []),
          ],
          actions: [
            button(t('挑选插件'), { kind: 'small ghost', onclick: () => { openBrowseFromDrawer(source.id) } }),
            writable ? button(t('刷新'), {
              kind: 'small ghost',
              onclick: (event) => {
                void busy(buttonTarget(event), async () => {
                  const result = await api<RefreshSourceResponse>('POST', '/admin/api/market/sources/' + encodeURIComponent(source.id) + '/refresh', undefined, { timeoutMs: 120_000 })
                  if (result.error) toast(tf('刷新失败：{reason}', { reason: result.error }), 'bad')
                  else toast(tf('已刷新，共 {n} 个插件', { n: result.pluginCount }))
                  await reloadDrawerMarket()
                })
              },
            }) : null,
            writable ? button(t('删除'), {
              kind: 'small danger ghost',
              onclick: () => {
                void (async () => {
                  if (!await confirmAction({ title: tf('删除来源「{name}」？', { name: loc(source.title) || source.url }), text: t('删除后无法再从该来源挑选插件，已上架的插件不受影响'), confirmLabel: t('删除') })) return
                  await busy(null, async () => {
                    await api('DELETE', '/admin/api/market/sources/' + encodeURIComponent(source.id))
                    toast(t('已删除来源'))
                    await reloadDrawerMarket()
                  })
                })()
              },
            }) : null,
          ].filter(Boolean),
        }), {
          emptyState: empty({
            iconName: 'book',
            title: t('暂无插件来源'),
            text: t('添加公开插件索引，如社区精选'),
            action: writable ? button(t('添加来源'), {
              kind: 'primary',
              iconName: 'plus',
              onclick: () => { openSourceFromDrawer() },
            }) : null,
          }),
        })
        if (gridNode instanceof Node) subChildren.push(gridNode)
        drawerBody.replaceChildren(...subChildren)
      } else {
        drawerBody.replaceChildren(renderSettingsPanel(ctx, drawerMarket, writable, {
          onDirtyChange: (isSettingDirty) => { settingsDirty = isSettingDirty },
          onSaved: () => reloadDrawerMarket(),
        }))
      }
    }
    renderSub()
    void openDialog({
      title: t('插件来源与镜像设置'),
      drawer: true,
      wide: true,
      isDirty: () => activeSub === 'settings' && settingsDirty,
      build: (close) => {
        drawerCtrl.close = () => { close(undefined) }
        return {
          body: [switcherHost, drawerBody],
          actions: [button(t('关闭'), {
            autofocus: true,
            onclick: () => {
              void (async () => {
                if (activeSub === 'settings' && settingsDirty) {
                  const ok = await confirmAction({
                    title: t('放弃未保存的修改？'),
                    text: t('当前内容尚未保存，关闭后修改将会丢失'),
                    confirmLabel: t('放弃修改'),
                  })
                  if (!ok) return
                }
                close(undefined)
              })()
            },
          })],
        }
      },
    })
  }

  const renderApprovedCard = (plugin: MarketPlugin): HTMLElement => {
    const isHosted = plugin.version?.source.type === 'hosted'
    const externalDeps = plugin.version?.source.type === 'hosted' ? (plugin.version.source.externalDependencies ?? []) : []
    const reqProfiles = requiredBy.get(plugin.name) ?? []
    return resourceCard({
      leading: pluginIcon(plugin),
      title: loc(plugin.title) || plugin.name,
      titleExtras: [
        plugin.featured ? badge(t('推荐'), 'plain') : null,
        isHosted ? badge(t('安装包'), 'plain ok') : null,
        externalDeps.length > 0 ? badge(t('含外部依赖'), 'plain warn') : null,
        plugin.category ? badge(loc(plugin.category.title), 'plain') : null,
      ].filter(Boolean),
      subtitle: h('span', { class: 'mono' }, plugin.name),
      description: loc(plugin.description),
      meta: [
        { label: t('版本'), value: [h('span', { class: 'num' }, plugin.version?.version ?? '—'), plugin.version ? ' / ' + sourceText(plugin.version) : null] },
        { label: t('来源'), value: isHosted ? t('安装包上传（内网直发）') : plugin.sourceId === null ? t('手动添加') : sourceName.get(plugin.sourceId) ?? t('来源已删除') },
        { label: t('强制安装范围'), value: reqProfiles.length === 0
          ? t('员工在发现页自选')
          : reqProfiles.map((profile, index) => [index > 0 ? '、' : null, h('a', { href: '#/profiles/' + profile.id }, profile.name)]) },
        ...(externalDeps.length > 0 ? [{ label: t('外部依赖'), value: h('span', { class: 'mono' }, externalDeps.join(', ')), wide: true }] : []),
      ],
      actions: writable ? [
        h('div', { class: 'switch-inline' },
          h('span', { class: 'switch-state' }, t('推荐')),
          switchControl({
            checked: plugin.featured,
            label: tf('推荐插件 {name}', { name: loc(plugin.title) || plugin.name }),
            tooltip: plugin.featured ? t('取消后恢复默认排序，员工仍可自行安装') : t('置顶显示在员工发现页的「公司精选插件」中'),
            onchange: (_next, event, setChecked) => { void feature(plugin, buttonTarget(event), setChecked) },
          })),
        button(isHosted ? t('更新版本') : t('编辑版本'), { kind: 'small ghost', onclick: () => { void changeVersion(plugin) } }),
        button(t('下架'), { kind: 'small danger ghost', onclick: (event) => { void remove(plugin, buttonTarget(event)) } }),
      ] : [],
    })
  }

  const renderBlockedCard = (plugin: MarketPlugin): HTMLElement => resourceCard({
    leading: pluginIcon(plugin),
    title: loc(plugin.title) || plugin.name,
    titleExtras: [badge(t('已禁用'), 'bad plain')],
    subtitle: h('span', { class: 'mono' }, plugin.name),
    description: loc(plugin.description),
    meta: [
      { label: t('操作人'), value: reviewer(plugin.reviewedBy) },
      { label: t('时间'), value: timeCell(plugin.reviewedAt) },
      { label: t('原因'), value: plugin.note ?? '—', wide: true },
    ],
    actions: secWritable ? [button(t('解除禁用'), { kind: 'small ghost', onclick: (event) => { void remove(plugin, buttonTarget(event)) } })] : [],
  })

  const drawList = (): void => {
    const q = searchQuery.trim().toLowerCase()
    const pool = statusFilter === 'blocked'
      ? blocked
      : statusFilter === 'all'
        ? [...approved, ...blocked]
        : approved
    const matched = pool.filter(plugin => {
      if (q === '') return true
      return loc(plugin.title).toLowerCase().includes(q)
        || plugin.name.toLowerCase().includes(q)
        || loc(plugin.description).toLowerCase().includes(q)
    })
    countHost.textContent = tf('{n} 个', { n: matched.length })
    const emptyState = q !== ''
      ? empty({ iconName: 'search', title: t('没有匹配的插件'), text: t('尝试调整搜索关键词或状态筛选') })
      : statusFilter === 'blocked'
        ? empty({
          iconName: 'check',
          title: t('暂无禁用插件'),
          text: t('列入禁用列表的插件将从全部员工设备自动卸载，且禁止再次安装'),
          action: secWritable ? button(t('禁用插件'), { kind: 'primary', iconName: 'ban', onclick: () => { void blockDialog(ctx) } }) : null,
        })
        : empty({
          iconName: 'store',
          title: t('暂无已上架插件'),
          text: market.sources.length === 0 ? t('上传 .tgz 插件安装包、添加插件来源，或手动录入企业内部插件') : t('从插件来源中挑选审核通过的插件，或直接上传 .tgz 安装包上架'),
          action: writable ? h('div', { class: 'title-line' },
            button(t('上传安装包'), { kind: 'primary', iconName: 'upload', onclick: () => { void uploadPackageDialog(ctx, market) } }),
            market.sources.length === 0
              ? button(t('添加来源'), { iconName: 'plus', onclick: () => { void sourceDialog(ctx) } })
              : button(t('从来源挑选'), { iconName: 'search', onclick: () => { void browseDialog(ctx, market) } })) : null,
        })
    const grid = cardGrid(matched, plugin => (plugin.status === 'blocked' ? renderBlockedCard(plugin) : renderApprovedCard(plugin)), { emptyState })
    if (grid instanceof Node) listHost.replaceChildren(grid)
  }

  const headActionsHost = h('div', { class: 'actions' })
  const drawHeadActions = (): void => {
    const acts: HTMLElement[] = []
    if (statusFilter === 'blocked') {
      if (secWritable && blocked.length > 0) acts.push(button(t('禁用插件'), { kind: 'primary', iconName: 'ban', onclick: () => { void blockDialog(ctx) } }))
    } else if (writable) {
      if (approved.length > 0) {
        if (market.sources.length > 0) acts.push(button(t('从来源挑选'), { iconName: 'search', onclick: () => { void browseDialog(ctx, market) } }))
        acts.push(button(t('手动添加'), { iconName: 'plus', onclick: () => { void manualDialog(ctx) } }))
        acts.push(button(t('上传安装包'), { kind: 'primary', iconName: 'upload', onclick: () => { void uploadPackageDialog(ctx, market) } }))
      } else {
        acts.push(button(t('手动添加'), { iconName: 'plus', onclick: () => { void manualDialog(ctx) } }))
      }
    }
    acts.push(button(t('来源与源设置'), { kind: 'ghost', iconName: 'book', onclick: () => { openSourcesAndSettingsDrawer('sources') } }))
    headActionsHost.replaceChildren(...acts)
  }

  const secadminGuideHost = h('div')
  const drawSecadminGuide = (): void => {
    if (writable || !secWritable) {
      secadminGuideHost.replaceChildren()
      return
    }
    const showBlockedBtn = isConfigSubView || statusFilter !== 'blocked'
    secadminGuideHost.replaceChildren(readOnlyBanner(
      t('已上架插件与来源由系统管理员维护；安全保密管理员可切换至「已禁用」执行插件黑名单管控'),
      showBlockedBtn
        ? button(t('查看已禁用插件'), {
          kind: 'small ghost',
          onclick: () => {
            if (isConfigSubView) {
              location.hash = '#/market/blocked'
              return
            }
            statusFilter = 'blocked'
            ctx.replaceHash('#/market/blocked')
            drawSeg()
            drawHeadActions()
            drawSecadminGuide()
            drawList()
          },
        })
        : null,
    ))
  }

  const segHost = h('div')
  const drawSeg = (): void => {
    segHost.replaceChildren(segmentedControl([
      { id: 'all', label: tf('全部 ({n})', { n: approved.length + blocked.length }) },
      { id: 'approved', label: tf('已上架 ({n})', { n: approved.length }) },
      { id: 'blocked', label: tf('已禁用 ({n})', { n: blocked.length }) },
    ], statusFilter, {
      small: true,
      ariaLabel: t('插件状态筛选'),
      onchange: (next) => {
        statusFilter = next
        ctx.replaceHash(next === 'blocked' ? '#/market/blocked' : '#/market')
        drawSeg()
        drawHeadActions()
        drawSecadminGuide()
        drawList()
      },
    }))
  }

  drawSeg()
  drawHeadActions()
  drawSecadminGuide()
  drawList()

  ctx.render([{ label: t('能力中心') }], [
    h('div', { class: 'page-head' },
      h('div', {}, h('div', { class: 'title-line' }, h('h1', {}, t('能力中心')))),
      headActionsHost),
    extensionNavTabs('market', ctx.counts),
    secadminGuideHost,
    isConfigSubView
      ? [
          h('div', { class: 'filters' },
            segmentedControl([
              { id: 'sources', label: tf('插件来源 ({n})', { n: market.sources.length }), href: '#/market/sources' },
              { id: 'settings', label: t('镜像与源设置'), href: '#/market/settings' },
            ], section, { small: true, ariaLabel: t('来源与镜像设置') }),
            h('a', { class: 'btn small ghost', href: '#/market' }, t('返回插件列表'))),
          section === 'settings'
            ? renderSettingsPanel(ctx, market, writable)
            : panel({
              title: t('插件来源'),
              description: t('管理员从以下索引挑选并审核插件，员工仅可看到已上架的插件'),
              actions: writable && market.sources.length > 0 ? [button(t('添加来源'), { kind: 'primary small', iconName: 'plus', onclick: () => { void sourceDialog(ctx) } })] : [],
              body: cardGrid(market.sources, source => resourceCard({
                leading: h('span', { class: 'plugin-icon letter' }, icon('book')),
                title: loc(source.title) || source.url,
                subtitle: h('span', { class: 'mono' }, source.url),
                description: loc(source.description),
                meta: [
                  { label: t('插件数'), value: tf('{n} 个', { n: full(source.pluginCount) }) },
                  { label: t('上次同步'), value: timeCell(source.fetchedAt) },
                  ...(source.error ? [{ label: t('状态'), value: tf('上次刷新失败：{reason}', { reason: source.error }), wide: true }] : []),
                ],
                actions: [
                  button(t('挑选插件'), { kind: 'small ghost', onclick: () => { void browseDialog(ctx, market, source.id) } }),
                  writable ? button(t('刷新'), {
                    kind: 'small ghost',
                    onclick: (event) => {
                      void busy(buttonTarget(event), async () => {
                        const result = await api<RefreshSourceResponse>('POST', '/admin/api/market/sources/' + encodeURIComponent(source.id) + '/refresh', undefined, { timeoutMs: 120_000 })
                        if (result.error) toast(tf('刷新失败：{reason}', { reason: result.error }), 'bad')
                        else toast(tf('已刷新，共 {n} 个插件', { n: result.pluginCount }))
                        void ctx.refresh()
                      })
                    },
                  }) : null,
                  writable ? button(t('删除'), {
                    kind: 'small danger ghost',
                    onclick: () => {
                      void (async () => {
                        if (!await confirmAction({ title: tf('删除来源「{name}」？', { name: loc(source.title) || source.url }), text: t('删除后无法再从该来源挑选插件，已上架的插件不受影响'), confirmLabel: t('删除') })) return
                        await busy(null, async () => {
                          await api('DELETE', '/admin/api/market/sources/' + encodeURIComponent(source.id))
                          toast(t('已删除来源'))
                          void ctx.refresh()
                        })
                      })()
                    },
                  }) : null,
                ].filter(Boolean),
              }), { emptyState: empty({ iconName: 'book', title: t('暂无插件来源'), text: t('添加公开插件索引，如社区精选'), action: writable ? button(t('添加来源'), { kind: 'primary', iconName: 'plus', onclick: () => { void sourceDialog(ctx) } }) : null }) }),
            }),
        ]
      : [
          h('div', { class: 'filters' },
            segHost,
            searchBox(t('搜索插件名称、包名或简介'), (v) => { searchQuery = v; drawList() }),
            h('span', { class: 'spacer' }),
            countHost),
          panel({ bare: true, body: listHost }),
        ],
  ])
}

function renderSettingsPanel(ctx: MarketContext, market: MarketResponse, writable: boolean, options: SettingsPanelOptions = {}): HTMLDivElement {
  const { onDirtyChange, onSaved } = options
  const saved = {
    registry: market.settings?.registry ?? '',
    restrictFallback: Array.isArray(market.settings?.fallbackRegistries),
    fallbackRegistries: [...(market.settings?.fallbackRegistries ?? [])],
  }
  const draft = {
    registry: saved.registry,
    restrictFallback: saved.restrictFallback,
    fallbackRegistries: [...saved.fallbackRegistries],
  }
  const isDirty = (): boolean => draft.registry.trim() !== saved.registry
    || draft.restrictFallback !== saved.restrictFallback
    || JSON.stringify(draft.fallbackRegistries) !== JSON.stringify(saved.fallbackRegistries)
  const syncDirty = (): void => {
    const nextDirty = writable && isDirty()
    if (typeof onDirtyChange === 'function') onDirtyChange(nextDirty)
    else ctx.setDirty(nextDirty)
  }
  if (typeof onDirtyChange === 'function') onDirtyChange(false)
  else ctx.setDirty(false)

  const host = h('div')
  const registryError = h('div', { class: 'error', role: 'alert' })
  const fallbackError = h('div', { class: 'error', role: 'alert' })

  const validHttpUrl = (value: string): boolean => {
    try {
      const parsed = new URL(value)
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === ''
    } catch (_invalidRegistryUrl) {
      return false
    }
  }

  const draw = (focusRegistry: { start: number | null; end: number | null } | null = null): void => {
    const regInput = h('input', {
      class: 'mono',
      value: draft.registry,
      disabled: !writable,
      placeholder: 'https://npm.internal.example/',
      oninput: (event: Event) => {
        if (!(event.target instanceof HTMLInputElement)) return
        const hadRegistry = draft.registry.trim() !== ''
        const selStart = event.target.selectionStart
        const selEnd = event.target.selectionEnd
        draft.registry = event.target.value
        setFieldError(regInput, registryError, '')
        if (!hadRegistry && draft.registry.trim() !== '' && !draft.restrictFallback) {
          draft.restrictFallback = true
          syncDirty()
          draw({ start: selStart, end: selEnd })
          return
        }
        syncDirty()
      },
    })
    const fallbackInput = h('input', {
      class: 'mono',
      disabled: !writable,
      placeholder: 'https://registry.npmmirror.com/',
      oninput: () => { setFieldError(fallbackInput, fallbackError, '') },
    })
    const addFallback = (): void => {
      const raw = fallbackInput.value.trim()
      if (raw === '') return
      if (!validHttpUrl(raw)) {
        setFieldError(fallbackInput, fallbackError, t('请填写以 http:// 或 https:// 开头的完整镜像地址'))
        fallbackInput.focus()
        return
      }
      const normalized = raw.endsWith('/') ? raw : raw + '/'
      draft.restrictFallback = true
      if (!draft.fallbackRegistries.includes(normalized)) draft.fallbackRegistries.push(normalized)
      fallbackInput.value = ''
      syncDirty()
      draw()
    }
    fallbackInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addFallback() } })

    const saveBtn = button(t('保存设置'), {
      kind: 'primary',
      onclick: (event) => {
        void busy(buttonTarget(event), async () => {
          const reg = draft.registry.trim()
          if (reg !== '' && !validHttpUrl(reg)) {
            setFieldError(regInput, registryError, t('请填写以 http:// 或 https:// 开头的完整镜像地址'))
            regInput.focus()
            return
          }
          await api('PATCH', '/admin/api/market/settings', {
            registry: reg === '' ? null : reg,
            fallbackRegistries: (draft.restrictFallback || draft.fallbackRegistries.length > 0) ? draft.fallbackRegistries : null,
          })
          toast(t('已保存插件镜像源设置，在线设备将自动同步'))
          if (typeof onDirtyChange === 'function') onDirtyChange(false)
          else ctx.setDirty(false)
          if (typeof onSaved === 'function') await onSaved()
          else void ctx.refresh()
        })
      },
    })

    host.replaceChildren(
      panel({
        title: t('组织默认 npm 镜像源'),
        description: t('为全员配置插件安装默认使用的 npm 私服或镜像站；各场景包如单独配置了 npm 源，将优先使用场景包的设置'),
        actions: writable ? [saveBtn] : [],
        body: [
          callout('info', t('管理员上传的 .tgz 插件安装包会自动由本服务端内置只读 npm 源托管下发；员工无需外网或额外搭建私服。若插件包含外部 npm 依赖，客户端会自动从此处配置的镜像源拉取。')),
          field(
            t('主 npm 镜像地址'),
            regInput,
            t('例如企业内部 Verdaccio、Nexus 或 Artifactory 地址；留空表示使用客户端默认策略'),
            registryError,
          ),
          writable ? h('div', { class: 'suggest' },
            h('span', { class: 'muted' }, t('快捷填入：')),
            button(t('国内镜像（npmmirror）'), {
              kind: 'small',
              onclick: () => {
                draft.registry = 'https://registry.npmmirror.com/'
                regInput.value = draft.registry
                setFieldError(regInput, registryError, '')
                syncDirty()
              },
            }),
            button(t('清空'), {
              kind: 'small',
              onclick: () => {
                draft.registry = ''
                draft.restrictFallback = false
                draft.fallbackRegistries = []
                regInput.value = ''
                setFieldError(regInput, registryError, '')
                syncDirty()
                draw()
              },
            })) : null,
          h('div', { class: 'field' },
            h('div', { class: 'label' }, t('备用镜像源（按顺序回退）')),
            h('label', { class: 'check' + (draft.restrictFallback ? ' on' : '') },
              h('input', {
                type: 'checkbox',
                checked: draft.restrictFallback,
                disabled: !writable,
                onchange: (event: Event) => {
                  if (!(event.target instanceof HTMLInputElement)) return
                  draft.restrictFallback = event.target.checked
                  event.target.closest('.check')?.classList.toggle('on', draft.restrictFallback)
                  if (!draft.restrictFallback) draft.fallbackRegistries = []
                  syncDirty()
                  draw()
                },
              }),
              t('接管备用镜像策略（勾选后严格按上方列表顺序回退，留空即禁止回退公网）')),
            draft.restrictFallback
              ? [
                  h('div', {}, draft.fallbackRegistries.length === 0
                    ? h('p', { class: 'faint' }, t('当前未配置备用源（纯内网推荐保持为空，避免客户端回退访问公网镜像）'))
                    : draft.fallbackRegistries.map(url => h('span', { class: 'chip' }, url, writable ? h('button', {
                        type: 'button',
                        'aria-label': tf('移除 {name}', { name: url }),
                        'data-tooltip': tf('移除 {name}', { name: url }),
                        onclick: () => {
                          draft.fallbackRegistries = draft.fallbackRegistries.filter(item => item !== url)
                          syncDirty()
                          draw()
                        },
                      }, icon('x')) : null))),
                  writable ? h('div', {}, h('div', { class: 'inline-add' }, fallbackInput, button(t('添加'), { onclick: () => { addFallback() } })), fallbackError) : null,
                ]
              : h('p', { class: 'help' }, t('当前使用客户端默认回退规则；勾选上方开关可指定固定备用源或完全禁止回退公网')),
          ),
        ].filter(Boolean),
      }),
    )
    if (focusRegistry !== null) {
      regInput.focus()
      if (typeof focusRegistry.start === 'number' && typeof focusRegistry.end === 'number') {
        regInput.setSelectionRange(focusRegistry.start, focusRegistry.end)
      }
    }
  }

  draw()
  return host
}

function uploadPackageDialog(ctx: MarketContext, market: MarketResponse, existingPlugin?: MarketPlugin): Promise<boolean | undefined> {
  const maxBytes = market.maxPackageBytes ?? (32 * 1024 * 1024)
  const draft: {
    file: File | null
    title: string
    description: string
    note: string
    featured: boolean
  } = {
    file: null,
    title: '',
    description: '',
    note: existingPlugin?.note ?? '',
    featured: existingPlugin?.featured ?? false,
  }
  return openDialog<boolean>({
    title: existingPlugin ? tf('上传新版本：{name}', { name: loc(existingPlugin.title) || existingPlugin.name }) : t('上传插件安装包（.tgz）'),
    wide: true,
    isDirty: () => draft.file !== null,
    build: (close) => {
      const fileError = h('div', { class: 'error', role: 'alert' })
      const fileMeta = h('div', { class: 'help' }, tf('支持 npm pack / pnpm pack 打出的 .tgz 或 .tar.gz 包，单包不超过 {size}', { size: formatBytes(maxBytes) || '32 MB' }))
      const fileInput = h('input', {
        type: 'file',
        accept: '.tgz,.tar.gz,application/gzip,application/x-compressed-tar',
        onchange: (event: Event) => {
          if (!(event.target instanceof HTMLInputElement)) return
          const picked = event.target.files?.[0] ?? null
          if (picked && picked.size > maxBytes) {
            draft.file = null
            setFieldError(fileInput, fileError, tf('文件体积（{actual}）超过上限（{limit}）', { actual: formatBytes(picked.size), limit: formatBytes(maxBytes) }))
            return
          }
          draft.file = picked
          setFieldError(fileInput, fileError, '')
          if (picked) fileMeta.textContent = picked.name + ' · ' + formatBytes(picked.size)
        },
      })
      const titleInput = h('input', {
        value: draft.title,
        placeholder: existingPlugin ? t('留空则保留安装包或已有名称') : t('留空则自动读取包内名称'),
        oninput: (event: Event) => { if (event.target instanceof HTMLInputElement) draft.title = event.target.value },
      })
      const descInput = h('textarea', {
        rows: '2',
        value: draft.description,
        placeholder: existingPlugin ? t('留空则保留安装包或已有介绍') : t('留空则自动读取 package.json / locale 介绍'),
        oninput: (event: Event) => { if (event.target instanceof HTMLTextAreaElement) draft.description = event.target.value },
      })
      const noteInput = h('textarea', {
        rows: '2',
        value: draft.note,
        placeholder: t('仅记入审计日志，员工不可见'),
        oninput: (event: Event) => { if (event.target instanceof HTMLTextAreaElement) draft.note = event.target.value },
      })

      const save = button(existingPlugin ? t('上传并更新') : t('上传并上架'), {
        kind: 'primary',
        onclick: (event) => {
          void busy(buttonTarget(event), async () => {
            if (draft.file === null) {
              setFieldError(fileInput, fileError, t('请先选择 .tgz 插件安装包'))
              fileInput.focus()
              return
            }
            const metadata = {
              featured: draft.featured,
              ...(draft.title.trim() !== '' ? { title: draft.title.trim() } : {}),
              ...(draft.description.trim() !== '' ? { description: draft.description.trim() } : {}),
              ...(existingPlugin
                ? { note: draft.note.trim(), expectedName: existingPlugin.name }
                : draft.note.trim() !== '' ? { note: draft.note.trim() } : {}),
            }
            const formData = new FormData()
            formData.set('metadata', JSON.stringify(metadata))
            formData.set('file', draft.file, draft.file.name)
            const result = await apiBinary<UploadPackageResponse>('POST', '/admin/api/market/packages', formData)
            const deps = result.package.externalDependencies ?? []
            toast(tf('已上架 {name} {v}', { name: loc(result.plugin.title) || result.package.name, v: result.package.version }))
            if (deps.length > 0) {
              toast(
                tf('提示：该包声明了外部依赖（{deps}）。纯内网安装请将依赖打入包内，或配置内部 npm 镜像站', { deps: deps.join(', ') }),
                '',
                { label: t('镜像与源设置'), href: '#/market/settings' },
              )
            }
            close(true)
            void ctx.refresh()
          })
        },
      })
      return {
        body: [
          callout('info', t('安装包上传后由本服务端内置只读 npm 源直接托管分发，员工无需连接外网或 Git 仓库。建议将第三方依赖打包进产物体内（bundleDependencies 或 bundler），以实现彻底离线安装。')),
          field(t('插件安装包（.tgz）'), fileInput, fileMeta, fileError),
          h('div', { class: 'field-row' },
            field(t('显示名称（可选）'), titleInput),
            field(t('审核备注（可选）'), noteInput)),
          field(t('介绍（可选）'), descInput),
          checkboxCard({ checked: draft.featured, title: t('设为推荐插件，置顶显示在发现页'), onchange: (checked) => { draft.featured = checked } }),
        ],
        actions: [button(t('取消'), { onclick: () => { close(undefined) } }), save],
      }
    },
  })
}

function sourceDialog(ctx: MarketContext, options: SourceDialogOptions = {}): Promise<boolean | undefined> {
  const { onSaved } = options
  const draft = { url: '' }
  return openDialog<boolean>({
    title: t('添加来源'),
    isDirty: () => draft.url.trim() !== '',
    build: (close) => {
      const error = h('div', { class: 'error', role: 'alert' })
      const input = h('input', {
        type: 'url',
        placeholder: 'https://example.com/index.json',
        oninput: (event: Event) => {
          if (event.target instanceof HTMLInputElement) draft.url = event.target.value
          setFieldError(input, error, '')
        },
      })
      const save = button(t('添加'), {
        kind: 'primary',
        onclick: (event) => {
          void busy(buttonTarget(event), async () => {
            const url = draft.url.trim()
            if (setFieldError(input, error, !/^https?:\/\/[^\s#]+$/i.test(url) ? t('请填写以 http:// 或 https:// 开头的索引地址') : '')) {
              input.focus()
              return
            }
            const source = await api<MarketSourceRecord>('POST', '/admin/api/market/sources', { url }, { timeoutMs: 120_000 })
            toast(tf('已添加来源，共 {n} 个插件', { n: source.pluginCount }))
            close(true)
            if (typeof onSaved === 'function') {
              await onSaved()
            } else {
              location.hash = '#/market/sources'
              void ctx.refresh()
            }
          })
        },
      })
      return {
        body: [
          field(t('索引地址'), input, t('发现页使用的插件索引 JSON 地址，服务端读取后供管理员挑选'), error),
          h('div', { class: 'suggest' }, h('span', { class: 'muted' }, t('常用：')), button(t('社区精选'), {
            kind: 'small',
            onclick: () => { input.value = COMMUNITY_INDEX; draft.url = COMMUNITY_INDEX; setFieldError(input, error, '') },
          })),
        ],
        actions: [button(t('取消'), { onclick: () => { close(undefined) } }), save],
      }
    },
  })
}

/** Search a source and pick a version to approve; `focus` opens one plugin directly. */
function browseDialog(
  ctx: MarketContext,
  market: MarketResponse,
  sourceId = market.sources[0]?.id ?? '',
  focus?: string,
  initialState: BrowseInitialState | null = null,
): Promise<unknown> {
  const state = initialState !== null
    ? {
        sourceId: initialState.sourceId,
        query: initialState.query,
        offset: initialState.offset,
        entries: [...initialState.entries],
        total: initialState.total,
        selectedVersions: new Map(initialState.selectedVersions),
        seq: 0,
      }
    : { sourceId, query: focus ?? '', offset: 0, entries: [] as BrowsePluginEntry[], total: 0, selectedVersions: new Map<string, string>(), seq: 0 }
  let timer: ReturnType<typeof setTimeout> | null = null
  const dialogPromise = openDialog({
    title: t('从来源挑选插件'),
    wide: true,
    build: (close) => {
      const list = h('div', { class: 'pick-list' })
      const more = h('div', { class: 'panel-more' })
      const load = async (append: boolean): Promise<void> => {
        if (!list.isConnected) return
        const seq = ++state.seq
        const page = await api<BrowsePageResponse>('GET', '/admin/api/market/sources/' + encodeURIComponent(state.sourceId) + '/plugins?q=' + encodeURIComponent(state.query) + '&offset=' + String(state.offset))
        if (seq !== state.seq || !list.isConnected) return
        state.entries = append ? [...state.entries, ...page.entries] : page.entries
        state.total = page.total
        draw()
      }
      const draw = (): void => {
        list.replaceChildren(...(state.entries.length === 0
          ? [empty({ iconName: 'search', title: t('未找到匹配插件'), text: t('请尝试更换关键词') })]
          : state.entries.map(entry => pickRow(entry))))
        more.replaceChildren(...(state.entries.length < state.total
          ? [button(tf('再加载 20 个（共 {n} 个）', { n: state.total }), {
              kind: 'small',
              onclick: (event) => {
                state.offset = state.entries.length
                void busy(buttonTarget(event), () => load(true))
              },
            })]
          : []))
      }
      const pickRow = (entry: BrowsePluginEntry): HTMLDivElement => {
        const versions = Array.isArray(entry.versions) ? entry.versions : []
        const defaultVersion = versions.find(item => !item.version.includes('-'))?.version ?? versions[0]?.version ?? ''
        const savedVersion = state.selectedVersions.get(entry.name)
        const chosen = {
          version: savedVersion && versions.some(item => item.version === savedVersion) ? savedVersion : defaultVersion,
        }
        const status = entry.company?.status === 'approved'
          ? badge(tf('已上架 {v}', { v: entry.company.version ?? '' }), 'ok')
          : entry.company?.status === 'blocked'
            ? badge(t('已禁用'), 'bad')
            : null
        const repoUrl = safeHttpUrl(entry.repository?.url)
        const homeUrl = safeHttpUrl(entry.homepage)
        return h('div', { class: 'pick-row' },
          pluginTitle(entry, status, entry.category ? badge(loc(entry.category.title), 'plain') : null),
          h('p', { class: 'pick-desc' }, loc(entry.description) || h('span', { class: 'faint' }, t('没有介绍'))),
          h('div', { class: 'pick-meta' },
            entry.author ? h('span', {}, entry.author) : null,
            repoUrl ? h('a', { href: repoUrl, target: '_blank', rel: 'noopener noreferrer' }, t('源码')) : null,
            homeUrl ? h('a', { href: homeUrl, target: '_blank', rel: 'noopener noreferrer' }, t('主页')) : null),
          ctx.canWrite() && versions.length > 0 ? h('div', { class: 'pick-actions' },
            select(
              versions.map((item): [string, string] => [
                item.version,
                item.version + ' / ' + new Date(item.publishTimestamp * 1000).toLocaleDateString(lang === 'en' ? 'en' : 'zh-CN') + (item.engines.dsh ? ' / dsh ' + item.engines.dsh : ''),
              ]),
              chosen.version,
              (value) => { chosen.version = value; state.selectedVersions.set(entry.name, value) },
              t('版本'),
              'small',
            ),
            button(entry.company?.status === 'approved' ? t('换成这个版本') : t('上架'), {
              kind: 'small primary',
              onclick: () => {
                void (async () => {
                  const snapshot: BrowseInitialState = {
                    sourceId: state.sourceId,
                    query: state.query,
                    offset: state.offset,
                    entries: [...state.entries],
                    total: state.total,
                    selectedVersions: new Map(state.selectedVersions),
                    scrollTop: list.scrollTop,
                    bodyScrollTop: list.closest('.dialog-body')?.scrollTop ?? 0,
                  }
                  close(undefined)
                  const done = await approveDialog(ctx, { sourceId: snapshot.sourceId, entry, version: chosen.version })
                  if (done) void ctx.refresh()
                  else void browseDialog(ctx, market, snapshot.sourceId, undefined, snapshot)
                })()
              },
            })) : null)
      }
      const sources = market.sources.length > 1
        ? select(
            market.sources.map((source): [string, string] => [source.id, loc(source.title) || source.url]),
            state.sourceId,
            (value) => { state.sourceId = value; state.offset = 0; void busy(null, () => load(false)) },
            t('来源'),
          )
        : null
      const search = searchBox(t('搜索名称、介绍、作者或关键词'), (value) => {
        if (timer !== null) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          if (!list.isConnected) return
          state.query = value
          state.offset = 0
          void busy(null, () => load(false))
        }, 250)
      }, state.query)
      return {
        body: [h('div', { class: 'filters' }, search, sources), list, more],
        actions: [button(t('关闭'), { onclick: () => { close(undefined) } })],
        onMount: () => {
          if (initialState !== null) {
            draw()
            list.scrollTop = initialState.scrollTop
            const bodyEl = list.closest('.dialog-body')
            if (bodyEl) bodyEl.scrollTop = initialState.bodyScrollTop
            return
          }
          void busy(null, () => load(false))
        },
      }
    },
  })
  return dialogPromise.finally(() => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  })
}

function approveDialog(_ctx: MarketContext, { sourceId, entry, version }: ApproveDialogInput): Promise<boolean | undefined> {
  const draft = { note: '', featured: false }
  const picked = (entry.versions ?? []).find(item => item.version === version)
  return openDialog<boolean>({
    title: tf('上架 {name}', { name: loc(entry.title) || entry.name }),
    isDirty: () => draft.note.trim() !== '' || draft.featured,
    build: (close) => {
      const save = button(t('上架'), {
        kind: 'primary',
        onclick: (event) => {
          void busy(buttonTarget(event), async () => {
            await api('POST', '/admin/api/market/plugins', { sourceId, name: entry.name, version, note: draft.note, featured: draft.featured })
            toast(tf('已上架 {name} {v}', { name: loc(entry.title) || entry.name, v: version }))
            close(true)
          })
        },
      })
      return {
        body: [
          h('dl', { class: 'props' },
            h('dt', {}, t('插件')), h('dd', { class: 'mono' }, entry.name),
            h('dt', {}, t('版本')), h('dd', { class: 'num' }, version),
            h('dt', {}, t('安装来源')), h('dd', {}, picked?.source.type === 'git' ? h('span', { class: 'mono' }, picked.source.url + ' @ ' + picked.source.commit.slice(0, 12)) : sourceText(picked)),
            picked?.engines.dsh ? [h('dt', {}, t('最低 DSH 版本')), h('dd', { class: 'num' }, picked.engines.dsh)] : null),
          field(t('审核备注'), h('textarea', {
            rows: '3',
            placeholder: t('例如：已审核源码，不访问外网，仅限内部使用'),
            oninput: (event: Event) => { if (event.target instanceof HTMLTextAreaElement) draft.note = event.target.value },
          }), t('仅记入审计日志，员工不可见')),
          checkboxCard({ checked: false, title: t('设为推荐插件，置顶显示在发现页'), onchange: (checked) => { draft.featured = checked } }),
        ],
        actions: [button(t('取消'), { onclick: () => { close(undefined) } }), save],
      }
    },
  })
}

/** An internal plugin no public index lists, or a new version of one added by hand. */
function manualDialog(ctx: MarketContext, plugin?: MarketPlugin): Promise<boolean | undefined> {
  const source = plugin?.version?.source
  const draft: {
    name: string
    version: string
    type: 'npm' | 'git'
    registry: string
    url: string
    commit: string
    path: string
    title: string
    description: string
    homepage: string
    note: string
    featured: boolean
  } = {
    name: plugin?.name ?? '',
    version: '',
    type: source?.type === 'git' ? 'git' : 'npm',
    registry: source?.type === 'npm' ? (source.registry ?? '') : '',
    url: source?.type === 'git' ? source.url : '',
    commit: '',
    path: source?.type === 'git' ? (source.path ?? '') : '',
    title: loc(plugin?.title),
    description: loc(plugin?.description),
    homepage: plugin?.homepage ?? '',
    note: '',
    featured: plugin?.featured ?? false,
  }
  const pristine = JSON.stringify(draft)
  return openDialog<boolean>({
    title: plugin ? tf('编辑版本：{name}', { name: loc(plugin.title) || plugin.name }) : t('手动添加插件'),
    wide: true,
    isDirty: () => JSON.stringify(draft) !== pristine,
    build: (close) => {
      const host = h('div')
      const nameError = h('div', { class: 'error', role: 'alert' })
      const versionError = h('div', { class: 'error', role: 'alert' })
      const urlError = h('div', { class: 'error', role: 'alert' })
      const commitError = h('div', { class: 'error', role: 'alert' })
      const inputs: Partial<Record<ManualDraftStringKey, HTMLInputElement>> = {}
      const input = (key: ManualDraftStringKey, attrs: Record<string, string | boolean | undefined> = {}, errNode: HTMLDivElement | null = null): HTMLInputElement => {
        const el = h('input', {
          value: draft[key],
          oninput: (event: Event) => {
            if (event.target instanceof HTMLInputElement) draft[key] = event.target.value
            if (errNode) setFieldError(el, errNode, '')
          },
          ...attrs,
        })
        inputs[key] = el
        return el
      }
      const save = button(t('上架'), {
        kind: 'primary',
        onclick: (event) => {
          void busy(buttonTarget(event), async () => {
            let firstInvalid: HTMLInputElement | null = null
            const nameEl = inputs.name
            const versionEl = inputs.version
            const urlEl = inputs.url
            const commitEl = inputs.commit
            if (setFieldError(nameEl, nameError, draft.name.trim() === '' ? t('请填写包名') : '') && nameEl) firstInvalid ??= nameEl
            if (setFieldError(versionEl, versionError, !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(draft.version.trim()) ? t('请填写精确版本号，例如 1.0.0') : '') && versionEl) firstInvalid ??= versionEl
            if (draft.type === 'git') {
              if (setFieldError(urlEl, urlError, !/^https:\/\/[^\s#]+$/i.test(draft.url.trim()) ? t('请填写 https:// 开头的仓库地址') : '') && urlEl) firstInvalid ??= urlEl
              if (setFieldError(commitEl, commitError, !/^[0-9a-f]{40}$/i.test(draft.commit.trim()) ? t('请填写 40 位 Commit 哈希') : '') && commitEl) firstInvalid ??= commitEl
            }
            if (firstInvalid) { firstInvalid.focus(); return }
            await api('POST', '/admin/api/market/plugins', {
              name: draft.name.trim(),
              version: draft.version.trim(),
              source: draft.type === 'git'
                ? { type: 'git', url: draft.url.trim(), commit: draft.commit.trim().toLowerCase(), ...(draft.path.trim() ? { path: draft.path.trim() } : {}) }
                : { type: 'npm', ...(draft.registry.trim() ? { registry: draft.registry.trim() } : {}) },
              title: draft.title,
              description: draft.description,
              homepage: draft.homepage.trim(),
              note: draft.note,
              featured: draft.featured,
            })
            toast(t('已上架'))
            close(true)
            void ctx.refresh()
          })
        },
      })
      const draw = (): void => {
        const rows: Node[] = [
          h('div', { class: 'field-row' },
            field(t('包名'), input('name', { class: 'mono', placeholder: '@dsmatrix/dsh-crm', disabled: plugin !== undefined }, nameError), null, nameError),
            field(t('版本'), input('version', { class: 'mono', placeholder: '1.0.0' }, versionError), t('仅支持精确版本号，不能填写范围'), versionError)),
          h('div', { class: 'field-row' },
            field(t('安装来源'), select([['npm', t('npm 仓库')], ['git', t('Git 仓库')]], draft.type, (value) => { draft.type = value === 'git' ? 'git' : 'npm'; draw() }, t('安装来源'))),
            draft.type === 'npm'
              ? field(t('npm 仓库地址'), input('registry', { class: 'mono', placeholder: 'https://npm.example.com/' }), t('留空则使用员工电脑的默认源'))
              : field(t('仓库地址'), input('url', { class: 'mono', placeholder: 'https://git.example.com/team/plugin' }, urlError), t('仅支持 https'), urlError)),
        ]
        if (draft.type === 'git') {
          rows.push(h('div', { class: 'field-row' },
            field(t('Commit 哈希'), input('commit', { class: 'mono', placeholder: t('40 位 Commit 哈希') }, commitError), t('锁定到该提交，避免上游代码变动带来风险'), commitError),
            field(t('子目录'), input('path', { class: 'mono', placeholder: 'packages/plugin' }), t('插件不在仓库根目录时填写'))))
        }
        rows.push(
          h('div', { class: 'field-row' },
            field(t('显示名称'), input('title')),
            field(t('主页'), input('homepage', { placeholder: 'https://' }))),
          h('div', { class: 'field-row' },
            field(t('介绍'), h('textarea', {
              rows: '2',
              value: draft.description,
              oninput: (event: Event) => { if (event.target instanceof HTMLTextAreaElement) draft.description = event.target.value },
            })),
            field(t('审核备注'), h('textarea', {
              rows: '2',
              value: draft.note,
              oninput: (event: Event) => { if (event.target instanceof HTMLTextAreaElement) draft.note = event.target.value },
            }))),
          checkboxCard({ checked: draft.featured, title: t('设为推荐插件，置顶显示在发现页'), onchange: (checked) => { draft.featured = checked } }),
        )
        host.replaceChildren(...rows)
      }
      draw()
      return { body: host, actions: [button(t('取消'), { onclick: () => { close(undefined) } }), save] }
    },
  })
}

function blockDialog(ctx: MarketContext): Promise<boolean | undefined> {
  const draft = { name: '', note: '' }
  return openDialog<boolean>({
    title: t('禁用插件'),
    isDirty: () => draft.name.trim() !== '' || draft.note.trim() !== '',
    build: (close) => {
      const nameError = h('div', { class: 'error', role: 'alert' })
      const nameInput = h('input', {
        class: 'mono',
        placeholder: 'some-plugin',
        oninput: (event: Event) => {
          if (event.target instanceof HTMLInputElement) draft.name = event.target.value
          setFieldError(nameInput, nameError, '')
        },
      })
      const save = button(t('禁用'), {
        kind: 'danger-outline',
        onclick: (event) => {
          void busy(buttonTarget(event), async () => {
            if (setFieldError(nameInput, nameError, draft.name.trim() === '' ? t('请填写要禁用的插件包名') : '')) {
              nameInput.focus()
              return
            }
            await api('POST', '/admin/api/market/blocked', { name: draft.name.trim(), note: draft.note })
            toast(tf('已禁用 {name}', { name: draft.name.trim() }))
            close(true)
            location.hash = '#/market/blocked'
            void ctx.refresh()
          })
        },
      })
      return {
        body: [
          callout('warn', t('禁用后，所有员工设备将在下次同步时卸载该插件并禁止再次安装；若已上架，也将自动下架')),
          field(t('包名'), nameInput, t('插件的 npm 包名，需与员工电脑上的包名一致'), nameError),
          field(t('原因'), h('textarea', {
            rows: '2',
            placeholder: t('例如：存在未经授权的数据外传风险'),
            oninput: (event: Event) => { if (event.target instanceof HTMLTextAreaElement) draft.note = event.target.value },
          })),
        ],
        actions: [button(t('取消'), { onclick: () => { close(undefined) } }), save],
      }
    },
  })
}
