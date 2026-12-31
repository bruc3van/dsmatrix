import { t, tf } from '../i18n.ts'
import { badge, h } from '../ui.ts'
import type {
  AgentRuntimePythonMode,
  PluginInstallPolicy,
  ProtocolSecurityProfileTier,
  ProtocolToolCapability,
} from '@dsmatrix/protocol/desired-state'
import type { ProfileSpec } from '@dsmatrix/protocol/profile'
import {
  applyPermissionMode,
  detectPermissionMode,
  getPermissionModeTemplate,
  permissionModeLabelKey,
  type PermissionModeId,
} from './policy-model.ts'
import type {
  BindingRecord,
  ConsoleUserRecord,
  DepartmentRecord,
  } from '../types.ts'
import type {
  EffectiveProfileEntry,
  ProfileDraft,
  ResolvableProfile,
  ResolvableUser,
  ServiceAccountSummary,
} from './types.ts'

interface CapabilityDomainDef {
  id: ProtocolToolCapability
  label: string
  desc: string
}

export const CAPABILITY_DOMAINS: readonly CapabilityDomainDef[] = [
  { id: 'filesystem', label: t('文件系统与文档'), desc: t('读写工作区文件、目录检索、补丁修改与文档转换') },
  { id: 'terminal', label: t('命令行与代码执行'), desc: t('终端命令、后台任务与代码运行') },
  { id: 'network', label: t('联网抓取与搜索'), desc: t('直接网页抓取与网络检索工具') },
  { id: 'desktop-automation', label: t('操控电脑屏幕'), desc: t('截屏与键鼠操控本机桌面（禁用时同步停用桌面操控插件）') },
  { id: 'agent', label: t('多智能体与工作流'), desc: t('派生子智能体、团队协作与工作流编排') },
  { id: 'host-control', label: t('宿主管理与计划任务'), desc: t('插件安装管理、定时任务持久化与执行宿主切换') },
  { id: 'mcp', label: t('MCP 工具与资源'), desc: t('外部 MCP 服务资源读取与动态挂载工具') },
]

interface ToolGroupDef {
  title: string
  tools: readonly { id: readonly string[]; label: string; desc: string }[]
}

export const TOOL_GROUPS: readonly ToolGroupDef[] = [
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
    { id: ['enter_worktree', 'exit_worktree'], label: t('切换隔离工作树'), desc: t('创建或退出 Git 隔离工作树目录') },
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
    { id: ['load_workspace_dependencies'], label: t('加载工作区依赖'), desc: t('自动安装或加载工作区插件依赖') },
    { id: ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'], label: t('计划任务'), desc: t('创建或修改定时持久化任务') },
    { id: ['change_host', 'list_host'], label: t('执行宿主切换'), desc: t('查看或切换远程执行宿主') },
  ] },
  { title: t('多智能体'), tools: [
    { id: ['subagent', 'subagent_fork'], label: t('子智能体'), desc: t('将子任务委派给其他智能体执行') },
    { id: ['workflow'], label: t('工作流'), desc: t('按预设流程连续执行多步任务') },
  ] },
]
export const KNOWN_TOOLS = new Set<string>(TOOL_GROUPS.flatMap(group => group.tools.flatMap(tool => tool.id)))
export const FINE_TOOL_GROUPS: readonly ToolGroupDef[] = TOOL_GROUPS.filter(
  group => !group.tools.every(tool => tool.id.includes('cua')),
)
export const TOOL_LABEL = new Map<string, string>(TOOL_GROUPS.flatMap(group => group.tools.flatMap(tool => tool.id.map((id): [string, string] => [id, tool.label]))))

export function toolLabel(id: string): string {
  return TOOL_LABEL.get(id) ?? id
}

export function isSecurityProfileTier(value: string): value is ProtocolSecurityProfileTier {
  return value === 'relaxed' || value === 'standard' || value === 'strict'
}

export function isPluginInstallPolicy(value: string): value is PluginInstallPolicy {
  return value === 'exact' || value === 'min' || value === 'seed' || value === 'manual'
}

export function isAgentRuntimePythonMode(value: string): value is AgentRuntimePythonMode {
  return value === 'bundled' || value === 'local-first'
}

export function formatVersionNote(note: string | null | undefined): string | null {
  if (!note) return null
  if (note === 'created') return t('初始创建')
  const rollback = /^rollback to v(\d+)$/i.exec(note)
  if (rollback?.[1]) return tf('回滚至 v{n}', { n: rollback[1] })
  return note
}

export interface ProfileTemplate {
  id: PermissionModeId
  label: string
  desc: string
  spec: ProfileSpec
}

function makeTemplate(id: PermissionModeId): ProfileTemplate {
  const tpl = getPermissionModeTemplate(id)
  const spec: ProfileSpec = {}
  applyPermissionMode(spec, id)
  return { id, label: t(tpl.labelZh), desc: t(tpl.descriptionZh), spec }
}

export const TEMPLATES: readonly [ProfileTemplate, ProfileTemplate, ProfileTemplate, ProfileTemplate, ProfileTemplate] = [
  makeTemplate('doc-analysis-office'),
  makeTemplate('text-office'),
  makeTemplate('readonly-qa'),
  makeTemplate('engineering'),
  makeTemplate('unrestricted'),
]

export function assetCountSummaryText(spec: ProfileSpec): string {
  const parts: string[] = []
  const modelCount = Object.values(spec.models?.providers ?? {}).reduce((sum, route) => sum + route.models.length, 0)
  if (modelCount > 0) parts.push(tf('模型 {n}', { n: modelCount }))
  const kbCount = spec.knowledgeLibrary?.length ?? 0
  if (kbCount > 0) parts.push(tf('知识库 {n}', { n: kbCount }))
  const skillCount = (spec.skills?.length ?? 0) + (spec.skillLibrary?.length ?? 0)
  if (skillCount > 0) parts.push('Skill ' + String(skillCount))
  const mcpCount = (spec.mcp?.length ?? 0) + (spec.mcpLibrary?.length ?? 0)
  if (mcpCount > 0) parts.push('MCP ' + String(mcpCount))
  const pluginCount = (spec.plugins?.required?.length ?? 0) + (spec.plugins?.indexes?.length ?? 0)
  if (pluginCount > 0) parts.push(tf('插件 {n}', { n: pluginCount }))
  return parts.join(' · ')
}

export function contentSummary(spec: ProfileSpec): HTMLElement {
  const assetText = assetCountSummaryText(spec)
  const detected = detectPermissionMode(spec)
  const badges: HTMLElement[] = []
  if (detected.mode !== 'unrestricted') {
    const restricted = detected.mode === 'readonly-qa' || detected.mode === 'text-office' || detected.mode === 'custom'
    badges.push(badge(t(permissionModeLabelKey(detected.mode)), restricted ? 'warn plain' : 'plain'))
  }
  if (spec.securityProfile) {
    const tierText = spec.securityProfile === 'strict' ? t('严格') : spec.securityProfile === 'relaxed' ? t('宽松') : t('标准')
    badges.push(badge(tf('安全：{tier}', { tier: tierText }), spec.securityProfile === 'strict' ? 'warn plain' : 'plain'))
  }
  if (spec.workspace?.cloudExecutionEnabled === false) {
    badges.push(badge(t('禁止云端执行'), 'warn plain'))
  }
  if (assetText === '' && badges.length === 0) {
    return h('span', { class: 'faint' }, t('未配置'))
  }
  return h('div', { class: 'title-line' },
    assetText !== '' && h('span', { class: 'muted' }, assetText),
    ...badges)
}

export function targetLabel(binding: BindingRecord, departments: readonly DepartmentRecord[], users: readonly ConsoleUserRecord[]): string {
  if (binding.target_type === 'tenant') return t('全员')
  if (binding.target_type === 'department') return departments.find(dep => dep.id === binding.target_id)?.name ?? t('已删除的部门')
  return users.find(user => user.id === binding.target_id)?.name ?? t('已删除的成员')
}

export function departmentChain(departmentId: string | null | undefined, deptById: Map<string, DepartmentRecord>): string[] {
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

/** Same members, order aside — for the dirty check on checkbox pickers. */
export function sameMembers(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every(value => b.has(value))
}

export function mergeServiceAccountUsers(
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

export function inDepartment(
  userDepartment: string | null | undefined,
  target: string,
  departments: readonly DepartmentRecord[],
  deptById?: Map<string, DepartmentRecord>,
): boolean {
  const byId = deptById ?? new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  let current: string | null | undefined = userDepartment
  for (let guard = 0; current && guard < 50; guard += 1) {
    if (current === target) return true
    current = byId.get(current)?.parent_id
  }
  return false
}

const MAX_PROFILE_DRAFTS = 20
export const drafts = new Map<string, ProfileDraft>()
export function setDraft(id: string, draft: ProfileDraft): void {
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

export function loadStoredDraft(id: string): ProfileDraft | undefined {
  const raw = readStoredDraftRaw(DRAFT_STORAGE_PREFIX + id)
  if (!raw) return undefined
  const parsed = asProfileDraft(parseStoredDraftJson(raw))
  if (parsed !== undefined) {
    if (!draftContainsCredentials(parsed)) return parsed
    clearStoredDraft(id)
  }
  return undefined
}

export function saveStoredDraft(id: string, draft: ProfileDraft): void {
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

export function clearStoredDraft(id: string): void {
  try {
    sessionStorage.removeItem(DRAFT_STORAGE_PREFIX + id)
  } catch (_storageUnavailable) {
    // Ignore restricted sessionStorage removal failures.
  }
}
