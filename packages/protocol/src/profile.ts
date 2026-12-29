/**
 * Profiles (场景包) and how several of them combine into one desired state.
 *
 * A profile is the part of a desired state an administrator authors: models,
 * plugins, skills, tool policy, update and offline settings. The server binds
 * profiles to the whole organisation, departments, groups and people, then
 * merges every profile that applies to one person, lowest priority first.
 *
 * The merge is deliberately asymmetric: settings follow the most specific
 * profile, but restrictions only accumulate. A department can add a blocked
 * plugin or a denied tool; a personal profile cannot take either away.
 * @module @dsmatrix/protocol/profile
 */

import {
  IM_CAPABILITY_POLICY_MODES, IM_REPLY_BODY_MODES,
  WEB_WORKSPACE_KINDS, WORKSPACE_CAPABILITY_POLICY_MODES,
  type ImCapabilityPolicyMode, type ImReplyBodyMode,
  type ProfileImPolicySpec, type ProfileWorkspacePolicySpec, type WebWorkspaceKind, type WorkspaceCapabilityPolicyMode,
} from './automation.ts'
import {
  DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION, KB_SPACE_ID, MCP_NAME, PROTOCOL_SECURITY_PROFILES, SKILL_NAME,
  validateDesiredState, type DesiredState, type ProtocolMcpToolRef, type ProtocolSecurityProfileTier,
} from './desired-state.ts'
import { array, asResult, fail, integer, onlyKeys, optionalBoolean, record, string, stringArray, type Result } from './validation.ts'

export interface KnowledgeLibraryRef {
  spaceId: string
  pathPrefix?: string
}

export type KnowledgeLibraryEntry = string | KnowledgeLibraryRef

const WINDOWS_INVALID_CHARS = /[<>:"|?*]/
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\..*)?)?$/i

export function normalizeFolderPrefix(raw: string): string {
  if (typeof raw !== 'string') throw new Error('pathPrefix must be a string')
  const unified = raw.normalize('NFC').replace(/\\/g, '/')
  if (unified.trim() === '') return ''
  const trimmed = unified.replace(/^\/+|\/+$/g, '')
  if (trimmed === '') return ''
  if (trimmed.length > 240) throw new Error('pathPrefix exceeds 240 characters')
  for (const part of trimmed.split('/')) {
    if (part === '' || part === '.' || part === '..') throw new Error('pathPrefix contains an invalid segment')
    if (part.trim() !== part || part.endsWith('.')) throw new Error('pathPrefix segment has invalid whitespace or dot')
    if (WINDOWS_INVALID_CHARS.test(part) || WINDOWS_RESERVED_NAME.test(part)) throw new Error('pathPrefix segment contains an invalid Windows name')
    if (new TextEncoder().encode(part).length > 255) throw new Error('pathPrefix segment exceeds 255 UTF-8 bytes')
    for (let i = 0; i < part.length; i += 1) {
      const code = part.charCodeAt(i)
      if (code <= 0x1f || code === 0x7f || code === 0) throw new Error('pathPrefix contains a control character')
    }
  }
  return trimmed
}

export function normalizeKnowledgeLibrary(entries: readonly KnowledgeLibraryEntry[]): KnowledgeLibraryEntry[] {
  const out: KnowledgeLibraryEntry[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
    const prefix = normalizeFolderPrefix(ref.pathPrefix ?? '')
    const key = ref.spaceId + '\0' + prefix.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(prefix === '' ? ref.spaceId : { spaceId: ref.spaceId, pathPrefix: prefix })
    }
  }
  return out.filter((entry, index, all) => {
    const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
    return !all.some((other, otherIndex) => {
      if (otherIndex === index) return false
      const otherRef = typeof other === 'string' ? { spaceId: other, pathPrefix: '' } : other
      return otherRef.spaceId === ref.spaceId && (otherRef.pathPrefix ?? '') === ''
    })
  })
}

export type ProfileSpec = Pick<DesiredState, 'models' | 'plugins' | 'skills' | 'mcp' | 'mcpPolicy' | 'tools' | 'updates' | 'offline' | 'agentRuntime' | 'cua' | 'schedule'> & {
  /** Library IDs resolved by the server before composing a device document. */
  skillLibrary?: string[]
  mcpLibrary?: string[]
  knowledgeLibrary?: KnowledgeLibraryEntry[]
  /** Optional reference to a tenant security profile preset (strictest wins on merge). */
  securityProfile?: ProtocolSecurityProfileTier
  /** Hosted workspace tier governance and browser pool policy (three-state authored layer). */
  workspace?: ProfileWorkspacePolicySpec
  /** IM session dispatch gateway policy (three-state authored layer). */
  im?: ProfileImPolicySpec
}

const PROFILE_KEYS = ['models', 'plugins', 'skills', 'mcp', 'mcpPolicy', 'tools', 'updates', 'offline', 'agentRuntime', 'cua', 'schedule'] as const

const SECURITY_PROFILE_RANK: Record<ProtocolSecurityProfileTier, number> = {
  relaxed: 1,
  standard: 2,
  strict: 3,
}

const WORKSPACE_CAPABILITY_RANK: Record<WorkspaceCapabilityPolicyMode, number> = {
  enabled: 1,
  disabled: 2,
}

const IM_CAPABILITY_RANK: Record<ImCapabilityPolicyMode, number> = {
  enabled: 1,
  disabled: 2,
}

const IM_REPLY_BODY_RANK: Record<ImReplyBodyMode, number> = {
  summary: 1,
  status_only: 2,
}

function parseProfileImPolicy(value: unknown, path: string): ProfileImPolicySpec {
  const raw = record(value, path)
  onlyKeys(raw, path, ['personalDmMode', 'personalWeixinMode', 'replyBodyMode'])
  const out: ProfileImPolicySpec = {}
  if (raw['personalDmMode'] !== undefined) {
    const mode = string(raw['personalDmMode'], path + '.personalDmMode')
    if (!(IM_CAPABILITY_POLICY_MODES as readonly string[]).includes(mode)) {
      fail(path + '.personalDmMode', 'must be one of ' + IM_CAPABILITY_POLICY_MODES.join(', '))
    }
    out.personalDmMode = mode as ImCapabilityPolicyMode
  }
  if (raw['personalWeixinMode'] !== undefined) {
    const mode = string(raw['personalWeixinMode'], path + '.personalWeixinMode')
    if (!(IM_CAPABILITY_POLICY_MODES as readonly string[]).includes(mode)) {
      fail(path + '.personalWeixinMode', 'must be one of ' + IM_CAPABILITY_POLICY_MODES.join(', '))
    }
    out.personalWeixinMode = mode as ImCapabilityPolicyMode
  }
  if (raw['replyBodyMode'] !== undefined) {
    const mode = string(raw['replyBodyMode'], path + '.replyBodyMode')
    if (!(IM_REPLY_BODY_MODES as readonly string[]).includes(mode)) {
      fail(path + '.replyBodyMode', 'must be one of ' + IM_REPLY_BODY_MODES.join(', '))
    }
    out.replyBodyMode = mode as ImReplyBodyMode
  }
  return out
}

function parseProfileWorkspacePolicy(value: unknown, path: string): ProfileWorkspacePolicySpec {
  const raw = record(value, path)
  onlyKeys(raw, path, ['cloudExecutionEnabled', 'defaultKind', 'allowedKinds', 'autoEscalateMode', 'browserPoolMode', 'vdIdleDemoteMinutes'])
  const out: ProfileWorkspacePolicySpec = {}
  const cloudExecutionEnabled = optionalBoolean(raw['cloudExecutionEnabled'], path + '.cloudExecutionEnabled')
  if (cloudExecutionEnabled !== undefined) out.cloudExecutionEnabled = cloudExecutionEnabled
  if (raw['defaultKind'] !== undefined) {
    const dk = string(raw['defaultKind'], path + '.defaultKind')
    if (!(WEB_WORKSPACE_KINDS as readonly string[]).includes(dk)) {
      fail(path + '.defaultKind', 'must be one of ' + WEB_WORKSPACE_KINDS.join(', '))
    }
    out.defaultKind = dk as WebWorkspaceKind
  }
  if (raw['allowedKinds'] !== undefined) {
    const rawKinds = stringArray(raw['allowedKinds'], path + '.allowedKinds', { max: 32 })
    if (rawKinds.length === 0) fail(path + '.allowedKinds', 'must not be empty')
    const kinds: WebWorkspaceKind[] = []
    for (let i = 0; i < rawKinds.length; i += 1) {
      const k = rawKinds[i]
      if (k === undefined || !(WEB_WORKSPACE_KINDS as readonly string[]).includes(k)) {
        fail(path + '.allowedKinds[' + String(i) + ']', 'must be one of ' + WEB_WORKSPACE_KINDS.join(', '))
      }
      kinds.push(k as WebWorkspaceKind)
    }
    out.allowedKinds = kinds
  }
  if (raw['autoEscalateMode'] !== undefined) {
    const mode = string(raw['autoEscalateMode'], path + '.autoEscalateMode')
    if (!(WORKSPACE_CAPABILITY_POLICY_MODES as readonly string[]).includes(mode)) {
      fail(path + '.autoEscalateMode', 'must be one of ' + WORKSPACE_CAPABILITY_POLICY_MODES.join(', '))
    }
    out.autoEscalateMode = mode as WorkspaceCapabilityPolicyMode
  }
  if (raw['browserPoolMode'] !== undefined) {
    const mode = string(raw['browserPoolMode'], path + '.browserPoolMode')
    if (!(WORKSPACE_CAPABILITY_POLICY_MODES as readonly string[]).includes(mode)) {
      fail(path + '.browserPoolMode', 'must be one of ' + WORKSPACE_CAPABILITY_POLICY_MODES.join(', '))
    }
    out.browserPoolMode = mode as WorkspaceCapabilityPolicyMode
  }
  if (raw['vdIdleDemoteMinutes'] !== undefined) {
    out.vdIdleDemoteMinutes = integer(raw['vdIdleDemoteMinutes'], path + '.vdIdleDemoteMinutes', 5, 1440)
  }
  if (out.allowedKinds !== undefined) {
    if (!out.allowedKinds.includes('web')) {
      fail(path + '.allowedKinds', 'must include baseline kind "web"')
    }
    if (out.defaultKind !== undefined && !out.allowedKinds.includes(out.defaultKind)) {
      fail(path + '.defaultKind', `conflicts with allowedKinds excluding ${out.defaultKind}`)
    }
    if (!out.allowedKinds.includes('virtual_desktop') && out.autoEscalateMode === 'enabled') {
      fail(path + '.autoEscalateMode', 'conflicts with allowedKinds excluding virtual_desktop')
    }
  }
  return out
}

/** Validate an authored profile with the desired-state rules for the same fields. */
export function validateProfileSpec(value: unknown): Result<ProfileSpec> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, path: '$', reason: 'must be an object' }
  const { mcpLibrary, skillLibrary, knowledgeLibrary, securityProfile, workspace, im, ...settings } = value as Record<string, unknown>
  for (const key of Object.keys(settings)) {
    if (!(PROFILE_KEYS as readonly string[]).includes(key)) return { ok: false, path: '$.' + key, reason: 'is not a profile field' }
  }
  const checked = validateDesiredState({
    ...settings,
    schema: DESIRED_STATE_SCHEMA,
    version: DESIRED_STATE_VERSION,
    revision: 0,
    issuedAt: '1970-01-01T00:00:00Z',
    organization: { id: 'validation', name: 'validation' },
  })
  if (!checked.ok) return checked
  const spec: ProfileSpec = {}
  for (const key of PROFILE_KEYS) {
    if (checked.value[key] !== undefined) (spec as Record<string, unknown>)[key] = checked.value[key]
  }
  if (spec.skills !== undefined) {
    for (let i = 0; i < spec.skills.length; i += 1) {
      if (spec.skills[i]?.bundle !== undefined) {
        return { ok: false, path: '$.skills[' + String(i) + '].bundle', reason: 'is not allowed in profile specs' }
      }
    }
  }
  if (skillLibrary !== undefined) {
    const ids = asResult(() => array(skillLibrary, '$.skillLibrary', 200).map((id, i) => string(id, '$.skillLibrary[' + i + ']', { pattern: SKILL_NAME })))
    if (!ids.ok) return ids
    spec.skillLibrary = [...new Set(ids.value)]
  }
  if (mcpLibrary !== undefined) {
    const ids = asResult(() => array(mcpLibrary, '$.mcpLibrary', 200).map((id, i) => string(id, '$.mcpLibrary[' + i + ']', { pattern: MCP_NAME })))
    if (!ids.ok) return ids
    spec.mcpLibrary = [...new Set(ids.value)]
  }
  if (knowledgeLibrary !== undefined) {
    const entries = asResult(() => array(knowledgeLibrary, '$.knowledgeLibrary', 200).map((entry, i) => {
      const path = '$.knowledgeLibrary[' + i + ']'
      if (typeof entry === 'string') return string(entry, path, { pattern: KB_SPACE_ID })
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) fail(path, 'must be a string or object')
      const record = entry as Record<string, unknown>
      const keys = Object.keys(record)
      if (keys.some(key => key !== 'spaceId' && key !== 'pathPrefix')) fail(path, 'contains an unknown key')
      const spaceId = string(record['spaceId'], path + '.spaceId', { pattern: KB_SPACE_ID })
      const rawPathPrefix = record['pathPrefix']
      if (rawPathPrefix !== undefined && typeof rawPathPrefix !== 'string') fail(path + '.pathPrefix', 'must be a string')
      let pathPrefix: string
      try {
        pathPrefix = normalizeFolderPrefix(rawPathPrefix ?? '')
      } catch (error) {
        fail(path + '.pathPrefix', error instanceof Error ? error.message : 'has an invalid format')
      }
      return pathPrefix === '' ? spaceId : { spaceId, pathPrefix }
    }))
    if (!entries.ok) return entries
    spec.knowledgeLibrary = normalizeKnowledgeLibrary(entries.value)
  }
  if (securityProfile !== undefined) {
    if (typeof securityProfile !== 'string' || !(PROTOCOL_SECURITY_PROFILES as readonly string[]).includes(securityProfile)) {
      return { ok: false, path: '$.securityProfile', reason: 'must be one of ' + PROTOCOL_SECURITY_PROFILES.join(', ') }
    }
    spec.securityProfile = securityProfile as ProtocolSecurityProfileTier
  }
  if (workspace !== undefined) {
    const parsedWorkspace = asResult(() => parseProfileWorkspacePolicy(workspace, '$.workspace'))
    if (!parsedWorkspace.ok) return parsedWorkspace
    if (Object.keys(parsedWorkspace.value).length > 0) {
      spec.workspace = parsedWorkspace.value
    }
  }
  if (im !== undefined) {
    const parsedIm = asResult(() => parseProfileImPolicy(im, '$.im'))
    if (!parsedIm.ok) return parsedIm
    if (Object.keys(parsedIm.value).length > 0) {
      spec.im = parsedIm.value
    }
  }
  return { ok: true, value: spec }
}

function unionInOrder(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const out: string[] = []
  for (const list of lists) for (const item of list ?? []) if (!out.includes(item)) out.push(item)
  return out.length === 0 ? undefined : out
}

function compareSemverLoose(a: string, b: string): number {
  const parse = (v: string): [number, number, number, string] | null => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(v.trim())
    if (match === null) return null
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
  }
  const left = parse(a)
  const right = parse(b)
  if (left === null || right === null) return a.localeCompare(b)
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] as number) - (right[i] as number)
    if (diff !== 0) return diff
  }
  if (left[3] === right[3]) return 0
  if (left[3] === '') return 1
  if (right[3] === '') return -1
  return left[3].localeCompare(right[3])
}

/** Merge profiles, lowest priority first. */
export function mergeProfiles(layers: readonly ProfileSpec[]): ProfileSpec {
  const merged: ProfileSpec = {}
  for (const layer of layers) {
    if (layer.models !== undefined) {
      const models: NonNullable<ProfileSpec['models']> = { providers: { ...merged.models?.providers, ...layer.models.providers } }
      const selection = layer.models.default ?? merged.models?.default
      if (selection !== undefined) models.default = selection
      merged.models = models
    }
    if (layer.plugins !== undefined) {
      const previous = merged.plugins ?? {}
      const next = { ...previous }
      const indexes = unionInOrder(previous.indexes, layer.plugins.indexes)
      if (indexes !== undefined) next.indexes = indexes
      if (layer.plugins.registry !== undefined) next.registry = layer.plugins.registry
      if (layer.plugins.fallbackRegistries !== undefined) next.fallbackRegistries = layer.plugins.fallbackRegistries
      const blocked = unionInOrder(previous.blocked, layer.plugins.blocked)
      if (blocked !== undefined) next.blocked = blocked
      if (layer.plugins.required !== undefined || previous.required !== undefined) {
        const byName = new Map((previous.required ?? []).map(plugin => [plugin.name, plugin]))
        for (const plugin of layer.plugins.required ?? []) byName.set(plugin.name, plugin)
        next.required = [...byName.values()]
      }
      merged.plugins = next
    }
    if (layer.skills !== undefined) {
      const byName = new Map((merged.skills ?? []).map(skill => [skill.name, skill]))
      for (const skill of layer.skills) byName.set(skill.name, skill)
      merged.skills = [...byName.values()]
    }
    if (layer.skillLibrary !== undefined) {
      const refs = unionInOrder(merged.skillLibrary, layer.skillLibrary)
      if (refs !== undefined) merged.skillLibrary = refs
    }
    if (layer.mcpLibrary !== undefined) {
      const refs = unionInOrder(merged.mcpLibrary, layer.mcpLibrary)
      if (refs !== undefined) merged.mcpLibrary = refs
    }
    if (layer.knowledgeLibrary !== undefined) {
      const refs = normalizeKnowledgeLibrary([...(merged.knowledgeLibrary ?? []), ...layer.knowledgeLibrary])
      if (refs.length > 0) merged.knowledgeLibrary = refs
    }
    if (layer.mcp !== undefined) {
      const byName = new Map((merged.mcp ?? []).map(server => [server.name, server]))
      for (const server of layer.mcp) byName.set(server.name, server)
      merged.mcp = [...byName.values()]
    }
    if (layer.mcpPolicy !== undefined) {
      if (layer.mcpPolicy.allowUserDefined === false) {
        merged.mcpPolicy = { allowUserDefined: false }
      } else if (merged.mcpPolicy === undefined && layer.mcpPolicy.allowUserDefined !== undefined) {
        merged.mcpPolicy = { allowUserDefined: layer.mcpPolicy.allowUserDefined }
      }
    }
    if (layer.tools !== undefined) {
      const tools = { ...merged.tools }
      const deny = unionInOrder(merged.tools?.deny, layer.tools.deny)
      if (deny !== undefined) tools.deny = deny
      const denyCapabilities = unionInOrder(merged.tools?.denyCapabilities, layer.tools.denyCapabilities) as typeof tools.denyCapabilities
      if (denyCapabilities !== undefined) tools.denyCapabilities = denyCapabilities
      if (merged.tools?.denyMcp !== undefined || layer.tools.denyMcp !== undefined) {
        const seenMcp = new Set<string>()
        const combinedMcp: ProtocolMcpToolRef[] = []
        for (const list of [merged.tools?.denyMcp, layer.tools.denyMcp]) {
          for (const ref of list ?? []) {
            const key = `${ref.server}\0${ref.tool ?? '*'}`
            if (!seenMcp.has(key)) {
              seenMcp.add(key)
              combinedMcp.push(ref.tool === undefined ? { server: ref.server } : { server: ref.server, tool: ref.tool })
            }
          }
        }
        if (combinedMcp.length > 0) tools.denyMcp = combinedMcp
      }
      if (layer.tools.message !== undefined) tools.message = layer.tools.message
      merged.tools = tools
    }
    if (layer.securityProfile !== undefined) {
      if (merged.securityProfile === undefined || SECURITY_PROFILE_RANK[layer.securityProfile] > SECURITY_PROFILE_RANK[merged.securityProfile]) {
        merged.securityProfile = layer.securityProfile
      }
    }
    if (layer.updates !== undefined) {
      const prev = merged.updates
      const next: NonNullable<ProfileSpec['updates']> = { ...prev, ...layer.updates }
      if (prev?.force === true || layer.updates.force === true) {
        next.force = true
      }
      if (prev?.minVersion !== undefined && layer.updates.minVersion !== undefined) {
        next.minVersion = compareSemverLoose(prev.minVersion, layer.updates.minVersion) >= 0
          ? prev.minVersion
          : layer.updates.minVersion
      }
      merged.updates = next
    }
    if (layer.offline?.graceDays !== undefined) {
      const previous = merged.offline?.graceDays
      merged.offline = { graceDays: previous === undefined ? layer.offline.graceDays : Math.min(previous, layer.offline.graceDays) }
    }
    if (layer.agentRuntime !== undefined) {
      const next = { ...merged.agentRuntime }
      if (layer.agentRuntime.python !== undefined) next.python = layer.agentRuntime.python
      if (layer.agentRuntime.packages !== undefined) {
        next.packages = { ...merged.agentRuntime?.packages, ...layer.agentRuntime.packages }
      }
      merged.agentRuntime = next
    }
    if (layer.cua !== undefined) {
      const rankOf = (cua?: ProfileSpec['cua']): number => {
        if (cua === undefined) return 0
        if (cua.disabled === true || cua.mode === 'disabled') return 3
        if (cua.mode === 'approval-required') return 2
        if (cua.mode === 'enabled' || cua.disabled === false) return 1
        return 0
      }
      const nextRank = Math.max(rankOf(merged.cua), rankOf(layer.cua))
      if (nextRank === 3) {
        merged.cua = { disabled: true, mode: 'disabled' }
      } else if (nextRank === 2) {
        merged.cua = { disabled: false, mode: 'approval-required' }
      } else if (nextRank === 1) {
        merged.cua = { disabled: false, mode: 'enabled' }
      }
    }
    if (layer.schedule !== undefined) {
      if (layer.schedule.personalEnabled === false) {
        merged.schedule = { personalEnabled: false }
      } else if (merged.schedule === undefined && layer.schedule.personalEnabled !== undefined) {
        merged.schedule = { personalEnabled: layer.schedule.personalEnabled }
      }
    }
    if (layer.workspace !== undefined) {
      const prev = merged.workspace
      const next: ProfileWorkspacePolicySpec = { ...prev }
      if (layer.workspace.cloudExecutionEnabled === false || prev?.cloudExecutionEnabled === false) {
        next.cloudExecutionEnabled = false
      } else if (layer.workspace.cloudExecutionEnabled === true) {
        next.cloudExecutionEnabled = true
      }
      if (layer.workspace.autoEscalateMode !== undefined) {
        const prevRank = prev?.autoEscalateMode !== undefined ? WORKSPACE_CAPABILITY_RANK[prev.autoEscalateMode] : 0
        const nextRank = WORKSPACE_CAPABILITY_RANK[layer.workspace.autoEscalateMode]
        if (nextRank >= prevRank) next.autoEscalateMode = layer.workspace.autoEscalateMode
      }
      if (layer.workspace.browserPoolMode !== undefined) {
        const prevRank = prev?.browserPoolMode !== undefined ? WORKSPACE_CAPABILITY_RANK[prev.browserPoolMode] : 0
        const nextRank = WORKSPACE_CAPABILITY_RANK[layer.workspace.browserPoolMode]
        if (nextRank >= prevRank) next.browserPoolMode = layer.workspace.browserPoolMode
      }
      if (layer.workspace.vdIdleDemoteMinutes !== undefined) {
        next.vdIdleDemoteMinutes = prev?.vdIdleDemoteMinutes === undefined
          ? layer.workspace.vdIdleDemoteMinutes
          : Math.min(prev.vdIdleDemoteMinutes, layer.workspace.vdIdleDemoteMinutes)
      }
      if (layer.workspace.allowedKinds !== undefined) {
        const base = prev?.allowedKinds ?? [...WEB_WORKSPACE_KINDS]
        const layerSet = new Set(layer.workspace.allowedKinds)
        const intersected = base.filter((k) => layerSet.has(k))
        if (!intersected.includes('web')) intersected.unshift('web')
        next.allowedKinds = intersected
      }
      if (layer.workspace.defaultKind !== undefined) {
        next.defaultKind = layer.workspace.defaultKind
      }
      if (next.allowedKinds !== undefined && !next.allowedKinds.includes('virtual_desktop')) {
        if (next.defaultKind === 'virtual_desktop') delete next.defaultKind
        if (next.autoEscalateMode !== 'disabled') delete next.autoEscalateMode
      }
      if (Object.keys(next).length > 0) {
        merged.workspace = next
      } else {
        delete merged.workspace
      }
    }
    if (layer.im !== undefined) {
      const prev = merged.im
      const next: ProfileImPolicySpec = { ...prev }
      if (layer.im.personalDmMode !== undefined) {
        const prevRank = prev?.personalDmMode !== undefined ? IM_CAPABILITY_RANK[prev.personalDmMode] : 0
        const nextRank = IM_CAPABILITY_RANK[layer.im.personalDmMode]
        if (nextRank >= prevRank) next.personalDmMode = layer.im.personalDmMode
      }
      if (layer.im.personalWeixinMode !== undefined) {
        const prevRank = prev?.personalWeixinMode !== undefined ? IM_CAPABILITY_RANK[prev.personalWeixinMode] : 0
        const nextRank = IM_CAPABILITY_RANK[layer.im.personalWeixinMode]
        if (nextRank >= prevRank) next.personalWeixinMode = layer.im.personalWeixinMode
      }
      if (layer.im.replyBodyMode !== undefined) {
        const prevRank = prev?.replyBodyMode !== undefined ? IM_REPLY_BODY_RANK[prev.replyBodyMode] : 0
        const nextRank = IM_REPLY_BODY_RANK[layer.im.replyBodyMode]
        if (nextRank >= prevRank) next.replyBodyMode = layer.im.replyBodyMode
      }
      if (Object.keys(next).length > 0) {
        merged.im = next
      } else {
        delete merged.im
      }
    }
  }
  const selection = merged.models?.default
  if (merged.models !== undefined && selection !== undefined
    && !merged.models.providers[selection.provider]?.models.some(model => model.id === selection.model)) delete merged.models.default
  // A plugin blocked anywhere is never also required.
  if (merged.plugins?.blocked !== undefined && merged.plugins.required !== undefined) {
    const blocked = new Set(merged.plugins.blocked)
    merged.plugins.required = merged.plugins.required.filter(plugin => !blocked.has(plugin.name))
  }
  return merged
}
