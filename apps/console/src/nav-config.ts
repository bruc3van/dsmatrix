import { t } from './i18n.ts'
import type { ConsoleMe, ConsoleNavCounts } from './types.ts'

export interface NavItem {
  readonly id: string
  readonly href: string
  readonly warnHref?: string
  readonly match?: readonly string[]
  readonly label: string
  readonly icon: string
  readonly count?: (counts: ConsoleNavCounts) => number
  readonly warnCount?: (counts: ConsoleNavCounts) => number
  readonly warnActionable?: (user: ConsoleMe | null) => boolean
}

export interface NavGroup {
  readonly group: string | null
  readonly system?: boolean
  readonly items: readonly NavItem[]
}

function canManageSystemOf(user: ConsoleMe | null): boolean {
  const caps = user?.capabilities ?? null
  if (caps) return caps.canManageSystem === true
  return user?.role === 'admin' || user?.role === 'bootstrap'
}

function canManageKbGlobalOf(user: ConsoleMe | null): boolean {
  const caps = user?.capabilities ?? null
  if (caps) return caps.canManageKbGlobal === true
  return user?.role === 'admin' || user?.role === 'bootstrap'
}

export const NAV: readonly NavGroup[] = [
  { group: null, items: [{ id: 'overview', href: '#/overview', label: t('概览'), icon: 'overview' }] },
  {
    group: t('配置与资产'),
    items: [
      { id: 'profiles', href: '#/profiles', label: t('场景包'), icon: 'layers', count: (c) => c.profiles },
      { id: 'skills', href: '#/skills', warnHref: '#/skills?tab=submissions', match: ['#/capabilities', '#/extensions', '#/skills', '#/mcps', '#/market'], label: t('能力中心'), icon: 'store', warnCount: (c) => c.skillPendingSubmissions, warnActionable: canManageSystemOf },
      { id: 'knowledge', href: '#/knowledge', warnHref: '#/knowledge?view=submissions', label: t('知识库'), icon: 'folder', warnCount: (c) => c.kbPendingSubmissions, warnActionable: (u) => u?.role !== 'auditor' && u?.role !== 'secadmin' && (u?.capabilities?.consoleScope === 'kb_manager' || canManageKbGlobalOf(u)) },
      { id: 'models', href: '#/models', label: t('模型与网关'), icon: 'cpu' },
      { id: 'usage', href: '#/usage', match: ['#/usage', '#/usage/mcp', '#/quotas'], label: t('用量与额度'), icon: 'chart' },
    ],
  },
  {
    group: t('组织与接入'),
    items: [
      { id: 'members', href: '#/members', match: ['#/members', '#/departments', '#/identity'], label: t('成员与身份'), icon: 'people', count: (c) => c.members },
      { id: 'devices', href: '#/devices', match: ['#/devices', '#/workspaces', '#/distribution', '#/updates'], label: t('终端与工作区'), icon: 'device', count: (c) => c.devices },
      { id: 'im-bindings', href: '#/im-bindings', match: ['#/im-bindings'], label: t('IM 机器人'), icon: 'message' },
    ],
  },
  {
    group: t('自动执行'),
    items: [
      { id: 'schedules', href: '#/schedules', warnHref: '#/approvals', match: ['#/schedules', '#/runs', '#/approvals'], label: t('任务与审批'), icon: 'clock', warnCount: (c) => c.pendingApprovals, warnActionable: canManageSystemOf },
      { id: 'runners', href: '#/runners', match: ['#/runners', '#/service-accounts'], label: t('执行资源'), icon: 'terminal' },
    ],
  },
  {
    group: t('安全与合规'),
    items: [
      { id: 'security', href: '#/security', label: t('安全防护'), icon: 'shield' },
      { id: 'audit', href: '#/audit', label: t('审计日志'), icon: 'history' },
    ],
  },
  {
    group: t('系统'),
    system: true,
    items: [
      { id: 'branding', href: '#/branding', label: t('品牌与个性化'), icon: 'branding' },
      { id: 'runtime-config', href: '#/runtime-config', label: t('运行配置'), icon: 'gateway' },
    ],
  },
]

export interface ResolveNavHrefOptions {
  readonly user?: ConsoleMe | null
  readonly activePathHash?: string
}

export function resolveNavItemHref(
  item: NavItem,
  counts: ConsoleNavCounts,
  options: ResolveNavHrefOptions = {},
): string {
  if (!item.warnHref || !item.warnCount || Number(item.warnCount(counts) ?? 0) <= 0) {
    return item.href
  }
  if (options.user !== undefined && item.warnActionable && !item.warnActionable(options.user)) {
    return item.href
  }
  if (options.activePathHash !== undefined && options.activePathHash.startsWith(item.href + '/')) {
    return item.href
  }
  return item.warnHref
}

export function navItemMatchesHash(item: NavItem, pathHash: string): boolean {
  const prefixes = item.match ?? [item.href]
  return prefixes.some((prefix) => pathHash === prefix || pathHash.startsWith(prefix + '/'))
}

export function visibleNav(user: ConsoleMe | null): NavGroup[] {
  const caps = user?.capabilities ?? null
  if (caps?.consoleScope === 'kb_manager') {
    const kbGroup = NAV.find((group) => group.items.some((item) => item.id === 'knowledge'))
    const kbItem = kbGroup?.items.find((item) => item.id === 'knowledge')
    if (!kbGroup || !kbItem) return []
    return [{ group: kbGroup.group, items: [kbItem] }]
  }
  return NAV.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.id !== 'audit' || caps?.canViewAudit !== false),
  })).filter((group) => group.items.length > 0)
}
