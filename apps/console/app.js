// Shell, routing and sign-in.
import { lang, setLang, t, tf } from './i18n.js'
import { api, ROLE_LABEL, setUnauthorizedHandler } from './api.js'
import { sameDirtyScope } from './hash-scope.js'
import { closeFloatingOverlays } from './org-tree.js'
import { badge, button, callout, closeAllDialogs, confirmAction, empty, field, h, hideTooltip, icon, initials, openDialog, orgDisplayName, passwordInputWrap, setFieldError, toast } from './ui.js'
import * as overview from './page-overview.js'
import * as members from './page-members.js'
import * as profiles from './page-profiles.js'
import * as scenePacks from './page-scene-packs.js'
import * as devices from './page-devices.js'
import * as updates from './page-updates.js'
import * as audit from './page-audit.js'
import * as settings from './page-settings.js'
import * as models from './page-models.js'
import * as usage from './page-usage.js'
import * as identity from './page-identity.js'
import * as quotas from './page-quotas.js'
import * as market from './page-market.js'
import * as skills from './page-skills.js'
import * as mcps from './page-mcps.js'
import * as branding from './page-branding.js'
import * as knowledge from './page-knowledge.js'
import * as security from './page-security.js'

const root = document.getElementById('app')
let me = null
let counts = { members: 0, devices: 0, profiles: 0, kbPendingSubmissions: 0, skillPendingSubmissions: 0 }
let dirty = false
/** Hash prefix within which unsaved changes survive navigation (a profile's tabs). */
let dirtyScope = ''
let lastHash = location.hash
let routeVersion = 0

const THEME_KEY = 'dsmatrix-console-theme'
function readThemePreference() {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    return saved === 'light' || saved === 'dark' ? saved : 'system'
  } catch { return 'system' }
}
function applyThemePreference(pref) {
  const mode = pref === 'light' || pref === 'dark' ? pref : 'system'
  if (mode === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', mode)
  try {
    if (mode === 'system') localStorage.removeItem(THEME_KEY)
    else localStorage.setItem(THEME_KEY, mode)
  } catch (_storageUnavailable) { /* localStorage unavailable in restricted mode */ }
}
applyThemePreference(readThemePreference())

const NAV = [
  { group: null, items: [{ href: '#/overview', label: t('概览'), icon: 'overview' }] },
  { group: t('工作区'), items: [
    { href: '#/profiles', label: t('场景包'), icon: 'layers', count: () => counts.profiles },
    { href: '#/models', label: t('模型与网关'), icon: 'cpu' },
    { href: '#/skills', match: ['#/capabilities', '#/extensions', '#/skills', '#/mcps', '#/market'], label: t('能力中心'), icon: 'store', warnCount: () => counts.skillPendingSubmissions },
    { href: '#/knowledge', label: t('知识库'), icon: 'folder', warnCount: () => counts.kbPendingSubmissions },
  ] },
  { group: t('组织与终端'), items: [
    { href: '#/members', match: ['#/members', '#/departments', '#/identity'], label: t('成员与身份'), icon: 'people', count: () => counts.members },
    { href: '#/devices', match: ['#/devices', '#/distribution', '#/updates'], label: t('设备与分发'), icon: 'device', count: () => counts.devices },
  ] },
  { group: t('安全与合规'), items: [
    { href: '#/security', label: t('安全防护'), icon: 'shield' },
    { href: '#/usage', match: ['#/usage', '#/usage/mcp', '#/quotas'], label: t('用量与额度'), icon: 'chart' },
    { href: '#/audit', label: t('审计日志'), icon: 'history' },
  ] },
  { group: t('系统'), system: true, items: [
    { href: '#/branding', label: t('组织与品牌'), icon: 'branding' },
  ] },
]

const ROUTES = [
  [/^#\/overview$/, overview.render],
  [/^#\/members$/, members.renderList],
  [/^#\/members\/([^/]+)(?:\/([a-z-]+))?$/, members.renderDetail],
  [/^#\/identity$/, identity.render],
  [/^#\/profiles$/, profiles.renderList],
  [/^#\/profiles\/templates$/, scenePacks.render],
  [/^#\/profiles\/([^/]+)(?:\/([a-z-]+))?$/, profiles.renderDetail],
  [/^#\/models$/, models.render],
  [/^#\/usage$/, usage.render],
  [/^#\/usage\/mcp$/, usage.renderMcp],
  [/^#\/quotas$/, quotas.render],
  [/^#\/market$/, (ctx) => market.render(ctx, 'approved')],
  [/^#\/market\/(blocked|sources|settings)$/, market.render],
  [/^#\/skills$/, skills.renderList],
  [/^#\/skills\/([^/]+)$/, skills.renderDetail],
  [/^#\/mcps$/, mcps.render],
  [/^#\/knowledge$/, knowledge.renderList],
  [/^#\/knowledge\/([^/]+)(?:\/([a-z-]+))?$/, knowledge.renderDetail],
  [/^#\/devices$/, devices.render],
  [/^#\/updates$/, updates.render],
  [/^#\/security$/, (ctx) => security.render(ctx, 'overview')],
  [/^#\/security\/(overview|dlp|client|governance)$/, security.render],
  [/^#\/audit$/, audit.render],
  [/^#\/distribution$/, settings.renderDistribution],
  [/^#\/branding$/, branding.render],
]

const RETURN_HASH_KEY = 'dsmatrix-console-return-hash'
const AUTH_SYNC_KEY = 'dsmatrix-console-auth-sync'

function broadcastAuthInvalid(reason) {
  try {
    localStorage.setItem(AUTH_SYNC_KEY, JSON.stringify({ reason, at: Date.now() }))
  } catch { /* storage unavailable */ }
}

function rememberReturnHash() {
  try {
    if (location.hash.startsWith('#/') && location.hash !== '#/overview') sessionStorage.setItem(RETURN_HASH_KEY, location.hash)
  } catch { /* storage unavailable */ }
}

function consumeReturnHash() {
  try {
    const saved = sessionStorage.getItem(RETURN_HASH_KEY)
    sessionStorage.removeItem(RETURN_HASH_KEY)
    return saved && saved.startsWith('#/') ? saved : ''
  } catch { return '' }
}

function clearReturnHash() {
  try { sessionStorage.removeItem(RETURN_HASH_KEY) } catch { /* storage unavailable */ }
}

const SITE_URL = 'https://dsmatrix.app'
const REPO_URL = 'https://github.com/bruc3van/dsmatrix'
const DOCS_ENTERPRISE_URL = () => REPO_URL + '/blob/main/docs/enterprise' + (lang === 'zh' ? '.zh' : '') + '.md'
const LICENSE_URL = () => REPO_URL + '/blob/main/' + (lang === 'zh' ? 'LICENSE.zh.md' : 'LICENSE')

let routeAbortController = null
let closeActiveShellMenu = null
let persistentShell = null

function navSignatureOf(user) {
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

function renderSecurityBanner(user) {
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

function buildTopbarNav(crumbs, shownOrg) {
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

function mountPersistentShell() {
  const shownOrg = orgDisplayName(me.organization.name)
  const menuHost = h('div')
  let closeMenu = null
  let triggerBtn = null
  const dismissMenu = (restoreFocus = false) => {
    if (closeMenu) { closeMenu(); closeMenu = null }
    if (closeActiveShellMenu === dismissMenu) closeActiveShellMenu = null
    menuHost.replaceChildren()
    triggerBtn?.setAttribute('aria-expanded', 'false')
    if (restoreFocus) triggerBtn?.focus()
  }
  const toggleMenu = (event) => {
    event.stopPropagation()
    if (menuHost.firstChild) { dismissMenu(false); return }
    closeActiveShellMenu?.(false)
    closeFloatingOverlays()
    const themeRow = h('div', { class: 'menu-theme-row' },
      h('span', { class: 'menu-theme-label' }, t('外观')),
      h('div', { class: 'segmented small', role: 'group', 'aria-label': t('外观模式') },
        [['system', t('自动')], ['light', t('浅色')], ['dark', t('深色')]].map(([mode, label]) => {
          const active = readThemePreference() === mode
          return h('button', {
            type: 'button',
            class: active ? 'active' : null,
            'aria-pressed': active ? 'true' : 'false',
            onclick: (ev) => {
              ev.stopPropagation()
              applyThemePreference(mode)
              for (const b of ev.currentTarget.parentElement.querySelectorAll('button')) {
                const isSelf = b === ev.currentTarget
                b.classList.toggle('active', isSelf)
                b.setAttribute('aria-pressed', isSelf ? 'true' : 'false')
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
      me.hasPassword === true && h('button', { role: 'menuitem', onclick: () => { dismissMenu(false); changeOwnPasswordDialog() } }, icon('key'), t('修改密码')),
      h('a', { href: DOCS_ENTERPRISE_URL(), target: '_blank', rel: 'noreferrer', role: 'menuitem', onclick: () => dismissMenu(false) }, icon('book'), t('部署指南')),
      h('button', { role: 'menuitem', onclick: () => { dismissMenu(true); void aboutDialog() } }, icon('info'), t('关于 DSMatrix')),
      h('button', { role: 'menuitem', onclick: async () => { clearReturnHash(); await api('POST', '/admin/api/logout'); broadcastAuthInvalid('logout'); history.replaceState(null, '', location.pathname); location.reload() } }, icon('logout'), t('退出登录')))
    menuHost.replaceChildren(menu)
    triggerBtn?.setAttribute('aria-expanded', 'true')
    const onAway = (click) => {
      if (!menu.contains(click.target) && !triggerBtn?.contains(click.target)) dismissMenu(false)
    }
    const onKey = (keyEvent) => {
      if (keyEvent.key === 'Escape') { keyEvent.preventDefault(); dismissMenu(true); return }
      const items = [...menu.querySelectorAll('[role="menuitem"]')]
      if (items.length === 0) return
      const index = items.indexOf(document.activeElement)
      if (keyEvent.key === 'ArrowDown') {
        keyEvent.preventDefault()
        items[(index + 1) % items.length].focus()
      } else if (keyEvent.key === 'ArrowUp') {
        keyEvent.preventDefault()
        items[(index <= 0 ? items.length : index) - 1].focus()
      } else if (keyEvent.key === 'Home') {
        keyEvent.preventDefault()
        items[0].focus()
      } else if (keyEvent.key === 'End') {
        keyEvent.preventDefault()
        items[items.length - 1].focus()
      }
    }
    document.addEventListener('click', onAway)
    document.addEventListener('keydown', onKey)
    closeMenu = () => {
      document.removeEventListener('click', onAway)
      document.removeEventListener('keydown', onKey)
    }
    closeActiveShellMenu = dismissMenu
    if (event.detail === 0) menu.querySelector('[role="menuitem"]')?.focus()
  }
  const avatarNode = h('span', { class: 'avatar' }, initials(displayName()))
  const nameNode = h('span', {}, displayName())
  triggerBtn = h('button', { class: 'menu-trigger', onclick: toggleMenu, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, avatarNode, nameNode)
  let shellNode = null
  let navToggleBtn = null
  const setNavOpen = (open) => {
    if (!shellNode) return
    shellNode.classList.toggle('nav-open', open)
    navToggleBtn?.setAttribute('aria-expanded', open ? 'true' : 'false')
  }
  navToggleBtn = h('button', {
    type: 'button',
    class: 'btn ghost icon-only nav-toggle',
    'aria-label': t('打开导航菜单'),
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

  const navEntries = []
  const navNode = h('nav', { class: 'nav', 'aria-label': t('主导航') }, visibleNav(me).map(group => h('div', { class: 'nav-group' + (group.system ? ' nav-group-system' : '') },
    group.group && h('div', { class: 'nav-group-label' }, group.group),
    group.items.map(item => {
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
  const mainNode = h('main', { class: 'content' })

  shellNode = h('div', { class: 'shell', onkeydown: (ev) => { if (ev.key === 'Escape' && shellNode?.classList.contains('nav-open')) setNavOpen(false) } },
    h('div', { class: 'sidebar-backdrop', onclick: () => setNavOpen(false) }),
    h('aside', { class: 'sidebar' },
      h('div', { class: 'sidebar-head-row' },
        workspaceLink,
        h('button', { type: 'button', class: 'btn ghost icon-only sidebar-close', 'aria-label': t('关闭导航菜单'), onclick: () => setNavOpen(false) }, icon('x'))),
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

function updatePersistentShellActiveNav(hash) {
  if (!persistentShell) return
  for (const entry of persistentShell.navEntries) {
    const prefixes = entry.item.match ?? [entry.item.href]
    const active = prefixes.some(prefix => hash === prefix || hash.startsWith(prefix + '/'))
    entry.link.classList.toggle('active', active)
    if (active) entry.link.setAttribute('aria-current', 'page')
    else entry.link.removeAttribute('aria-current')
  }
}

function syncPersistentShellMeta() {
  if (!persistentShell || !me) return
  if (!persistentShell.node.isConnected || persistentShell.signature !== navSignatureOf(me)) {
    const prevCrumbs = persistentShell.lastCrumbs
    const prevContent = persistentShell.lastContentNodes
    mountPersistentShell()
    shell(prevCrumbs, prevContent)
    return
  }
  const shownOrg = orgDisplayName(me.organization.name)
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

function shell(crumbs, content) {
  hideTooltip()
  closeActiveShellMenu?.(false)
  persistentShell?.setNavOpen(false)
  const baseTitle = t('DSMatrix 控制台')
  const crumbTitles = crumbs.map(crumb => crumb.label).filter(Boolean).reverse()
  document.title = crumbTitles.length > 0 ? crumbTitles.join(' · ') + ' · ' + baseTitle : baseTitle
  const hash = (location.hash || '#/overview').split('?')[0]
  if (!persistentShell || !persistentShell.node.isConnected || persistentShell.signature !== navSignatureOf(me)) {
    mountPersistentShell()
  }
  const shownOrg = orgDisplayName(me.organization.name)
  const nextTopbarNav = buildTopbarNav(crumbs, shownOrg)
  persistentShell.topbarNav.replaceWith(nextTopbarNav)
  persistentShell.topbarNav = nextTopbarNav
  updatePersistentShellActiveNav(hash)
  persistentShell.lastCrumbs = crumbs
  const contentList = Array.isArray(content) ? content.flat().filter(Boolean) : (content ? [content] : [])
  persistentShell.lastContentNodes = contentList
  persistentShell.lastAuthHealthKey = JSON.stringify(me.authHealth ?? null) + '|' + String(makeRoleHelpers(me).canManageSecurity())
  const banner = renderSecurityBanner(me)
  persistentShell.bannerNode = banner
  persistentShell.mainNode.replaceChildren(...[banner, ...contentList].filter(Boolean))
  syncPersistentShellMeta()
}

/** The bootstrap session has no person behind it; name it in the console's language. */
function displayName() {
  return me.role === 'bootstrap' ? t('初始管理员') : me.name
}

function aboutDialog() {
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
              h('dd', { class: 'mono num' }, 'v' + me.protocolVersion),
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

function changeOwnPasswordDialog() {
  const currentError = h('div', { class: 'error', role: 'alert' })
  const newError = h('div', { class: 'error', role: 'alert' })
  const confirmError = h('div', { class: 'error', role: 'alert' })
  const currentInput = h('input', { type: 'password', autocomplete: 'current-password', oninput: () => setFieldError(currentInput, currentError, '') })
  const newInput = h('input', { type: 'password', autocomplete: 'new-password', oninput: () => setFieldError(newInput, newError, '') })
  const confirmInput = h('input', { type: 'password', autocomplete: 'new-password', oninput: () => setFieldError(confirmInput, confirmError, '') })
  return openDialog({
    title: t('修改密码'),
    isDirty: () => currentInput.value !== '' || newInput.value !== '' || confirmInput.value !== '',
    build: (close) => {
      const save = button(t('保存'), {
        kind: 'primary',
        onclick: async () => {
          let firstInvalid = null
          if (setFieldError(currentInput, currentError, currentInput.value === '' ? t('请输入当前密码') : '')) firstInvalid ??= currentInput
          const next = newInput.value
          const weak = next.length < 8 || next.length > 128 || !/[A-Za-z]/.test(next) || !/[0-9]/.test(next)
          if (setFieldError(newInput, newError, weak ? t('密码须为 8–128 位，且同时包含英文字母与数字') : '')) firstInvalid ??= newInput
          if (setFieldError(confirmInput, confirmError, confirmInput.value !== next ? t('两次输入的新密码不一致') : '')) firstInvalid ??= confirmInput
          if (firstInvalid) { firstInvalid.focus(); return }
          save.disabled = true
          save.classList.add('busy')
          try {
            await api('POST', '/admin/api/me/password', { currentPassword: currentInput.value, newPassword: next })
            toast(t('密码已更新'))
            close(true)
          } catch (error) {
            if (error.code === 'invalid_current_password') {
              setFieldError(currentInput, currentError, error.message)
              currentInput.focus()
            } else {
              setFieldError(newInput, newError, error.message)
              newInput.focus()
            }
          } finally {
            save.disabled = false
            save.classList.remove('busy')
          }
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
function languageSwitch() {
  return h('div', { class: 'lang-switch', role: 'group', 'aria-label': 'Language' },
    [['zh', '中文'], ['en', 'EN']].map(([code, label]) => h('button', {
      type: 'button', class: code === lang ? 'active' : null, 'aria-pressed': code === lang ? 'true' : 'false', lang: code === 'zh' ? 'zh-CN' : 'en',
      onclick: async () => {
        if (code === lang) return
        if (dirty && !await confirmAction({ title: t('离开当前页面？'), text: t('未保存的修改将会丢失'), confirmLabel: t('离开') })) return
        dirty = false
        setLang(code)
      },
    }, label)))
}

function capsOf(user) {
  return user?.capabilities ?? null
}

function visibleNav(user) {
  const caps = capsOf(user)
  if (caps?.consoleScope === 'kb_manager') {
    return [{ group: t('工作区'), items: [{ href: '#/knowledge', label: t('知识库'), icon: 'folder', warnCount: () => counts.kbPendingSubmissions }] }]
  }
  return NAV.map(group => ({
    ...group,
    items: group.items.filter(item => item.href !== '#/audit' || caps?.canViewAudit !== false),
  })).filter(group => group.items.length > 0)
}

function makeRoleHelpers(user) {
  const caps = capsOf(user)
  const fallbackWrite = user?.role === 'admin' || user?.role === 'bootstrap'
  return {
    canWrite: () => caps ? caps.canManageSystem === true : fallbackWrite,
    canManageSystem: () => caps ? caps.canManageSystem === true : fallbackWrite,
    canManageSecurity: () => caps ? caps.canManageSecurity === true : fallbackWrite,
    canManageKbGlobal: () => caps ? caps.canManageKbGlobal === true : fallbackWrite,
    canCreateKbSpace: () => caps ? caps.canCreateKbSpace === true : fallbackWrite,
    canViewAudit: () => caps ? caps.canViewAudit !== false : true,
    isKbManagerOnly: () => caps?.consoleScope === 'kb_manager',
  }
}

/** What every page receives. */
const ctx = {
  ...makeRoleHelpers(null),
  canWrite: () => makeRoleHelpers(me).canWrite(),
  canManageSystem: () => makeRoleHelpers(me).canManageSystem(),
  canManageSecurity: () => makeRoleHelpers(me).canManageSecurity(),
  canManageKbGlobal: () => makeRoleHelpers(me).canManageKbGlobal(),
  canCreateKbSpace: () => makeRoleHelpers(me).canCreateKbSpace(),
  canViewAudit: () => makeRoleHelpers(me).canViewAudit(),
  isKbManagerOnly: () => makeRoleHelpers(me).isKbManagerOnly(),
  editOrganization: () => { location.hash = '#/branding' },
  changeOwnPassword: () => changeOwnPasswordDialog(),
  async signOut(nextHref = location.pathname) {
    clearReturnHash()
    await api('POST', '/admin/api/logout')
    broadcastAuthInvalid('logout')
    if (nextHref === location.pathname) {
      history.replaceState(null, '', location.pathname)
      location.reload()
    } else {
      location.assign(nextHref)
    }
  },
  handleSelfPasswordReset() {
    me = null
    persistentShell = null
    dirty = false
    dirtyScope = ''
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

async function route(options = {}) {
  const version = ++routeVersion
  routeAbortController?.abort()
  const controller = new AbortController()
  routeAbortController = controller
  hideTooltip()
  closeActiveShellMenu?.(false)
  persistentShell?.setNavOpen(false)
  closeFloatingOverlays()
  const bareHash = location.hash.split('?')[0]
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
  const [hash, query = ''] = (location.hash || '#/overview').split('?')
  let currentHash = location.hash
  const isCurrent = () => version === routeVersion && location.hash === currentHash
  for (const [pattern, handler] of ROUTES) {
    const match = pattern.exec(hash)
    if (match === null) continue
    try {
      const needSyncNav = options.refreshNav === true || me === null || persistentShell === null || !persistentShell.node.isConnected
      if (needSyncNav) {
        const navigation = await api('GET', '/admin/api/navigation', undefined, { signal: controller.signal })
        if (!isCurrent()) return
        me = navigation.me
        counts = navigation.counts
      } else {
        // Keep shell mounted and update sidebar active state immediately; diff navigation badges in background.
        updatePersistentShellActiveNav(hash)
        void api('GET', '/admin/api/navigation', undefined, { signal: controller.signal }).then((navigation) => {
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
            lastHash = '#/knowledge'
            location.replace('#/knowledge')
            return
          }
          if (hash === '#/audit' && !nextHelpers.canViewAudit()) {
            controller.abort()
            routeVersion += 1
            shell([{ label: t('审计日志') }], callout('warn', t('当前角色无权查看审计日志。三员分立模式下仅安全审计员可访问审计日志')))
            return
          }
          syncPersistentShellMeta()
          if (prevSig !== navSignatureOf(me)) {
            void route({ refreshNav: false })
          }
        }).catch(() => undefined)
      }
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
      const routeCtx = {
        ...ctx,
        ...helpers,
        me,
        counts,
        query: new URLSearchParams(query),
        signal: controller.signal,
        replaceHash: (nextHash) => {
          if (!isCurrent()) return
          history.replaceState(null, '', nextHash)
          currentHash = location.hash
          lastHash = location.hash
          const nextQuery = location.hash.split('?')[1] ?? ''
          routeCtx.query = new URLSearchParams(nextQuery)
        },
        render: (crumbs, content) => { if (isCurrent()) shell(crumbs, content) },
        setCrumbs: (crumbs) => {
          if (!isCurrent() || !persistentShell) return
          const shownOrg = orgDisplayName(me.organization.name)
          const nextTopbarNav = buildTopbarNav(crumbs, shownOrg)
          persistentShell.topbarNav.replaceWith(nextTopbarNav)
          persistentShell.topbarNav = nextTopbarNav
          persistentShell.lastCrumbs = crumbs
          const baseTitle = t('DSMatrix 控制台')
          const crumbTitles = crumbs.map(crumb => crumb.label).filter(Boolean).reverse()
          document.title = crumbTitles.length > 0 ? crumbTitles.join(' · ') + ' · ' + baseTitle : baseTitle
        },
        setDirty: (value, scope = '') => { if (isCurrent()) { dirty = value; dirtyScope = scope } },
        refresh: () => { if (isCurrent()) return route({ refreshNav: true }) },
      }
      await handler(routeCtx, ...match.slice(1))
    } catch (error) {
      if (!isCurrent() || error?.name === 'AbortError' || error.status === 401) return
      shell([{ label: t('出错了') }], h('div', { class: 'callout bad' }, icon('alert'), h('div', {}, error.message)))
    }
    return
  }
  location.replace('#/overview')
}

let leaveConfirmOpen = false
window.addEventListener('hashchange', () => {
  if (me === null) { rememberReturnHash(); return }
  const nextHash = location.hash
  const staying = sameDirtyScope(dirtyScope, nextHash)
  const proceed = () => {
    hideTooltip()
    closeActiveShellMenu?.(false)
    closeFloatingOverlays()
    closeAllDialogs()
    const samePage = nextHash.split('/').slice(0, 3).join('/') === lastHash.split('/').slice(0, 3).join('/')
    if (!staying) { dirty = false; dirtyScope = '' }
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

async function login(prefetchedInfo) {
  persistentShell = null
  dirty = false
  dirtyScope = ''
  document.title = t('DSMatrix 控制台')
  hideTooltip()
  closeActiveShellMenu?.(false)
  closeFloatingOverlays()
  closeAllDialogs({ includeLeaveGuard: true })
  rememberReturnHash()
  // Ask the server for first-run setup state and configured sign-in methods
  // (never the token). An older server without the endpoint answers 404.
  let info = prefetchedInfo ?? null
  if (info === null) {
    try { info = await api('GET', '/admin/api/bootstrap') } catch { info = null }
  }
  const setupOpen = info?.open === true
  const hasAdmin = info?.hasAdmin ?? !setupOpen
  const needsInitialSetup = setupOpen && !hasAdmin
  const missingBootstrap = !setupOpen && info?.hasAdmin === false
  const orgName = info?.organization?.name ? orgDisplayName(info.organization.name) : ''
  const methods = Array.isArray(info?.signIn) ? info.signIn : []
  const ssoMethods = methods.filter(method => method.id !== 'dev' && method.id !== 'password')
  const hasPasswordLogin = methods.some(method => method.id === 'password')
  const passwordLoginMode = info?.passwordLoginMode ?? (hasPasswordLogin ? 'all' : 'off')
  const hasDevLogin = info?.devLogin === true || methods.some(method => method.id === 'dev')

  const buildPasswordForm = (primary) => {
    const host = h('div', { class: 'login-inline-form' })
    const renderLoginForm = () => {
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
      const submit = async (event) => {
        event.preventDefault()
        const email = emailInput.value.trim()
        const password = pwInput.value
        if (email === '' || password === '') {
          setFieldError(email === '' ? emailInput : pwInput, formError, t('请输入邮箱和密码'))
          ;(email === '' ? emailInput : pwInput).focus()
          return
        }
        setFieldError(pwInput, formError, '')
        submitBtn.disabled = true
        submitBtn.classList.add('busy')
        try {
          const result = await api('POST', '/admin/api/login/password', { email, password })
          if (result?.status === 'must_change_password') {
            renderChangeForm(result.flowId, result.email ?? email)
            return
          }
          location.reload()
        } catch (failure) {
          const msg = failure.code === 'account_locked'
            ? tf('连续输错密码次数过多，账号已暂时锁定（约 {m} 分钟后解锁，或联系管理员解锁）', { m: failure.lockedMinutes ?? 15 })
            : failure.message
          setFieldError(pwInput, formError, msg)
          pwInput.focus()
        } finally {
          submitBtn.disabled = false
          submitBtn.classList.remove('busy')
        }
      }
      host.replaceChildren(h('form', { onsubmit: submit },
        h('div', { class: 'field' }, h('label', { for: 'login-email' }, t('邮箱')), emailInput),
        h('div', { class: 'field' }, h('label', { for: 'login-password' }, t('密码')), passwordInputWrap(pwInput), formError),
        submitBtn))
      return emailInput
    }
    const renderChangeForm = (flowId, email) => {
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
      const submit = async (event) => {
        event.preventDefault()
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
          setFieldError(newInput, formError, failure.message)
          newInput.focus()
        } finally {
          submitBtn.disabled = false
          submitBtn.classList.remove('busy')
        }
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

  const buildDevForm = (primary) => {
    const formError = h('div', { class: 'error', role: 'alert' })
    const emailInput = h('input', {
      id: 'login-dev-email', type: 'email', autocomplete: 'email', placeholder: 'admin@example.com',
      oninput: () => setFieldError(emailInput, formError, ''),
    })
    const submitBtn = button(t('使用评估邮箱登录'), { type: 'submit', kind: primary ? 'primary wide' : 'wide' })
    const submit = async (event) => {
      event.preventDefault()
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
        setFieldError(emailInput, formError, failure.message)
        emailInput.focus()
      } finally {
        submitBtn.disabled = false
        submitBtn.classList.remove('busy')
      }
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

  const buildSignInMethods = (primary) => {
    const host = h('div', { class: 'login-methods' })
    const items = []
    let firstInput = null
    for (const method of ssoMethods) {
      const name = method.labels?.[lang] ?? method.label
      items.push(h('a', {
        class: 'btn wide' + (primary ? ' primary' : ''),
        href: '/admin/login?idp=' + encodeURIComponent(method.id),
      }, tf('使用{name}登录', { name })))
    }
    const altViews = []
    if (hasPasswordLogin) {
      if (ssoMethods.length > 0 && passwordLoginMode === 'admins_only') {
        altViews.push({
          id: 'password',
          label: t('管理员 / 审计员应急密码登录'),
          node: buildPasswordForm(true).node,
          focus: () => host.querySelector('input[type="email"]')?.focus(),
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
          focus: () => host.querySelector('input[type="email"]')?.focus(),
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

    const renderPrimary = () => {
      const children = [...items]
      if (altViews.length > 0) {
        children.push(h('div', { class: 'login-alt-list' }, altViews.map(view => h('button', {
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
                    const trigger = host.querySelector('.login-alt-btn[data-alt-id="' + view.id + '"]')
                    ;(trigger ?? firstInput ?? host.querySelector('a, button, input'))?.focus()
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

  const buildTokenForm = (primary) => {
    const error = h('div', { class: 'error', role: 'alert' })
    const token = h('input', {
      type: 'password', autocomplete: 'off', id: 'bootstrap-token',
      placeholder: t('粘贴部署时配置的初始令牌'),
      oninput: () => { setFieldError(token, error, '') },
    })
    const submitBtn = button(primary ? t('登录并开始初始化') : t('使用令牌登录'), { type: 'submit', kind: primary ? 'primary wide' : 'wide' })
    const submit = async (event) => {
      event.preventDefault()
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
        setFieldError(token, error, failure.code === 'bootstrap_closed'
          ? t('已有管理员使用企业账号登录，初始令牌已失效，请改用企业账号登录')
          : failure.status === 401
            ? t('初始令牌不正确，请核对服务端环境变量 DSMATRIX_BOOTSTRAP_TOKEN')
            : failure.message)
        token.focus()
      } finally {
        submitBtn.disabled = false
        submitBtn.classList.remove('busy')
      }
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

  const statusBadges = [
    needsInitialSetup && badge(t('首次初始化'), 'plain'),
    hasDevLogin && badge(t('评估模式'), 'warn plain'),
  ].filter(Boolean)

  const body = []
  let focusTarget = null
  if (missingBootstrap) {
    body.push(callout('warn', t('当前没有活跃管理员。首次部署请配置 DSMATRIX_BOOTSTRAP_TOKEN。已完成初始化的组织请由服务端运维人员恢复管理权限。')))
  }

  if (setupOpen) {
    const modeHost = h('div', { id: 'login-tabpanel', class: 'login-mode-body', role: 'tabpanel' })
    const initialMode = needsInitialSetup ? 'token' : 'account'
    let activeMode = initialMode
    const tabOrder = needsInitialSetup
      ? [['token', t('初始令牌')], ['account', t('账号登录')]]
      : [['account', t('账号登录')], ['token', t('初始令牌')]]
    const tabButtons = new Map()

    const renderMode = (mode, shouldFocus) => {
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
        const nodes = [form.node]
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
      onkeydown: (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const ids = tabOrder.map(([id]) => id)
        const step = event.key === 'ArrowLeft' ? -1 : 1
        const nextId = ids[(ids.indexOf(activeMode) + step + ids.length) % ids.length]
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

  const stage = h('aside', { class: 'login-stage' },
    h('div', { class: 'login-brand' },
      h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' }),
      h('span', { class: 'login-brand-name' }, 'DSMatrix'),
      h('span', { class: 'login-brand-pill num' }, info?.serverVersion ? 'Console v' + info.serverVersion : 'Console')),
    h('div', { class: 'login-stage-body' },
      h('div', { class: 'login-stage-title' }, orgName || t('DSMatrix 控制台')),
      h('p', { class: 'login-stage-desc' }, t('企业级 AI 智能体与私有化管理平台')),
      h('ul', { class: 'login-pillars' },
        [
          ['layers', t('场景包与能力分发'), t('统一配置模型、插件、Skill 与 MCP 工具')],
          ['folder', t('企业知识库协同'), t('目录级权限管理、安全预览与客户端自动同步')],
          ['shield', t('安全防护与审计'), t('云端密钥托管、工具权限防护与安全审计')],
        ].map(([iconName, title, desc]) => h('li', { class: 'login-pillar' },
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
function handleSessionLost(code, shouldBroadcast) {
  if (me === null) return
  me = null
  persistentShell = null
  dirty = false
  dirtyScope = ''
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
  try {
    const parsed = JSON.parse(event.newValue)
    if (typeof parsed?.reason === 'string' && parsed.reason !== '') reason = parsed.reason
  } catch { /* ignore malformed payload */ }
  handleSessionLost(reason, false)
})
async function boot() {
  persistentShell = null
  root.replaceChildren(h('div', { class: 'center' }, h('span', { class: 'spinner', role: 'status', 'aria-label': t('正在加载') })))
  let initialBootstrap = null
  try { initialBootstrap = await api('GET', '/admin/api/bootstrap') } catch { initialBootstrap = null }
  if (initialBootstrap?.authenticated === false) {
    await login(initialBootstrap)
    return
  }
  try {
    me = await api('GET', '/admin/api/me')
    const savedHash = consumeReturnHash()
    if (!location.hash) history.replaceState(null, '', savedHash || '#/overview')
    lastHash = location.hash
    await route()
  } catch (error) {
    if (error.status === 401) {
      await login(initialBootstrap)
      return
    }
    const retryBtn = button(t('刷新'), { kind: 'primary', onclick: () => void boot() })
    root.replaceChildren(
      h('main', { class: 'center' },
        h('section', { class: 'panel' },
          empty({ iconName: 'alert', title: t('出错了'), text: error.message || t('出错了'), action: retryBtn }))),
    )
    toast(error.message, 'bad')
  }
}

await boot()
