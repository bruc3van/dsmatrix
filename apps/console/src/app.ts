// Shell, routing and sign-in.
import { lang, setLang, t, tf } from './i18n.ts'
import { api, errorMessage, isAbortError, isApiError, ROLE_LABEL, setUnauthorizedHandler } from './api.ts'
import { sameDirtyScope } from './hash-scope.ts'
import { closeFloatingOverlays } from './org-tree.ts'
import {
  badge, button, callout, closeAllDialogs, confirmAction, empty, field, h, hasOpenDialog, hideTooltip, icon, initials,
  openDialog, orgDisplayName, passwordInputWrap, setFieldError, toast, type Child,
} from './ui.ts'
import type {
  ConsoleBootstrapInfo,
  ConsoleCapabilities,
  ConsoleContext,
  ConsoleCrumb,
  ConsoleMe,
  ConsoleNavCounts,
} from './types.ts'
import * as overview from './page-overview.ts'
import * as members from './page-members.ts'
import * as profiles from './page-profiles.ts'
import * as scenePacks from './page-scene-packs.ts'
import * as devices from './page-devices.ts'
import * as updates from './page-updates.ts'
import * as audit from './page-audit.ts'
import * as settings from './page-settings.ts'
import * as models from './page-models.ts'
import * as usage from './page-usage.ts'
import * as identity from './page-identity.ts'
import * as quotas from './page-quotas.ts'
import * as market from './page-market.ts'
import * as skills from './page-skills.ts'
import * as mcps from './page-mcps.ts'
import * as branding from './page-branding.ts'
import * as knowledge from './page-knowledge.ts'
import * as security from './page-security.ts'
import * as serviceAccounts from './page-service-accounts.ts'
import * as runners from './page-runners.ts'
import * as schedules from './page-schedules.ts'
import * as runs from './page-runs.ts'
import * as workspaces from './page-workspaces.ts'
import * as approvals from './page-approvals.ts'
import * as imBindings from './page-im-bindings.ts'

type ThemePreference = 'system' | 'light' | 'dark'

interface NavItem {
  href: string
  match?: readonly string[]
  label: string
  icon: string
  count?: () => number
  warnCount?: () => number
}

interface NavGroup {
  group: string | null
  system?: boolean
  items: readonly NavItem[]
}

interface NavEntryRef {
  item: NavItem
  link: HTMLAnchorElement
  countNode: HTMLSpanElement | null
  warnNode: HTMLSpanElement | null
}

interface PersistentShell {
  node: HTMLDivElement
  signature: string
  setNavOpen: (open: boolean) => void
  workspaceLink: HTMLAnchorElement
  workspaceNameNode: HTMLDivElement
  avatarNode: HTMLSpanElement
  nameNode: HTMLSpanElement
  navEntries: NavEntryRef[]
  topbarNav: HTMLElement
  mainNode: HTMLElement
  lastCrumbs: readonly ConsoleCrumb[]
  lastContentNodes: Child[]
  lastAuthHealthKey: string
  bannerNode: HTMLDivElement | null
}

interface NavigationResponse {
  me: ConsoleMe
  counts: ConsoleNavCounts
}

interface PasswordLoginResponse {
  status?: string
  flowId?: string
  email?: string
}

interface RoleHelpers {
  canWrite: () => boolean
  canManageSystem: () => boolean
  canManageSecurity: () => boolean
  canManageKbGlobal: () => boolean
  canCreateKbSpace: () => boolean
  canViewAudit: () => boolean
  isKbManagerOnly: () => boolean
}

type RouteHandler = (routeCtx: ConsoleContext, match: RegExpExecArray) => Promise<void> | void

const rootElement = document.getElementById('app')
if (!(rootElement instanceof HTMLElement)) {
  throw new Error('DSMatrix console mount root #app not found')
}
const root: HTMLElement = rootElement

let me: ConsoleMe | null = null
let counts: ConsoleNavCounts = { members: 0, devices: 0, profiles: 0, kbPendingSubmissions: 0, skillPendingSubmissions: 0, pendingApprovals: 0 }
let dirty = false
/** Hash prefix within which unsaved changes survive navigation (a profile's tabs). */
let dirtyScope = ''
let lastHash = location.hash
let routeVersion = 0

const THEME_KEY = 'dsmatrix-console-theme'

function readStoredTheme(): string | null {
  try {
    return localStorage.getItem(THEME_KEY)
  } catch (_storageUnavailable) {
    // localStorage unavailable in restricted mode
    return null
  }
}

function readThemePreference(): ThemePreference {
  const saved = readStoredTheme()
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

function removeStoredTheme(): void {
  try {
    localStorage.removeItem(THEME_KEY)
  } catch (_storageUnavailable) {
    // localStorage unavailable in restricted mode
  }
}

function saveStoredTheme(mode: 'light' | 'dark'): void {
  try {
    localStorage.setItem(THEME_KEY, mode)
  } catch (_storageUnavailable) {
    // localStorage unavailable in restricted mode
  }
}

function applyThemePreference(pref: string): void {
  const mode: ThemePreference = pref === 'light' || pref === 'dark' ? pref : 'system'
  if (mode === 'system') {
    document.documentElement.removeAttribute('data-theme')
    removeStoredTheme()
  } else {
    document.documentElement.setAttribute('data-theme', mode)
    saveStoredTheme(mode)
  }
}
applyThemePreference(readThemePreference())

const NAV: readonly NavGroup[] = [
  { group: null, items: [{ href: '#/overview', label: t('概览'), icon: 'overview' }] },
  {
    group: t('工作区'),
    items: [
      { href: '#/profiles', label: t('场景包'), icon: 'layers', count: () => counts.profiles },
      { href: '#/models', label: t('模型与网关'), icon: 'cpu' },
      { href: '#/skills', match: ['#/capabilities', '#/extensions', '#/skills', '#/mcps', '#/market'], label: t('能力中心'), icon: 'store', warnCount: () => counts.skillPendingSubmissions },
      { href: '#/knowledge', label: t('知识库'), icon: 'folder', warnCount: () => counts.kbPendingSubmissions },
    ],
  },
  {
    group: t('组织与终端'),
    items: [
      { href: '#/members', match: ['#/members', '#/departments', '#/identity'], label: t('成员与身份'), icon: 'people', count: () => counts.members },
      { href: '#/devices', match: ['#/devices', '#/distribution', '#/updates'], label: t('设备与分发'), icon: 'device', count: () => counts.devices },
    ],
  },
  {
    group: t('自动执行'),
    items: [
      { href: '#/service-accounts', label: t('服务账号'), icon: 'bot' },
      { href: '#/runners', label: t('执行节点'), icon: 'terminal' },
      { href: '#/schedules', label: t('定时任务'), icon: 'clock' },
      { href: '#/runs', match: ['#/runs'], label: t('运行记录'), icon: 'play' },
      { href: '#/approvals', label: t('审批与接管'), icon: 'checkCircle', warnCount: () => counts.pendingApprovals },
      { href: '#/im-bindings', label: t('IM 渠道绑定'), icon: 'message' },
      { href: '#/workspaces', label: t('云端工作区'), icon: 'gateway' },
    ],
  },
  {
    group: t('安全与合规'),
    items: [
      { href: '#/security', label: t('安全防护'), icon: 'shield' },
      { href: '#/usage', match: ['#/usage', '#/usage/mcp', '#/quotas'], label: t('用量与额度'), icon: 'chart' },
      { href: '#/audit', label: t('审计日志'), icon: 'history' },
    ],
  },
  {
    group: t('系统'),
    system: true,
    items: [
      { href: '#/branding', label: t('品牌与个性化'), icon: 'branding' },
    ],
  },
]

const ROUTES: ReadonlyArray<readonly [RegExp, RouteHandler]> = [
  [/^#\/overview$/, (routeCtx) => overview.render(routeCtx)],
  [/^#\/members$/, (routeCtx) => members.renderList(routeCtx)],
  [/^#\/members\/([^/]+)(?:\/([a-z-]+))?$/, (routeCtx, match) => members.renderDetail(routeCtx, match[1] ?? '', match[2])],
  [/^#\/identity$/, (routeCtx) => identity.render(routeCtx)],
  [/^#\/profiles$/, (routeCtx) => profiles.renderList(routeCtx)],
  [/^#\/profiles\/templates$/, (routeCtx) => scenePacks.render(routeCtx)],
  [/^#\/profiles\/([^/]+)(?:\/([a-z-]+))?$/, (routeCtx, match) => profiles.renderDetail(routeCtx, match[1] ?? '', match[2])],
  [/^#\/models$/, (routeCtx) => models.render(routeCtx)],
  [/^#\/usage$/, (routeCtx) => usage.render(routeCtx)],
  [/^#\/usage\/mcp$/, (routeCtx) => usage.renderMcp(routeCtx)],
  [/^#\/quotas$/, (routeCtx) => quotas.render(routeCtx)],
  [/^#\/market$/, (routeCtx) => market.render(routeCtx, 'approved')],
  [/^#\/market\/(blocked|sources|settings)$/, (routeCtx, match) => market.render(routeCtx, match[1] ?? 'approved')],
  [/^#\/skills$/, (routeCtx) => skills.renderList(routeCtx)],
  [/^#\/skills\/([^/]+)$/, (routeCtx, match) => skills.renderDetail(routeCtx, match[1] ?? '')],
  [/^#\/mcps$/, (routeCtx) => mcps.render(routeCtx)],
  [/^#\/knowledge$/, (routeCtx) => knowledge.renderList(routeCtx)],
  [/^#\/knowledge\/([^/]+)(?:\/([a-z-]+))?$/, (routeCtx, match) => knowledge.renderDetail(routeCtx, match[1] ?? '', match[2])],
  [/^#\/devices$/, (routeCtx) => devices.render(routeCtx)],
  [/^#\/updates$/, (routeCtx) => updates.render(routeCtx)],
  [/^#\/security$/, (routeCtx) => security.render(routeCtx, 'overview')],
  [/^#\/security\/(overview|dlp|client|governance)$/, (routeCtx, match) => security.render(routeCtx, match[1] ?? 'overview')],
  [/^#\/audit$/, (routeCtx) => audit.render(routeCtx)],
  [/^#\/service-accounts$/, (routeCtx) => serviceAccounts.render(routeCtx)],
  [/^#\/runners$/, (routeCtx) => runners.render(routeCtx)],
  [/^#\/schedules$/, (routeCtx) => schedules.render(routeCtx)],
  [/^#\/runs$/, (routeCtx) => runs.renderList(routeCtx)],
  [/^#\/runs\/([^/]+)$/, (routeCtx, match) => runs.renderDetail(routeCtx, decodeURIComponent(match[1] ?? ''))],
  [/^#\/approvals$/, (routeCtx) => approvals.render(routeCtx)],
  [/^#\/im-bindings$/, (routeCtx) => imBindings.render(routeCtx)],
  [/^#\/workspaces$/, (routeCtx) => workspaces.render(routeCtx)],
  [/^#\/distribution$/, (routeCtx) => settings.renderDistribution(routeCtx)],
  [/^#\/branding$/, (routeCtx) => branding.render(routeCtx)],
]

const RETURN_HASH_KEY = 'dsmatrix-console-return-hash'
const AUTH_SYNC_KEY = 'dsmatrix-console-auth-sync'

function broadcastAuthInvalid(reason: string): void {
  try {
    localStorage.setItem(AUTH_SYNC_KEY, JSON.stringify({ reason, at: Date.now() }))
  } catch (_storageUnavailable) {
    // storage unavailable
  }
}

function rememberReturnHash(): void {
  if (!location.hash.startsWith('#/') || location.hash === '#/overview') return
  try {
    sessionStorage.setItem(RETURN_HASH_KEY, location.hash)
  } catch (_storageUnavailable) {
    // storage unavailable
  }
}

function readReturnHash(): string | null {
  try {
    return sessionStorage.getItem(RETURN_HASH_KEY)
  } catch (_storageUnavailable) {
    // storage unavailable
    return null
  }
}

function clearReturnHash(): void {
  try {
    sessionStorage.removeItem(RETURN_HASH_KEY)
  } catch (_storageUnavailable) {
    // storage unavailable
  }
}

function consumeReturnHash(): string {
  const saved = readReturnHash()
  clearReturnHash()
  return saved && saved.startsWith('#/') ? saved : ''
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (_malformedPayload) {
    // ignore malformed payload
    return null
  }
}

const SITE_URL = 'https://dsmatrix.app'
const REPO_URL = 'https://github.com/bruc3van/dsmatrix'
const DOCS_ENTERPRISE_URL = (): string => REPO_URL + '/blob/main/docs/enterprise' + (lang === 'zh' ? '.zh' : '') + '.md'
const LICENSE_URL = (): string => REPO_URL + '/blob/main/' + (lang === 'zh' ? 'LICENSE.zh.md' : 'LICENSE')

let routeAbortController: AbortController | null = null
let closeActiveShellMenu: ((restoreFocus?: boolean) => void) | null = null
let persistentShell: PersistentShell | null = null
const sessionDrafts = new Map<string, unknown>()

function clearSessionDrafts(): void {
  sessionDrafts.clear()
}

function navSignatureOf(user: ConsoleMe | null): string {
  const caps = capsOf(user)
  return [
    user?.role ?? '',
    user?.gateway ?? '',
    caps?.consoleScope ?? '',
    String(caps?.canManageSystem === true),
    String(caps?.canManageSecurity === true),
    String(caps?.canManageKbGlobal === true),
    String(caps?.canCreateKbSpace === true),
    String(caps?.canViewAudit !== false),
    String(user?.hasPassword === true),
    user?.serverVersion ?? '',
  ].join('|')
}

function renderSecurityBanner(user: ConsoleMe | null): HTMLDivElement | null {
  const health = user?.authHealth
  if (health?.devLoginEnabled !== true) return null
  const hasSso = (health.formalSsoCount ?? 0) > 0
  const hasPw = Boolean(health.passwordLoginMode && health.passwordLoginMode !== 'off')
  const hasMethod = hasSso || hasPw
  const hasVerifiedSsoAdmin = (health.verifiedSsoAdminCount ?? 0) > 0
  const hasUsableAdmin = (health.activeAdminCount ?? 0) > 0 && (hasVerifiedSsoAdmin || (hasPw && (health.passwordAdminCount ?? 0) > 0))
  const subText = (!hasMethod
    ? t('任何能访问服务端的人均可用成员邮箱免密登录。请先在「登录与通讯录」启用企业 SSO 或账号密码登录，再将 DSMATRIX_DEV_LOGIN 设为 0 并重启')
    : !hasUsableAdmin
      ? t('已开启正式登录方式，但尚无已验证可登录的正式管理员。请创建管理员、设置密码，或使用当前 SSO 完成一次成功登录验证，再将 DSMATRIX_DEV_LOGIN 设为 0 并重启')
      : t('正式登录方式与管理员账号已配置。请先用正式管理员账号验证登录无误，再将服务端环境变量 DSMATRIX_DEV_LOGIN 设为 0 并重启服务')) + t('；免密登录不计入正式登录方式，也不会绕过防锁死保护')
  const actionBtn = !makeRoleHelpers(user).canManageSecurity()
    ? null
    : !hasMethod
      ? h('a', { class: 'btn small', href: '#/identity' }, t('前往配置'))
      : !hasUsableAdmin
        ? h('a', { class: 'btn small', href: '#/members' }, t('前往成员管理'))
        : null
  return h('div', { class: 'security-banner', role: 'alert' },
    icon('alert'),
    h('div', { class: 'security-banner-text' },
      h('div', { class: 'security-banner-title' }, t('当前已开启免密评估登录（DSMATRIX_DEV_LOGIN=1）'), badge(t('高危模式'), 'bad')),
      h('div', { class: 'security-banner-sub' }, subText)),
    actionBtn)
}

function buildTopbarNav(crumbs: readonly ConsoleCrumb[], shownOrg: string): HTMLElement {
  const mobileTitle = crumbs[crumbs.length - 1]?.label || shownOrg
  return crumbs.length > 1
    ? h('nav', { class: 'crumbs', 'aria-label': t('页面路径') }, crumbs.flatMap((crumb, index) => [
      index > 0 && h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'),
      index < crumbs.length - 1 && crumb.href
        ? h('a', { href: crumb.href }, crumb.label)
        : h('span', { class: 'here', 'aria-current': 'page' }, crumb.label),
    ]))
    : h('span', { class: 'topbar-mobile-title' }, mobileTitle)
}

function mountPersistentShell(): void {
  if (!me) return
  const shownOrg = orgDisplayName(me.organization?.name ?? '')
  const menuHost = h('div')
  let closeMenu: (() => void) | null = null
  let triggerBtn: HTMLButtonElement | null = null
  const dismissMenu = (restoreFocus = false): void => {
    if (closeMenu) {
      closeMenu()
      closeMenu = null
    }
    if (closeActiveShellMenu === dismissMenu) closeActiveShellMenu = null
    menuHost.replaceChildren()
    triggerBtn?.setAttribute('aria-expanded', 'false')
    if (restoreFocus) triggerBtn?.focus()
  }
  const toggleMenu = (event: MouseEvent): void => {
    event.stopPropagation()
    if (!me) return
    if (menuHost.firstChild) {
      dismissMenu(false)
      return
    }
    closeActiveShellMenu?.(false)
    closeFloatingOverlays()
    const themeOptions: ReadonlyArray<readonly [ThemePreference, string]> = [
      ['system', t('自动')],
      ['light', t('浅色')],
      ['dark', t('深色')],
    ]
    const themeRow = h('div', { class: 'menu-theme-row' },
      h('span', { class: 'menu-theme-label' }, t('外观')),
      h('div', { class: 'segmented small', role: 'group', 'aria-label': t('外观模式') },
        themeOptions.map(([mode, label]) => {
          const active = readThemePreference() === mode
          return h('button', {
            type: 'button',
            class: active ? 'active' : null,
            'aria-pressed': active ? 'true' : 'false',
            onclick: (ev: MouseEvent) => {
              ev.stopPropagation()
              applyThemePreference(mode)
              const currentBtn = ev.currentTarget
              if (currentBtn instanceof HTMLButtonElement && currentBtn.parentElement) {
                for (const b of currentBtn.parentElement.querySelectorAll('button')) {
                  const isSelf = b === currentBtn
                  b.classList.toggle('active', isSelf)
                  b.setAttribute('aria-pressed', isSelf ? 'true' : 'false')
                }
              }
            },
          }, label)
        })))
    const menu = h('div', { class: 'menu', role: 'menu' },
      h('div', { class: 'menu-head' },
        h('div', { class: 'cell-title' }, displayName()),
        h('div', { class: 'cell-sub' }, ROLE_LABEL[me.role] ?? me.role),
        me.serverVersion && h('div', { class: 'cell-sub mono' }, 'Console v' + me.serverVersion)),
      themeRow,
      me.hasPassword === true && h('button', { role: 'menuitem', onclick: () => { dismissMenu(false); void changeOwnPasswordDialog() } }, icon('key'), t('修改密码')),
      h('a', { href: DOCS_ENTERPRISE_URL(), target: '_blank', rel: 'noreferrer', role: 'menuitem', onclick: () => dismissMenu(false) }, icon('book'), t('部署指南')),
      h('button', { role: 'menuitem', onclick: () => { dismissMenu(true); void aboutDialog() } }, icon('info'), t('关于 DSMatrix')),
      h('button', {
        role: 'menuitem',
        onclick: () => {
          void (async () => {
            try {
              clearReturnHash()
              await api('POST', '/admin/api/logout')
              broadcastAuthInvalid('logout')
              history.replaceState(null, '', location.pathname)
              location.reload()
            } catch (error) {
              toast(errorMessage(error), 'bad')
            }
          })()
        },
      }, icon('logout'), t('退出登录')))
    menuHost.replaceChildren(menu)
    triggerBtn?.setAttribute('aria-expanded', 'true')
    const onAway = (click: MouseEvent): void => {
      const target = click.target instanceof Node ? click.target : null
      if (!menu.contains(target) && !triggerBtn?.contains(target)) dismissMenu(false)
    }
    const onKey = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        dismissMenu(true)
        return
      }
      const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      if (items.length === 0) return
      const index = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1
      if (keyEvent.key === 'ArrowDown') {
        keyEvent.preventDefault()
        items[(index + 1) % items.length]?.focus()
      } else if (keyEvent.key === 'ArrowUp') {
        keyEvent.preventDefault()
        items[(index <= 0 ? items.length : index) - 1]?.focus()
      } else if (keyEvent.key === 'Home') {
        keyEvent.preventDefault()
        items[0]?.focus()
      } else if (keyEvent.key === 'End') {
        keyEvent.preventDefault()
        items[items.length - 1]?.focus()
      }
    }
    document.addEventListener('click', onAway)
    document.addEventListener('keydown', onKey)
    closeMenu = () => {
      document.removeEventListener('click', onAway)
      document.removeEventListener('keydown', onKey)
    }
    closeActiveShellMenu = dismissMenu
    if (event.detail === 0) menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }
  const avatarNode = h('span', { class: 'avatar' }, initials(displayName()))
  const nameNode = h('span', {}, displayName())
  triggerBtn = h('button', { class: 'menu-trigger', onclick: toggleMenu, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, avatarNode, nameNode)
  let shellNode: HTMLDivElement | null = null
  let navToggleBtn: HTMLButtonElement | null = null
  const setNavOpen = (open: boolean): void => {
    if (!shellNode) return
    shellNode.classList.toggle('nav-open', open)
    navToggleBtn?.setAttribute('aria-expanded', open ? 'true' : 'false')
  }
  navToggleBtn = h('button', {
    type: 'button',
    class: 'btn ghost icon-only nav-toggle',
    'aria-label': t('打开导航菜单'),
    'data-tooltip': t('打开导航菜单'),
    'aria-expanded': 'false',
    onclick: () => setNavOpen(!shellNode?.classList.contains('nav-open')),
  }, icon('menu'))

  const workspaceNameNode = h('div', { class: 'workspace-name' }, shownOrg)
  const workspaceLink = h('a', {
    class: 'workspace-head',
    href: capsOf(me)?.consoleScope === 'kb_manager' ? '#/knowledge' : '#/overview',
    'aria-label': shownOrg,
    'data-tooltip': shownOrg,
    onclick: () => setNavOpen(false),
  },
  h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' }),
  h('div', { class: 'workspace-meta' }, workspaceNameNode))

  const navEntries: NavEntryRef[] = []
  const navNode = h('nav', { class: 'nav', 'aria-label': t('主导航') }, visibleNav(me).map((group) => h('div', { class: 'nav-group' + (group.system ? ' nav-group-system' : '') },
    group.group && h('div', { class: 'nav-group-label' }, group.group),
    group.items.map((item) => {
      const countNode = item.count ? h('span', { class: 'count' }, item.count()) : null
      const initialWarn = item.warnCount ? Number(item.warnCount() ?? 0) : 0
      const warnNode = item.warnCount && initialWarn > 0 ? h('span', { class: 'badge warn plain nav-warn-count' }, String(initialWarn)) : null
      const link = h('a', { href: item.href, onclick: () => setNavOpen(false) },
        icon(item.icon),
        item.label,
        countNode,
        warnNode)
      navEntries.push({ item, link, countNode, warnNode })
      return link
    }))))

  const topbarNav = buildTopbarNav([], shownOrg)
  const mainNode = h('main', { class: 'content', tabindex: '-1' })

  shellNode = h('div', {
    class: 'shell',
    onkeydown: (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && shellNode?.classList.contains('nav-open')) setNavOpen(false)
    },
  },
  h('div', { class: 'sidebar-backdrop', onclick: () => setNavOpen(false) }),
  h('aside', { class: 'sidebar' },
    h('div', { class: 'sidebar-head-row' },
      workspaceLink,
      h('button', { type: 'button', class: 'btn ghost icon-only sidebar-close', 'aria-label': t('关闭导航菜单'), 'data-tooltip': t('关闭导航菜单'), onclick: () => setNavOpen(false) }, icon('x'))),
    navNode,
    h('footer', { class: 'sidebar-foot' },
      h('button', {
        type: 'button',
        class: 'sidebar-version',
        'data-tooltip': t('查看版本与关于信息'),
        onclick: () => { setNavOpen(false); void aboutDialog() },
      },
      h('span', { class: 'sidebar-version-brand' }, 'DSMatrix'),
      me?.serverVersion && h('span', { class: 'sidebar-version-tag mono' }, 'v' + me.serverVersion)),
      h('div', { class: 'sidebar-copyright' }, t('© 2026 DSMatrix 版权所有')))),
  h('header', { class: 'topbar' },
    navToggleBtn,
    topbarNav,
    h('div', { class: 'spacer' }),
    me?.role === 'auditor' && badge(t('只读 · 安全审计员'), 'plain'),
    me?.role === 'sysadmin' && badge(t('系统管理员'), 'accent plain'),
    me?.role === 'secadmin' && badge(t('安全保密管理员'), 'accent plain'),
    capsOf(me)?.consoleScope === 'kb_manager' && badge(t('知识库管理员'), 'plain'),
    languageSwitch(),
    triggerBtn,
    menuHost),
  mainNode)

  root.replaceChildren(shellNode)
  persistentShell = {
    node: shellNode,
    signature: navSignatureOf(me),
    setNavOpen,
    workspaceLink,
    workspaceNameNode,
    avatarNode,
    nameNode,
    navEntries,
    topbarNav,
    mainNode,
    lastCrumbs: [],
    lastContentNodes: [],
    lastAuthHealthKey: '',
    bannerNode: null,
  }
}

function updatePersistentShellActiveNav(hash: string): void {
  if (!persistentShell) return
  for (const entry of persistentShell.navEntries) {
    const prefixes = entry.item.match ?? [entry.item.href]
    const active = prefixes.some((prefix) => hash === prefix || hash.startsWith(prefix + '/'))
    entry.link.classList.toggle('active', active)
    if (active) entry.link.setAttribute('aria-current', 'page')
    else entry.link.removeAttribute('aria-current')
  }
}

function syncPersistentShellMeta(): void {
  if (!persistentShell || !me) return
  if (!persistentShell.node.isConnected || persistentShell.signature !== navSignatureOf(me)) {
    const prevCrumbs = persistentShell.lastCrumbs
    const prevContent = persistentShell.lastContentNodes
    mountPersistentShell()
    shell(prevCrumbs, prevContent)
    return
  }
  const shownOrg = orgDisplayName(me.organization?.name ?? '')
  if (persistentShell.workspaceNameNode.textContent !== shownOrg) {
    persistentShell.workspaceNameNode.textContent = shownOrg
    persistentShell.workspaceLink.setAttribute('aria-label', shownOrg)
    persistentShell.workspaceLink.setAttribute('data-tooltip', shownOrg)
  }
  const shownName = displayName()
  if (persistentShell.nameNode.textContent !== shownName) {
    persistentShell.nameNode.textContent = shownName
    persistentShell.avatarNode.textContent = initials(shownName)
  }
  for (const entry of persistentShell.navEntries) {
    if (entry.countNode && entry.item.count) {
      const nextCount = String(entry.item.count())
      if (entry.countNode.textContent !== nextCount) entry.countNode.textContent = nextCount
    }
    if (entry.item.warnCount) {
      const nextWarn = Number(entry.item.warnCount() ?? 0)
      if (nextWarn > 0) {
        if (!entry.warnNode) {
          entry.warnNode = h('span', { class: 'badge warn plain nav-warn-count' }, String(nextWarn))
          entry.link.append(entry.warnNode)
        } else if (entry.warnNode.textContent !== String(nextWarn)) {
          entry.warnNode.textContent = String(nextWarn)
        }
      } else if (entry.warnNode) {
        entry.warnNode.remove()
        entry.warnNode = null
      }
    }
  }
  const nextHealthKey = JSON.stringify(me.authHealth ?? null) + '|' + String(makeRoleHelpers(me).canManageSecurity())
  if (nextHealthKey !== persistentShell.lastAuthHealthKey) {
    persistentShell.lastAuthHealthKey = nextHealthKey
    const nextBanner = renderSecurityBanner(me)
    if (persistentShell.bannerNode) {
      if (nextBanner) {
        persistentShell.bannerNode.replaceWith(nextBanner)
        persistentShell.bannerNode = nextBanner
      } else {
        persistentShell.bannerNode.remove()
        persistentShell.bannerNode = null
      }
    } else if (nextBanner) {
      persistentShell.mainNode.prepend(nextBanner)
      persistentShell.bannerNode = nextBanner
    }
  }
}

function setMainBusy(isBusy: boolean): void {
  if (!persistentShell?.mainNode) return
  if (isBusy) {
    persistentShell.mainNode.setAttribute('aria-busy', 'true')
    persistentShell.mainNode.inert = true
  } else {
    persistentShell.mainNode.removeAttribute('aria-busy')
    persistentShell.mainNode.inert = false
  }
}

function flattenContentNodes(content: Child, out: Array<Node | string> = []): Array<Node | string> {
  if (Array.isArray(content)) {
    for (const item of content) flattenContentNodes(item, out)
    return out
  }
  if (content === null || content === undefined || content === false || content === true) return out
  out.push(content instanceof Node ? content : String(content))
  return out
}

function shell(crumbs: readonly ConsoleCrumb[], content: Child): void {
  if (!me) return
  hideTooltip()
  closeActiveShellMenu?.(false)
  persistentShell?.setNavOpen(false)
  const baseTitle = t('DSMatrix 控制台')
  const crumbTitles = crumbs.map((crumb) => crumb.label).filter(Boolean).reverse()
  document.title = crumbTitles.length > 0 ? crumbTitles.join(' · ') + ' · ' + baseTitle : baseTitle
  const hash = (location.hash || '#/overview').split('?')[0] ?? '#/overview'
  if (!persistentShell || !persistentShell.node.isConnected || persistentShell.signature !== navSignatureOf(me)) {
    mountPersistentShell()
  }
  if (!persistentShell) return
  const shownOrg = orgDisplayName(me.organization?.name ?? '')
  const nextTopbarNav = buildTopbarNav(crumbs, shownOrg)
  persistentShell.topbarNav.replaceWith(nextTopbarNav)
  persistentShell.topbarNav = nextTopbarNav
  updatePersistentShellActiveNav(hash)
  persistentShell.lastCrumbs = crumbs
  const contentList = flattenContentNodes(content)
  persistentShell.lastContentNodes = contentList
  persistentShell.lastAuthHealthKey = JSON.stringify(me.authHealth ?? null) + '|' + String(makeRoleHelpers(me).canManageSecurity())
  const banner = renderSecurityBanner(me)
  persistentShell.bannerNode = banner
  setMainBusy(false)
  const mountedNodes: Array<Node | string> = banner ? [banner, ...contentList] : contentList
  persistentShell.mainNode.replaceChildren(...mountedNodes)
  if (!document.activeElement || document.activeElement === document.body) {
    persistentShell.mainNode.focus({ preventScroll: true })
  }
  syncPersistentShellMeta()
}

/** The bootstrap session has no person behind it; name it in the console's language. */
function displayName(): string {
  if (!me) return ''
  return me.role === 'bootstrap' ? t('初始管理员') : (me.name ?? '')
}

function aboutDialog(): Promise<unknown> {
  return openDialog({
    title: t('关于 DSMatrix'),
    compact: true,
    build: (close) => ({
      body: [
        h('p', {}, t('基于 DeepSeek Harness 构建的企业与个人 AI 桌面工作台，支持企业账号接入、团队知识库、工具权限管理与本地办公处理，也可独立用于个人日常使用。')),
        h('div', { class: 'about-meta' },
          h('dl', { class: 'props' },
            h('dt', {}, t('服务端与控制台版本')),
            h('dd', { class: 'mono num' }, me?.serverVersion ? 'v' + me.serverVersion : '—'),
            me?.protocolVersion !== undefined && [
              h('dt', {}, t('客户端同步协议')),
              h('dd', { class: 'mono num' }, 'v' + String(me.protocolVersion)),
            ],
            h('dt', {}, t('开源协议')),
            h('dd', {}, h('a', { href: LICENSE_URL(), target: '_blank', rel: 'noreferrer' }, t('DSMatrix 开源许可证（修改版 Apache-2.0）'))),
            h('dt', {}, t('版权所有')),
            h('dd', {}, t('© 2026 DSMatrix 版权所有')))),
      ],
      actions: [
        h('a', { class: 'btn', href: SITE_URL, target: '_blank', rel: 'noreferrer' }, t('官方网站')),
        h('a', { class: 'btn', href: REPO_URL, target: '_blank', rel: 'noreferrer' }, t('查看 GitHub 仓库')),
        button(t('关闭'), { kind: 'primary', autofocus: true, onclick: () => close() }),
      ],
    }),
  })
}

function changeOwnPasswordDialog(): Promise<boolean | undefined> {
  const currentError = h('div', { class: 'error', role: 'alert' })
  const newError = h('div', { class: 'error', role: 'alert' })
  const confirmError = h('div', { class: 'error', role: 'alert' })
  const currentInput = h('input', { type: 'password', autocomplete: 'current-password', oninput: () => setFieldError(currentInput, currentError, '') })
  const newInput = h('input', { type: 'password', autocomplete: 'new-password', oninput: () => setFieldError(newInput, newError, '') })
  const confirmInput = h('input', { type: 'password', autocomplete: 'new-password', oninput: () => setFieldError(confirmInput, confirmError, '') })
  return openDialog<boolean>({
    title: t('修改密码'),
    isDirty: () => currentInput.value !== '' || newInput.value !== '' || confirmInput.value !== '',
    build: (close) => {
      const save = button(t('保存'), {
        kind: 'primary',
        onclick: () => {
          void (async () => {
            let firstInvalid: HTMLInputElement | null = null
            if (setFieldError(currentInput, currentError, currentInput.value === '' ? t('请输入当前密码') : '')) firstInvalid ??= currentInput
            const next = newInput.value
            const weak = next.length < 8 || next.length > 128 || !/[A-Za-z]/.test(next) || !/[0-9]/.test(next)
            if (setFieldError(newInput, newError, weak ? t('密码须为 8–128 位，且同时包含英文字母与数字') : '')) firstInvalid ??= newInput
            if (setFieldError(confirmInput, confirmError, confirmInput.value !== next ? t('两次输入的新密码不一致') : '')) firstInvalid ??= confirmInput
            if (firstInvalid) {
              firstInvalid.focus()
              return
            }
            save.disabled = true
            save.classList.add('busy')
            try {
              await api('POST', '/admin/api/me/password', { currentPassword: currentInput.value, newPassword: next })
              toast(t('密码已更新'))
              close(true)
            } catch (error) {
              if (isApiError(error) && error.code === 'invalid_current_password') {
                setFieldError(currentInput, currentError, error.message)
                currentInput.focus()
              } else {
                setFieldError(newInput, newError, errorMessage(error))
                newInput.focus()
              }
            } finally {
              save.disabled = false
              save.classList.remove('busy')
            }
          })()
        },
      })
      return {
        body: [
          field(t('当前密码'), currentInput, null, currentError),
          field(t('新密码'), newInput, t('密码须为 8–128 位，且同时包含英文字母与数字'), newError),
          field(t('确认新密码'), confirmInput, null, confirmError),
        ],
        actions: [button(t('取消'), { onclick: () => close() }), save],
      }
    },
  })
}

/** 中文 / English, remembered in this browser. Unsaved edits are guarded like any navigation. */
function languageSwitch(): HTMLDivElement {
  const langs: ReadonlyArray<readonly ['zh' | 'en', string]> = [['zh', '中文'], ['en', 'EN']]
  return h('div', { class: 'lang-switch', role: 'group', 'aria-label': 'Language' },
    langs.map(([code, label]) => h('button', {
      type: 'button',
      class: code === lang ? 'active' : null,
      'aria-pressed': code === lang ? 'true' : 'false',
      lang: code === 'zh' ? 'zh-CN' : 'en',
      onclick: () => {
        void (async () => {
          if (code === lang) return
          if (dirty && !await confirmAction({ title: t('离开当前页面？'), text: t('未保存的修改将会丢失'), confirmLabel: t('离开') })) return
          dirty = false
          setLang(code)
        })()
      },
    }, label)))
}

function capsOf(user: ConsoleMe | null): ConsoleCapabilities | null {
  return user?.capabilities ?? null
}

function visibleNav(user: ConsoleMe | null): NavGroup[] {
  const caps = capsOf(user)
  if (caps?.consoleScope === 'kb_manager') {
    return [{ group: t('工作区'), items: [{ href: '#/knowledge', label: t('知识库'), icon: 'folder', warnCount: () => counts.kbPendingSubmissions }] }]
  }
  return NAV.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.href !== '#/audit' || caps?.canViewAudit !== false),
  })).filter((group) => group.items.length > 0)
}

function makeRoleHelpers(user: ConsoleMe | null): RoleHelpers {
  const caps = capsOf(user)
  const fallbackWrite = user?.role === 'admin' || user?.role === 'bootstrap'
  return {
    canWrite: () => (caps ? caps.canManageSystem === true : fallbackWrite),
    canManageSystem: () => (caps ? caps.canManageSystem === true : fallbackWrite),
    canManageSecurity: () => (caps ? caps.canManageSecurity === true : fallbackWrite),
    canManageKbGlobal: () => (caps ? caps.canManageKbGlobal === true : fallbackWrite),
    canCreateKbSpace: () => (caps ? caps.canCreateKbSpace === true : fallbackWrite),
    canViewAudit: () => (caps ? caps.canViewAudit !== false : true),
    isKbManagerOnly: () => caps?.consoleScope === 'kb_manager',
  }
}

/** What every page receives (shared base methods). */
const baseCtx = {
  canWrite: (): boolean => makeRoleHelpers(me).canWrite(),
  canManageSystem: (): boolean => makeRoleHelpers(me).canManageSystem(),
  canManageSecurity: (): boolean => makeRoleHelpers(me).canManageSecurity(),
  canManageKbGlobal: (): boolean => makeRoleHelpers(me).canManageKbGlobal(),
  canCreateKbSpace: (): boolean => makeRoleHelpers(me).canCreateKbSpace(),
  canViewAudit: (): boolean => makeRoleHelpers(me).canViewAudit(),
  isKbManagerOnly: (): boolean => makeRoleHelpers(me).isKbManagerOnly(),
  editOrganization: (): void => { location.hash = '#/branding' },
  changeOwnPassword: (): void => { void changeOwnPasswordDialog() },
  getSessionDraft: <T = unknown>(key: string): T | null => (sessionDrafts.has(key) ? (sessionDrafts.get(key) as T) : null),
  setSessionDraft: (key: string, value: unknown): void => {
    if (value === null || value === undefined) sessionDrafts.delete(key)
    else sessionDrafts.set(key, value)
  },
  async signOut(nextHref = location.pathname): Promise<void> {
    clearReturnHash()
    clearSessionDrafts()
    await api('POST', '/admin/api/logout')
    broadcastAuthInvalid('logout')
    if (nextHref === location.pathname) {
      history.replaceState(null, '', location.pathname)
      location.reload()
    } else {
      location.assign(nextHref)
    }
  },
  handleSelfPasswordReset(): void {
    me = null
    persistentShell = null
    dirty = false
    dirtyScope = ''
    clearSessionDrafts()
    routeVersion += 1
    routeAbortController?.abort()
    routeAbortController = null
    closeActiveShellMenu?.(false)
    closeFloatingOverlays()
    clearReturnHash()
    broadcastAuthInvalid('password_changed')
    toast(t('密码已设置，请使用新密码重新登录'))
    void login()
  },
}

interface RouteOptions {
  refreshNav?: boolean
  skipBgNav?: boolean
}

async function route(options: RouteOptions = {}): Promise<void> {
  const version = ++routeVersion
  routeAbortController?.abort()
  const controller = new AbortController()
  routeAbortController = controller
  hideTooltip()
  closeActiveShellMenu?.(false)
  persistentShell?.setNavOpen(false)
  closeFloatingOverlays()
  const bareHash = location.hash.split('?')[0] ?? ''
  if (bareHash === '#/gateway') {
    lastHash = '#/models?section=gateway'
    history.replaceState(null, '', lastHash)
  } else if (bareHash === '#/departments') {
    lastHash = '#/members'
    history.replaceState(null, '', lastHash)
  } else if (bareHash === '#/capabilities' || bareHash === '#/extensions') {
    lastHash = '#/skills'
    history.replaceState(null, '', lastHash)
  }
  const [rawHash, query = ''] = (location.hash || '#/overview').split('?')
  const hash = rawHash ?? '#/overview'
  let currentHash = location.hash
  const isCurrent = (): boolean => version === routeVersion && location.hash === currentHash
  for (const [pattern, handler] of ROUTES) {
    const match = pattern.exec(hash)
    if (match === null) continue
    try {
      const skipBgNav = options.skipBgNav === true
      const needSyncNav = options.refreshNav === true || me === null || persistentShell === null || !persistentShell.node.isConnected
      if (persistentShell?.node?.isConnected) setMainBusy(true)
      if (needSyncNav) {
        const navigation = await api<NavigationResponse>('GET', '/admin/api/navigation', undefined, { signal: controller.signal })
        if (!isCurrent()) return
        me = navigation.me
        counts = navigation.counts
      } else {
        // Keep shell mounted and update sidebar active state immediately; diff navigation badges in background.
        updatePersistentShellActiveNav(hash)
        if (!skipBgNav) {
          void api<NavigationResponse>('GET', '/admin/api/navigation', undefined, { signal: controller.signal }).then((navigation) => {
            if (!isCurrent()) return
            const prevSig = navSignatureOf(me)
            me = navigation.me
            counts = navigation.counts
            const nextHelpers = makeRoleHelpers(me)
            if (nextHelpers.isKbManagerOnly() && !hash.startsWith('#/knowledge')) {
              controller.abort()
              routeVersion += 1
              dirty = false
              dirtyScope = ''
              clearSessionDrafts()
              closeAllDialogs()
              setMainBusy(false)
              lastHash = '#/knowledge'
              location.replace('#/knowledge')
              return
            }
            if (hash === '#/audit' && !nextHelpers.canViewAudit()) {
              controller.abort()
              routeVersion += 1
              closeAllDialogs()
              shell([{ label: t('审计日志') }], callout('warn', t('当前角色无权查看审计日志。三员分立模式下仅安全审计员可访问审计日志')))
              return
            }
            syncPersistentShellMeta()
            if (prevSig !== navSignatureOf(me)) {
              if (!dirty && !hasOpenDialog()) {
                void route({ refreshNav: false, skipBgNav: true })
              } else {
                toast(t('账户权限或服务端状态已变化，保存或关闭弹窗后刷新页面生效'), 'warn')
              }
            }
          }).catch(() => undefined)
        }
      }
      if (!me) return
      const helpers = makeRoleHelpers(me)
      if (helpers.isKbManagerOnly() && !hash.startsWith('#/knowledge')) {
        lastHash = '#/knowledge'
        location.replace('#/knowledge')
        return
      }
      if (hash === '#/audit' && !helpers.canViewAudit()) {
        shell([{ label: t('审计日志') }], callout('warn', t('当前角色无权查看审计日志。三员分立模式下仅安全审计员可访问审计日志')))
        return
      }
      const routeCtx: ConsoleContext = {
        ...baseCtx,
        ...helpers,
        me,
        counts,
        query: new URLSearchParams(query),
        signal: controller.signal,
        isCurrent,
        replaceHash: (nextHash: string) => {
          if (!isCurrent()) return
          history.replaceState(null, '', nextHash)
          currentHash = location.hash
          lastHash = location.hash
          const nextQuery = location.hash.split('?')[1] ?? ''
          routeCtx.query = new URLSearchParams(nextQuery)
        },
        render: (crumbs, content) => { if (isCurrent()) shell(crumbs, content) },
        setCrumbs: (crumbs) => {
          if (!isCurrent() || !persistentShell || !me) return
          const shownOrg = orgDisplayName(me.organization?.name ?? '')
          const nextTopbarNav = buildTopbarNav(crumbs, shownOrg)
          persistentShell.topbarNav.replaceWith(nextTopbarNav)
          persistentShell.topbarNav = nextTopbarNav
          persistentShell.lastCrumbs = crumbs
          const baseTitle = t('DSMatrix 控制台')
          const crumbTitles = crumbs.map((crumb) => crumb.label).filter(Boolean).reverse()
          document.title = crumbTitles.length > 0 ? crumbTitles.join(' · ') + ' · ' + baseTitle : baseTitle
        },
        setDirty: (value, scope = '') => { if (isCurrent()) { dirty = value; dirtyScope = scope } },
        refresh: () => (isCurrent() ? route({ refreshNav: true }) : Promise.resolve()),
      }
      await handler(routeCtx, match)
    } catch (error) {
      if (!isCurrent() || isAbortError(error) || (isApiError(error) && error.status === 401)) return
      shell([{ label: t('出错了') }], h('div', { class: 'callout bad' }, icon('alert'), h('div', {}, errorMessage(error))))
    } finally {
      if (version === routeVersion) setMainBusy(false)
    }
    return
  }
  location.replace('#/overview')
}

let leaveConfirmOpen = false
window.addEventListener('hashchange', () => {
  if (me === null) {
    rememberReturnHash()
    return
  }
  const nextHash = location.hash
  const staying = sameDirtyScope(dirtyScope, nextHash)
  const proceed = (): void => {
    hideTooltip()
    closeActiveShellMenu?.(false)
    closeFloatingOverlays()
    closeAllDialogs()
    const samePage = nextHash.split('/').slice(0, 3).join('/') === lastHash.split('/').slice(0, 3).join('/')
    if (!staying) {
      dirty = false
      dirtyScope = ''
    }
    lastHash = nextHash
    if (!samePage) window.scrollTo(0, 0)
    void route()
  }
  if (dirty && !staying) {
    history.replaceState(null, '', lastHash)
    if (leaveConfirmOpen) return
    leaveConfirmOpen = true
    void confirmAction({ title: t('离开当前页面？'), text: t('未保存的修改将会丢失'), confirmLabel: t('离开'), keepOnRoute: true }).then((confirmed) => {
      leaveConfirmOpen = false
      if (!confirmed) return
      history.replaceState(null, '', nextHash)
      proceed()
    })
    return
  }
  proceed()
})
window.addEventListener('beforeunload', (event) => { if (dirty) event.preventDefault() })

async function fetchBootstrapInfo(): Promise<ConsoleBootstrapInfo | null> {
  try {
    return await api<ConsoleBootstrapInfo>('GET', '/admin/api/bootstrap')
  } catch (_bootstrapUnavailable) {
    // older server without bootstrap endpoint
    return null
  }
}

async function login(prefetchedInfo?: ConsoleBootstrapInfo | null): Promise<void> {
  persistentShell = null
  dirty = false
  dirtyScope = ''
  clearSessionDrafts()
  document.title = t('DSMatrix 控制台')
  hideTooltip()
  closeActiveShellMenu?.(false)
  closeFloatingOverlays()
  closeAllDialogs({ includeLeaveGuard: true })
  rememberReturnHash()
  // Synchronously unmount any stale persistent shell before awaiting bootstrap so
  // expired-session DOM controls cannot be clicked while `me` is null.
  root.replaceChildren(h('div', { class: 'center' }, h('span', { class: 'spinner', role: 'status', 'aria-label': t('正在加载') })))
  // Ask the server for first-run setup state and configured sign-in methods
  // (never the token). An older server without the endpoint answers 404.
  const info = prefetchedInfo ?? await fetchBootstrapInfo()
  const setupOpen = info?.open === true
  const hasAdmin = info?.hasAdmin ?? !setupOpen
  const needsInitialSetup = setupOpen && !hasAdmin
  const missingBootstrap = !setupOpen && info?.hasAdmin === false
  const orgName = info?.organization?.name ? orgDisplayName(info.organization.name) : ''
  const methods = Array.isArray(info?.signIn) ? info.signIn : []
  const ssoMethods = methods.filter((method) => method.id !== 'dev' && method.id !== 'password')
  const hasPasswordLogin = methods.some((method) => method.id === 'password')
  const passwordLoginMode = info?.passwordLoginMode ?? (hasPasswordLogin ? 'all' : 'off')
  const hasDevLogin = info?.devLogin === true || methods.some((method) => method.id === 'dev')

  const buildPasswordForm = (primary: boolean): { node: HTMLDivElement; input: HTMLInputElement } => {
    const host = h('div', { class: 'login-inline-form' })
    const renderLoginForm = (): HTMLInputElement => {
      const formError = h('div', { class: 'error', role: 'alert' })
      const emailInput = h('input', {
        id: 'login-email', type: 'email', autocomplete: 'email', placeholder: 'admin@example.com',
        oninput: () => setFieldError(emailInput, formError, ''),
      })
      const pwInput = h('input', {
        id: 'login-password', type: 'password', autocomplete: 'current-password', placeholder: t('请输入登录密码'),
        oninput: () => setFieldError(pwInput, formError, ''),
      })
      const submitBtn = button(t('登录'), { type: 'submit', kind: primary ? 'primary wide' : 'wide' })
      const submit = (event: SubmitEvent): void => {
        event.preventDefault()
        void (async () => {
          const email = emailInput.value.trim()
          const password = pwInput.value
          if (email === '' || password === '') {
            const targetInput = email === '' ? emailInput : pwInput
            setFieldError(targetInput, formError, t('请输入邮箱和密码'))
            targetInput.focus()
            return
          }
          setFieldError(pwInput, formError, '')
          submitBtn.disabled = true
          submitBtn.classList.add('busy')
          try {
            const result = await api<PasswordLoginResponse>('POST', '/admin/api/login/password', { email, password })
            if (result?.status === 'must_change_password' && result.flowId) {
              renderChangeForm(result.flowId, result.email ?? email)
              return
            }
            location.reload()
          } catch (failure) {
            const msg = isApiError(failure) && failure.code === 'account_locked'
              ? tf('连续输错密码次数过多，账号已暂时锁定（约 {m} 分钟后解锁，或联系管理员解锁）', { m: failure.lockedMinutes ?? 15 })
              : errorMessage(failure)
            setFieldError(pwInput, formError, msg)
            pwInput.focus()
          } finally {
            submitBtn.disabled = false
            submitBtn.classList.remove('busy')
          }
        })()
      }
      host.replaceChildren(h('form', { onsubmit: submit },
        h('div', { class: 'field' }, h('label', { for: 'login-email' }, t('邮箱')), emailInput),
        h('div', { class: 'field' }, h('label', { for: 'login-password' }, t('密码')), passwordInputWrap(pwInput), formError),
        submitBtn))
      return emailInput
    }
    const renderChangeForm = (flowId: string, email: string): void => {
      const formError = h('div', { class: 'error', role: 'alert' })
      const newInput = h('input', {
        id: 'login-new-password', type: 'password', autocomplete: 'new-password',
        placeholder: t('新密码（至少 8 位，含字母和数字）'),
        oninput: () => setFieldError(newInput, formError, ''),
      })
      const confirmInput = h('input', {
        id: 'login-confirm-password', type: 'password', autocomplete: 'new-password',
        placeholder: t('再次输入新密码'),
        oninput: () => setFieldError(confirmInput, formError, ''),
      })
      const submitBtn = button(t('保存并继续登录'), { type: 'submit', kind: 'primary wide' })
      const submit = (event: SubmitEvent): void => {
        event.preventDefault()
        void (async () => {
          const next = newInput.value
          const confirm = confirmInput.value
          const weak = next.length < 8 || next.length > 128 || !/[A-Za-z]/.test(next) || !/[0-9]/.test(next)
          if (weak) {
            setFieldError(newInput, formError, t('密码须为 8–128 位，且同时包含英文字母与数字'))
            newInput.focus()
            return
          }
          if (confirm !== next) {
            setFieldError(confirmInput, formError, t('两次输入的新密码不一致'))
            confirmInput.focus()
            return
          }
          setFieldError(confirmInput, formError, '')
          submitBtn.disabled = true
          submitBtn.classList.add('busy')
          try {
            await api('POST', '/admin/api/login/password/change', { flowId, newPassword: next, confirmPassword: confirm })
            location.reload()
          } catch (failure) {
            setFieldError(newInput, formError, errorMessage(failure))
            newInput.focus()
          } finally {
            submitBtn.disabled = false
            submitBtn.classList.remove('busy')
          }
        })()
      }
      host.replaceChildren(h('form', { onsubmit: submit },
        callout('info', tf('首次使用密码登录须设置新密码（{email}）', { email })),
        h('div', { class: 'field' }, h('label', { for: 'login-new-password' }, t('新密码')), passwordInputWrap(newInput)),
        h('div', { class: 'field' }, h('label', { for: 'login-confirm-password' }, t('确认新密码')), passwordInputWrap(confirmInput), formError),
        submitBtn,
        button(t('返回登录'), { kind: 'ghost wide', onclick: () => { const input = renderLoginForm(); input.focus() } })))
      newInput.focus()
    }
    const emailInput = renderLoginForm()
    return { node: host, input: emailInput }
  }

  const buildDevForm = (primary: boolean): { input: HTMLInputElement; node: HTMLFormElement } => {
    const formError = h('div', { class: 'error', role: 'alert' })
    const emailInput = h('input', {
      id: 'login-dev-email', type: 'email', autocomplete: 'email', placeholder: 'admin@example.com',
      oninput: () => setFieldError(emailInput, formError, ''),
    })
    const submitBtn = button(t('使用评估邮箱登录'), { type: 'submit', kind: primary ? 'primary wide' : 'wide' })
    const submit = (event: SubmitEvent): void => {
      event.preventDefault()
      void (async () => {
        const email = emailInput.value.trim()
        if (email === '') {
          setFieldError(emailInput, formError, t('请输入邮箱'))
          emailInput.focus()
          return
        }
        setFieldError(emailInput, formError, '')
        submitBtn.disabled = true
        submitBtn.classList.add('busy')
        try {
          await api('POST', '/admin/api/login/dev', { email })
          location.reload()
        } catch (failure) {
          setFieldError(emailInput, formError, errorMessage(failure))
          emailInput.focus()
        } finally {
          submitBtn.disabled = false
          submitBtn.classList.remove('busy')
        }
      })()
    }
    return {
      input: emailInput,
      node: h('form', { class: 'login-inline-form', onsubmit: submit },
        h('div', { class: 'field' },
          h('label', { for: 'login-dev-email' }, t('评估邮箱'), ' ', badge(t('仅限试用'), 'warn plain')),
          emailInput,
          h('div', { class: 'help' }, t('由 DSMATRIX_DEV_LOGIN=1 控制，正式使用前请启用正式登录方式并将其设为 0 后重启')),
          formError),
        submitBtn),
    }
  }

  const buildSignInMethods = (primary: boolean): { node: HTMLDivElement; input: HTMLInputElement | null } => {
    const host = h('div', { class: 'login-methods' })
    const items: HTMLElement[] = []
    let firstInput: HTMLInputElement | null = null
    for (const method of ssoMethods) {
      const name = method.labels?.[lang] ?? method.label
      items.push(h('a', {
        class: 'btn wide' + (primary ? ' primary' : ''),
        href: '/admin/login?idp=' + encodeURIComponent(method.id),
      }, tf('使用{name}登录', { name })))
    }
    const altViews: Array<{ id: string; label: string; node: HTMLElement; focus: () => void }> = []
    if (hasPasswordLogin) {
      if (ssoMethods.length > 0 && passwordLoginMode === 'admins_only') {
        altViews.push({
          id: 'password',
          label: t('管理员 / 审计员应急密码登录'),
          node: buildPasswordForm(true).node,
          focus: () => host.querySelector<HTMLInputElement>('input[type="email"]')?.focus(),
        })
      } else {
        const pwPrimary = primary && ssoMethods.length === 0
        const pw = buildPasswordForm(pwPrimary)
        if (ssoMethods.length > 0) items.push(h('div', { class: 'login-or' }, t('或')))
        items.push(pw.node)
        if (pwPrimary) firstInput ??= pw.input
      }
    }
    if (hasDevLogin) {
      if (ssoMethods.length > 0 || hasPasswordLogin) {
        altViews.push({
          id: 'dev',
          label: t('评估邮箱登录（仅限试用）'),
          node: buildDevForm(true).node,
          focus: () => host.querySelector<HTMLInputElement>('input[type="email"]')?.focus(),
        })
      } else {
        const devPrimary = primary && ssoMethods.length === 0 && !hasPasswordLogin
        const dev = buildDevForm(devPrimary)
        items.push(dev.node)
        items.push(h('div', { class: 'login-note' }, t('尚未启用正式登录方式。登录后可在「成员与组织 → 登录与通讯录」中接入企业 SSO 或启用账号密码登录')))
        if (devPrimary) firstInput ??= dev.input
      }
    } else if (info === null) {
      items.push(h('a', { class: 'btn wide' + (primary ? ' primary' : ''), href: '/admin/login' }, t('使用企业账号登录')))
    } else if (ssoMethods.length === 0 && !hasPasswordLogin) {
      items.push(h('div', { class: 'login-note' }, t('尚未配置正式登录方式。完成初始化后，可在「成员与组织 → 登录与通讯录」中接入企业 SSO（飞书、钉钉、企业微信、OIDC）或启用账号密码登录')))
    }

    const renderPrimary = (): void => {
      const children: HTMLElement[] = [...items]
      if (altViews.length > 0) {
        children.push(h('div', { class: 'login-alt-list' }, altViews.map((view) => h('button', {
          type: 'button',
          class: 'login-alt-btn',
          'data-alt-id': view.id,
          onclick: () => {
            host.replaceChildren(
              h('div', { class: 'login-alt-head' },
                h('span', { class: 'login-alt-title' }, view.label),
                button(t('返回'), {
                  kind: 'ghost small',
                  onclick: () => {
                    renderPrimary()
                    const trigger = host.querySelector<HTMLElement>('.login-alt-btn[data-alt-id="' + view.id + '"]')
                    ;(trigger ?? firstInput ?? host.querySelector<HTMLElement>('a, button, input'))?.focus()
                  },
                })),
              view.node,
            )
            view.focus()
          },
        }, view.label, icon('chevron')))))
      }
      host.replaceChildren(...children)
    }

    renderPrimary()
    return { node: host, input: firstInput }
  }

  const buildTokenForm = (primary: boolean): { input: HTMLInputElement; node: HTMLFormElement } => {
    const error = h('div', { class: 'error', role: 'alert' })
    const token = h('input', {
      type: 'password', autocomplete: 'off', id: 'bootstrap-token',
      placeholder: t('粘贴部署时配置的初始令牌'),
      oninput: () => { setFieldError(token, error, '') },
    })
    const submitBtn = button(primary ? t('登录并开始初始化') : t('使用令牌登录'), { type: 'submit', kind: primary ? 'primary wide' : 'wide' })
    const submit = (event: SubmitEvent): void => {
      event.preventDefault()
      void (async () => {
        const value = token.value.trim()
        if (value === '') {
          setFieldError(token, error, t('请输入初始管理员令牌'))
          token.focus()
          return
        }
        setFieldError(token, error, '')
        submitBtn.disabled = true
        submitBtn.classList.add('busy')
        try {
          await api('POST', '/admin/api/session', { token: value })
          location.reload()
        } catch (failure) {
          setFieldError(token, error, isApiError(failure) && failure.code === 'bootstrap_closed'
            ? t('已有管理员使用企业账号登录，初始令牌已失效，请改用企业账号登录')
            : isApiError(failure) && failure.status === 401
              ? t('初始令牌不正确，请核对服务端环境变量 DSMATRIX_BOOTSTRAP_TOKEN')
              : errorMessage(failure))
          token.focus()
        } finally {
          submitBtn.disabled = false
          submitBtn.classList.remove('busy')
        }
      })()
    }
    const help = h('span', {},
      primary
        ? t('取自服务端环境变量 DSMATRIX_BOOTSTRAP_TOKEN，正式管理员首次登录后自动失效')
        : t('取自服务端环境变量 DSMATRIX_BOOTSTRAP_TOKEN'),
      ' ',
      h('a', { href: DOCS_ENTERPRISE_URL(), target: '_blank', rel: 'noreferrer' }, t('如何获取 ↗')))
    return {
      input: token,
      node: h('form', { class: 'login-inline-form', onsubmit: submit },
        h('div', { class: 'field' }, h('label', { for: 'bootstrap-token' }, t('初始管理员令牌')), passwordInputWrap(token),
          h('div', { class: 'help' }, help), error),
        submitBtn),
    }
  }

  const subtitle = needsInitialSetup
    ? t('使用初始令牌完成控制台初始化')
    : t('管理员与审计员登录')
  const heading = needsInitialSetup ? t('初始化控制台') : t('登录控制台')
  const subline = needsInitialSetup
    ? subtitle
    : (orgName ? orgName + ' · ' + subtitle : subtitle)

  const statusBadges: Child[] = []
  if (needsInitialSetup) statusBadges.push(badge(t('首次初始化'), 'plain'))
  if (hasDevLogin) statusBadges.push(badge(t('评估模式'), 'warn plain'))

  const body: Child[] = []
  let focusTarget: HTMLInputElement | null = null
  if (missingBootstrap) {
    body.push(callout('warn', t('当前没有活跃管理员。首次部署请配置 DSMATRIX_BOOTSTRAP_TOKEN。已完成初始化的组织请由服务端运维人员恢复管理权限。')))
  }

  if (setupOpen) {
    const modeHost = h('div', { id: 'login-tabpanel', class: 'login-mode-body', role: 'tabpanel' })
    type LoginMode = 'token' | 'account'
    const initialMode: LoginMode = needsInitialSetup ? 'token' : 'account'
    let activeMode: LoginMode = initialMode
    const tabOrder: ReadonlyArray<readonly [LoginMode, string]> = needsInitialSetup
      ? [['token', t('初始令牌')], ['account', t('账号登录')]]
      : [['account', t('账号登录')], ['token', t('初始令牌')]]
    const tabButtons = new Map<LoginMode, HTMLButtonElement>()

    const renderMode = (mode: LoginMode, shouldFocus: boolean): HTMLInputElement | null => {
      activeMode = mode
      modeHost.setAttribute('aria-labelledby', 'login-tab-' + mode)
      for (const [id, btn] of tabButtons) {
        const selected = id === mode
        btn.classList.toggle('active', selected)
        btn.setAttribute('aria-selected', selected ? 'true' : 'false')
        btn.tabIndex = selected ? 0 : -1
      }
      if (mode === 'token') {
        const form = buildTokenForm(needsInitialSetup)
        const nodes: HTMLElement[] = [form.node]
        if (!needsInitialSetup) {
          nodes.push(h('p', { class: 'login-hint' }, t('管理员首次通过正式方式登录后，初始令牌将自动失效')))
        }
        modeHost.replaceChildren(...nodes)
        if (shouldFocus) form.input.focus()
        return form.input
      }
      const methodsView = buildSignInMethods(!missingBootstrap)
      modeHost.replaceChildren(methodsView.node)
      if (shouldFocus) methodsView.input?.focus()
      return methodsView.input
    }

    const tabList = h('div', {
      class: 'login-tabs',
      role: 'tablist',
      'aria-label': t('登录方式'),
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const ids = tabOrder.map(([id]) => id)
        const step = event.key === 'ArrowLeft' ? -1 : 1
        const nextId = ids[(ids.indexOf(activeMode) + step + ids.length) % ids.length]
        if (!nextId) return
        renderMode(nextId, false)
        tabButtons.get(nextId)?.focus()
      },
    }, tabOrder.map(([id, label]) => {
      const btn = h('button', {
        type: 'button',
        id: 'login-tab-' + id,
        role: 'tab',
        'aria-controls': 'login-tabpanel',
        class: id === activeMode ? 'active' : null,
        'aria-selected': id === activeMode ? 'true' : 'false',
        tabindex: id === activeMode ? '0' : '-1',
        onclick: () => { if (activeMode !== id) renderMode(id, true) },
      }, label)
      tabButtons.set(id, btn)
      return btn
    }))

    focusTarget = renderMode(initialMode, false)
    body.push(tabList, modeHost)
  } else {
    const methodsView = buildSignInMethods(!missingBootstrap)
    focusTarget = methodsView.input
    body.push(methodsView.node)
  }

  const pillars: ReadonlyArray<readonly [string, string, string]> = [
    ['layers', t('场景包与能力分发'), t('统一配置模型、插件、Skill 与 MCP 工具')],
    ['folder', t('企业知识库协同'), t('目录级权限管理、安全预览与客户端自动同步')],
    ['shield', t('安全防护与审计'), t('云端密钥托管、工具权限防护与安全审计')],
  ]

  const stage = h('aside', { class: 'login-stage' },
    h('div', { class: 'login-brand' },
      h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' }),
      h('span', { class: 'login-brand-name' }, 'DSMatrix'),
      h('span', { class: 'login-brand-pill num' }, info?.serverVersion ? 'Console v' + info.serverVersion : 'Console')),
    h('div', { class: 'login-stage-body' },
      h('div', { class: 'login-stage-title' }, orgName || t('DSMatrix 控制台')),
      h('p', { class: 'login-stage-desc' }, t('企业级 AI 智能体与私有化管理平台')),
      h('ul', { class: 'login-pillars' },
        pillars.map(([iconName, title, desc]) => h('li', { class: 'login-pillar' },
          h('span', { class: 'login-pillar-icon' }, icon(iconName)),
          h('div', { class: 'login-pillar-text' },
            h('div', { class: 'login-pillar-title' }, title),
            h('div', { class: 'login-pillar-desc' }, desc)))))),
    h('div', { class: 'login-stage-foot' },
      h('span', {}, t('© 2026 DSMatrix 版权所有') + ' · DSMatrix License'),
      h('a', { href: DOCS_ENTERPRISE_URL(), target: '_blank', rel: 'noreferrer' }, t('部署指南'))))

  const mainPane = h('section', { class: 'login-main' },
    h('div', { class: 'login-topbar' },
      h('div', { class: 'login-mobile-brand' },
        h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' }),
        h('span', { class: 'login-mobile-brand-name' }, orgName || t('DSMatrix 控制台'))),
      languageSwitch()),
    h('div', { class: 'login-panel' },
      h('div', { class: 'login-header' },
        statusBadges.length > 0 && h('div', { class: 'login-status-row' }, statusBadges),
        h('h1', {}, heading),
        h('p', { class: 'login-sub' }, subline)),
      ...body),
    h('footer', { class: 'login-mobile-foot' },
      h('span', { class: 'num' }, info?.serverVersion ? 'DSMatrix v' + info.serverVersion : 'DSMatrix'),
      h('span', {}, t('© 2026 DSMatrix 版权所有'))))

  root.replaceChildren(h('main', { class: 'login' }, stage, mainPane))
  focusTarget?.focus()
}

document.title = t('DSMatrix 控制台')
function handleSessionLost(code: string | undefined, shouldBroadcast: boolean): void {
  if (me === null) return
  me = null
  persistentShell = null
  dirty = false
  dirtyScope = ''
  clearSessionDrafts()
  routeVersion += 1
  routeAbortController?.abort()
  routeAbortController = null
  closeActiveShellMenu?.(false)
  closeFloatingOverlays()
  if (shouldBroadcast) broadcastAuthInvalid(code || 'unauthorized')
  toast(code === 'session_idle_expired'
    ? t('长时间未活跃，登录状态已自动退出，请重新登录')
    : code === 'password_changed'
      ? t('已在其他标签页修改密码，请使用新密码重新登录')
      : code === 'password_reset'
        ? t('密码已重置，请重新登录')
        : code === 'logout'
          ? t('已在其他标签页退出登录，请重新登录')
          : t('登录状态已过期，请重新登录'), 'bad')
  void login()
}

setUnauthorizedHandler((_, code) => {
  handleSessionLost(code, true)
})
window.addEventListener('storage', (event) => {
  if (event.key !== AUTH_SYNC_KEY || !event.newValue) return
  let reason = 'unauthorized'
  const parsed = tryParseJson(event.newValue)
  if (parsed !== null && typeof parsed === 'object' && 'reason' in parsed && typeof parsed.reason === 'string' && parsed.reason !== '') {
    reason = parsed.reason
  }
  handleSessionLost(reason, false)
})

async function boot(): Promise<void> {
  persistentShell = null
  root.replaceChildren(h('div', { class: 'center' }, h('span', { class: 'spinner', role: 'status', 'aria-label': t('正在加载') })))
  const initialBootstrap = await fetchBootstrapInfo()
  if (initialBootstrap?.authenticated === false) {
    await login(initialBootstrap)
    return
  }
  try {
    me = await api<ConsoleMe>('GET', '/admin/api/me')
    const savedHash = consumeReturnHash()
    if (!location.hash) history.replaceState(null, '', savedHash || '#/overview')
    lastHash = location.hash
    await route()
  } catch (error) {
    if (isApiError(error) && error.status === 401) {
      await login(initialBootstrap)
      return
    }
    const retryBtn = button(t('刷新'), { kind: 'primary', onclick: () => { void boot() } })
    const message = errorMessage(error)
    root.replaceChildren(
      h('main', { class: 'center' },
        h('section', { class: 'panel' },
          empty({ iconName: 'alert', title: t('出错了'), text: message || t('出错了'), action: retryBtn }))),
    )
    toast(message, 'bad')
  }
}

await boot()
