/**
 * What one person's device should hold: the merge of the person's profiles,
 * the gateway key of that device, the tenant revision, signed with the
 * organisation key.
 *
 * Two things are kept apart on purpose:
 *
 * - The **revision** is the tenant's counter. It only orders documents, so a
 *   client never takes an older one for news. It moves on every change
 *   anywhere in the organisation.
 * - The **fingerprint** says what a device should hold: a hash of the
 *   person's merged configuration and of the device's key. It moves only when
 *   that device has something new to apply. "Is this device up to date" and
 *   "should this device be woken" are answered by fingerprints, never by
 *   comparing revisions.
 *
 * Gateway keys belong to a device, not to a person: revoking one device ends
 * its key and leaves the person's other devices alone.
 * @module @dsmatrix/server/compose
 */

import {
  canonicalJson, DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION, LEGACY_TOOL_NAME, mergeProfiles, PROTOCOL_VERSION, signDocument, validateDesiredState,
  type DesiredKnowledgeCreationPolicy, type DesiredState, type DesiredWorkspacePolicy, type EffectiveImPolicy, type ManagedMcpServer, type ManagedSkill, type ModelEntry, type ProfileSpec, type ProfileWorkspacePolicySpec, type SignedDocument, type TaskRunPermissionMode, type WebWorkspaceKind,
} from '@dsmatrix/protocol'
import { expandCapabilities, looksLikeSecretMcpEntry } from '@dsmatrix/security-policy'
import type { ServerConfig } from './config.ts'
import { sha256, type Sealer } from './crypto.ts'
import type { GatewayAdapter } from './gateway.ts'
import { KB_DEVICE_TOKEN_RENEW_BEFORE_MS, KB_TOKEN_CREDENTIAL_REF, type KnowledgeStore } from './knowledge-store.ts'
import { SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS, SKILL_TOKEN_CREDENTIAL_REF, type Market } from './market.ts'
import { hasMaskedMcpSecrets } from './mcp-credentials.ts'
import { MCP_PROXY_PREFIX } from './mcp-proxy.ts'
import type { CatalogModel } from './metering.ts'
import type { SecurityStore } from './security-store.ts'
import { tenantBranding, tenantClientUpdatePolicy, tenantPluginRegistry, type Store, type TenantRecord, type User } from './store.ts'
import type { WebWorkspaceStore } from './web-workspace-store.ts'

/** Reissue a gateway key this long before it expires. */
export const GATEWAY_KEY_RENEW_BEFORE_MS = 3 * 24 * 60 * 60 * 1000
const RENEW_BEFORE_MS = GATEWAY_KEY_RENEW_BEFORE_MS

/** Stands in for the key in a preview: keys exist per device and are never shown. */
const PREVIEW_KEY = 'issued-per-device'
const PUBLIC_FALLBACK_REGISTRIES = ['https://registry.npmjs.org/', 'https://registry.npmmirror.com/']

function dedupeStrings(items: readonly (string | undefined)[]): string[] {
  const out: string[] = []
  for (const item of items) {
    if (typeof item === 'string' && item !== '' && !out.includes(item)) out.push(item)
  }
  return out
}

/** Headers/env often carry tokens, but names alone are not proof; recognise either a sensitive key or a secret-shaped value. */
function looksLikeMcpSecret(key: string, value: string): boolean {
  return looksLikeSecretMcpEntry(key, value)
}

/** Stable UPPER_SNAKE reference for one server field; the hash keeps renamed/case-folded keys from colliding. */
function mcpCredentialName(server: string, key: string): string {
  const clean = (server + '_' + key).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'VALUE'
  const digest = sha256(server + '|' + key).slice(0, 8).toUpperCase()
  return ('MCP_' + clean).slice(0, 54).replace(/_+$/g, '') + '_' + digest
}

/**
 * Move secret-looking MCP env/header values out of the patchable server map and
 * into desired-state credentials. The profile then carries only
 * `${credential:REF}` templates, so the values land in the client's credential
 * store instead of a user-editable YAML file.
 */
function credentialiseMcpSecrets(state: DesiredState): void {
  if (state.mcp === undefined) return
  const credentials = { ...state.credentials }
  state.mcp = state.mcp.map((server) => {
    const next = { ...server }
    const move = (values: Record<string, string> | undefined): Record<string, string> | undefined => {
      if (values === undefined) return undefined
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(values)) {
        if (!looksLikeMcpSecret(key, value)) {
          out[key] = value
          continue
        }
        const ref = mcpCredentialName(server.name, key)
        credentials[ref] = value
        out[key] = '${credential:' + ref + '}'
      }
      return out
    }
    if (server.env !== undefined) next.env = move(server.env)
    if (server.headers !== undefined) next.headers = move(server.headers)
    return next
  })
  if (Object.keys(credentials).length > 0) state.credentials = credentials
}

export function resolveKnowledgeCreationPolicy(
  person: User,
  tenant: Pick<TenantRecord, 'three_admin_mode' | 'kb_space_manager_cross_dept' | 'kb_max_spaces_per_creator'>,
  createdCount: number,
): DesiredKnowledgeCreationPolicy {
  if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'secadmin' || person.role === 'auditor') {
    return { enabled: false, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 0, createdCount: 0 }
  }
  const threeAdminMode = tenant.three_admin_mode !== 0
  if (person.role === 'admin' && !threeAdminMode) {
    return {
      enabled: true,
      allowedSpaceTypes: ['project'],
      crossDeptAllowed: true,
      maxSpacesPerCreator: 0,
      createdCount: Math.max(0, createdCount),
    }
  }
  if (person.role === 'admin') {
    return { enabled: false, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 0, createdCount: 0 }
  }
  return {
    enabled: person.can_create_kb_space === true,
    allowedSpaceTypes: ['project'],
    crossDeptAllowed: tenant.kb_space_manager_cross_dept !== 0,
    maxSpacesPerCreator: tenant.kb_max_spaces_per_creator,
    createdCount: Math.max(0, createdCount),
  }
}

/** Optional sections a client can parse. Older clients reject unknown keys wholesale, so newer sections are capability-gated. */
export interface ComposeCapabilities {
  mcp?: boolean
  branding?: boolean
  modelCapabilities?: boolean
  agentRuntime?: boolean
  extendedRuntimePlatforms?: boolean
  forceUpdates?: boolean
  pluginPolicies?: boolean
  cua?: boolean
  cuaMode?: boolean
  knowledge?: boolean
  knowledgeWorkspace?: boolean
  knowledgeSelfService?: boolean
  skillBlobs?: boolean
  securityPolicy?: boolean
  telemetry?: boolean
  preferences?: boolean
  schedulePolicy?: boolean
  workspacePolicy?: boolean
  remoteApproval?: boolean
}

export interface ResolvedComposeCapabilities {
  readonly mcp: boolean
  readonly branding: boolean
  readonly modelCapabilities: boolean
  readonly agentRuntime: boolean
  readonly extendedRuntimePlatforms: boolean
  readonly forceUpdates: boolean
  readonly pluginPolicies: boolean
  readonly cua: boolean
  readonly cuaMode: boolean
  readonly knowledge: boolean
  readonly knowledgeWorkspace: boolean
  readonly knowledgeSelfService: boolean
  readonly skillBlobs: boolean
  readonly securityPolicy: boolean
  readonly telemetry: boolean
  readonly preferences: boolean
  readonly schedulePolicy: boolean
  readonly workspacePolicy: boolean
  readonly remoteApproval: boolean
}

export function resolveComposeCapabilities(protocol: number): ResolvedComposeCapabilities {
  return {
    mcp: protocol >= 3,
    branding: protocol >= 4,
    modelCapabilities: protocol >= 5,
    agentRuntime: protocol >= 6,
    extendedRuntimePlatforms: protocol >= 13,
    forceUpdates: protocol >= 7,
    pluginPolicies: protocol >= 8,
    cua: protocol >= 8,
    cuaMode: protocol >= 16,
    knowledge: protocol >= 9,
    knowledgeWorkspace: protocol >= 12,
    knowledgeSelfService: protocol >= 17,
    skillBlobs: protocol >= 10,
    securityPolicy: protocol >= 11,
    telemetry: protocol >= 14,
    preferences: protocol >= 15,
    schedulePolicy: protocol >= 16,
    workspacePolicy: protocol >= 18,
    remoteApproval: protocol >= 19,
  }
}

function normalizeComposeCapabilities(capabilities: ComposeCapabilities = {}): ResolvedComposeCapabilities {
  return {
    mcp: capabilities.mcp !== false,
    branding: capabilities.branding !== false,
    modelCapabilities: capabilities.modelCapabilities !== false,
    agentRuntime: capabilities.agentRuntime !== false,
    extendedRuntimePlatforms: capabilities.extendedRuntimePlatforms !== false,
    forceUpdates: capabilities.forceUpdates !== false,
    pluginPolicies: capabilities.pluginPolicies !== false,
    cua: capabilities.cua !== false,
    cuaMode: capabilities.cuaMode === true,
    knowledge: capabilities.knowledge === true,
    knowledgeWorkspace: capabilities.knowledgeWorkspace === true,
    knowledgeSelfService: capabilities.knowledgeSelfService === true,
    skillBlobs: capabilities.skillBlobs === true,
    securityPolicy: capabilities.securityPolicy === true,
    telemetry: capabilities.telemetry === true,
    preferences: capabilities.preferences === true,
    schedulePolicy: capabilities.schedulePolicy === true,
    workspacePolicy: capabilities.workspacePolicy === true,
    remoteApproval: capabilities.remoteApproval === true,
  }
}

function capabilitiesCacheTag(caps: ResolvedComposeCapabilities): string {
  return (caps.mcp ? 'm' : '-')
    + (caps.branding ? 'b' : '-')
    + (caps.modelCapabilities ? 'c' : '-')
    + (caps.agentRuntime ? 'a' : '-')
    + (caps.extendedRuntimePlatforms ? 'r' : '-')
    + (caps.forceUpdates ? 'u' : '-')
    + (caps.pluginPolicies ? 'p' : '-')
    + (caps.cua ? 'd' : '-')
    + (caps.cuaMode ? 'M' : '-')
    + (caps.knowledge ? 'k' : '-')
    + (caps.knowledgeWorkspace ? 'w' : '-')
    + (caps.knowledgeSelfService ? 'P' : '-')
    + (caps.securityPolicy ? 's' : '-')
    + (caps.telemetry ? 't' : '-')
    + (caps.preferences ? 'f' : '-')
    + (caps.schedulePolicy ? 'S' : '-')
    + (caps.workspacePolicy ? 'W' : '-')
    + (caps.remoteApproval ? 'R' : '-')
}

export function resolveDesiredWorkspacePolicy(
  mergedWorkspace: ProfileWorkspacePolicySpec | undefined,
  config: ServerConfig,
): DesiredWorkspacePolicy {
  const orchestratorEnabled = config.orchestrator !== undefined
  const cloudExecutionEnabled = orchestratorEnabled && mergedWorkspace?.cloudExecutionEnabled !== false
  const vdImageConfigured = Boolean(config.orchestrator?.virtualDesktopImage)
  const allowVdByPolicy = mergedWorkspace?.allowedKinds === undefined
    || mergedWorkspace.allowedKinds.includes('virtual_desktop')
  const allowedKinds: WebWorkspaceKind[] = cloudExecutionEnabled && vdImageConfigured && allowVdByPolicy
    ? ['web', 'virtual_desktop']
    : ['web']
  const defaultKind: WebWorkspaceKind = allowedKinds.includes('virtual_desktop') && mergedWorkspace?.defaultKind === 'virtual_desktop'
    ? 'virtual_desktop'
    : 'web'
  const autoEscalate = cloudExecutionEnabled
    && allowedKinds.includes('virtual_desktop')
    && mergedWorkspace?.autoEscalateMode === 'enabled'
  const browserPoolEnabled = config.browserPool !== undefined
    && mergedWorkspace?.browserPoolMode === 'enabled'
  const globalVdIdle = config.orchestrator?.vdIdleDemoteMinutes ?? 15
  const vdIdleDemoteMinutes = Math.max(
    5,
    Math.min(1440, Math.min(mergedWorkspace?.vdIdleDemoteMinutes ?? globalVdIdle, globalVdIdle)),
  )
  return {
    cloudExecutionEnabled,
    defaultKind,
    allowedKinds,
    autoEscalate,
    browserPoolEnabled,
    vdIdleDemoteMinutes,
  }
}

export interface CatalogSnapshot {
  models: CatalogModel[]
  upstreams: Array<{ id: string; name: string; builtin: boolean }>
}

export interface ExpectedDeviceInput {
  id: string
  user_id: string
  protocol?: number | null
  device_kind?: string | null
  remote_dispatch_enabled?: number | boolean | null
  prefetched?: {
    person?: User
    keyCreatedAt: number | null
    keyExpiresAt?: number | null
    kbToken?: { created_at: number; token_hash: string; expires_at?: number | null }
    skillToken?: { created_at: number; token_hash: string; expires_at?: number | null }
  }
}

export interface ComposeForRunOptions {
  readonly runId: string
  readonly targetKind?: 'runner' | 'device'
  readonly protocol?: number
  readonly allowedModels?: readonly string[] | null
  readonly defaultModel?: string | null
  readonly allowedMcpIds?: readonly string[] | null
  readonly allowedSkillIds?: readonly string[] | null
  readonly allowedKbSpaceIds?: readonly string[] | null
  readonly securityProfile?: 'relaxed' | 'standard' | 'strict'
  readonly permissionMode?: TaskRunPermissionMode
  readonly skillBlobs?: boolean
  readonly gatewayKey?: string
  readonly kbRunToken?: string
  readonly issueCredentials?: (scope: {
    allowedModels: string[]
    allowedMcpIds: string[]
    allowedKbSpaceIds: string[]
    needsGatewayKey: boolean
    needsKnowledgeToken: boolean
  }) => Promise<{ gatewayKey?: string; kbRunToken?: string }>
}

export type ComposeForRunResult =
  | {
      ok: true
      signed: SignedDocument<DesiredState>
      state: DesiredState
      allowedModels: string[]
      allowedMcpIds: string[]
      allowedSkillDigests: string[]
      allowedKbSpaceIds: string[]
      securityProfile: 'relaxed' | 'standard' | 'strict'
      needsGatewayKey: boolean
      needsKnowledgeToken: boolean
    }
  | {
      ok: false
      reason: 'no_allowed_models' | 'inline_skills_too_large' | 'invalid_state'
      message: string
    }

const MAX_INLINE_SKILLS_BYTES = 4 * 1024 * 1024
const SECURITY_PROFILE_RANK: Record<'relaxed' | 'standard' | 'strict', number> = {
  relaxed: 1,
  standard: 2,
  strict: 3,
}

export interface Composer {
  /** Without a device this is a preview: nothing is issued, the key is a placeholder. */
  compose(person: User, deviceId?: string, capabilities?: ComposeCapabilities): Promise<DesiredState>
  /** The signed document for a device, and the fingerprint of what it carries. */
  signedFor(person: User, deviceId: string, capabilities?: ComposeCapabilities): Promise<{ signed: SignedDocument<DesiredState>; fingerprint: string }>
  /** Side-effect-free composition narrowed strictly to one TaskRun scope. */
  composeForRun(person: User, options: ComposeForRunOptions): Promise<ComposeForRunResult>
  /** Cached effective hosted workspace & browser pool policy for a person (protocol >= 18). */
  effectiveWorkspacePolicy(person: User): Promise<DesiredWorkspacePolicy>
  /** Effective IM session dispatch policy for a person, narrowed by cloud execution & gateway availability. */
  effectiveImPolicy(person: User): Promise<EffectiveImPolicy>
  /** The fingerprint each device should currently hold. Read-only: issues nothing. */
  expected(devices: ReadonlyArray<ExpectedDeviceInput>): Promise<Map<string, string>>
  /** Resolve a skill bundle by SHA-256 only if it belongs to this person's active desired state. */
  /** Return the skill bundle files for a digest, optionally narrowed to a task run's skill allowlist. */
  skillBundleFor(person: User, sha256Hex: string, allowedSkillIds?: readonly string[] | null): Promise<Record<string, string> | undefined>
  /** End one device's gateway key. */
  revokeDeviceKey(deviceId: string): Promise<void>
  /** End every gateway key of a person. */
  revokeGatewayKey(userId: string): Promise<void>
}

interface Content {
  state: DesiredState
  /** Models routed through the organisation gateway; empty when no key is needed. */
  gatewayModels: string[]
  /** Whether the device needs an organisation gateway key (LLM routes or proxied MCPs). */
  needsGatewayKey: boolean
  /** Whether the device needs an independent device-scoped knowledge base token. */
  needsKnowledgeToken: boolean
  /** Whether the device needs an independent device-scoped skill submission token. */
  needsSkillToken: boolean
  fingerprint: string
}

export function createComposer(
  store: Store,
  config: ServerConfig,
  sealer: Sealer,
  gateway: GatewayAdapter | undefined,
  market?: Market,
  catalogSource?: () => Promise<CatalogSnapshot>,
  publishedClientVersion?: () => Promise<string | undefined>,
  knowledgeStore?: KnowledgeStore,
  securityStore?: SecurityStore,
  webWorkspaceStore?: WebWorkspaceStore,
): Composer {
  /** One entry per person, valid for one tenant revision, market-token rotation bucket, and (for v9+) kb_revision. */
  const MAX_COMPOSE_CACHE = 5_000
  const cache = new Map<string, { revision: number; marketBucket: number; kbRevision: number; content: Content }>()
  const contentInFlight = new Map<string, Promise<Content>>()
  const issuingKeys = new Map<string, Promise<{ key: string; createdAt: number }>>()
  const skillDigests = new WeakMap<Record<string, string>, { sha256: string; fileCount: number; totalBytes: number }>()
  let cacheScope = ''

  function skillBundleMeta(files: Record<string, string>): { sha256: string; fileCount: number; totalBytes: number } {
    let cached = skillDigests.get(files)
    if (cached === undefined) {
      let totalBytes = 0
      for (const content of Object.values(files)) totalBytes += Buffer.byteLength(content, 'utf8')
      cached = {
        sha256: sha256(canonicalJson(files)),
        fileCount: Object.keys(files).length,
        totalBytes,
      }
      skillDigests.set(files, cached)
    }
    return cached
  }

  /** The person's configuration without credentials. Pure: nothing is issued or written. */
  async function content(person: User, caps: ResolvedComposeCapabilities): Promise<Content> {
    const {
      mcp: includeMcp,
      branding: includeBranding,
      modelCapabilities: includeModelCapabilities,
      agentRuntime: includeAgentRuntime,
      extendedRuntimePlatforms: includeExtendedRuntimePlatforms,
      forceUpdates: includeForceUpdates,
      pluginPolicies: includePluginPolicies,
      cua: includeCua,
      cuaMode: includeCuaMode,
      knowledge: includeKnowledge,
      knowledgeWorkspace: includeKnowledgeWorkspace,
      knowledgeSelfService: includeKnowledgeSelfService,
      securityPolicy: includeSecurityPolicy,
      preferences: includePreferences,
      schedulePolicy: includeSchedulePolicy,
      workspacePolicy: includeWorkspacePolicy,
    } = caps
    const cacheVer = store.cacheVersion()
    const tenant = await store.tenant()
    const marketBucket = market === undefined ? 0 : market.tokenBucket()
    const scope = String(tenant.config_revision) + '|' + String(marketBucket) + '|' + String(cacheVer)
    if (scope !== cacheScope) {
      cache.clear()
      cacheScope = scope
    }
    const cacheKey = person.id + '|' + (person.department_id ?? '') + '|' + capabilitiesCacheTag(caps)
    const cached = cache.get(cacheKey)
    const kbRevision = includeKnowledge ? tenant.kb_revision : 0
    if (cached !== undefined && cached.revision === tenant.config_revision && cached.marketBucket === marketBucket && (!includeKnowledge || cached.kbRevision === kbRevision)) {
      cache.delete(cacheKey)
      cache.set(cacheKey, cached)
      return cached.content
    }
    const flightKey = scope + '|' + String(kbRevision) + '|' + cacheKey
    const running = contentInFlight.get(flightKey)
    if (running !== undefined) return running
    const task = (async (): Promise<Content> => {
    const layers = await store.profilesFor(person)
    // The market goes under every profile: a profile's skill of the same name
    // wins, and its blocked plugins only add to the market's.
    const fromMarket = market === undefined ? undefined : await market.forPerson(person, scope)
    const orgPluginSettings = tenantPluginRegistry(tenant)
    const orgUpdatePolicy = tenantClientUpdatePolicy(tenant)
    const publicBase = config.publicUrl.replace(/\/$/, '')
    const base: ProfileSpec = {}
    if (orgUpdatePolicy.mode === 'hosted') {
      const publishedVer = publishedClientVersion === undefined ? undefined : await publishedClientVersion()
      const updates: NonNullable<ProfileSpec['updates']> = {
        feedUrl: publicBase + '/v1/client-updates/dsmatrix-latest.json',
        autoCheck: orgUpdatePolicy.autoCheck ?? true,
      }
      // Only enforce mandatory updates in hosted mode when a downloadable release is actually published;
      // otherwise dsmatrix-latest.json serves 0.0.0 and clients should stay on their current version.
      if (orgUpdatePolicy.force && publishedVer !== undefined) {
        updates.force = true
        updates.minVersion = orgUpdatePolicy.minVersion ?? publishedVer
      }
      base.updates = updates
    } else {
      const updates: NonNullable<ProfileSpec['updates']> = {}
      if (orgUpdatePolicy.autoCheck !== undefined) updates.autoCheck = orgUpdatePolicy.autoCheck
      if (orgUpdatePolicy.force) {
        updates.force = true
        if (orgUpdatePolicy.minVersion !== undefined) updates.minVersion = orgUpdatePolicy.minVersion
      }
      if (Object.keys(updates).length > 0) base.updates = updates
    }
    if (fromMarket !== undefined || orgPluginSettings.registry !== undefined || orgPluginSettings.fallbackRegistries !== undefined) {
      const plugins: NonNullable<ProfileSpec['plugins']> = {}
      if (fromMarket?.indexUrl !== undefined) plugins.indexes = [fromMarket.indexUrl]
      if (fromMarket !== undefined && fromMarket.blocked.length > 0) plugins.blocked = fromMarket.blocked
      if (orgPluginSettings.registry !== undefined) plugins.registry = orgPluginSettings.registry
      if (orgPluginSettings.fallbackRegistries !== undefined) plugins.fallbackRegistries = orgPluginSettings.fallbackRegistries
      if (Object.keys(plugins).length > 0) base.plugins = plugins
    }
    if (fromMarket !== undefined) {
      if (fromMarket.skills.length > 0) base.skills = fromMarket.skills
      if (fromMarket.mcp.length > 0) base.mcp = fromMarket.mcp
    }
    const merged = mergeProfiles([base, ...layers.map(({ spec: { mcp: inlineMcp, mcpLibrary, skills: inlineSkills, skillLibrary, knowledgeLibrary: _knowledgeLibrary, im: _im, ...spec } }) => {
      const mcp: ManagedMcpServer[] = []
      for (const id of mcpLibrary ?? []) {
        const config = fromMarket?.mcpById.get(id)
        if (config !== undefined) mcp.push(config)
      }
      for (const config of inlineMcp ?? []) {
        // Older library pickers saved a masked copy. Use the entire current library
        // entry, so a changed token cannot be sent to a stale endpoint.
        const resolved = hasMaskedMcpSecrets(config) ? fromMarket?.mcpById.get(config.name) : config
        if (resolved !== undefined) mcp.push(resolved)
      }
      const skills: ManagedSkill[] = []
      for (const id of skillLibrary ?? []) {
        const resolved = fromMarket?.skillsById.get(id)
        if (resolved !== undefined) skills.push(resolved)
      }
      for (const entry of inlineSkills ?? []) skills.push(entry)
      return { ...spec, ...mcp.length > 0 && { mcp }, ...skills.length > 0 && { skills } }
    })])
    if (!includePluginPolicies && merged.plugins?.required !== undefined) {
      const legacyRequired = merged.plugins.required
        .filter(plugin => plugin.policy !== 'manual')
        .map(({ name, spec }) => ({ name, spec }))
      if (legacyRequired.length > 0) merged.plugins.required = legacyRequired
      else delete merged.plugins.required
      if (Object.keys(merged.plugins).length === 0) delete merged.plugins
    }
    if (fromMarket !== undefined) {
      const hostedUrl = fromMarket.registryUrl
      const required = merged.plugins?.required ?? []
      const needsHostedForRequired = hostedUrl !== undefined && required.some((req) => {
        const prefix = req.name + '@'
        if (!req.spec.startsWith(prefix)) return false
        const version = req.spec.slice(prefix.length)
        return fromMarket.hostedNames.has(req.name) && fromMarket.hostedVersions.get(req.name)?.has(version) === true
      })
      const requiredCustomRegistries = dedupeStrings(required.map(req => fromMarket.approvedRegistries.get(req.name)))
      if (needsHostedForRequired && hostedUrl !== undefined) {
        merged.plugins ??= {}
        if (merged.plugins.registry === undefined) {
          merged.plugins.registry = hostedUrl
          merged.plugins.fallbackRegistries = (
            merged.plugins.fallbackRegistries === undefined
              ? dedupeStrings([...requiredCustomRegistries, ...PUBLIC_FALLBACK_REGISTRIES])
              : dedupeStrings([...merged.plugins.fallbackRegistries, ...requiredCustomRegistries])
          ).filter(url => url !== hostedUrl)
        } else if (merged.plugins.registry === orgPluginSettings.registry) {
          const prevRegistry = merged.plugins.registry
          merged.plugins.registry = hostedUrl
          merged.plugins.fallbackRegistries = dedupeStrings([
            prevRegistry,
            ...(merged.plugins.fallbackRegistries ?? []),
            ...requiredCustomRegistries,
          ]).filter(url => url !== hostedUrl)
        } else {
          const primary = merged.plugins.registry
          merged.plugins.fallbackRegistries = dedupeStrings([
            hostedUrl,
            ...(merged.plugins.fallbackRegistries ?? []),
            ...requiredCustomRegistries,
          ]).filter(url => url !== primary)
        }
      } else if (requiredCustomRegistries.length > 0) {
        merged.plugins ??= {}
        if (merged.plugins.registry === undefined && merged.plugins.fallbackRegistries === undefined) {
          merged.plugins.fallbackRegistries = dedupeStrings([...requiredCustomRegistries, ...PUBLIC_FALLBACK_REGISTRIES])
        } else {
          const primary = merged.plugins.registry
          merged.plugins.fallbackRegistries = dedupeStrings([
            ...(merged.plugins.fallbackRegistries ?? []),
            ...requiredCustomRegistries,
          ]).filter(url => url !== primary)
        }
      }
    }
    // Managed MCP arrived after protocol 2 clients. Those clients validate the
    // document closed-world and would reject every setting if this optional key
    // were present, so the server strips the section for them per device.
    if (!includeMcp) delete merged.mcp
    if (!includeAgentRuntime) {
      delete merged.agentRuntime
    } else if (!includeExtendedRuntimePlatforms && merged.agentRuntime?.packages !== undefined) {
      const legacyPackages = { ...merged.agentRuntime.packages }
      delete legacyPackages['mac-x64']
      delete legacyPackages['linux-x64']
      if (Object.keys(legacyPackages).length > 0) {
        merged.agentRuntime = { ...merged.agentRuntime, packages: legacyPackages }
      } else {
        const { packages: _dropped, ...restRuntime } = merged.agentRuntime
        if (Object.keys(restRuntime).length > 0) merged.agentRuntime = restRuntime
        else delete merged.agentRuntime
      }
    }
    if (!includeForceUpdates && merged.updates !== undefined) {
      delete merged.updates.force
      delete merged.updates.minVersion
      if (Object.keys(merged.updates).length === 0) delete merged.updates
    }
    let hasProxiedMcp = false
    if (merged.mcp !== undefined && fromMarket !== undefined && fromMarket.proxiedMcpIds.size > 0) {
      const publicBase = config.publicUrl.replace(/\/$/, '')
      const rewritten: ManagedMcpServer[] = []
      for (const server of merged.mcp) {
        if (fromMarket.proxiedMcpIds.has(server.name)) {
          if (config.gateway.kind === 'direct' && server.transport === 'streamable-http') {
            rewritten.push({
              name: server.name,
              transport: 'streamable-http',
              url: publicBase + MCP_PROXY_PREFIX + '/' + encodeURIComponent(server.name),
              headers: { Authorization: 'Bearer ${credential:' + config.gateway.credential + '}' },
              ...server.enabled !== undefined && { enabled: server.enabled },
            })
            hasProxiedMcp = true
          }
          // Security invariant: never fall back to sending upstream URL/headers for proxied MCPs.
          continue
        }
        rewritten.push(server)
      }
      if (rewritten.length > 0) merged.mcp = rewritten
      else delete merged.mcp
    }
    if (merged.models !== undefined) {
      const snapshot = catalogSource === undefined ? undefined : await catalogSource()
      const catalogById = snapshot === undefined ? undefined : new Map(snapshot.models.map(model => [model.id, model]))
      const upstreamNames = snapshot === undefined ? undefined
        : new Map(snapshot.upstreams.map(upstream => [upstream.id, upstream.builtin ? '默认服务商' : upstream.name]))
      const stripUnsupported = (entry: ModelEntry): ModelEntry => {
        if (includeModelCapabilities) return entry
        const { input: _input, reasoningEfforts: _reasoning, ...legacy } = entry
        return legacy
      }
      const nextProviders: NonNullable<DesiredState['models']>['providers'] = {}
      for (const [key, route] of Object.entries(merged.models.providers)) {
        if (config.gateway.kind === 'direct' && snapshot !== undefined && catalogById !== undefined && upstreamNames !== undefined && route.credential === config.gateway.credential) {
          const activeModels: ModelEntry[] = []
          for (const entry of route.models) {
            const cat = catalogById.get(entry.id)
            if (cat === undefined) {
              activeModels.push(stripUnsupported(entry))
              continue
            }
            if (!cat.enabled) continue
            const hasDupName = snapshot.models.some(other => other.name === cat.name && other.upstreamId !== cat.upstreamId)
            const displayName = hasDupName ? cat.name + ' / ' + (upstreamNames.get(cat.upstreamId) ?? cat.upstreamId) : cat.name
            const synced: ModelEntry = {
              id: cat.id,
              name: displayName,
              ...cat.contextWindow !== null && { contextWindow: cat.contextWindow },
              ...cat.maxTokens !== null && { maxTokens: cat.maxTokens },
              ...includeModelCapabilities && { input: [...cat.input] },
              ...includeModelCapabilities && cat.reasoningEfforts !== null && {
                reasoningEfforts: cat.reasoningEfforts === false ? false : { ...cat.reasoningEfforts },
              },
            }
            activeModels.push(synced)
          }
          if (activeModels.length > 0) nextProviders[key] = { ...route, models: activeModels }
        } else {
          nextProviders[key] = { ...route, models: route.models.map(stripUnsupported) }
        }
      }
      const providerEntries = Object.entries(nextProviders)
      if (providerEntries.length === 0) {
        delete merged.models
      } else {
        merged.models = { ...merged.models, providers: nextProviders }
        const def = merged.models.default
        if (def !== undefined) {
          const defProvider = nextProviders[def.provider]
          const defAlive = defProvider?.models.some(model => model.id === def.model) === true
          if (!defAlive) {
            const fallbackModel = defProvider?.models[0]?.id ?? providerEntries[0]?.[1].models[0]?.id
            const fallbackProvider = defProvider !== undefined ? def.provider : providerEntries[0]?.[0]
            if (fallbackProvider !== undefined && fallbackModel !== undefined) {
              merged.models.default = { provider: fallbackProvider, model: fallbackModel }
            } else {
              delete merged.models.default
            }
          }
        }
      }
    }
    const { securityProfile: mergedSecurityProfile, workspace: mergedWorkspacePolicy, ...mergedStateFields } = merged
    let desiredSecurity: DesiredState['security']
    let resolvedMcpPolicy = mergedStateFields.mcpPolicy
    if (securityStore !== undefined) {
      const resolvedSec = await securityStore.effectiveClientSecurity(person, mergedSecurityProfile)
      desiredSecurity = resolvedSec.security
      if (!resolvedSec.mcpAllowUserDefined) {
        resolvedMcpPolicy = { allowUserDefined: false }
      }
    }
    // Strip protocol v11 fields for legacy (< 11) clients and filter expanded tool names through LEGACY_TOOL_NAME.
    if (!includeSecurityPolicy) {
      desiredSecurity = undefined
      resolvedMcpPolicy = undefined
      delete mergedStateFields.mcpPolicy
      if (mergedStateFields.tools !== undefined) {
        const expanded = [
          ...expandCapabilities(mergedStateFields.tools.denyCapabilities),
          ...(mergedStateFields.tools.deny ?? []),
        ]
        const legacyDeny = [...new Set(expanded.filter(name => LEGACY_TOOL_NAME.test(name)))]
        const nextTools: NonNullable<DesiredState['tools']> = {}
        if (legacyDeny.length > 0) nextTools.deny = legacyDeny
        if (mergedStateFields.tools.message !== undefined) nextTools.message = mergedStateFields.tools.message
        if (Object.keys(nextTools).length > 0) mergedStateFields.tools = nextTools
        else delete mergedStateFields.tools
      }
    } else {
      if (resolvedMcpPolicy !== undefined) mergedStateFields.mcpPolicy = resolvedMcpPolicy
    }
    if (!includeCua) {
      delete mergedStateFields.cua
    } else {
      // Sync CUA plugin disable when desktop-automation capability or both CUA tools are denied.
      const deniedCaps = mergedStateFields.tools?.denyCapabilities ?? []
      const deniedList = mergedStateFields.tools?.deny ?? []
      const forcedDisabled = deniedCaps.includes('desktop-automation')
        || (deniedList.includes('cua') && deniedList.includes('cua_run_code'))
      const effectiveDisabled = forcedDisabled
        || mergedStateFields.cua?.disabled === true
        || mergedStateFields.cua?.mode === 'disabled'
      if (effectiveDisabled) {
        mergedStateFields.cua = includeCuaMode
          ? { disabled: true, mode: 'disabled' }
          : { disabled: true }
      } else if (mergedStateFields.cua !== undefined) {
        if (includeCuaMode) {
          const mode = mergedStateFields.cua.mode ?? 'enabled'
          mergedStateFields.cua = { disabled: false, mode }
        } else {
          // Protocol < 16 clients reject unknown `cua.mode`; omit when CUA is not disabled.
          delete mergedStateFields.cua
        }
      }
    }
    if (!includeSchedulePolicy) {
      delete mergedStateFields.schedule
    }
    const branding = includeBranding ? tenantBranding(tenant) : undefined
    let desiredPreferences: DesiredState['preferences']
    if (includePreferences && webWorkspaceStore !== undefined && person.account_kind === 'human') {
      const prefs = await webWorkspaceStore.getPreferences(person.id)
      if (prefs.updatedAt !== null || prefs.manualPlugins.length > 0 || prefs.defaultModel !== null || Object.keys(prefs.uiPrefs).length > 0) {
        desiredPreferences = {
          manualPlugins: prefs.manualPlugins,
          defaultModel: prefs.defaultModel,
          uiPrefs: prefs.uiPrefs,
          ...(prefs.updatedAt !== null ? { updatedAt: prefs.updatedAt } : {}),
        }
      }
    }
    let desiredWorkspace = includeWorkspacePolicy
      ? resolveDesiredWorkspacePolicy(mergedWorkspacePolicy, config)
      : undefined
    if (desiredWorkspace !== undefined && desiredWorkspace.browserPoolEnabled) {
      const deniedCaps = mergedStateFields.tools?.denyCapabilities ?? []
      const deniedTools = mergedStateFields.tools?.deny ?? []
      if (deniedCaps.includes('network') || deniedTools.includes('dsmatrix_browser_navigate')) {
        desiredWorkspace = { ...desiredWorkspace, browserPoolEnabled: false }
      }
    }
    const state: DesiredState = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: tenant.config_revision,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      organization: { id: tenant.id, name: tenant.name },
      allowPersonal: tenant.allow_personal !== 0,
      ...branding !== undefined && { branding },
      source: { profiles: layers.map(layer => ({ id: layer.id, version: layer.version })) },
      ...mergedStateFields,
      ...desiredSecurity !== undefined && { security: desiredSecurity },
      ...desiredPreferences !== undefined && { preferences: desiredPreferences },
      ...desiredWorkspace !== undefined && { workspace: desiredWorkspace },
    }
    credentialiseMcpSecrets(state)
    let needsKnowledgeToken = false
    if (includeKnowledge && knowledgeStore !== undefined && person.role !== 'secadmin') {
      const profileSpaceIds = new Map<string, string[]>()
      for (const layer of layers) {
        for (const entry of layer.spec.knowledgeLibrary ?? []) {
          const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
          const prefixes = profileSpaceIds.get(ref.spaceId) ?? []
          prefixes.push(ref.pathPrefix ?? '')
          profileSpaceIds.set(ref.spaceId, prefixes)
        }
      }
      const userSpaces = await knowledgeStore.resolveUserSpaces(
        person,
        person.account_kind === 'service' ? undefined : profileSpaceIds,
        { includeDocuments: true, includeStats: false },
      )
      let creationPolicy: DesiredKnowledgeCreationPolicy | undefined
      if (includeKnowledgeSelfService && person.account_kind === 'human' && person.status === 'active' && person.role !== 'auditor') {
        const createdCount = await knowledgeStore.countActiveSpacesCreatedBy(person.id)
        creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
      }
      if (userSpaces.length > 0 || (includeKnowledgeSelfService && creationPolicy?.enabled === true)) {
        const maxFileBytes = tenant.kb_max_file_bytes ?? config.knowledgeMaxFileBytes
        const maxLocalBytes = Math.min(107_374_182_400, Math.max(maxFileBytes, tenant.kb_storage_quota_bytes ?? config.knowledgeDefaultQuotaBytes))
        const managedSpaces = knowledgeStore.toManagedSpaces(userSpaces).map((space) => {
          if (includeKnowledgeWorkspace && includeKnowledgeSelfService) return space
          const next = { ...space }
          if (!includeKnowledgeWorkspace) {
            Reflect.deleteProperty(next, 'spaceType')
            Reflect.deleteProperty(next, 'isManager')
          }
          if (!includeKnowledgeSelfService) {
            Reflect.deleteProperty(next, 'description')
          }
          return next
        })
        state.knowledge = {
          serverUrl: publicBase,
          credential: KB_TOKEN_CREDENTIAL_REF,
          spaces: managedSpaces,
          maxFileBytes,
          maxLocalBytes,
          ...(includeKnowledgeSelfService && creationPolicy !== undefined ? { creationPolicy } : {}),
        }
        needsKnowledgeToken = true
      }
    }
    const routes = Object.values(state.models?.providers ?? {}).filter(route => route.credential === config.gateway.credential)
    const gatewayModels = gateway === undefined ? [] : [...new Set(routes.flatMap(route => route.models.map(model => model.id)))]
    const needsGatewayKey = gateway !== undefined && (gatewayModels.length > 0 || hasProxiedMcp)
    const needsSkillToken = market !== undefined
    const fingerprintSkills = state.skills?.map((skill) => {
      if (skill.files === undefined) {
        return { name: skill.name, digest: skill.bundle?.sha256 ?? '' }
      }
      return { name: skill.name, digest: skillBundleMeta(skill.files).sha256 }
    })
    const result: Content = {
      state, gatewayModels, needsGatewayKey, needsKnowledgeToken, needsSkillToken,
      // Everything but the two fields that change without the configuration changing.
      fingerprint: sha256(canonicalJson({ ...state, skills: fingerprintSkills, revision: 0, issuedAt: '' })),
    }
    const previewCredentials = {
      ...state.credentials,
      ...(needsGatewayKey ? { [config.gateway.credential]: PREVIEW_KEY } : {}),
      ...(needsKnowledgeToken ? { [KB_TOKEN_CREDENTIAL_REF]: PREVIEW_KEY } : {}),
      ...(needsSkillToken ? { [SKILL_TOKEN_CREDENTIAL_REF]: PREVIEW_KEY } : {}),
    }
    const baseChecked = validateDesiredState(needsGatewayKey || needsKnowledgeToken || needsSkillToken
      ? { ...state, credentials: previewCredentials }
      : state)
    if (!baseChecked.ok) throw new Error('composed state is invalid at ' + baseChecked.path + ': ' + baseChecked.reason)
    if (scope === cacheScope && store.cacheVersion() === cacheVer) {
      const existing = cache.get(cacheKey)
      const keepNewer = existing !== undefined
        && existing.revision === tenant.config_revision
        && existing.marketBucket === marketBucket
        && existing.kbRevision > kbRevision
      if (!keepNewer) {
        if (cache.size >= MAX_COMPOSE_CACHE && existing === undefined) {
          const oldest = cache.keys().next().value
          if (oldest !== undefined) cache.delete(oldest)
        }
        cache.set(cacheKey, { revision: tenant.config_revision, marketBucket, kbRevision, content: result })
      }
    }
    return result
    })()
    contentInFlight.set(flightKey, task)
    try {
      return await task
    } finally {
      contentInFlight.delete(flightKey)
    }
  }

  interface KeyRow { key_sealed: string; expires_at: number | null; created_at: number }

  async function keyRow(deviceId: string): Promise<KeyRow | undefined> {
    if (gateway === undefined) return undefined
    return store.db.get<KeyRow>(
      'SELECT key_sealed, expires_at, created_at FROM device_keys WHERE tenant_id = $1 AND device_id = $2 AND gateway = $3', [store.tenantId, deviceId, gateway.kind])
  }

  /** The device's key, issued on first need and renewed shortly before it expires. */
  async function ensureDeviceKey(person: User, deviceId: string, models: string[]): Promise<{ key: string; createdAt: number }> {
    if (gateway === undefined) throw new Error('no gateway configured')
    const inflight = issuingKeys.get(deviceId)
    if (inflight !== undefined) return inflight
    // Keep get -> create -> set in one synchronous turn so concurrent first pulls share one gateway.issue() call.
    const work = (async (): Promise<{ key: string; createdAt: number }> => {
      const current = await keyRow(deviceId)
      if (current !== undefined && (current.expires_at === null || current.expires_at - Date.now() > RENEW_BEFORE_MS)) {
        return { key: sealer.open(current.key_sealed), createdAt: current.created_at }
      }
      const issued = await gateway.issue(person, models, deviceId)
      // Replace the stored key only after the previous one is gone from the
      // gateway. LiteLLM does not consult device/member status, so an old virtual
      // key that is no longer in `device_keys` would survive revokeDeviceKey.
      if (current !== undefined) {
        try {
          await gateway.revoke(sealer.open(current.key_sealed))
        } catch (error) {
          await gateway.revoke(issued.key).catch(() => undefined)
          await store.audit({ actorType: 'system', action: 'gateway.key.revoke_failed', target: deviceId, detail: { gateway: gateway.kind, user: person.id } })
          if (current.expires_at === null || current.expires_at > Date.now()) {
            return { key: sealer.open(current.key_sealed), createdAt: current.created_at }
          }
          throw error
        }
      }
      const createdAt = Date.now()
      try {
        await store.db.run(
          `INSERT INTO device_keys (tenant_id, device_id, user_id, gateway, key_sealed, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant_id, device_id, gateway) DO UPDATE SET
             user_id = EXCLUDED.user_id,
             key_sealed = EXCLUDED.key_sealed,
             expires_at = EXCLUDED.expires_at,
             created_at = EXCLUDED.created_at`,
          [store.tenantId, deviceId, person.id, gateway.kind, sealer.seal(issued.key), issued.expiresAt ?? null, createdAt],
        )
      } catch (error) {
        await gateway.revoke(issued.key).catch(() => undefined)
        throw error
      }
      await store.audit({ actorType: 'system', action: 'gateway.key.issued', target: deviceId, detail: { gateway: gateway.kind, user: person.id, models } })
      return { key: issued.key, createdAt }
    })()
    issuingKeys.set(deviceId, work)
    try {
      return await work
    } finally {
      if (issuingKeys.get(deviceId) === work) issuingKeys.delete(deviceId)
    }
  }

  /** A device's fingerprint: the person's configuration, and which keys the device was given. */
  function deviceFingerprint(
    configuration: Content,
    key: { created_at: number } | undefined,
    kbToken: { created_at: number; token_hash?: string } | undefined,
    skillToken: { created_at: number; token_hash?: string } | undefined,
    deviceModeTag = '',
  ): string {
    const gatewayPart = !configuration.needsGatewayKey
      ? ''
      : key !== undefined
        ? String(key.created_at)
        : 'pending'
    const kbPart = !configuration.needsKnowledgeToken
      ? ''
      : kbToken !== undefined
        ? (kbToken.token_hash !== undefined && kbToken.token_hash !== '' ? kbToken.token_hash.slice(0, 16) : String(kbToken.created_at))
        : 'pending'
    const skillPart = !configuration.needsSkillToken
      ? ''
      : skillToken !== undefined
        ? (skillToken.token_hash !== undefined && skillToken.token_hash !== '' ? skillToken.token_hash.slice(0, 16) : String(skillToken.created_at))
        : 'pending'
    return sha256(configuration.fingerprint + '|' + gatewayPart + (kbPart === '' ? '' : '|' + kbPart) + (skillPart === '' ? '' : '|s:' + skillPart) + deviceModeTag)
  }

  function computeDeviceModeTag(
    cuaModeSupported: boolean,
    deviceKind: string | null | undefined,
    remoteDispatchEnabled: number | boolean | null | undefined,
    stateCua: DesiredState['cua'],
  ): string {
    if (!cuaModeSupported) return ''
    const isEverydayDesktopRemote = (deviceKind ?? 'desktop') === 'desktop'
      && (remoteDispatchEnabled === true || Number(remoteDispatchEnabled ?? 0) === 1)
    if (isEverydayDesktopRemote && stateCua?.disabled !== true && stateCua?.mode !== 'disabled') {
      return '|d_cua:ar'
    }
    return ''
  }

  async function buildState(person: User, deviceId: string | undefined, capabilities: ComposeCapabilities = {}): Promise<{ state: DesiredState; configuration: Content; keyCreatedAt: number | undefined; kbToken: { created_at: number; token_hash?: string } | undefined; skillToken: { created_at: number; token_hash?: string } | undefined; deviceModeTag: string }> {
    const resolvedCaps = normalizeComposeCapabilities(capabilities)
    const configuration = await content(person, resolvedCaps)
    // A fresh object each time: the cached one must not pick up a device's key or bundle projection.
    const state: DesiredState = { ...configuration.state, issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }
    let deviceModeTag = ''
    if (deviceId !== undefined && resolvedCaps.cuaMode) {
      const devMeta = await store.db.get<{ device_kind: string | null; remote_dispatch_enabled: number | null }>(
        'SELECT device_kind, remote_dispatch_enabled FROM devices WHERE tenant_id = $1 AND id = $2',
        [store.tenantId, deviceId],
      )
      deviceModeTag = computeDeviceModeTag(true, devMeta?.device_kind, devMeta?.remote_dispatch_enabled, state.cua)
      if (deviceModeTag === '|d_cua:ar') {
        state.cua = { disabled: false, mode: 'approval-required' }
      }
    }
    if (resolvedCaps.skillBlobs && state.skills !== undefined) {
      state.skills = state.skills.map((skill) => {
        if (skill.files === undefined) return skill
        return { name: skill.name, bundle: skillBundleMeta(skill.files) }
      })
    }
    let keyCreatedAt: number | undefined
    let kbToken: { created_at: number; token_hash?: string } | undefined
    let skillToken: { created_at: number; token_hash?: string } | undefined
    if (configuration.needsGatewayKey) {
      if (deviceId === undefined) {
        state.credentials = { ...state.credentials, [config.gateway.credential]: PREVIEW_KEY }
      } else {
        const issued = await ensureDeviceKey(person, deviceId, configuration.gatewayModels)
        if (typeof issued.key !== 'string' || issued.key === '') throw new Error('composed state is invalid at $.credentials: empty gateway key')
        state.credentials = { ...state.credentials, [config.gateway.credential]: issued.key }
        keyCreatedAt = issued.createdAt
      }
    }
    if (configuration.needsKnowledgeToken && knowledgeStore !== undefined) {
      if (deviceId === undefined) {
        state.credentials = { ...state.credentials, [KB_TOKEN_CREDENTIAL_REF]: PREVIEW_KEY }
      } else {
        const issued = await knowledgeStore.ensureDeviceToken(deviceId, person.id)
        state.credentials = { ...state.credentials, [KB_TOKEN_CREDENTIAL_REF]: issued.token }
        kbToken = { created_at: issued.createdAt, token_hash: issued.tokenHash }
      }
    }
    if (configuration.needsSkillToken && market !== undefined) {
      if (deviceId === undefined) {
        state.credentials = { ...state.credentials, [SKILL_TOKEN_CREDENTIAL_REF]: PREVIEW_KEY }
      } else {
        const issued = await market.ensureSkillDeviceToken(deviceId, person.id)
        state.credentials = { ...state.credentials, [SKILL_TOKEN_CREDENTIAL_REF]: issued.token }
        skillToken = { created_at: issued.createdAt, token_hash: issued.tokenHash }
      }
    }
    return { state, configuration, keyCreatedAt, kbToken, skillToken, deviceModeTag }
  }

  async function compose(person: User, deviceId?: string, capabilities: ComposeCapabilities = {}): Promise<DesiredState> {
    return (await buildState(person, deviceId, capabilities)).state
  }

  async function revoke(rows: Array<{ key_sealed: string }>): Promise<void> {
    if (gateway === undefined) return
    for (const row of rows) await gateway.revoke(sealer.open(row.key_sealed))
  }

  return {
    compose,
    async signedFor(person, deviceId, capabilities) {
      const { state, configuration, keyCreatedAt, kbToken, skillToken, deviceModeTag } = await buildState(person, deviceId, capabilities)
      const key = await store.signingKey()
      return {
        signed: signDocument(state, key.privateKey, key.record.keyId),
        fingerprint: deviceFingerprint(
          configuration,
          keyCreatedAt === undefined ? undefined : { created_at: keyCreatedAt },
          kbToken,
          skillToken,
          deviceModeTag,
        ),
      }
    },
    async skillBundleFor(person, sha256Hex, allowedSkillIds) {
      const configuration = await content(person, resolveComposeCapabilities(PROTOCOL_VERSION))
      const allowSet = allowedSkillIds !== undefined && allowedSkillIds !== null
        ? new Set(allowedSkillIds)
        : undefined
      for (const skill of configuration.state.skills ?? []) {
        if (allowSet !== undefined && !allowSet.has(skill.name)) continue
        if (skill.files === undefined) continue
        if (skillBundleMeta(skill.files).sha256 === sha256Hex) return skill.files
      }
      return undefined
    },
    async composeForRun(person, options) {
      const fullCaps = resolveComposeCapabilities(PROTOCOL_VERSION)
      const configuration = await content(person, fullCaps)
      const cloned = structuredClone(configuration.state)
      cloned.issuedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')

      // 1. Models intersection (fail-closed if empty).
      const allowedModelFilter = options.allowedModels !== undefined && options.allowedModels !== null
        ? new Set(options.allowedModels)
        : undefined
      let finalModels: string[] = []
      if (cloned.models !== undefined) {
        const nextProviders: Record<string, typeof cloned.models.providers[string]> = {}
        for (const [key, route] of Object.entries(cloned.models.providers)) {
          const kept = allowedModelFilter === undefined
            ? route.models
            : route.models.filter(m => allowedModelFilter.has(m.id))
          if (kept.length > 0) {
            nextProviders[key] = { ...route, models: kept }
            for (const m of kept) finalModels.push(m.id)
          }
        }
        finalModels = [...new Set(finalModels)]
        if (finalModels.length === 0) {
          return {
            ok: false,
            reason: 'no_allowed_models',
            message: 'Effective model intersection for this task run is empty.',
          }
        }
        let nextDefault = cloned.models.default
        if (options.defaultModel !== undefined && options.defaultModel !== null && options.defaultModel !== '') {
          for (const [providerKey, route] of Object.entries(nextProviders)) {
            if (route.models.some(m => m.id === options.defaultModel)) {
              nextDefault = { provider: providerKey, model: options.defaultModel }
              break
            }
          }
        }
        if (nextDefault === undefined || !nextProviders[nextDefault.provider]?.models.some(m => m.id === nextDefault?.model)) {
          const firstProvider = Object.keys(nextProviders)[0]
          const firstModel = firstProvider !== undefined ? nextProviders[firstProvider]?.models[0]?.id : undefined
          nextDefault = firstProvider !== undefined && firstModel !== undefined
            ? { provider: firstProvider, model: firstModel }
            : undefined
        }
        cloned.models = {
          providers: nextProviders,
          ...(nextDefault !== undefined ? { default: nextDefault } : {}),
        }
      } else {
        return {
          ok: false,
          reason: 'no_allowed_models',
          message: 'No model routes are available for this service account.',
        }
      }

      // 2. MCP intersection: `null` inherits personal subscriptions; omitted defaults to empty set for org jobs.
      const nextMcp = options.allowedMcpIds === null
        ? [...(cloned.mcp ?? [])]
        : (cloned.mcp ?? []).filter(entry => new Set(options.allowedMcpIds ?? []).has(entry.name))
      if (nextMcp.length > 0) {
        cloned.mcp = nextMcp
      } else {
        Reflect.deleteProperty(cloned, 'mcp')
      }
      const allowedMcpIds = nextMcp.map(entry => entry.name)

      // 3. Skill intersection + bundle digest projection (4 MiB cap when inlined).
      const allowedSkillFilter = options.allowedSkillIds !== undefined && options.allowedSkillIds !== null
        ? new Set(options.allowedSkillIds)
        : undefined
      const rawSkills = (cloned.skills ?? []).filter(skill => allowedSkillFilter === undefined || allowedSkillFilter.has(skill.name))
      const allowedSkillDigests: string[] = []
      const useSkillBlobs = options.skillBlobs !== false
      if (rawSkills.length > 0) {
        if (useSkillBlobs) {
          cloned.skills = rawSkills.map((skill) => {
            if (skill.files !== undefined) {
              const meta = skillBundleMeta(skill.files)
              allowedSkillDigests.push(meta.sha256)
              return { name: skill.name, bundle: meta }
            }
            if (skill.bundle !== undefined) allowedSkillDigests.push(skill.bundle.sha256)
            return skill
          })
        } else {
          let totalInlineBytes = 0
          for (const skill of rawSkills) {
            if (skill.files === undefined) continue
            const meta = skillBundleMeta(skill.files)
            allowedSkillDigests.push(meta.sha256)
            totalInlineBytes += meta.totalBytes
          }
          if (totalInlineBytes > MAX_INLINE_SKILLS_BYTES) {
            return {
              ok: false,
              reason: 'inline_skills_too_large',
              message: 'Inline skills exceed the 4 MiB limit; enable skillBlobs mode.',
            }
          }
          cloned.skills = rawSkills
        }
      } else {
        Reflect.deleteProperty(cloned, 'skills')
      }

      // 4. Knowledge space intersection (`null` inherits personal subscriptions; omitted defaults to empty set).
      let allowedKbSpaceIds: string[] = []
      if (cloned.knowledge !== undefined) {
        const allowedKbSet = options.allowedKbSpaceIds === null
          ? null
          : new Set(options.allowedKbSpaceIds ?? [])
        const keptSpaces = (allowedKbSet === null
          ? cloned.knowledge.spaces
          : cloned.knowledge.spaces.filter(space => allowedKbSet.has(space.id))
        ).map((space) => {
          const { description: _droppedDesc, ...rest } = space
          return rest
        })
        if (keptSpaces.length > 0) {
          const { creationPolicy: _droppedPolicy, ...restKnowledge } = cloned.knowledge
          cloned.knowledge = { ...restKnowledge, spaces: keptSpaces }
          allowedKbSpaceIds = keptSpaces.map(space => space.id)
        } else {
          Reflect.deleteProperty(cloned, 'knowledge')
        }
      } else {
        Reflect.deleteProperty(cloned, 'knowledge')
      }

      // 5. Monotonic strictest security_profile merge.
      const existingProfile = cloned.security?.profile
      const requestedProfile = options.securityProfile ?? 'strict'
      const mergedProfile: 'relaxed' | 'standard' | 'strict' = existingProfile !== undefined
        && SECURITY_PROFILE_RANK[existingProfile] >= SECURITY_PROFILE_RANK[requestedProfile]
        ? existingProfile
        : requestedProfile
      if (securityStore !== undefined && mergedProfile !== existingProfile) {
        const resolvedSec = await securityStore.effectiveClientSecurity(person, mergedProfile)
        cloned.security = resolvedSec.security
        if (!resolvedSec.mcpAllowUserDefined) {
          cloned.mcpPolicy = { allowUserDefined: false }
        }
      }
      cloned.security = {
        ...cloned.security,
        profile: mergedProfile,
        ...(mergedProfile === 'strict' ? { disallowDangerFullAccess: true, disablePtcNodeApi: true } : {}),
      }

      // 6. Credentials: keep only credentials referenced by surviving routes/MCPs, and strip PREVIEW_KEY / DSMATRIX_SKILL_TOKEN.
      const referencedCreds = new Set<string>()
      for (const route of Object.values(cloned.models.providers)) {
        if (typeof route.credential === 'string' && route.credential !== '') {
          referencedCreds.add(route.credential)
        }
      }
      const CRED_REF_RE = /\$\{credential:([^}]+)\}/g
      const collectRefs = (map: Record<string, string> | undefined): void => {
        if (map === undefined) return
        for (const val of Object.values(map)) {
          CRED_REF_RE.lastIndex = 0
          let match: RegExpExecArray | null
          while ((match = CRED_REF_RE.exec(val)) !== null) {
            const ref = match[1]
            if (ref !== undefined && ref !== '') referencedCreds.add(ref)
          }
        }
      }
      for (const mcpEntry of cloned.mcp ?? []) {
        collectRefs(mcpEntry.env)
        collectRefs(mcpEntry.headers)
      }
      const baseCreds: Record<string, string> = {}
      for (const [k, v] of Object.entries(cloned.credentials ?? {})) {
        if (k === SKILL_TOKEN_CREDENTIAL_REF) continue
        if (k === config.gateway.credential) continue
        if (k === KB_TOKEN_CREDENTIAL_REF) continue
        if (!referencedCreds.has(k)) continue
        if (v === PREVIEW_KEY || v === '') continue
        baseCreds[k] = v
      }
      const publicBase = config.publicUrl.replace(/\/+$/, '')
      const gatewayRoutes = Object.values(cloned.models.providers).filter(route => route.credential === config.gateway.credential)
      const gatewayModels = gateway === undefined ? [] : [...new Set(gatewayRoutes.flatMap(route => route.models.map(model => model.id)))]
      const hasProxiedMcp = nextMcp.some(
        m => m.transport === 'streamable-http'
          && typeof m.url === 'string'
          && m.url.startsWith(publicBase + MCP_PROXY_PREFIX + '/'),
      )
      const needsGatewayKey = gateway !== undefined && (gatewayModels.length > 0 || hasProxiedMcp)
      const needsKnowledgeToken = allowedKbSpaceIds.length > 0 && knowledgeStore !== undefined

      // 7. Telemetry block & protocol-aware fields. Device nodes on v16 keep cua.mode and use /v1/device/runs/:id/events.
      const isDeviceRun = options.targetKind === 'device'
      const effectiveProto = options.protocol ?? (isDeviceRun ? PROTOCOL_VERSION : 14)
      const originalCuaMode = cloned.cua?.mode
      Reflect.deleteProperty(cloned, 'preferences')
      if (!isDeviceRun || effectiveProto < 16) {
        Reflect.deleteProperty(cloned, 'schedule')
        if (cloned.cua !== undefined && cloned.cua.mode !== undefined) {
          cloned.cua = cloned.cua.disabled === true || cloned.cua.mode === 'disabled'
            ? { disabled: true }
            : undefined
          if (cloned.cua === undefined) Reflect.deleteProperty(cloned, 'cua')
        }
      }
      const runCaps = resolveComposeCapabilities(effectiveProto)
      if (!runCaps.workspacePolicy) {
        Reflect.deleteProperty(cloned, 'workspace')
      } else {
        const networkDenied = (cloned.tools?.denyCapabilities ?? []).includes('network')
        const baseWs = cloned.workspace ?? resolveDesiredWorkspacePolicy(undefined, config)
        if (!isDeviceRun) {
          cloned.workspace = {
            cloudExecutionEnabled: false,
            defaultKind: 'web',
            allowedKinds: ['web'],
            autoEscalate: false,
            browserPoolEnabled: baseWs.browserPoolEnabled && !networkDenied,
            vdIdleDemoteMinutes: baseWs.vdIdleDemoteMinutes,
          }
        } else {
          cloned.workspace = {
            ...baseWs,
            browserPoolEnabled: baseWs.browserPoolEnabled && !networkDenied,
          }
        }
      }
      if (!runCaps.remoteApproval) {
        Reflect.deleteProperty(cloned, 'remoteApproval')
      } else {
        const hasPromptGuardRule = (cloned.security?.files?.rules ?? []).some((rule) => rule.effect === 'prompt')
          || Object.values(cloned.security?.commands?.categories ?? {}).some((cat) => cat?.effect === 'prompt')
          || (cloned.security?.commands?.customRules ?? []).some((rule) => rule.effect === 'prompt')
          || cloned.security?.network?.egress?.remoteHttpEffect === 'prompt'
          || cloned.security?.profile === 'standard'
          || cloned.security?.profile === 'strict'
        const effectivePermMode = options.permissionMode ?? 'workspace-write'
        const enableRemoteApproval = originalCuaMode === 'approval-required'
          || effectivePermMode !== 'danger-full-access'
          || hasPromptGuardRule
        if (enableRemoteApproval) {
          cloned.remoteApproval = { enabled: true }
        } else {
          Reflect.deleteProperty(cloned, 'remoteApproval')
        }
      }
      const eventsPath = isDeviceRun
        ? '/v1/device/runs/' + encodeURIComponent(options.runId) + '/events'
        : '/v1/runner/runs/' + encodeURIComponent(options.runId) + '/events'
      cloned.telemetry = {
        enabled: true,
        endpoint: publicBase + eventsPath,
        batchSize: 50,
        flushIntervalMs: 5000,
        uploadArtifacts: true,
      }

      // Dry-validate state shape before issuing any side-effecting run credentials.
      const dryCreds: Record<string, string> = { ...baseCreds }
      if (needsGatewayKey) dryCreds[config.gateway.credential] = PREVIEW_KEY
      if (needsKnowledgeToken) dryCreds[KB_TOKEN_CREDENTIAL_REF] = PREVIEW_KEY
      const dryState: DesiredState = Object.keys(dryCreds).length > 0
        ? { ...cloned, credentials: dryCreds }
        : (() => {
            const copy = { ...cloned }
            Reflect.deleteProperty(copy, 'credentials')
            return copy
          })()
      const dryChecked = validateDesiredState(dryState)
      if (!dryChecked.ok) {
        return {
          ok: false,
          reason: 'invalid_state',
          message: 'composed run state is invalid at ' + dryChecked.path + ': ' + dryChecked.reason,
        }
      }

      let resolvedGatewayKey = options.gatewayKey
      let resolvedKbRunToken = options.kbRunToken
      if (options.issueCredentials !== undefined && (needsGatewayKey || needsKnowledgeToken)) {
        const issued = await options.issueCredentials({
          allowedModels: gatewayModels,
          allowedMcpIds,
          allowedKbSpaceIds,
          needsGatewayKey,
          needsKnowledgeToken,
        })
        if (issued.gatewayKey !== undefined) resolvedGatewayKey = issued.gatewayKey
        if (issued.kbRunToken !== undefined) resolvedKbRunToken = issued.kbRunToken
      }
      const nextCreds: Record<string, string> = { ...baseCreds }
      if (needsGatewayKey) {
        if (resolvedGatewayKey === undefined || resolvedGatewayKey === '' || resolvedGatewayKey === PREVIEW_KEY) {
          return {
            ok: false,
            reason: 'invalid_state',
            message: 'Missing issued run-scoped gateway key for composed task run.',
          }
        }
        nextCreds[config.gateway.credential] = resolvedGatewayKey
      }
      if (needsKnowledgeToken) {
        if (resolvedKbRunToken === undefined || resolvedKbRunToken === '' || resolvedKbRunToken === PREVIEW_KEY) {
          return {
            ok: false,
            reason: 'invalid_state',
            message: 'Missing issued run-scoped knowledge token for composed task run.',
          }
        }
        nextCreds[KB_TOKEN_CREDENTIAL_REF] = resolvedKbRunToken
      }
      if (Object.keys(nextCreds).length > 0) {
        cloned.credentials = nextCreds
      } else {
        Reflect.deleteProperty(cloned, 'credentials')
      }

      const checked = validateDesiredState(cloned)
      if (!checked.ok) {
        return {
          ok: false,
          reason: 'invalid_state',
          message: 'composed run state is invalid at ' + checked.path + ': ' + checked.reason,
        }
      }

      const key = await store.signingKey()
      return {
        ok: true,
        signed: signDocument(cloned, key.privateKey, key.record.keyId),
        state: cloned,
        allowedModels: finalModels,
        allowedMcpIds,
        allowedSkillDigests,
        allowedKbSpaceIds,
        securityProfile: mergedProfile,
        needsGatewayKey,
        needsKnowledgeToken,
      }
    },
    async effectiveWorkspacePolicy(person) {
      const resolved = await content(person, resolveComposeCapabilities(PROTOCOL_VERSION))
      return resolved.state.workspace ?? resolveDesiredWorkspacePolicy(undefined, config)
    },
    async effectiveImPolicy(person) {
      if (
        person.account_kind !== 'human'
        || person.status !== 'active'
        || person.role === 'secadmin'
        || person.role === 'auditor'
      ) {
        return { personalDmEnabled: false, personalWeixinEnabled: false, replyBodyMode: 'status_only' }
      }
      const [layers, wsPolicy] = await Promise.all([
        store.profilesFor(person),
        content(person, resolveComposeCapabilities(PROTOCOL_VERSION)).then(r => r.state.workspace ?? resolveDesiredWorkspacePolicy(undefined, config)),
      ])
      const mergedIm = mergeProfiles(layers.map((layer) => layer.spec)).im
      const gatewayConfigured = config.imGateway !== undefined
      const personalDmEnabled = wsPolicy.cloudExecutionEnabled && mergedIm?.personalDmMode === 'enabled'
      const personalWeixinEnabled = gatewayConfigured && wsPolicy.cloudExecutionEnabled && mergedIm?.personalWeixinMode === 'enabled'
      const replyBodyMode = mergedIm?.replyBodyMode ?? 'summary'
      return { personalDmEnabled, personalWeixinEnabled, replyBodyMode }
    },
    async expected(devices) {
      const out = new Map<string, string>()
      if (devices.length === 0) return out
      const unprefetched = devices.filter(device => device.prefetched === undefined)
      const deviceIds = [...new Set(unprefetched.map(device => device.id))]
      const userIds = [...new Set(devices.filter(device => device.prefetched?.person === undefined).map(device => device.user_id))]
      const BATCH_SIZE = 500
      const queryBatched = async <T extends object>(ids: readonly string[], runBatch: (slice: readonly string[]) => Promise<T[]>): Promise<T[]> => {
        if (ids.length === 0) return []
        const rows: T[] = []
        for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
          rows.push(...await runBatch(ids.slice(offset, offset + BATCH_SIZE)))
        }
        return rows
      }
      const missingDeviceMetaIds = [...new Set(
        devices
          .filter(d => d.device_kind === undefined || d.remote_dispatch_enabled === undefined)
          .map(d => d.id),
      )]
      const [keys, kbTokens, skillTokens, peopleRows, deviceMetaRows] = deviceIds.length === 0 && userIds.length === 0 && missingDeviceMetaIds.length === 0
        ? [[], [], [], [], []]
        : await Promise.all([
            deviceIds.length === 0 || gateway === undefined ? Promise.resolve([]) : queryBatched(deviceIds, slice => store.db.all<{ device_id: string; created_at: number; expires_at: number | null }>(
              'SELECT device_id, created_at, expires_at FROM device_keys WHERE tenant_id = $1 AND gateway = $2 AND device_id IN (' +
                slice.map((_, index) => '$' + String(index + 3)).join(', ') + ')',
              [store.tenantId, gateway.kind, ...slice])),
            deviceIds.length === 0 || knowledgeStore === undefined ? Promise.resolve([]) : queryBatched(deviceIds, slice => store.db.all<{ device_id: string; created_at: number; token_hash: string; expires_at: number | null }>(
              'SELECT device_id, created_at, token_hash, expires_at FROM kb_device_tokens WHERE tenant_id = $1 AND device_id IN (' +
                slice.map((_, index) => '$' + String(index + 2)).join(', ') + ')',
              [store.tenantId, ...slice])),
            deviceIds.length === 0 || market === undefined ? Promise.resolve([]) : queryBatched(deviceIds, slice => store.db.all<{ device_id: string; created_at: number; token_hash: string; expires_at: number | null }>(
              'SELECT device_id, created_at, token_hash, expires_at FROM skill_device_tokens WHERE tenant_id = $1 AND device_id IN (' +
                slice.map((_, index) => '$' + String(index + 2)).join(', ') + ')',
              [store.tenantId, ...slice])),
            userIds.length === 0 ? Promise.resolve([]) : store.usersByIds(userIds),
            missingDeviceMetaIds.length === 0 ? Promise.resolve([]) : queryBatched(missingDeviceMetaIds, slice => store.db.all<{ id: string; device_kind: string | null; remote_dispatch_enabled: number | null }>(
              'SELECT id, device_kind, remote_dispatch_enabled FROM devices WHERE tenant_id = $1 AND id IN (' +
                slice.map((_, index) => '$' + String(index + 2)).join(', ') + ')',
              [store.tenantId, ...slice])),
          ])
      const deviceMetaOf = new Map(deviceMetaRows.map(row => [row.id, row]))
      const now = Date.now()
      const freshByExpiry = <T extends { expires_at?: number | null }>(row: T | undefined, renewBeforeMs: number, allowNullExpiry: boolean): T | undefined => {
        if (row === undefined) return undefined
        if (row.expires_at === undefined) return row
        if (row.expires_at === null) {
          return allowNullExpiry ? row : undefined
        }
        if (Number(row.expires_at) - now <= renewBeforeMs) {
          return undefined
        }
        return row
      }
      const keyOf = new Map(keys.map(row => [row.device_id, freshByExpiry(row, RENEW_BEFORE_MS, true)]))
      const kbTokenOf = new Map(kbTokens.map(row => [row.device_id, freshByExpiry(row, KB_DEVICE_TOKEN_RENEW_BEFORE_MS, false)]))
      const skillTokenOf = new Map(skillTokens.map(row => [row.device_id, freshByExpiry(row, SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS, false)]))
      const people = new Map(peopleRows.map(person => [person.id, person]))
      const uniqueContentKeys = new Map<string, { person: User; proto: number }>()
      for (const device of devices) {
        const person = device.prefetched?.person ?? people.get(device.user_id)
        if (person === undefined) continue
        const proto = device.protocol ?? 2
        const key = person.id + '|' + String(proto)
        if (!uniqueContentKeys.has(key)) uniqueContentKeys.set(key, { person, proto })
      }
      const contentByKey = new Map<string, Content>()
      const entries = [...uniqueContentKeys.entries()]
      const CONCURRENCY = Math.min(8, entries.length)
      let cursor = 0
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        while (cursor < entries.length) {
          const item = entries[cursor++]
          if (item === undefined) break
          const [key, { person, proto }] = item
          contentByKey.set(key, await content(person, resolveComposeCapabilities(proto)))
        }
      }))
      for (const device of devices) {
        const pre = device.prefetched
        const person = pre?.person ?? people.get(device.user_id)
        if (person !== undefined) {
          const proto = device.protocol ?? 2
          const resolved = contentByKey.get(person.id + '|' + String(proto))
          if (resolved === undefined) continue
          const keyRowForDevice = pre !== undefined
            ? freshByExpiry(
                pre.keyCreatedAt === null ? undefined : { created_at: pre.keyCreatedAt, expires_at: pre.keyExpiresAt ?? null },
                RENEW_BEFORE_MS,
                true,
              )
            : keyOf.get(device.id)
          const kbRowForDevice = pre !== undefined
            ? freshByExpiry(pre.kbToken, KB_DEVICE_TOKEN_RENEW_BEFORE_MS, false)
            : kbTokenOf.get(device.id)
          const skillRowForDevice = pre !== undefined
            ? freshByExpiry(pre.skillToken, SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS, false)
            : skillTokenOf.get(device.id)
          const devMeta = deviceMetaOf.get(device.id)
          const deviceModeTag = computeDeviceModeTag(
            resolveComposeCapabilities(proto).cuaMode === true,
            device.device_kind ?? devMeta?.device_kind,
            device.remote_dispatch_enabled ?? devMeta?.remote_dispatch_enabled,
            resolved.state.cua,
          )
          out.set(
            device.id,
            deviceFingerprint(
              resolved,
              keyRowForDevice,
              proto >= 9 ? kbRowForDevice : undefined,
              skillRowForDevice,
              deviceModeTag,
            ),
          )
        }
      }
      return out
    },
    async revokeDeviceKey(deviceId) {
      const rows = await store.db.all<{ key_sealed: string }>('SELECT key_sealed FROM device_keys WHERE tenant_id = $1 AND device_id = $2', [store.tenantId, deviceId])
      await revoke(rows)
      await store.db.run('DELETE FROM device_keys WHERE tenant_id = $1 AND device_id = $2', [store.tenantId, deviceId])
      if (rows.length > 0) await store.audit({ actorType: 'system', action: 'gateway.key.revoked', target: deviceId })
    },
    async revokeGatewayKey(userId) {
      const rows = await store.db.all<{ key_sealed: string }>('SELECT key_sealed FROM device_keys WHERE tenant_id = $1 AND user_id = $2', [store.tenantId, userId])
      await revoke(rows)
      await store.db.run('DELETE FROM device_keys WHERE tenant_id = $1 AND user_id = $2', [store.tenantId, userId])
      if (rows.length > 0) await store.audit({ actorType: 'system', action: 'gateway.key.revoked', target: userId, detail: { keys: rows.length } })
    },
  }
}
