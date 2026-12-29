import type {
  CommandRiskCategory,
  DesiredSecurityPolicy,
  DlpAction,
  DlpConfidence,
  DlpRule,
  FileAction,
  RuleEffect,
  SecurityProfileTier,
  TenantSecurityPolicyDoc,
} from '@dsmatrix/security-policy/catalog'
import { t, tf } from './i18n.ts'
import { api, errorMessage } from './api.ts'
import { sameDirtyScope } from './hash-scope.ts'
import { orgTreePicker, orgTreePopover } from './org-tree.ts'
import {
  badge, busy, button, callout, confirmAction, empty, field, h, openDialog, orgDisplayName, pageHead, panel, readOnlyBanner, saveBar, segmentedControl, select, setFieldError, settingRow, switchControl, table, tabs, toast, type Child,
} from './ui.ts'
import type { ConsoleMe, ConsoleOrganization, ConsoleUserRecord, DepartmentRecord, TargetRef } from './types.ts'

export interface SecurityBreadcrumb {
  label: string
  href?: string
}

export interface SecurityContext {
  me: ConsoleMe
  signal?: AbortSignal
  canManageSecurity: () => boolean
  canViewAudit: () => boolean
  getSessionDraft: <T = unknown>(key: string) => T | null
  setSessionDraft: (key: string, value: unknown) => void
  setDirty: (flag: boolean, scope?: string) => void
  refresh: () => Promise<void> | void
  replaceHash: (nextHash: string) => void
  render: (crumbs: readonly SecurityBreadcrumb[], content: Child | readonly Child[]) => void
}

export interface EffectiveSecuritySource {
  field: string
  layer: string
  value: string
}

export interface EffectiveSecurityResponse {
  error?: string
  gatewayDlp?: {
    enabled?: boolean
    action?: DlpAction
  } | null
  security?: {
    profile?: SecurityProfileTier
  } | null
  mcpPolicy?: {
    allowUserDefined?: boolean
  } | null
  sources?: EffectiveSecuritySource[]
}

interface SecurityPolicyApiResponse {
  policy: TenantSecurityPolicyDoc
  builtinRules?: DlpRule[]
  profilePresets?: Partial<Record<SecurityProfileTier, DesiredSecurityPolicy>>
  gatewayKind?: string
  emergencyBypass?: boolean
}

interface DlpStatsRuleItem {
  ruleId: string
  hitCount: number
  affectedUserCount: number
  byAction?: {
    detected: number
    redacted: number
    blocked: number
  }
}

interface DlpStatsResponse {
  days?: number
  since?: string
  totalHits?: number
  rules?: DlpStatsRuleItem[]
}

interface DlpTestMatch {
  ruleId: string
  ruleName: string
  confidence: DlpConfidence
  action: DlpAction
  placeholder: string
}

interface DlpTestResponse {
  matches?: DlpTestMatch[]
  highestAction?: DlpAction
  redactedText?: string
}

interface SecurityPolicyDraft {
  userId: string | null | undefined
  baseJson: string
  policy: TenantSecurityPolicyDoc
}

interface AdminRoleCounts {
  admin: number
  sysadmin: number
  secadmin: number
  auditor: number
}

interface SecurityOrg extends ConsoleOrganization {
  maxDevicesPerUser?: number
  deviceLimitPolicy?: 'kick_oldest' | 'reject'
  idleTimeoutEnabled?: boolean
  idleTimeoutMinutes?: number
  kbSpaceManagerCrossDept?: boolean
  kbMaxSpacesPerCreator?: number
  revision?: number
}

interface OrgPatchResponse {
  allowPersonal?: boolean
  maxDevicesPerUser?: number
  deviceLimitPolicy?: 'kick_oldest' | 'reject'
  idleTimeoutEnabled?: boolean
  idleTimeoutMinutes?: number
  kbSpaceManagerCrossDept?: boolean
  kbMaxSpacesPerCreator?: number
  threeAdminMode?: boolean
  revision?: number
}

interface SegmentedOption<T extends string> {
  id: T
  label: () => string
}

const DLP_MODE_OPTIONS: readonly SegmentedOption<DlpAction>[] = [
  { id: 'audit', label: () => t('仅记录（观察）') },
  { id: 'redact', label: () => t('自动脱敏') },
  { id: 'block', label: () => t('直接拦截') },
]

function buttonTarget(event: Event): HTMLButtonElement | null {
  return event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
}

function parseDlpAction(value: string): DlpAction {
  if (value === 'block' || value === 'redact' || value === 'audit') return value
  return 'audit'
}

function parseRuleEffect(value: string): RuleEffect {
  if (value === 'allow' || value === 'prompt' || value === 'deny') return value
  return 'prompt'
}

export function dlpActionLabel(action: string | undefined): string {
  if (action === 'block') return t('直接拦截')
  if (action === 'redact') return t('自动脱敏')
  return t('仅记录')
}

function commandEffectLabel(effect: RuleEffect | string | undefined): string {
  if (effect === 'deny') return t('直接拦截')
  if (effect === 'allow') return t('允许')
  return t('询问确认')
}

const PROFILE_TIER_OPTIONS: readonly SegmentedOption<SecurityProfileTier>[] = [
  { id: 'relaxed', label: () => t('宽松') },
  { id: 'standard', label: () => t('标准') },
  { id: 'strict', label: () => t('严格') },
]

export function profileTierLabel(profile: string | null | undefined): string {
  const matched = PROFILE_TIER_OPTIONS.find(opt => opt.id === profile)
  return matched ? matched.label() : String(profile ?? '')
}

interface CommandCategoryItem {
  id: CommandRiskCategory
  label: () => string
  ref: string
}

const COMMAND_CATEGORIES: readonly CommandCategoryItem[] = [
  { id: 'destructive-fs', label: () => t('破坏性文件或磁盘删除'), ref: 'FS' },
  { id: 'remote-pipe-exec', label: () => t('远程下载直接管道执行'), ref: 'T1059' },
  { id: 'credential-path-access', label: () => t('命令触及受保护凭据路径'), ref: 'T1552' },
  { id: 'script-proxy-encoded', label: () => t('编码混淆或代理脚本执行'), ref: 'T1059 / T1218' },
  { id: 'persistence-schedule', label: () => t('计划任务或启动持久化修改'), ref: 'T1053' },
  { id: 'privilege-system-config', label: () => t('提权或系统服务配置修改'), ref: 'T1112 / T1548' },
]

const REMOTE_HTTP_OPTIONS: readonly SegmentedOption<RuleEffect>[] = [
  { id: 'allow', label: () => t('允许') },
  { id: 'prompt', label: () => t('确认') },
  { id: 'deny', label: () => t('拦截') },
]

function segmentedGroup<T extends string>(
  options: readonly SegmentedOption<T>[],
  current: T,
  disabled: boolean,
  onChange: (next: T) => void,
  ariaLabel: string,
): HTMLDivElement {
  return segmentedControl(
    options.map(opt => ({ id: opt.id, label: opt.label(), disabled })),
    current,
    {
      ariaLabel,
      onchange: (nextId) => {
        const matched = options.find(opt => opt.id === nextId)
        if (matched) onChange(matched.id)
      },
    },
  )
}

function splitCsvLines(raw: string | null | undefined): string[] {
  return String(raw ?? '')
    .split(/[\r\n,]+/)
    .map(item => item.trim())
    .filter(Boolean)
}

const FILE_RULE_PREFIX_RE = /^(?:~(?:$|[/\\])|<workspace>\/|<clientHome>\/|\*\*\/|\/|[A-Za-z]:[/\\])/
const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

function validateDomainRuleList(domains: readonly string[] | undefined): string {
  for (const raw of domains ?? []) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (trimmed.length > 255) {
      return tf('域名规则「{domain}」长度超过 255 字符', { domain: trimmed })
    }
    if (/\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes(':')) {
      return tf('域名「{domain}」仅填写主机名或 *.domain.com，请勿包含协议头、端口或路径', { domain: trimmed })
    }
    const normalized = trimmed.toLowerCase().replace(/\.+$/, '')
    const body = normalized.startsWith('*.') ? normalized.slice(2) : normalized
    const labels = body.split('.')
    if (body.includes('*') || (normalized.startsWith('*.') && labels.length < 2) || !labels.every(label => HOSTNAME_LABEL_RE.test(label))) {
      return tf('域名「{domain}」格式无效，仅支持精确域名或 *.domain.com 通配', { domain: trimmed })
    }
  }
  return ''
}

function effectiveFieldLabel(fieldName: string): string {
  if (fieldName === 'clientGuardrails') return t('客户端安全规则')
  if (fieldName === 'securityProfile') return t('安全防护级别')
  if (fieldName === 'gatewayDlp') return t('云端防泄漏')
  if (fieldName === 'mcpPolicy') return t('自定义 MCP 策略')
  return fieldName
}

function effectiveLayerLabel(layer: string): string {
  if (layer === 'tenant') return t('组织默认')
  if (layer === 'department') return t('部门覆盖')
  if (layer === 'user') return t('成员覆盖')
  if (layer === 'profile') return t('场景包')
  return layer
}

function effectiveValueLabel(value: string): string {
  if (value === 'disabled') return t('已关闭')
  if (value === 'strict' || value === 'standard' || value === 'relaxed') return profileTierLabel(value)
  if (value === 'audit' || value === 'redact' || value === 'block') return dlpActionLabel(value)
  if (value === 'allow') return t('允许')
  if (value === 'deny') return t('禁止')
  return value
}

/** Shared effective security policy view, reused in Member 360 and Security Inspector drawer. */
export function renderEffectiveSecuritySummary(inspectData: EffectiveSecurityResponse | null | undefined): HTMLDivElement | null {
  if (!inspectData) return null
  if (inspectData.error) return callout('bad', inspectData.error)
  return h('div', { class: 'effective-security-view' },
    h('div', { class: 'title-line effective-security-badges' },
      badge(tf('云端防泄漏：{v}', { v: inspectData.gatewayDlp?.enabled ? dlpActionLabel(inspectData.gatewayDlp.action) : t('关闭') }), inspectData.gatewayDlp?.enabled ? 'accent plain' : 'plain'),
      badge(tf('防护级别：{v}', { v: profileTierLabel(inspectData.security?.profile ?? 'standard') }), 'plain'),
      badge(tf('自定义 MCP：{v}', { v: inspectData.mcpPolicy?.allowUserDefined === false ? t('禁止') : t('允许') }), 'plain'),
    ),
    table([
      { label: t('策略项'), cell: s => h('div', {}, h('div', { class: 'cell-title' }, effectiveFieldLabel(s.field)), h('div', { class: 'cell-sub mono' }, s.field)) },
      { label: t('生效来源层级'), cell: s => badge(effectiveLayerLabel(s.layer), 'plain') },
      { label: t('合成结果'), cell: s => h('span', {}, effectiveValueLabel(s.value)) },
    ], inspectData.sources ?? []))
}

function openEnableThreeAdminDialog(ctx: SecurityContext, roleCount: AdminRoleCounts, onBeforeRefresh?: () => void): void {
  const isLegacyAdmin = ctx.me.role === 'admin'
  void openDialog<boolean>({
    title: t('开启三员分立治理模式'),
    compact: true,
    build: (close) => {
      const selfRoleSel = isLegacyAdmin
        ? select([
          ['sysadmin', t('系统管理员（负责配置、模型、场景包与知识库空间）')],
          ['secadmin', t('安全保密管理员（负责角色、安全策略、身份与权限）')],
        ], 'secadmin', () => {}, t('当前账号转换角色'))
        : null
      return {
        body: [
          callout('info', t('开启后，系统管理员、安全保密管理员与安全审计员将严格职责互斥，普通全权管理员角色将被停用。')),
          h('dl', { class: 'props' },
            h('dt', {}, t('在职系统管理员')), h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.sysadmin })),
            h('dt', {}, t('在职安全保密管理员')), h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.secadmin })),
            h('dt', {}, t('在职安全审计员')), h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.auditor }))),
          selfRoleSel ? h('div', { class: 'field' }, h('div', { class: 'label' }, t('将当前账号转换为')), selfRoleSel) : null,
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => { close(undefined) } }),
          button(t('确认开启'), {
            kind: 'primary',
            onclick: (event) => {
              void busy(buttonTarget(event), async () => {
                await api('PATCH', '/admin/api/organization', {
                  threeAdminMode: true,
                  ...(selfRoleSel !== null ? { selfRole: selfRoleSel.value } : {}),
                })
                toast(t('已开启三员分立治理模式'))
                close(true)
                onBeforeRefresh?.()
                void ctx.refresh()
              })
            },
          }),
        ],
      }
    },
  })
}

/** Session-scoped key for unsaved security policy draft kept across in-scope #/security/* hashchange transitions. */
const POLICY_DRAFT_KEY = 'security:policy-draft'

function normalizePolicyDoc(raw: TenantSecurityPolicyDoc): TenantSecurityPolicyDoc {
  const cloned = structuredClone(raw)
  const rawDlp = cloned.gatewayDlp
  cloned.gatewayDlp = {
    ...rawDlp,
    enabled: rawDlp?.enabled === true,
    action: rawDlp?.action ?? 'audit',
  }
  const cg = cloned.clientGuardrails ?? {}
  if (Array.isArray(cg.files?.rules)) {
    cg.files = {
      ...cg.files,
      rules: cg.files.rules.map((rule) => ({
        ...rule,
        actions: Array.isArray(rule.actions) ? rule.actions : [],
      })),
    }
  }
  cloned.clientGuardrails = cg
  cloned.overrides = Array.isArray(cloned.overrides) ? cloned.overrides : []
  return cloned
}

export async function render(ctx: SecurityContext, rawTab = 'overview'): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSecurity()
  const canViewStats = ctx.canManageSecurity() || ctx.canViewAudit()
  const validTabs = new Set(['overview', 'dlp', 'client', 'governance'])
  let activeTab = validTabs.has(rawTab) ? rawTab : 'overview'

  const [policyResp, statsResp, users, departments, recentRuns] = await Promise.all([
    api<SecurityPolicyApiResponse>('GET', '/admin/api/security/policy', undefined, reqOpts),
    canViewStats ? api<DlpStatsResponse>('GET', '/admin/api/security/dlp-stats?days=7', undefined, reqOpts).catch(() => null) : Promise.resolve(null),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[]),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch(() => [] as DepartmentRecord[]),
    canViewStats
      ? api<Array<{ id: string; status: string; denial_count: number }>>('GET', '/admin/api/runs?limit=20', undefined, reqOpts).catch(() => [])
      : Promise.resolve([]),
  ])
  if (ctx.signal?.aborted) return

  const getOrg = (): SecurityOrg => (ctx.me.organization ?? { id: '', name: '' }) as SecurityOrg

  let savedPolicy = normalizePolicyDoc(policyResp.policy)
  let savedPolicyJson = JSON.stringify(savedPolicy)
  let dirty = false
  let policy = structuredClone(savedPolicy)
  const pendingDraft = ctx.getSessionDraft<SecurityPolicyDraft>(POLICY_DRAFT_KEY)
  if (canEdit && pendingDraft !== null && pendingDraft.userId === ctx.me.id) {
    if (pendingDraft.baseJson === savedPolicyJson) {
      policy = normalizePolicyDoc(pendingDraft.policy)
      dirty = true
      ctx.setDirty(true, '#/security')
    } else {
      ctx.setSessionDraft(POLICY_DRAFT_KEY, null)
      toast(t('服务端安全策略已更新，未保存的草稿已丢弃，请基于最新策略重新编辑'), 'warn')
    }
  } else if (pendingDraft !== null) {
    ctx.setSessionDraft(POLICY_DRAFT_KEY, null)
  }
  if (ctx.signal) {
    ctx.signal.addEventListener('abort', () => {
      if (!sameDirtyScope('#/security', location.hash)) {
        ctx.setSessionDraft(POLICY_DRAFT_KEY, null)
      }
    }, { once: true })
  }
  const builtinRules = policyResp.builtinRules ?? []
  const profilePresets = policyResp.profilePresets ?? {}
  const gatewayKind = policyResp.gatewayKind ?? 'direct'
  const emergencyBypass = policyResp.emergencyBypass === true
  let stats = statsResp
  let showDisabledRules = false

  const navHost = h('div')
  const tabBodyHost = h('div')
  const saveBarHost = h('div')

  const markDirty = (): void => {
    dirty = true
    ctx.setSessionDraft(POLICY_DRAFT_KEY, { userId: ctx.me.id, baseJson: savedPolicyJson, policy })
    ctx.setDirty(true, '#/security')
    drawNav()
    drawSaveBar()
  }

  const clearDirty = (): void => {
    dirty = false
    ctx.setSessionDraft(POLICY_DRAFT_KEY, null)
    ctx.setDirty(false)
  }

  const confirmDiscardPolicyIfDirty = (): Promise<boolean> => {
    if (!dirty) return Promise.resolve(true)
    return confirmAction({
      title: t('放弃未保存的安全策略？'),
      text: t('切换三员分立模式后将刷新页面，当前未保存的安全策略草稿将会丢失'),
      confirmLabel: t('继续并放弃草稿'),
    })
  }

  const persistPolicy = (triggerBtn: HTMLButtonElement | null) => busy(triggerBtn, async () => {
    const egress = policy.clientGuardrails.network?.egress
    const domainErr = validateDomainRuleList(egress?.allowDomains) || validateDomainRuleList(egress?.denyDomains)
    if (domainErr) {
      if (activeTab !== 'client') switchTab('client')
      toast(domainErr, 'bad')
      return
    }
    const saved = await api<{ policy: TenantSecurityPolicyDoc }>('PUT', '/admin/api/security/policy', policy)
    savedPolicy = normalizePolicyDoc(saved.policy)
    savedPolicyJson = JSON.stringify(savedPolicy)
    policy = structuredClone(savedPolicy)
    dirty = false
    ctx.setSessionDraft(POLICY_DRAFT_KEY, null)
    ctx.setDirty(false)
    toast(t('安全策略已保存并生效'))
    drawAll()
  })

  const drawSaveBar = (): void => {
    if (!canEdit || !dirty) {
      saveBarHost.replaceChildren()
      return
    }
    saveBarHost.replaceChildren(saveBar({
      message: t('当前有未保存的安全策略更改'),
      saveLabel: t('保存安全策略'),
      onDiscard: () => {
        policy = structuredClone(savedPolicy)
        dirty = false
        ctx.setSessionDraft(POLICY_DRAFT_KEY, null)
        ctx.setDirty(false)
        drawAll()
      },
      onSave: (btn) => { void persistPolicy(btn) },
    }))
  }

  const openIgnorePatternDialog = (ruleId: string): void => {
    const patternInput = h('input', { placeholder: t('例如：^AKIA_INTERNAL_TEST_') })
    const errNode = h('div', { class: 'error', role: 'alert' })
    void openDialog({
      title: tf('为规则 {id} 添加忽略模式', { id: ruleId }),
      compact: true,
      isDirty: () => patternInput.value.trim() !== '',
      build: (close) => ({
        body: [
          field(t('忽略正则模式'), patternInput, t('匹配该正则的敏感值将被跳过，降低内部测试或文档示例误报'), errNode),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close(undefined) } }),
          button(t('加入待保存策略'), {
            kind: 'primary',
            onclick: () => {
              const pat = patternInput.value.trim()
              if (pat === '') { setFieldError(patternInput, errNode, t('请输入忽略模式')); patternInput.focus(); return }
              policy.gatewayDlp.ruleOverrides ??= {}
              const cur = policy.gatewayDlp.ruleOverrides[ruleId] ?? {}
              const nextList = [...new Set([...(cur.ignorePatterns ?? []), pat])]
              policy.gatewayDlp.ruleOverrides[ruleId] = { ...cur, ignorePatterns: nextList }
              markDirty()
              if (activeTab === 'dlp') drawBody()
              close(undefined)
            },
          }),
        ],
      }),
    })
  }

  const openAddCustomRuleDialog = (): void => {
    const errNode = h('div', { class: 'error', role: 'alert' })
    const idInput = h('input', {
      placeholder: 'corp-secret-token',
      oninput: () => { setFieldError(idInput, errNode, '') },
    })
    const nameInput = h('input', { placeholder: t('公司内部业务令牌') })
    const patternInput = h('input', {
      placeholder: 'CORP-TOK-[0-9A-Z]{16}',
      oninput: () => { setFieldError(patternInput, errNode, '') },
    })
    const actionSelect = select([
      ['audit', t('仅记录（新建推荐）')],
      ['redact', t('自动脱敏')],
      ['block', t('直接拦截')],
    ], 'audit', () => {}, t('处置方式'))
    void openDialog({
      title: t('新增企业自定义 DLP 规则'),
      isDirty: () => idInput.value.trim() !== '' || nameInput.value.trim() !== '' || patternInput.value.trim() !== '',
      build: (close) => ({
        body: [
          field(t('规则 ID'), idInput, t('仅允许字母、数字和 . _ -')),
          field(t('规则可读名称'), nameInput, t('拦截提示与审计中展示的名称')),
          field(t('匹配正则表达式'), patternInput, t('保存时服务端将执行 ReDoS 与常规样本误报冒烟检查')),
          field(t('处置方式'), actionSelect, t('新建自定义规则默认先以“仅记录”模式灰度观察')),
          errNode,
        ],
        actions: [
          button(t('取消'), { onclick: () => { close(undefined) } }),
          button(t('添加规则'), {
            kind: 'primary',
            onclick: () => {
              setFieldError(idInput, errNode, '')
              setFieldError(patternInput, errNode, '')
              const id = idInput.value.trim()
              const name = nameInput.value.trim()
              const pattern = patternInput.value.trim()
              if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
                setFieldError(idInput, errNode, t('请填写合法的规则 ID 和正则表达式'))
                idInput.focus()
                return
              }
              if (pattern === '') {
                setFieldError(patternInput, errNode, t('请填写合法的规则 ID 和正则表达式'))
                patternInput.focus()
                return
              }
              policy.gatewayDlp.customRules ??= []
              if (builtinRules.some(item => item.id === id)) {
                setFieldError(idInput, errNode, t('该规则 ID 与内置规则冲突，请使用其他标识'))
                idInput.focus()
                return
              }
              if (policy.gatewayDlp.customRules.some(item => item.id === id)) {
                setFieldError(idInput, errNode, t('已存在相同规则 ID，请使用其他标识'))
                idInput.focus()
                return
              }
              policy.gatewayDlp.customRules.push({
                id,
                name: name || id,
                enabled: true,
                action: parseDlpAction(actionSelect.value),
                pattern,
              })
              markDirty()
              drawBody()
              close(undefined)
            },
          }),
        ],
      }),
    })
  }

  const openAddOverrideDialog = (): void => {
    let selectedItems: TargetRef[] = []
    let ovAction: DlpAction = 'audit'
    let ovEnabled = true
    const pickerErr = h('div', { class: 'error', role: 'alert' })
    const picker = orgTreePicker({
      orgName: orgDisplayName(getOrg().name),
      departments,
      users: users.filter(u => u.status === 'active'),
      mode: 'multi',
      allowTenant: false,
      allowDepartment: true,
      allowUser: true,
      showSelectedPane: true,
      selected: [],
      onChange: (items) => {
        selectedItems = items
        pickerErr.textContent = ''
      },
    })
    const actionSelect = select([
      ['audit', t('仅记录')],
      ['redact', t('自动脱敏')],
      ['block', t('直接拦截')],
    ], ovAction, (v) => { ovAction = parseDlpAction(v) }, t('云端处置方式'))
    void openDialog({
      title: t('添加部门或成员分级覆盖'),
      wide: true,
      isDirty: () => selectedItems.length > 0,
      build: (close) => ({
        body: [
          field(t('目标部门或成员'), picker.element, t('可按组织树检索并勾选一个或多个部门或成员'), pickerErr),
          settingRow({
            title: t('启用云端防泄漏'),
            control: switchControl({ checked: ovEnabled, label: t('启用云端防泄漏'), onchange: (next, _e, set) => { ovEnabled = next; set(next) } }),
          }),
          field(t('云端处置方式'), actionSelect),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close(undefined) } }),
          button(t('添加覆盖'), {
            kind: 'primary',
            onclick: () => {
              const chosen = picker.getSelected()
              if (chosen.length === 0) {
                pickerErr.textContent = t('请至少选择一个部门或成员')
                return
              }
              for (const item of chosen) {
                const targetType: 'department' | 'user' = item.type === 'department' ? 'department' : 'user'
                const targetId = item.id
                policy.overrides = policy.overrides.filter(ov => !(ov.targetType === targetType && ov.targetId === targetId))
                policy.overrides.push({
                  id: `${targetType}:${targetId}`,
                  targetType,
                  targetId,
                  gatewayDlpEnabled: ovEnabled,
                  gatewayDlpAction: ovAction,
                })
              }
              markDirty()
              drawBody()
              close(undefined)
            },
          }),
        ],
      }),
    })
  }

  const openSimulatorDrawer = (): void => {
    const sampleInput = h('textarea', {
      rows: 5,
      'data-modal-autofocus': true,
      placeholder: t('粘贴测试文本（如模拟密钥或连接串）以预览命中规则与脱敏结果，不会写入审计日志'),
    })
    const simResultHost = h('div')
    void openDialog({
      title: t('云端防泄漏规则模拟测试'),
      drawer: true,
      wide: true,
      build: (close) => {
        const runSimBtn = button(t('模拟扫描测试'), {
          kind: 'primary',
          onclick: (event) => {
            void busy(buttonTarget(event), async () => {
              const res = await api<DlpTestResponse>('POST', '/admin/api/security/dlp-test', { sample: sampleInput.value, config: policy.gatewayDlp })
              const matches = res.matches ?? []
              if (matches.length === 0) {
                simResultHost.replaceChildren(callout('ok', t('未命中任何敏感信息规则')))
                return
              }
              const resultNodes: Node[] = [
                callout('warn', tf('命中 {n} 处敏感信息（最高动作：{action}）', { n: matches.length, action: dlpActionLabel(res.highestAction ?? 'audit') })),
              ]
              const tbl = table([
                { label: t('规则'), cell: m => `${m.ruleName} (${m.ruleId})` },
                { label: t('准确度'), cell: m => badge(m.confidence === 'high' ? t('高') : t('一般'), m.confidence === 'high' ? 'accent plain' : 'plain') },
                { label: t('动作'), cell: m => badge(dlpActionLabel(m.action), m.action === 'block' ? 'bad plain' : m.action === 'redact' ? 'warn plain' : 'plain') },
                { label: t('脱敏占位符'), cell: m => h('span', { class: 'mono' }, m.placeholder) },
              ], matches)
              if (tbl instanceof Node) resultNodes.push(tbl)
              resultNodes.push(field(t('脱敏后文本预览'), h('textarea', { rows: 3, readonly: true, value: res.redactedText ?? '' })))
              simResultHost.replaceChildren(...resultNodes)
            })
          },
        })
        return {
          body: [
            callout('info', t('测试将直接基于当前编辑中的云端防泄漏草稿规则执行，不会写入审计日志。')),
            field(t('测试样本'), sampleInput),
            simResultHost,
          ],
          actions: [button(t('关闭'), { onclick: () => { close(undefined) } }), runSimBtn],
        }
      },
    })
  }

  const openInspectorDrawer = (): void => {
    let selectedUserId = users[0]?.id ?? ''
    let inspectData: EffectiveSecurityResponse | null = null
    let inspectLoading = false
    let inspectSeq = 0
    const resultHost = h('div')
    const drawResult = (): void => {
      if (inspectLoading) {
        resultHost.replaceChildren(h('p', { class: 'muted' }, t('正在查询成员最终生效的安全规则…')))
        return
      }
      if (!inspectData) {
        resultHost.replaceChildren(empty({ iconName: 'shield', title: t('选择成员查看生效规则'), text: t('系统将综合租户默认策略、部门/成员覆盖与场景包配置，展示最终合成结果') }))
        return
      }
      const summary = renderEffectiveSecuritySummary(inspectData)
      if (summary) resultHost.replaceChildren(summary)
    }
    const loadFor = async (uid: string): Promise<void> => {
      if (!uid) return
      const seq = ++inspectSeq
      inspectLoading = true
      drawResult()
      try {
        const res = await api<EffectiveSecurityResponse>('GET', '/admin/api/security/effective/' + encodeURIComponent(uid), undefined, reqOpts)
        if (seq !== inspectSeq) return
        inspectData = res
      } catch (err) {
        if (seq !== inspectSeq) return
        inspectData = { error: errorMessage(err) }
      } finally {
        if (seq === inspectSeq) {
          inspectLoading = false
          drawResult()
        }
      }
    }
    const detailLink = h('a', { class: 'btn small ghost', href: selectedUserId ? '#/members/' + selectedUserId + '/security' : '#/members' }, t('查看成员详情'))
    const picker = orgTreePopover({
      orgName: orgDisplayName(getOrg().name),
      departments,
      users,
      value: selectedUserId ? { type: 'user', id: selectedUserId } : null,
      allowTenant: false,
      allowDepartment: false,
      allowUser: true,
      placeholder: t('按姓名或部门检索成员'),
      onSelect: (picked) => {
        if (picked?.type === 'user' && picked.id) {
          selectedUserId = picked.id
          detailLink.setAttribute('href', '#/members/' + selectedUserId + '/security')
          void loadFor(selectedUserId)
        }
      },
    })
    void openDialog({
      title: t('成员生效安全规则排查'),
      drawer: true,
      wide: true,
      build: (close) => {
        detailLink.addEventListener('click', () => { close(undefined) })
        return {
          body: [
            h('div', { class: 'title-line' }, picker, selectedUserId ? detailLink : null),
            resultHost,
          ],
          actions: [button(t('关闭'), { autofocus: true, onclick: () => { close(undefined) } })],
          onMount: () => { if (selectedUserId) void loadFor(selectedUserId); else drawResult() },
        }
      },
    })
  }

  const applyProfilePresetToClientGuardrails = (cg: DesiredSecurityPolicy, tier: SecurityProfileTier): void => {
    cg.profile = tier
    const preset = profilePresets[tier]
    if (!preset) return
    if (preset.disallowDangerFullAccess !== undefined) cg.disallowDangerFullAccess = preset.disallowDangerFullAccess
    if (preset.disablePtcNodeApi !== undefined) cg.disablePtcNodeApi = preset.disablePtcNodeApi
    if (preset.files) {
      cg.files ??= {}
      if (preset.files.protectSensitiveRead !== undefined) cg.files.protectSensitiveRead = preset.files.protectSensitiveRead
      if (preset.files.protectEnvFiles !== undefined) cg.files.protectEnvFiles = preset.files.protectEnvFiles
    }
    if (preset.commands) {
      cg.commands ??= { enabled: true, categories: {}, optionalHardening: {} }
      if (preset.commands.enabled !== undefined) cg.commands.enabled = preset.commands.enabled
      if (preset.commands.categories) cg.commands.categories = structuredClone(preset.commands.categories)
      cg.commands.optionalHardening = {
        wsl: false,
        osascript: false,
        ...(preset.commands.optionalHardening ? structuredClone(preset.commands.optionalHardening) : {}),
      }
    }
    if (preset.network?.egress) {
      cg.network ??= { egress: {} }
      cg.network.egress ??= {}
      if (preset.network.egress.allowIntranetHttp !== undefined) cg.network.egress.allowIntranetHttp = preset.network.egress.allowIntranetHttp
      if (preset.network.egress.remoteHttpEffect !== undefined) cg.network.egress.remoteHttpEffect = preset.network.egress.remoteHttpEffect
      if (preset.network.egress.onNonInteractive !== undefined) cg.network.egress.onNonInteractive = preset.network.egress.onNonInteractive
    }
    if (preset.dlp) {
      cg.dlp ??= { enabled: true, action: 'redact', excludePublicExamples: true, ignorePatterns: [] }
      if (preset.dlp.enabled !== undefined) cg.dlp.enabled = preset.dlp.enabled
      if (preset.dlp.action !== undefined) cg.dlp.action = preset.dlp.action
      if (preset.dlp.excludePublicExamples !== undefined) cg.dlp.excludePublicExamples = preset.dlp.excludePublicExamples
    }
  }

  const buildOverviewTab = (): HTMLElement[] => {
    const gw = policy.gatewayDlp
    const cg = policy.clientGuardrails
    const org = getOrg()
    const kpi = (label: string, value: string, sub: string, onClickTab: string): HTMLButtonElement => h('button', {
      type: 'button',
      class: 'kpi kpi-btn',
      onclick: () => { switchTab(onClickTab) },
    },
    h('div', { class: 'kpi-label' }, label),
    h('div', { class: 'kpi-value' }, value),
    h('div', { class: 'kpi-sub' }, sub))

    const summaryCards = h('div', { class: 'kpis' },
      kpi(
        t('云端防泄漏'),
        gw.enabled ? dlpActionLabel(gw.action) : t('已关闭'),
        tf('内置 {b} 条 · 自定义 {c} 条 · 分级覆盖 {o} 条', { b: builtinRules.length, c: (gw.customRules ?? []).length, o: policy.overrides.length }),
        'dlp',
      ),
      kpi(
        t('客户端防护基线'),
        profileTierLabel(cg.profile ?? 'standard'),
        cg.locked ? t('已锁定客户端设置') : t('允许员工在公司基线上加严'),
        'client',
      ),
      kpi(
        t('单人设备上限'),
        (org.maxDevicesPerUser ?? 1) === 0 ? t('不限制') : tf('{n} 台', { n: org.maxDevicesPerUser ?? 1 }),
        org.idleTimeoutEnabled ? tf('静默 {n} 分钟自动退出', { n: org.idleTimeoutMinutes ?? 120 }) : t('未开启静默超时'),
        'governance',
      ),
      kpi(
        t('治理模式'),
        org.threeAdminMode ? t('三员分立') : t('传统单管理员'),
        org.allowPersonal !== false ? t('允许切换个人模式') : t('已禁止切换个人模式'),
        'governance',
      ),
    )

    const rules = stats?.rules ?? []
    const statsBody: Child = !canViewStats
      ? callout('info', t('当前角色无权查看网关防泄漏命中统计'))
      : stats === null
        ? callout('info', t('暂无近 7 天网关防泄漏命中统计数据'))
        : rules.length === 0
          ? empty({ iconName: 'shield', title: t('近 7 天无敏感信息命中'), text: t('开启网关防泄漏观察模式后，命中规则统计将显示在此处，便于灰度调优后切换至脱敏或阻断模式') })
          : [
              h('p', { class: 'help' }, tf('近 7 天累计命中 {n} 次，覆盖 {r} 条规则（脱敏聚合视图，不含个人对话原文）', { n: stats.totalHits ?? 0, r: rules.length })),
              table([
                { label: t('规则 ID'), cell: r => h('span', { class: 'mono' }, r.ruleId) },
                { label: t('命中次数'), className: 'right', cell: r => h('span', { class: 'num' }, String(r.hitCount)) },
                { label: t('受影响成员'), className: 'right', cell: r => h('span', { class: 'num' }, String(r.affectedUserCount)) },
                { label: t('处置分布'), cell: r => h('div', { class: 'title-line' },
                  (r.byAction?.detected ?? 0) > 0 ? badge(tf('审计 {n}', { n: r.byAction?.detected ?? 0 }), 'plain') : null,
                  (r.byAction?.redacted ?? 0) > 0 ? badge(tf('脱敏 {n}', { n: r.byAction?.redacted ?? 0 }), 'warn plain') : null,
                  (r.byAction?.blocked ?? 0) > 0 ? badge(tf('阻断 {n}', { n: r.byAction?.blocked ?? 0 }), 'bad plain') : null,
                ) },
                { label: '', className: 'right', cell: r => canEdit ? button(t('添加忽略模式'), {
                  kind: 'small',
                  onclick: () => { openIgnorePatternDialog(r.ruleId) },
                }) : null },
              ], rules),
            ]

    const statsPanel = panel({
      title: t('近 7 天网关防泄漏命中统计'),
      description: t('用于从观察期平滑过渡到自动脱敏与阻断模式'),
      actions: canViewStats ? [
        button(t('刷新统计'), {
          kind: 'small',
          iconName: 'refresh',
          onclick: (ev) => {
            void busy(buttonTarget(ev), async () => {
              stats = await api<DlpStatsResponse>('GET', '/admin/api/security/dlp-stats?days=7')
              drawBody()
            })
          },
        }),
      ] : [],
      body: statsBody,
    })

    const totalDenials = recentRuns.reduce((sum, r) => sum + (Number(r.denial_count) || 0), 0)
    const failedRunsCount = recentRuns.filter(r => r.status === 'failed' || r.status === 'timed_out').length
    const autoAlert = (canViewStats && (totalDenials > 0 || failedRunsCount > 0))
      ? callout(
          totalDenials > 0 ? 'bad' : 'warn',
          h('span', {},
            tf('近期自动任务累计出现 {d} 次策略拦截、{f} 次执行异常。', { d: totalDenials, f: failedRunsCount }),
            ' ',
            h('a', { href: '#/runs' }, t('查看运行记录'))),
        )
      : null

    return [autoAlert, summaryCards, statsPanel].filter((node): node is HTMLElement => node !== null)
  }

  const buildDlpTab = (): HTMLElement[] => {
    const gw = policy.gatewayDlp
    const isEnabled = gw.enabled === true
    const rotateBtn = canEdit ? button(t('轮换脱敏指纹密钥'), {
      kind: 'small',
      iconName: 'key',
      onclick: (event) => {
        const trigger = buttonTarget(event)
        void (async () => {
          const ok = await confirmAction({
            title: t('轮换租户脱敏指纹密钥？'),
            text: t('轮换后将生成全新的租户级加盐 HMAC 密钥，新请求的脱敏占位符指纹会发生变化，但不影响服务运行或全局 DSMATRIX_SERVER_SECRET。'),
            confirmLabel: t('确认轮换'),
            danger: true,
          })
          if (!ok) return
          await busy(trigger, async () => {
            const res = await api<{ rotatedAt: number }>('POST', '/admin/api/security/rotate-hmac-key', {})
            policy.hmacKeyRotatedAt = res.rotatedAt
            toast(t('脱敏指纹密钥已轮换'))
            drawBody()
          })
        })()
      },
    }) : null
    const testBtn = button(t('测试规则'), { kind: 'small', iconName: 'shield', onclick: () => { openSimulatorDrawer() } })

    const overrides = policy.overrides
    const deptName = new Map(departments.map(d => [d.id, d.name]))
    const userName = new Map(users.map(u => [u.id, u.name]))

    const mainPanel = panel({
      title: t('云端防泄漏（网关检测）'),
      description: t('经由公司网关的模型请求和远程 MCP 调用，将实时检测敏感信息并按规则记录、脱敏或拦截'),
      actions: [testBtn, rotateBtn].filter(Boolean),
      body: [
        gatewayKind !== 'direct' ? callout('warn', t('当前服务端未运行在 DSMATRIX_GATEWAY=direct 内置直连网关模式，云端防泄漏仅在直连网关转发路径生效。')) : null,
        emergencyBypass ? callout('bad', t('当前已启用应急旁路开关（DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=1），云端防泄漏临时切换为仅记录不拦截。')) : null,
        settingRow({
          title: t('启用云端防泄漏'),
          description: t('开启后所有经由公司网关的模型请求与远程 MCP 调用都将接受实时敏感信息检测'),
          controlText: isEnabled ? t('已开启') : t('已关闭'),
          noDivider: !isEnabled,
          control: switchControl({
            checked: isEnabled,
            label: t('启用云端防泄漏'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { gw.enabled = next; set(next); markDirty(); drawBody() },
          }),
        }),
        ...(isEnabled ? [
          settingRow({
            title: t('默认处置方式'),
            description: t('建议先以「仅记录」观察 7 天命中统计，确认无业务误报后再切换至「自动脱敏」或「直接拦截」'),
            control: segmentedGroup(DLP_MODE_OPTIONS, gw.action, !canEdit, (next) => {
              gw.action = next
              markDirty()
              drawBody()
            }, t('默认处置方式')),
          }),
          settingRow({
            title: t('阻断历史对话中的既有敏感内容'),
            description: t('默认关闭：阻断模式下仅阻断本轮新增输入，历史上下文中的既有敏感片段自动就地脱敏放行，避免整段会话卡死'),
            control: switchControl({
              checked: gw.blockHistoricalMessages === true,
              label: t('阻断历史对话中的既有敏感内容'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { gw.blockHistoricalMessages = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('排除公开文档示例与测试占位凭据'),
            description: t('自动跳过 AKIAIOSFODNN7EXAMPLE、jwt.io 示例与 sk-test-* 等公开示例值，降低开发文档误报'),
            control: switchControl({
              checked: gw.excludePublicExamples !== false,
              label: t('排除公开文档示例与测试占位凭据'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { gw.excludePublicExamples = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('模型出站响应敏感信息观察审计'),
            description: t('开启后以仅记录方式扫描模型流式与非流式出站响应（含工具调用参数与 Responses 输出），不影响响应转发'),
            control: switchControl({
              checked: gw.observeResponses === true,
              label: t('模型出站响应敏感信息观察审计'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { gw.observeResponses = next; set(next); markDirty() },
            }),
          }),
        ] : [
          callout('info', h('div', { class: 'title-line' },
            h('span', {}, tf('云端防泄漏当前已关闭，已内置 {n} 条敏感凭据检测规则。开启开关后可配置默认处置与逐条规则。', { n: builtinRules.length })),
            button(showDisabledRules ? t('收起内置规则预览') : t('展开预览内置规则'), {
              kind: 'small ghost',
              onclick: () => { showDisabledRules = !showDisabledRules; drawBody() },
            }))),
        ]),
      ].filter(Boolean),
    })

    const rulesPanels = (isEnabled || showDisabledRules) ? [
      panel({
        title: t('内置凭据检测规则'),
        description: tf('共 {n} 条内置高准确度凭据与密钥规则，可按需单独停用或覆盖处置动作', { n: builtinRules.length }),
        flush: true,
        body: table([
          { label: t('规则名称'), cell: r => h('div', {}, h('div', { class: 'cell-title' }, r.name), h('div', { class: 'cell-sub mono' }, r.id)) },
          { label: t('准确度'), cell: r => badge(r.confidence === 'high' ? t('高') : t('一般'), r.confidence === 'high' ? 'accent plain' : 'plain') },
          { label: t('启用'), cell: r => {
            const ov = gw.ruleOverrides?.[r.id]
            const on = ov?.enabled !== false
            return switchControl({
              checked: on,
              label: r.name,
              disabled: !canEdit,
              onchange: (next, _e, set) => {
                gw.ruleOverrides ??= {}
                gw.ruleOverrides[r.id] = { ...(gw.ruleOverrides[r.id] ?? {}), enabled: next }
                set(next)
                markDirty()
              },
            })
          } },
          { label: t('动作覆盖'), cell: r => {
            const ov = gw.ruleOverrides?.[r.id]
            const current = ov?.action ?? (r.confidence === 'low' ? 'audit' : gw.action)
            const opts: [string, string][] = r.allowedActions.map(a => [a, dlpActionLabel(a)])
            return canEdit
              ? select(opts, current, (v) => {
                  gw.ruleOverrides ??= {}
                  gw.ruleOverrides[r.id] = { ...(gw.ruleOverrides[r.id] ?? {}), action: parseDlpAction(v) }
                  markDirty()
                }, r.name, 'small')
              : badge(dlpActionLabel(current), 'plain')
          } },
        ], builtinRules),
      }),
      panel({
        title: t('企业自定义 DLP 规则'),
        description: t('补充企业内部业务令牌、项目编号等自定义正则检测规则'),
        actions: canEdit ? [button(t('新增自定义规则'), { kind: 'small', iconName: 'plus', onclick: () => { openAddCustomRuleDialog() } })] : [],
        flush: (gw.customRules ?? []).length > 0,
        body: (gw.customRules ?? []).length === 0
          ? h('p', { class: 'muted' }, t('暂未配置企业自定义正则规则'))
          : table([
              { label: t('名称'), cell: r => `${r.name} (${r.id})` },
              { label: t('正则表达式'), cell: r => h('span', { class: 'mono' }, r.pattern) },
              { label: t('动作'), cell: r => badge(dlpActionLabel(r.action), r.action === 'block' ? 'bad plain' : r.action === 'redact' ? 'warn plain' : 'plain') },
              { label: '', className: 'right', cell: r => canEdit ? button(t('移除'), {
                kind: 'small danger ghost',
                onclick: () => {
                  gw.customRules = (gw.customRules ?? []).filter(item => item.id !== r.id)
                  markDirty()
                  drawBody()
                },
              }) : null },
            ], gw.customRules ?? []),
      }),
      panel({
        title: t('部门 / 成员分级覆盖'),
        description: t('为高敏部门或指定成员单独指定云端防泄漏开关与处置方式'),
        actions: canEdit ? [button(t('添加分级覆盖'), { kind: 'small', iconName: 'plus', onclick: () => { openAddOverrideDialog() } })] : [],
        flush: overrides.length > 0,
        body: overrides.length === 0
          ? h('p', { class: 'muted' }, t('未配置分级覆盖，全员沿用租户默认网关策略'))
          : table([
              { label: t('维度'), cell: ov => badge(ov.targetType === 'department' ? t('部门') : t('成员'), 'plain') },
              { label: t('目标'), cell: ov => ov.targetType === 'department' ? (deptName.get(ov.targetId) ?? ov.targetId) : (userName.get(ov.targetId) ?? ov.targetId) },
              { label: t('网关 DLP'), cell: ov => badge(ov.gatewayDlpEnabled === false ? t('关闭') : dlpActionLabel(ov.gatewayDlpAction ?? 'audit'), ov.gatewayDlpEnabled === false ? 'plain' : 'accent plain') },
              { label: '', className: 'right', cell: ov => canEdit ? button(t('移除'), {
                kind: 'small danger ghost',
                onclick: () => {
                  policy.overrides = policy.overrides.filter(item => item.id !== ov.id)
                  markDirty()
                  drawBody()
                },
              }) : null },
            ], overrides),
      }),
    ] : []

    return [mainPanel, ...rulesPanels]
  }

  const buildClientTab = (): HTMLElement[] => {
    const cg = policy.clientGuardrails
    const filesCfg = (cg.files ??= {})
    const commandsCfg = (cg.commands ??= { enabled: true, categories: {}, optionalHardening: {} })
    const commandCategories = (commandsCfg.categories ??= {})
    const optionalHardening = (commandsCfg.optionalHardening ??= {})
    const networkCfg = (cg.network ??= { egress: {} })
    const egressCfg = (networkCfg.egress ??= {})
    const clientDlp = (cg.dlp ??= { enabled: true, action: 'redact' })

    const fileActionLabel = (act: FileAction): string => (act === 'read' ? t('读取') : act === 'write' ? t('写入') : t('删除'))

    const openAddFileRuleDialog = (): void => {
      const errNode = h('div', { class: 'error', role: 'alert' })
      const idInput = h('input', {
        placeholder: 'corp-secrets-dir',
        'data-modal-autofocus': true,
        oninput: () => { setFieldError(idInput, errNode, '') },
      })
      const pathPatternInput = h('input', {
        placeholder: t('例如：<workspace>/secrets/** 或 ~/Documents/payroll/**'),
        oninput: () => { setFieldError(pathPatternInput, errNode, '') },
      })
      const allActions: readonly FileAction[] = ['read', 'write', 'delete']
      const selectedActions = new Set<FileAction>(allActions)
      const effectSelect = select([
        ['deny', t('直接拦截')],
        ['prompt', t('询问确认')],
        ['allow', t('允许')],
      ], 'deny', () => {}, t('处置策略'))
      const actionChecks = h('div', { class: 'checks inline' }, allActions.map(act =>
        h('label', { class: 'check on' },
          h('input', {
            type: 'checkbox',
            checked: true,
            onchange: (ev: Event) => {
              if (!(ev.target instanceof HTMLInputElement)) return
              if (ev.target.checked) selectedActions.add(act)
              else selectedActions.delete(act)
              ev.target.closest('.check')?.classList.toggle('on', ev.target.checked)
              errNode.textContent = ''
            },
          }),
          h('span', {}, fileActionLabel(act)))))
      void openDialog({
        title: t('新增企业自定义文件访问规则'),
        isDirty: () => idInput.value.trim() !== '' || pathPatternInput.value.trim() !== '',
        build: (close) => ({
          body: [
            field(t('规则 ID'), idInput, t('仅允许字母、数字和 . _ -')),
            field(
              t('路径匹配模式'),
              pathPatternInput,
              t('支持路径前缀：<workspace>/（当前工作区目录）、~/（用户主目录）、<clientHome>/（客户端配置目录），支持 * 与 ** 通配符'),
            ),
            field(t('受控操作'), actionChecks),
            field(t('处置策略'), effectSelect),
            errNode,
          ],
          actions: [
            button(t('取消'), { onclick: () => { close(undefined) } }),
            button(t('添加规则'), {
              kind: 'primary',
              onclick: () => {
                setFieldError(idInput, errNode, '')
                setFieldError(pathPatternInput, errNode, '')
                const id = idInput.value.trim()
                const pathPattern = pathPatternInput.value.trim()
                const actions = allActions.filter(act => selectedActions.has(act))
                if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
                  setFieldError(idInput, errNode, t('请填写合法的规则 ID（1–64 位字母、数字或 . _ -）'))
                  idInput.focus()
                  return
                }
                if (pathPattern === '') {
                  setFieldError(pathPatternInput, errNode, t('请输入路径匹配模式'))
                  pathPatternInput.focus()
                  return
                }
                if (pathPattern.length > 512) {
                  setFieldError(pathPatternInput, errNode, t('路径匹配模式长度不能超过 512 字符'))
                  pathPatternInput.focus()
                  return
                }
                if (!FILE_RULE_PREFIX_RE.test(pathPattern)) {
                  setFieldError(pathPatternInput, errNode, t('路径匹配模式须以 <workspace>/、~/、<clientHome>/、**/ 或绝对路径开头，避免相对路径不生效'))
                  pathPatternInput.focus()
                  return
                }
                if (/\*{3,}/.test(pathPattern) || /\*\*[/\\]\*\*/.test(pathPattern) || (pathPattern.match(/\*\*/g) ?? []).length > 6 || (pathPattern.match(/[*?]+/g) ?? []).length > 16) {
                  setFieldError(pathPatternInput, errNode, t('路径匹配模式通配符过多或包含连续冗余 **/**，请精简后再保存'))
                  pathPatternInput.focus()
                  return
                }
                if (actions.length === 0) {
                  errNode.textContent = t('请至少选择一个受控操作')
                  return
                }
                filesCfg.rules ??= []
                if (filesCfg.rules.length >= 200) {
                  errNode.textContent = t('自定义文件访问规则数量不能超过 200 条')
                  return
                }
                if (filesCfg.rules.some(item => item.id === id)) {
                  setFieldError(idInput, errNode, t('已存在相同规则 ID，请使用其他标识'))
                  idInput.focus()
                  return
                }
                const effect = parseRuleEffect(effectSelect.value)
                filesCfg.rules.push({
                  id,
                  pathPattern,
                  actions,
                  effect,
                  source: 'enterprise',
                  onNonInteractive: effect === 'allow' ? 'allow' : 'deny',
                })
                markDirty()
                drawBody()
                close(undefined)
              },
            }),
          ],
        }),
      })
    }

    const allowDomainsErr = h('div', { class: 'error', role: 'alert' })
    const allowDomainsInput = h('input', {
      value: (egressCfg.allowDomains ?? []).join(', '),
      disabled: !canEdit,
      placeholder: t('留空不限制；如 corp.example, *.corp.example'),
      oninput: (ev: Event) => {
        if (!(ev.target instanceof HTMLInputElement)) return
        egressCfg.allowDomains = splitCsvLines(ev.target.value)
        setFieldError(allowDomainsInput, allowDomainsErr, validateDomainRuleList(egressCfg.allowDomains))
        markDirty()
      },
    })
    setFieldError(allowDomainsInput, allowDomainsErr, validateDomainRuleList(egressCfg.allowDomains))

    const denyDomainsErr = h('div', { class: 'error', role: 'alert' })
    const denyDomainsInput = h('input', {
      value: (egressCfg.denyDomains ?? []).join(', '),
      disabled: !canEdit,
      placeholder: t('显式拒绝域名，如 evil.com, *.evil.com'),
      oninput: (ev: Event) => {
        if (!(ev.target instanceof HTMLInputElement)) return
        egressCfg.denyDomains = splitCsvLines(ev.target.value)
        setFieldError(denyDomainsInput, denyDomainsErr, validateDomainRuleList(egressCfg.denyDomains))
        markDirty()
      },
    })
    setFieldError(denyDomainsInput, denyDomainsErr, validateDomainRuleList(egressCfg.denyDomains))

    return [
      panel({
        title: t('客户端默认安全规则'),
        description: t('下发至员工桌面端自动生效，在读取敏感文件、执行高危命令或访问外部网页时自动拦截或提醒'),
        body: [
          settingRow({
            title: t('锁定客户端安全设置'),
            description: t('开启后员工桌面端安全设置改为只读；关闭时员工可在公司规则基础上进一步加严'),
            control: switchControl({
              checked: cg.locked === true,
              label: t('锁定客户端安全设置'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { cg.locked = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('默认防护级别'),
            description: t('场景包未单独覆盖时使用的默认级别；切换后会同步重置下方对应默认规则（保留锁定状态与自定义域名清单）'),
            control: segmentedGroup(PROFILE_TIER_OPTIONS, cg.profile ?? 'standard', !canEdit, (next) => {
              applyProfilePresetToClientGuardrails(cg, next)
              markDirty()
              drawBody()
            }, t('默认防护级别')),
          }),
          settingRow({
            title: t('保护敏感文件与凭据目录'),
            description: t('保护 ~/.ssh、~/.gnupg、云账号凭据与包管理器密钥目录，防止读取或通过搜索工具泄漏'),
            control: switchControl({
              checked: filesCfg.protectSensitiveRead !== false,
              label: t('保护敏感文件与凭据目录'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { filesCfg.protectSensitiveRead = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('工作区 .env 环境凭据读取确认'),
            description: t('读取 .env / .env.local 时提示确认，自动放行 .env.example / .env.sample 等示例模板'),
            control: switchControl({
              checked: filesCfg.protectEnvFiles !== false,
              label: t('工作区 .env 环境凭据读取确认'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { filesCfg.protectEnvFiles = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('允许员工自行添加非托管 MCP 服务'),
            description: t('关闭后客户端自动清空并禁止添加企业 MCP 库之外的自定义 MCP 服务器'),
            control: switchControl({
              checked: policy.mcpAllowUserDefined !== false,
              label: t('允许员工自行添加非托管 MCP 服务'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { policy.mcpAllowUserDefined = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('禁止跳过安全确认'),
            description: t('开启后桌面端无法切换至无审批的完全访问模式，强制保留工作区范围限制与执行前确认'),
            control: switchControl({
              checked: cg.disallowDangerFullAccess === true,
              label: t('禁止跳过安全确认'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { cg.disallowDangerFullAccess = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('禁止脚本直接读写系统'),
            description: t('开启后限制代码执行工具直接访问本机文件系统与网络，强制通过受控工具调用'),
            control: switchControl({
              checked: cg.disablePtcNodeApi !== false,
              label: t('禁止脚本直接读写系统'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { cg.disablePtcNodeApi = next; set(next); markDirty() },
            }),
          }),
        ],
      }),
      panel({
        title: t('企业自定义文件访问规则'),
        description: t('补充工作区或本机敏感目录的自定义读写删控制规则，支持 <workspace>/ 与 ~/ 路径前缀'),
        actions: canEdit ? [button(t('新增文件规则'), { kind: 'small', iconName: 'plus', onclick: () => { openAddFileRuleDialog() } })] : [],
        flush: (filesCfg.rules ?? []).length > 0,
        body: (filesCfg.rules ?? []).length === 0
          ? h('p', { class: 'muted' }, t('暂未配置自定义文件访问规则（内置规则已自动保护 ~/.ssh、~/.gnupg、云凭据与 .env）'))
          : table([
              { label: t('规则 ID'), cell: r => h('span', { class: 'mono' }, r.id) },
              { label: t('路径匹配模式'), cell: r => h('span', { class: 'mono' }, r.pathPattern) },
              { label: t('受控操作'), cell: r => r.actions.map(fileActionLabel).join(' / ') },
              { label: t('处置策略'), cell: r => badge(commandEffectLabel(r.effect), r.effect === 'deny' ? 'bad plain' : r.effect === 'prompt' ? 'warn plain' : 'plain') },
              { label: '', className: 'right', cell: r => canEdit ? button(t('移除'), {
                kind: 'small danger ghost',
                onclick: () => {
                  filesCfg.rules = (filesCfg.rules ?? []).filter(item => item.id !== r.id)
                  markDirty()
                  drawBody()
                },
              }) : null },
            ], filesCfg.rules ?? []),
      }),
      panel({
        title: t('危险命令分类防护'),
        description: t('对终端和脚本命令按风险类型分别设置允许、询问确认或直接拦截'),
        body: [
          table([
            { label: t('风险类别'), cell: c => h('div', {}, h('div', { class: 'cell-title' }, c.label()), h('div', { class: 'cell-sub mono' }, `${c.id} · ${c.ref}`)) },
            { label: t('处置策略'), cell: c => {
              const cur = commandCategories[c.id]?.effect ?? 'prompt'
              const opts: [string, string][] = [
                ['allow', t('允许')],
                ['prompt', t('询问确认')],
                ['deny', t('直接拦截')],
              ]
              return canEdit
                ? select(opts, cur, (v) => {
                    commandCategories[c.id] = { ...(commandCategories[c.id] ?? {}), effect: parseRuleEffect(v) }
                    markDirty()
                  }, c.label(), 'small')
                : badge(commandEffectLabel(cur), cur === 'deny' ? 'bad plain' : cur === 'prompt' ? 'warn plain' : 'plain')
            } },
          ], COMMAND_CATEGORIES),
          h('details', { class: 'details-box' },
            h('summary', {}, t('可选强化项（WSL / osascript）')),
            settingRow({
              title: t('拦截或确认 WSL 跨环境执行（wsl）'),
              control: switchControl({
                checked: optionalHardening.wsl === true,
                label: t('WSL 可选强化'),
                disabled: !canEdit,
                onchange: (next, _e, set) => { optionalHardening.wsl = next; set(next); markDirty() },
              }),
            }),
            settingRow({
              title: t('拦截或确认 macOS AppleScript 执行（osascript）'),
              control: switchControl({
                checked: optionalHardening.osascript === true,
                label: t('osascript 可选强化'),
                disabled: !canEdit,
                onchange: (next, _e, set) => { optionalHardening.osascript = next; set(next); markDirty() },
              }),
            }),
          ),
        ],
      }),
      panel({
        title: t('网页访问与客户端输出防泄漏'),
        description: t('控制客户端网络出站访问边界与本地输出凭据扫描'),
        body: [
          settingRow({
            title: t('允许企业内网明文 HTTP（RFC 1918 与内部域名后缀）'),
            control: switchControl({
              checked: egressCfg.allowIntranetHttp !== false,
              label: t('允许内网明文 HTTP'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { egressCfg.allowIntranetHttp = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('公网远程明文 HTTP 处置'),
            control: segmentedGroup(REMOTE_HTTP_OPTIONS, egressCfg.remoteHttpEffect ?? 'prompt', !canEdit, (next) => {
              egressCfg.remoteHttpEffect = next
              markDirty()
              drawBody()
            }, t('公网远程明文 HTTP 处置')),
          }),
          h('div', { class: 'field-row' },
            field(t('允许域名白名单'), allowDomainsInput, t('逗号或换行分隔；填 domain.com 仅匹配精确域名，如需包含所有子域名请同时添加 *.domain.com'), allowDomainsErr),
            field(t('禁止域名黑名单'), denyDomainsInput, t('显式拒绝优先于白名单；填 evil.com 仅匹配精确域名，如需包含所有子域名请同时添加 *.evil.com'), denyDomainsErr),
          ),
          settingRow({
            title: t('启用客户端输出与外发参数扫描'),
            description: t('在桌面端对文件读取、终端输出、代码日志及外发参数执行本地敏感凭据检测并自动隐藏密钥'),
            control: switchControl({
              checked: clientDlp.enabled !== false,
              label: t('启用客户端输出防泄漏'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { clientDlp.enabled = next; set(next); markDirty(); drawBody() },
            }),
          }),
          settingRow({
            title: t('客户端输出处置方式'),
            description: t('“仅记录”只记录事件；“自动脱敏”在返回前隐藏明文凭据；“直接拦截”阻止包含凭据的输出或外发参数'),
            control: segmentedGroup(DLP_MODE_OPTIONS, clientDlp.action ?? 'redact', !canEdit || clientDlp.enabled === false, (next) => {
              clientDlp.action = next
              markDirty()
              drawBody()
            }, t('客户端输出处置方式')),
          }),
        ],
      }),
    ]
  }

  let savingGovernance = false
  const updateOrgGovernance = async (
    patch: Record<string, unknown>,
    node: HTMLButtonElement | null,
    message: string,
    onCommitted?: (updated: OrgPatchResponse) => void,
  ): Promise<void> => {
    if (savingGovernance) return
    savingGovernance = true
    try {
      await busy(node, async () => {
        const updated = await api<OrgPatchResponse>('PATCH', '/admin/api/organization', patch)
        if (ctx.me.organization) {
          Object.assign(ctx.me.organization, {
            allowPersonal: updated.allowPersonal,
            maxDevicesPerUser: updated.maxDevicesPerUser,
            deviceLimitPolicy: updated.deviceLimitPolicy,
            idleTimeoutEnabled: updated.idleTimeoutEnabled,
            idleTimeoutMinutes: updated.idleTimeoutMinutes,
            kbSpaceManagerCrossDept: updated.kbSpaceManagerCrossDept,
            kbMaxSpacesPerCreator: updated.kbMaxSpacesPerCreator,
            threeAdminMode: updated.threeAdminMode,
            revision: updated.revision,
          })
        }
        onCommitted?.(updated)
        toast(message)
        drawBody()
      })
    } finally {
      savingGovernance = false
    }
  }

  const buildGovernanceTab = (): HTMLElement[] => {
    const org = getOrg()
    const orgAllowPersonal = org.allowPersonal !== false
    const threeAdminMode = org.threeAdminMode === true
    const crossDeptAllowed = org.kbSpaceManagerCrossDept === true
    const maxSpacesPerCreator = org.kbMaxSpacesPerCreator ?? 10
    const maxDevices = org.maxDevicesPerUser ?? 1
    const limitPolicy = org.deviceLimitPolicy ?? 'kick_oldest'
    const idleEnabled = org.idleTimeoutEnabled === true
    const idleMinutes = org.idleTimeoutMinutes ?? 120
    const roleCount: AdminRoleCounts = { admin: 0, sysadmin: 0, secadmin: 0, auditor: 0 }
    for (const user of users) {
      if (user.status !== 'active') continue
      if (user.role === 'admin') roleCount.admin += 1
      else if (user.role === 'sysadmin') roleCount.sysadmin += 1
      else if (user.role === 'secadmin') roleCount.secadmin += 1
      else if (user.role === 'auditor') roleCount.auditor += 1
    }

    const customDeviceError = h('div', { class: 'error', role: 'alert' })
    const customDeviceInput = h('input', {
      type: 'number', min: 1, max: 100, value: maxDevices > 0 ? String(maxDevices) : '5', class: 'input-w-sm',
      disabled: !canEdit,
      'aria-label': t('单人同时在线设备上限'),
      oninput: () => { setFieldError(customDeviceInput, customDeviceError, '') },
    })
    const customIdleError = h('div', { class: 'error', role: 'alert' })
    const customIdleInput = h('input', {
      type: 'number', min: 15, max: 1440, value: String(idleMinutes), class: 'input-w-md',
      disabled: !canEdit,
      'aria-label': t('静默超时时长（分钟）'),
      oninput: () => { setFieldError(customIdleInput, customIdleError, '') },
    })
    const limitError = h('div', { class: 'error', role: 'alert' })
    const limitInput = h('input', {
      type: 'number', min: 0, max: 200, value: String(maxSpacesPerCreator), class: 'input-w-sm',
      disabled: !canEdit,
      'aria-label': t('单人自助创建空间上限'),
      oninput: () => { setFieldError(limitInput, limitError, '') },
    })

    return [
      panel({
        title: t('个人模式与设备管控'),
        description: t('控制已接入设备的模式切换权限与单人同时在线设备数量上限'),
        body: [
          settingRow({
            title: t('允许员工切换回个人模式'),
            description: t('关闭后在线设备将自动同步并锁定为企业模式，防止绕过企业策略与额度管控'),
            controlText: orgAllowPersonal ? t('已允许') : t('已禁止'),
            control: switchControl({
              checked: orgAllowPersonal,
              disabled: !canEdit,
              label: t('允许员工切换回个人模式'),
              onchange: (next, event, setChecked) => {
                void updateOrgGovernance(
                  { allowPersonal: next },
                  buttonTarget(event),
                  next ? t('已允许员工切换至个人模式') : t('已禁止切换个人模式，在线设备将自动同步'),
                  (updated) => { setChecked(updated.allowPersonal !== false) },
                )
              },
            }),
          }),
          h('div', { class: 'field' },
            h('div', { class: 'label' }, t('单人同时在线设备上限')),
            canEdit
              ? h('div', { class: 'filters' },
                segmentedControl([
                  { id: '1', label: t('单设备（默认）') },
                  { id: '2', label: t('2 台') },
                  { id: '3', label: t('3 台') },
                  { id: '0', label: t('不限制') },
                ], String(maxDevices), {
                  small: true,
                  ariaLabel: t('单人同时在线设备上限'),
                  onchange: (raw) => {
                    const limit = Number(raw)
                    void updateOrgGovernance({ maxDevicesPerUser: limit }, null, limit === 0 ? t('已设为不限制设备数量') : tf('已设为最多 {n} 台设备', { n: limit }))
                  },
                }),
                h('div', { class: 'title-line' },
                  customDeviceInput,
                  button(t('自定义台数'), {
                    kind: 'small',
                    onclick: (event) => {
                      const val = Number(customDeviceInput.value)
                      if (!Number.isInteger(val) || val < 1 || val > 100) {
                        setFieldError(customDeviceInput, customDeviceError, t('请输入 1–100 的整数'))
                        customDeviceInput.focus()
                        return
                      }
                      setFieldError(customDeviceInput, customDeviceError, '')
                      if (val === maxDevices) { toast(t('当前配置已是该数值')); return }
                      void updateOrgGovernance({ maxDevicesPerUser: val }, buttonTarget(event), tf('已设为最多 {n} 台设备', { n: val }))
                    },
                  })))
              : h('p', { class: 'muted' }, maxDevices === 0 ? t('不限制') : tf('{n} 台', { n: maxDevices })),
            customDeviceError),
          maxDevices > 0 ? h('div', { class: 'field' },
            h('div', { class: 'label' }, t('超出设备上限时的处理方式')),
            canEdit
              ? segmentedControl([
                { id: 'kick_oldest', label: t('踢出最旧设备（推荐）') },
                { id: 'reject', label: t('拒绝新设备登录') },
              ], limitPolicy, {
                small: true,
                ariaLabel: t('超限策略'),
                onchange: (next) => { void updateOrgGovernance({ deviceLimitPolicy: next }, null, t('已更新设备超限策略')) },
              })
              : h('p', { class: 'muted' }, limitPolicy === 'reject' ? t('拒绝新设备登录') : t('踢出最旧设备（推荐）'))) : null,
        ].filter(Boolean),
      }),
      panel({
        title: t('静默超时退出'),
        description: t('成员持续无操作、锁屏且无模型或 MCP 调用达到设定时长后，自动失效登录会话并要求重新登录'),
        body: [
          settingRow({
            title: t('开启静默超时退出'),
            description: t('达到设定静默时长后自动失效会话，后台轮询不会续期'),
            controlText: idleEnabled ? t('已开启') : t('已关闭'),
            noDivider: !idleEnabled,
            control: switchControl({
              checked: idleEnabled,
              disabled: !canEdit,
              label: t('开启静默超时退出'),
              onchange: (next, event, setChecked) => {
                void updateOrgGovernance(
                  { idleTimeoutEnabled: next },
                  buttonTarget(event),
                  next ? t('已开启静默超时退出') : t('已关闭静默超时退出'),
                  (updated) => { setChecked(updated.idleTimeoutEnabled === true) },
                )
              },
            }),
          }),
          idleEnabled ? h('div', { class: 'field' },
            h('div', { class: 'label' }, t('静默超时时长（分钟）')),
            canEdit
              ? h('div', { class: 'filters' },
                segmentedControl([
                  { id: '30', label: t('30 分钟') },
                  { id: '60', label: t('1 小时') },
                  { id: '120', label: t('2 小时（推荐）') },
                  { id: '480', label: t('8 小时') },
                ], String(idleMinutes), {
                  small: true,
                  ariaLabel: t('静默超时时长'),
                  onchange: (raw) => {
                    const mins = Number(raw)
                    void updateOrgGovernance({ idleTimeoutMinutes: mins }, null, tf('已将静默超时设为 {n} 分钟', { n: mins }))
                  },
                }),
                h('div', { class: 'title-line' },
                  customIdleInput,
                  button(t('保存时长'), {
                    kind: 'small',
                    onclick: (event) => {
                      const val = Number(customIdleInput.value)
                      if (!Number.isInteger(val) || val < 15 || val > 1440) {
                        setFieldError(customIdleInput, customIdleError, t('请输入 15–1440 的整数分钟数'))
                        customIdleInput.focus()
                        return
                      }
                      setFieldError(customIdleInput, customIdleError, '')
                      if (val === idleMinutes) { toast(t('当前配置已是该数值')); return }
                      void updateOrgGovernance({ idleTimeoutMinutes: val }, buttonTarget(event), tf('已将静默超时设为 {n} 分钟', { n: val }))
                    },
                  })))
              : h('p', { class: 'muted' }, tf('{n} 分钟', { n: idleMinutes })),
            customIdleError) : null,
        ].filter(Boolean),
      }),
      panel({
        title: t('三员分立治理模式'),
        description: t('开启后强制实施系统管理员、安全保密管理员与安全审计员三权分立互斥，禁用全权普通管理员角色'),
        actions: [
          badge(threeAdminMode ? t('已开启') : t('传统单管理员模式'), threeAdminMode ? 'ok plain' : 'plain'),
          canEdit ? (!threeAdminMode
            ? button(t('开启三员分立'), {
              kind: 'small primary',
              onclick: () => {
                void (async () => {
                  if (!await confirmDiscardPolicyIfDirty()) return
                  openEnableThreeAdminDialog(ctx, roleCount, clearDirty)
                })()
              },
            })
            : button(t('关闭三员分立'), {
              kind: 'small',
              onclick: (event) => {
                void busy(buttonTarget(event), async () => {
                  if (!await confirmDiscardPolicyIfDirty()) return
                  if (!await confirmAction({ title: t('关闭三员分立模式？'), text: t('关闭后将恢复传统模式，现有三员角色账号保持不变，可重新指定普通管理员'), confirmLabel: t('确定关闭') })) return
                  await api('PATCH', '/admin/api/organization', { threeAdminMode: false })
                  toast(t('已关闭三员分立模式'))
                  clearDirty()
                  void ctx.refresh()
                })
              },
            })) : null,
        ].filter(Boolean),
        body: [
          h('dl', { class: 'props' },
            h('dt', {}, t('在职系统管理员')), h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.sysadmin })),
            h('dt', {}, t('在职安全保密管理员')), h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.secadmin })),
            h('dt', {}, t('在职安全审计员')), h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.auditor })),
            roleCount.admin > 0 ? h('dt', {}, t('在职普通管理员')) : null,
            roleCount.admin > 0 ? h('dd', { class: 'num' }, tf('{n} 人', { n: roleCount.admin })) : null),
          !threeAdminMode ? callout('info', t('开启前须先在「成员与身份」中确保至少各有 1 位在职系统管理员、安全保密管理员和安全审计员。若当前账号为普通管理员，开启时可选择转换为系统管理员或安全保密管理员。')) : null,
        ].filter(Boolean),
      }),
      panel({
        title: t('知识库委派治理策略'),
        description: t('控制获委派的知识库空间管理员权限边界，以及获授权成员可自助创建的空间数量上限'),
        body: [
          settingRow({
            title: t('允许空间管理员跨部门授权'),
            description: t('关闭时委派的知识库空间管理员仅可授权本部门及子部门'),
            controlText: crossDeptAllowed ? t('已允许') : t('仅限本部门'),
            control: switchControl({
              checked: crossDeptAllowed,
              disabled: !canEdit,
              label: t('允许空间管理员跨部门授权'),
              onchange: (next, event, setChecked) => {
                void updateOrgGovernance(
                  { kbSpaceManagerCrossDept: next },
                  buttonTarget(event),
                  next ? t('已允许空间管理员跨部门授权') : t('已限制空间管理员仅可授权本部门及子部门'),
                  (updated) => { setChecked(updated.kbSpaceManagerCrossDept === true) },
                )
              },
            }),
          }),
          h('div', { class: 'field' },
            h('div', { class: 'label' }, t('单人自助创建知识空间上限')),
            h('div', { class: 'title-line' },
              limitInput,
              canEdit ? button(t('保存上限'), {
                kind: 'small',
                onclick: (event) => {
                  const rawVal = limitInput.value.trim()
                  const val = rawVal === '' ? NaN : Number(rawVal)
                  if (!Number.isInteger(val) || val < 0 || val > 200) {
                    setFieldError(limitInput, limitError, t('上限须为 0–200 的整数（0 表示不限）'))
                    limitInput.focus()
                    return
                  }
                  setFieldError(limitInput, limitError, '')
                  void updateOrgGovernance({ kbMaxSpacesPerCreator: val }, buttonTarget(event), t('已更新自助建空间上限'))
                },
              }) : null),
            limitError,
            h('div', { class: 'help' }, t('设为 0 表示不限制数量。跨部门授权开关仅约束委派的知识库空间管理员，不影响全局安全保密管理员。'))),
        ],
      }),
    ]
  }

  const switchTab = (nextTab: string): void => {
    if (!validTabs.has(nextTab) || nextTab === activeTab) return
    activeTab = nextTab
    ctx.replaceHash(nextTab === 'overview' ? '#/security' : '#/security/' + nextTab)
    drawNav()
    drawBody()
  }

  const drawNav = (): void => {
    const dlpDirty = dirty && (
      JSON.stringify(policy.gatewayDlp) !== JSON.stringify(savedPolicy.gatewayDlp)
      || JSON.stringify(policy.overrides) !== JSON.stringify(savedPolicy.overrides)
    )
    const navEl = tabs([
      { id: 'overview', label: t('概览与命中'), href: '#/security' },
      { id: 'dlp', label: t('云端防泄漏'), href: '#/security/dlp', dirty: dlpDirty },
      { id: 'client', label: t('客户端规则'), href: '#/security/client', dirty: dirty && (JSON.stringify(policy.clientGuardrails) !== JSON.stringify(savedPolicy.clientGuardrails) || policy.mcpAllowUserDefined !== savedPolicy.mcpAllowUserDefined) },
      { id: 'governance', label: t('访问与治理'), href: '#/security/governance' },
    ], activeTab)
    for (const link of navEl.querySelectorAll('a')) {
      link.addEventListener('click', (event) => {
        event.preventDefault()
        const href = link.getAttribute('href') || '#/security'
        const targetTab = href === '#/security' ? 'overview' : href.slice('#/security/'.length)
        switchTab(targetTab)
      })
    }
    navHost.replaceChildren(navEl)
  }

  const drawBody = (): void => {
    let nodes: HTMLElement[] = []
    if (activeTab === 'overview') nodes = buildOverviewTab()
    else if (activeTab === 'dlp') nodes = buildDlpTab()
    else if (activeTab === 'client') nodes = buildClientTab()
    else nodes = buildGovernanceTab()
    tabBodyHost.replaceChildren(...nodes)
  }

  const drawAll = (): void => {
    drawNav()
    drawBody()
    drawSaveBar()
  }

  drawAll()

  const inspectBtn = button(t('成员策略排查'), {
    iconName: 'search',
    onclick: () => { openInspectorDrawer() },
  })

  ctx.render([{ label: t('安全防护') }], [
    pageHead({
      title: t('安全防护'),
      badges: !canEdit ? [badge(t('只读'), 'plain')] : [],
      actions: [inspectBtn],
    }),
    !canEdit ? readOnlyBanner(t('当前角色仅可只读查看安全策略与统计；修改策略、治理开关或轮换密钥需由安全保密管理员执行')) : null,
    navHost,
    tabBodyHost,
    saveBarHost,
  ].filter(Boolean))
}
