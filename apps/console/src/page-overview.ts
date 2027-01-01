import { t, tf } from './i18n.ts'
import { actionLabel, actionTone, api, deviceState } from './api.ts'
import { createProfileResolver } from './page-profiles.ts'
import { countQuotaAlerts, type QuotaOverviewItem } from './page-quotas.ts'
import { dlpActionLabel, profileTierLabel } from './page-security.ts'
import { rolloutPanel, tally } from './rollout.ts'
import {
  auditEventDrawer, badge, busy, button, callout, empty, field, h, icon, openDialog, pageHead, panel, relative, setFieldError, toast,
  type Child,
} from './ui.ts'
import { compact, full, percent, shiftDay, yuan } from './format.ts'
import type {
  AuditEventRecord,
  BindingRecord,
  CatalogModelRecord,
  CatalogUpstreamRecord,
  ConsoleContext,
  ConsoleDeviceRecord,
  ConsoleMe,
  ConsoleOrganization,
  ConsoleUserRecord,
  DepartmentRecord,
  ProfileRecord,
  WebWorkspaceListResponse,
} from './types.ts'

export interface OverviewCrumb {
  label: string
  href?: string
}

export interface OverviewAuthHealth {
  formalSsoCount?: number
  passwordLoginMode?: string
  activeAdminCount?: number
  passwordAdminCount?: number
}

export interface OverviewOrganization extends ConsoleOrganization {
  revision?: number
  passwordLoginMode?: string
  passwordLoginEnabled?: boolean
  maxDevicesPerUser?: number
  idleTimeoutEnabled?: boolean
  idleTimeoutMinutes?: number
}

export interface OverviewMe extends ConsoleMe {
  today?: string
  organization?: OverviewOrganization | null
  authHealth?: OverviewAuthHealth | null
}

export interface OverviewPageContext extends Omit<ConsoleContext, 'me' | 'query' | 'signal' | 'refresh' | 'counts'> {
  me: OverviewMe
  signal?: AbortSignal
  query?: URLSearchParams | string
  counts?: Record<string, number>
  refresh: () => void | Promise<void>
  render: (crumbs: readonly OverviewCrumb[], content: Child) => void
}

export interface OverviewAuditEvent extends AuditEventRecord {
  actorType?: string | null
  target?: string | null
}

export interface EventTargetLookup {
  users?: ReadonlyMap<string, string>
  departments?: ReadonlyMap<string, string>
  profiles?: ReadonlyMap<string, string>
  bindingProfile?: ReadonlyMap<string, string>
  models?: ReadonlyMap<string, string>
  upstreams?: ReadonlyMap<string, string>
  skills?: ReadonlyMap<string, string>
  mcps?: ReadonlyMap<string, string>
  kbSpaces?: ReadonlyMap<string, string>
  sources?: ReadonlyMap<string, string>
}

interface OverviewDeviceRecord extends ConsoleDeviceRecord {
  applied_problems?: readonly string[]
  applied_at?: number | null
}

interface OverviewCatalogModel extends CatalogModelRecord {
  id: string
  name: string
  enabled: boolean
  prices: {
    input: number | null
    output: number | null
    cacheRead?: number | null
  }
}

interface OverviewCatalogData {
  upstreams?: CatalogUpstreamRecord[]
  models?: OverviewCatalogModel[]
}

interface JoinAddressResponse {
  address: string
}

interface IdentitySignInMethod {
  id: string
}

interface DirectorySyncRun {
  status: string
  error?: string | null
  startedAt?: number | null
}

interface OverviewIdentityResponse {
  authHealth?: OverviewAuthHealth | null
  signIn?: IdentitySignInMethod[]
  directory?: {
    runs?: DirectorySyncRun[]
  } | null
}

interface OverviewMarketPlugin {
  status?: string
}

interface OverviewMarketSource {
  id: string
  name?: string | null
  url: string
}

interface OverviewMarketResponse {
  plugins?: OverviewMarketPlugin[]
  sources?: OverviewMarketSource[]
}

interface OverviewSkillRecord {
  id: string
  title: string
}

interface OverviewMcpRecord {
  id: string
  title: string
}

interface OverviewKbSpaceRecord {
  id: string
  name: string
  archivedAt: number | null
}

interface UsageSeriesRow {
  key: string
  costMicros: number
  requests: number
  tokens?: number
}

interface UsageSummaryResponse {
  series?: UsageSeriesRow[]
  totals: {
    people: number
    activeMembers?: number
    costMicros: number
    requests: number
    tokens: number
    errors?: number
    refused?: number
    unpriced?: number
  }
}

export function resolveOverviewActiveMemberCounts(
  totals: { people: number; activeMembers?: number },
  activeTotal: number,
): { active: number; total: number; inactiveOrOther: number } {
  const safeTotal = Math.max(0, activeTotal)
  const rawPeople = Math.max(0, totals.people)
  const rawActive = typeof totals.activeMembers === 'number' && Number.isFinite(totals.activeMembers)
    ? Math.max(0, totals.activeMembers)
    : rawPeople
  const active = safeTotal > 0 ? Math.min(rawActive, safeTotal) : rawActive
  return {
    active,
    total: safeTotal,
    inactiveOrOther: Math.max(0, rawPeople - active),
  }
}

interface OverviewSecurityPolicyResponse {
  policy?: {
    gatewayDlp?: {
      enabled?: boolean
      action?: string
    } | null
    clientGuardrails?: {
      profile?: string | null
      locked?: boolean
    } | null
  } | null
}

interface OverviewDlpStatsResponse {
  totalHits?: number
  rules?: unknown[]
}

interface SetupStep {
  done: boolean
  label: string
  href: string
  action?: () => Promise<void>
}

interface HealthIssue {
  tone: string
  title: string
  sub?: string
  href: string
  actionLabel: string
  time?: string
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const QUICKSTART_HIDE_PREFIX = 'dsmatrix-console-hide-quickstart:'

function asButton(target: EventTarget | null): HTMLButtonElement | null {
  return target instanceof HTMLButtonElement ? target : null
}

function detailString(detail: Record<string, unknown> | null, key: string): string | undefined {
  const value = detail?.[key]
  return typeof value === 'string' ? value : undefined
}

function detailCount(detail: Record<string, unknown> | null, key: string): string | number {
  const value = detail?.[key]
  return typeof value === 'number' || typeof value === 'string' ? value : 0
}

function isQuickstartHidden(orgId: string): boolean {
  try {
    return localStorage.getItem(QUICKSTART_HIDE_PREFIX + (orgId || 'default')) === '1'
  } catch {
    return false
  }
}

function setQuickstartHidden(orgId: string, hidden: boolean): void {
  const key = QUICKSTART_HIDE_PREFIX + (orgId || 'default')
  try {
    if (hidden) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch (_storageUnavailable) { /* localStorage unavailable in restricted mode */ }
}

/** Audit actions that do not change organisation configuration or membership. */
const NOISE_ACTIONS = new Set([
  'console.login',
  'logout',
  'login.succeeded',
  'login.refused',
  'desired-state.served',
  'desired-state.applied',
  'usage.exported',
])

function createFirstAdminDialog(ctx: OverviewPageContext, options: { showPassword?: boolean } = {}): Promise<boolean | undefined> {
  const showPassword = options.showPassword === true
  const nameError = h('div', { class: 'error', role: 'alert' })
  const emailError = h('div', { class: 'error', role: 'alert' })
  const pwError = h('div', { class: 'error', role: 'alert' })
  const confirmError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { autocomplete: 'off', placeholder: t('例如：张明'), oninput: () => { setFieldError(name, nameError, '') } })
  const email = h('input', { type: 'email', autocomplete: 'off', placeholder: 'admin@example.com', oninput: () => { setFieldError(email, emailError, '') } })
  const pwInput = showPassword ? h('input', { type: 'password', autocomplete: 'new-password', placeholder: t('至少 8 位，含字母与数字'), oninput: () => { setFieldError(pwInput, pwError, '') } }) : null
  const confirmInput = showPassword ? h('input', { type: 'password', autocomplete: 'new-password', placeholder: t('再次输入密码'), oninput: () => { setFieldError(confirmInput, confirmError, '') } }) : null
  let mustChange = false
  return openDialog<boolean>({
    title: t('新建首位管理员'),
    compact: !showPassword,
    isDirty: () => name.value.trim() !== '' || email.value.trim() !== '' || (pwInput !== null && pwInput.value !== ''),
    build: (close) => {
      const save = button(t('新建管理员'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          const trimmedName = name.value.trim()
          const trimmedEmail = email.value.trim()
          let firstInvalid: HTMLInputElement | null = null
          if (setFieldError(name, nameError, trimmedName === '' ? t('请填写姓名') : '')) firstInvalid ??= name
          if (setFieldError(email, emailError, !EMAIL_RE.test(trimmedEmail) ? t('请填写正确的邮箱地址，例如 name@example.com') : '')) firstInvalid ??= email
          let passwordPayload: { password: string; mustChangePassword: boolean } | null = null
          if (showPassword && pwInput !== null && confirmInput !== null && (pwInput.value !== '' || confirmInput.value !== '')) {
            const pw = pwInput.value
            const weak = pw.length < 8 || pw.length > 128 || !/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)
            if (setFieldError(pwInput, pwError, weak ? t('密码须为 8–128 位，且同时包含英文字母与数字') : '')) firstInvalid ??= pwInput
            if (setFieldError(confirmInput, confirmError, confirmInput.value !== pw ? t('两次输入的密码不一致') : '')) firstInvalid ??= confirmInput
            passwordPayload = { password: pw, mustChangePassword: mustChange }
          }
          if (firstInvalid) { firstInvalid.focus(); return }
          await api('POST', '/admin/api/users', { name: trimmedName, email: trimmedEmail, role: 'admin', ...(passwordPayload ?? {}) })
          toast(tf('已新建管理员「{name}」', { name: trimmedName }))
          close(true)
          void ctx.refresh()
        })
      } })
      const inputs = [name, email, pwInput, confirmInput].filter((input): input is HTMLInputElement => input !== null)
      for (const input of inputs) {
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); save.click() } })
      }
      return {
        body: [
          field(t('姓名'), name, null, nameError),
          field(t('邮箱'), email, t('须与后续登录控制台的邮箱一致'), emailError),
          showPassword && field(t('初始登录密码（使用账号密码登录时必填）'), pwInput, t('密码须为 8–128 位，且同时包含英文字母与数字；若仅用企业 SSO 登录可留空'), pwError),
          showPassword && field(t('确认密码'), confirmInput, null, confirmError),
          showPassword && h('label', { class: 'check' },
            h('input', {
              type: 'checkbox',
              checked: false,
              onchange: (e: Event) => {
                const target = e.target as HTMLInputElement
                mustChange = target.checked
                target.closest('.check')?.classList.toggle('on', mustChange)
              },
            }),
            h('div', {}, h('div', { class: 'check-title' }, t('首次登录强制修改密码')), h('div', { class: 'check-desc' }, t('如为本人使用可不勾选，直接用此密码登录控制台')))),
        ].filter(Boolean),
        actions: [button(t('取消'), { onclick: () => { close() } }), save],
      }
    },
  })
}

function eventIcon(action: string): string {
  if (action.startsWith('profile.') || action.startsWith('binding.')) return 'layers'
  if (action.startsWith('catalog.')) return 'cpu'
  if (action.startsWith('user.') || action.startsWith('users.') || action.startsWith('department.')) return 'people'
  if (action.startsWith('device.') || action.startsWith('client-update.') || action.startsWith('client-release.')) return 'device'
  if (action.startsWith('market.')) return 'store'
  if (action.startsWith('skill.')) return 'book'
  if (action.startsWith('mcp.')) return 'plug'
  if (action.startsWith('kb.')) return 'folder'
  if (action.startsWith('quota.')) return 'gauge'
  if (action.startsWith('identity.') || action.startsWith('directory.')) return 'key'
  if (action.startsWith('organization.')) return 'building'
  return 'edit'
}

export function eventTargetText(event: OverviewAuditEvent, lookup: EventTargetLookup): string {
  const detail = event.detail && typeof event.detail === 'object' ? event.detail : null
  const target = event.target ?? ''
  if (event.action.startsWith('profile.')) return lookup.profiles?.get(target) ?? detailString(detail, 'name') ?? target
  if (event.action === 'binding.created' || event.action === 'binding.deleted') {
    const profileId = detailString(detail, 'profile') ?? detailString(detail, 'profileId') ?? detailString(detail, 'profile_id') ?? lookup.bindingProfile?.get(target)
    const profileName = profileId ? lookup.profiles?.get(profileId) : ''
    return profileName || ''
  }
  if (event.action === 'users.imported' && detail !== null) {
    return tf('新增 {c} 人，更新 {u} 人', { c: detailCount(detail, 'created'), u: detailCount(detail, 'updated') })
  }
  if (event.action.startsWith('catalog.model.')) return lookup.models?.get(target) ?? detailString(detail, 'name') ?? target
  if (event.action.startsWith('catalog.upstream.')) return lookup.upstreams?.get(target) ?? detailString(detail, 'name') ?? target
  if (event.action.startsWith('user.') || event.action.startsWith('directory.user.') || event.action.startsWith('service_account.')) {
    return lookup.users?.get(target) ?? detailString(detail, 'name') ?? target
  }
  if (event.action.startsWith('department.') || event.action.startsWith('directory.department.')) return lookup.departments?.get(target) ?? detailString(detail, 'name') ?? target
  if (event.action === 'skill.batch_imported' && detail !== null) {
    return tf('新增 {c} 个，更新 {u} 个', {
      c: Array.isArray(detail.created) ? detail.created.length : 0,
      u: Array.isArray(detail.updated) ? detail.updated.length : 0,
    })
  }
  if (event.action.startsWith('skill.')) return lookup.skills?.get(target) ?? detailString(detail, 'title') ?? target
  if (event.action.startsWith('mcp.')) return lookup.mcps?.get(target) ?? detailString(detail, 'title') ?? target
  if (event.action.startsWith('kb.space.') || event.action === 'kb.permission.updated' || event.action.startsWith('kb.subscription.')) {
    return lookup.kbSpaces?.get(target) ?? detailString(detail, 'name') ?? target
  }
  if (event.action.startsWith('kb.document.') || event.action.startsWith('kb.submission.')) {
    return detailString(detail, 'relPath') ?? target
  }
  if (event.action.startsWith('market.source.')) return lookup.sources?.get(target) ?? detailString(detail, 'name') ?? detailString(detail, 'url') ?? target
  if (event.action.startsWith('market.plugin.')) return target
  if (event.action === 'organization.updated') return detailString(detail, 'name') ?? ''
  return target
}

function eventDetailDrawer(event: OverviewAuditEvent, actor: string, targetLabel: string, showAuditLink = true): Promise<unknown> {
  return auditEventDrawer(event, {
    title: actionLabel(event.action),
    actor,
    targetLabel,
    sourceLabel: event.source === 'client' ? t('客户端上报') : t('服务端记录'),
    showAuditLink,
  })
}

function miniTrendChart(summary: UsageSummaryResponse, today: string): HTMLDivElement {
  const from = shiftDay(today, -13)
  const byDay = new Map((summary.series ?? []).map(row => [row.key, row]))
  const days: string[] = []
  for (let day = from; day <= today; day = shiftDay(day, 1)) days.push(day)
  const values = days.map(day => byDay.get(day)?.costMicros ?? 0)
  const totalCost = values.reduce((sum, v) => sum + v, 0)
  const totalReqs = days.reduce((sum, day) => sum + (byDay.get(day)?.requests ?? 0), 0)
  if (totalReqs === 0) {
    return empty({ iconName: 'chart', title: t('近 14 天暂无请求'), text: t('员工开始使用模型后，每日趋势将显示在此') })
  }
  const useCost = totalCost > 0
  const pick = (row: UsageSeriesRow | undefined): number => (row === undefined ? 0 : useCost ? row.costMicros : row.requests)
  const max = Math.max(1, ...days.map(day => pick(byDay.get(day))))
  const formatAxis = (v: number): string => (useCost ? yuan(v) : full(Math.round(v)) + ' ' + t('次'))
  const columns = days.map(day => {
    const row = byDay.get(day)
    const bar = h('span', { class: 'chart-bar' })
    bar.style.height = String(pick(row) / max * 100) + '%'
    return h('div', {
      class: 'chart-col',
      'data-tooltip': day + '\n' + t('请求') + ' ' + full(row?.requests ?? 0) + '\nToken ' + full(row?.tokens ?? 0) + '\n' + t('费用') + ' ' + yuan(row?.costMicros ?? 0),
    }, bar)
  })
  const ticks = [
    days[0] ?? '',
    days[Math.floor((days.length - 1) / 2)] ?? '',
    days[days.length - 1] ?? '',
  ]
  return h('div', { class: 'chart compact', role: 'img', 'aria-label': t('近 14 天用量趋势') },
    h('div', { class: 'chart-scale' }, h('span', {}, formatAxis(max)), h('span', {}, formatAxis(max / 2)), h('span', {}, useCost ? yuan(0) : '0')),
    h('div', { class: 'chart-plot' }, h('div', { class: 'chart-grid' }, h('i'), h('i'), h('i')), h('div', { class: 'chart-cols' }, columns)),
    h('div', { class: 'chart-axis' }, ticks.map(day => h('span', {}, day.slice(5)))))
}

export async function render(ctx: OverviewPageContext): Promise<void> {
  const isDirect = ctx.me.gateway === 'direct'
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canViewAudit = ctx.canViewAudit()
  const isSecadmin = ctx.me.role === 'secadmin'
  const isAuditor = ctx.me.role === 'auditor'
  const today = ctx.me.today ?? new Date().toISOString().slice(0, 10)
  const [users, departments, devices, profiles, events, catalog, bindings, joining, identity, market, skills, mcps, kbSpaces, usage, quotas, secPolicy, dlpStats, workspacesResp] = await Promise.all([
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch((): DepartmentRecord[] => []),
    api<OverviewDeviceRecord[]>('GET', '/admin/api/devices', undefined, reqOpts),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
    canViewAudit ? api<OverviewAuditEvent[]>('GET', '/admin/api/audit?limit=120', undefined, reqOpts).catch((): OverviewAuditEvent[] => []) : Promise.resolve<OverviewAuditEvent[]>([]),
    isDirect || canViewAudit ? api<OverviewCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts).catch((): OverviewCatalogData => ({ upstreams: [], models: [] })) : Promise.resolve<OverviewCatalogData>({ upstreams: [], models: [] }),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    ctx.canWrite() ? api<JoinAddressResponse>('GET', '/admin/api/join-address', undefined, reqOpts).catch(() => null) : Promise.resolve(null),
    api<OverviewIdentityResponse>('GET', '/admin/api/identity', undefined, reqOpts).catch(() => null),
    api<OverviewMarketResponse>('GET', '/admin/api/market', undefined, reqOpts).catch((): OverviewMarketResponse => ({ plugins: [], sources: [] })),
    api<OverviewSkillRecord[]>('GET', '/admin/api/skills', undefined, reqOpts).catch((): OverviewSkillRecord[] => []),
    api<OverviewMcpRecord[]>('GET', '/admin/api/mcps', undefined, reqOpts).catch((): OverviewMcpRecord[] => []),
    api<OverviewKbSpaceRecord[]>('GET', '/admin/api/kb/spaces?includeArchived=1', undefined, reqOpts).catch((): OverviewKbSpaceRecord[] => []),
    isDirect ? api<UsageSummaryResponse>('GET', '/admin/api/usage/summary?' + new URLSearchParams({ from: shiftDay(today, -29), to: today, topN: '20' }).toString(), undefined, reqOpts).catch(() => null) : Promise.resolve(null),
    isDirect ? api<QuotaOverviewItem[]>('GET', '/admin/api/quotas', undefined, reqOpts).catch((): QuotaOverviewItem[] => []) : Promise.resolve<QuotaOverviewItem[]>([]),
    isSecadmin || isAuditor ? api<OverviewSecurityPolicyResponse>('GET', '/admin/api/security/policy', undefined, reqOpts).catch(() => null) : Promise.resolve(null),
    isSecadmin || isAuditor ? api<OverviewDlpStatsResponse>('GET', '/admin/api/security/dlp-stats?days=7', undefined, reqOpts).catch(() => null) : Promise.resolve(null),
    api<WebWorkspaceListResponse>('GET', '/admin/api/workspaces', undefined, reqOpts).catch((): WebWorkspaceListResponse => ({ workspaces: [], orchestratorConfigured: false })),
  ])

  const workspaces = workspacesResp.workspaces ?? []
  const attentionWorkspaces = workspaces.filter(ws => (
    ws.deviceSync !== null
    && ws.deviceSync !== undefined
    && ws.deviceSync.status === 'active'
    && (ws.deviceSync.appliedResult === 'failed' || ws.deviceSync.appliedResult === 'partial')
  ))

  const org = ctx.me.organization
  const revision = org?.revision ?? 0
  const activeUsers = users.filter(user => user.status === 'active')
  const activeAdmins = activeUsers.filter(user => user.role === 'admin' || user.role === 'sysadmin' || user.role === 'secadmin')
  const activeDevices = devices.filter(device => device.status === 'active')
  const deviceCounts = tally(activeDevices)
  const enterpriseTotal = deviceCounts.current + deviceCounts.pending + deviceCounts.attention + deviceCounts.offline
  const attentionDevices = activeDevices.filter(device => deviceState(device) === 'attention')
  const dayAgo = Date.now() - 86_400_000
  const online24h = activeDevices.filter(device => device.last_seen_at > dayAgo).length

  const catalogModels = catalog.models ?? []
  const enabledModels = catalogModels.filter(model => model.enabled)
  const unpricedEnabled = enabledModels.filter(model => model.prices.input === null || model.prices.output === null)
  const approvedPlugins = (market.plugins ?? []).filter(plugin => plugin.status === 'approved')

  const resolveProfiles = createProfileResolver(profiles, bindings, departments)
  let coveredActive = 0
  for (const user of activeUsers) {
    if (resolveProfiles(user).length > 0) coveredActive += 1
  }
  const unassignedActive = activeUsers.length - coveredActive

  const quotaAlertCount = countQuotaAlerts(quotas)
  const hasCostQuota = quotas.some(item => item.quota.metric === 'cost')

  const health: OverviewAuthHealth = identity?.authHealth ?? ctx.me.authHealth ?? {}
  const formalSsoCount = health.formalSsoCount ?? (identity?.signIn ?? []).filter(method => method.id !== 'dev' && method.id !== 'password').length
  const passwordLoginMode = health.passwordLoginMode ?? org?.passwordLoginMode ?? (org?.passwordLoginEnabled ? 'all' : 'off')
  const activeAdminCount = health.activeAdminCount ?? activeAdmins.length
  const passwordAdminCount = health.passwordAdminCount ?? activeAdmins.filter(a => a.has_password).length
  const lastSync = identity?.directory?.runs?.[0] ?? null

  const lookup = {
    users: new Map(users.map(user => [user.id, user.name])),
    departments: new Map(departments.map(dep => [dep.id, dep.name])),
    profiles: new Map(profiles.map(profile => [profile.id, profile.name])),
    bindingProfile: new Map(bindings.map(binding => [binding.id, binding.profile_id])),
    models: new Map(catalogModels.map(model => [model.id, model.name])),
    upstreams: new Map((catalog.upstreams ?? []).map(up => [up.id, up.builtin ? t('默认服务商') : up.name])),
    skills: new Map(skills.map(skill => [skill.id, skill.title])),
    mcps: new Map(mcps.map(item => [item.id, item.title])),
    kbSpaces: new Map(kbSpaces.map(item => [item.id, item.name])),
    sources: new Map((market.sources ?? []).map(source => [source.id, source.name || source.url])),
  }

  const step1Done = formalSsoCount > 0 || passwordLoginMode !== 'off'
  const step2Done = activeAdminCount > 0 && (formalSsoCount > 0 || passwordAdminCount > 0)
  const readyToSwitch = step1Done && step2Done

  const bootstrapBanner = ctx.me.role === 'bootstrap' && h('div', { class: 'bootstrap-wizard' },
    h('div', { class: 'bootstrap-wizard-head' },
      h('div', { class: 'bootstrap-banner-title' }, t('初始化向导（初始令牌临时会话）'), readyToSwitch ? badge(t('待验证正式登录'), 'warn plain') : badge(t('待完成'), 'warn plain')),
      h('div', { class: 'bootstrap-banner-sub' }, t('正式管理员登录成功后初始令牌才会永久失效；若验证失败，可重新使用初始令牌登录恢复'))),
    activeDevices.length > 0 && callout('warn', tf('当前已有 {n} 台员工设备在线，但控制台仍在使用临时初始令牌。请尽快完成下方交接，使用正式管理员账号登录以立即作废初始令牌。', { n: activeDevices.length })),
    h('ol', { class: 'bootstrap-steps' },
      h('li', { class: 'bootstrap-step' + (step1Done ? ' done' : '') },
        h('span', { class: 'bootstrap-step-mark' }, step1Done ? icon('check') : '1'),
        h('div', { class: 'bootstrap-step-body' },
          h('div', { class: 'bootstrap-step-title' }, t('配置正式登录方式')),
          h('div', { class: 'bootstrap-step-desc' }, step1Done
            ? (formalSsoCount > 0 ? t('已接入企业 SSO（仍需真实登录验证）') : t('已启用账号密码登录'))
            : t('接入飞书、钉钉、企业微信或 OIDC，或启用账号密码登录'))),
        !step1Done && h('div', { class: 'bootstrap-step-actions' },
          h('a', { class: 'btn small', href: '#/identity' }, t('配置企业 SSO')),
          button(t('一键开启账号密码登录'), {
            kind: 'small primary',
            onclick: (event) => {
              void busy(asButton(event.currentTarget), async () => {
                await api('PATCH', '/admin/api/organization', { passwordLoginMode: 'all' })
                toast(t('已启用账号密码登录'))
                void ctx.refresh()
              })
            },
          }))),
      h('li', { class: 'bootstrap-step' + (step2Done ? ' done' : '') },
        h('span', { class: 'bootstrap-step-mark' }, step2Done ? icon('check') : '2'),
        h('div', { class: 'bootstrap-step-body' },
          h('div', { class: 'bootstrap-step-title' }, t('创建正式管理员账号')),
          h('div', { class: 'bootstrap-step-desc' }, step2Done
            ? tf('已有 {n} 位管理员账号；下一步将验证正式登录', { n: activeAdminCount })
            : activeAdminCount === 0
              ? t('创建首位管理员；如使用账号密码登录请同时设置初始密码')
              : t('已有管理员账号；请确认其可通过所选方式登录（使用密码时需设置本地密码）'))),
        !step2Done && h('div', { class: 'bootstrap-step-actions' },
          activeAdminCount === 0
            ? button(t('新建首位管理员'), { kind: 'small primary', iconName: 'plus', onclick: () => { void createFirstAdminDialog(ctx, { showPassword: passwordLoginMode !== 'off' || formalSsoCount === 0 }) } })
            : h('a', { class: 'btn small primary', href: activeAdmins[0] ? '#/members/' + activeAdmins[0].id : '#/members' }, t('为管理员设置密码')))),
      h('li', { class: 'bootstrap-step' },
        h('span', { class: 'bootstrap-step-mark' }, '3'),
        h('div', { class: 'bootstrap-step-body' },
          h('div', { class: 'bootstrap-step-title' }, t('验证正式管理员登录')),
          h('div', { class: 'bootstrap-step-desc' }, readyToSwitch
            ? t('退出后使用正式管理员账号登录；只有登录成功才会关闭初始令牌，失败时可重新使用初始令牌恢复')
            : t('请先完成步骤 1 和步骤 2，再验证退出后能否用正式账号重新登录'))),
        h('div', { class: 'bootstrap-step-actions' },
          button(t('退出并使用正式账号登录'), {
            kind: readyToSwitch ? 'small primary' : 'small',
            iconName: 'logout',
            disabled: !readyToSwitch,
            onclick: (event) => { void busy(asButton(event.currentTarget), () => ctx.signOut()) },
          })))))

  const firstProfile = profiles[0]
  const steps: SetupStep[] = [
    ...isDirect ? [{ done: catalogModels.length > 0, label: t('添加模型服务商与模型'), href: '#/models' }] : [],
    { done: activeUsers.length > 0, label: t('添加成员或接入企业通讯录'), href: '#/members' },
    { done: profiles.length > 0 && bindings.length > 0, label: t('新建并分配场景包'), href: profiles.length === 0 ? '#/profiles/templates' : profiles.length === 1 && bindings.length === 0 && firstProfile ? '#/profiles/' + firstProfile.id + '/assign' : '#/profiles' },
    { done: devices.length > 0 || workspaces.length > 0, label: t('邀请员工接入设备'), href: '#/distribution' },
    ...ctx.me.role === 'bootstrap' ? [{ done: false, label: t('交接给正式管理员并关闭初始令牌'), action: readyToSwitch ? () => ctx.signOut() : undefined, href: '#/identity' }] : [],
  ]
  const doneCount = steps.filter(step => step.done).length
  const orgId = org?.id ?? ''
  const canShowSetup = !bootstrapBanner && ctx.canWrite() && doneCount < steps.length
  const setupHidden = canShowSetup && isQuickstartHidden(orgId)
  const setup = canShowSetup && !setupHidden && panel({
    title: t('快速开始'),
    actions: [
      badge(tf('已完成 {done} / {total}', { done: doneCount, total: steps.length }), 'plain'),
      button(t('暂不显示'), {
        kind: 'small ghost',
        onclick: () => {
          setQuickstartHidden(orgId, true)
          void ctx.refresh()
        },
      }),
    ],
    flush: true,
    body: h('ul', { class: 'setup-steps' }, steps.map(step => h('li', {},
      step.action
        ? h('button', { type: 'button', class: 'setup-step', onclick: () => { void step.action?.() } },
          h('span', { class: 'setup-mark' }),
          h('span', { class: 'setup-label' }, step.label),
          icon('logout'))
        : h('a', { class: 'setup-step' + (step.done ? ' done' : ''), href: step.href },
          h('span', { class: 'setup-mark' }, step.done && icon('check')),
          h('span', { class: 'setup-label' }, step.label),
          icon('chevron'))))),
  })

  // ---------- Actionable health issues (shown only when something needs attention) ----------
  const issues: HealthIssue[] = []
  for (const device of attentionDevices.slice(0, 3)) {
    issues.push({
      tone: 'bad',
      title: tf('{user} 的「{host}」配置应用失败', { user: device.user_name ?? device.user_id, host: device.hostname || t('设备') }),
      sub: (device.applied_problems ?? []).join('；') || t('部分配置未生效'),
      href: '#/devices?state=attention',
      actionLabel: t('查看设备'),
      time: relative(device.applied_at),
    })
  }
  if (attentionDevices.length > 3) {
    issues.push({
      tone: 'bad',
      title: tf('另有 {n} 台设备配置异常', { n: attentionDevices.length - 3 }),
      href: '#/devices?state=attention',
      actionLabel: t('查看全部'),
    })
  }
  for (const ws of attentionWorkspaces.slice(0, 3)) {
    issues.push({
      tone: 'bad',
      title: tf('{user} 的云端工作区配置应用失败', { user: ws.userName || ws.userEmail || ws.userId }),
      sub: (ws.deviceSync?.appliedProblems ?? []).join('；') || t('部分配置未生效'),
      href: '#/workspaces',
      actionLabel: t('查看工作区'),
      time: relative(ws.deviceSync?.appliedAt),
    })
  }
  if (attentionWorkspaces.length > 3) {
    issues.push({
      tone: 'bad',
      title: tf('另有 {n} 个云端工作区配置异常', { n: attentionWorkspaces.length - 3 }),
      href: '#/workspaces',
      actionLabel: t('查看全部'),
    })
  }
  if (lastSync && (lastSync.status === 'blocked' || lastSync.status === 'failed')) {
    issues.push({
      tone: lastSync.status === 'failed' ? 'bad' : 'warn',
      title: lastSync.status === 'blocked' ? t('通讯录同步已暂停') : t('通讯录同步失败'),
      sub: lastSync.status === 'blocked' ? t('本次将停用过多成员，请预览变更后确认') : (lastSync.error || t('请检查应用权限与网络连接')),
      href: '#/identity',
      actionLabel: t('前往处理'),
      time: relative(lastSync.startedAt),
    })
  }
  if (quotaAlertCount > 0) {
    issues.push({
      tone: 'warn',
      title: tf('{n} 项额度接近或达到上限', { n: quotaAlertCount }),
      sub: t('用量已达 80% 及以上，超限后将按规则拦截或切换备用模型'),
      href: '#/quotas',
      actionLabel: t('查看额度'),
    })
  }
  if (!setup && unassignedActive > 0 && profiles.length > 0) {
    issues.push({
      tone: 'warn',
      title: tf('{n} 位在职成员未分配场景包', { n: unassignedActive }),
      sub: t('登录后将无法自动获取公司模型与工具策略'),
      href: '#/profiles',
      actionLabel: t('去分配'),
    })
  }
  if (isDirect && unpricedEnabled.length > 0 && (hasCostQuota || (usage?.totals?.unpriced ?? 0) > 0)) {
    issues.push({
      tone: 'warn',
      title: tf('{n} 个已启用模型未设置单价', { n: unpricedEnabled.length }),
      sub: t('这些模型的调用不会计入费用统计与费用额度'),
      href: '#/models',
      actionLabel: t('设置单价'),
    })
  }
  const kbPendingCount = ctx.counts?.kbPendingSubmissions ?? 0
  const skillPendingCount = ctx.counts?.skillPendingSubmissions ?? 0
  const kbActiveSpaceCount = kbSpaces.filter(item => item.archivedAt === null).length
  if (kbPendingCount > 0) {
    issues.push({
      tone: 'warn',
      title: tf('{n} 条知识库投稿待审核', { n: kbPendingCount }),
      sub: t('员工提交的共享文档审核通过后将同步至对应知识库'),
      href: '#/knowledge?view=submissions',
      actionLabel: t('前往审核'),
    })
  }
  if (skillPendingCount > 0) {
    issues.push({
      tone: 'warn',
      title: tf('{n} 条 Skill 投稿待审核', { n: skillPendingCount }),
      sub: t('员工提交的 Skill 分享申请待审查后上架至公司 Skill 库'),
      href: '#/skills?tab=submissions',
      actionLabel: t('前往审核'),
    })
  }
  if (deviceCounts.personal > 0) {
    issues.push({
      tone: '',
      title: tf('{n} 台设备正处于个人模式', { n: deviceCounts.personal }),
      sub: t('个人模式下不会应用组织配置的模型与策略'),
      href: '#/devices?state=personal',
      actionLabel: t('查看设备'),
    })
  }

  const writable = ctx.canWrite()
  const actionCenter = issues.length > 0 && panel({
    title: writable ? t('待处理事项') : t('运行与合规关注项'),
    actions: [badge(tf('{n} 项', { n: issues.length }), 'warn')],
    flush: true,
    body: h('ul', { class: 'feed' }, issues.map(item => h('li', {},
      h('div', { class: 'feed-icon ' + item.tone }, icon(item.tone === '' ? 'info' : 'alert')),
      h('div', { class: 'feed-text' },
        h('div', { class: 'cell-title' }, item.title),
        item.sub && h('div', { class: 'cell-sub' }, item.sub)),
      item.time && h('div', { class: 'feed-time' }, item.time),
      writable
        ? h('a', { class: 'btn small ghost', href: item.href }, item.actionLabel)
        : h('a', { class: 'btn small ghost', href: item.href }, t('查看'))))),
  })

  // ---------- Core operational KPIs (non-duplicative business signals) ----------
  const kpi = (label: string, value: string, sub: string, href: string, warn = false): HTMLAnchorElement => h('a', { class: 'kpi' + (warn ? ' warn' : ''), href },
    h('div', { class: 'kpi-label' }, label),
    h('div', { class: 'kpi-value' }, value),
    sub && h('div', { class: 'kpi-sub' }, sub))

  const deliveryKpi = enterpriseTotal > 0
    ? kpi(
      t('配置同步率'),
      percent(deviceCounts.current, enterpriseTotal),
      tf('{n} / {total} 台设备已同步', { n: deviceCounts.current, total: enterpriseTotal }) + (deviceCounts.personal > 0 ? tf('，另有 {p} 台处于个人模式', { p: deviceCounts.personal }) : ''),
      deviceCounts.attention > 0 ? '#/devices?state=attention' : '#/devices',
      deviceCounts.attention > 0,
    )
    : deviceCounts.personal > 0
      ? kpi(t('配置同步率'), t('仅个人模式'), tf('{n} 台设备处于个人模式', { n: deviceCounts.personal }), '#/devices?state=personal')
      : kpi(t('配置同步率'), '—', t('尚未接入企业设备'), '#/distribution')

  const memberCounts = usage ? resolveOverviewActiveMemberCounts(usage.totals, activeUsers.length) : undefined
  const adoptionKpi = usage && memberCounts
    ? kpi(
      t('30 天活跃成员'),
      memberCounts.total > 0 ? tf('{active} / {total} 人', { active: full(memberCounts.active), total: full(memberCounts.total) }) : tf('{n} 人', { n: full(memberCounts.active) }),
      tf('24 小时活跃设备 {n} 台', { n: full(online24h) })
        + (memberCounts.inactiveOrOther > 0 ? tf('，另有 {n} 个已停用或其他账号有调用', { n: full(memberCounts.inactiveOrOther) }) : ''),
      '#/usage',
    )
    : kpi(
      t('24 小时活跃设备'),
      tf('{n} 台', { n: full(online24h) }),
      tf('在职成员 {n} 人', { n: full(activeUsers.length) }),
      '#/devices',
    )

  const costKpi = usage
    ? kpi(
      t('近 30 天费用'),
      yuan(usage.totals.costMicros),
      usage.totals.requests > 0
        ? tf('{req} 次请求，{tok} Token', { req: full(usage.totals.requests), tok: compact(usage.totals.tokens) })
        : t('近 30 天暂无请求'),
      '#/usage',
    )
    : kpi(
      t('模型托管'),
      ctx.me.gateway === 'litellm' ? 'LiteLLM' : ctx.me.gateway === 'direct' ? t('内置托管') : t('未接入'),
      t('查看模型配置'),
      '#/models',
    )

  const usageIssues = (usage?.totals?.errors ?? 0) + (usage?.totals?.refused ?? 0)
  const safetyKpi = usage
    ? kpi(
      t('30 天异常与拦截'),
      usageIssues > 0 ? tf('{n} 次', { n: full(usageIssues) }) : t('无异常'),
      usageIssues > 0
        ? tf('失败 {e} 次，拦截 {r} 次', { e: full(usage.totals.errors), r: full(usage.totals.refused) })
        : t('无请求失败或拦截'),
      usageIssues > 0 ? '#/usage?status=error' : '#/usage',
      usageIssues > 0,
    )
    : kpi(
      t('场景包覆盖'),
      activeUsers.length > 0 ? tf('{n} / {total} 人', { n: full(coveredActive), total: full(activeUsers.length) }) : '—',
      unassignedActive > 0 ? tf('{n} 人尚未分配', { n: full(unassignedActive) }) : t('已覆盖全部在职成员'),
      '#/profiles',
      unassignedActive > 0,
    )

  const kpis = isSecadmin
    ? h('div', { class: 'kpis' },
      kpi(
        t('近 7 天 DLP 命中'),
        tf('{n} 次', { n: full(dlpStats?.totalHits ?? 0) }),
        secPolicy?.policy?.gatewayDlp?.enabled ? tf('当前动作：{a}', { a: dlpActionLabel(secPolicy.policy.gatewayDlp.action ?? 'audit') }) : t('云端防泄漏未开启'),
        '#/security/dlp',
        (dlpStats?.totalHits ?? 0) > 0,
      ),
      kpi(
        t('客户端安全基线'),
        profileTierLabel(secPolicy?.policy?.clientGuardrails?.profile ?? 'standard'),
        secPolicy?.policy?.clientGuardrails?.locked ? t('已锁定桌面端安全设置') : t('允许员工自行加严'),
        '#/security/client',
      ),
      kpi(
        t('接入与会话策略'),
        (org?.maxDevicesPerUser ?? 1) === 0 ? t('设备数不限') : tf('限 {n} 台设备', { n: org?.maxDevicesPerUser ?? 1 }),
        org?.idleTimeoutEnabled ? tf('静默 {n} 分钟自动退出', { n: org.idleTimeoutMinutes ?? 120 }) : t('未开启静默超时'),
        '#/security/governance',
      ),
      kpi(
        t('三员分立状态'),
        org?.threeAdminMode ? t('已开启') : t('传统模式'),
        org?.allowPersonal !== false ? t('允许切换个人模式') : t('已禁止个人模式'),
        '#/security/governance',
      ),
    )
    : isAuditor
      ? h('div', { class: 'kpis' },
        kpi(
          t('近 7 天 DLP 命中'),
          tf('{n} 次', { n: full(dlpStats?.totalHits ?? 0) }),
          tf('覆盖 {n} 条检测规则', { n: full((dlpStats?.rules ?? []).length) }),
          '#/security',
          (dlpStats?.totalHits ?? 0) > 0,
        ),
        kpi(
          t('近期审计事件'),
          tf('{n} 条', { n: full(events.length) }),
          t('前往审计日志执行哈希链完整性校验'),
          '#/audit',
        ),
        deliveryKpi,
        safetyKpi,
      )
      : h('div', { class: 'kpis' }, adoptionKpi, deliveryKpi, costKpi, safetyKpi)

  // ---------- Two-column operational pulse ----------
  const statRow = (label: string, value: string, href: string): HTMLLIElement => h('li', {}, h('a', { href },
    h('span', {}, label),
    h('span', { class: 'stat-end' }, h('span', { class: 'value' }, value), icon('chevron'))))

  const capabilityPanel = isSecadmin
    ? panel({
      title: t('安全治理快捷入口'),
      flush: true,
      body: h('ul', { class: 'stat-list' }, [
        statRow(t('云端防泄漏规则'), secPolicy?.policy?.gatewayDlp?.enabled ? dlpActionLabel(secPolicy.policy.gatewayDlp.action ?? 'audit') : t('未开启'), '#/security/dlp'),
        statRow(t('客户端安全基线'), profileTierLabel(secPolicy?.policy?.clientGuardrails?.profile ?? 'standard'), '#/security/client'),
        statRow(t('访问与会话治理'), org?.threeAdminMode ? t('三员分立') : t('传统模式'), '#/security/governance'),
        statRow(t('插件黑名单管控'), tf('{n} 个已禁用', { n: full((market.plugins ?? []).filter(p => p.status === 'blocked').length) }), '#/market/blocked'),
        statRow(t('身份源与登录方式'), tf('{n} 种生效', { n: full((identity?.signIn ?? []).length) }), '#/identity'),
      ]),
    })
    : panel({
      title: t('场景包覆盖与能力就绪'),
      actions: [h('a', { class: 'btn small ghost', href: '#/profiles' }, t('管理场景包'))],
      flush: true,
      body: h('ul', { class: 'stat-list' }, [
        statRow(t('在职成员场景包覆盖'), activeUsers.length > 0 ? tf('{n} / {total} 人', { n: full(coveredActive), total: full(activeUsers.length) }) : tf('{n} 个场景包', { n: full(profiles.length) }), '#/profiles'),
        unassignedActive > 0 && statRow(t('待分配场景包成员'), tf('{n} 人', { n: full(unassignedActive) }), '#/members'),
        isDirect && statRow(t('已启用模型'), tf('{n} 个', { n: full(enabledModels.length) }), '#/models'),
        statRow(t('能力中心（Skill / MCP / 插件）'), tf('{s} / {m} / {p}', { s: full(skills.length), m: full(mcps.length), p: full(approvedPlugins.length) }), '#/skills'),
        statRow(t('知识库'), kbPendingCount > 0 ? tf('{n} 个 · {p} 条待审', { n: full(kbActiveSpaceCount), p: full(kbPendingCount) }) : tf('{n} 个', { n: full(kbActiveSpaceCount) }), '#/knowledge'),
      ].filter(Boolean)),
    })

  const leftPulse = usage
    ? panel({
      title: t('近 14 天用量趋势'),
      actions: [h('a', { class: 'btn small ghost', href: '#/usage' }, t('用量分析'))],
      body: miniTrendChart(usage, today),
    })
    : panel({
      title: t('配置下发进度'),
      actions: [h('a', { class: 'btn small ghost', href: '#/devices' }, t('全部设备'))],
      body: rolloutPanel(activeDevices, revision),
    })

  const pulseGrid = h('div', { class: 'grid-2' }, leftPulse, capabilityPanel)

  // ---------- Recent meaningful changes (shown only when role can view audit) ----------
  const changes = events
    .filter(event => event.actorType === 'admin' && !NOISE_ACTIONS.has(event.action))
    .slice(0, 6)

  const recentChanges = canViewAudit ? panel({
    title: t('最近变更'),
    actions: [h('a', { class: 'btn small ghost', href: '#/audit' }, t('全部日志'))],
    flush: true,
    body: changes.length === 0
      ? empty({ iconName: 'history', title: t('暂无配置变更记录') })
      : h('ul', { class: 'feed' }, changes.map(event => {
        const actorId = event.actorId ?? ''
        const actor = actorId === 'bootstrap' ? t('初始管理员') : lookup.users.get(actorId) ?? actorId
        const targetText = eventTargetText(event, lookup)
        return h('li', {
          class: 'clickable',
          tabindex: '0',
          onclick: () => { void eventDetailDrawer(event, actor, targetText, true) },
          onkeydown: (keyEvent: KeyboardEvent) => { if (keyEvent.key === 'Enter' || keyEvent.key === ' ') { keyEvent.preventDefault(); void eventDetailDrawer(event, actor, targetText, true) } },
        },
        h('div', { class: 'feed-icon ' + actionTone(event.action) }, icon(eventIcon(event.action))),
        h('div', { class: 'feed-text' },
          h('div', {}, actor, ' ', actionLabel(event.action), targetText && [' ', h('b', {}, targetText)])),
        h('div', { class: 'feed-time' }, relative(event.at)))
      })),
  }) : null

  const headerActions: Child[] = []
  if (setupHidden) {
    headerActions.push(button(tf('快速开始 ({done}/{total})', { done: doneCount, total: steps.length }), {
      kind: 'ghost',
      onclick: () => {
        setQuickstartHidden(orgId, false)
        void ctx.refresh()
      },
    }))
  }
  if (isAuditor) {
    headerActions.push(h('a', { class: 'btn primary', href: '#/audit' }, icon('history'), t('进入审计日志')))
  } else if (isSecadmin) {
    headerActions.push(h('a', { class: 'btn primary', href: '#/security' }, icon('shield'), t('安全防护')))
  } else if (writable && joining) {
    headerActions.push(button(t('复制加入地址'), {
      iconName: 'copy',
      onclick: () => {
        void (async () => {
          try {
            const clipboard: Clipboard | undefined = navigator.clipboard
            if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('clipboard unavailable')
            await clipboard.writeText(joining.address)
            toast(t('已复制员工加入地址'))
          } catch {
            toast(t('无法自动复制，请前往「员工接入」页面手动复制'), 'bad')
          }
        })()
      },
    }))
    if (canShowSetup && !setupHidden && profiles.length === 0) {
      headerActions.push(h('a', { class: 'btn primary', href: '#/profiles/templates' }, icon('layers'), t('使用场景模板')))
    }
  } else if (writable) {
    headerActions.push(h('a', { class: bootstrapBanner ? 'btn' : 'btn primary', href: '#/distribution' }, icon('download'), t('员工接入')))
  }

  ctx.render([{ label: t('概览') }], [
    pageHead({ title: t('概览'), actions: headerActions }),
    bootstrapBanner,
    setup,
    actionCenter,
    kpis,
    pulseGrid,
    recentChanges,
  ].filter(Boolean))
}
