import { t, tf } from './i18n.ts'
import { api, errorMessage, isAbortError, isApiError } from './api.ts'
import { contextTokens } from './format.ts'
import { loc, type LocalizedText } from './localized.ts'
import { mcpJsonErrorText, parseMcpJsonDetailed } from './mcp-json.ts'
import { rolloutPanel } from './rollout.ts'
import {
  badge, busy, button, callout, checkboxCard, confirmAction, empty, field, h, icon, lineDiff, openDialog, orgDisplayName, searchBox, segmentedControl, setFieldError, skeletonList, stableJson, pageHead, panel, select, table,
  tabs, timeCell, toast, type Child,
} from './ui.ts'
import { orgTreePicker, targetKey, type ExtraSelectedTarget } from './org-tree.ts'
import type {
  AgentRuntimePlatform,
  AgentRuntimePythonMode,
  ManagedMcpServer,
  ManagedSkill,
  ModelEntry,
  ModelRoute,
  PluginInstallPolicy,
  ProtocolSecurityProfileTier,
  ProtocolToolCapability,
  RequiredPlugin,
} from '@dsmatrix/protocol/desired-state'
import type {
  KnowledgeLibraryEntry,
  ProfileSpec,
} from '@dsmatrix/protocol/profile'
import type {
  BindingRecord,
  CatalogModelRecord,
  ConsoleContext,
  ConsoleDeviceRecord,
  ConsoleMe,
  ConsoleUserRecord,
  DepartmentRecord,
  ModelCatalogData,
  ProfileRecord,
  TargetRef,
} from './types.ts'

// ---------- types ----------

export interface ProfileCrumb {
  label: string
  href?: string
}

export interface ProfilePageContext extends Omit<ConsoleContext, 'signal' | 'query' | 'refresh'> {
  signal?: AbortSignal
  query?: string | URLSearchParams
  refresh: () => void | Promise<void>
  render: (crumbs: readonly ProfileCrumb[], content: Child) => void
  setCrumbs: (crumbs: readonly ProfileCrumb[]) => void
}

export interface GatewayContextLike {
  me: Pick<ConsoleMe, 'gateway' | 'gatewayUrl' | 'gatewayCredential'>
}

export interface ResolvableProfile {
  id: string
  name?: string
}

export interface ResolvableUser {
  id: string
  department_id?: string | null
}

export interface EffectiveProfileEntry<P extends ResolvableProfile = ProfileRecord> {
  profile: P
  binding: BindingRecord
  sourceType: 'tenant' | 'department' | 'user'
  sourceName: string
}

export interface ProfileVersionRecord {
  version: number
  spec: ProfileSpec
  note?: string | null
  created_by?: string | null
  created_at?: number | null
}

export interface ProfileDetailRecord extends ProfileRecord {
  current_version: number
  versions: ProfileVersionRecord[]
}

interface ProfileListItem extends ProfileRecord {
  current_version: number
}

interface ProfileDraft {
  base: number
  spec: ProfileSpec
  name: string
  description: string
}

export interface CreateProfileDialogOptions {
  initialName?: string
  initialTarget?: { type: TargetRef['type']; id?: string | null; label?: string }
  extraSummary?: Child
  applyExtra?: (spec: ProfileSpec) => void | Promise<void>
  stay?: boolean
}

export interface AssignTargetProfilesOptions {
  targetType: 'department' | 'user'
  targetId: string
  targetName: string
}

export interface MarketPluginNpmSource {
  type: 'npm'
  registry?: string | null
}

export interface MarketPluginHostedSource {
  type: 'hosted'
  sha256?: string
  integrity?: string
  sizeBytes?: number
  externalDependencies?: string[]
}

export interface MarketPluginGitSource {
  type: 'git'
  url: string
  commit: string
  path?: string | null
}

export type MarketPluginSource =
  | MarketPluginNpmSource
  | MarketPluginHostedSource
  | MarketPluginGitSource

export interface MarketPluginVersion {
  version: string
  source: MarketPluginSource
}

export interface MarketPluginRecord {
  name: string
  title?: LocalizedText
  status?: string
  version?: MarketPluginVersion | null
}

export interface ApprovedMarketPlugin extends MarketPluginRecord {
  version: MarketPluginVersion
}

export interface MarketData {
  settings?: {
    registry?: string | null
    fallbackRegistries?: string[] | null
  } | null
  hostedVersions?: Record<string, string[] | undefined> | null
  plugins?: MarketPluginRecord[]
}

interface LibrarySkillSummary {
  id: string
  title: string
  description?: string | null
  distribution: string
  version: number
  files: string[]
}

interface PromotedSkillResponse {
  id: string
  title: string
  description?: string | null
  distribution: string
  version: number
  files?: Record<string, string>
}

interface LibraryMcpSummary {
  id: string
  title: string
  distribution: string
  config: ManagedMcpServer
}

interface KnowledgeSpaceSummary {
  id: string
  slug: string
  name: string
  description?: string | null
  spaceType?: 'department' | 'project'
  syncPolicy?: 'auto' | 'optional'
  fileCount: number
  folders?: string[]
}

interface KnowledgeDocumentSummary {
  relPath: string
}

interface RuntimePackRecord {
  platform: AgentRuntimePlatform
  runtimeVersion: string
  pythonVersion: string
  sizeBytes: number
  signed: boolean
  filePresent: boolean
  sha256: string
  downloadUrl: string
}

interface RuntimePacksResponse {
  packages?: RuntimePackRecord[]
}

type ValidateProfileResponse =
  | { ok: true }
  | { ok: false; path: string; reason: string }

interface ProfileCatalogModel extends CatalogModelRecord {
  upstreamModel?: string
}

export interface KnowledgeSelectionRef {
  spaceId: string
  pathPrefix: string
}

export interface CompanyModelRouteResult {
  key: string
  route: ModelRoute
}

type McpTableRow =
  | { library: true; name: string }
  | { library: false; name: string; server: ManagedMcpServer }

// ---------- vocabulary ----------

interface CapabilityDomainDef {
  id: ProtocolToolCapability
  label: string
  desc: string
}

const CAPABILITY_DOMAINS: readonly CapabilityDomainDef[] = [
  { id: 'filesystem', label: t('文件系统与文档'), desc: t('读写工作区文件、目录检索、补丁修改与文档转换') },
  { id: 'terminal', label: t('命令行与代码执行'), desc: t('终端命令、后台任务与代码运行') },
  { id: 'network', label: t('联网抓取与搜索'), desc: t('直接网页抓取与网络检索工具') },
  { id: 'desktop-automation', label: t('操控电脑屏幕'), desc: t('截屏与键鼠操控本机桌面（禁用时同步停用桌面操控插件）') },
  { id: 'agent', label: t('多智能体与工作流'), desc: t('派生子智能体、团队协作与工作流编排') },
  { id: 'host-control', label: t('宿主管理与计划任务'), desc: t('插件安装管理、定时任务持久化与执行宿主切换') },
  { id: 'mcp', label: t('MCP 工具与资源'), desc: t('外部 MCP 服务资源读取与动态挂载工具') },
]

interface ToolQuickPreset {
  id: string
  label: string
  denyCapabilities: readonly ProtocolToolCapability[]
  deny: readonly string[]
  affectsPython: boolean
}

const TOOL_QUICK_PRESETS: readonly ToolQuickPreset[] = [
  { id: 'unrestricted', label: t('不限制'), denyCapabilities: [], deny: [], affectsPython: false },
  { id: 'readonly-qa', label: t('只读问答'), denyCapabilities: ['terminal', 'network', 'desktop-automation', 'host-control'], deny: ['write', 'edit', 'str_replace_editor', 'apply_patch', 'enter_worktree', 'exit_worktree'], affectsPython: true },
  { id: 'text-office', label: t('纯文字办公'), denyCapabilities: ['terminal', 'desktop-automation', 'host-control'], deny: [], affectsPython: true },
  { id: 'doc-analysis-office', label: t('文档分析与办公'), denyCapabilities: ['desktop-automation'], deny: ['plugin_manager', 'plugin_market', 'cordis_inspect', 'change_host'], affectsPython: false },
  { id: 'engineering', label: t('研发编程'), denyCapabilities: ['desktop-automation'], deny: ['plugin_manager'], affectsPython: false },
]

interface ToolGroupDef {
  title: string
  tools: readonly { id: readonly string[]; label: string; desc: string }[]
}

const TOOL_GROUPS: readonly ToolGroupDef[] = [
  { title: t('命令行与代码执行'), tools: [
    { id: ['bash'], label: t('运行终端命令'), desc: t('在电脑上执行终端命令行指令') },
    { id: ['pwsh'], label: 'PowerShell', desc: t('在 Windows 上执行 PowerShell 命令') },
    { id: ['run_code'], label: t('运行代码'), desc: t('允许模型编写并直接运行代码') },
    { id: ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'], label: t('终端会话'), desc: t('打开并操作交互式终端') },
  ] },
  { title: t('修改文件'), tools: [
    { id: ['write'], label: t('写入文件'), desc: t('新建或覆盖文件') },
    { id: ['edit', 'str_replace_editor'], label: t('编辑文件'), desc: t('修改已有文件内容') },
    { id: ['apply_patch'], label: t('修改代码文件'), desc: t('通过补丁批量修改代码文件') },
  ] },
  { title: t('联网'), tools: [
    { id: ['web_fetch'], label: t('打开网页'), desc: t('读取指定网址的内容') },
    { id: ['web_search'], label: t('网页搜索'), desc: t('通过搜索引擎检索网页信息') },
  ] },
  { title: t('操控电脑屏幕'), tools: [
    { id: ['cua', 'cua_run_code'], label: t('操控电脑屏幕'), desc: t('截屏与键鼠操控本机桌面') },
  ] },
  { title: t('宿主管理与计划任务'), tools: [
    { id: ['plugin_manager', 'plugin_market', 'cordis_inspect'], label: t('插件管理'), desc: t('安装、卸载或检查宿主插件') },
    { id: ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'], label: t('计划任务'), desc: t('创建或修改定时持久化任务') },
    { id: ['change_host', 'list_host'], label: t('执行宿主切换'), desc: t('查看或切换远程执行宿主') },
  ] },
  { title: t('多智能体'), tools: [
    { id: ['subagent', 'subagent_fork'], label: t('子智能体'), desc: t('将子任务委派给其他智能体执行') },
    { id: ['workflow'], label: t('工作流'), desc: t('按预设流程连续执行多步任务') },
  ] },
]
const KNOWN_TOOLS = new Set<string>(TOOL_GROUPS.flatMap(group => group.tools.flatMap(tool => tool.id)))
const TOOL_LABEL = new Map<string, string>(TOOL_GROUPS.flatMap(group => group.tools.flatMap(tool => tool.id.map((id): [string, string] => [id, tool.label]))))

export function toolLabel(id: string): string {
  return TOOL_LABEL.get(id) ?? id
}

function isSecurityProfileTier(value: string): value is ProtocolSecurityProfileTier {
  return value === 'relaxed' || value === 'standard' || value === 'strict'
}

function isPluginInstallPolicy(value: string): value is PluginInstallPolicy {
  return value === 'exact' || value === 'min' || value === 'seed' || value === 'manual'
}

function isAgentRuntimePythonMode(value: string): value is AgentRuntimePythonMode {
  return value === 'bundled' || value === 'local-first'
}

function formatVersionNote(note: string | null | undefined): string | null {
  if (!note) return null
  if (note === 'created') return t('初始创建')
  const rollback = /^rollback to v(\d+)$/i.exec(note)
  if (rollback?.[1]) return tf('回滚至 v{n}', { n: rollback[1] })
  return note
}

interface ProfileTemplate {
  id: string
  label: string
  desc: string
  spec: ProfileSpec
}

const TEMPLATES: readonly [ProfileTemplate, ProfileTemplate, ProfileTemplate] = [
  { id: 'blank', label: t('空白'), desc: t('从零开始配置'), spec: {} },
  { id: 'office', label: t('通用办公'), desc: t('禁用命令行、代码执行和终端，适合非技术岗位'), spec: { tools: { deny: ['bash', 'pwsh', 'run_code', 'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'], message: t('管理员已禁用命令行和代码执行工具。') } } },
  { id: 'readonly', label: t('只读助理'), desc: t('在通用办公基础上再禁用修改文件和联网，仅保留阅读与分析'), spec: { tools: { deny: ['bash', 'pwsh', 'run_code', 'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list', 'write', 'edit', 'str_replace_editor', 'apply_patch', 'web_fetch', 'web_search'], message: t('管理员仅允许读取和分析，已禁用文件修改和联网工具。') } } },
]

function contentSummary(spec: ProfileSpec): HTMLElement {
  const parts: HTMLElement[] = []
  const routes = Object.keys(spec.models?.providers ?? {}).length
  if (routes) parts.push(badge(tf('{n} 个模型路由', { n: routes }), 'plain'))
  const plugins = (spec.plugins?.required?.length ?? 0) + (spec.plugins?.indexes?.length ?? 0)
  if (plugins) parts.push(badge(tf('插件 {n}', { n: plugins }), 'plain'))
  const skillCount = (spec.skills?.length ?? 0) + (spec.skillLibrary?.length ?? 0)
  if (skillCount) parts.push(badge('Skill ' + String(skillCount), 'plain'))
  const mcpCount = (spec.mcp?.length ?? 0) + (spec.mcpLibrary?.length ?? 0)
  if (mcpCount) parts.push(badge('MCP ' + String(mcpCount), 'plain'))
  const kbCount = spec.knowledgeLibrary?.length ?? 0
  if (kbCount) parts.push(badge(tf('知识库 {n}', { n: kbCount }), 'plain'))
  if (spec.agentRuntime) parts.push(badge(t('运行环境'), 'plain'))
  if (spec.cua?.mode === 'disabled' || spec.cua?.disabled === true) parts.push(badge(t('桌面操控：禁止'), 'warn plain'))
  else if (spec.cua?.mode === 'approval-required') parts.push(badge(t('桌面操控：需审批'), 'plain'))
  if (spec.schedule?.personalEnabled === false) parts.push(badge(t('个人定时任务：禁止'), 'warn plain'))
  if (spec.workspace?.cloudExecutionEnabled === false) parts.push(badge(t('云端执行：禁止'), 'warn plain'))
  else if (spec.workspace?.browserPoolMode === 'enabled') parts.push(badge(t('云端隔离浏览器'), 'plain'))
  if (spec.im?.personalDmMode === 'enabled' || spec.im?.personalWeixinMode === 'enabled') parts.push(badge(t('IM 个人调度'), 'plain'))
  if (spec.tools?.deny?.length) parts.push(badge(tf('禁用 {n} 个工具', { n: spec.tools.deny.length }), 'warn plain'))
  return parts.length === 0 ? h('span', { class: 'faint' }, t('空')) : h('div', { class: 'title-line' }, parts)
}

function targetLabel(binding: BindingRecord, departments: readonly DepartmentRecord[], users: readonly ConsoleUserRecord[]): string {
  if (binding.target_type === 'tenant') return t('全员')
  if (binding.target_type === 'department') return departments.find(dep => dep.id === binding.target_id)?.name ?? t('已删除的部门')
  return users.find(user => user.id === binding.target_id)?.name ?? t('已删除的成员')
}

function departmentChain(departmentId: string | null | undefined, deptById: Map<string, DepartmentRecord>): string[] {
  const chain: string[] = []
  let current: string | null | undefined = departmentId
  for (let guard = 0; current && guard < 50; guard += 1) {
    chain.unshift(current)
    current = deptById.get(current)?.parent_id ?? null
  }
  return chain
}

/** Build a memoized resolver computing effective profiles per user in merge order: tenant → parent depts → dept → personal. */
export function createProfileResolver<P extends ResolvableProfile>(
  profiles: readonly P[],
  bindings: readonly BindingRecord[],
  departments: readonly DepartmentRecord[],
): (user: ResolvableUser) => EffectiveProfileEntry<P>[] {
  const profileById = new Map<string, P>(profiles.map(profile => [profile.id, profile]))
  const deptById = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  const tenantBindings: BindingRecord[] = []
  const deptBindingsByDeptId = new Map<string, BindingRecord[]>()
  const userBindingsByUserId = new Map<string, BindingRecord[]>()
  for (const binding of bindings) {
    if (binding.target_type === 'tenant') {
      tenantBindings.push(binding)
    } else if (binding.target_type === 'department' && binding.target_id) {
      let list = deptBindingsByDeptId.get(binding.target_id)
      if (!list) { list = []; deptBindingsByDeptId.set(binding.target_id, list) }
      list.push(binding)
    } else if (binding.target_type === 'user' && binding.target_id) {
      let list = userBindingsByUserId.get(binding.target_id)
      if (!list) { list = []; userBindingsByUserId.set(binding.target_id, list) }
      list.push(binding)
    }
  }
  const chainCache = new Map<string, string[]>()
  const getChain = (departmentId: string | null | undefined): string[] => {
    if (!departmentId) return []
    let chain = chainCache.get(departmentId)
    if (!chain) {
      chain = departmentChain(departmentId, deptById)
      chainCache.set(departmentId, chain)
    }
    return chain
  }
  const tenantLabel = t('全员')
  const userLabel = t('个人')
  return (user: ResolvableUser): EffectiveProfileEntry<P>[] => {
    const out: EffectiveProfileEntry<P>[] = []
    const seen = new Set<string>()
    const push = (binding: BindingRecord, sourceType: 'tenant' | 'department' | 'user', sourceName: string) => {
      const profile = profileById.get(binding.profile_id)
      if (!profile || seen.has(profile.id)) return
      seen.add(profile.id)
      out.push({ profile, binding, sourceType, sourceName })
    }
    for (const binding of tenantBindings) push(binding, 'tenant', tenantLabel)
    for (const depId of getChain(user.department_id)) {
      const list = deptBindingsByDeptId.get(depId)
      if (!list) continue
      const sourceName = deptById.get(depId)?.name ?? depId
      for (const binding of list) push(binding, 'department', sourceName)
    }
    const personal = userBindingsByUserId.get(user.id)
    if (personal) {
      for (const binding of personal) push(binding, 'user', userLabel)
    }
    return out
  }
}

/** Profiles that apply to one member, in merge order: tenant → parent depts → dept → personal. */
export function effectiveProfilesForUser<P extends ResolvableProfile>(
  user: ResolvableUser,
  profiles: readonly P[],
  bindings: readonly BindingRecord[],
  departments: readonly DepartmentRecord[],
): EffectiveProfileEntry<P>[] {
  return createProfileResolver(profiles, bindings, departments)(user)
}

// ---------- list ----------

interface ServiceAccountSummary {
  id: string
  name: string
  status: string
  department_id?: string | null
}

function mergeServiceAccountUsers(
  humanUsers: readonly ConsoleUserRecord[],
  serviceAccounts: readonly ServiceAccountSummary[],
): ConsoleUserRecord[] {
  return [
    ...humanUsers,
    ...serviceAccounts.map((sa): ConsoleUserRecord => ({
      id: sa.id,
      name: tf('{name}（服务账号）', { name: sa.name }),
      email: null,
      role: 'member',
      status: sa.status,
      department_id: sa.department_id ?? null,
    })),
  ]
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
  // The list response carries each profile's current spec — no per-profile round trips.
  const specs = new Map<string, ProfileSpec>(allProfiles.map(profile => [profile.id, profile.spec]))
  const writable = ctx.canWrite()
  const restore = async (profile: ProfileListItem, node: HTMLButtonElement | null) => {
    await busy(node, async () => {
      await api('POST', '/admin/api/profiles/' + profile.id + '/restore', {})
      toast(tf('已恢复场景包「{name}」', { name: profile.name }))
      await ctx.refresh()
    })
  }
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
    panel({
      flush: true,
      body: table([
        { label: t('场景包'), cell: profile => h('div', {}, h('div', { class: 'cell-title' }, profile.name), profile.description && h('div', { class: 'cell-sub' }, profile.description)) },
        { label: t('生效范围'), cell: profile => {
          const mine = bindings.filter(binding => binding.profile_id === profile.id)
          return mine.length === 0 ? badge(t('未分配'), 'warn') : mine.map(binding => targetLabel(binding, departments, users)).join('、')
        } },
        { label: t('包含内容'), cell: profile => contentSummary(specs.get(profile.id) ?? {}) },
        { label: t('版本'), cell: profile => h('span', { class: 'num' }, 'v' + String(profile.current_version)) },
        { label: t('更新时间'), cell: profile => timeCell(profile.updated_at) },
        { label: '', className: 'right', cell: profile => writable && h('div', { class: 'row-actions' },
          button(t('分配'), { kind: 'small ghost', onclick: () => { void assignDialog(ctx, profile, departments, users, bindings.filter(b => b.profile_id === profile.id)) } })) },
      ], profiles, {
        onRow: profile => { location.hash = '#/profiles/' + profile.id },
        emptyState: empty({
          iconName: 'layers',
          title: t('暂无场景包'),
          text: t('将模型、工具策略、插件与扩展打包分配给全员或部门，客户端将自动同步'),
          action: writable ? h('div', { class: 'title-line' },
            h('a', { class: 'btn primary', href: '#/profiles/templates' }, icon('layers'), t('使用预置场景模板')),
            button(t('空白新建'), { iconName: 'plus', onclick: () => { void createProfileDialog(ctx) } })) : null,
        }),
      }),
    }),
    archived.length > 0 && h('details', { class: 'panel-details' },
      h('summary', { class: 'section-title' }, tf('已归档场景包（{n}）', { n: archived.length })),
      panel({
        flush: true,
        body: table([
          { label: t('场景包'), cell: profile => h('div', {}, h('div', { class: 'cell-title' }, profile.name), profile.description && h('div', { class: 'cell-sub' }, profile.description)) },
          { label: t('包含内容'), cell: profile => contentSummary(specs.get(profile.id) ?? {}) },
          { label: t('版本'), cell: profile => h('span', { class: 'num' }, 'v' + String(profile.current_version)) },
          { label: t('归档时间'), cell: profile => timeCell(profile.archived_at) },
          { label: '', className: 'right', cell: profile => h('div', { class: 'row-actions' },
            writable && button(t('恢复'), { kind: 'small', onclick: (event) => { void restore(profile, event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null) } })) },
        ], archived, { onRow: profile => { location.hash = '#/profiles/' + profile.id } }),
      }),
    ),
  ])
}

export async function createProfileDialog(ctx: ProfilePageContext, options: CreateProfileDialogOptions = {}): Promise<ProfileRecord | undefined> {
  const [departments, humanUsers, serviceAccounts] = await Promise.all([
    api<DepartmentRecord[]>('GET', '/admin/api/departments').catch(() => [] as DepartmentRecord[]),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users').catch(() => [] as ConsoleUserRecord[]),
    api<ServiceAccountSummary[]>('GET', '/admin/api/service-accounts').catch(() => []),
  ])
  const users = mergeServiceAccountUsers(humanUsers, serviceAccounts)
  const activeUsers = users.filter(user => user.status === 'active')
  const nameError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { value: options.initialName ?? '', autocomplete: 'off', placeholder: t('例如：通用办公、财务部'), oninput: () => { setFieldError(name, nameError, '') } })
  const description = h('input', { autocomplete: 'off', placeholder: t('一句话说明给谁用') })
  let template: ProfileTemplate = TEMPLATES[1]
  let assignMode: 'assign' | 'none' = options.initialTarget ? 'assign' : 'none'
  let assignTargets: TargetRef[] = options.initialTarget
    ? [{ type: options.initialTarget.type, id: options.initialTarget.type === 'tenant' ? '' : (options.initialTarget.id ?? '') }]
    : []
  const choices = h('div', { class: 'checks' })
  const drawChoices = () => {
    choices.replaceChildren(...TEMPLATES.map(item => h('label', { class: 'check' + (item === template ? ' on' : '') },
      h('input', { type: 'radio', name: 'template', checked: item === template, onchange: () => { template = item; drawChoices() } }),
      h('div', {}, h('div', { class: 'check-title' }, item.label), h('div', { class: 'check-desc' }, item.desc)))))
  }
  drawChoices()
  let submitting = false
  return openDialog<ProfileRecord>({
    title: t('新建场景包'),
    wide: true,
    isDirty: () => name.value !== (options.initialName ?? '') || description.value !== '' || template !== TEMPLATES[1],
    build: (close) => {
      const save = button(assignMode === 'none' ? t('新建并编辑') : t('新建并分配'), { kind: 'primary', onclick: () => {
        if (submitting) return
        submitting = true
        void busy(save, async () => {
          const trimmedName = name.value.trim()
          if (setFieldError(name, nameError, trimmedName === '' ? t('请填写场景包名称') : '')) {
            name.focus()
            return
          }
          const spec = structuredClone(template.spec)
          if (typeof options.applyExtra === 'function') await options.applyExtra(spec)
          let created: ProfileRecord
          try {
            created = await api<ProfileRecord>('POST', '/admin/api/profiles', { name: trimmedName, description: description.value.trim(), spec })
          } catch (error) {
            if (isApiError(error) && error.code === 'profile_name_taken') {
              setFieldError(name, nameError, error.message)
              name.focus()
              return
            }
            throw error
          }
          if (assignMode === 'assign' && assignTargets.length > 0) {
            let boundCount = 0
            let bindError: unknown
            for (const target of assignTargets) {
              try {
                await api('POST', '/admin/api/bindings', {
                  profileId: created.id,
                  targetType: target.type,
                  targetId: target.type === 'tenant' ? '' : target.id,
                })
                boundCount += 1
              } catch (error) {
                bindError = error
                break
              }
            }
            if (bindError !== undefined) {
              toast(tf('场景包已创建，但部分分配失败（成功 {ok}/{total}）：{detail}', {
                ok: boundCount,
                total: assignTargets.length,
                detail: errorMessage(bindError),
              }), 'bad')
            } else {
              toast(assignTargets.length === 1 && assignTargets[0]?.type === 'tenant'
                ? t('已新建并分配给全员')
                : tf('已新建并分配给 {n} 个对象', { n: assignTargets.length }))
            }
          }
          close(created)
          if (options.stay) await ctx.refresh()
          else location.hash = '#/profiles/' + created.id
        }).finally(() => { submitting = false })
      } })
      const assignHost = h('div')
      const updateSave = () => {
        save.textContent = assignMode === 'none' ? t('新建并编辑') : t('新建并分配')
        save.disabled = assignMode === 'assign' && assignTargets.length === 0
      }
      const picker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsers,
        mode: 'multi',
        allowTenant: true,
        allowDepartment: true,
        allowUser: true,
        showSelectedPane: true,
        showInheritance: true,
        compact: true,
        selected: assignTargets,
        onChange: (items) => { assignTargets = items; updateSave() },
      })
      const drawAssign = () => {
        const modeOptions: readonly ['assign' | 'none', string, string][] = [
          ['assign', t('现在分配'), t('按组织架构选择全员、部门或成员')],
          ['none', t('暂不分配'), t('新建后在详情页补充配置再分配')],
        ]
        updateSave()
        assignHost.replaceChildren(...[
          h('div', { class: 'checks two' }, modeOptions.map(([value, label, desc]) => h('label', { class: 'check' + (assignMode === value ? ' on' : '') },
            h('input', { type: 'radio', name: 'create-assign', checked: assignMode === value, onchange: () => { assignMode = value; drawAssign() } }),
            h('div', {}, h('div', { class: 'check-title' }, label), h('div', { class: 'check-desc' }, desc))))),
          assignMode === 'assign' ? h('div', { class: 'org-picker-wrap' }, picker.element) : null,
        ].filter((node): node is HTMLDivElement => node !== null))
      }
      drawAssign()
      return {
        body: [
          options.extraSummary && callout('info', options.extraSummary),
          h('div', { class: 'field-row' }, field(t('名称'), name, null, nameError), field(t('说明'), description)),
          h('div', { class: 'field' }, h('div', { class: 'label' }, t('工具权限模板')), choices),
          h('div', { class: 'field' }, h('div', { class: 'label' }, t('分配范围')), assignHost),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          save,
        ],
      }
    },
  })
}

/** Directly manage profile assignments for one department or one member from their page. */
export async function assignTargetProfilesDialog(
  ctx: ProfilePageContext,
  { targetType, targetId, targetName }: AssignTargetProfilesOptions,
): Promise<boolean | undefined> {
  const [profiles, bindings, departments] = await Promise.all([
    api<ProfileRecord[]>('GET', '/admin/api/profiles'),
    api<BindingRecord[]>('GET', '/admin/api/bindings'),
    api<DepartmentRecord[]>('GET', '/admin/api/departments'),
  ])
  if (profiles.length === 0) {
    return openDialog<boolean>({
      title: tf('为「{name}」分配场景包', { name: targetName }),
      compact: true,
      build: (close) => ({
        body: empty({ iconName: 'layers', title: t('暂无场景包'), text: t('请先新建场景包，新建时可直接分配给当前对象') }),
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('新建场景包'), { kind: 'primary', iconName: 'plus', onclick: () => {
            close()
            void createProfileDialog(ctx, {
              initialName: targetType === 'department' ? targetName : '',
              initialTarget: { type: targetType, id: targetId, label: targetName },
              stay: true,
            })
          } }),
        ],
      }),
    })
  }
  const directBindings = bindings.filter(binding => binding.target_type === targetType && binding.target_id === targetId)
  const deptById = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  const inheritedFrom = new Map<string, string>()
  for (const binding of bindings) {
    if (binding.target_type === 'tenant' && !inheritedFrom.has(binding.profile_id)) {
      inheritedFrom.set(binding.profile_id, t('全员'))
    }
  }
  if (targetType === 'department') {
    const ancestors = departmentChain(targetId, deptById).slice(0, -1)
    for (const ancId of ancestors) {
      for (const binding of bindings) {
        if (binding.target_type === 'department' && binding.target_id === ancId && !inheritedFrom.has(binding.profile_id)) {
          inheritedFrom.set(binding.profile_id, deptById.get(ancId)?.name ?? ancId)
        }
      }
    }
  }
  const selected = new Set<string>(directBindings.map(binding => binding.profile_id))
  const initial = new Set<string>(selected)
  return openDialog<boolean>({
    title: tf('为「{name}」分配场景包', { name: targetName }),
    wide: true,
    isDirty: () => !sameMembers(selected, initial),
    build: (close) => {
      const save = button(t('保存分配'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          await api('PUT', '/admin/api/bindings', {
            target: { type: targetType, id: targetId }, profileIds: [...selected], baseIds: directBindings.map(binding => binding.id),
          })
          toast(t('已更新分配，在线设备将自动同步'))
          close(true)
          await ctx.refresh()
        })
      } })
      return {
        body: [
          h('p', { class: 'muted' }, targetType === 'department'
            ? t('勾选直接分配给该部门的场景包（下级部门将自动继承）；已继承自全员或上级部门的场景包无需重复勾选')
            : t('勾选单独分配给该成员的场景包；全员与所属部门的场景包将自动生效')),
          h('div', { class: 'checks' }, profiles.map(profile => {
            const inh = inheritedFrom.get(profile.id)
            return h('label', { class: 'check' + (selected.has(profile.id) ? ' on' : '') },
              h('input', { type: 'checkbox', checked: selected.has(profile.id), onchange: (event: Event) => {
                const target = event.target as HTMLInputElement
                if (target.checked) selected.add(profile.id); else selected.delete(profile.id)
                target.closest('.check')?.classList.toggle('on', target.checked)
              } }),
              h('div', {},
                h('div', { class: 'check-title title-line' }, profile.name, inh && badge(tf('已继承：{src}', { src: inh }), 'plain')),
                h('div', { class: 'check-desc' }, profile.description || t('无说明'))))
          })),
        ],
        actions: [
          button(t('新建场景包'), { kind: 'ghost', iconName: 'plus', onclick: () => {
            close()
            void createProfileDialog(ctx, {
              initialName: targetType === 'department' ? targetName : '',
              initialTarget: { type: targetType, id: targetId, label: targetName },
              stay: true,
            })
          } }),
          h('span', { class: 'spacer' }),
          button(t('取消'), { onclick: () => { close() } }),
          save,
        ],
      }
    },
  })
}

// ---------- detail ----------

/** Unsaved drafts per profile, kept while switching tabs or across 401 re-login. */
const MAX_PROFILE_DRAFTS = 20
const drafts = new Map<string, ProfileDraft>()
function setDraft(id: string, draft: ProfileDraft): void {
  if (drafts.has(id)) drafts.delete(id)
  drafts.set(id, draft)
  while (drafts.size > MAX_PROFILE_DRAFTS) {
    const oldest = drafts.keys().next().value
    if (oldest !== undefined) drafts.delete(oldest)
  }
}
const DRAFT_STORAGE_PREFIX = 'dsmatrix-profile-draft:'

function draftContainsCredentials(draft: ProfileDraft): boolean {
  const servers = draft.spec.mcp
  return Array.isArray(servers) && servers.some((server) =>
    server !== null && typeof server === 'object'
    && [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})].some(value => value !== '••••••'),
  )
}

function readStoredDraftRaw(key: string): string | null {
  try {
    return sessionStorage.getItem(key)
  } catch (_storageUnavailable) {
    // sessionStorage unavailable in restricted browser contexts.
    return null
  }
}

function parseStoredDraftJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (_malformedDraft) {
    // Discard corrupted JSON stored in sessionStorage.
    return null
  }
}

function asProfileDraft(parsed: unknown): ProfileDraft | undefined {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (typeof record.base !== 'number' || record.spec === null || typeof record.spec !== 'object' || Array.isArray(record.spec)) {
    return undefined
  }
  return {
    base: record.base,
    spec: record.spec as ProfileSpec,
    name: typeof record.name === 'string' ? record.name : '',
    description: typeof record.description === 'string' ? record.description : '',
  }
}

function loadStoredDraft(id: string): ProfileDraft | undefined {
  const raw = readStoredDraftRaw(DRAFT_STORAGE_PREFIX + id)
  if (!raw) return undefined
  const parsed = asProfileDraft(parseStoredDraftJson(raw))
  if (parsed !== undefined) {
    if (!draftContainsCredentials(parsed)) return parsed
    clearStoredDraft(id)
  }
  return undefined
}

function saveStoredDraft(id: string, draft: ProfileDraft): void {
  if (draftContainsCredentials(draft)) {
    clearStoredDraft(id)
    return
  }
  const serialized = JSON.stringify(draft)
  try {
    sessionStorage.setItem(DRAFT_STORAGE_PREFIX + id, serialized)
  } catch (_storageUnavailable) {
    // Ignore sessionStorage quota or restricted-context write failures.
  }
}

function clearStoredDraft(id: string): void {
  try {
    sessionStorage.removeItem(DRAFT_STORAGE_PREFIX + id)
  } catch (_storageUnavailable) {
    // Ignore restricted sessionStorage removal failures.
  }
}

export async function renderDetail(ctx: ProfilePageContext, id: string, tab = 'config'): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [profile, bindings, departments, humanUsers, devices, serviceAccounts] = await Promise.all([
    api<ProfileDetailRecord>('GET', '/admin/api/profiles/' + id, undefined, reqOpts),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<ConsoleDeviceRecord[]>('GET', '/admin/api/devices', undefined, reqOpts),
    api<ServiceAccountSummary[]>('GET', '/admin/api/service-accounts', undefined, reqOpts).catch(() => []),
  ])
  const serviceAccountIds = new Set(serviceAccounts.map((sa) => sa.id))
  const users = mergeServiceAccountUsers(humanUsers, serviceAccounts)
  const saved: ProfileSpec = profile.versions[0]?.spec ?? {}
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
  const mine = bindings.filter(binding => binding.profile_id === id)
  const scope = '#/profiles/' + id
  const isDirty = () => !archived && (stableJson(draft.spec) !== stableJson(saved) || draft.name !== profile.name || draft.description !== (profile.description ?? ''))
  const modelsDirty = () => stableJson(draft.spec.models ?? null) !== stableJson(saved.models ?? null)
  const toolsDirty = () => stableJson({
    t: draft.spec.tools ?? null,
    sp: draft.spec.securityProfile ?? null,
    cua: draft.spec.cua ?? null,
    sch: draft.spec.schedule ?? null,
    ws: draft.spec.workspace ?? null,
    im: draft.spec.im ?? null,
  }) !== stableJson({
    t: saved.tools ?? null,
    sp: saved.securityProfile ?? null,
    cua: saved.cua ?? null,
    sch: saved.schedule ?? null,
    ws: saved.workspace ?? null,
    im: saved.im ?? null,
  })
  const extensionsDirty = () => stableJson({ p: draft.spec.plugins ?? null, s: draft.spec.skills ?? null, sl: draft.spec.skillLibrary ?? null, m: draft.spec.mcp ?? null, ml: draft.spec.mcpLibrary ?? null, kl: draft.spec.knowledgeLibrary ?? null })
    !== stableJson({ p: saved.plugins ?? null, s: saved.skills ?? null, sl: saved.skillLibrary ?? null, m: saved.mcp ?? null, ml: saved.mcpLibrary ?? null, kl: saved.knowledgeLibrary ?? null })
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
  const savebar = h('div', { class: 'savebar hidden', role: 'region', 'aria-label': t('未保存的修改') },
    h('span', { class: 'savebar-dot', 'aria-hidden': 'true' }), h('span', { class: 'savebar-msg' }, t('有未保存的修改')), validity, h('span', { class: 'spacer' }), saveNote,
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
                  button(t('重新载入最新内容'), { kind: 'primary', onclick: () => { drafts.delete(id); ctx.setDirty(false); close(true); void ctx.refresh() } }),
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
  const normalizedTab = tab === 'config' || tab === 'core' ? 'models' : tab === 'history' || tab === 'json' ? 'advanced' : tab
  const secTierLabelFor = (tier: ProtocolSecurityProfileTier | undefined) => tier === 'strict' ? t('严格') : tier === 'relaxed' ? t('宽松') : tier === 'standard' ? t('标准') : t('跟随组织默认')
  let secTierNode: HTMLAnchorElement | null = null
  const drawTabs = () => {
    const tabItems = [
      { id: 'models', label: t('模型'), href: scope + '/models', dirty: modelsDirty() },
      { id: 'extensions', label: t('能力与知识'), href: scope + '/extensions', dirty: extensionsDirty() },
      { id: 'tools', label: t('工具与安全'), href: scope + '/tools', dirty: toolsDirty() },
      { id: 'assign', label: t('分配与生效'), href: scope + '/assign', count: mine.length },
      { id: 'advanced', label: t('版本与高级'), href: scope + '/advanced', count: profile.versions.length, dirty: advancedDirty() },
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
    if (secTierNode) secTierNode.textContent = secTierLabelFor(draft.spec.securityProfile)
    drawTabs()
    clearTimeout(validateTimer)
    validateController?.abort()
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

  let body: Child
  if (normalizedTab === 'assign') body = assignTab(ctx, profile, mine, departments, users, serviceAccountIds, devices, reach)
  else if (normalizedTab === 'tools') body = toolsTab(draft, changed, editable, ctx.me.features)
  else if (normalizedTab === 'extensions') {
    const [librarySkills, libraryMcps, marketData, libraryKbSpaces] = await Promise.all([
      api<LibrarySkillSummary[]>('GET', '/admin/api/skills', undefined, reqOpts).catch(() => [] as LibrarySkillSummary[]),
      api<LibraryMcpSummary[]>('GET', '/admin/api/mcps', undefined, reqOpts).catch(() => [] as LibraryMcpSummary[]),
      api<MarketData>('GET', '/admin/api/market', undefined, reqOpts).catch(() => null),
      api<KnowledgeSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=0', undefined, reqOpts).catch(() => [] as KnowledgeSpaceSummary[]),
    ])
    if (ctx.signal?.aborted) return
    body = extensionsTab(draft, changed, editable, librarySkills, libraryMcps, marketData, libraryKbSpaces)
  }
  else if (normalizedTab === 'advanced') body = advancedTab(ctx, profile, users, draft, changed, editable, tab === 'json')
  else {
    const catalog: ModelCatalogData = ctx.me.gateway === 'direct'
      ? await api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts)
      : { upstreams: [], models: [] }
    body = modelsTab(ctx, draft, changed, editable, catalog)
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

  const head = pageHead({
    title: draft.name,
    badges: [
      badge('v' + String(profile.current_version), 'plain'),
      archived ? badge(t('已归档'), 'warn') : mine.length === 0 ? badge(t('未分配'), 'warn') : badge(tf('覆盖 {n} 人', { n: reach.size }), 'plain'),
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
                ctx.setCrumbs([{ label: t('场景包'), href: '#/profiles' }, { label: draft.name }])
                changed()
              })
            } }),
            button(t('归档'), { kind: 'ghost', onclick: () => { void archiveProfile() } }),
          ])
      : [],
  })
  const reachedDevices = devices.filter(device => device.status === 'active' && device.user_id !== undefined && reach.has(device.user_id))
  const syncedReachedDevices = reachedDevices.filter(device => device.in_sync === true).length
  secTierNode = h('a', { class: 'kb-quota-metric-value', href: scope + '/tools' }, secTierLabelFor(draft.spec.securityProfile))
  const metaStrip = h('section', { class: 'kb-quota-strip profile-meta-strip', 'aria-label': t('场景包摘要') },
    h('div', { class: 'kb-quota-strip-metrics' },
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('当前版本')),
        h('span', { class: 'kb-quota-metric-value mono' }, 'v' + String(profile.current_version))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('覆盖范围')),
        h('a', { class: 'kb-quota-metric-value num', href: scope + '/assign' }, mine.length === 0 ? t('未分配') : tf('{n} 人（{b} 条分配）', { n: reach.size, b: mine.length }))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('设备同步')),
        h('span', { class: 'kb-quota-metric-value num' }, reachedDevices.length === 0 ? t('暂无在线设备') : tf('{s} / {t} 台已同步', { s: syncedReachedDevices, t: reachedDevices.length }))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('安全级别')),
        secTierNode)))

  ctx.render([{ label: t('场景包'), href: '#/profiles' }, { label: draft.name }], [
    head,
    archived && callout('warn', t('该场景包已归档，当前仅支持查看。点击「恢复场景包」可重新启用编辑与分配')),
    metaStrip,
    tabsHost,
    body,
    savebar,
  ].filter(Boolean))
  if (ctx.signal?.aborted) return
  changed()
}

function inDepartment(
  userDepartment: string | null | undefined,
  target: string,
  departments: readonly DepartmentRecord[],
  deptById?: Map<string, DepartmentRecord>,
): boolean {
  const byId = deptById ?? new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  let current: string | null | undefined = userDepartment
  for (let guard = 0; current && guard < 50; guard += 1) {
    if (current === target) return true
    current = byId.get(current)?.parent_id ?? null
  }
  return false
}

function renameDialog(draft: ProfileDraft, onUpdate: () => void): Promise<boolean | undefined> {
  const nameError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { value: draft.name, oninput: () => { setFieldError(name, nameError, '') } })
  const description = h('input', { value: draft.description, placeholder: t('一句话说明给谁用') })
  return openDialog<boolean>({
    title: t('编辑名称与说明'),
    compact: true,
    isDirty: () => name.value !== draft.name || description.value !== draft.description,
    build: (close) => {
      const apply = button(t('确定'), { kind: 'primary', onclick: () => {
        const trimmed = name.value.trim()
        if (setFieldError(name, nameError, trimmed === '' ? t('请填写场景包名称') : '')) {
          name.focus()
          return
        }
        draft.name = trimmed
        draft.description = description.value.trim()
        onUpdate()
        close(true)
        toast(t('名称已修改，保存后生效'))
      } })
      name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); apply.click() } })
      return {
        body: [field(t('名称'), name, null, nameError), field(t('说明'), description)],
        actions: [button(t('取消'), { onclick: () => { close() } }), apply],
      }
    },
  })
}

// ---------- models and tool permissions ----------

function chips(values: readonly string[], onRemove: (value: string) => void, writable: boolean): HTMLDivElement {
  return h('div', {}, values.map(value => h('span', { class: 'chip' }, value, writable && h('button', { type: 'button', 'aria-label': tf('移除 {name}', { name: value }), 'data-tooltip': tf('移除 {name}', { name: value }), onclick: () => { onRemove(value) } }, icon('x')))))
}

function addRow(
  placeholder: string,
  onAdd: (value: string) => void,
  writable: boolean,
  validate?: (value: string) => string | undefined,
): HTMLDivElement | null {
  if (!writable) return null
  const input = h('input', { placeholder, autocomplete: 'off' })
  const error = h('div', { class: 'error' })
  const add = () => {
    const value = input.value.trim()
    if (value === '') return
    const problem = validate?.(value)
    if (problem) { error.textContent = problem; return }
    error.textContent = ''
    onAdd(value)
    input.value = ''
  }
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add() } })
  return h('div', {}, h('div', { class: 'inline-add' }, input, button(t('添加'), { onclick: add })), error)
}

function modelsTab(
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
  const redraw = () => { changed(); host.replaceChildren(content()) }

  const content = () => {
    const rows = Object.entries(spec.models?.providers ?? {}).flatMap(([key, route]) => route.models.map(model => {
      const entry = isCatalogRoute(ctx, route, gatewayCredential) ? catalogById.get(model.id) : undefined
      return { key, route, model, entry }
    }))
    const defaultValue = spec.models?.default
    const defaultOptions: [string, string][] = [
      ['', t('不指定')],
      ...rows.map(({ key, route, model, entry }): [string, string] => {
        const providerLabel = (entry?.upstreamId !== undefined ? providerNames.get(entry.upstreamId) : undefined) ?? route.displayName ?? key
        return [key + '\u0000' + model.id, providerLabel + '：' + (entry?.name ?? model.name ?? model.id)]
      }),
    ]
    const defaultInput = select(
      defaultOptions,
      defaultValue ? defaultValue.provider + '\u0000' + defaultValue.model : '',
      value => {
        if (!spec.models) return
        if (value === '') delete spec.models.default
        else {
          const [provider, model] = value.split('\u0000')
          if (provider !== undefined && model !== undefined) spec.models.default = { provider, model }
        }
        changed()
      }, t('默认模型'))
    defaultInput.disabled = !writable
    return panel({
      title: t('模型'),
      description: t('从服务商目录选择员工可用的模型，并设置新会话默认模型'),
      actions: writable && ctx.me.gateway === 'direct'
        ? [button(t('选择模型'), { kind: 'small', iconName: 'cpu', onclick: () => { void busy(null, () => pickFromCatalog(ctx, spec, gatewayCredential, catalog, redraw)) } })]
        : [],
      body: [
        ctx.me.gateway !== 'direct' && callout('info', t('从模型库选择模型需启用服务端内置托管（DSMATRIX_GATEWAY=direct）；现有模型配置仍可查看或移除')),
        rows.length === 0
          ? h('p', { class: 'muted' }, t('未指定模型。员工需在客户端自行配置模型与 API Key'))
          : [
            table([
              { label: t('模型'), cell: ({ model, entry }) => {
                const effective = entry ?? model
                const input = effective.input ?? []
                const hasReasoning = effective.reasoningEfforts != null && effective.reasoningEfforts !== false
                return h('div', {},
                  h('div', { class: 'title-line' },
                    effective.name ?? model.id,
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
              { label: '', className: 'right', cell: ({ key, model }) => writable && button(t('移除'), { kind: 'small ghost', onclick: () => {
                const currentModels = spec.models?.providers[key]?.models ?? []
                replaceRouteModels(spec, key, currentModels.filter(item => item.id !== model.id))
                redraw()
              } }) },
            ], rows),
            h('div', { class: 'subsection' }, field(t('新会话默认模型'), defaultInput)),
          ],
      ],
    })
  }
  host.append(content())
  return host
}

function toolsTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  features?: ConsoleMe['features'],
): HTMLDivElement {
  const spec = draft.spec
  const host = h('div')
  let fineToolsOpen = Boolean(spec.tools?.message)
  let wsAdvancedOpen = Boolean(
    spec.workspace?.defaultKind !== undefined || spec.workspace?.vdIdleDemoteMinutes !== undefined,
  )
  const redraw = (focusSelector?: string) => {
    changed()
    host.replaceChildren(content())
    if (focusSelector !== undefined) {
      host.querySelector<HTMLElement>(focusSelector)?.focus()
    }
  }
  const content = () => {
    const denyCaps = spec.tools?.denyCapabilities ?? []
    const terminalDisabled = denyCaps.includes('terminal')
      || Boolean(spec.tools?.deny?.includes('bash') && spec.tools.deny.includes('pwsh'))
    const individualDenyCount = spec.tools?.deny?.length ?? 0
    const fineToolsSummary = individualDenyCount > 0 || Boolean(spec.tools?.message)
      ? tf('精细工具控制与拦截提示（已单独禁用 {n} 项）', { n: individualDenyCount })
      : t('精细工具控制与拦截提示（高级）')
    const fineToolsDetails = h('details', {
      class: 'schedule-advanced',
      ...(fineToolsOpen ? { open: '' } : {}),
      ontoggle: (ev: Event) => {
        fineToolsOpen = (ev.currentTarget as HTMLDetailsElement).open
      },
    },
    h('summary', { class: 'schedule-advanced-summary' }, fineToolsSummary),
    h('div', { class: 'schedule-advanced-body' },
      ...TOOL_GROUPS.map(group => h('div', {}, h('div', { class: 'section-title' }, group.title), h('div', { class: 'checks' }, group.tools.map(tool => {
        const on = tool.id.every(name => Boolean(spec.tools?.deny?.includes(name)))
        return h('label', { class: 'check' + (on ? ' on' : '') },
          h('input', { type: 'checkbox', checked: on, disabled: !writable, onchange: (event: Event) => {
            const target = event.target as HTMLInputElement
            spec.tools ??= {}
            const deny = new Set<string>(spec.tools.deny ?? [])
            for (const name of tool.id) {
              if (target.checked) deny.add(name)
              else deny.delete(name)
            }
            spec.tools.deny = [...deny]
            if (spec.tools.deny.length === 0) delete spec.tools.deny
            if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
            redraw()
          } }),
          h('div', {}, h('div', { class: 'check-title' }, tf('禁用{space}{label}', { space: /^[A-Za-z]/.test(tool.label) ? ' ' : '', label: tool.label })), h('div', { class: 'check-desc' }, tool.desc)))
      })))),
      h('div', { class: 'field' }, h('div', { class: 'label' }, t('其他禁用的工具')),
        chips((spec.tools?.deny ?? []).filter(name => !KNOWN_TOOLS.has(name)), (name) => {
          if (!spec.tools?.deny) return
          spec.tools.deny = spec.tools.deny.filter(item => item !== name)
          if (spec.tools.deny.length === 0) delete spec.tools.deny
          if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
          redraw()
        }, writable),
        addRow(t('输入工具名，例如 job_kill 或 mcp__srv__tool'), (name) => { spec.tools ??= {}; spec.tools.deny = [...new Set([...(spec.tools.deny ?? []), name])]; redraw() }, writable,
          value => (/^[A-Za-z0-9_-]{1,128}$/.test(value) ? undefined : t('工具名仅支持字母、数字、下划线和连字符')))),
      field(t('拦截提示'), h('input', { value: spec.tools?.message ?? '', disabled: !writable, placeholder: t('该工具已被管理员禁用。'), oninput: (event: Event) => {
        const target = event.target as HTMLInputElement
        spec.tools ??= {}
        if (target.value === '') delete spec.tools.message; else spec.tools.message = target.value
        if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
        changed()
      } }), t('工具被拦截时返回给模型的提示，模型会据此向员工说明原因'))))

    const cuaDisabledByCap = denyCaps.includes('desktop-automation')
    let activeCuaMode: 'disabled' | 'approval-required' | 'enabled' = 'enabled'
    if (cuaDisabledByCap || spec.cua?.disabled === true || spec.cua?.mode === 'disabled') activeCuaMode = 'disabled'
    else if (spec.cua?.mode === 'approval-required') activeCuaMode = 'approval-required'

    const cloudDisabled = spec.workspace?.cloudExecutionEnabled === false

    return panel({
      title: t('工具权限与安全档位'),
      description: t('按能力域或安全档位快速配置，多场景包叠加时取更严格的规则'),
      body: [
        writable && h('div', { class: 'field' },
          h('div', { class: 'label' }, t('快捷模板填充')),
          h('div', { class: 'actions' }, TOOL_QUICK_PRESETS.map(preset => button(preset.label, {
            kind: 'small',
            onclick: () => {
              spec.tools ??= {}
              if (preset.denyCapabilities.length > 0) spec.tools.denyCapabilities = [...preset.denyCapabilities]
              else delete spec.tools.denyCapabilities
              if (preset.deny.length > 0) spec.tools.deny = [...preset.deny]
              else delete spec.tools.deny
              if (preset.denyCapabilities.includes('desktop-automation')) {
                spec.cua = { disabled: true, mode: 'disabled' }
              } else if (spec.cua?.disabled === true || spec.cua?.mode === 'disabled') {
                delete spec.cua
              }
              if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
              redraw()
            },
          }))),
        ),
        terminalDisabled && callout('warn', t('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本')),
        (() => {
          const tierSelect = select([
            ['', t('沿用租户默认')],
            ['relaxed', t('宽松（relaxed）')],
            ['standard', t('标准（standard）')],
            ['strict', t('严格（strict）')],
          ], spec.securityProfile ?? '', (val) => {
            if (val === '') delete spec.securityProfile
            else if (isSecurityProfileTier(val)) spec.securityProfile = val
            changed()
          }, t('引用租户安全档位'))
          tierSelect.disabled = !writable
          return field(t('引用租户安全档位'), tierSelect, t('多场景包叠加时自动取最严安全档位'))
        })(),
        h('div', { class: 'section-title' }, t('能力域整组禁用')),
        h('div', { class: 'checks' }, CAPABILITY_DOMAINS.map((cap) => {
          const on = denyCaps.includes(cap.id)
          return h('label', { class: 'check' + (on ? ' on' : '') },
            h('input', { type: 'checkbox', checked: on, disabled: !writable, onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              spec.tools ??= {}
              const set = new Set<ProtocolToolCapability>(spec.tools.denyCapabilities ?? [])
              if (target.checked) set.add(cap.id)
              else set.delete(cap.id)
              if (cap.id === 'desktop-automation') {
                if (target.checked) spec.cua = { disabled: true, mode: 'disabled' }
                else if (spec.cua?.disabled === true || spec.cua?.mode === 'disabled') delete spec.cua
              }
              if (set.size > 0) spec.tools.denyCapabilities = [...set]
              else delete spec.tools.denyCapabilities
              if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
              redraw()
            } }),
            h('div', {}, h('div', { class: 'check-title' }, tf('禁用 {label}', { label: cap.label })), h('div', { class: 'check-desc' }, cap.desc)))
        })),
        fineToolsDetails,
        field(
          t('桌面操控策略'),
          (() => {
            const seg = segmentedControl(
              [
                { id: 'disabled', label: t('禁止'), disabled: !writable },
                { id: 'approval-required', label: t('需审批'), disabled: !writable },
                { id: 'enabled', label: t('允许'), disabled: !writable },
              ],
              activeCuaMode,
              {
                ariaLabel: t('桌面操控策略'),
                onchange: (val) => {
                  if (!writable) return
                  if (val === 'disabled') {
                    spec.cua = { disabled: true, mode: 'disabled' }
                    spec.tools ??= {}
                    const nextCaps = new Set<ProtocolToolCapability>(spec.tools.denyCapabilities ?? [])
                    nextCaps.add('desktop-automation')
                    spec.tools.denyCapabilities = [...nextCaps]
                  } else {
                    if (spec.tools?.denyCapabilities?.includes('desktop-automation')) {
                      const nextCaps = spec.tools.denyCapabilities.filter(c => c !== 'desktop-automation')
                      if (nextCaps.length > 0) spec.tools.denyCapabilities = nextCaps
                      else delete spec.tools.denyCapabilities
                      if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
                    }
                    if (val === 'approval-required') spec.cua = { mode: 'approval-required' }
                    else delete spec.cua
                  }
                  redraw('[data-cua-segmented] [aria-checked="true"], [data-cua-segmented] [aria-pressed="true"]')
                },
              },
            )
            seg.setAttribute('data-cua-segmented', '')
            return seg
          })(),
          t('与上方「操控电脑屏幕」能力域自动同步；多场景包合并时以更严格为准（禁止 > 需审批 > 允许）'),
        ),
        field(
          t('个人定时任务'),
          (() => {
            const card = checkboxCard({
              checked: spec.schedule?.personalEnabled === false,
              disabled: !writable,
              title: t('禁用个人定时任务'),
              description: t('勾选后成员客户端与云端工作区将锁定禁用个人定时任务工具'),
              onchange: (checked) => {
                if (checked) {
                  spec.schedule = { personalEnabled: false }
                } else {
                  delete spec.schedule
                }
                redraw('[data-personal-schedule-check] input[type="checkbox"]')
              },
            })
            card.setAttribute('data-personal-schedule-check', '')
            return card
          })(),
        ),
        (() => {
          const cleanupWorkspace = (): void => {
            if (spec.workspace !== undefined && Object.keys(spec.workspace).length === 0) {
              delete spec.workspace
            }
          }
          const ws = spec.workspace
          const vdDisabled = ws?.allowedKinds !== undefined && !ws.allowedKinds.includes('virtual_desktop')
          const vdAllowed = !cloudDisabled && !vdDisabled
          const activeAccessMode: 'allowed' | 'web_only' | 'disabled' = cloudDisabled
            ? 'disabled'
            : vdDisabled
              ? 'web_only'
              : 'allowed'
          const activeDefaultKind: 'unset' | 'web' | 'virtual_desktop' = ws?.defaultKind === 'virtual_desktop' && vdAllowed
            ? 'virtual_desktop'
            : ws?.defaultKind === 'web'
              ? 'web'
              : 'unset'
          const activeAutoEscalate: 'unset' | 'enabled' | 'disabled' = ws?.autoEscalateMode === 'enabled'
            ? 'enabled'
            : ws?.autoEscalateMode === 'disabled'
              ? 'disabled'
              : 'unset'
          const activeBrowserPool: 'unset' | 'enabled' | 'disabled' = ws?.browserPoolMode === 'enabled'
            ? 'enabled'
            : ws?.browserPoolMode === 'disabled'
              ? 'disabled'
              : 'unset'

          const accessSeg = segmentedControl(
            [
              { id: 'allowed', label: t('允许使用（默认）'), disabled: !writable },
              { id: 'web_only', label: t('仅限 Web（禁用虚拟桌面）'), disabled: !writable },
              { id: 'disabled', label: t('禁止云端执行'), disabled: !writable },
            ],
            activeAccessMode,
            {
              ariaLabel: t('云端工作区访问'),
              onchange: (val) => {
                if (!writable) return
                if (val === 'disabled') {
                  spec.workspace = { cloudExecutionEnabled: false }
                } else if (val === 'web_only') {
                  spec.workspace ??= {}
                  delete spec.workspace.cloudExecutionEnabled
                  spec.workspace.allowedKinds = ['web']
                  if (spec.workspace.defaultKind === 'virtual_desktop') delete spec.workspace.defaultKind
                  if (spec.workspace.autoEscalateMode === 'enabled') delete spec.workspace.autoEscalateMode
                  delete spec.workspace.vdIdleDemoteMinutes
                } else {
                  spec.workspace ??= {}
                  delete spec.workspace.cloudExecutionEnabled
                  delete spec.workspace.allowedKinds
                }
                cleanupWorkspace()
                redraw('[data-ws-access-mode] [aria-checked="true"], [data-ws-access-mode] [aria-pressed="true"]')
              },
            },
          )
          accessSeg.setAttribute('data-ws-access-mode', '')

          const defaultKindSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（Web 工作区）'), disabled: !writable },
              { id: 'web', label: t('Web 工作区'), disabled: !writable },
              { id: 'virtual_desktop', label: t('云端虚拟桌面'), disabled: !writable || !vdAllowed },
            ],
            activeDefaultKind,
            {
              ariaLabel: t('默认工作区类型'),
              onchange: (val) => {
                if (!writable) return
                spec.workspace ??= {}
                if (val === 'virtual_desktop' && vdAllowed) spec.workspace.defaultKind = 'virtual_desktop'
                else if (val === 'web') spec.workspace.defaultKind = 'web'
                else delete spec.workspace.defaultKind
                cleanupWorkspace()
                redraw('[data-ws-default-kind] [aria-checked="true"], [data-ws-default-kind] [aria-pressed="true"]')
              },
            },
          )
          defaultKindSeg.setAttribute('data-ws-default-kind', '')

          const autoEscalateSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable || !vdAllowed },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeAutoEscalate,
            {
              ariaLabel: t('自动升级至云端虚拟桌面'),
              onchange: (val) => {
                if (!writable) return
                spec.workspace ??= {}
                if (val === 'enabled' && vdAllowed) spec.workspace.autoEscalateMode = 'enabled'
                else if (val === 'disabled') spec.workspace.autoEscalateMode = 'disabled'
                else delete spec.workspace.autoEscalateMode
                cleanupWorkspace()
                redraw('[data-ws-auto-escalate] [aria-checked="true"], [data-ws-auto-escalate] [aria-pressed="true"]')
              },
            },
          )
          autoEscalateSeg.setAttribute('data-ws-auto-escalate', '')

          const browserPoolSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeBrowserPool,
            {
              ariaLabel: t('云端隔离浏览器'),
              onchange: (val) => {
                if (!writable) return
                spec.workspace ??= {}
                if (val === 'enabled') spec.workspace.browserPoolMode = 'enabled'
                else if (val === 'disabled') spec.workspace.browserPoolMode = 'disabled'
                else delete spec.workspace.browserPoolMode
                cleanupWorkspace()
                redraw('[data-ws-browser-pool] [aria-checked="true"], [data-ws-browser-pool] [aria-pressed="true"]')
              },
            },
          )
          browserPoolSeg.setAttribute('data-ws-browser-pool', '')

          const demoteError = h('div', { class: 'error', role: 'alert' })
          const demoteInput = h('input', {
            type: 'number',
            min: '5',
            max: '1440',
            step: '1',
            value: ws?.vdIdleDemoteMinutes !== undefined ? String(ws.vdIdleDemoteMinutes) : '',
            placeholder: t('留空跟随服务端默认（15 分钟）'),
            disabled: !writable,
            oninput: (event: Event) => {
              const raw = (event.target as HTMLInputElement).value.trim()
              spec.workspace ??= {}
              if (raw === '') {
                delete spec.workspace.vdIdleDemoteMinutes
                setFieldError(demoteInput, demoteError, '')
                cleanupWorkspace()
                changed()
                return
              }
              const parsed = Number(raw)
              if (!Number.isInteger(parsed) || parsed < 5 || parsed > 1440) {
                setFieldError(demoteInput, demoteError, t('请输入 5–1440 之间的整数'))
                spec.workspace.vdIdleDemoteMinutes = Number.isFinite(parsed) ? parsed : -1
                changed()
                return
              }
              setFieldError(demoteInput, demoteError, '')
              spec.workspace.vdIdleDemoteMinutes = parsed
              cleanupWorkspace()
              changed()
            },
          })
          if (
            ws?.vdIdleDemoteMinutes !== undefined
            && (!Number.isInteger(ws.vdIdleDemoteMinutes) || ws.vdIdleDemoteMinutes < 5 || ws.vdIdleDemoteMinutes > 1440)
          ) {
            setFieldError(demoteInput, demoteError, t('请输入 5–1440 之间的整数'))
          }

          const wsAdvSummary = ws?.defaultKind === 'virtual_desktop' || ws?.vdIdleDemoteMinutes !== undefined
            ? tf('云端工作区高级参数（默认：{kind} · {min} 分钟切回）', {
                kind: ws?.defaultKind === 'virtual_desktop' ? t('云端虚拟桌面') : t('Web 工作区'),
                min: ws?.vdIdleDemoteMinutes ?? 15,
              })
            : t('云端工作区高级参数（默认：Web 工作区 · 15 分钟自动切回）')

          const wsAdvancedDetails = h('details', {
            class: 'schedule-advanced',
            ...(wsAdvancedOpen ? { open: '' } : {}),
            ontoggle: (ev: Event) => {
              wsAdvancedOpen = (ev.currentTarget as HTMLDetailsElement).open
            },
          },
          h('summary', { class: 'schedule-advanced-summary' }, wsAdvSummary),
          h('div', { class: 'schedule-advanced-body' },
            field(t('默认工作区类型'), defaultKindSeg, t('首次自动创建云端工作区时使用的初始类型')),
            vdAllowed
              ? field(t('虚拟桌面闲置自动切回时长（分钟）'), h('div', {}, demoteInput, demoteError), t('范围 5–1440 分钟；多场景包合并取最小值，管理员锁定工作区类型时不受影响'))
              : null))

          const unconfiguredModules: string[] = []
          if (features?.orchestrator === false) unconfiguredModules.push(t('云端工作区编排服务'))
          else if (features?.virtualDesktop === false) unconfiguredModules.push(t('云端虚拟桌面镜像'))
          if (features?.browserPool === false) unconfiguredModules.push(t('云端隔离浏览器服务'))

          return h('div', {},
            h('div', { class: 'section-title' }, t('云端工作区与浏览器')),
            unconfiguredModules.length > 0
              ? callout('info', tf('服务端尚未启用以下扩展模块：{list}。当前保存的策略将在对应模块启用后自动生效。', { list: unconfiguredModules.join('、') }))
              : null,
            field(t('云端工作区访问'), accessSeg, t('禁止云端执行将同时关闭云端工作区访问、桌面转交云端执行及 IM 个人云端派单')),
            !cloudDisabled && vdAllowed
              ? field(t('自动升级至云端虚拟桌面'), autoEscalateSeg, t('任务需要图形界面时自动从 Web 工作区升档；多场景包合并时禁止优先'))
              : null,
            !cloudDisabled
              ? field(t('云端隔离浏览器'), browserPoolSeg, t('为 Web 工作区与后台执行节点提供无状态的隔离浏览器'))
              : null,
            !cloudDisabled ? wsAdvancedDetails : null)
        })(),
        (() => {
          const cleanupIm = (): void => {
            if (spec.im !== undefined && Object.keys(spec.im).length === 0) {
              delete spec.im
            }
          }
          const im = spec.im
          const activeDmMode: 'unset' | 'enabled' | 'disabled' = im?.personalDmMode === 'enabled'
            ? 'enabled'
            : im?.personalDmMode === 'disabled'
              ? 'disabled'
              : 'unset'
          const activeWeixinMode: 'unset' | 'enabled' | 'disabled' = im?.personalWeixinMode === 'enabled'
            ? 'enabled'
            : im?.personalWeixinMode === 'disabled'
              ? 'disabled'
              : 'unset'
          const activeReplyMode: 'unset' | 'summary' | 'status_only' = im?.replyBodyMode === 'summary'
            ? 'summary'
            : im?.replyBodyMode === 'status_only'
              ? 'status_only'
              : 'unset'

          const dmSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeDmMode,
            {
              ariaLabel: t('个人 IM 私聊调度'),
              onchange: (val) => {
                if (!writable) return
                spec.im ??= {}
                if (val === 'enabled' || val === 'disabled') spec.im.personalDmMode = val
                else delete spec.im.personalDmMode
                cleanupIm()
                redraw('[data-im-personal-dm] [aria-checked="true"], [data-im-personal-dm] [aria-pressed="true"]')
              },
            },
          )
          dmSeg.setAttribute('data-im-personal-dm', '')

          const weixinSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeWeixinMode,
            {
              ariaLabel: t('个人微信扫码接入'),
              onchange: (val) => {
                if (!writable) return
                spec.im ??= {}
                if (val === 'enabled' || val === 'disabled') spec.im.personalWeixinMode = val
                else delete spec.im.personalWeixinMode
                cleanupIm()
                redraw('[data-im-personal-weixin] [aria-checked="true"], [data-im-personal-weixin] [aria-pressed="true"]')
              },
            },
          )
          weixinSeg.setAttribute('data-im-personal-weixin', '')

          const replySeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（脱敏摘要）'), disabled: !writable },
              { id: 'summary', label: t('脱敏正文摘要'), disabled: !writable },
              { id: 'status_only', label: t('仅状态与链接'), disabled: !writable },
            ],
            activeReplyMode,
            {
              ariaLabel: t('IM 回传内容模式'),
              onchange: (val) => {
                if (!writable) return
                spec.im ??= {}
                if (val === 'summary' || val === 'status_only') spec.im.replyBodyMode = val
                else delete spec.im.replyBodyMode
                cleanupIm()
                redraw('[data-im-reply-body] [aria-checked="true"], [data-im-reply-body] [aria-pressed="true"]')
              },
            },
          )
          replySeg.setAttribute('data-im-reply-body', '')

          return h('div', {},
            h('div', { class: 'section-title' }, t('IM 会话调度')),
            cloudDisabled
              ? callout('warn', t('当前场景包已禁止云端执行；个人 IM 私聊调度与个人微信扫码接入须先允许云端工作区方可生效。'))
              : null,
            features?.imGateway === false
              ? callout('info', t('服务端尚未启用独立 IM 长连接网关服务，个人微信扫码接入暂未激活。'))
              : null,
            field(t('个人 IM 私聊调度'), dmSeg, t('允许成员通过企业机器人私聊发起云端任务并接收审批通知；多场景包合并时禁止优先')),
            field(t('个人微信扫码接入'), weixinSeg, t('允许成员在工作台扫码绑定个人微信；多场景包合并时禁止优先')),
            field(t('IM 回传内容模式'), replySeg, t('控制任务结果回传 IM 时是否附带脱敏后的正文摘要；多场景包合并时「仅状态与链接」优先')))
        })(),
      ],
    })
  }
  host.append(content())
  return host
}

function extractSkillMeta(skill: ManagedSkill): { title: string; description: string } {
  const md = String(skill.files?.['SKILL.md'] ?? '')
  const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  let description = ''
  if (fm?.[1]) {
    const block = fm[1].match(/^description:\s*[|>][-+]?\s*\r?\n((?:[ \t]+.*\r?\n?)+)/m)
    if (block?.[1]) {
      description = block[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' ').slice(0, 500)
    } else {
      const line = fm[1].match(/^description:\s*(.+)$/m)
      if (line?.[1]) {
        const raw = line[1].trim()
        if (!/^[|>][-+]?$/.test(raw)) description = raw.replace(/^(['"])(.*)\1$/, '$2').slice(0, 500)
      }
    }
  }
  const heading = md.match(/^#\s+(.+)$/m)
  const title = (heading?.[1] ? heading[1].trim() : skill.name).slice(0, 120) || skill.name
  return { title, description }
}

async function promoteInlineSkill(
  skill: ManagedSkill,
  spec: ProfileSpec,
  libraryRef: { items: LibrarySkillSummary[] },
  redraw: () => void,
): Promise<void> {
  const id = String(skill.name).trim()
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
    toast(t('Skill ID 只能包含小写字母、数字和 . _ -，且以字母或数字开头'), 'bad')
    return
  }
  const { title, description } = extractSkillMeta(skill)
  let promoted: PromotedSkillResponse | null = null
  let reused = false
  try {
    promoted = await api<PromotedSkillResponse>('PUT', '/admin/api/skills/' + encodeURIComponent(id), {
      createOnly: true,
      title,
      description,
      distribution: 'profile',
      files: skill.files,
    })
  } catch (error) {
    if (!isApiError(error) || error.code !== 'skill_id_taken') throw error
    const ok = await confirmAction({
      title: tf('Skill 库中已存在「{id}」', { id }),
      text: t('是否将此场景包改为引用 Skill 库中的现有版本，并移除内嵌副本？'),
      confirmLabel: t('改用 Skill 库版本'),
      danger: false,
    })
    if (!ok) return
    reused = true
  }
  if (promoted) {
    const promotedSummary: LibrarySkillSummary = {
      id: promoted.id,
      title: promoted.title,
      description: promoted.description,
      distribution: promoted.distribution,
      version: promoted.version,
      files: Object.keys(promoted.files ?? {}),
    }
    libraryRef.items = [...libraryRef.items.filter(item => item.id !== promoted.id), promotedSummary]
  } else {
    libraryRef.items = await api<LibrarySkillSummary[]>('GET', '/admin/api/skills').catch(() => libraryRef.items)
  }
  spec.skills = (spec.skills ?? []).filter(item => item !== skill)
  if (spec.skills.length === 0) delete spec.skills
  spec.skillLibrary = [...new Set([...(spec.skillLibrary ?? []), id])]
  redraw()
  toast(reused
    ? tf('已改用 Skill 库中的「{name}」，请保存场景包生效', { name: id })
    : tf('已将「{name}」转入 Skill 库并建立引用，请保存场景包生效', { name: id }))
}

export function formatPluginSpecVersion(plugin: { name?: string; spec?: string } | null | undefined): string {
  const name = typeof plugin?.name === 'string' ? plugin.name : ''
  const spec = typeof plugin?.spec === 'string' ? plugin.spec : ''
  if (name !== '' && spec.startsWith(name + '@')) {
    return spec.slice(name.length + 1)
  }
  if (/^git\+/i.test(spec)) {
    const hash = spec.split('#')[1]?.split('&')[0] ?? ''
    if (hash !== '') return 'git#' + hash.slice(0, 7)
  }
  return spec
}

export function pluginRegistryMismatchWarning(
  spec: ProfileSpec | null | undefined,
  marketData: MarketData | null | undefined,
): string[] {
  const effectiveRegistry = (spec?.plugins?.registry || marketData?.settings?.registry || '').trim()
  if (effectiveRegistry === '') return []
  const effectiveFallbacks = Array.isArray(spec?.plugins?.fallbackRegistries)
    ? spec.plugins.fallbackRegistries
    : marketData?.settings?.fallbackRegistries
  if (!Array.isArray(effectiveFallbacks) || effectiveFallbacks.length > 0) return []
  const hostedVersionsByName = new Map<string, Set<string>>()
  const addHostedVersion = (name: string, version: string) => {
    if (name === '' || version === '') return
    let set = hostedVersionsByName.get(name)
    if (set === undefined) {
      set = new Set<string>()
      hostedVersionsByName.set(name, set)
    }
    set.add(version)
  }
  for (const [name, versions] of Object.entries(marketData?.hostedVersions ?? {})) {
    if (!Array.isArray(versions)) continue
    for (const version of versions) {
      if (typeof version === 'string') addHostedVersion(name, version)
    }
  }
  const customRegistryNames = new Set<string>()
  for (const item of marketData?.plugins ?? []) {
    if (item?.status !== 'approved') continue
    if (item.version?.source?.type === 'hosted' && typeof item.version.version === 'string') {
      addHostedVersion(item.name, item.version.version)
    } else if (item.version?.source?.type === 'npm' && typeof item.version.source.registry === 'string' && item.version.source.registry.trim() !== '') {
      customRegistryNames.add(item.name)
    }
  }
  return (spec?.plugins?.required ?? [])
    .filter((plugin) => {
      if (/^git\+/i.test(plugin.spec) || /^https?:\/\//i.test(plugin.spec)) return false
      if (customRegistryNames.has(plugin.name)) return false
      const hostedSet = hostedVersionsByName.get(plugin.name)
      if (hostedSet !== undefined && hostedSet.size > 0) {
        const prefix = plugin.name + '@'
        const specVersion = plugin.spec.startsWith(prefix) ? plugin.spec.slice(prefix.length) : undefined
        return specVersion === undefined || !hostedSet.has(specVersion)
      }
      return true
    })
    .map(plugin => plugin.name)
}

function pluginPolicyLabel(policy: PluginInstallPolicy | undefined): string {
  if (policy === 'min') return t('最低版本必装（允许升级）')
  if (policy === 'seed') return t('首次预装（仅装一次，允许升级与卸载）')
  if (policy === 'manual') return t('工作台按需安装（不自动拉取）')
  return t('强制锁定版本')
}

function pluginPolicySelect(
  value: PluginInstallPolicy | undefined,
  onChange: (next: PluginInstallPolicy) => void,
  writable: boolean,
  label = t('分发策略'),
  className?: string,
): HTMLSelectElement {
  const el = select([
    ['exact', pluginPolicyLabel('exact')],
    ['min', pluginPolicyLabel('min')],
    ['seed', pluginPolicyLabel('seed')],
    ['manual', pluginPolicyLabel('manual')],
  ], value ?? 'exact', (next) => {
    if (isPluginInstallPolicy(next)) onChange(next)
  }, label, className)
  el.disabled = !writable
  return el
}

function extensionsTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  librarySkills: LibrarySkillSummary[] = [],
  libraryMcps: LibraryMcpSummary[] = [],
  marketData: MarketData | null = null,
  libraryKbSpaces: KnowledgeSpaceSummary[] = [],
): HTMLDivElement {
  const spec = draft.spec
  const libraryRef = { items: librarySkills }
  const mcpLibraryRef = { items: libraryMcps }
  const kbLibraryRef = { items: libraryKbSpaces }
  let defaultPolicy: PluginInstallPolicy = 'seed'
  const host = h('div')
  const redraw = () => { changed(); host.replaceChildren(...sections()) }
  const sections = (): HTMLElement[] => {
    const skillById = new Map<string, LibrarySkillSummary>(libraryRef.items.map(item => [item.id, item]))
    const kbById = new Map<string, KnowledgeSpaceSummary>(kbLibraryRef.items.map(item => [item.id, item]))
    const globalSkills = libraryRef.items.filter(item => item.distribution === 'everyone')
    const globalMcps = mcpLibraryRef.items.filter(item => item.distribution === 'everyone' && item.config?.enabled !== false)
    const unhostedWarnings = pluginRegistryMismatchWarning(spec, marketData)
    const mcpRows: McpTableRow[] = [
      ...(spec.mcpLibrary ?? []).map((name): McpTableRow => ({ library: true, name })),
      ...(spec.mcp ?? []).map((server): McpTableRow => ({ library: false, name: server.name, server })),
    ]
    return [
      // plugins
      panel({
        title: t('插件'),
        body: [
          h('div', { class: 'section-title' }, t('插件索引')),
          h('p', { class: 'section-desc' }, t('添加到员工「发现」页的额外插件索引；公司插件市场会自动置顶，无需重复填写')),
          chips(spec.plugins?.indexes ?? [], (url) => {
            if (!spec.plugins?.indexes) return
            spec.plugins.indexes = spec.plugins.indexes.filter(item => item !== url)
            redraw()
          }, writable),
          addRow('https://example.com/index.json', (url) => { spec.plugins ??= {}; spec.plugins.indexes = [...new Set([...(spec.plugins.indexes ?? []), url])]; redraw() }, writable,
            value => (/^https?:\/\/[^\s#]+$/.test(value) ? undefined : t('请填写以 http:// 或 https:// 开头的完整地址'))),
          h('div', { class: 'section-title split' }, t('场景包插件分发'), writable && button(t('从插件市场选择'), { kind: 'small', iconName: 'store', onclick: () => { void pickFromMarket(spec, redraw, defaultPolicy) } })),
          h('p', { class: 'section-desc' }, t('支持按插件设置分发策略：强制锁定版本、最低版本必装（允许员工升级）、首次预装（仅装一次，允许员工升级与卸载）或工作台按需安装')),
          unhostedWarnings.length > 0 && callout('warn', tf('当前配置了私有 npm 源且禁止回退公网；请确认私服已镜像以下非托管插件：{names}，否则客户端将报 404。建议在「插件市场」上传 .tgz 由服务端内置源托管。', { names: unhostedWarnings.join('、') })),
          table([
            { label: t('插件'), cell: plugin => h('span', { class: 'mono' }, plugin.name) },
            { label: t('版本'), cell: plugin => h('span', { class: 'mono' }, formatPluginSpecVersion(plugin)) },
            { label: t('分发策略'), cell: plugin => pluginPolicySelect(plugin.policy, (nextPolicy) => {
              if (nextPolicy === 'exact') delete plugin.policy
              else plugin.policy = nextPolicy
              redraw()
            }, writable, t('分发策略'), 'small') },
            { label: '', className: 'right', cell: plugin => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: tf('移除 {name}', { name: plugin.name }), onclick: () => {
              if (!spec.plugins?.required) return
              spec.plugins.required = spec.plugins.required.filter(item => item !== plugin)
              redraw()
            } }) },
          ], spec.plugins?.required ?? [], { emptyState: h('p', { class: 'faint' }, t('暂未配置场景包插件')) }),
          writable && field(t('新添加插件的默认策略'), pluginPolicySelect(defaultPolicy, (next) => { defaultPolicy = next }, writable, t('新添加插件的默认策略'))),
          addRow(t('例如：dsh-im@1.2.3'), (value) => {
            const at = value.lastIndexOf('@')
            const pkgName = value.slice(0, at)
            spec.plugins ??= {}
            const entry: RequiredPlugin = { name: pkgName, spec: value, ...(defaultPolicy !== 'exact' ? { policy: defaultPolicy } : {}) }
            spec.plugins.required = [...(spec.plugins.required ?? []).filter(item => item.name !== pkgName), entry]
            redraw()
          }, writable, value => (/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(-[\w.-]+)?$/i.test(value) ? undefined : t('请按「插件名@完整版本号」格式填写，例如 dsh-im@1.2.3（Git 仓库请在 JSON 中配置）'))),
          h('div', { class: 'section-title' }, t('禁止的插件')),
          h('p', { class: 'section-desc' }, t('已安装的将自动卸载，且禁止员工再次安装')),
          chips(spec.plugins?.blocked ?? [], (name) => {
            if (!spec.plugins?.blocked) return
            spec.plugins.blocked = spec.plugins.blocked.filter(item => item !== name)
            redraw()
          }, writable),
          addRow(t('插件名'), (name) => { spec.plugins ??= {}; spec.plugins.blocked = [...new Set([...(spec.plugins.blocked ?? []), name])]; redraw() }, writable),
          h('div', { class: 'section-title' }, t('npm 源')),
          h('p', { class: 'section-desc' }, t('留空则继承「插件市场 → 镜像与源设置」中的组织默认源')),
          h('input', { value: spec.plugins?.registry ?? '', disabled: !writable, placeholder: 'https://npm.example.com/', oninput: (event: Event) => {
            const target = event.target as HTMLInputElement
            spec.plugins ??= {}
            if (target.value === '') delete spec.plugins.registry; else spec.plugins.registry = target.value
            changed()
          } }),
          h('div', { class: 'section-title' }, t('备用镜像源')),
          h('p', { class: 'section-desc' }, t('主 npm 源不可用时按顺序尝试；如需继承组织设置请保持未覆盖')),
          h('label', { class: 'check' + (Array.isArray(spec.plugins?.fallbackRegistries) ? ' on' : '') },
            h('input', {
              type: 'checkbox',
              checked: Array.isArray(spec.plugins?.fallbackRegistries),
              disabled: !writable,
              onchange: (event: Event) => {
                const target = event.target as HTMLInputElement
                spec.plugins ??= {}
                if (target.checked) spec.plugins.fallbackRegistries ??= []
                else delete spec.plugins.fallbackRegistries
                if (Object.keys(spec.plugins).length === 0) delete spec.plugins
                redraw()
              },
            }),
            t('覆盖组织默认备用镜像（留空列表将严格禁止回退）')),
          Array.isArray(spec.plugins?.fallbackRegistries)
            ? [
                chips(spec.plugins.fallbackRegistries, (url) => {
                  if (!spec.plugins?.fallbackRegistries) return
                  spec.plugins.fallbackRegistries = spec.plugins.fallbackRegistries.filter(item => item !== url)
                  redraw()
                }, writable),
                addRow('https://registry.npmmirror.com/', (url) => {
                  spec.plugins ??= {}
                  spec.plugins.fallbackRegistries = [...new Set([...(spec.plugins.fallbackRegistries ?? []), url])]
                  redraw()
                }, writable, value => (/^https?:\/\/[^\s#]+$/.test(value) ? undefined : t('请填写以 http:// 或 https:// 开头的完整地址'))),
              ]
            : h('p', { class: 'faint' }, t('当前继承「插件市场 → 镜像与源设置」中的组织默认备用源')),
        ],
      }),
      // skills
      panel({
        title: 'Skill',
        description: t('随场景包自动下发至员工电脑，不会覆盖员工同名的个人 Skill'),
        actions: writable ? [
          button(t('从 Skill 库选择'), { kind: 'small', iconName: 'book', onclick: (event) => {
            const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
            void busy(btn, () => pickSkillFromLibrary(spec, libraryRef, redraw))
          } }),
          button(t('新建内嵌 Skill'), { kind: 'small', iconName: 'plus', onclick: () => {
            spec.skills ??= []
            let name = 'new-skill'
            for (let n = 2; spec.skills.some(skill => skill.name === name); n += 1) name = 'new-skill-' + String(n)
            spec.skills.push({ name, files: { 'SKILL.md': tf('---\nname: {name}\ndescription: 一句话说明什么时候用它\n---\n\n', { name }) } })
            redraw()
          } }),
        ] : [],
        body: [
          globalSkills.length > 0 && callout('info', h('span', {},
            tf('以下 {n} 个 Skill 已在 Skill 库中设为「全员下发」：', { n: globalSkills.length }),
            ...globalSkills.flatMap((item, index) => [index > 0 && '、', h('a', { href: '#/skills/' + encodeURIComponent(item.id) }, item.title)]),
            ' ',
            h('a', { href: '#/skills' }, t('前往 Skill 库调整')))),
          (spec.skillLibrary ?? []).length > 0 && table([
            { label: 'Skill', cell: id => h('div', {},
              h('a', { class: 'cell-title', href: '#/skills/' + encodeURIComponent(id) }, skillById.get(id)?.title ?? id),
              h('div', { class: 'cell-sub mono' }, id)) },
            { label: t('来源'), cell: id => {
              const libSkill = skillById.get(id)
              return badge(libSkill ? t('Skill 库 · v{n}').replace('{n}', String(libSkill.version)) : t('库中已删除'), libSkill ? 'plain' : 'warn')
            } },
            { label: '', className: 'right', cell: id => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: tf('移除 {name}', { name: id }), onclick: () => {
              if (!spec.skillLibrary) return
              spec.skillLibrary = spec.skillLibrary.filter(item => item !== id)
              if (spec.skillLibrary.length === 0) delete spec.skillLibrary
              redraw()
            } }) },
          ], spec.skillLibrary ?? []),
          ...(spec.skills ?? []).map(skill => {
            const skillFiles = skill.files ?? {}
            return h('div', { class: 'subsection' },
              h('div', { class: 'subsection-head' }, icon('book'),
                h('input', { value: skill.name, disabled: !writable, 'aria-label': t('Skill 名称'), class: 'mono', oninput: (event: Event) => { skill.name = (event.target as HTMLInputElement).value; changed() } }),
                Object.keys(skillFiles).length > 1 && h('span', { class: 'faint' }, tf('另含 {n} 个附带文件，可在「高级与历史 → JSON」中编辑', { n: Object.keys(skillFiles).length - 1 })),
                writable && button(t('转入 Skill 库'), { kind: 'small ghost', onclick: (event) => {
                  const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
                  void busy(btn, () => promoteInlineSkill(skill, spec, libraryRef, redraw))
                } }),
                writable && button(t('移除'), { kind: 'small ghost', onclick: () => {
                  spec.skills = (spec.skills ?? []).filter(item => item !== skill)
                  if (spec.skills.length === 0) delete spec.skills
                  redraw()
                } })),
              h('textarea', { class: 'skill', disabled: !writable, 'aria-label': tf('{name} 的 SKILL.md', { name: skill.name }), value: skillFiles['SKILL.md'] ?? '', oninput: (event: Event) => {
                skill.files ??= {}
                skill.files['SKILL.md'] = (event.target as HTMLTextAreaElement).value
                changed()
              } }))
          }),
          (spec.skillLibrary ?? []).length === 0 && (spec.skills ?? []).length === 0 && h('p', { class: 'muted' }, t('暂无场景包专属 Skill')),
        ],
      }),
      // mcp
      panel({
        title: 'MCP',
        description: t('随场景包自动同步到员工客户端；若与 MCP 库同名，以场景包配置为准'),
        actions: writable ? [
          button(t('从 MCP 库选择'), { kind: 'small', iconName: 'plug', onclick: (event) => {
            const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
            void busy(btn, () => pickMcpFromLibrary(spec, mcpLibraryRef, redraw))
          } }),
          button(t('粘贴 JSON'), { kind: 'small', iconName: 'copy', onclick: () => { void pasteMcpToProfile(spec, redraw) } }),
        ] : [],
        body: [
          globalMcps.length > 0 && callout('info', h('span', {},
            tf('以下 {n} 个 MCP 已在 MCP 库中设为「全员下发」：', { n: globalMcps.length }),
            ...globalMcps.flatMap((item, index) => [index > 0 && '、', item.title || item.id]),
            ' ',
            h('a', { href: '#/mcps' }, t('前往 MCP 库调整')))),
          table([
            { label: 'MCP', cell: row => h('span', { class: 'mono cell-title' }, row.name) },
            { label: t('协议'), cell: row => badge(row.library ? t('MCP 库') : row.server.transport === 'streamable-http' ? 'Streamable HTTP' : 'Stdio', 'plain') },
            { label: t('服务地址 / 命令'), className: 'wrap', cell: row => row.library
              ? h('a', { href: '#/mcps' }, t('同步自 MCP 库'))
              : h('span', { class: 'mono' }, row.server.transport === 'streamable-http' ? (row.server.url ?? '') : [row.server.command ?? '', ...(row.server.args ?? [])].join(' ')) },
            { label: '', className: 'right', cell: row => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: tf('移除 {name}', { name: row.name }), onclick: () => {
              if (row.library) {
                spec.mcpLibrary = (spec.mcpLibrary ?? []).filter(id => id !== row.name)
                if (spec.mcpLibrary.length === 0) delete spec.mcpLibrary
              } else {
                spec.mcp = (spec.mcp ?? []).filter(item => item !== row.server)
                if (spec.mcp.length === 0) delete spec.mcp
              }
              redraw()
            } }) },
          ], mcpRows, { emptyState: h('p', { class: 'faint' }, t('暂无场景包专属 MCP')) }),
        ].filter(Boolean),
      }),
      // knowledge library
      panel({
        title: t('知识库'),
        description: t('命中此场景包的成员自动获得对应知识空间的访问与自动同步权限'),
        actions: writable ? [
          button(t('从知识库选择'), { kind: 'small', iconName: 'folder', onclick: (event) => {
            const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
            void busy(btn, () => pickKnowledgeFromLibrary(spec, kbLibraryRef, redraw))
          } }),
        ] : [],
        body: [
          (spec.knowledgeLibrary ?? []).length > 0 && table([
            { label: t('知识空间 / 目录'), cell: entry => {
              const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
              const space = kbById.get(ref.spaceId)
              return h('div', {},
                h('a', { class: 'cell-title', href: '#/knowledge/' + encodeURIComponent(ref.spaceId) }, space?.name ?? ref.spaceId),
                h('div', { class: 'cell-sub mono' }, ref.pathPrefix ? `${space?.slug ?? ref.spaceId} / ${ref.pathPrefix}` : space?.slug ?? ref.spaceId))
            } },
            { label: t('状态'), cell: entry => {
              const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
              return badge(kbById.has(ref.spaceId) ? t('自动同步') : t('库中已归档或删除'), kbById.has(ref.spaceId) ? 'plain' : 'warn')
            } },
            { label: '', className: 'right', cell: entry => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: t('移除'), onclick: () => {
              const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
              spec.knowledgeLibrary = (spec.knowledgeLibrary ?? []).filter(item => {
                const current = typeof item === 'string' ? { spaceId: item, pathPrefix: '' } : item
                return current.spaceId !== ref.spaceId || (current.pathPrefix ?? '') !== (ref.pathPrefix ?? '')
              })
              if (spec.knowledgeLibrary.length === 0) delete spec.knowledgeLibrary
              redraw()
            } }) },
          ], spec.knowledgeLibrary ?? []),
          (spec.knowledgeLibrary ?? []).length === 0 && h('p', { class: 'muted' }, t('暂无场景包关联知识库')),
        ],
      }),
    ]
  }
  host.replaceChildren(...sections())
  return host
}

export function buildKnowledgeSelectionMap(entries: readonly KnowledgeLibraryEntry[] | null | undefined): Map<string, KnowledgeSelectionRef> {
  const chosen = new Map<string, KnowledgeSelectionRef>()
  for (const entry of entries ?? []) {
    const ref: KnowledgeSelectionRef = typeof entry === 'string'
      ? { spaceId: entry, pathPrefix: '' }
      : { spaceId: entry.spaceId, pathPrefix: entry.pathPrefix ?? '' }
    const key = ref.spaceId + '\0' + ref.pathPrefix.toLowerCase()
    chosen.set(key, ref)
  }
  return chosen
}

export function serializeKnowledgeSelectionMap(chosenMap: Map<string, KnowledgeSelectionRef>): KnowledgeLibraryEntry[] {
  return [...chosenMap.values()].map(({ spaceId, pathPrefix }) => (pathPrefix === '' ? spaceId : { spaceId, pathPrefix }))
}

async function pickKnowledgeFromLibrary(
  spec: ProfileSpec,
  kbLibraryRef: { items: KnowledgeSpaceSummary[] },
  redraw: () => void,
): Promise<void> {
  const allList = await api<KnowledgeSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=0&includeFolders=1')
  const list = allList.filter(item => item.spaceType !== 'project')
  const projectSpaces = allList.filter(item => item.spaceType === 'project')
  kbLibraryRef.items = allList
  const foldersBySpace = new Map<string, string[]>()
  const missingFolders: KnowledgeSpaceSummary[] = []
  for (const space of list) {
    if (Array.isArray(space.folders)) {
      foldersBySpace.set(space.id, ['', ...space.folders])
    } else {
      missingFolders.push(space)
    }
  }
  for (let i = 0; i < missingFolders.length; i += 4) {
    const batch = missingFolders.slice(i, i + 4)
    await Promise.all(batch.map(async (space) => {
      const docs = await api<KnowledgeDocumentSummary[]>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/documents').catch(() => [] as KnowledgeDocumentSummary[])
      const folders = new Set<string>([''])
      for (const doc of docs) {
        const parts = doc.relPath.split('/')
        for (let j = 1; j < parts.length; j += 1) folders.add(parts.slice(0, j).join('/'))
      }
      foldersBySpace.set(space.id, [...folders])
    }))
  }
  const chosen = buildKnowledgeSelectionMap(spec.knowledgeLibrary)
  const initialKeys = new Set<string>(chosen.keys())
  let query = ''
  const picked = await openDialog<boolean>({
    title: t('从知识库选择'),
    wide: true,
    isDirty: () => !sameMembers(new Set(chosen.keys()), initialKeys),
    build: (close) => {
      const listHost = h('div', { class: 'preset-picker-list' })
      const matchesQuery = (item: KnowledgeSpaceSummary, q: string) => q === ''
        || item.name.toLowerCase().includes(q)
        || item.slug.toLowerCase().includes(q)
        || (item.description ?? '').toLowerCase().includes(q)
      const drawList = () => {
        const q = query.trim().toLowerCase()
        const matched = list.filter(item => matchesQuery(item, q))
        const matchedProjects = projectSpaces.filter(item => matchesQuery(item, q))
        if (matched.length === 0 && matchedProjects.length === 0) {
          listHost.replaceChildren(h('p', { class: 'muted' }, t('没有匹配的知识空间')))
          return
        }
        const options = matched.flatMap(item => {
          const folders = new Set<string>(foldersBySpace.get(item.id) ?? [''])
          folders.add('')
          return [...folders].sort().map(pathPrefix => ({ item, pathPrefix }))
        })
        const deptCards = options.map(({ item, pathPrefix }) => {
          const key = item.id + '\0' + pathPrefix.toLowerCase()
          return h('label', { class: 'check' + (chosen.has(key) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: chosen.has(key), onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              if (target.checked) chosen.set(key, { spaceId: item.id, pathPrefix })
              else chosen.delete(key)
              target.closest('.check')?.classList.toggle('on', target.checked)
            } }),
            h('div', {},
              h('div', { class: 'check-title title-line' }, item.name, pathPrefix ? h('span', { class: 'mono' }, ' / ' + pathPrefix) : '', badge(item.syncPolicy === 'auto' ? t('自动同步') : t('员工自选'), 'plain')),
              item.description && h('div', { class: 'check-desc' }, item.description),
              h('div', { class: 'cell-sub mono' }, item.slug + ' / ' + tf('{n} 个文件', { n: item.fileCount }))))
        })
        const projectCards = matchedProjects.map(item =>
          h('div', { class: 'check disabled', 'aria-disabled': 'true' },
            h('input', { type: 'checkbox', disabled: true, checked: false, 'aria-label': item.name }),
            h('div', {},
              h('div', { class: 'check-title title-line' }, item.name, badge(t('项目空间'), 'accent plain'), badge(t('不可绑定'), 'plain')),
              h('div', { class: 'check-desc' }, t('项目空间仅通过成员池授权，不支持绑定到场景包')),
              h('div', { class: 'cell-sub mono' }, item.slug + ' / ' + tf('{n} 个文件', { n: item.fileCount })))))
        listHost.replaceChildren(h('div', { class: 'checks' }, [...deptCards, ...projectCards]))
      }
      drawList()
      return {
        body: allList.length === 0
          ? empty({ iconName: 'folder', title: t('暂无知识空间'), text: t('请先在知识库中创建空间，再在此按场景包关联下发'), action: h('a', { class: 'btn', href: '#/knowledge', onclick: () => { close() } }, t('前往知识库')) })
          : [
            list.length === 0 && projectSpaces.length > 0
              ? callout('info', t('当前仅有项目空间，项目空间仅通过成员池授权，不支持绑定到场景包；如需按场景包自动分发，请先在知识库中创建部门空间'))
              : h('p', { class: 'muted' }, t('勾选的知识空间将按引用随此场景包自动同步给命中成员（仅支持部门空间，项目空间已灰显且不可绑定）')),
            h('div', { class: 'preset-picker-bar' }, searchBox(t('搜索知识空间（名称、标识、简介）'), (value) => { query = value; drawList() })),
            listHost,
          ],
        actions: allList.length === 0
          ? []
          : [
              button(t('取消'), { onclick: () => { close() } }),
              button(t('确定'), { kind: 'primary', disabled: list.length === 0 && chosen.size === 0, onclick: () => { close(true) } }),
            ],
      }
    },
  })
  if (!picked) return
  const refs = serializeKnowledgeSelectionMap(chosen)
  if (refs.length > 0) spec.knowledgeLibrary = refs
  else delete spec.knowledgeLibrary
  redraw()
}

async function pickSkillFromLibrary(
  spec: ProfileSpec,
  libraryRef: { items: LibrarySkillSummary[] },
  redraw: () => void,
): Promise<void> {
  const list = await api<LibrarySkillSummary[]>('GET', '/admin/api/skills')
  libraryRef.items = list
  const inline = new Set<string>((spec.skills ?? []).map(item => item.name))
  const chosen = new Set<string>(spec.skillLibrary ?? [])
  const initial = new Set<string>(chosen)
  const distLabels: Record<string, string> = { profile: t('按场景包下发'), everyone: t('全员下发'), optional: t('员工自选') }
  let query = ''
  const picked = await openDialog<boolean>({
    title: t('从 Skill 库选择'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => {
      const listHost = h('div', { class: 'preset-picker-list' })
      const drawList = () => {
        const q = query.trim().toLowerCase()
        const matched = list.filter(item => q === ''
          || item.id.toLowerCase().includes(q)
          || item.title.toLowerCase().includes(q)
          || (item.description ?? '').toLowerCase().includes(q))
        if (matched.length === 0) {
          listHost.replaceChildren(h('p', { class: 'muted' }, t('没有匹配的 Skill')))
          return
        }
        listHost.replaceChildren(h('div', { class: 'checks' }, matched.map(item => h('label', { class: 'check' + (chosen.has(item.id) || inline.has(item.id) ? ' on' : '') },
          h('input', { type: 'checkbox', checked: chosen.has(item.id) || inline.has(item.id), disabled: inline.has(item.id), onchange: (event: Event) => {
            const target = event.target as HTMLInputElement
            if (target.checked) chosen.add(item.id); else chosen.delete(item.id)
            target.closest('.check')?.classList.toggle('on', target.checked)
          } }),
          h('div', {},
            h('div', { class: 'check-title title-line' }, item.title, badge(distLabels[item.distribution] ?? item.distribution, 'plain')),
            item.description && h('div', { class: 'check-desc' }, item.description),
            h('div', { class: 'cell-sub mono' }, item.id + ' / ' + tf('{n} 个文件', { n: item.files.length })))))))
      }
      drawList()
      return {
        body: list.length === 0
          ? empty({ iconName: 'book', title: t('Skill 库为空'), text: t('请先在 Skill 库中新建或导入 Skill，再在此按场景包下发'), action: h('a', { class: 'btn', href: '#/skills', onclick: () => { close() } }, t('前往 Skill 库')) })
          : [
            h('p', { class: 'muted' }, t('勾选的 Skill 将按引用随此场景包下发，在 Skill 库更新后自动同步')),
            h('div', { class: 'preset-picker-bar' }, searchBox(t('搜索 Skill 库（名称、ID、简介）'), (value) => { query = value; drawList() })),
            listHost,
          ],
        actions: list.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('确定'), { kind: 'primary', onclick: () => { close(true) } })],
      }
    },
  })
  if (!picked) return
  if (chosen.size > 0) spec.skillLibrary = [...chosen]
  else delete spec.skillLibrary
  redraw()
}

async function pickMcpFromLibrary(
  spec: ProfileSpec,
  mcpLibraryRef: { items: LibraryMcpSummary[] },
  redraw: () => void,
): Promise<void> {
  const list = await api<LibraryMcpSummary[]>('GET', '/admin/api/mcps')
  mcpLibraryRef.items = list
  const inline = new Set<string>((spec.mcp ?? []).map(item => item.name))
  const chosen = new Set<string>(spec.mcpLibrary ?? [])
  const initial = new Set<string>(chosen)
  const distLabels: Record<string, string> = { profile: t('按场景包下发'), everyone: t('全员下发'), optional: t('员工自选') }
  const picked = await openDialog<boolean>({
    title: t('从 MCP 库选择'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => ({
      body: list.length === 0
        ? empty({ iconName: 'plug', title: t('MCP 库为空'), text: t('请先在 MCP 库中添加服务，或直接粘贴 mcpServers JSON'), action: h('a', { class: 'btn', href: '#/mcps', onclick: () => { close() } }, t('前往 MCP 库')) })
        : [
          h('p', { class: 'muted' }, t('勾选的 MCP 服务将随此场景包自动同步到对应成员的客户端')),
          h('div', { class: 'checks' }, list.map(item => h('label', { class: 'check' + (chosen.has(item.id) || inline.has(item.id) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: chosen.has(item.id) || inline.has(item.id), disabled: inline.has(item.id), onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              if (target.checked) chosen.add(item.id); else chosen.delete(item.id)
              target.closest('.check')?.classList.toggle('on', target.checked)
            } }),
            h('div', {},
              h('div', { class: 'check-title title-line' },
                item.title,
                badge(distLabels[item.distribution] ?? item.distribution, 'plain'),
                item.config.enabled === false && badge(t('已停用'), 'warn')),
              h('div', { class: 'check-desc mono' }, item.id + ' / ' + item.config.transport))))),
        ],
      actions: list.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('确定'), { kind: 'primary', onclick: () => { close(true) } })],
    }),
  })
  if (!picked) return
  if (chosen.size > 0) spec.mcpLibrary = [...chosen]
  else delete spec.mcpLibrary
  redraw()
}

function pasteMcpToProfile(spec: ProfileSpec, redraw: () => void): Promise<boolean | undefined> {
  const input = h('textarea', { class: 'paste-area', rows: 6, placeholder: '{\n  "mcpServers": {\n    "context7": { "url": "https://mcp.context7.com/mcp" }\n  }\n}' })
  const error = h('div', { class: 'error' })
  return openDialog<boolean>({
    title: t('粘贴 MCP JSON 到场景包'),
    wide: true,
    isDirty: () => input.value.trim() !== '',
    build: (close) => {
      const apply = button(t('添加到场景包'), { kind: 'primary', onclick: () => {
        const result = parseMcpJsonDetailed(input.value)
        if (!result.ok) {
          error.textContent = mcpJsonErrorText(result)
          return
        }
        const byName = new Map<string, ManagedMcpServer>((spec.mcp ?? []).map(item => [item.name, item]))
        for (const entry of result.entries) byName.set(entry.name, entry.config)
        spec.mcp = [...byName.values()]
        close(true)
        redraw()
        toast(result.unsupported.length > 0
          ? tf('已添加 {n} 个 MCP 服务，并跳过不支持的传输方式，保存场景包后生效', { n: result.entries.length })
          : tf('已添加 {n} 个 MCP 服务，保存场景包后生效', { n: result.entries.length }))
      } })
      return { body: [field(t('MCP 配置 JSON'), input, t('兼容标准 mcpServers 格式'), error)], actions: [button(t('取消'), { onclick: () => { close() } }), apply] }
    },
  })
}

function tryParseUrl(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch (_invalidUrl) {
    // Non-URL input is validated separately by the server.
    return null
  }
}

function advancedTab(
  ctx: ProfilePageContext,
  profile: ProfileDetailRecord,
  users: readonly ConsoleUserRecord[],
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  openJson = false,
): HTMLDivElement {
  const graceError = h('div', { class: 'error', role: 'alert' })
  const graceInput = h('input', {
    type: 'number', min: '0', max: '365', step: '1',
    value: draft.spec.offline?.graceDays ?? '', placeholder: '7', disabled: !writable,
    oninput: (event: Event) => {
      const target = event.target as HTMLInputElement
      const current = draft.spec
      const raw = target.value.trim()
      if (raw === '') {
        delete current.offline
        setFieldError(graceInput, graceError, '')
        changed()
        return
      }
      const n = Number(raw)
      if (!Number.isInteger(n) || n < 0 || n > 365) {
        setFieldError(graceInput, graceError, t('请输入 0–365 之间的整数'))
        return
      }
      setFieldError(graceInput, graceError, '')
      current.offline = { graceDays: n }
      changed()
    },
  })
  const agentRuntimePanel = () => {
    const ar = draft.spec.agentRuntime ?? {}
    const pkgSetters: Partial<Record<AgentRuntimePlatform, (sha: string, url: string) => void>> = {}
    const pkgField = (platformKey: AgentRuntimePlatform, label: string) => {
      const existing = ar.packages?.[platformKey]
      const shaError = h('div', { class: 'error', role: 'alert' })
      const urlError = h('div', { class: 'error', role: 'alert' })
      const shaInput = h('input', {
        class: 'mono',
        value: existing?.sha256 ?? '',
        disabled: !writable,
        placeholder: t('64 位十六进制 SHA-256（留空则使用客户端内置包）'),
      })
      const urlInput = h('input', {
        class: 'mono',
        value: existing?.url ?? '',
        disabled: !writable,
        placeholder: t('可选，例如 https://intranet.example.com/runtime.zip'),
      })
      const syncPackage = () => {
        const sha = shaInput.value.trim().toLowerCase()
        const url = urlInput.value.trim()
        setFieldError(shaInput, shaError, '')
        setFieldError(urlInput, urlError, '')
        if (sha === '' && url === '') {
          if (draft.spec.agentRuntime?.packages) {
            Reflect.deleteProperty(draft.spec.agentRuntime.packages, platformKey)
            if (Object.keys(draft.spec.agentRuntime.packages).length === 0) delete draft.spec.agentRuntime.packages
            if (Object.keys(draft.spec.agentRuntime).length === 0) delete draft.spec.agentRuntime
          }
          changed()
          return
        }
        if (!/^[0-9a-f]{64}$/.test(sha)) {
          setFieldError(shaInput, shaError, t('SHA-256 必须是 64 位十六进制字符'))
        }
        if (url !== '' && !/^https?:\/\/[^\s#]+$/i.test(url)) {
          setFieldError(urlInput, urlError, t('请填写以 http:// 或 https:// 开头的完整地址'))
        }
        draft.spec.agentRuntime ??= {}
        draft.spec.agentRuntime.packages ??= {}
        draft.spec.agentRuntime.packages[platformKey] = { sha256: sha, ...(url !== '' ? { url } : {}) }
        changed()
      }
      shaInput.addEventListener('input', syncPackage)
      urlInput.addEventListener('input', syncPackage)
      pkgSetters[platformKey] = (sha, url) => {
        shaInput.value = sha
        urlInput.value = url
        syncPackage()
      }
      return h('div', { class: 'subsection' },
        h('div', { class: 'section-title' }, label),
        h('div', { class: 'field-row' },
          field('SHA-256', shaInput, t('固定运行时包 zip 的校验哈希；固定哈希后即使没有官方发布签名也可导入企业自建包'), shaError),
          field(t('内网下载地址（可选）'), urlInput, t('客户端本地无匹配包时从该地址下载，支持 HTTP/HTTPS'), urlError),
        ),
      )
    }

    const hostedHost = h('div', {}, skeletonList(2))
    const formatMb = (bytes: number) => (Number(bytes) / (1024 * 1024)).toFixed(1) + ' MB'
    const refreshHosted = async () => {
      try {
        const res = await api<RuntimePacksResponse | null>('GET', '/admin/api/runtime-packs', undefined, ctx.signal ? { signal: ctx.signal } : undefined)
        if (ctx.signal?.aborted) return
        const list = res?.packages ?? []
        if (list.length === 0) {
          hostedHost.replaceChildren(h('div', { class: 'help' }, t('暂无已上传的运行时包；可前往「设备与分发 → 客户端与运行时」上传官方或企业构建的运行时 zip 后在此一键填入')))
          return
        }
        const rendered = table([
          { label: t('平台与版本'), cell: p => h('div', {},
            h('div', { class: 'cell-title' }, `${p.platform} · ${p.runtimeVersion}`),
            h('div', { class: 'cell-sub' }, `Python ${p.pythonVersion} · ${formatMb(p.sizeBytes)}`)) },
          { label: t('来源与校验'), cell: p => h('div', {},
            badge(p.signed ? t('官方签名') : t('企业自建（需固定哈希）'), p.signed ? 'ok' : 'plain'),
            !p.filePresent && ' ',
            !p.filePresent && badge(t('文件缺失'), 'bad'),
            h('div', { class: 'cell-sub mono', 'data-tooltip': p.sha256 }, p.sha256.slice(0, 12) + '…')) },
          { label: '', className: 'right', cell: p => {
            const fillBtn = writable ? button(t('填入当前策略'), {
              kind: 'small',
              disabled: !p.filePresent,
              onclick: () => {
                pkgSetters[p.platform]?.(p.sha256, p.downloadUrl)
                toast(t('已填入策略草稿，保存后下发给设备'))
              },
            }) : null
            return h('div', { class: 'row-actions' }, fillBtn)
          } },
        ], list)
        if (rendered instanceof Node) hostedHost.replaceChildren(rendered)
      } catch (err) {
        if (ctx.signal?.aborted || isAbortError(err)) return
        hostedHost.replaceChildren(h('div', { class: 'error', role: 'alert' }, errorMessage(err)))
      }
    }
    void refreshHosted()

    const pythonRuntimeSelect = select(
      [
        ['', t('跟随默认（自动：本机优先，缺少时使用内置运行时）')],
        ['local-first', t('自动（优先使用本机 Python 3.10+，缺少时自动使用内置运行时）')],
        ['bundled', t('强制使用内置运行时（环境一致，不回退本机 Python）')],
      ],
      ar.python ?? '',
      (value) => {
        if (value === '') {
          if (draft.spec.agentRuntime) {
            delete draft.spec.agentRuntime.python
            if (Object.keys(draft.spec.agentRuntime).length === 0) delete draft.spec.agentRuntime
          }
        } else if (isAgentRuntimePythonMode(value)) {
          draft.spec.agentRuntime ??= {}
          draft.spec.agentRuntime.python = value
        }
        changed()
      },
      t('Python 运行时策略'),
    )
    pythonRuntimeSelect.disabled = !writable

    return panel({
      title: t('运行环境'),
      description: t('控制员工电脑运行 Python 脚本和处理 Word、Excel、PPT、PDF 办公文档时的环境来源；默认优先使用本机 Python 3.10+，未安装时自动使用内置环境'),
      body: [
        field(
          t('Python 运行时策略'),
          pythonRuntimeSelect,
          t('若场景包同时禁用了 bash / pwsh 等命令行工具，Python 脚本将无法执行'),
        ),
        pkgField('win-x64', 'Windows x64'),
        pkgField('mac-arm64', 'macOS Apple Silicon (arm64)'),
        pkgField('mac-x64', 'macOS Intel (x64)'),
        pkgField('linux-x64', 'Linux x64'),
        h('div', { class: 'subsection' },
          h('div', { class: 'toolbar' },
            h('div', { class: 'section-title' }, t('从已托管运行时包选用')),
            h('span', { class: 'spacer' }),
            h('a', { class: 'btn small ghost', href: '#/updates?view=runtime' }, t('管理全局运行时包')),
          ),
          hostedHost,
        ),
      ],
    })
  }
  const autoCheckSelect = select([['', t('跟随组织 / 客户端默认')], ['on', t('开启')], ['off', t('关闭')]], draft.spec.updates?.autoCheck === undefined ? '' : draft.spec.updates.autoCheck ? 'on' : 'off', (value) => {
    const current = draft.spec
    current.updates ??= {}
    if (value === '') delete current.updates.autoCheck; else current.updates.autoCheck = value === 'on'
    if (Object.keys(current.updates).length === 0) delete current.updates
    changed()
  }, t('自动检查更新'))
  autoCheckSelect.disabled = !writable
  const forceSelect = select([['', t('跟随组织默认')], ['on', t('开启')], ['off', t('关闭')]], draft.spec.updates?.force === undefined ? '' : draft.spec.updates.force ? 'on' : 'off', (value) => {
    const current = draft.spec
    current.updates ??= {}
    if (value === '') delete current.updates.force; else current.updates.force = value === 'on'
    if (Object.keys(current.updates).length === 0) delete current.updates
    changed()
  }, t('强制升级'))
  forceSelect.disabled = !writable
  const feedUrlNotice = h('div')
  const updateFeedUrlNotice = (raw: string) => {
    let insecureNonLoopback = false
    const trimmed = raw.trim()
    if (trimmed !== '') {
      const parsed = tryParseUrl(trimmed)
      if (parsed !== null) {
        const host = parsed.hostname.toLowerCase()
        const isLoopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1'
          || (() => {
            const parts = host.split('.')
            return parts.length === 4 && Number(parts[0]) === 127 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)
          })()
        insecureNonLoopback = parsed.protocol === 'http:' && !isLoopback
      }
    }
    feedUrlNotice.replaceChildren(...(insecureNonLoopback
      ? [callout('warn', t('非托管第三方更新源须使用 https://；明文 HTTP 仅支持与管理服务端同源且带组织签名的托管清单'))]
      : []))
  }
  updateFeedUrlNotice(draft.spec.updates?.feedUrl ?? '')
  return h('div', {},
    panel({
      title: t('客户端更新与离线策略'),
      description: t('留空时继承「设备与接入 → 客户端更新」中的组织全局升级策略；仅在需要为特定部门覆盖更新源或灰度强制升级时填写'),
      actions: [h('a', { class: 'btn small ghost', href: '#/updates' }, t('前往组织更新设置'))],
      body: [
        h('div', { class: 'field-row' },
          field(t('客户端更新源'), h('input', { value: draft.spec.updates?.feedUrl ?? '', disabled: !writable, placeholder: t('留空则继承组织设置'), oninput: (event: Event) => {
            const target = event.target as HTMLInputElement
            const current = draft.spec
            current.updates ??= {}
            if (target.value === '') delete current.updates.feedUrl; else current.updates.feedUrl = target.value
            if (Object.keys(current.updates).length === 0) delete current.updates
            updateFeedUrlNotice(target.value)
            changed()
          } }), t('内网更新镜像的 dsmatrix-latest.json 地址')),
          field(t('自动检查更新'), autoCheckSelect, t('关闭后客户端不再自动提示更新，由 IT 统一升级')),
          field(t('离线宽限（天）'), graceInput, t('无法连接服务端时，允许继续使用本地缓存配置的天数'), graceError)),
        feedUrlNotice,
        h('div', { class: 'field-row' },
          field(t('强制升级'), forceSelect, t('开启后，低于目标版本的客户端必须升级后才能继续使用')),
          field(t('最低要求版本（可选）'), h('input', { value: draft.spec.updates?.minVersion ?? '', disabled: !writable, placeholder: t('例如：0.11.0（留空跟随组织或更新源）'), oninput: (event: Event) => {
            const target = event.target as HTMLInputElement
            const current = draft.spec
            current.updates ??= {}
            const cleaned = target.value.trim().replace(/^v/i, '')
            if (cleaned === '') delete current.updates.minVersion; else current.updates.minVersion = cleaned
            if (Object.keys(current.updates).length === 0) delete current.updates
            changed()
          } }), t('配合强制升级使用，仅对低于该版本的设备强制要求更新'))),
      ],
    }),
    agentRuntimePanel(),
    historyTab(ctx, profile, users),
    panel({
      title: 'JSON',
      body: h('details', { class: 'details-box', open: openJson ? true : null },
        h('summary', {}, t('展开编辑原始 JSON')),
        jsonTab(draft, changed, writable, ctx.signal)),
    }),
  )
}

/** The install target the client runs for an approved market version. */
export function installSpec(plugin: Pick<ApprovedMarketPlugin, 'name' | 'version'>): string {
  const source = plugin.version.source
  if (source.type === 'npm' || source.type === 'hosted') return plugin.name + '@' + plugin.version.version
  const repository = source.url.replace(/\/+$/, '').replace(/\.git$/i, '')
  return 'git+' + repository + '.git#' + source.commit + (source.path ? '&path:/' + source.path : '')
}

/** Same members, order aside — for the dirty check on checkbox pickers. */
function sameMembers(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every(value => b.has(value))
}

export function mergeMarketPluginSelection(
  existingRequired: readonly RequiredPlugin[] | undefined,
  approved: readonly ApprovedMarketPlugin[],
  chosen: Set<string>,
  selectedPolicy: PluginInstallPolicy = 'exact',
): RequiredPlugin[] {
  const fromMarket = new Set<string>(approved.map(plugin => plugin.name))
  const existingByName = new Map<string, RequiredPlugin>((existingRequired ?? []).map(plugin => [plugin.name, plugin]))
  // Required plugins that are not in the market stay as they are.
  const kept = (existingRequired ?? []).filter(plugin => !fromMarket.has(plugin.name) || chosen.has(plugin.name))
  const byName = new Map<string, RequiredPlugin>(kept.map(plugin => [plugin.name, plugin]))
  for (const plugin of approved) {
    if (!chosen.has(plugin.name)) continue
    const existing = existingByName.get(plugin.name)
    const nextPolicy = existing !== undefined
      ? existing.policy
      : (selectedPolicy === 'exact' ? undefined : selectedPolicy)
    byName.set(plugin.name, {
      name: plugin.name,
      spec: installSpec(plugin),
      ...(nextPolicy !== undefined ? { policy: nextPolicy } : {}),
    })
  }
  return [...byName.values()]
}

async function pickFromMarket(
  spec: ProfileSpec,
  redraw: () => void,
  defaultPolicy: PluginInstallPolicy = 'exact',
): Promise<void> {
  const market = await api<MarketData>('GET', '/admin/api/market')
  const approved: ApprovedMarketPlugin[] = (market.plugins ?? []).filter(
    (plugin): plugin is ApprovedMarketPlugin => plugin.status === 'approved' && Boolean(plugin.version),
  )
  const existingByName = new Map<string, RequiredPlugin>((spec.plugins?.required ?? []).map(plugin => [plugin.name, plugin]))
  const chosen = new Set<string>(existingByName.keys())
  const initial = new Set<string>(chosen)
  let selectedPolicy: PluginInstallPolicy = defaultPolicy
  const picked = await openDialog<boolean>({
    title: t('从插件市场选择插件'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => ({
      body: approved.length === 0
        ? empty({ iconName: 'store', title: t('插件市场暂无上架插件'), text: t('请先在插件市场审核并上架插件'), action: h('a', { class: 'btn', href: '#/market', onclick: () => { close() } }, t('前往插件市场')) })
        : [
          h('p', { class: 'muted' }, t('新勾选的插件将按下方所选分发策略下发给对应成员；已有条目保留原策略，可在表格中单独调整')),
          field(t('新添加插件的默认策略'), pluginPolicySelect(selectedPolicy, (next) => { selectedPolicy = next }, true, t('新添加插件的默认策略'))),
          h('div', { class: 'checks' }, approved.map(plugin => h('label', { class: 'check' + (chosen.has(plugin.name) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: chosen.has(plugin.name), onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              if (target.checked) chosen.add(plugin.name); else chosen.delete(plugin.name)
              target.closest('.check')?.classList.toggle('on', target.checked)
            } }),
            h('div', {}, h('div', { class: 'check-title' }, loc(plugin.title) || plugin.name), h('div', { class: 'check-desc mono' }, plugin.name + ' ' + plugin.version.version))))),
        ],
      actions: approved.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('确定应用'), { kind: 'primary', onclick: () => { close(true) } })],
    }),
  })
  if (!picked) return
  spec.plugins ??= {}
  spec.plugins.required = mergeMarketPluginSelection(spec.plugins.required, approved, chosen, selectedPolicy)
  if (spec.plugins.required.length === 0) delete spec.plugins.required
  if (Object.keys(spec.plugins).length === 0) delete spec.plugins
  redraw()
}

function catalogProviderNames(catalog: ModelCatalogData): Map<string, string> {
  return new Map<string, string>(catalog.upstreams.map(upstream => [upstream.id, upstream.builtin ? t('默认服务商') : upstream.name]))
}

/** Same display names from different upstreams must be distinguishable in the Agent's picker. */
function profileCatalogModel(catalog: ModelCatalogData, model: ProfileCatalogModel): ProfileCatalogModel {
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

function catalogModelChoices(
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

function replaceRouteModels(spec: ProfileSpec, key: string, models: ModelEntry[]): void {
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

// ---------- assign tab ----------

function assignTab(
  ctx: ProfilePageContext,
  profile: ProfileDetailRecord,
  mine: readonly BindingRecord[],
  departments: readonly DepartmentRecord[],
  users: readonly ConsoleUserRecord[],
  serviceAccountIds: ReadonlySet<string>,
  devices: readonly ConsoleDeviceRecord[],
  reach: Set<string>,
): HTMLDivElement {
  const writable = ctx.canWrite() && !profile.archived_at
  const activeUsers = users.filter(user => user.status === 'active')
  const scoped = devices.filter(device => device.status === 'active' && device.user_id !== undefined && reach.has(device.user_id))
  const renderTarget = (binding: BindingRecord): Child => {
    const label = targetLabel(binding, departments, users)
    if (binding.target_type === 'department') return h('a', { href: '#/members?department=' + encodeURIComponent(binding.target_id ?? '') }, label)
    if (binding.target_type === 'user') {
      const targetId = binding.target_id ?? ''
      if (serviceAccountIds.has(targetId)) return h('a', { href: '#/service-accounts' }, label)
      return h('a', { href: '#/members/' + encodeURIComponent(targetId) }, label)
    }
    return label
  }
  const rawRevision = ctx.me.organization?.revision
  const revision: number | string = typeof rawRevision === 'number' || typeof rawRevision === 'string' ? rawRevision : 0
  return h('div', {},
    activeUsers.length === 0 && callout('info', h('span', {}, t('当前尚无在职成员，需先'), ' ', h('a', { href: '#/members' }, t('添加成员或接入企业通讯录')), t('后配置才会下发'))),
    panel({
      title: t('分配范围'),
      description: t('下级部门将自动继承上级部门的场景包'),
      actions: writable ? [button(mine.length > 0 ? t('编辑分配') : t('添加分配'), { kind: 'primary small', iconName: 'plus', onclick: () => { void assignDialog(ctx, profile, departments, users, mine) } })] : [],
      flush: true,
      body: table([
        { label: t('对象'), cell: binding => h('div', { class: 'title-line' }, icon(binding.target_type === 'tenant' ? 'overview' : binding.target_type === 'department' ? 'tree' : 'user'), renderTarget(binding)) },
        { label: t('类型'), cell: binding => ({ tenant: t('全员'), department: t('部门'), user: t('个人') })[binding.target_type] },
        { label: '', className: 'right', cell: binding => writable && button(t('移除'), { kind: 'small ghost', onclick: (event) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void (async () => {
            const target = targetLabel(binding, departments, users)
            if (!await confirmAction({
              title: tf('移除「{target}」的分配？', { target }),
              text: tf('移除后，「{target}」将不再收到场景包「{profile}」，在线设备将自动移除对应配置', { target, profile: profile.name }),
              confirmLabel: t('移除'),
            })) return
            await busy(btn, async () => {
              await api('DELETE', '/admin/api/bindings/' + binding.id)
              toast(t('已取消分配'))
              await ctx.refresh()
            })
          })()
        } }) },
      ], mine, { emptyState: empty({ iconName: 'layers', title: t('暂未分配'), text: t('分配给全员、部门或个人后生效') }) }),
    }),
    panel({
      title: t('生效情况'),
      description: tf('已覆盖 {n} 位在职成员名下的设备', { n: reach.size }),
      actions: reach.size > 0 && scoped.length === 0 ? [h('a', { class: 'btn small ghost', href: '#/distribution' }, t('邀请员工接入'))] : [],
      flush: true,
      body: rolloutPanel(scoped, revision, { compact: true }),
    }),
  )
}

function assignDialog(
  ctx: ProfilePageContext,
  profile: Pick<ProfileRecord, 'id' | 'name'>,
  departments: readonly DepartmentRecord[],
  users: readonly ConsoleUserRecord[],
  existingBindings: readonly BindingRecord[] = [],
): Promise<boolean | undefined> {
  const activeUsers = users.filter(user => user.status === 'active')
  const userById = new Map<string, ConsoleUserRecord>(users.map(user => [user.id, user]))
  const deptById = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))

  const initialItems: TargetRef[] = existingBindings.map(binding => ({
    type: binding.target_type,
    id: binding.target_type === 'tenant' ? '' : (binding.target_id ?? ''),
  }))
  const initialKeys = new Set<string>(initialItems.map(targetKey))

  const extraSelected: ExtraSelectedTarget[] = []
  for (const binding of existingBindings) {
    const targetId = binding.target_id ?? ''
    if (binding.target_type === 'department' && !deptById.has(targetId)) {
      extraSelected.push({ type: 'department', id: targetId, label: t('已删除的部门'), sublabel: targetId, badge: t('已删除') })
    } else if (binding.target_type === 'user') {
      const user = userById.get(targetId)
      if (!user) {
        extraSelected.push({ type: 'user', id: targetId, label: t('已删除的成员'), sublabel: targetId, badge: t('已删除') })
      } else if (user.status !== 'active') {
        extraSelected.push({ type: 'user', id: user.id, label: user.name, sublabel: user.email ?? t('成员'), badge: t('已停用') })
      }
    }
  }

  let selectedItems: TargetRef[] = [...initialItems]
  const dirty = () => !sameMembers(new Set(selectedItems.map(targetKey)), initialKeys)

  return openDialog<boolean>({
    title: tf('分配「{name}」', { name: profile.name }),
    wide: true,
    isDirty: dirty,
    build: (close) => {
      const save = button(existingBindings.length === 0 ? t('分配') : t('保存分配'), {
        kind: 'primary',
        disabled: true,
        onclick: () => {
          void busy(save, async () => {
            await api('PUT', '/admin/api/bindings', {
              profileId: profile.id, targets: selectedItems.map(({ type, id }) => ({ type, id })), baseIds: existingBindings.map(binding => binding.id),
            })
            toast(existingBindings.length === 0 ? t('已分配，在线设备将自动同步') : t('已更新分配，在线设备将自动同步'))
            close(true)
            await ctx.refresh()
          })
        },
      })
      const updateSave = () => {
        save.disabled = !dirty() || (existingBindings.length === 0 && selectedItems.length === 0)
      }
      const picker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsers,
        mode: 'multi',
        allowTenant: true,
        allowDepartment: true,
        allowUser: true,
        showSelectedPane: true,
        showInheritance: true,
        selected: selectedItems,
        extraSelected,
        onChange: (items) => {
          selectedItems = items
          updateSave()
        },
      })
      updateSave()
      return {
        body: [
          h('p', { class: 'muted' }, t('选择此场景包的生效对象；下级部门将自动继承上级部门的分配')),
          picker.element,
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          save,
        ],
      }
    },
  })
}

// ---------- history tab ----------

function historyTab(
  ctx: ProfilePageContext,
  profile: ProfileDetailRecord,
  users: readonly ConsoleUserRecord[],
): HTMLElement {
  const writable = ctx.canWrite() && !profile.archived_at
  const names = new Map<string, string>(users.map(user => [user.id, user.name]))
  const versions = profile.versions
  return panel({
    title: t('版本历史'),
    description: t('每次保存都会生成新版本；回滚会基于所选历史版本创建新版本'),
    flush: true,
    body: table([
      { label: t('版本'), cell: version => h('div', { class: 'title-line' }, h('span', { class: 'num cell-title' }, 'v' + String(version.version)), version.version === profile.current_version && badge(t('当前'), 'ok')) },
      { label: t('说明'), className: 'wrap', cell: version => formatVersionNote(version.note) || h('span', { class: 'faint' }, '—') },
      { label: t('保存人'), cell: version => (version.created_by === 'bootstrap' ? t('初始管理员') : (version.created_by ? names.get(version.created_by) ?? version.created_by : '—')) },
      { label: t('时间'), cell: version => timeCell(version.created_at) },
      { label: '', className: 'right', cell: version => h('div', { class: 'row-actions' },
        button(t('对比'), { kind: 'small', onclick: () => { void compareDialog(versions, version) } }),
        writable && version.version !== profile.current_version && button(t('回滚到此版本'), { kind: 'small', onclick: (event) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void (async () => {
            const nextVersion = profile.current_version + 1
            if (!await confirmAction({
              title: tf('回滚至 v{n}？', { n: version.version }),
              text: tf('将基于 v{from} 的内容保存为新版本 v{to}，在线设备将自动同步', { from: version.version, to: nextVersion }),
              confirmLabel: t('回滚'),
            })) return
            await busy(btn, async () => {
              await api('POST', '/admin/api/profiles/' + profile.id + '/rollback', { version: version.version })
              toast(tf('已回滚至 v{from}（生成 v{to}）', { from: version.version, to: nextVersion }))
              await ctx.refresh()
            })
          })()
        } })) },
    ], versions),
  })
}

function compareDialog(versions: readonly ProfileVersionRecord[], version: ProfileVersionRecord): Promise<undefined> {
  const index = versions.indexOf(version)
  const previous = versions[index + 1]
  return openDialog<undefined>({
    title: previous ? tf('v{from} 到 v{to} 的变化', { from: previous.version, to: version.version }) : tf('v{n}（第一个版本）', { n: version.version }),
    drawer: true,
    wide: true,
    build: (close) => ({
      body: lineDiff(stableJson(previous?.spec ?? {}), stableJson(version.spec)),
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}

// ---------- json tab ----------

const MAX_JSON_EDITOR_CHARS = 2 * 1024 * 1024

function jsonTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  signal: AbortSignal | undefined,
): HTMLDivElement {
  const editor = h('textarea', { class: 'code', spellcheck: 'false', disabled: !writable, 'aria-label': t('场景包 JSON') })
  editor.value = JSON.stringify(draft.spec, null, 2)
  const status = h('div', { class: 'help' }, t('模型与工具权限请在对应页签中编辑；此处可用于调整其余高级字段'))
  let timer: ReturnType<typeof setTimeout> | null = null
  if (signal) {
    signal.addEventListener('abort', () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }, { once: true })
  }
  editor.addEventListener('input', () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (!editor.isConnected || signal?.aborted) return
      if (editor.value.length > MAX_JSON_EDITOR_CHARS) {
        status.className = 'error'
        status.textContent = t('JSON 文本超过 2 MB 上限，无法实时解析')
        return
      }
      try {
        const next: unknown = JSON.parse(editor.value)
        if (next === null || typeof next !== 'object' || Array.isArray(next)) throw new Error(t('JSON 顶层必须是对象'))
        const nextSpec = next as ProfileSpec
        if (stableJson(nextSpec.models) !== stableJson(draft.spec.models) || stableJson(nextSpec.tools) !== stableJson(draft.spec.tools)) {
          status.className = 'error'
          status.textContent = t('请在「模型」或「工具权限」页签中修改对应配置')
          return
        }
        draft.spec = nextSpec
        status.className = 'help'
        status.textContent = t('JSON 格式有效')
        changed()
      } catch (error) {
        status.className = 'error'
        status.textContent = tf('JSON 格式错误：{message}', { message: errorMessage(error) })
      }
    }, 200)
  })
  return h('div', { class: 'field' }, editor, status)
}
