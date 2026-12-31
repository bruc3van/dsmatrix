// Pure permission-mode, capability-row, conflict detection, and change-summary model for profiles.
// No DOM or i18n imports so Node logic checks and pure scene-pack helpers can import it directly.
import type {
  ProtocolSecurityProfileTier,
  ProtocolToolCapability,
} from '@dsmatrix/protocol/desired-state'
import type { ProfileSpec } from '@dsmatrix/protocol/profile'
import {
  FILESYSTEM_WRITE_TOOLS,
  TOOL_CAPABILITY_CATALOG,
  TOOL_QUICK_TEMPLATES,
  type DesiredSecurityPolicy,
  type ToolQuickTemplate,
} from '@dsmatrix/security-policy/catalog'

export type PermissionModeId = ToolQuickTemplate['id']

export const PRIMARY_PERMISSION_MODES: readonly PermissionModeId[] = [
  'readonly-qa',
  'text-office',
  'doc-analysis-office',
  'engineering',
] as const

export const SCHEDULE_TOOLS: readonly string[] = [
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
] as const

export const HOST_ADMIN_CORE_TOOLS: readonly string[] = [
  'plugin_manager',
  'plugin_market',
  'cordis_inspect',
  'change_host',
] as const

export const HOST_ADMIN_TOOLS: readonly string[] = [
  'plugin_manager',
  'plugin_market',
  'cordis_inspect',
  'load_workspace_dependencies',
  'change_host',
  'list_host',
] as const

export const TERMINAL_TOOL_GROUPS: readonly (readonly string[])[] = [
  ['bash'],
  ['pwsh'],
  ['run_code'],
  ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'],
] as const

export const NETWORK_TOOL_GROUPS: readonly (readonly string[])[] = [
  ['web_fetch'],
  ['web_search'],
] as const

export const AGENT_TOOL_GROUPS: readonly (readonly string[])[] = [
  ['subagent', 'subagent_fork'],
  ['workflow'],
] as const

export const CUA_TOOLS: readonly string[] = ['cua', 'cua_run_code'] as const

export const LEGACY_SHELL_TOOLS: readonly string[] = [
  'bash',
  'pwsh',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_signal',
  'terminal_close',
  'terminal_list',
] as const

const LEGACY_STRICT_TOOLS: readonly string[] = [...LEGACY_SHELL_TOOLS, 'run_code']
const LEGACY_READONLY_TOOLS: readonly string[] = [
  ...LEGACY_STRICT_TOOLS,
  'write',
  'edit',
  'str_replace_editor',
  'apply_patch',
  'web_fetch',
  'web_search',
]

const CLI_DEPENDENT_SKILL_PREFIXES: readonly string[] = ['lark-', 'dingtalk-', 'wecomcli-']
const CLI_DEPENDENT_SKILL_IDS = new Set<string>(['playwright-cli'])

const CAPABILITY_TOOLS_MAP = new Map<ProtocolToolCapability, readonly string[]>(
  TOOL_CAPABILITY_CATALOG.map((cap) => [cap.id, cap.tools]),
)

const PRESET_BY_ID = new Map<PermissionModeId, ToolQuickTemplate>(
  TOOL_QUICK_TEMPLATES.map((tpl) => [tpl.id, tpl]),
)

export const FINE_TOOL_GROUP_IDS: readonly (readonly string[])[] = [
  ['bash'],
  ['pwsh'],
  ['run_code'],
  ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'],
  ['write'],
  ['edit', 'str_replace_editor'],
  ['apply_patch'],
  ['enter_worktree', 'exit_worktree'],
  ['web_fetch'],
  ['web_search'],
  ['plugin_manager', 'plugin_market', 'cordis_inspect'],
  ['load_workspace_dependencies'],
  ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
  ['change_host', 'list_host'],
  ['subagent', 'subagent_fork'],
  ['workflow'],
] as const

const FILESYSTEM_WRITE_SET = new Set<string>(FILESYSTEM_WRITE_TOOLS)

const KNOWN_FINE_TOOL_SET = new Set<string>([
  ...FINE_TOOL_GROUP_IDS.flat(),
  ...CUA_TOOLS,
])

const FALLBACK_TEMPLATE: ToolQuickTemplate = {
  id: 'unrestricted',
  labelZh: '不限制',
  labelEn: 'Unrestricted',
  descriptionZh: '不预设工具禁用项',
  descriptionEn: 'No default tool restrictions',
  denyCapabilities: [],
  deny: [],
  affectsOfflinePythonSkills: false,
}

export function getPermissionModeTemplate(id: PermissionModeId): ToolQuickTemplate {
  return PRESET_BY_ID.get(id) ?? TOOL_QUICK_TEMPLATES[0] ?? FALLBACK_TEMPLATE
}

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableSerialize).join(',') + ']'
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableSerialize(v)).join(',') + '}'
}

export function cleanupToolsSpec(spec: ProfileSpec): void {
  const tools = spec.tools
  if (!tools) return
  if (Array.isArray(tools.deny)) {
    const deduped = [...new Set(tools.deny)]
    if (deduped.length > 0) tools.deny = deduped
    else delete tools.deny
  }
  if (Array.isArray(tools.denyCapabilities)) {
    const deduped = [...new Set(tools.denyCapabilities)]
    if (deduped.length > 0) tools.denyCapabilities = deduped
    else delete tools.denyCapabilities
  }
  if (Array.isArray(tools.denyMcp) && tools.denyMcp.length === 0) {
    delete tools.denyMcp
  }
  if (tools.message === '') {
    delete tools.message
  }
  if (!tools.deny && !tools.denyCapabilities && !tools.denyMcp && !tools.message) {
    delete spec.tools
  }
}

export function applyPermissionMode(spec: ProfileSpec, modeId: PermissionModeId): void {
  const tpl = getPermissionModeTemplate(modeId)
  spec.tools ??= {}
  if (tpl.denyCapabilities.length > 0) spec.tools.denyCapabilities = [...tpl.denyCapabilities]
  else delete spec.tools.denyCapabilities
  if (tpl.deny.length > 0) spec.tools.deny = [...tpl.deny]
  else delete spec.tools.deny

  if (modeId === 'unrestricted') {
    delete spec.cua
    delete spec.schedule
    delete spec.tools.denyMcp
  } else {
    if (tpl.denyCapabilities.includes('desktop-automation')) {
      spec.cua = { disabled: true, mode: 'disabled' }
    } else if (spec.cua?.disabled === true || spec.cua?.mode === 'disabled') {
      delete spec.cua
    }

    if (tpl.denyCapabilities.includes('host-control')) {
      spec.schedule = { personalEnabled: false }
    } else if (spec.schedule?.personalEnabled === false) {
      delete spec.schedule
    }
  }

  cleanupToolsSpec(spec)
}

function expandSpecDeniedTools(spec: ProfileSpec): Set<string> {
  const out = new Set<string>(spec.tools?.deny ?? [])
  for (const cap of spec.tools?.denyCapabilities ?? []) {
    for (const tool of CAPABILITY_TOOLS_MAP.get(cap) ?? []) out.add(tool)
  }
  if (spec.cua?.disabled === true || spec.cua?.mode === 'disabled') {
    for (const tool of CUA_TOOLS) out.add(tool)
  }
  if (spec.schedule?.personalEnabled === false) {
    for (const tool of SCHEDULE_TOOLS) out.add(tool)
  }
  return out
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

function presetSignature(id: PermissionModeId): {
  deniedTools: Set<string>
  denyMcpCap: boolean
  cuaMode: CuaPolicyState
  personalScheduleDisabled: boolean
} {
  const tmp: ProfileSpec = {}
  applyPermissionMode(tmp, id)
  return {
    deniedTools: expandSpecDeniedTools(tmp),
    denyMcpCap: Boolean(tmp.tools?.denyCapabilities?.includes('mcp')),
    cuaMode: getCuaState(tmp),
    personalScheduleDisabled: !getPersonalScheduleAllowed(tmp),
  }
}

const PRESET_SIGNATURES: ReadonlyArray<{ id: PermissionModeId; sig: ReturnType<typeof presetSignature> }> =
  TOOL_QUICK_TEMPLATES.map((tpl) => ({ id: tpl.id, sig: presetSignature(tpl.id) }))

export type LegacyPolicyHint = 'office' | 'strict' | 'readonly'

export interface DetectedPermissionMode {
  mode: PermissionModeId | 'custom'
  legacyHint?: LegacyPolicyHint
}

export function detectPermissionMode(spec: ProfileSpec): DetectedPermissionMode {
  const hasCustomMcpDeny = (spec.tools?.denyMcp?.length ?? 0) > 0
  if (!hasCustomMcpDeny) {
    const deniedTools = expandSpecDeniedTools(spec)
    const denyMcpCap = Boolean(spec.tools?.denyCapabilities?.includes('mcp'))
    const cuaMode = getCuaState(spec)
    const personalScheduleDisabled = !getPersonalScheduleAllowed(spec)
    for (const { id, sig } of PRESET_SIGNATURES) {
      if (
        sig.denyMcpCap === denyMcpCap
        && sig.cuaMode === cuaMode
        && sig.personalScheduleDisabled === personalScheduleDisabled
        && setsEqual(sig.deniedTools, deniedTools)
      ) {
        return { mode: id }
      }
    }
    const denyCaps = spec.tools?.denyCapabilities ?? []
    if (denyCaps.length === 0 && cuaMode === 'enabled' && !personalScheduleDisabled) {
      if (setsEqual(deniedTools, new Set(LEGACY_SHELL_TOOLS))) {
        return { mode: 'custom', legacyHint: 'office' }
      }
      if (setsEqual(deniedTools, new Set(LEGACY_STRICT_TOOLS))) {
        return { mode: 'custom', legacyHint: 'strict' }
      }
      if (setsEqual(deniedTools, new Set(LEGACY_READONLY_TOOLS))) {
        return { mode: 'custom', legacyHint: 'readonly' }
      }
    }
  }
  return { mode: 'custom' }
}

export function permissionModeLabelKey(mode: PermissionModeId | 'custom'): string {
  if (mode === 'custom') return '自定义'
  return getPermissionModeTemplate(mode).labelZh
}

function addDenyCap(spec: ProfileSpec, cap: ProtocolToolCapability): void {
  spec.tools ??= {}
  const set = new Set<ProtocolToolCapability>(spec.tools.denyCapabilities ?? [])
  set.add(cap)
  spec.tools.denyCapabilities = [...set]
}

function removeDenyCap(spec: ProfileSpec, cap: ProtocolToolCapability): void {
  if (!spec.tools?.denyCapabilities) return
  const next = spec.tools.denyCapabilities.filter((c) => c !== cap)
  if (next.length > 0) spec.tools.denyCapabilities = next
  else delete spec.tools.denyCapabilities
}

function removeDenyTools(spec: ProfileSpec, tools: readonly string[]): void {
  if (!spec.tools?.deny) return
  const drop = new Set(tools)
  const next = spec.tools.deny.filter((name) => !drop.has(name))
  if (next.length > 0) spec.tools.deny = next
  else delete spec.tools.deny
}

function addDenyTools(spec: ProfileSpec, tools: readonly string[]): void {
  spec.tools ??= {}
  spec.tools.deny = [...new Set([...(spec.tools.deny ?? []), ...tools])]
}

export type FilesystemState = 'readwrite' | 'readonly' | 'partial' | 'disabled'

export function getFilesystemState(spec: ProfileSpec): FilesystemState {
  const denyCaps = spec.tools?.denyCapabilities ?? []
  if (denyCaps.includes('filesystem')) return 'disabled'
  const deny = new Set(spec.tools?.deny ?? [])
  const coreWrites = ['write', 'edit', 'str_replace_editor', 'apply_patch']
  if (FILESYSTEM_WRITE_TOOLS.every((t) => deny.has(t)) || coreWrites.every((t) => deny.has(t))) {
    return 'readonly'
  }
  if (FILESYSTEM_WRITE_TOOLS.some((t) => deny.has(t))) return 'partial'
  return 'readwrite'
}

export function setFilesystemState(spec: ProfileSpec, next: 'readwrite' | 'readonly' | 'disabled'): void {
  const fsTools = CAPABILITY_TOOLS_MAP.get('filesystem') ?? FILESYSTEM_WRITE_TOOLS
  if (next === 'readwrite') {
    removeDenyCap(spec, 'filesystem')
    removeDenyTools(spec, fsTools)
  } else if (next === 'readonly') {
    removeDenyCap(spec, 'filesystem')
    removeDenyTools(spec, fsTools)
    addDenyTools(spec, FILESYSTEM_WRITE_TOOLS)
  } else {
    addDenyCap(spec, 'filesystem')
    removeDenyTools(spec, fsTools)
  }
  cleanupToolsSpec(spec)
}

export type RestrictedShellPlatforms = 'all' | 'unix' | 'windows' | 'none'

export interface TerminalCapabilityState {
  state: 'allowed' | 'partial' | 'disabled'
  deniedGroups: number
  totalGroups: number
  affectsPython: boolean
  restrictedPlatforms: RestrictedShellPlatforms
}

export function getTerminalState(spec: ProfileSpec): TerminalCapabilityState {
  const denyCaps = spec.tools?.denyCapabilities ?? []
  const totalGroups = TERMINAL_TOOL_GROUPS.length
  if (denyCaps.includes('terminal')) {
    return { state: 'disabled', deniedGroups: totalGroups, totalGroups, affectsPython: true, restrictedPlatforms: 'all' }
  }
  const deny = new Set(spec.tools?.deny ?? [])
  let deniedGroups = 0
  for (const group of TERMINAL_TOOL_GROUPS) {
    if (group.every((name) => deny.has(name))) deniedGroups += 1
  }
  const hasBash = deny.has('bash')
  const hasPwsh = deny.has('pwsh')
  const affectsPython = hasBash || hasPwsh
  const restrictedPlatforms: RestrictedShellPlatforms = hasBash && hasPwsh
    ? 'all'
    : hasBash
      ? 'unix'
      : hasPwsh
        ? 'windows'
        : 'none'
  if (deniedGroups === totalGroups) {
    return { state: 'disabled', deniedGroups, totalGroups, affectsPython: true, restrictedPlatforms: 'all' }
  }
  if (deniedGroups > 0) {
    return { state: 'partial', deniedGroups, totalGroups, affectsPython, restrictedPlatforms }
  }
  return { state: 'allowed', deniedGroups: 0, totalGroups, affectsPython: false, restrictedPlatforms: 'none' }
}

export function setTerminalAllowed(spec: ProfileSpec, allowed: boolean): void {
  const termTools = CAPABILITY_TOOLS_MAP.get('terminal') ?? LEGACY_STRICT_TOOLS
  if (allowed) {
    removeDenyCap(spec, 'terminal')
    removeDenyTools(spec, termTools)
  } else {
    addDenyCap(spec, 'terminal')
    removeDenyTools(spec, termTools)
  }
  cleanupToolsSpec(spec)
}

export type TriCapabilityState = 'allowed' | 'partial' | 'disabled'

export function getNetworkState(spec: ProfileSpec): TriCapabilityState {
  if (spec.tools?.denyCapabilities?.includes('network')) return 'disabled'
  const deny = new Set(spec.tools?.deny ?? [])
  const count = NETWORK_TOOL_GROUPS.filter((g) => g.every((t) => deny.has(t))).length
  if (count === NETWORK_TOOL_GROUPS.length) return 'disabled'
  if (count > 0) return 'partial'
  return 'allowed'
}

export function setNetworkAllowed(spec: ProfileSpec, allowed: boolean): void {
  const netTools = CAPABILITY_TOOLS_MAP.get('network') ?? ['web_fetch', 'web_search']
  if (allowed) {
    removeDenyCap(spec, 'network')
    removeDenyTools(spec, netTools)
  } else {
    addDenyCap(spec, 'network')
    removeDenyTools(spec, netTools)
  }
  cleanupToolsSpec(spec)
}

export type CuaPolicyState = 'disabled' | 'partial' | 'approval-required' | 'enabled'

export function getCuaState(spec: ProfileSpec): CuaPolicyState {
  const denyCaps = spec.tools?.denyCapabilities ?? []
  const deny = spec.tools?.deny ?? []
  const hasCua = deny.includes('cua')
  const hasCuaCode = deny.includes('cua_run_code')
  if (
    denyCaps.includes('desktop-automation')
    || spec.cua?.disabled === true
    || spec.cua?.mode === 'disabled'
    || (hasCua && hasCuaCode)
  ) {
    return 'disabled'
  }
  if (hasCua || hasCuaCode) return 'partial'
  if (spec.cua?.mode === 'approval-required') return 'approval-required'
  return 'enabled'
}

export function setCuaState(spec: ProfileSpec, next: 'disabled' | 'approval-required' | 'enabled'): void {
  removeDenyTools(spec, CUA_TOOLS)
  if (next === 'disabled') {
    addDenyCap(spec, 'desktop-automation')
    spec.cua = { disabled: true, mode: 'disabled' }
  } else {
    removeDenyCap(spec, 'desktop-automation')
    if (next === 'approval-required') spec.cua = { mode: 'approval-required' }
    else delete spec.cua
  }
  cleanupToolsSpec(spec)
}

export function getPersonalScheduleAllowed(spec: ProfileSpec): boolean {
  if (spec.schedule?.personalEnabled === false) return false
  if (spec.tools?.denyCapabilities?.includes('host-control')) return false
  const deny = new Set(spec.tools?.deny ?? [])
  if (SCHEDULE_TOOLS.every((t) => deny.has(t))) return false
  return true
}

function hasAllHostAdminToolsDenied(spec: ProfileSpec): boolean {
  if (spec.tools?.denyCapabilities?.includes('host-control')) return true
  const deny = new Set(spec.tools?.deny ?? [])
  return HOST_ADMIN_TOOLS.every((t) => deny.has(t))
}

export function getHostAdminState(spec: ProfileSpec): TriCapabilityState {
  if (spec.tools?.denyCapabilities?.includes('host-control')) return 'disabled'
  const deny = new Set(spec.tools?.deny ?? [])
  if (HOST_ADMIN_CORE_TOOLS.every((t) => deny.has(t))) return 'disabled'
  if (HOST_ADMIN_TOOLS.some((t) => deny.has(t))) return 'partial'
  return 'allowed'
}

export function setPersonalScheduleAllowed(spec: ProfileSpec, allowed: boolean): void {
  const hasHostCap = Boolean(spec.tools?.denyCapabilities?.includes('host-control'))
  if (allowed) {
    delete spec.schedule
    if (hasHostCap) {
      // Lossless split: preserve full host-admin restrictions when re-enabling personal schedules.
      removeDenyCap(spec, 'host-control')
      addDenyTools(spec, HOST_ADMIN_TOOLS)
    }
    removeDenyTools(spec, SCHEDULE_TOOLS)
  } else {
    spec.schedule = { personalEnabled: false }
    // Coalesce into host-control only when all 6 host-admin tools are already denied (lossless round-trip).
    if (hasAllHostAdminToolsDenied(spec)) {
      addDenyCap(spec, 'host-control')
      removeDenyTools(spec, [...HOST_ADMIN_TOOLS, ...SCHEDULE_TOOLS])
    } else {
      addDenyTools(spec, SCHEDULE_TOOLS)
    }
  }
  cleanupToolsSpec(spec)
}

export function setHostAdminAllowed(spec: ProfileSpec, allowed: boolean): void {
  const hasHostCap = Boolean(spec.tools?.denyCapabilities?.includes('host-control'))
  const personalDisabled = !getPersonalScheduleAllowed(spec)
  if (allowed) {
    if (hasHostCap) {
      // Lossless split: preserve personal schedule restriction when re-enabling host admin tools.
      removeDenyCap(spec, 'host-control')
      if (personalDisabled) {
        spec.schedule = { personalEnabled: false }
        addDenyTools(spec, SCHEDULE_TOOLS)
      }
    }
    removeDenyTools(spec, HOST_ADMIN_TOOLS)
  } else {
    if (personalDisabled) {
      addDenyCap(spec, 'host-control')
      removeDenyTools(spec, [...HOST_ADMIN_TOOLS, ...SCHEDULE_TOOLS])
      spec.schedule = { personalEnabled: false }
    } else {
      addDenyTools(spec, HOST_ADMIN_CORE_TOOLS)
    }
  }
  cleanupToolsSpec(spec)
}

export function getAgentState(spec: ProfileSpec): TriCapabilityState {
  if (spec.tools?.denyCapabilities?.includes('agent')) return 'disabled'
  const deny = new Set(spec.tools?.deny ?? [])
  const count = AGENT_TOOL_GROUPS.filter((g) => g.every((t) => deny.has(t))).length
  if (count === AGENT_TOOL_GROUPS.length) return 'disabled'
  if (count > 0) return 'partial'
  return 'allowed'
}

export function setAgentAllowed(spec: ProfileSpec, allowed: boolean): void {
  const agentTools = CAPABILITY_TOOLS_MAP.get('agent') ?? ['subagent', 'subagent_fork', 'workflow']
  if (allowed) {
    removeDenyCap(spec, 'agent')
    removeDenyTools(spec, agentTools)
  } else {
    addDenyCap(spec, 'agent')
    removeDenyTools(spec, agentTools)
  }
  cleanupToolsSpec(spec)
}

export function getMcpCapabilityAllowed(spec: ProfileSpec): boolean {
  return !(spec.tools?.denyCapabilities?.includes('mcp') ?? false)
}

export function setMcpCapabilityAllowed(spec: ProfileSpec, allowed: boolean): void {
  if (allowed) removeDenyCap(spec, 'mcp')
  else addDenyCap(spec, 'mcp')
  cleanupToolsSpec(spec)
}

export function isToolCoveredByDomain(
  spec: ProfileSpec,
  toolIds: readonly string[],
): ProtocolToolCapability | null {
  const denyCaps = spec.tools?.denyCapabilities ?? []
  for (const cap of denyCaps) {
    const capTools = CAPABILITY_TOOLS_MAP.get(cap)
    if (!capTools) continue
    const capSet = new Set(capTools)
    if (toolIds.every((id) => capSet.has(id))) return cap
  }
  return null
}

export interface FineToolExceptionCount {
  extraGroupCount: number
  customToolCount: number
  denyMcpCount: number
  hasMessage: boolean
}

export function countFineToolExceptions(spec: ProfileSpec): FineToolExceptionCount {
  const deny = new Set(spec.tools?.deny ?? [])
  const fsReadonly = getFilesystemState(spec) === 'readonly'
  let extraGroupCount = 0
  for (const group of FINE_TOOL_GROUP_IDS) {
    if (isToolCoveredByDomain(spec, group) !== null) continue
    if (fsReadonly && group.every((id) => FILESYSTEM_WRITE_SET.has(id))) continue
    if (group.some((id) => deny.has(id))) extraGroupCount += 1
  }
  if (getCuaState(spec) === 'partial') extraGroupCount += 1
  let customToolCount = 0
  for (const name of deny) {
    if (!KNOWN_FINE_TOOL_SET.has(name)) customToolCount += 1
  }
  return {
    extraGroupCount,
    customToolCount,
    denyMcpCount: spec.tools?.denyMcp?.length ?? 0,
    hasMessage: Boolean(spec.tools?.message && spec.tools.message.trim() !== ''),
  }
}

export function affectedCliSkills(spec: ProfileSpec): string[] {
  const all = new Set<string>([
    ...(spec.skillLibrary ?? []),
    ...(spec.skills ?? []).map((s) => s.name),
  ])
  const out: string[] = []
  for (const id of all) {
    if (CLI_DEPENDENT_SKILL_IDS.has(id) || CLI_DEPENDENT_SKILL_PREFIXES.some((prefix) => id.startsWith(prefix))) {
      out.push(id)
    }
  }
  return out
}

export function isShellRestrictedSpec(spec: ProfileSpec | undefined): boolean {
  if (!spec) return false
  return getTerminalState(spec).affectsPython
}

export function summarizeSecurityTierPreset(
  preset: DesiredSecurityPolicy | undefined,
  tr: (s: string) => string = (s) => s,
): string {
  if (!preset) return ''
  const parts: string[] = []
  const cmdCats = Object.values(preset.commands?.categories ?? {})
  const denyCmds = cmdCats.filter((c) => c?.effect === 'deny').length
  const promptCmds = cmdCats.filter((c) => c?.effect === 'prompt').length
  if (denyCmds >= 4) parts.push(tr('高危命令：全面拦截'))
  else if (denyCmds > 0) parts.push(tr('高危命令：核心拦截，其余确认'))
  else if (promptCmds > 0) parts.push(tr('高危命令：询问确认'))

  if (preset.files?.protectSensitiveRead && preset.files?.protectEnvFiles) {
    parts.push(tr('敏感文件与 .env 保护：开启'))
  } else if (preset.files?.protectSensitiveRead) {
    parts.push(tr('敏感文件保护：开启'))
  }

  const dlpAction = preset.dlp?.action
  if (preset.dlp?.enabled) {
    if (dlpAction === 'block') parts.push(tr('客户端防泄漏：直接拦截'))
    else if (dlpAction === 'redact') parts.push(tr('客户端防泄漏：自动脱敏'))
    else parts.push(tr('客户端防泄漏：仅记录'))
  }

  if (preset.disallowDangerFullAccess) {
    parts.push(tr('禁止跳过安全确认'))
  }
  return parts.join(' · ')
}

export interface ProfileChangeItem {
  section: string
  detail: string
}

function modelIdList(spec: ProfileSpec): string[] {
  return Object.values(spec.models?.providers ?? {}).flatMap((r) => r.models.map((m) => m.name ?? m.id))
}

function kbKeyList(spec: ProfileSpec): string[] {
  return (spec.knowledgeLibrary ?? []).map((e) => (typeof e === 'string' ? e : `${e.spaceId}/${e.pathPrefix ?? ''}`))
}

function skillIdList(spec: ProfileSpec): string[] {
  return [...(spec.skillLibrary ?? []), ...(spec.skills ?? []).map((s) => s.name)]
}

function mcpIdList(spec: ProfileSpec): string[] {
  return [...(spec.mcpLibrary ?? []), ...(spec.mcp ?? []).map((m) => m.name)]
}

function diffListSummary(
  before: readonly string[],
  after: readonly string[],
  tr: (s: string) => string,
  trf: (s: string, vars: Record<string, string | number>) => string,
): string | null {
  const bSet = new Set(before)
  const aSet = new Set(after)
  const added = after.filter((x) => !bSet.has(x))
  const removed = before.filter((x) => !aSet.has(x))
  if (added.length === 0 && removed.length === 0) return null
  const sep = tr('、')
  const parts: string[] = []
  if (added.length > 0) parts.push(trf('新增 {n} 项（{items}）', { n: added.length, items: added.slice(0, 3).join(sep) + (added.length > 3 ? '…' : '') }))
  if (removed.length > 0) parts.push(trf('移除 {n} 项（{items}）', { n: removed.length, items: removed.slice(0, 3).join(sep) + (removed.length > 3 ? '…' : '') }))
  return parts.join(tr('；'))
}

function tierLabel(
  tier: ProtocolSecurityProfileTier | undefined,
  tr: (s: string) => string,
): string {
  if (tier === 'strict') return tr('严格')
  if (tier === 'standard') return tr('标准')
  if (tier === 'relaxed') return tr('宽松')
  return tr('沿用租户默认')
}

export function summarizeProfileChanges(
  saved: ProfileSpec,
  draft: ProfileSpec,
  savedMeta: { name: string; description: string },
  draftMeta: { name: string; description: string },
  tr: (s: string) => string = (s) => s,
  trf: (s: string, vars: Record<string, string | number>) => string = (s, vars) =>
    s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? '')),
): ProfileChangeItem[] {
  const out: ProfileChangeItem[] = []

  if (savedMeta.name !== draftMeta.name) {
    out.push({ section: tr('基本信息'), detail: trf('名称：{from} → {to}', { from: savedMeta.name, to: draftMeta.name }) })
  }
  if ((savedMeta.description ?? '') !== (draftMeta.description ?? '')) {
    out.push({ section: tr('基本信息'), detail: tr('已更新场景包说明') })
  }

  const modelDiff = diffListSummary(modelIdList(saved), modelIdList(draft), tr, trf)
  if (modelDiff) out.push({ section: tr('模型'), detail: modelDiff })
  const savedDefKey = saved.models?.default ? `${saved.models.default.provider}/${saved.models.default.model}` : ''
  const draftDefKey = draft.models?.default ? `${draft.models.default.provider}/${draft.models.default.model}` : ''
  if (savedDefKey !== draftDefKey) {
    out.push({
      section: tr('模型'),
      detail: trf('默认模型：{from} → {to}', {
        from: saved.models?.default?.model || tr('不指定'),
        to: draft.models?.default?.model || tr('不指定'),
      }),
    })
  } else if (!modelDiff && stableSerialize(saved.models ?? null) !== stableSerialize(draft.models ?? null)) {
    out.push({ section: tr('模型'), detail: tr('已更新模型路由或参数配置') })
  }

  const kbDiff = diffListSummary(kbKeyList(saved), kbKeyList(draft), tr, trf)
  if (kbDiff) out.push({ section: tr('知识库'), detail: kbDiff })

  const skillDiff = diffListSummary(skillIdList(saved), skillIdList(draft), tr, trf)
  if (skillDiff) out.push({ section: 'Skill', detail: skillDiff })
  else if (stableSerialize(saved.skills ?? null) !== stableSerialize(draft.skills ?? null)) {
    out.push({ section: 'Skill', detail: tr('已更新内嵌 Skill 内容') })
  }

  const mcpDiff = diffListSummary(mcpIdList(saved), mcpIdList(draft), tr, trf)
  if (mcpDiff) out.push({ section: 'MCP', detail: mcpDiff })
  else if (stableSerialize(saved.mcp ?? null) !== stableSerialize(draft.mcp ?? null)) {
    out.push({ section: 'MCP', detail: tr('已更新内嵌 MCP 配置') })
  }

  if (stableSerialize(saved.plugins ?? null) !== stableSerialize(draft.plugins ?? null)) {
    const pluginDiff = diffListSummary(
      (saved.plugins?.required ?? []).map((p) => p.name),
      (draft.plugins?.required ?? []).map((p) => p.name),
      tr,
      trf,
    )
    out.push({ section: tr('插件'), detail: pluginDiff ?? tr('已更新插件分发策略或源设置') })
  }

  const toolsChanged = stableSerialize({ t: saved.tools ?? null, cua: saved.cua ?? null, sch: saved.schedule ?? null })
    !== stableSerialize({ t: draft.tools ?? null, cua: draft.cua ?? null, sch: draft.schedule ?? null })
  if (toolsChanged) {
    const fromMode = detectPermissionMode(saved).mode
    const toMode = detectPermissionMode(draft).mode
    if (fromMode !== toMode) {
      out.push({
        section: tr('权限与安全'),
        detail: trf('权限模式：{from} → {to}', {
          from: tr(permissionModeLabelKey(fromMode)),
          to: tr(permissionModeLabelKey(toMode)),
        }),
      })
    } else {
      out.push({ section: tr('权限与安全'), detail: tr('已调整能力权限或拦截提示') })
    }
  }

  if (stableSerialize(saved.mcpPolicy ?? null) !== stableSerialize(draft.mcpPolicy ?? null)) {
    out.push({ section: tr('权限与安全'), detail: tr('已调整自定义 MCP 策略') })
  }

  if (saved.securityProfile !== draft.securityProfile) {
    out.push({
      section: tr('权限与安全'),
      detail: trf('安全防护级别：{from} → {to}', {
        from: tierLabel(saved.securityProfile, tr),
        to: tierLabel(draft.securityProfile, tr),
      }),
    })
  }

  if (stableSerialize(saved.workspace ?? null) !== stableSerialize(draft.workspace ?? null)) {
    out.push({ section: tr('云端工作区'), detail: tr('已调整云端工作区或隔离浏览器策略') })
  }

  if (stableSerialize(saved.im ?? null) !== stableSerialize(draft.im ?? null)) {
    out.push({ section: tr('IM 会话调度'), detail: tr('已调整 IM 私聊或回传模式策略') })
  }

  if (
    stableSerialize(saved.updates ?? null) !== stableSerialize(draft.updates ?? null)
    || stableSerialize(saved.offline ?? null) !== stableSerialize(draft.offline ?? null)
  ) {
    out.push({ section: tr('版本与运维'), detail: tr('已调整客户端更新或离线宽限策略') })
  }

  if (stableSerialize(saved.agentRuntime ?? null) !== stableSerialize(draft.agentRuntime ?? null)) {
    out.push({ section: tr('版本与运维'), detail: tr('已调整 Python 运行环境策略') })
  }

  return out
}
