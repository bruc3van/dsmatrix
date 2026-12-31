import { SOURCE_LABEL } from './page-identity.ts'
import { deviceDrawer, deviceKindBadge, type DeviceRecord } from './page-devices.ts'
import { assignTargetProfilesDialog, createProfileResolver, effectiveProfilesForUser, toolLabel, type ProfileCrumb } from './page-profiles.ts'
import { workspaceSyncBadge } from './page-workspaces.ts'
import { t, tf } from './i18n.ts'
import { actionLabel, actionTone, api, DEVICE_STATE, deviceState, errorMessage, isAbortError, ROLE_LABEL, workspaceStatusMeta } from './api.ts'
import { renderEffectiveSecuritySummary, type EffectiveSecurityResponse } from './page-security.ts'
import {
  absolute, auditEventDrawer, badge, busy, button, callout, confirmAction, copyButton, empty, field, h, icon, initials, openDialog, orgDisplayName, pageHead, panel, relative, searchBox, select, setFieldError,
  skeletonList, table, tabs, timeCell, timestamp, toast, type Child,
} from './ui.ts'
import { buildOrgTree, openFloatingMenu, orgTreePicker, type FloatingMenuItem } from './org-tree.ts'
import { compact, full, meter, percent, PERIOD_LABEL, quotaAmount, shareBar, shiftDay, yuan } from './format.ts'
import {
  quotaDialog, quotaTargetLabel, resetText, scopeName,
  type QuotaMcpItem, type QuotaOverviewItem, type QuotaRecord,
} from './page-quotas.ts'
import type {
  AuditEventRecord, BindingRecord, ConsoleContext, ConsoleMe, ConsoleOrganization, ConsoleUserRecord,
  DepartmentRecord, DesiredState, ModelCatalogData, ProfileRecord, RoleName, WebWorkspaceListResponse,
} from './types.ts'

export interface MembersOrganization extends ConsoleOrganization {
  passwordLoginMode?: string
  passwordLoginEnabled?: boolean
  revision?: number
}

export interface MembersConsoleMe extends ConsoleMe {
  organization?: MembersOrganization | null
  today?: string
}

export interface MembersPageContext extends Omit<ConsoleContext, 'me' | 'signal' | 'query' | 'refresh'> {
  me: MembersConsoleMe
  signal?: AbortSignal
  query: URLSearchParams
  refresh: () => Promise<void>
  render: (crumbs: readonly ProfileCrumb[], content: Child) => void
  setCrumbs: (crumbs: readonly ProfileCrumb[]) => void
  replaceHash: (nextHash: string) => void
}

interface MemberUserRecord extends ConsoleUserRecord {
  role: RoleName
  status: string
  must_change_password?: boolean
}

interface MemberAuditEvent extends AuditEventRecord {
  target?: string | null
}

interface MemberUsageTotals {
  requests: number
  tokens: number
  costMicros: number
}

interface MemberUsageBucket {
  key: string | null
  requests: number
  tokens: number
  costMicros: number
}

interface MemberUsageSummary {
  totals: MemberUsageTotals
  byModel: MemberUsageBucket[]
}

interface MemberQuotaStatusItem {
  quota: QuotaRecord
  used: number
  spent: boolean
  reset: number | string | null
}

interface ImportCredentialItem {
  name: string
  email: string
  password: string
}

interface ImportUsersResponse {
  created: number
  updated: number
  errors: unknown[]
  credentials?: ImportCredentialItem[]
}

interface MemberDialogOptions {
  isLastActiveAdmin?: boolean
  roleLocked?: boolean
  roleLockReason?: string
}

interface PasswordDialogOptions {
  isSelf?: boolean
}

type SelectedOrgNode =
  | { type: 'all' }
  | { type: 'unassigned' }
  | { type: 'department'; id: string }

interface SidebarFilter {
  visibleDepts: Set<string>
  visibleUsers: Set<string>
  expandForMatch: Set<string>
  showUnassigned: boolean
}

interface ParsedCsv {
  rows: string[][]
  truncatedRows: boolean
  truncatedCols: boolean
}

interface SimulatedMember {
  name: string
  role: string
  department: string
  source: string | null
  attributes: Record<string, string>
}

interface BadImportRow {
  rowNum: number
  name: string
  email: string
  department: string
  role: string
  issue: string
}

interface AddImportRow {
  rowNum: number
  name: string
  email: string
  department: string
  role: string
}

interface UpdateImportRow {
  rowNum: number
  name: string
  email: string
  changes: string[]
  demotesAdmin: boolean
}

interface UnchangedImportRow {
  rowNum: number
  name: string
  email: string
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const ATTR_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const OS_LABELS: Readonly<Record<string, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const ROLE_LABEL_MAP: Readonly<Record<string, string>> = ROLE_LABEL

const roleLabel = (role: string): string => ROLE_LABEL_MAP[role] ?? role
const roleBadge = (role: string): HTMLSpanElement => badge(roleLabel(role), 'plain')
const statusBadge = (status: string): HTMLSpanElement => (status === 'active' ? badge(t('在职'), 'ok') : badge(t('已停用'), 'bad'))

function userMatchesText(user: MemberUserRecord, q: string): boolean {
  if (q === '') return true
  if (user.name.toLowerCase().includes(q) || (user.email ?? '').toLowerCase().includes(q)) return true
  for (const [k, v] of Object.entries(user.attributes ?? {})) {
    if (k.toLowerCase().includes(q) || String(v).toLowerCase().includes(q)) return true
  }
  return false
}

function attrsToText(attrs: Record<string, string> | undefined): string {
  return Object.entries(attrs ?? {}).map(([k, v]) => k + '=' + v).join('\n')
}

function textToAttrs(text: string): { error: string } | { value: Record<string, string> } {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) return { error: t('每行格式须为 属性名=属性值，例如 employee_id=E10086') }
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim()
    if (!ATTR_KEY_RE.test(key)) return { error: tf('属性名「{key}」无效，须以字母开头（仅含字母、数字和 . _ -）', { key }) }
    if (val !== '') out[key] = val
  }
  return { value: out }
}

function departmentPaths(departments: readonly DepartmentRecord[]): (deptId: string | null | undefined) => string {
  return buildOrgTree(departments, []).deptPath
}

export function orgTabs(active: string): HTMLElement {
  return tabs([
    { id: 'members', label: t('成员与部门'), href: '#/members' },
    { id: 'identity', label: t('登录与通讯录'), href: '#/identity' },
  ], active)
}

// ---------- list ----------

const UNASSIGNED_NODE = '__unassigned__'
const MAX_INLINE_LEAVES = 50

export async function renderList(ctx: MembersPageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [users, departments, devices, profiles, bindings, quotas, catalog, mcps] = await Promise.all([
    api<MemberUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<DeviceRecord[]>('GET', '/admin/api/devices', undefined, reqOpts),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    ctx.me.gateway === 'direct' ? api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts).catch((): QuotaOverviewItem[] => []) : Promise.resolve<QuotaOverviewItem[]>([]),
    ctx.me.gateway === 'direct' ? api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts).catch((): ModelCatalogData => ({ upstreams: [], models: [] })) : Promise.resolve<ModelCatalogData>({ upstreams: [], models: [] }),
    ctx.me.gateway === 'direct' ? api<QuotaMcpItem[]>('GET', '/admin/api/mcps', undefined, reqOpts).catch((): QuotaMcpItem[] => []) : Promise.resolve<QuotaMcpItem[]>([]),
  ])
  const mcpName = new Map(mcps.map(item => [item.id, item.title]))
  const tree = buildOrgTree(departments, users, { onlyActive: false })
  const activeTree = buildOrgTree(departments, users, { onlyActive: true })
  const path = tree.deptPath
  const writable = ctx.canWrite()

  const profileById = new Map(profiles.map(profile => [profile.id, profile]))
  const deptProfiles = new Map<string, ProfileRecord[]>()
  const tenantProfiles: ProfileRecord[] = []
  for (const binding of bindings) {
    const profile = profileById.get(binding.profile_id)
    if (!profile) continue
    if (binding.target_type === 'tenant') tenantProfiles.push(profile)
    else if (binding.target_type === 'department' && binding.target_id) {
      deptProfiles.set(binding.target_id, [...(deptProfiles.get(binding.target_id) ?? []), profile])
    }
  }
  const deptQuotas = new Map<string, QuotaRecord[]>()
  for (const item of quotas) {
    if (item.quota.scopeType !== 'department' || !item.quota.scopeId) continue
    deptQuotas.set(item.quota.scopeId, [...(deptQuotas.get(item.quota.scopeId) ?? []), item.quota])
  }

  const initialDept = ctx.query.get('department') ?? ''
  let selectedNode: SelectedOrgNode = initialDept === UNASSIGNED_NODE
    ? { type: 'unassigned' }
    : initialDept !== '' && tree.deptById.has(initialDept)
      ? { type: 'department', id: initialDept }
      : { type: 'all' }

  const expanded = new Set<string>()
  if (selectedNode.type === 'department') {
    for (const ancId of tree.ancestorIds(selectedNode.id)) expanded.add(ancId)
  }

  const filters = { text: '', role: '', status: 'active' }
  let treeQuery = ''
  const deviceCount = new Map<string, number>()
  const lastSeen = new Map<string, number>()
  for (const device of devices.filter(item => item.status === 'active')) {
    if (!device.user_id) continue
    deviceCount.set(device.user_id, (deviceCount.get(device.user_id) ?? 0) + 1)
    lastSeen.set(device.user_id, Math.max(lastSeen.get(device.user_id) ?? 0, device.last_seen_at))
  }
  const resolveProfiles = createProfileResolver(profiles, bindings, departments)
  const MEMBERS_PAGE_SIZE = 100
  let memberPage = 0
  const pagerHost = h('div', { class: 'toolbar' })

  const treeHost = h('div', {
    class: 'org-nav-tree',
    role: 'tree',
    onkeydown: (event: KeyboardEvent) => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return
      const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
      const activeEl = document.activeElement
      const current = activeEl instanceof Element ? activeEl.closest<HTMLElement>('[role="treeitem"]') : null
      const index = current ? items.indexOf(current) : -1
      if (index < 0 || !current) return
      event.preventDefault()
      if (event.key === 'ArrowDown' && index < items.length - 1) items[index + 1]?.focus()
      else if (event.key === 'ArrowUp' && index > 0) items[index - 1]?.focus()
      else if (event.key === 'ArrowRight') {
        if (current.getAttribute('aria-expanded') === 'false') current.querySelector<HTMLElement>('.org-nav-toggle')?.click()
        else if (index < items.length - 1) items[index + 1]?.focus()
      } else if (event.key === 'ArrowLeft') {
        if (current.getAttribute('aria-expanded') === 'true') current.querySelector<HTMLElement>('.org-nav-toggle')?.click()
      }
    },
  })
  const contextHost = h('div')
  const tableHost = h('div')
  const result = h('span', { class: 'result' })

  const selectNode = (next: SelectedOrgNode): void => {
    selectedNode = next
    if (next.type === 'department') {
      for (const ancId of tree.ancestorIds(next.id)) expanded.add(ancId)
    }
    drawTree()
    drawMain(true)
  }

  const buildSidebarFilter = (q: string): SidebarFilter | null => {
    if (q === '') return null
    const visibleDepts = new Set<string>()
    const visibleUsers = new Set<string>()
    const expandForMatch = new Set<string>()
    const userById = new Map(users.map(u => [u.id, u]))
    const visit = (dep: DepartmentRecord, ancestors: string[]): boolean => {
      const matchSelf = dep.name.toLowerCase().includes(q)
      let childMatch = false
      for (const child of activeTree.childrenByParent.get(dep.id) ?? []) {
        if (visit(child, [...ancestors, dep.id])) childMatch = true
      }
      let userMatch = false
      for (const baseUser of activeTree.directUsersByDept.get(dep.id) ?? []) {
        const fullUser = userById.get(baseUser.id)
        if (fullUser && userMatchesText(fullUser, q)) {
          visibleUsers.add(fullUser.id)
          userMatch = true
        }
      }
      if (matchSelf || childMatch || userMatch) {
        visibleDepts.add(dep.id)
        for (const anc of ancestors) expandForMatch.add(anc)
        if (childMatch || userMatch) expandForMatch.add(dep.id)
        return true
      }
      return false
    }
    for (const rootDep of activeTree.childrenByParent.get('') ?? []) visit(rootDep, [])
    let showUnassigned = false
    for (const baseUser of activeTree.unassignedUsers) {
      const fullUser = userById.get(baseUser.id)
      if (fullUser && userMatchesText(fullUser, q)) {
        visibleUsers.add(fullUser.id)
        showUnassigned = true
        expandForMatch.add(UNASSIGNED_NODE)
      }
    }
    return { visibleDepts, visibleUsers, expandForMatch, showUnassigned }
  }

  const openDeptMenu = (anchor: HTMLElement, dep: DepartmentRecord): void => {
    const depLimits = deptQuotas.get(dep.id) ?? []
    const items: FloatingMenuItem[] = [
      {
        label: t('新建子部门'),
        iconName: 'plus',
        onclick: () => { void departmentDialog(ctx, dep) },
      },
      {
        label: t('分配场景包'),
        iconName: 'layers',
        onclick: () => { void assignTargetProfilesDialog(ctx, { targetType: 'department', targetId: dep.id, targetName: dep.name }) },
      },
    ]
    if (ctx.me.gateway === 'direct') {
      items.push({
        label: depLimits.length > 0 ? t('编辑额度') : t('设置额度'),
        iconName: 'gauge',
        onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas: quotas.map(item => item.quota) }, depLimits[0], { scopeType: 'department', scopeId: dep.id }) },
      })
    }
    openFloatingMenu(anchor, items)
  }

  const drawTree = (): void => {
    const q = treeQuery.trim().toLowerCase()
    const filter = buildSidebarFilter(q)
    const activeExpanded = filter ? filter.expandForMatch : expanded
    const rows: HTMLElement[] = []

    const makeIndent = (depth: number): HTMLSpanElement | null => {
      if (depth <= 0) return null
      return h('span', { class: 'org-nav-guides', 'aria-hidden': 'true' },
        Array.from({ length: depth }, () => h('span', { class: 'org-nav-guide' })))
    }

    const makeToggle = (key: string, hasChildren: boolean, isExpanded: boolean): HTMLElement => {
      if (!hasChildren) return h('span', { class: 'org-nav-toggle-gap' })
      return h('button', {
        type: 'button',
        class: 'org-nav-toggle' + (isExpanded ? ' expanded' : ''),
        'aria-label': isExpanded ? t('收起') : t('展开'),
        onclick: (event: MouseEvent) => {
          event.stopPropagation()
          if (expanded.has(key)) expanded.delete(key); else expanded.add(key)
          drawTree()
        },
      }, icon('chevron'))
    }

    if (q === '' || t('全员').toLowerCase().includes(q)) {
      const isActive = selectedNode.type === 'all'
      rows.push(h('div', {
        class: 'org-nav-row org-nav-top' + (isActive ? ' active' : ''),
        role: 'treeitem',
        'aria-selected': isActive ? 'true' : 'false',
        tabindex: '0',
        onclick: () => { selectNode({ type: 'all' }) },
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectNode({ type: 'all' }) } },
      },
      icon('people'),
      h('span', { class: 'org-nav-label' }, t('全员')),
      h('span', { class: 'org-nav-end' }, h('span', { class: 'org-nav-count' }, activeTree.allUsers.length))))
    }

    const renderLeaf = (user: ConsoleUserRecord, depth: number): void => {
      if (filter && !filter.visibleUsers.has(user.id)) return
      rows.push(h('div', {
        class: 'org-nav-row org-nav-leaf',
        role: 'treeitem',
        tabindex: '0',
        onclick: () => { location.hash = '#/members/' + user.id },
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); location.hash = '#/members/' + user.id } },
      },
      makeIndent(depth),
      h('span', { class: 'org-nav-toggle-gap' }),
      h('span', { class: 'avatar org-nav-avatar' }, initials(user.name)),
      h('span', { class: 'org-nav-label' }, user.name)))
    }

    const deptRows: HTMLElement[] = []
    const renderDept = (dep: DepartmentRecord, depth: number): void => {
      if (filter && !filter.visibleDepts.has(dep.id)) return
      const childDepts = (activeTree.childrenByParent.get(dep.id) ?? []).filter(child => !filter || filter.visibleDepts.has(child.id))
      const directUsers = (activeTree.directUsersByDept.get(dep.id) ?? []).filter(user => !filter || filter.visibleUsers.has(user.id))
      const hasChildren = childDepts.length > 0 || directUsers.length > 0
      const isExpanded = activeExpanded.has(dep.id)
      const isActive = selectedNode.type === 'department' && selectedNode.id === dep.id

      deptRows.push(h('div', {
        class: 'org-nav-row' + (isActive ? ' active' : '') + (writable ? ' has-actions' : ''),
        role: 'treeitem',
        'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : null,
        'aria-selected': isActive ? 'true' : 'false',
        tabindex: '0',
        onclick: () => { selectNode({ type: 'department', id: dep.id }) },
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectNode({ type: 'department', id: dep.id }) } },
      },
      makeIndent(depth),
      makeToggle(dep.id, hasChildren, isExpanded),
      icon('folder'),
      h('span', { class: 'org-nav-label', 'data-tooltip': dep.name }, dep.name),
      h('span', { class: 'org-nav-end' },
        h('span', { class: 'org-nav-count' }, activeTree.totalUserCount(dep.id)),
        writable && button('', {
          kind: 'ghost icon-only small org-nav-more',
          iconName: 'more',
          title: tf('「{name}」操作', { name: dep.name }),
          onclick: (event: MouseEvent) => {
            event.stopPropagation()
            if (event.currentTarget instanceof HTMLElement) openDeptMenu(event.currentTarget, dep)
          },
        }))))

      if (hasChildren && isExpanded) {
        for (const child of childDepts) renderDept(child, depth + 1)
        const shownUsers = directUsers.slice(0, MAX_INLINE_LEAVES)
        for (const user of shownUsers) {
          if (filter && !filter.visibleUsers.has(user.id)) continue
          deptRows.push(h('div', {
            class: 'org-nav-row org-nav-leaf',
            role: 'treeitem',
            tabindex: '0',
            onclick: () => { location.hash = '#/members/' + user.id },
            onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); location.hash = '#/members/' + user.id } },
          },
          makeIndent(depth + 1),
          h('span', { class: 'org-nav-toggle-gap' }),
          h('span', { class: 'avatar org-nav-avatar' }, initials(user.name)),
          h('span', { class: 'org-nav-label' }, user.name)))
        }
        if (directUsers.length > MAX_INLINE_LEAVES) {
          deptRows.push(h('div', { class: 'org-nav-more-hint' },
            makeIndent(depth + 1),
            h('span', { class: 'org-nav-toggle-gap' }),
            tf('其余 {n} 人请在右侧列表查看', { n: directUsers.length - MAX_INLINE_LEAVES })))
        }
      }
    }

    for (const rootDep of activeTree.childrenByParent.get('') ?? []) renderDept(rootDep, 0)

    if (deptRows.length > 0 || (q === '' && writable)) {
      rows.push(h('div', { class: 'org-nav-section' },
        h('span', { class: 'org-nav-section-title' }, t('部门')),
        writable && button('', { kind: 'ghost icon-only small', iconName: 'plus', title: t('新建部门'), onclick: () => { void departmentDialog(ctx) } })))
      if (deptRows.length > 0) rows.push(...deptRows)
      else rows.push(h('div', { class: 'org-nav-empty' }, t('暂无部门')))
    }

    const unassignedVisible = activeTree.unassignedUsers.filter(user => !filter || filter.visibleUsers.has(user.id))
    if (unassignedVisible.length > 0 && (!filter || filter.showUnassigned)) {
      const isExpanded = activeExpanded.has(UNASSIGNED_NODE)
      const isActive = selectedNode.type === 'unassigned'
      if (rows.length > 0) rows.push(h('div', { class: 'org-nav-divider', role: 'separator' }))
      rows.push(h('div', {
        class: 'org-nav-row' + (isActive ? ' active' : ''),
        role: 'treeitem',
        'aria-expanded': isExpanded ? 'true' : 'false',
        'aria-selected': isActive ? 'true' : 'false',
        tabindex: '0',
        onclick: () => { selectNode({ type: 'unassigned' }) },
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectNode({ type: 'unassigned' }) } },
      },
      makeToggle(UNASSIGNED_NODE, true, isExpanded),
      icon('user'),
      h('span', { class: 'org-nav-label muted' }, t('未分配部门')),
      h('span', { class: 'org-nav-end' }, h('span', { class: 'org-nav-count' }, unassignedVisible.length))))

      if (isExpanded) {
        const shownUsers = unassignedVisible.slice(0, MAX_INLINE_LEAVES)
        for (const user of shownUsers) renderLeaf(user, 1)
        if (unassignedVisible.length > MAX_INLINE_LEAVES) {
          rows.push(h('div', { class: 'org-nav-more-hint' },
            makeIndent(1),
            h('span', { class: 'org-nav-toggle-gap' }),
            tf('其余 {n} 人请在右侧列表查看', { n: unassignedVisible.length - MAX_INLINE_LEAVES })))
        }
      }
    }

    treeHost.replaceChildren(...(rows.length > 0 ? rows : [h('div', { class: 'org-picker-empty' }, t('没有匹配的部门或成员'))]))
  }

  const drawContextBar = (): void => {
    if (selectedNode.type === 'all') {
      contextHost.replaceChildren()
      return
    }
    if (selectedNode.type === 'unassigned') {
      contextHost.replaceChildren(h('div', { class: 'org-context-bar' },
        h('span', { class: 'org-context-title' }, icon('user'), t('未分配部门')),
        h('span', { class: 'muted' }, t('以下成员尚未归属部门，点击成员可设置所属部门'))))
      return
    }
    const dep = tree.deptById.get(selectedNode.id)
    if (!dep) { contextHost.replaceChildren(); return }
    const directProfiles = deptProfiles.get(dep.id) ?? []
    const inheritedProfiles = [
      ...tenantProfiles.map(p => ({ profile: p, from: t('全员') })),
      ...tree.ancestorIds(dep.id).flatMap(ancId => (deptProfiles.get(ancId) ?? []).map(p => ({ profile: p, from: tree.deptById.get(ancId)?.name ?? ancId }))),
    ]
    const depLimits = deptQuotas.get(dep.id) ?? []
    contextHost.replaceChildren(h('div', { class: 'org-context-bar' },
      h('div', { class: 'org-context-info' },
        h('span', { class: 'org-context-title' }, icon('folder'), tree.deptPath(dep.id)),
        directProfiles.map(p => h('a', { class: 'badge plain', href: '#/profiles/' + p.id }, p.name)),
        inheritedProfiles.map(({ profile, from }) => h('a', { class: 'badge plain', href: '#/profiles/' + profile.id, 'data-tooltip': tf('继承自：{src}', { src: from }) }, profile.name)),
        depLimits.map(q => h('button', {
          type: 'button',
          class: 'badge-btn',
          'data-tooltip': t('编辑部门额度'),
          onclick: () => { if (writable) void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas: quotas.map(item => item.quota) }, q, { scopeType: 'department', scopeId: dep.id }) },
        }, badge((q.targetType === 'mcp' ? quotaTargetLabel(q, mcpName) + ' · ' : '') + (PERIOD_LABEL[q.period] ?? q.period) + ' ' + quotaAmount(q.metric, q.amount), 'plain')))),
      writable && h('div', { class: 'org-context-actions' },
        button(t('分配场景包'), { kind: 'small', iconName: 'layers', onclick: () => { void assignTargetProfilesDialog(ctx, { targetType: 'department', targetId: dep.id, targetName: dep.name }) } }),
        ctx.me.gateway === 'direct' && button(depLimits.length > 0 ? t('编辑额度') : t('设置额度'), { kind: 'small', iconName: 'gauge', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas: quotas.map(item => item.quota) }, depLimits[0], { scopeType: 'department', scopeId: dep.id }) } }),
        button(t('新建子部门'), { kind: 'small', iconName: 'plus', onclick: () => { void departmentDialog(ctx, dep) } }))))
  }

  const drawMain = (resetPage = false): void => {
    if (resetPage) memberPage = 0
    drawContextBar()
    const text = filters.text.trim().toLowerCase()
    const scopedDepts = selectedNode.type === 'department' ? tree.descendantIds(selectedNode.id) : null
    const rows = users.filter(user => {
      if (scopedDepts !== null && (!user.department_id || !scopedDepts.has(user.department_id))) return false
      if (selectedNode.type === 'unassigned' && user.department_id && tree.deptById.has(user.department_id)) return false
      return userMatchesText(user, text)
        && (filters.role === '' || user.role === filters.role)
        && (filters.status === '' || user.status === filters.status)
    })
    const totalPages = Math.max(1, Math.ceil(rows.length / MEMBERS_PAGE_SIZE))
    if (memberPage >= totalPages) memberPage = totalPages - 1
    const pageRows = rows.slice(memberPage * MEMBERS_PAGE_SIZE, (memberPage + 1) * MEMBERS_PAGE_SIZE)
    const effectiveByUser = new Map(pageRows.map(user => [user.id, resolveProfiles(user)]))
    result.textContent = tf('{n} 人', { n: rows.length })
    const tableNode = table([
      { label: t('成员'), className: 'cell-member', cell: user => h('div', { class: 'title-line' }, h('span', { class: 'avatar' }, initials(user.name)),
        h('div', {}, h('div', { class: 'cell-title', 'data-tooltip': user.name }, user.name, user.source && [' ', badge(SOURCE_LABEL[user.source] ?? user.source, 'plain')]), h('div', { class: 'cell-sub', 'data-tooltip': user.email || null }, user.email ?? '—'))) },
      { label: t('部门'), className: 'cell-clip', cell: user => {
        const deptFull = path(user.department_id)
        return deptFull ? h('span', { 'data-tooltip': deptFull }, deptFull) : h('span', { class: 'faint' }, '—')
      } },
      { label: t('场景包'), cell: user => {
        const applied = effectiveByUser.get(user.id) ?? []
        if (applied.length === 0) return user.status === 'active' ? badge(t('未分配'), 'warn') : h('span', { class: 'faint' }, '—')
        const shown = applied.slice(0, 2).map(item => badge(item.profile.name, 'plain'))
        if (applied.length > 2) shown.push(badge('+' + String(applied.length - 2), 'plain'))
        return h('div', { class: 'title-line', 'data-tooltip': applied.map(item => item.profile.name + '（' + item.sourceName + '）').join('、') }, shown)
      } },
      { label: t('角色'), cell: user => h('div', { class: 'title-line' }, roleBadge(user.role), user.can_create_kb_space === true && badge(t('可建知识库'), 'accent plain')) },
      { label: t('状态'), cell: user => statusBadge(user.status) },
      { label: t('本机设备'), className: 'right', cell: user => h('span', { class: 'num' }, tf('{n} 台', { n: deviceCount.get(user.id) ?? 0 })) },
      { label: t('最后在线'), cell: user => {
        const seenAt = lastSeen.get(user.id)
        return seenAt !== undefined ? timeCell(seenAt) : h('span', { class: 'faint' }, t('从未'))
      } },
      { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
    ], pageRows, {
      onRow: user => { location.hash = '#/members/' + user.id },
      emptyState: empty({ iconName: 'people', title: t('没有符合条件的成员'), text: t('调整筛选条件或导入成员') }),
    })
    if (tableNode instanceof Node) tableHost.replaceChildren(tableNode)
    if (totalPages > 1) {
      pagerHost.replaceChildren(
        h('span', { class: 'muted' }, tf('第 {page} / {total} 页（共 {n} 人）', { page: memberPage + 1, total: totalPages, n: rows.length })),
        h('span', { class: 'spacer' }),
        button(t('上一页'), { kind: 'small', disabled: memberPage <= 0, onclick: () => { memberPage -= 1; drawMain() } }),
        button(t('下一页'), { kind: 'small', disabled: memberPage + 1 >= totalPages, onclick: () => { memberPage += 1; drawMain() } }),
      )
      pagerHost.classList.remove('hidden')
    } else {
      pagerHost.replaceChildren()
      pagerHost.classList.add('hidden')
    }
  }

  let treeSearchTimer: ReturnType<typeof setTimeout> | null = null
  let memberSearchTimer: ReturnType<typeof setTimeout> | null = null
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => {
      if (treeSearchTimer !== null) clearTimeout(treeSearchTimer)
      if (memberSearchTimer !== null) clearTimeout(memberSearchTimer)
    }, { once: true })
  }

  const sidebar = h('aside', { class: 'org-sidebar' },
    h('div', { class: 'org-sidebar-head' },
      icon('building'),
      h('span', { class: 'org-sidebar-title', 'data-tooltip': orgDisplayName(ctx.me.organization?.name) }, orgDisplayName(ctx.me.organization?.name))),
    departments.length > 6 && h('div', { class: 'org-sidebar-search' },
      searchBox(t('搜索部门或成员'), value => {
        if (treeSearchTimer !== null) clearTimeout(treeSearchTimer)
        treeSearchTimer = setTimeout(() => { treeSearchTimer = null; treeQuery = value; drawTree() }, 200)
      })),
    treeHost)

  const mainPane = h('div', { class: 'org-main' },
    contextHost,
    h('div', { class: 'toolbar' },
      searchBox(t('按姓名、邮箱或扩展属性搜索'), value => {
        if (memberSearchTimer !== null) clearTimeout(memberSearchTimer)
        memberSearchTimer = setTimeout(() => { memberSearchTimer = null; filters.text = value; drawMain(true) }, 200)
      }),
      select([['', t('全部角色')], ['member', t('成员')], ['admin', t('管理员')], ['sysadmin', t('系统管理员')], ['secadmin', t('安全保密管理员')], ['auditor', t('安全审计员')]], '', value => { filters.role = value; drawMain(true) }, t('角色')),
      select([['active', t('在职')], ['disabled', t('已停用')], ['', t('全部状态')]], 'active', value => { filters.status = value; drawMain(true) }, t('状态')),
      h('span', { class: 'spacer' }), result),
    tableHost,
    pagerHost)

  ctx.render([{ label: t('成员与身份') }], [
    pageHead({
      title: t('成员与身份'),
      actions: (writable || ctx.canManageSecurity()) ? [
        button(t('导入 CSV'), { iconName: 'upload', onclick: () => { void importDialog(ctx, users, path) } }),
        button(t('添加成员'), { kind: 'primary', iconName: 'plus', onclick: () => { void memberDialog(ctx, departments, path, undefined, selectedNode.type === 'department' ? selectedNode.id : '') } }),
      ] : [],
    }),
    orgTabs('members'),
    panel({
      flush: true,
      body: h('div', { class: 'org-browser' }, sidebar, mainPane),
    }),
  ])
  drawTree()
  drawMain()
}

// ---------- add / edit ----------

function memberDialog(
  ctx: MembersPageContext,
  departments: readonly DepartmentRecord[],
  path: (deptId: string | null | undefined) => string,
  person?: MemberUserRecord,
  initialDepartmentId = '',
  options: MemberDialogOptions = {},
): Promise<boolean | undefined> {
  // Someone an upstream directory manages: name and department come from it (ADR-0008).
  const managed = person?.source ? SOURCE_LABEL[person.source] ?? person.source : null
  const isSelf = person !== undefined && person.id === ctx.me.id
  const canSec = ctx.canManageSecurity()
  const canSys = ctx.canManageSystem()
  const threeAdmin = ctx.me.organization?.threeAdminMode === true
  const roleLocked = !canSec || (person !== undefined && (
    options.roleLocked === true
    || ((person.role === 'admin' || person.role === 'sysadmin' || person.role === 'secadmin') && (isSelf || options.isLastActiveAdmin === true))
  ))
  const roleLockReason = !canSec
    ? t('仅安全保密管理员可修改成员角色')
    : (options.roleLockReason || (isSelf ? t('不能取消自己的管理员角色') : t('组织至少需要保留一位在职管理员')))
  const nameError = h('div', { class: 'error', role: 'alert' })
  const emailError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { value: person?.name ?? '', autocomplete: 'off', disabled: managed !== null || (!canSys && !canSec), oninput: () => { setFieldError(name, nameError, '') } })
  const emailLocked = managed !== null || (person !== undefined ? !canSec : (!canSys && !canSec))
  const emailLockedBySec = person !== undefined && managed === null && !canSec
  const email = h('input', {
    type: 'email',
    value: person?.email ?? '',
    autocomplete: 'off',
    disabled: emailLocked,
    oninput: () => { setFieldError(email, emailError, '') },
  })
  const initialDept = person?.department_id ?? initialDepartmentId
  let selectedDepartmentId = initialDept
  const departmentControl = managed !== null
    ? h('input', { value: path(person?.department_id) || t('未分配部门'), disabled: true })
    : orgTreePicker({
      orgName: orgDisplayName(ctx.me.organization?.name),
      departments,
      users: [],
      mode: 'single',
      allowTenant: false,
      allowDepartment: true,
      allowUser: false,
      allowNone: true,
      noneLabel: t('未分配部门'),
      selected: selectedDepartmentId ? [{ type: 'department', id: selectedDepartmentId }] : [],
      compact: true,
      onChange: (items) => { selectedDepartmentId = items[0]?.id ?? '' },
    }).element
  const roleOptions: [string, string][] = threeAdmin
    ? [
      ['member', t('成员')],
      ...(person?.role === 'admin' ? [['admin', t('管理员（历史）')] as [string, string]] : []),
      ['sysadmin', t('系统管理员')],
      ['secadmin', t('安全保密管理员')],
      ['auditor', t('安全审计员（只读）')],
    ]
    : [
      ['member', t('成员')],
      ['admin', t('管理员')],
      ['sysadmin', t('系统管理员')],
      ['secadmin', t('安全保密管理员')],
      ['auditor', t('安全审计员（只读）')],
    ]
  const role = select(roleOptions, person?.role ?? 'member', () => {}, t('角色'))
  if (roleLocked) {
    role.disabled = true
  }
  const initialCanCreateKb = person?.can_create_kb_space === true
  const canCreateKbCheck = h('input', {
    type: 'checkbox',
    checked: initialCanCreateKb,
    disabled: !canSec,
    onchange: (event: Event) => {
      if (event.target instanceof HTMLInputElement) {
        event.target.closest('.check')?.classList.toggle('on', event.target.checked)
      }
    },
  })
  const initialAttrsText = attrsToText(person?.attributes)
  const attrsError = h('div', { class: 'error', role: 'alert' })
  const attrsLocked = (!canSys && !canSec) || (person !== undefined && person.role !== 'member' && !canSec)
  const attrsLockedBySec = person !== undefined && person.role !== 'member' && !canSec
  const attrsInput = h('textarea', {
    rows: 2, class: 'mono', value: initialAttrsText,
    disabled: attrsLocked,
    placeholder: 'employee_id=E10086',
    oninput: () => { setFieldError(attrsInput, attrsError, '') },
  })
  const passwordError = h('div', { class: 'error', role: 'alert' })
  const passwordInput = person || !canSec ? null : h('input', {
    type: 'password', autocomplete: 'new-password',
    placeholder: t('留空则暂不设置本地密码；如填写须不少于 8 位且含字母和数字'),
    oninput: () => { setFieldError(passwordInput, passwordError, '') },
  })
  return openDialog<boolean>({
    title: person ? tf('编辑 {name}', { name: person.name }) : t('添加成员'),
    isDirty: () => name.value !== (person?.name ?? '') || email.value !== (person?.email ?? '') || selectedDepartmentId !== initialDept || role.value !== (person?.role ?? 'member') || canCreateKbCheck.checked !== initialCanCreateKb || attrsInput.value !== initialAttrsText || (passwordInput !== null && passwordInput.value !== ''),
    build: (close) => {
      const save = button(person ? t('保存') : t('添加'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          if (managed === null) {
            let firstInvalid: HTMLElement | null = null
            if (setFieldError(name, nameError, name.value.trim() === '' ? t('请填写姓名') : '')) firstInvalid ??= name
            if (setFieldError(email, emailError, !EMAIL_RE.test(email.value.trim()) ? t('请填写正确的邮箱地址，例如 name@example.com') : '')) firstInvalid ??= email
            if (firstInvalid) { firstInvalid.focus(); return }
          }
          if (passwordInput !== null && passwordInput.value !== '') {
            const pw = passwordInput.value
            if (pw.length < 8 || pw.length > 128 || !/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) {
              setFieldError(passwordInput, passwordError, t('密码须为 8–128 位，且同时包含英文字母与数字'))
              passwordInput.focus()
              return
            }
          }
          const parsedAttrs = textToAttrs(attrsInput.value)
          if ('error' in parsedAttrs) {
            setFieldError(attrsInput, attrsError, parsedAttrs.error)
            attrsInput.focus()
            return
          }
          const trimmedEmail = email.value.trim().toLowerCase()
          const emailChanged = person !== undefined && managed === null && trimmedEmail !== (person.email ?? '').toLowerCase()
          const secPatch = canSec
            ? { role: role.value, canCreateKbSpace: canCreateKbCheck.checked }
            : {}
          const body = managed !== null
            ? { ...secPatch, attributes: parsedAttrs.value }
            : { name: name.value.trim(), ...secPatch, departmentId: selectedDepartmentId, attributes: parsedAttrs.value, ...(emailChanged ? { email: trimmedEmail } : {}) }
          if (person) await api('PATCH', '/admin/api/users/' + person.id, body)
          else await api('POST', '/admin/api/users', { ...body, email: email.value.trim(), ...(passwordInput && passwordInput.value !== '' ? { password: passwordInput.value, mustChangePassword: true } : {}) })
          toast(person ? (emailChanged ? t('已保存，该成员需使用新邮箱重新登录') : t('已保存')) : tf('已添加 {name}', { name: name.value.trim() }))
          close(true)
          void ctx.refresh()
        })
      } })
      return {
        body: [
          managed !== null && callout('info', tf('姓名、邮箱与部门由{source}通讯录同步，此处仅可调整角色与扩展属性', { source: managed })),
          field(t('姓名'), name, null, nameError),
          field(t('邮箱'), email, emailLockedBySec ? t('仅安全保密管理员可修改已有成员邮箱') : managed !== null ? null : person ? t('修改邮箱后，该成员需使用新邮箱重新登录客户端与控制台') : t('需与企业登录邮箱一致'), emailError),
          field(t('部门'), departmentControl, t('决定适用的部门场景包')),
          field(t('角色'), role, roleLocked ? roleLockReason : t('系统管理员管理配置，安全保密管理员管理策略与权限，安全审计员只读查审计')),
          h('label', { class: 'check' + (initialCanCreateKb ? ' on' : '') }, canCreateKbCheck, h('div', {}, h('div', { class: 'check-title' }, t('允许自助创建知识库')), h('div', { class: 'check-desc' }, t('受数量上限约束，创建后自动成为该知识库管理员')))),
          passwordInput && field(t('初始密码（可选）'), passwordInput, t('设置后成员可使用账号密码登录，且首次登录须修改密码'), passwordError),
          field(t('扩展属性（可选）'), attrsInput, attrsLockedBySec ? t('仅安全保密管理员可修改特权成员属性') : t('每行一条，格式为 属性名=属性值（如 employee_id=E10086），可用于 OIDC 同步展示或 MCP 代理透传'), attrsError),
        ].filter(Boolean),
        actions: [button(t('取消'), { onclick: () => { close() } }), save],
      }
    },
  })
}

// ---------- import ----------

const MAX_CSV_BYTES = 2_000_000
const MAX_CSV_ROWS = 5_001
const MAX_CSV_COLS = 50

function parseCsv(text: string): ParsedCsv {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let truncatedRows = false
  let truncatedCols = false
  const pushRow = (): void => {
    if (!row.some(value => value.trim() !== '')) return
    if (rows.length >= MAX_CSV_ROWS) {
      truncatedRows = true
      return
    }
    rows.push(row)
  }
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1 }
      else if (char === '"') quoted = false
      else cell += char
    } else if (char === '"') quoted = true
    else if (char === ',') {
      if (row.length < MAX_CSV_COLS) row.push(cell)
      else truncatedCols = true
      cell = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      if (row.length < MAX_CSV_COLS) row.push(cell)
      else truncatedCols = true
      cell = ''
      pushRow()
      if (truncatedRows) { row = []; break }
      row = []
    } else cell += char
  }
  if (!truncatedRows) {
    if (row.length < MAX_CSV_COLS) row.push(cell)
    else truncatedCols = true
    pushRow()
  }
  return { rows, truncatedRows, truncatedCols }
}

function csvEscapeCell(value: string | null | undefined): string {
  const raw = String(value ?? '')
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(raw) ? "'" + raw : raw
  return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe
}

function generatedCredentialsDialog(credentials: readonly ImportCredentialItem[]): Promise<unknown> {
  let exported = false
  const buildCsv = (): string => '\uFEFF' + [
    ['name', 'email', 'initial_password'],
    ...credentials.map(item => [item.name, item.email, item.password]),
  ].map(row => row.map(csvEscapeCell).join(',')).join('\r\n') + '\r\n'
  const download = (): void => {
    exported = true
    const blob = new Blob([buildCsv()], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = h('a', { href: url, download: 'initial-passwords.csv' })
    link.click()
    setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
  }
  return openDialog({
    title: t('一次性初始密码分发清单'),
    wide: true,
    isDirty: () => !exported,
    build: (close) => ({
      body: [
        callout('warn', t('以下随机初始密码仅展示这一次，关闭弹窗后服务端不会保留明文。请立即导出 CSV 并通过可信渠道分发给对应员工，成员首次登录将被强制修改密码。')),
        table([
          { label: t('姓名'), cell: item => item.name },
          { label: t('邮箱'), cell: item => item.email },
          { label: t('初始密码'), cell: item => h('code', { class: 'mono' }, item.password) },
        ], credentials),
      ],
      actions: [
        button(t('复制清单'), {
          iconName: 'copy',
          onclick: () => {
            void (async () => {
              try {
                const lines = credentials.map(item => `${item.name}\t${item.email}\t${item.password}`).join('\n')
                await navigator.clipboard.writeText(lines)
                exported = true
                toast(t('已复制初始密码清单'))
              } catch (_clipboardErr) {
                toast(t('无法写入剪贴板，请使用「下载 CSV 凭证清单」保存'), 'bad')
              }
            })()
          },
        }),
        button(t('下载 CSV 凭证清单'), { kind: 'primary', iconName: 'download', onclick: download }),
        button(t('我已保存，关闭'), { onclick: () => { exported = true; close() } }),
      ],
    }),
  })
}

function importDialog(
  ctx: MembersPageContext,
  users: readonly MemberUserRecord[] = [],
  deptPath: (deptId: string | null | undefined) => string = () => '',
): Promise<boolean | undefined> {
  const text = h('textarea', { class: 'code csv-paste-area', rows: 8, placeholder: t('name,email,department,role\n张三,zhangsan@example.com,财务部/应付组,member') })
  const preview = h('div')
  const file = h('input', { type: 'file', accept: '.csv,text/csv', class: 'hidden' })
  const canSec = ctx.canManageSecurity()
  const threeAdmin = ctx.me.organization?.threeAdminMode === true
  const passwordLoginMode = ctx.me.organization?.passwordLoginMode ?? (ctx.me.organization?.passwordLoginEnabled ? 'all' : 'off')
  let generatePasswords = canSec && passwordLoginMode === 'all'
  const genPwBox = canSec && passwordLoginMode !== 'off'
    ? h('label', { class: 'check' + (generatePasswords ? ' on' : '') },
      h('input', {
        type: 'checkbox',
        checked: generatePasswords,
        onchange: (event: Event) => {
          if (!(event.target instanceof HTMLInputElement)) return
          generatePasswords = event.target.checked
          event.target.closest('.check')?.classList.toggle('on', generatePasswords)
        },
      }),
      h('div', {},
        h('div', { class: 'check-title' }, t('为新导入成员自动生成随机初始密码')),
        h('div', { class: 'check-desc' }, t('导入完成后弹出一次性分发清单（可导出 CSV），成员首次登录将被强制修改密码'))))
    : null
  const existingMap = new Map<string, SimulatedMember>()
  for (const user of users) {
    if (user.email) {
      existingMap.set(user.email.toLowerCase(), {
        name: user.name,
        role: user.role,
        department: deptPath(user.department_id) || '',
        source: user.source ?? null,
        attributes: { ...(user.attributes ?? {}) },
      })
    }
  }
  let pendingDemotions: UpdateImportRow[] = []
  let checkTimer: ReturnType<typeof setTimeout> | null = null
  const dialogPromise = openDialog<boolean>({
    title: t('导入成员'),
    wide: true,
    isDirty: () => text.value !== '',
    build: (close) => {
      let runCheck = (): void => {}
      const run = button(t('导入'), { kind: 'primary', disabled: true, onclick: () => {
        void (async () => {
          if (checkTimer !== null) {
            clearTimeout(checkTimer)
            checkTimer = null
            runCheck()
          }
          if (run.disabled) return
          if (pendingDemotions.length > 0) {
            const names = pendingDemotions.map(item => item.name).join('、')
            const confirmed = await confirmAction({
              title: t('调整管理员角色？'),
              text: tf('本次导入将把 {names} 从管理员调整为其他角色，是否继续？', { names }),
              confirmLabel: t('确认导入'),
            })
            if (!confirmed) return
          }
          await busy(run, async () => {
            const endpoint = generatePasswords ? '/admin/api/users/import?generatePasswords=1' : '/admin/api/users/import'
            const result = await api<ImportUsersResponse>('POST', endpoint, text.value, { timeoutMs: 0 })
            toast(tf('新增 {created} 人，更新 {updated} 人', { created: result.created, updated: result.updated }) + (result.errors.length ? tf('，{n} 行没有导入', { n: result.errors.length }) : ''), result.errors.length ? 'bad' : '')
            close(true)
            void ctx.refresh()
            if (Array.isArray(result.credentials) && result.credentials.length > 0) {
              void generatedCredentialsDialog(result.credentials)
            }
          })
        })()
      } })
      const downloadTemplate = (): void => {
        const csv = '\uFEFF' + t('name,email,department,role\n张三,zhangsan@example.com,财务部/应付组,member') + '\n'
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = h('a', { href: url, download: 'members-template.csv' })
        a.click()
        setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
      }
      const check = (): void => {
        pendingDemotions = []
        if (new Blob([text.value]).size > MAX_CSV_BYTES) {
          preview.replaceChildren(callout('bad', t('CSV 文件超过 2 MB 上限，请拆分后导入')))
          run.disabled = true
          run.textContent = t('导入')
          return
        }
        const parsed = parseCsv(text.value.replace(/^\uFEFF/, ''))
        const rows = parsed.rows
        if (parsed.truncatedRows) {
          preview.replaceChildren(callout('bad', t('CSV 超过 5000 行上限，请拆分后导入')))
          run.disabled = true
          run.textContent = t('导入')
          return
        }
        const rawHeader = (rows[0] ?? []).map(cell => cell.trim())
        const header = rawHeader.map(cell => cell.toLowerCase())
        const col = (name: string): number => header.indexOf(name)
        if (rows.length === 0) { preview.replaceChildren(); run.disabled = true; run.textContent = t('导入'); pendingDemotions = []; return }
        if (col('name') < 0 || col('email') < 0) {
          preview.replaceChildren(callout('bad', t('第一行必须是列名，至少包含 name 和 email')))
          run.disabled = true
          run.textContent = t('导入')
          pendingDemotions = []
          return
        }
        const attrCols: Array<{ key: string; index: number }> = []
        for (let i = 0; i < rawHeader.length; i += 1) {
          const rawCol = rawHeader[i] ?? ''
          const lowerCol = header[i] ?? ''
          if (lowerCol.startsWith('attr:')) {
            const key = rawCol.slice(5).trim()
            if (!ATTR_KEY_RE.test(key)) {
              preview.replaceChildren(callout('bad', tf('属性列名「{col}」无效，须以字母开头（仅含字母、数字和 . _ -）', { col: rawCol })))
              run.disabled = true
              run.textContent = t('导入')
              pendingDemotions = []
              return
            }
            attrCols.push({ key, index: i })
          }
        }
        const empCol = col('employee_id')
        if (empCol >= 0 && !attrCols.some(item => item.key === 'employee_id')) {
          attrCols.push({ key: 'employee_id', index: empCol })
        }
        const body = rows.slice(1)
        const simulated = new Map<string, SimulatedMember>(Array.from(existingMap.entries(), ([email, info]) => [email, { ...info, attributes: { ...info.attributes } }]))
        const badRows: BadImportRow[] = []
        const addRows: AddImportRow[] = []
        const updateRows: UpdateImportRow[] = []
        const unchangedRows: UnchangedImportRow[] = []
        const hasControlChar = (value: string): boolean => {
          for (let i = 0; i < value.length; i += 1) {
            const code = value.charCodeAt(i)
            if (code < 32 || code === 127) return true
          }
          return false
        }
        const nameCol = col('name')
        const emailCol = col('email')
        const deptCol = col('department')
        const roleCol = col('role')
        for (const [index, row] of body.entries()) {
          const rowNum = index + 2
          const name = (row[nameCol] ?? '').trim()
          const rawEmail = (row[emailCol] ?? '').trim()
          const email = rawEmail.toLowerCase()
          const rawDept = deptCol >= 0 ? (row[deptCol] ?? '').trim() : ''
          const rawRole = roleCol >= 0 ? (row[roleCol] ?? '').trim().toLowerCase() : ''
          const rowAttrs: Record<string, string> = {}
          let badAttr = ''
          for (const attrCol of attrCols) {
            const val = (row[attrCol.index] ?? '').trim()
            if (val === '') continue
            if (val.length > 256 || hasControlChar(val)) {
              badAttr = t('属性值无效')
              break
            }
            rowAttrs[attrCol.key] = val
          }
          const validRoles = ['member', 'admin', 'sysadmin', 'secadmin', 'auditor']
          const existingForRole = simulated.get(email)
          let issue = ''
          if (!EMAIL_RE.test(email)) issue = t('邮箱无效')
          else if (rawRole !== '' && !validRoles.includes(rawRole)) issue = t('角色无效')
          else if (threeAdmin && rawRole === 'admin') issue = t('三员分立模式下禁用普通管理员角色')
          else if (!canSec && rawRole !== '' && (existingForRole === undefined ? rawRole !== 'member' : rawRole !== existingForRole.role)) issue = t('仅安全保密管理员可分配或修改角色')
          else if (badAttr !== '') issue = badAttr
          else if (!simulated.has(email) && name === '') issue = t('缺少姓名')
          else if (!simulated.has(email) && Object.keys(rowAttrs).length > 32) issue = t('扩展属性超过 32 项上限')
          if (issue !== '') {
            badRows.push({ rowNum, name, email: rawEmail, department: rawDept, role: rawRole, issue })
            continue
          }
          const existing = simulated.get(email)
          if (existing === undefined) {
            const role = rawRole || 'member'
            simulated.set(email, { name, role, department: rawDept, source: null, attributes: { ...rowAttrs } })
            addRows.push({ rowNum, name, email: rawEmail, department: rawDept, role })
            continue
          }
          if (Object.keys(rowAttrs).length > 0 && Object.keys({ ...existing.attributes, ...rowAttrs }).length > 32) {
            badRows.push({ rowNum, name: name || existing.name, email: rawEmail, department: rawDept, role: rawRole, issue: t('扩展属性超过 32 项上限') })
            continue
          }
          const changes: string[] = []
          if (existing.source === null) {
            if (name !== '' && name !== existing.name) {
              changes.push(tf('姓名：{from} → {to}', { from: existing.name, to: name }))
              existing.name = name
            }
            if (rawDept !== '' && rawDept !== existing.department) {
              changes.push(tf('部门：{from} → {to}', { from: existing.department || '—', to: rawDept }))
              existing.department = rawDept
            }
          }
          let demotesAdmin = false
          const isAdminRole = (r: string): boolean => r === 'admin' || r === 'sysadmin' || r === 'secadmin'
          if (rawRole !== '' && rawRole !== existing.role) {
            if (isAdminRole(existing.role)) demotesAdmin = true
            changes.push(tf('角色：{from} → {to}', { from: roleLabel(existing.role), to: roleLabel(rawRole) }))
            existing.role = rawRole
          }
          for (const [k, v] of Object.entries(rowAttrs)) {
            if (existing.attributes[k] !== v) {
              changes.push(tf('{key}：{from} → {to}', { key: k, from: existing.attributes[k] || '—', to: v }))
              existing.attributes[k] = v
            }
          }
          if (changes.length > 0) {
            updateRows.push({ rowNum, name: existing.name, email: rawEmail, changes, demotesAdmin })
          } else {
            unchangedRows.push({ rowNum, name: existing.name, email: rawEmail })
          }
        }
        pendingDemotions = updateRows.filter(item => item.demotesAdmin)
        const actionTotal = addRows.length + updateRows.length
        run.disabled = actionTotal === 0
        if (addRows.length > 0 && updateRows.length > 0) run.textContent = tf('新增 {add} 人，更新 {update} 人', { add: addRows.length, update: updateRows.length })
        else if (addRows.length > 0) run.textContent = tf('新增 {n} 人', { n: addRows.length })
        else if (updateRows.length > 0) run.textContent = tf('更新 {n} 人', { n: updateRows.length })
        else run.textContent = t('导入')

        const children: Node[] = []
        const pushChild = (node: Child): void => {
          if (node instanceof Node) children.push(node)
        }
        if (parsed.truncatedCols) pushChild(callout('warn', tf('部分行超过 {n} 列上限，超出列已忽略', { n: MAX_CSV_COLS })))
        if (badRows.length > 0) pushChild(callout('warn', tf('{n} 行格式有误，将自动跳过', { n: badRows.length })))
        if (pendingDemotions.length > 0) {
          pushChild(callout('warn', tf('以下 {n} 位管理员将被调整为非管理员角色：{names}（导入前需确认）', {
            n: pendingDemotions.length,
            names: pendingDemotions.map(item => item.name).join('、'),
          })))
        }
        pushChild(callout('info', tf('共 {total} 行：新增 {add} 人，更新 {update} 人，无变化 {same} 人（已有成员的空字段保持不变）', {
          total: body.length, add: addRows.length, update: updateRows.length, same: unchangedRows.length,
        })))

        if (badRows.length > 0) {
          pushChild(h('h4', {}, tf('以下 {n} 行格式有误（将跳过）', { n: badRows.length })))
          pushChild(table([
            { label: t('行号'), className: 'num', cell: item => String(item.rowNum) },
            { label: t('姓名'), cell: item => item.name || '—' },
            { label: t('邮箱'), cell: item => item.email || '—' },
            { label: t('问题'), cell: item => badge(item.issue, 'bad') },
          ], badRows.slice(0, 50)))
          if (badRows.length > 50) {
            pushChild(h('p', { class: 'muted' }, tf('另有 {n} 行异常未展开', { n: badRows.length - 50 })))
          }
        }
        if (updateRows.length > 0) {
          pushChild(h('h4', {}, tf('将更新 {n} 位已有成员', { n: updateRows.length })))
          pushChild(table([
            { label: t('行号'), className: 'num', cell: item => String(item.rowNum) },
            { label: t('成员'), cell: item => h('div', {}, h('div', { class: 'cell-title' }, item.name), h('div', { class: 'cell-sub' }, item.email)) },
            { label: t('变更内容'), className: 'wrap', cell: item => h('div', { class: 'title-line' }, item.changes.join('；'), item.demotesAdmin && badge(t('降级管理员'), 'warn')) },
          ], updateRows.slice(0, 50)))
          if (updateRows.length > 50) {
            pushChild(h('p', { class: 'muted' }, tf('另有 {n} 行更新未展开', { n: updateRows.length - 50 })))
          }
        }
        if (addRows.length > 0) {
          pushChild(h('h4', {}, tf('将新增 {n} 位成员', { n: addRows.length })))
          pushChild(table([
            { label: t('行号'), className: 'num', cell: item => String(item.rowNum) },
            { label: t('姓名'), cell: item => item.name },
            { label: t('邮箱'), cell: item => item.email },
            { label: t('部门'), cell: item => item.department || '—' },
            { label: t('角色'), cell: item => roleLabel(item.role) },
          ], addRows.slice(0, 50)))
          if (addRows.length > 50) {
            pushChild(h('p', { class: 'muted' }, tf('另有 {n} 行新增未展开', { n: addRows.length - 50 })))
          }
        }
        preview.replaceChildren(...children)
      }
      runCheck = check
      text.addEventListener('input', () => {
        if (checkTimer !== null) clearTimeout(checkTimer)
        checkTimer = setTimeout(() => { checkTimer = null; check() }, 250)
      })
      file.addEventListener('change', () => {
        void (async () => {
          try {
            const chosen = file.files?.[0]
            if (!chosen) return
            if (chosen.size > MAX_CSV_BYTES) {
              toast(t('CSV 文件超过 2 MB 上限，请拆分后导入'), 'bad')
              file.value = ''
              return
            }
            text.value = await chosen.text()
            check()
          } catch (error) {
            toast(errorMessage(error), 'bad')
          }
        })()
      })
      return {
        body: [
          h('p', { class: 'muted' }, t('首行需为列名（name、email、department、role，可选 employee_id 或 attr:键名）。部门支持用「/」表示多级并自动创建；已有成员仅更新非空字段，留空保持不变，新成员默认角色为 member')),
          h('div', { class: 'inline-add' },
            button(t('选择 CSV 文件'), { iconName: 'upload', onclick: () => { file.click() } }),
            button(t('下载 CSV 模板'), { kind: 'ghost', iconName: 'download', onclick: downloadTemplate }),
            file),
          genPwBox,
          text, preview,
        ],
        actions: [button(t('取消'), { onclick: () => { close() } }), run],
      }
    },
  })
  void dialogPromise.finally(() => {
    if (checkTimer !== null) {
      clearTimeout(checkTimer)
      checkTimer = null
    }
  })
  return dialogPromise
}

// ---------- detail ----------

function passwordDialog(
  ctx: MembersPageContext,
  person: MemberUserRecord,
  options: PasswordDialogOptions = {},
): Promise<boolean | undefined> {
  const isSelf = options.isSelf === true
  const pwError = h('div', { class: 'error', role: 'alert' })
  const confirmError = h('div', { class: 'error', role: 'alert' })
  const pwInput = h('input', { type: 'password', autocomplete: 'new-password', oninput: () => { setFieldError(pwInput, pwError, '') } })
  const confirmInput = h('input', { type: 'password', autocomplete: 'new-password', oninput: () => { setFieldError(confirmInput, confirmError, '') } })
  let mustChange = !isSelf
  const mustChangeBox = isSelf ? null : h('label', { class: 'check on' },
    h('input', {
      type: 'checkbox',
      checked: true,
      onchange: (e: Event) => {
        if (!(e.target instanceof HTMLInputElement)) return
        mustChange = e.target.checked
        e.target.closest('.check')?.classList.toggle('on', mustChange)
      },
    }),
    h('div', {}, h('div', { class: 'check-title' }, t('首次登录强制修改密码')), h('div', { class: 'check-desc' }, t('成员使用此密码登录后须立即设置个人新密码'))))
  return openDialog<boolean>({
    title: person.has_password ? tf('重置 {name} 的密码', { name: person.name }) : tf('为 {name} 设置密码', { name: person.name }),
    isDirty: () => pwInput.value !== '' || confirmInput.value !== '',
    build: (close) => {
      const save = button(t('保存'), {
        kind: 'primary',
        onclick: () => {
          void busy(save, async () => {
            const pw = pwInput.value
            const weak = pw.length < 8 || pw.length > 128 || !/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)
            if (setFieldError(pwInput, pwError, weak ? t('密码须为 8–128 位，且同时包含英文字母与数字') : '')) { pwInput.focus(); return }
            if (setFieldError(confirmInput, confirmError, confirmInput.value !== pw ? t('两次输入的密码不一致') : '')) { confirmInput.focus(); return }
            await api('POST', '/admin/api/users/' + person.id + '/password', { password: pw, mustChangePassword: mustChange })
            close(true)
            if (isSelf) {
              ctx.handleSelfPasswordReset()
            } else {
              toast(t('已保存登录密码'))
              void ctx.refresh()
            }
          })
        },
      })
      const clearBtn = person.has_password && !isSelf
        ? button(t('清除本地密码'), {
          kind: 'danger-outline',
          onclick: () => {
            void (async () => {
              if (!await confirmAction({ title: tf('清除 {name} 的本地密码？', { name: person.name }), text: t('清除后该成员将无法使用账号密码登录，仍可通过企业 SSO 登录'), confirmLabel: t('清除') })) return
              await busy(clearBtn, async () => {
                await api('DELETE', '/admin/api/users/' + person.id + '/password')
                toast(t('已清除本地密码'))
                close(true)
                void ctx.refresh()
              })
            })()
          },
        })
        : null
      return {
        body: [
          isSelf && callout('info', t('为当前账号设置本地密码后将撤销当前控制台会话，请使用新密码重新登录')),
          person.source && callout('info', t('该成员来自企业通讯录，设置本地密码后仅在账号密码登录启用时作为兜底登录凭据')),
          field(t('新密码'), pwInput, t('密码须为 8–128 位，且同时包含英文字母与数字'), pwError),
          field(t('确认密码'), confirmInput, null, confirmError),
          mustChangeBox,
        ].filter(Boolean),
        actions: [clearBtn, button(t('取消'), { onclick: () => { close() } }), save].filter(Boolean),
      }
    },
  })
}

export async function renderDetail(ctx: MembersPageContext, id: string, tab = 'config'): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [users, departments, devices, events, profiles, bindings, workspacesResp] = await Promise.all([
    api<MemberUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<DeviceRecord[]>('GET', '/admin/api/devices', undefined, reqOpts),
    ctx.canViewAudit() ? api<MemberAuditEvent[]>('GET', '/admin/api/audit?limit=50&actor=' + encodeURIComponent(id), undefined, reqOpts).catch((): MemberAuditEvent[] => []) : Promise.resolve<MemberAuditEvent[]>([]),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    api<WebWorkspaceListResponse>('GET', '/admin/api/workspaces?userId=' + encodeURIComponent(id), undefined, reqOpts).catch((): WebWorkspaceListResponse => ({ workspaces: [], orchestratorConfigured: false })),
  ])
  const memberWorkspaces = (workspacesResp.workspaces ?? []).filter((ws) => ws.userId === id)
  const person = users.find(user => user.id === id)
  if (!person) throw new Error(t('未找到该成员'))
  const path = departmentPaths(departments)
  const mine = devices.filter(device => device.user_id === id)
  const activeDevices = mine.filter(device => device.status === 'active')
  const latestSeen = memberWorkspaces.reduce(
    (max, ws) => Math.max(max, ws.lastActiveAt ? (Date.parse(ws.lastActiveAt) || 0) : 0),
    mine.reduce((max, device) => Math.max(max, device.last_seen_at || 0), 0),
  )
  const effectiveProfiles = effectiveProfilesForUser(person, profiles, bindings, departments)
  const writable = ctx.canWrite()
  const secWritable = ctx.canManageSecurity()
  const isSelf = person.id === ctx.me.id
  const threeAdmin = ctx.me.organization?.threeAdminMode === true
  const activeRoleCounts = { admin: 0, sysadmin: 0, secadmin: 0, auditor: 0 }
  for (const user of users) {
    if (user.status === 'active' && (user.role === 'admin' || user.role === 'sysadmin' || user.role === 'secadmin' || user.role === 'auditor')) {
      activeRoleCounts[user.role] += 1
    }
  }
  const activeAdminCount = activeRoleCounts.admin + activeRoleCounts.sysadmin + activeRoleCounts.secadmin
  const isLastActiveAdmin = (person.role === 'admin' || person.role === 'sysadmin' || person.role === 'secadmin') && person.status === 'active' && activeAdminCount <= 1
  const lastThreeRoleReason = threeAdmin && person.status === 'active'
    ? (person.role === 'sysadmin' && activeRoleCounts.sysadmin <= 1
      ? t('三员分立模式下至少需要保留一位在职系统管理员')
      : person.role === 'secadmin' && activeRoleCounts.secadmin <= 1
        ? t('三员分立模式下至少需要保留一位在职安全保密管理员')
        : person.role === 'auditor' && activeRoleCounts.auditor <= 1
          ? t('三员分立模式下至少需要保留一位在职安全审计员')
          : '')
    : ''
  const roleLocked = (isSelf && (person.role === 'admin' || person.role === 'sysadmin' || person.role === 'secadmin')) || isLastActiveAdmin || lastThreeRoleReason !== ''
  const roleLockReason = isSelf
    ? t('不能取消自己的管理员角色')
    : (lastThreeRoleReason || t('组织至少需要保留一位在职管理员'))
  const disableBlocked = isSelf || isLastActiveAdmin || lastThreeRoleReason !== ''
  const disableReason = isSelf
    ? t('不能停用自己的账号')
    : (lastThreeRoleReason || t('组织至少需要保留一位在职管理员'))
  const isDirect = ctx.me.gateway === 'direct'
  const validTabs = ['config', 'security', 'devices', ...(isDirect ? ['usage'] : []), ...(ctx.canViewAudit() ? ['activity'] : [])]
  let currentTab = validTabs.includes(tab) ? tab : 'config'
  const scope = '#/members/' + encodeURIComponent(id)

  const preview = h('div', {}, skeletonList(3))
  const securityHost = h('div', {}, skeletonList(3))
  const usageHost = h('div', {}, skeletonList(3))
  const usageStatValue = h('span', {}, '…')
  const usageStatSub = h('span', {}, t('正在读取…'))
  const assignPersonal = (): void => {
    void assignTargetProfilesDialog(ctx, { targetType: 'user', targetId: person.id, targetName: person.name })
  }

  const toggleStatus = async (node: HTMLButtonElement): Promise<void> => {
    const disabling = person.status === 'active'
    if (disabling) {
      const ok = await confirmAction({
        title: tf('停用「{name}」？', { name: person.name }),
        text: tf('将立即退出 {name} 的所有登录会话，并吊销其访问密钥与全部设备；在线设备将自动清除组织配置，个人会话记录会保留', { name: person.name }),
        confirmLabel: t('停用'),
      })
      if (!ok) return
    }
    await busy(node, async () => {
      await api('PATCH', '/admin/api/users/' + id, { status: disabling ? 'disabled' : 'active' })
      toast(disabling ? tf('已停用 {name}', { name: person.name }) : tf('已恢复 {name}，成员可重新登录', { name: person.name }))
      void ctx.refresh()
    })
  }

  const deptPathText = path(person.department_id)
  const latestEvent = events[0]
  const hero = h('section', { class: 'member-hero' },
    h('div', { class: 'member-hero-top' },
      h('span', { class: 'avatar member-hero-avatar' }, initials(person.name)),
      h('div', { class: 'member-hero-info' },
        h('div', { class: 'title-line' },
          h('h1', {}, person.name),
          roleBadge(person.role),
          statusBadge(person.status),
          person.source && badge(SOURCE_LABEL[person.source] ?? person.source, 'plain'),
          person.has_password && badge(t('已设密码'), 'plain'),
          person.must_change_password && badge(t('待首次改密'), 'warn'),
          person.locked_until && person.locked_until > Date.now() && badge(t('登录已锁定'), 'bad')),
        h('div', { class: 'member-hero-meta' },
          h('span', { class: 'member-hero-meta-item' },
            icon('folder'),
            deptPathText && person.department_id
              ? h('a', { href: '#/members?department=' + encodeURIComponent(person.department_id) }, deptPathText)
              : h('span', { class: 'faint' }, t('未分配部门'))),
          h('span', { class: 'member-hero-meta-item' },
            icon('user'),
            person.email ? person.email : h('span', { class: 'faint' }, t('未设置邮箱'))),
          ...Object.entries(person.attributes ?? {}).map(([k, v]) => h('span', { class: 'member-hero-meta-item mono', 'data-tooltip': k + '=' + v }, k + ': ' + v)))),
      (writable || secWritable) && h('div', { class: 'member-hero-actions' },
        button(t('编辑'), { iconName: 'edit', onclick: () => { void memberDialog(ctx, departments, path, person, '', { isLastActiveAdmin, roleLocked, roleLockReason }) } }),
        person.email && (isSelf && person.has_password
          ? button(t('修改密码'), { iconName: 'key', onclick: () => { ctx.changeOwnPassword() } })
          : secWritable && button(person.has_password ? t('重置密码') : t('设置密码'), { iconName: 'key', onclick: () => { void passwordDialog(ctx, person, { isSelf }) } })),
        secWritable && person.locked_until && person.locked_until > Date.now() && button(t('解除锁定'), {
          onclick: (event: MouseEvent) => {
            if (!(event.currentTarget instanceof HTMLButtonElement)) return
            void busy(event.currentTarget, async () => {
              await api('POST', '/admin/api/users/' + id + '/unlock')
              toast(t('已解除账号锁定'))
              void ctx.refresh()
            })
          },
        }),
        secWritable && (person.status === 'active'
          ? disableBlocked
            ? h('span', { class: 'tooltip-wrap', 'data-tooltip': disableReason }, button(t('停用'), { kind: 'danger-outline', iconName: 'ban', disabled: true }))
            : button(t('停用'), { kind: 'danger-outline', iconName: 'ban', onclick: (event: MouseEvent) => { if (event.currentTarget instanceof HTMLButtonElement) void toggleStatus(event.currentTarget) } })
          : button(t('恢复'), { iconName: 'refresh', onclick: (event: MouseEvent) => { if (event.currentTarget instanceof HTMLButtonElement) void toggleStatus(event.currentTarget) } })))),
    h('div', { class: 'member-hero-stats' },
      h('div', { class: 'member-stat' },
        h('div', { class: 'member-stat-label' }, t('生效场景包')),
        h('div', { class: 'member-stat-value' },
          effectiveProfiles.length === 0 && person.status === 'active'
            ? badge(t('未分配'), 'warn')
            : tf('{n} 个', { n: effectiveProfiles.length })),
        h('div', { class: 'member-stat-sub' },
          effectiveProfiles.length > 0
            ? effectiveProfiles.map(item => item.profile.name).slice(0, 2).join('、')
            : t('暂无生效策略'))),
      h('div', { class: 'member-stat' },
        h('div', { class: 'member-stat-label' }, t('已接入设备')),
        h('div', { class: 'member-stat-value num' }, tf('{n} 台', { n: activeDevices.length })),
        h('div', { class: 'member-stat-sub' },
          memberWorkspaces.length > 0
            ? (activeDevices.length > 0
                ? tf('含历史共 {n} 台 · {w} 个云端工作区', { n: mine.length, w: memberWorkspaces.length })
                : tf('含 {w} 个云端工作区', { w: memberWorkspaces.length }))
            : (activeDevices.length > 0 ? tf('含历史记录共 {n} 台', { n: mine.length }) : t('暂无在用设备')))),
      h('div', { class: 'member-stat' },
        h('div', { class: 'member-stat-label' }, t('最后在线')),
        h('div', { class: 'member-stat-value' }, latestSeen ? timeCell(latestSeen) : t('从未')),
        h('div', { class: 'member-stat-sub' }, latestSeen ? absolute(latestSeen) : t('尚未登录客户端'))),
      isDirect
        ? h('div', { class: 'member-stat' },
          h('div', { class: 'member-stat-label' }, t('近 30 天费用')),
          h('div', { class: 'member-stat-value num' }, usageStatValue),
          h('div', { class: 'member-stat-sub' }, usageStatSub))
        : h('div', { class: 'member-stat' },
          h('div', { class: 'member-stat-label' }, t('最近活动')),
          h('div', { class: 'member-stat-value' }, latestEvent ? relative(latestEvent.at) : t('暂无')),
          h('div', { class: 'member-stat-sub' }, latestEvent ? actionLabel(latestEvent.action) : t('暂无活动记录')))))

  const tabItems = [
    { id: 'config', label: t('策略与配置'), href: scope },
    { id: 'security', label: t('安全策略'), href: scope + '/security' },
    { id: 'devices', label: t('设备'), href: scope + '/devices', count: mine.length + memberWorkspaces.length },
    ...(isDirect ? [{ id: 'usage', label: t('用量与额度'), href: scope + '/usage' }] : []),
    ...(ctx.canViewAudit() ? [{ id: 'activity', label: t('最近活动'), href: scope + '/activity', count: events.length }] : []),
  ]

  const tabBarHost = h('div')
  const tabBodyHost = h('div')
  let desiredStatePromise: Promise<void> | undefined
  let securityPromise: Promise<void> | undefined
  let usageDetailPromise: Promise<void> | undefined
  let summaryPromise: Promise<MemberUsageSummary> | undefined

  const ensureSecurityEffective = (): void => {
    if (securityPromise) return
    securityPromise = api<EffectiveSecurityResponse>('GET', '/admin/api/security/effective/' + encodeURIComponent(id), undefined, reqOpts).then((data) => {
      if (ctx.signal?.aborted) return
      securityHost.replaceChildren(panel({
        title: t('成员生效安全策略'),
        description: t('结合租户默认规则、部门或成员覆盖与场景包配置后的最终生效结果'),
        actions: [h('a', { class: 'btn small ghost', href: '#/security' }, t('前往安全防护'))],
        body: renderEffectiveSecuritySummary(data),
      }))
    }, (error: unknown) => {
      if (isAbortError(error) || ctx.signal?.aborted) return
      securityPromise = undefined
      securityHost.replaceChildren(callout('bad', errorMessage(error)))
    })
  }

  const ensureDesiredState = (): void => {
    if (desiredStatePromise) return
    desiredStatePromise = api<DesiredState>('GET', '/admin/api/users/' + id + '/desired-state', undefined, reqOpts).then((state) => {
      if (ctx.signal?.aborted) return
      preview.replaceChildren(summarizeState(state, person.id))
    }, (error: unknown) => {
      if (isAbortError(error) || ctx.signal?.aborted) return
      desiredStatePromise = undefined
      preview.replaceChildren(callout('bad', errorMessage(error)))
    })
  }

  const ensureUsageDetail = (): void => {
    if (!isDirect || usageDetailPromise) return
    usageDetailPromise = loadMemberUsage(ctx, person, departments, users, summaryPromise, reqOpts).then(({ node }) => {
      if (ctx.signal?.aborted) return
      usageHost.replaceChildren(node)
    }, (error: unknown) => {
      if (isAbortError(error) || ctx.signal?.aborted) return
      usageDetailPromise = undefined
      usageHost.replaceChildren(callout('bad', errorMessage(error)))
    })
  }

  const devicesPanel = panel({
    title: t('设备'),
    description: t('该成员名下已接入的客户端设备与配置同步状态'),
    flush: true,
    body: table([
      { label: t('设备'), cell: device => h('div', {}, h('div', { class: 'title-line' }, h('span', { class: 'cell-title' }, device.hostname || t('未命名设备')), deviceKindBadge(device.device_kind)), h('div', { class: 'cell-sub' }, platformLabel(device))) },
      { label: t('同步状态'), cell: device => { const state = DEVICE_STATE[deviceState(device)]; return badge(state.label, state.tone) } },
      { label: t('配置版本'), cell: device => h('span', { class: 'num', 'data-tooltip': device.applied_revision == null ? null : 'r' + String(device.applied_revision) }, device.applied_revision == null ? '—' : 'r' + String(device.applied_revision)) },
      { label: t('最后在线'), cell: device => timeCell(device.last_seen_at) },
      { label: '', className: 'right', cell: () => h('span', { class: 'row-chevron' }, icon('chevron')) },
    ], mine, { onRow: device => { void deviceDrawer(ctx, device, ctx.me.organization?.revision ?? 0) }, emptyState: empty({ iconName: 'device', title: t('暂无设备') }) }),
  })

  const activityPanel = panel({
    title: t('最近活动'),
    actions: ctx.canViewAudit() ? [h('a', { class: 'btn small ghost', href: '#/audit' }, t('查看完整审计日志'))] : [],
    flush: true,
    body: events.length === 0
      ? empty({ iconName: 'history', title: t('暂无活动记录') })
      : h('ul', { class: 'feed' }, events.slice(0, 30).map(event => h('li', {
        class: 'clickable',
        tabindex: '0',
        onclick: () => {
          void auditEventDrawer(event, {
            title: actionLabel(event.action),
            actor: person.name,
            targetLabel: event.target || '',
            sourceLabel: event.source === 'client' ? t('客户端上报') : t('服务端记录'),
            showAuditLink: ctx.canViewAudit(),
          })
        },
        onkeydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            if (ev.currentTarget instanceof HTMLElement) ev.currentTarget.click()
          }
        },
      },
      h('div', { class: 'feed-icon ' + actionTone(event.action) }, icon('history')),
      h('div', { class: 'feed-text' },
        h('div', {}, actionLabel(event.action)),
        event.target && h('div', { class: 'cell-sub mono' }, event.target)),
      h('div', { class: 'feed-time' }, relative(event.at))))),
  })

  const configPanels = [
    panel({
      title: t('已生效的场景包'),
      description: t('按「全员 → 上级部门 → 所属部门 → 个人」顺序合并，越具体越优先'),
      actions: writable && effectiveProfiles.length > 0 ? [button(t('分配个人场景包'), { kind: 'small', iconName: 'layers', onclick: assignPersonal })] : [],
      flush: true,
      body: table([
        { label: t('场景包'), cell: item => h('a', { class: 'cell-title', href: '#/profiles/' + item.profile.id }, item.profile.name) },
        { label: t('来源'), cell: item => badge(
          item.sourceType === 'tenant' ? t('全员') : item.sourceType === 'user' ? t('个人分配') : tf('部门：{name}', { name: item.sourceName }),
          'plain') },
        { label: '', className: 'right', cell: item => item.sourceType === 'user' && writable
          ? button(t('移除'), { kind: 'small ghost', onclick: (event: MouseEvent) => {
            if (!(event.currentTarget instanceof HTMLButtonElement)) return
            void busy(event.currentTarget, async () => {
              try {
                for (const binding of bindings) {
                  if (binding.profile_id === item.profile.id && binding.target_type === 'user' && binding.target_id === id) {
                    await api('DELETE', '/admin/api/bindings/' + binding.id)
                  }
                }
                toast(t('已取消分配'))
              } finally {
                void ctx.refresh()
              }
            })
          } })
          : h('a', { class: 'btn small ghost', href: '#/profiles/' + item.profile.id + '/assign' }, t('查看分配')) },
      ], effectiveProfiles, {
        emptyState: empty({
          iconName: 'layers',
          title: t('暂未分配场景包'),
          text: t('可分配个人场景包，或为全员、所属部门配置'),
          action: writable && button(t('分配个人场景包'), { kind: 'primary small', iconName: 'layers', onclick: assignPersonal }),
        }),
      }),
    }),
    panel({
      title: t('生效配置'),
      body: preview,
    }),
  ]

  const memberWorkspacesPanel = panel({
    title: t('云端工作区'),
    description: t('该成员名下的托管 Web 工作区或云端虚拟桌面实例'),
    actions: [h('a', { class: 'btn small ghost', href: '#/workspaces' }, t('管理云端工作区'))],
    flush: true,
    body: table([
      { label: t('工作区类型'), cell: (ws) => h('div', { class: 'title-line' }, badge(ws.workspaceKind === 'virtual_desktop' ? t('云端虚拟桌面') : t('Web 工作区'), 'plain'), ws.kindLockedByAdmin === true ? badge(t('类型已锁定'), 'warn') : null) },
      { label: t('状态'), cell: (ws) => { const meta = workspaceStatusMeta(ws.status); return badge(meta.label, meta.tone) } },
      { label: t('配置同步'), cell: (ws) => workspaceSyncBadge(ws) },
      { label: t('工作区地址'), cell: (ws) => h('code', { class: 'mono' }, `/app/${ws.id}/`) },
      { label: t('最近活跃'), className: 'num', cell: (ws) => ws.lastActiveAt ? timestamp(ws.lastActiveAt) : '—' },
    ], memberWorkspaces, {
      emptyState: empty({
        iconName: 'gateway',
        title: t('暂无云端工作区'),
        text: workspacesResp.orchestratorConfigured
          ? t('可在「云端工作区」页面为该成员预创建托管工作区')
          : t('服务端未启用云端工作区编排服务'),
      }),
    }),
  })

  const renderTabBody = (targetTab: string): void => {
    if (targetTab === 'security') {
      tabBodyHost.replaceChildren(securityHost)
      ensureSecurityEffective()
    } else if (targetTab === 'devices') tabBodyHost.replaceChildren(devicesPanel, memberWorkspacesPanel)
    else if (targetTab === 'usage') {
      tabBodyHost.replaceChildren(usageHost)
      ensureUsageDetail()
    } else if (targetTab === 'activity') tabBodyHost.replaceChildren(activityPanel)
    else {
      tabBodyHost.replaceChildren(...configPanels)
      ensureDesiredState()
    }
  }

  const tabsNav = tabs(tabItems, currentTab)
  const tabLinks = [...tabsNav.querySelectorAll('a')]
  tabItems.forEach((item, index) => {
    const link = tabLinks[index]
    if (!link) return
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      if (currentTab === item.id) return
      currentTab = item.id
      tabLinks.forEach((node, idx) => {
        const active = tabItems[idx]?.id === currentTab
        node.classList.toggle('active', active)
        if (active) node.setAttribute('aria-current', 'page')
        else node.removeAttribute('aria-current')
      })
      ctx.replaceHash(item.href)
      renderTabBody(currentTab)
    })
  })
  tabBarHost.replaceChildren(tabsNav)

  ctx.render([{ label: t('成员与身份'), href: '#/members' }, { label: person.name }], [
    person.status !== 'active' ? callout('warn', t('该成员已停用，无法登录且访问密钥已吊销')) : null,
    hero,
    tabBarHost,
    tabBodyHost,
  ])

  if (isDirect) {
    const to = ctx.me.today ?? new Date().toISOString().slice(0, 10)
    summaryPromise = api<MemberUsageSummary>('GET', '/admin/api/usage/summary?' + new URLSearchParams({ from: shiftDay(to, -29), to, user: person.id }).toString(), undefined, reqOpts)
    void summaryPromise.then((summary) => {
      if (ctx.signal?.aborted) return
      usageStatValue.textContent = yuan(summary.totals.costMicros)
      usageStatSub.textContent = tf('{req} 次请求 / {tok} Token', { req: full(summary.totals.requests), tok: compact(summary.totals.tokens) })
    }, (error: unknown) => {
      if (isAbortError(error) || ctx.signal?.aborted) return
      summaryPromise = undefined
      usageStatValue.textContent = '—'
      usageStatSub.textContent = errorMessage(error)
    })
  }

  renderTabBody(currentTab)
}

/** Thirty days of one person's usage, their top models, and every limit that covers them. */
async function loadMemberUsage(
  ctx: MembersPageContext,
  person: MemberUserRecord,
  departments: readonly DepartmentRecord[],
  users: readonly MemberUserRecord[],
  summaryPromise: Promise<MemberUsageSummary> | undefined,
  reqOpts: { signal: AbortSignal } | undefined,
): Promise<{ summary: MemberUsageSummary; node: HTMLDivElement }> {
  const to = ctx.me.today ?? new Date().toISOString().slice(0, 10)
  const [summary, status, catalog, mcps, allQuotas] = await Promise.all([
    summaryPromise ?? api<MemberUsageSummary>('GET', '/admin/api/usage/summary?' + new URLSearchParams({ from: shiftDay(to, -29), to, user: person.id }).toString(), undefined, reqOpts),
    api<MemberQuotaStatusItem[]>('GET', '/admin/api/users/' + person.id + '/quotas', undefined, reqOpts),
    api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts),
    api<QuotaMcpItem[]>('GET', '/admin/api/mcps', undefined, reqOpts),
    api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts).catch((): QuotaOverviewItem[] | null => null),
  ])
  const modelName = new Map(catalog.models.map(model => [model.id, model.name ?? model.id]))
  const mcpName = new Map(mcps.map(item => [item.id, item.title]))
  const people = new Map(users.map(user => [user.id, user]))
  const deptName = new Map(departments.map(dep => [dep.id, dep.name]))
  const totals = summary.totals
  const figure = (label: string, value: string): HTMLDivElement => h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value))

  const usagePanel = panel({
    title: t('近 30 天用量'),
    actions: [h('a', { class: 'btn small ghost', href: '#/usage?user=' + encodeURIComponent(person.id) }, t('查看明细'))],
    body: [
      h('div', { class: 'usage-figures' }, figure(t('请求'), full(totals.requests)), figure('Token', compact(totals.tokens)), figure(t('费用'), yuan(totals.costMicros))),
      summary.byModel.length > 0
        ? [
          h('div', { class: 'section-title' }, t('常用模型')),
          table([
            { label: t('模型'), cell: row => { const key = row.key ?? ''; return modelName.get(key) ?? key } },
            { label: t('请求'), className: 'num', cell: row => full(row.requests) },
            { label: t('费用'), className: 'num', cell: row => yuan(row.costMicros) },
            { label: t('占比'), cell: row => shareBar(row.tokens, totals.tokens, percent(row.tokens, totals.tokens)) },
          ], summary.byModel.slice(0, 5)),
        ]
        : h('p', { class: 'muted' }, t('近 30 天暂无使用记录')),
    ],
  })

  const existingQuotas = allQuotas !== null ? allQuotas.map(item => item.quota) : status.map(item => item.quota)
  const buildQuotaRowAction = (item: MemberQuotaStatusItem): HTMLElement | null => {
    if (!ctx.canWrite()) return null
    if (item.quota.scopeType === 'user') {
      return button(t('编辑'), {
        kind: 'small ghost',
        onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, item.quota, { scopeType: 'user', scopeId: person.id }) },
      })
    }
    if (item.quota.scopeType === 'member_default') {
      return button(t('单独覆盖'), {
        kind: 'small ghost',
        onclick: () => {
          void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, undefined, {
            targetType: item.quota.targetType ?? 'llm',
            targetId: item.quota.targetId ?? null,
            scopeType: 'user',
            scopeId: person.id,
            period: item.quota.period,
            metric: item.quota.metric,
            amount: '',
            action: item.quota.action,
            fallbackModel: item.quota.fallbackModel,
          })
        },
      })
    }
    return h('a', { class: 'btn small ghost', href: '#/quotas' }, t('管理规则'))
  }
  const quotaPanel = panel({
    title: t('生效的额度'),
    actions: [
      h('a', { class: 'btn small ghost', href: '#/quotas' }, t('全局额度规则')),
      ...(ctx.canWrite()
        ? [button(t('设置个人额度'), { kind: 'small', iconName: 'plus', onclick: () => { void quotaDialog(ctx, { users, departments, catalog, mcps, existingQuotas }, undefined, { scopeType: 'user', scopeId: person.id }) } })]
        : []),
    ],
    body: status.length === 0
      ? h('p', { class: 'muted' }, t('当前没有针对该成员的额度限制'))
      : h('ul', { class: 'quota-lines' }, status.map(item => {
        const fallback = item.quota.fallbackModel ?? ''
        const usageText = quotaAmount(item.quota.metric, item.used)
        const limitText = quotaAmount(item.quota.metric, item.quota.amount)
        const rowAction = buildQuotaRowAction(item)
        return h('li', {},
          h('div', { class: 'quota-head' }, h('span', { class: 'title-line' }, badge(quotaTargetLabel(item.quota, mcpName), item.quota.targetType === 'mcp' ? 'ok' : 'plain'), h('span', {}, scopeName(item.quota, people, deptName) + ' / ' + (PERIOD_LABEL[item.quota.period] ?? item.quota.period) + ' ' + limitText)),
            h('span', { class: 'title-line' },
              item.spent
                ? [
                  h('span', { class: 'faint num' }, usageText + ' / ' + limitText),
                  h('span', { class: 'bad-text' }, item.quota.action === 'fallback' ? tf('已降级至 {m}', { m: modelName.get(fallback) ?? fallback }) : t('已达上限')),
                ]
                : h('span', { class: 'faint num' }, usageText),
              rowAction)),
          meter(item.used, item.quota.amount),
          h('div', { class: 'cell-sub' }, resetText(item.reset)))
      })),
  })

  return {
    summary,
    node: h('div', { class: 'grid-halves' }, usagePanel, quotaPanel),
  }
}

function platformLabel(device: Pick<DeviceRecord, 'platform' | 'arch' | 'client_version'>): string {
  const platform = device.platform ?? ''
  const os = platform ? (OS_LABELS[platform] ?? platform) : ''
  return [os, device.arch, device.client_version && tf('客户端 {version}', { version: device.client_version })].filter(Boolean).join('，')
}

/** A readable summary of a desired state, with technical details and raw JSON tucked away. */
export function summarizeState(state: DesiredState, memberId = ''): HTMLDivElement {
  const routes = Object.entries(state.models?.providers ?? {})
  const defaultModel = state.models?.default?.model
  const deniedTools = state.tools?.deny ?? []
  const requiredPlugins = (state.plugins?.required ?? []).map((plugin) => {
    const label = plugin.policy === 'min'
      ? t('最低版本必装')
      : plugin.policy === 'seed'
        ? t('首次预装')
        : plugin.policy === 'manual'
          ? t('按需安装')
          : t('锁定版本')
    return `${plugin.spec}（${label}）`
  })
  const blockedPlugins = state.plugins?.blocked ?? []
  const skillNames = (state.skills ?? []).map(skill => skill.name)
  const mcpNames = (state.mcp ?? []).map(server => server.name)

  const extGroups: Array<[string, string[], boolean]> = ([
    [t('分发插件'), requiredPlugins, false] as [string, string[], boolean],
    [t('禁止的插件'), blockedPlugins, true] as [string, string[], boolean],
    ['Skill', skillNames, false] as [string, string[], boolean],
    ['MCP', mcpNames, false] as [string, string[], boolean],
  ]).filter(([, items]) => items.length > 0)

  const credentialKeys = Object.keys(state.credentials ?? {})
  const pluginIndexes = state.plugins?.indexes ?? []
  const rawJson = JSON.stringify(state, null, 2)

  return h('div', {},
    h('div', { class: 'state-grid' },
      h('section', { class: 'state-card' },
        h('div', { class: 'state-card-head' },
          icon('cpu'),
          h('span', {}, t('可用模型')),
          defaultModel && badge(tf('默认：{m}', { m: defaultModel }), 'plain')),
        routes.length === 0
          ? h('p', { class: 'muted' }, t('未指定（由员工自行配置）'))
          : h('div', { class: 'state-ext-rows' }, routes.map(([key, route]) => h('div', { class: 'state-group' },
            h('div', { class: 'state-group-label' }, route.displayName ?? key),
            h('div', { class: 'state-chips' }, route.models.map(model => h('span', { class: 'state-chip' }, model.name ?? model.id))))))),
      h('section', { class: 'state-card' },
        h('div', { class: 'state-card-head' },
          icon('shield'),
          h('span', {}, t('工具权限')),
          deniedTools.length === 0
            ? badge(t('全部允许'), 'ok')
            : badge(tf('禁用 {n} 项', { n: deniedTools.length }), 'warn')),
        deniedTools.length === 0
          ? h('p', { class: 'muted' }, t('未限制工具调用'))
          : h('div', { class: 'state-chips' }, deniedTools.map(name => h('span', { class: 'state-chip warn', 'data-tooltip': name }, toolLabel(name))))),
      h('section', { class: 'state-card wide' },
        h('div', { class: 'state-card-head' },
          icon('plug'),
          h('span', {}, t('扩展与能力'))),
        extGroups.length === 0
          ? h('p', { class: 'muted' }, t('未配置额外插件、Skill 或 MCP'))
          : h('div', { class: 'state-ext-rows' }, extGroups.map(([label, items, warn]) => h('div', { class: 'state-group' },
            h('div', { class: 'state-group-label' }, label),
            h('div', { class: 'state-chips' }, items.map(item => h('span', { class: 'state-chip mono' + (warn ? ' warn' : '') }, item)))))))),
    h('details', { class: 'details-box state-tech' },
      h('summary', {},
        h('span', {}, t('技术明细与原始 JSON')),
        h('span', { class: 'faint' }, t('成员 ID、凭据、插件索引与完整配置'))),
      (memberId || credentialKeys.length > 0 || pluginIndexes.length > 0) && h('dl', { class: 'props state-tech-props' },
        memberId && [h('dt', {}, t('成员 ID')), h('dd', {}, h('div', { class: 'title-line' }, h('code', { class: 'mono' }, memberId), copyButton(memberId)))],
        credentialKeys.length > 0 && [h('dt', {}, t('凭据')), h('dd', { class: 'mono' }, credentialKeys.join('、'))],
        pluginIndexes.length > 0 && [h('dt', {}, t('插件索引')), h('dd', { class: 'mono' }, pluginIndexes.join('\n'))]),
      h('div', { class: 'state-tech-head' },
        h('span', { class: 'faint' }, 'JSON'),
        copyButton(rawJson)),
      h('pre', { class: 'code' }, rawJson)))
}

// ---------- departments ----------

function departmentDialog(ctx: MembersPageContext, parent?: DepartmentRecord): Promise<boolean | undefined> {
  const nameError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { autocomplete: 'off', oninput: () => { setFieldError(name, nameError, '') } })
  return openDialog<boolean>({
    title: parent ? tf('在「{name}」下新建部门', { name: parent.name }) : t('新建部门'),
    compact: true,
    isDirty: () => name.value.trim() !== '',
    build: (close) => {
      const save = button(t('新建'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          const trimmed = name.value.trim()
          if (setFieldError(name, nameError, trimmed === '' ? t('请填写部门名称') : '')) {
            name.focus()
            return
          }
          await api('POST', '/admin/api/departments', { name: trimmed, parentId: parent?.id ?? '' })
          toast(tf('已新建「{name}」', { name: trimmed }))
          close(true)
          void ctx.refresh()
        })
      } })
      name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); save.click() } })
      return { body: [field(t('部门名称'), name, null, nameError)], actions: [button(t('取消'), { onclick: () => { close() } }), save] }
    },
  })
}
