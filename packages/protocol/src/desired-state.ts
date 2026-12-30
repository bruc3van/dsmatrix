/**
 * The desired-state document: everything an organisation decides about one
 * person's DSH environment, in one versioned JSON document.
 *
 * The same document arrives from two sources and the client applies it with
 * one reconciler: a file an administrator places on the machine (file mode),
 * or the management server (server mode). The server composes it from the
 * profiles bound to the person and signs it; a file may be signed too.
 *
 * What it can express is bounded on purpose. Hard limits (model allow-lists,
 * budgets, content audit) belong to the model gateway the credentials point
 * at; this document only configures the desktop client and its DSH profile,
 * which a determined user on their own machine can always change.
 * @module @dsmatrix/protocol/desired-state
 */

import { WEB_WORKSPACE_KINDS, type DesiredWorkspacePolicy, type WebWorkspaceKind } from './automation.ts'
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, MAX_SKILL_TOTAL_CHARS } from './skill-package.ts'
import { logoToSafeImageUrl, validateSafeLogoSvg } from './svg-sanitize.ts'
import {
  array, asResult, boolean, fail, httpUrl, integer, isoTimestamp, onlyKeys, optionalBoolean, optionalString, record,
  string, stringArray, type Result,
} from './validation.ts'

export { logoToSafeImageUrl, validateSafeLogoSvg }

export const DESIRED_STATE_SCHEMA = 'dsmatrix/desired-state'
export const DESIRED_STATE_VERSION = 1

/** Wire protocols a gateway route can speak (the pi-ai adapter's `api`). */
export const MODEL_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
export type ModelApi = typeof MODEL_APIS[number]

export const MODEL_INPUT_MODALITIES = ['text', 'image'] as const
export type ModelInputModality = typeof MODEL_INPUT_MODALITIES[number]

export const MODEL_REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ModelReasoningLevel = typeof MODEL_REASONING_LEVELS[number]

export type ModelReasoningEfforts = Partial<Record<ModelReasoningLevel, string | null>>

export const DEFAULT_REASONING_EFFORTS: Readonly<ModelReasoningEfforts> = {
  off: null,
  low: 'low',
  medium: 'medium',
  high: 'high',
}

export interface ModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: ModelInputModality[]
  reasoningEfforts?: false | ModelReasoningEfforts
}

/** One gateway route in the DSH model picker. */
export interface ModelRoute {
  displayName?: string
  api: ModelApi
  baseURL: string
  /** Name of an entry in `credentials`; the route reads it per request. */
  credential?: string
  models: ModelEntry[]
}

export const PLUGIN_INSTALL_POLICIES = ['exact', 'min', 'seed', 'manual'] as const
export type PluginInstallPolicy = typeof PLUGIN_INSTALL_POLICIES[number]

export interface RequiredPlugin {
  /** Package name as the profile lists it. */
  name: string
  /** Exact install target: `name@1.2.3`, or a Git/tarball URL pinned to one revision. */
  spec: string
  policy?: PluginInstallPolicy
}

export interface ManagedSkillBundle {
  /** Lowercase hex SHA-256 of canonicalJson(files). */
  sha256: string
  fileCount: number
  totalBytes: number
}

export interface ManagedSkill {
  /** Directory name under `<DSH_HOME>/skills`. */
  name: string
  /** Relative path → UTF-8 content. Must include `SKILL.md`. Present for inline skills (protocol <= 9 and profiles). */
  files?: Record<string, string>
  /** Content-addressed bundle pointer (protocol >= 10 desired states). */
  bundle?: ManagedSkillBundle
}

export const MCP_TRANSPORTS = ['stdio', 'streamable-http'] as const
export type McpTransport = typeof MCP_TRANSPORTS[number]

/** One managed MCP server entry matching `@deepseek-ai/dsh-mcp-manager`. */
export interface ManagedMcpServer {
  /** Entry key matching `SERVER_NAME_PATTERN` (`/^[A-Za-z0-9_-]{1,32}$/`). */
  name: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
}

export interface EnterpriseBranding {
  /** Replaces the product / sidebar brand name. */
  appName?: string
  /** Left sidebar workbench navigation label (defaults to "企业工作台" / "Workbench"). */
  workbenchTitle?: string
  /** Sanitized inline `<svg>...</svg>` logo mark. */
  logoSvg?: string
}

export const AGENT_RUNTIME_PYTHON_MODES = ['bundled', 'local-first'] as const
export type AgentRuntimePythonMode = typeof AGENT_RUNTIME_PYTHON_MODES[number]

export const AGENT_RUNTIME_PLATFORMS = ['win-x64', 'mac-arm64', 'mac-x64', 'linux-x64'] as const
export type AgentRuntimePlatform = typeof AGENT_RUNTIME_PLATFORMS[number]

export const CLIENT_UPDATE_PLATFORMS = [
  'mac-arm64',
  'mac-x64',
  'win-x64',
  'win-arm64',
  'linux-deb-x64',
  'linux-deb-arm64',
  'linux-x64',
  'linux-arm64',
] as const
export type ClientUpdatePlatform = typeof CLIENT_UPDATE_PLATFORMS[number]

export const CLIENT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/

export interface AgentRuntimePackageSpec {
  sha256: string
  url?: string
}

export const CUA_MODES = ['disabled', 'approval-required', 'enabled'] as const
export type CuaMode = typeof CUA_MODES[number]

export interface CuaPolicy {
  disabled?: boolean
  mode?: CuaMode
}

export interface DesiredSchedulePolicy {
  personalEnabled?: boolean
}

export interface DesiredRemoteApprovalPolicy {
  enabled: boolean
}

export const PROTOCOL_TOOL_CAPABILITIES = [
  'filesystem',
  'terminal',
  'network',
  'desktop-automation',
  'agent',
  'host-control',
  'mcp',
] as const
export type ProtocolToolCapability = typeof PROTOCOL_TOOL_CAPABILITIES[number]

export const PROTOCOL_SECURITY_PROFILES = ['relaxed', 'standard', 'strict'] as const
export type ProtocolSecurityProfileTier = typeof PROTOCOL_SECURITY_PROFILES[number]

export const PROTOCOL_RULE_EFFECTS = ['allow', 'prompt', 'deny'] as const
export type ProtocolRuleEffect = typeof PROTOCOL_RULE_EFFECTS[number]

export const PROTOCOL_DLP_ACTIONS = ['audit', 'redact', 'block'] as const
export type ProtocolDlpAction = typeof PROTOCOL_DLP_ACTIONS[number]

export const PROTOCOL_FILE_ACTIONS = ['read', 'write', 'delete'] as const
export type ProtocolFileAction = typeof PROTOCOL_FILE_ACTIONS[number]

export const PROTOCOL_COMMAND_CATEGORIES = [
  'destructive-fs',
  'remote-pipe-exec',
  'credential-path-access',
  'script-proxy-encoded',
  'persistence-schedule',
  'privilege-system-config',
] as const
export type ProtocolCommandCategory = typeof PROTOCOL_COMMAND_CATEGORIES[number]

export interface ProtocolMcpToolRef {
  server: string
  tool?: string
}

export interface DesiredMcpPolicy {
  allowUserDefined?: boolean
}

export interface DesiredSecurityPolicy {
  locked?: boolean
  profile?: ProtocolSecurityProfileTier
  disallowDangerFullAccess?: boolean
  disablePtcNodeApi?: boolean
  files?: {
    protectSensitiveRead?: boolean
    protectEnvFiles?: boolean
    boundary?: {
      mode: 'workspace' | 'allowlisted-roots' | 'host'
      roots?: string[]
    }
    rules?: Array<{
      id: string
      pathPattern: string
      actions: ProtocolFileAction[]
      effect: ProtocolRuleEffect
      source: 'builtin' | 'enterprise' | 'user'
      onNonInteractive?: 'deny' | 'allow'
    }>
  }
  commands?: {
    enabled?: boolean
    categories?: Partial<Record<ProtocolCommandCategory, {
      effect: ProtocolRuleEffect
      onNonInteractive?: 'deny' | 'allow'
    }>>
    optionalHardening?: {
      wsl?: boolean
      osascript?: boolean
    }
    customRules?: Array<{
      id: string
      name: string
      pattern: string
      effect: ProtocolRuleEffect
      onNonInteractive?: 'deny' | 'allow'
    }>
  }
  network?: {
    egress?: {
      allowDomains?: string[]
      denyDomains?: string[]
      allowIntranetHttp?: boolean
      intranetSuffixes?: string[]
      remoteHttpEffect?: ProtocolRuleEffect
      onNonInteractive?: 'deny' | 'allow'
      allowedCidrs?: string[]
      hostnameAllowlist?: string[]
    }
  }
  dlp?: {
    enabled?: boolean
    action?: ProtocolDlpAction
    excludePublicExamples?: boolean
    ignorePatterns?: string[]
  }
  gatewayDlpSummary?: {
    enabled: boolean
    action: ProtocolDlpAction
  }
}

export const KB_SPACE_ID = /^kbs_[A-Za-z0-9_-]{1,64}$/
export const KB_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
export const KB_SHA256 = /^[0-9a-f]{64}$/
export const KB_PERMISSIONS = ['read', 'maintain'] as const
export type KbPermission = typeof KB_PERMISSIONS[number]
export const KB_SYNC_POLICIES = ['auto', 'optional'] as const
export type KbSyncPolicy = typeof KB_SYNC_POLICIES[number]
export const KB_SPACE_TYPES = ['department', 'project'] as const
export type KbSpaceType = typeof KB_SPACE_TYPES[number]

export interface ManagedKnowledgeSpace {
  id: string
  slug: string
  name: string
  description?: string
  permission: KbPermission
  syncPolicy: KbSyncPolicy
  subscribed: boolean
  spaceType?: KbSpaceType
  isManager?: boolean
  allowContributions?: boolean
  manifestRevision?: number
  manifestHash?: string
  maintainPrefixes?: string[]
}

export interface DesiredKnowledgeCreationPolicy {
  enabled: boolean
  allowedSpaceTypes: KbSpaceType[]
  crossDeptAllowed: boolean
  maxSpacesPerCreator: number
  createdCount: number
}

export interface DesiredKnowledgeConfig {
  serverUrl: string
  credential: string
  spaces: ManagedKnowledgeSpace[]
  maxFileBytes?: number
  maxLocalBytes?: number
  creationPolicy?: DesiredKnowledgeCreationPolicy
}

export interface AgentRuntimePolicy {
  /** Defaults to `'bundled'` in enterprise mode. */
  python?: AgentRuntimePythonMode
  /** Organisation-pinned runtime zip packages per platform, taking precedence over the built-in pack. */
  packages?: Partial<Record<AgentRuntimePlatform, AgentRuntimePackageSpec>>
}

export interface DesiredTelemetryConfig {
  enabled?: boolean
  endpoint?: string
  batchSize?: number
  flushIntervalMs?: number
  maxSpoolBytes?: number
  uploadArtifacts?: boolean
}

export interface DesiredPreferencesConfig {
  manualPlugins?: string[]
  defaultModel?: { provider: string; model: string } | null
  uiPrefs?: Record<string, string | number | boolean>
  updatedAt?: string
}

export interface DesiredState {
  schema: typeof DESIRED_STATE_SCHEMA
  version: typeof DESIRED_STATE_VERSION
  /** Monotonic per organisation and person; a client never goes back to a lower one. */
  revision: number
  issuedAt: string
  /** After this instant a cached copy is no longer used offline. */
  expiresAt?: string
  organization: { id: string; name: string }
  /** The profile versions that produced this document, echoed in status reports. */
  source?: { profiles: Array<{ id: string; version: number }> }
  models?: {
    providers: Record<string, ModelRoute>
    /** The model new sessions start with; must name one of `providers`. */
    default?: { provider: string; model: string }
  }
  /** Credential values by reference name, stored in the DSH credential file. */
  credentials?: Record<string, string>
  plugins?: {
    /** Plugin index sources the Discover page lists. */
    indexes?: string[]
    /** npm registry for plugin installation; `fallbackRegistries` are tried in order. */
    registry?: string
    fallbackRegistries?: string[]
    required?: RequiredPlugin[]
    /** Package names removed from the profile and never installed by the client. */
    blocked?: string[]
  }
  skills?: ManagedSkill[]
  /** Managed MCP servers mounted into `@deepseek-ai/dsh-mcp-manager`. */
  mcp?: ManagedMcpServer[]
  /** Policy governing unmanaged user-defined MCP servers (protocol >= 11). */
  mcpPolicy?: DesiredMcpPolicy
  /** Tool names and capability domains refused before dispatch, for every agent in the profile. */
  tools?: {
    deny?: string[]
    denyCapabilities?: ProtocolToolCapability[]
    denyMcp?: ProtocolMcpToolRef[]
    message?: string
  }
  /** Enterprise security guardrails pushed to the desktop client (protocol >= 11). */
  security?: DesiredSecurityPolicy
  updates?: {
    /** Replaces the public update feed, for an intranet mirror. */
    feedUrl?: string
    autoCheck?: boolean
    /** Require clients older than the advertised version to upgrade before continuing. */
    force?: boolean
    /** Minimum required client version when mandatory updates are enforced. */
    minVersion?: string
  }
  offline?: {
    /** Days a cached document keeps working without reaching the server. */
    graceDays?: number
  }
  /** The device was revoked: remove the managed configuration and sign out. */
  wipe?: boolean
  /**
   * File mode: let the person switch this machine to personal mode. Server
   * mode decides this in the enrollment file instead, before anyone signs in.
   */
  allowPersonal?: boolean
  /** Optional organisation branding (app name, workbench title, sanitized SVG logo). */
  branding?: EnterpriseBranding
  /** Offline Agent runtime (Python + office libraries) policy and pinned packages. */
  agentRuntime?: AgentRuntimePolicy
  /** Computer Use Agent (CUA) desktop automation toggle. */
  cua?: CuaPolicy
  /** Enterprise knowledge base sync configuration and authorized space summaries. */
  knowledge?: DesiredKnowledgeConfig
  /** Managed run telemetry and artifact upload policy (protocol >= 14). */
  telemetry?: DesiredTelemetryConfig
  /** Cross-surface member preferences synchronized across desktop and web (protocol >= 15). */
  preferences?: DesiredPreferencesConfig
  /** Personal schedule enablement policy (protocol >= 16). */
  schedule?: DesiredSchedulePolicy
  /** Hosted workspace tier governance and managed browser pool policy (protocol >= 18). */
  workspace?: DesiredWorkspacePolicy
  /** Remote approval workflow toggle independent of desktop CUA (protocol >= 18). */
  remoteApproval?: DesiredRemoteApprovalPolicy
}

const PROVIDER_KEY = /^[a-z][a-z0-9-]{0,62}$/
export const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const MODEL_ID = /^[\w./:@+-]{1,200}$/
export const SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const MCP_NAME = /^[A-Za-z0-9_-]{1,32}$/
export const LEGACY_TOOL_NAME = /^[a-z][a-z0-9_]{0,127}$/
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const ID = /^[\w.-]{1,128}$/

export const MAX_SKILL_BUNDLE_BYTES = 6_000_000
const FORBIDDEN_SKILL_KEYS = new Set(['.dsmatrix-managed', '__proto__', 'constructor', 'prototype'])

/** A relative, forward-slash path inside a skill directory. */
function skillPath(value: string, path: string): string {
  if (value.startsWith('/') || value.includes('\\') || value.split('/').some(part => part === '' || part === '.' || part === '..')) {
    fail(path, 'must be a relative path inside the skill')
  }
  if (!/^[\w./ -]{1,200}$/.test(value)) fail(path, 'contains unsupported characters')
  return value
}

function parseSkillFilesObject(raw: unknown, at: string): Record<string, string> {
  const files = record(raw, at)
  const fileEntries = Object.entries(files)
  if (fileEntries.length === 0) fail(at, 'must include SKILL.md')
  if (fileEntries.length > MAX_SKILL_FILES) {
    fail(at, 'has more than ' + String(MAX_SKILL_FILES) + ' files')
  }
  const out: Record<string, string> = {}
  let totalChars = 0
  let totalBytes = 0
  const encoder = new TextEncoder()
  for (const [file, content] of fileEntries) {
    if (FORBIDDEN_SKILL_KEYS.has(file.toLowerCase()) || file.split('/').some(part => FORBIDDEN_SKILL_KEYS.has(part.toLowerCase()))) {
      fail(at + '.' + file, 'uses a reserved file name')
    }
    skillPath(file, at + '.' + file)
    if (typeof content !== 'string') fail(at + '.' + file, 'must be text')
    const byteLen = content.length > MAX_SKILL_FILE_BYTES ? MAX_SKILL_FILE_BYTES + 1 : encoder.encode(content).byteLength
    if (content.length > MAX_SKILL_FILE_BYTES || byteLen > MAX_SKILL_FILE_BYTES) {
      fail(at + '.' + file, 'is larger than ' + String(MAX_SKILL_FILE_BYTES) + ' bytes')
    }
    totalChars += content.length
    totalBytes += byteLen
    out[file] = content
  }
  if (!Object.hasOwn(out, 'SKILL.md')) fail(at, 'must include SKILL.md')
  if (totalChars > MAX_SKILL_TOTAL_CHARS) {
    fail(at, 'has more than ' + String(MAX_SKILL_TOTAL_CHARS) + ' characters')
  }
  if (totalBytes > MAX_SKILL_BUNDLE_BYTES) {
    fail(at, 'is larger than ' + String(MAX_SKILL_BUNDLE_BYTES) + ' bytes')
  }
  return out
}

export function validateSkillFiles(raw: unknown, pathPrefix = '$.files'): Result<Record<string, string>> {
  return asResult(() => parseSkillFilesObject(raw, pathPrefix))
}

/** Install targets the client is willing to run: an exact npm version or a pinned Git/tarball URL. */
function pluginSpec(name: string, value: unknown, path: string): string {
  const spec = string(value, path, { max: 1024 })
  if (spec.startsWith(name + '@')) {
    const version = spec.slice(name.length + 1)
    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) fail(path, 'must pin an exact version')
    return spec
  }
  if (/^git\+https:\/\/[^#\s]+#[0-9a-f]{40}(?:&path:\/[^\s]+)?$/.test(spec)) return spec
  if (/^https?:\/\//i.test(spec)) {
    const parsed = new URL(httpUrl(spec, path))
    if (/\.(?:tgz|tar\.gz)$/i.test(parsed.pathname)) return spec
  }
  fail(path, 'must be name@exact-version, git+https://…#<40-hex commit>, or an http(s) .tgz/.tar.gz')
}

export function isValidPluginPackageName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 214 && PACKAGE_NAME.test(value)
}

export function isValidPluginSpec(name: string, value: unknown): value is string {
  if (!isValidPluginPackageName(name)) return false
  try {
    pluginSpec(name, value, '$.spec')
    return true
  } catch {
    return false
  }
}

export function isValidPluginRegistryUrl(value: unknown): value is string {
  try {
    const url = new URL(httpUrl(value, '$.registry'))
    return url.username === '' && url.password === ''
  } catch {
    return false
  }
}

export function parseModelInput(value: unknown, path: string): ModelInputModality[] {
  const raw = array(value, path, 16)
  if (raw.length === 0) fail(path, 'must name at least one modality')
  const out: ModelInputModality[] = []
  raw.forEach((item, index) => {
    const at = path + '[' + String(index) + ']'
    const modality = string(item, at)
    if (!(MODEL_INPUT_MODALITIES as readonly string[]).includes(modality)) {
      fail(at, 'must be one of ' + MODEL_INPUT_MODALITIES.join(', '))
    }
    if (!out.includes(modality as ModelInputModality)) out.push(modality as ModelInputModality)
  })
  return out
}

export function parseModelReasoningEfforts(value: unknown, path: string): false | ModelReasoningEfforts {
  if (value === false) return false
  const obj = record(value, path)
  const keys = Object.keys(obj)
  if (keys.length === 0) fail(path, 'must not be empty')
  const out: ModelReasoningEfforts = {}
  for (const level of keys) {
    const at = path + '.' + level
    if (!(MODEL_REASONING_LEVELS as readonly string[]).includes(level)) {
      fail(at, 'must be one of ' + MODEL_REASONING_LEVELS.join(', '))
    }
    const wire = obj[level]
    if (wire === null) {
      if (level !== 'off') fail(at, 'must be a non-empty string')
      out[level as ModelReasoningLevel] = null
    } else {
      out[level as ModelReasoningLevel] = string(wire, at, { max: 100 })
    }
  }
  if (!keys.some(level => level !== 'off')) fail(path, 'must include at least one level other than off')
  return out
}

function modelRoute(value: unknown, path: string): ModelRoute {
  const route = record(value, path)
  onlyKeys(route, path, ['displayName', 'api', 'baseURL', 'credential', 'models'])
  const api = string(route['api'], path + '.api')
  if (!(MODEL_APIS as readonly string[]).includes(api)) fail(path + '.api', 'must be one of ' + MODEL_APIS.join(', '))
  // A reference the document does not carry is allowed: the person may have
  // saved that credential themselves. Only its shape is checked.
  const credential = optionalString(route['credential'], path + '.credential', { pattern: CREDENTIAL_NAME })
  const models = array(route['models'], path + '.models', 200).map((item, index) => {
    const at = path + '.models[' + String(index) + ']'
    const model = record(item, at)
    onlyKeys(model, at, ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts'])
    const entry: ModelEntry = { id: string(model['id'], at + '.id', { pattern: MODEL_ID }) }
    const name = optionalString(model['name'], at + '.name', { max: 200 })
    if (name !== undefined) entry.name = name
    if (model['contextWindow'] !== undefined) entry.contextWindow = integer(model['contextWindow'], at + '.contextWindow', 1, 100_000_000)
    if (model['maxTokens'] !== undefined) entry.maxTokens = integer(model['maxTokens'], at + '.maxTokens', 1, 100_000_000)
    if (model['input'] !== undefined) entry.input = parseModelInput(model['input'], at + '.input')
    if (model['reasoningEfforts'] !== undefined) entry.reasoningEfforts = parseModelReasoningEfforts(model['reasoningEfforts'], at + '.reasoningEfforts')
    return entry
  })
  if (models.length === 0) fail(path + '.models', 'must list at least one model')
  const result: ModelRoute = { api: api as ModelApi, baseURL: httpUrl(route['baseURL'], path + '.baseURL'), models }
  const displayName = optionalString(route['displayName'], path + '.displayName', { max: 120 })
  if (displayName !== undefined) result.displayName = displayName
  if (credential !== undefined) result.credential = credential
  return result
}

function stringDict(value: unknown, path: string, maxEntries = 100): Record<string, string> {
  const obj = record(value, path)
  const keys = Object.keys(obj)
  if (keys.length > maxEntries) fail(path, 'has too many entries')
  const out: Record<string, string> = {}
  for (const key of keys) {
    if (key.trim() === '' || key.length > 200) fail(path + '.' + key, 'must be a non-empty key')
    out[key] = string(obj[key], path + '.' + key, { max: 4096 })
  }
  return out
}

function mcpServer(value: unknown, path: string): ManagedMcpServer {
  const entry = record(value, path)
  onlyKeys(entry, path, ['name', 'transport', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'enabled'])
  const name = string(entry['name'], path + '.name', { pattern: MCP_NAME })
  const transport = string(entry['transport'], path + '.transport')
  if (!(MCP_TRANSPORTS as readonly string[]).includes(transport)) fail(path + '.transport', 'must be one of ' + MCP_TRANSPORTS.join(', '))
  const enabled = optionalBoolean(entry['enabled'], path + '.enabled')
  if (transport === 'stdio') {
    if (entry['url'] !== undefined) fail(path + '.url', 'is not allowed for stdio transport')
    if (entry['headers'] !== undefined) fail(path + '.headers', 'is not allowed for stdio transport')
    const command = string(entry['command'], path + '.command', { max: 512 })
    const out: ManagedMcpServer = { name, transport: 'stdio', command }
    if (entry['args'] !== undefined) {
      // Unlike names and URLs, process arguments may repeat: repeated flags
      // such as `--volume` or `--env` are meaningful and order-sensitive.
      out.args = array(entry['args'], path + '.args', 200).map((item, index) => string(item, path + '.args[' + String(index) + ']', { max: 1024 }))
    }
    if (entry['env'] !== undefined) out.env = stringDict(entry['env'], path + '.env')
    const cwd = optionalString(entry['cwd'], path + '.cwd', { max: 1024 })
    if (cwd !== undefined) out.cwd = cwd
    if (enabled !== undefined) out.enabled = enabled
    return out
  }
  if (entry['command'] !== undefined) fail(path + '.command', 'is not allowed for streamable-http transport')
  if (entry['args'] !== undefined) fail(path + '.args', 'is not allowed for streamable-http transport')
  if (entry['env'] !== undefined) fail(path + '.env', 'is not allowed for streamable-http transport')
  if (entry['cwd'] !== undefined) fail(path + '.cwd', 'is not allowed for streamable-http transport')
  const url = httpUrl(entry['url'], path + '.url')
  const out: ManagedMcpServer = { name, transport: 'streamable-http', url }
  if (entry['headers'] !== undefined) out.headers = stringDict(entry['headers'], path + '.headers')
  if (enabled !== undefined) out.enabled = enabled
  return out
}

function parseAgentRuntime(value: unknown, path: string): AgentRuntimePolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['python', 'packages'])
  const out: AgentRuntimePolicy = {}
  if (raw['python'] !== undefined) {
    const mode = string(raw['python'], path + '.python')
    if (!(AGENT_RUNTIME_PYTHON_MODES as readonly string[]).includes(mode)) {
      fail(path + '.python', 'must be one of ' + AGENT_RUNTIME_PYTHON_MODES.join(', '))
    }
    out.python = mode as AgentRuntimePythonMode
  }
  if (raw['packages'] !== undefined) {
    const pkgs = record(raw['packages'], path + '.packages')
    onlyKeys(pkgs, path + '.packages', AGENT_RUNTIME_PLATFORMS)
    const parsedPackages: Partial<Record<AgentRuntimePlatform, AgentRuntimePackageSpec>> = {}
    for (const platform of Object.keys(pkgs) as AgentRuntimePlatform[]) {
      const at = path + '.packages.' + platform
      const spec = record(pkgs[platform], at)
      onlyKeys(spec, at, ['sha256', 'url'])
      const sha256 = string(spec['sha256'], at + '.sha256', { max: 64, pattern: /^[0-9a-f]{64}$/i }).toLowerCase()
      const entry: AgentRuntimePackageSpec = { sha256 }
      if (spec['url'] !== undefined) entry.url = httpUrl(spec['url'], at + '.url')
      parsedPackages[platform] = entry
    }
    if (Object.keys(parsedPackages).length > 0) out.packages = parsedPackages
  }
  return out
}

function parseCua(value: unknown, path: string): CuaPolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['disabled', 'mode'])
  const out: CuaPolicy = {}
  const disabled = optionalBoolean(raw['disabled'], path + '.disabled')
  if (disabled !== undefined) out.disabled = disabled
  if (raw['mode'] !== undefined) {
    const mode = string(raw['mode'], path + '.mode')
    if (!(CUA_MODES as readonly string[]).includes(mode)) {
      fail(path + '.mode', 'must be one of ' + CUA_MODES.join(', '))
    }
    if (disabled === true && mode !== 'disabled') {
      fail(path + '.mode', 'cannot enable CUA when disabled is true')
    }
    if (disabled === false && mode === 'disabled') {
      fail(path + '.mode', 'cannot set disabled to false when mode is disabled')
    }
    out.mode = mode as CuaMode
  }
  return out
}

function parseSchedulePolicy(value: unknown, path: string): DesiredSchedulePolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['personalEnabled'])
  const out: DesiredSchedulePolicy = {}
  const personalEnabled = optionalBoolean(raw['personalEnabled'], path + '.personalEnabled')
  if (personalEnabled !== undefined) out.personalEnabled = personalEnabled
  return out
}

function parseRuleEffect(value: unknown, path: string): ProtocolRuleEffect {
  const effect = string(value, path)
  if (!(PROTOCOL_RULE_EFFECTS as readonly string[]).includes(effect)) {
    fail(path, 'must be one of ' + PROTOCOL_RULE_EFFECTS.join(', '))
  }
  return effect as ProtocolRuleEffect
}

function parseNonInteractive(value: unknown, path: string): 'deny' | 'allow' {
  const mode = string(value, path)
  if (mode !== 'deny' && mode !== 'allow') fail(path, 'must be deny or allow')
  return mode
}

function parseDlpAction(value: unknown, path: string): ProtocolDlpAction {
  const action = string(value, path)
  if (!(PROTOCOL_DLP_ACTIONS as readonly string[]).includes(action)) {
    fail(path, 'must be one of ' + PROTOCOL_DLP_ACTIONS.join(', '))
  }
  return action as ProtocolDlpAction
}

function parseMcpPolicy(value: unknown, path: string): DesiredMcpPolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['allowUserDefined'])
  const out: DesiredMcpPolicy = {}
  const allowUserDefined = optionalBoolean(raw['allowUserDefined'], path + '.allowUserDefined')
  if (allowUserDefined !== undefined) out.allowUserDefined = allowUserDefined
  return out
}

function parseSecurity(value: unknown, path: string): DesiredSecurityPolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, [
    'locked',
    'profile',
    'disallowDangerFullAccess',
    'disablePtcNodeApi',
    'files',
    'commands',
    'network',
    'dlp',
    'gatewayDlpSummary',
  ])
  const out: DesiredSecurityPolicy = {}
  const locked = optionalBoolean(raw['locked'], path + '.locked')
  if (locked !== undefined) out.locked = locked
  if (raw['profile'] !== undefined) {
    const tier = string(raw['profile'], path + '.profile')
    if (!(PROTOCOL_SECURITY_PROFILES as readonly string[]).includes(tier)) {
      fail(path + '.profile', 'must be one of ' + PROTOCOL_SECURITY_PROFILES.join(', '))
    }
    out.profile = tier as ProtocolSecurityProfileTier
  }
  const disallowDanger = optionalBoolean(raw['disallowDangerFullAccess'], path + '.disallowDangerFullAccess')
  if (disallowDanger !== undefined) out.disallowDangerFullAccess = disallowDanger
  const disablePtcNodeApi = optionalBoolean(raw['disablePtcNodeApi'], path + '.disablePtcNodeApi')
  if (disablePtcNodeApi !== undefined) out.disablePtcNodeApi = disablePtcNodeApi

  if (raw['files'] !== undefined) {
    const f = record(raw['files'], path + '.files')
    onlyKeys(f, path + '.files', ['protectSensitiveRead', 'protectEnvFiles', 'boundary', 'rules'])
    const files: NonNullable<DesiredSecurityPolicy['files']> = {}
    const protectSensitiveRead = optionalBoolean(f['protectSensitiveRead'], path + '.files.protectSensitiveRead')
    if (protectSensitiveRead !== undefined) files.protectSensitiveRead = protectSensitiveRead
    const protectEnvFiles = optionalBoolean(f['protectEnvFiles'], path + '.files.protectEnvFiles')
    if (protectEnvFiles !== undefined) files.protectEnvFiles = protectEnvFiles
    if (f['boundary'] !== undefined) {
      const b = record(f['boundary'], path + '.files.boundary')
      onlyKeys(b, path + '.files.boundary', ['mode', 'roots'])
      const mode = string(b['mode'], path + '.files.boundary.mode')
      if (mode !== 'workspace' && mode !== 'allowlisted-roots' && mode !== 'host') {
        fail(path + '.files.boundary.mode', 'must be workspace, allowlisted-roots, or host')
      }
      files.boundary = {
        mode,
        ...(b['roots'] !== undefined ? { roots: stringArray(b['roots'], path + '.files.boundary.roots', { max: 1024 }) } : {}),
      }
    }
    if (f['rules'] !== undefined) {
      files.rules = array(f['rules'], path + '.files.rules', 200).map((item, idx) => {
        const at = path + '.files.rules[' + String(idx) + ']'
        const r = record(item, at)
        onlyKeys(r, at, ['id', 'pathPattern', 'actions', 'effect', 'source', 'onNonInteractive'])
        const actions = array(r['actions'], at + '.actions', 10).map((act, ai) => {
          const val = string(act, at + '.actions[' + String(ai) + ']')
          if (!(PROTOCOL_FILE_ACTIONS as readonly string[]).includes(val)) {
            fail(at + '.actions[' + String(ai) + ']', 'must be one of ' + PROTOCOL_FILE_ACTIONS.join(', '))
          }
          return val as ProtocolFileAction
        })
        if (actions.length === 0) fail(at + '.actions', 'must list at least one action')
        const source = string(r['source'], at + '.source')
        if (source !== 'builtin' && source !== 'enterprise' && source !== 'user') {
          fail(at + '.source', 'must be builtin, enterprise, or user')
        }
        return {
          id: string(r['id'], at + '.id', { max: 128 }),
          pathPattern: string(r['pathPattern'], at + '.pathPattern', { max: 512 }),
          actions,
          effect: parseRuleEffect(r['effect'], at + '.effect'),
          source,
          ...(r['onNonInteractive'] !== undefined ? { onNonInteractive: parseNonInteractive(r['onNonInteractive'], at + '.onNonInteractive') } : {}),
        }
      })
    }
    out.files = files
  }

  if (raw['commands'] !== undefined) {
    const c = record(raw['commands'], path + '.commands')
    onlyKeys(c, path + '.commands', ['enabled', 'categories', 'optionalHardening', 'customRules'])
    const commands: NonNullable<DesiredSecurityPolicy['commands']> = {}
    const enabled = optionalBoolean(c['enabled'], path + '.commands.enabled')
    if (enabled !== undefined) commands.enabled = enabled
    if (c['categories'] !== undefined) {
      const cats = record(c['categories'], path + '.commands.categories')
      onlyKeys(cats, path + '.commands.categories', PROTOCOL_COMMAND_CATEGORIES)
      const parsedCats: NonNullable<NonNullable<DesiredSecurityPolicy['commands']>['categories']> = {}
      for (const key of Object.keys(cats) as ProtocolCommandCategory[]) {
        const at = path + '.commands.categories.' + key
        const entry = record(cats[key], at)
        onlyKeys(entry, at, ['effect', 'onNonInteractive'])
        parsedCats[key] = {
          effect: parseRuleEffect(entry['effect'], at + '.effect'),
          ...(entry['onNonInteractive'] !== undefined ? { onNonInteractive: parseNonInteractive(entry['onNonInteractive'], at + '.onNonInteractive') } : {}),
        }
      }
      commands.categories = parsedCats
    }
    if (c['optionalHardening'] !== undefined) {
      const oh = record(c['optionalHardening'], path + '.commands.optionalHardening')
      onlyKeys(oh, path + '.commands.optionalHardening', ['wsl', 'osascript'])
      const parsedOh: { wsl?: boolean; osascript?: boolean } = {}
      const wsl = optionalBoolean(oh['wsl'], path + '.commands.optionalHardening.wsl')
      if (wsl !== undefined) parsedOh.wsl = wsl
      const osascript = optionalBoolean(oh['osascript'], path + '.commands.optionalHardening.osascript')
      if (osascript !== undefined) parsedOh.osascript = osascript
      commands.optionalHardening = parsedOh
    }
    if (c['customRules'] !== undefined) {
      commands.customRules = array(c['customRules'], path + '.commands.customRules', 100).map((item, idx) => {
        const at = path + '.commands.customRules[' + String(idx) + ']'
        const r = record(item, at)
        onlyKeys(r, at, ['id', 'name', 'pattern', 'effect', 'onNonInteractive'])
        return {
          id: string(r['id'], at + '.id', { max: 128 }),
          name: string(r['name'], at + '.name', { max: 200 }),
          pattern: string(r['pattern'], at + '.pattern', { max: 512 }),
          effect: parseRuleEffect(r['effect'], at + '.effect'),
          ...(r['onNonInteractive'] !== undefined ? { onNonInteractive: parseNonInteractive(r['onNonInteractive'], at + '.onNonInteractive') } : {}),
        }
      })
    }
    out.commands = commands
  }

  if (raw['network'] !== undefined) {
    const n = record(raw['network'], path + '.network')
    onlyKeys(n, path + '.network', ['egress'])
    if (n['egress'] !== undefined) {
      const e = record(n['egress'], path + '.network.egress')
      onlyKeys(e, path + '.network.egress', [
        'allowDomains',
        'denyDomains',
        'allowIntranetHttp',
        'intranetSuffixes',
        'remoteHttpEffect',
        'onNonInteractive',
        'allowedCidrs',
        'hostnameAllowlist',
      ])
      const egress: NonNullable<NonNullable<DesiredSecurityPolicy['network']>['egress']> = {}
      if (e['allowDomains'] !== undefined) egress.allowDomains = stringArray(e['allowDomains'], path + '.network.egress.allowDomains', { max: 255 })
      if (e['denyDomains'] !== undefined) egress.denyDomains = stringArray(e['denyDomains'], path + '.network.egress.denyDomains', { max: 255 })
      const allowIntranetHttp = optionalBoolean(e['allowIntranetHttp'], path + '.network.egress.allowIntranetHttp')
      if (allowIntranetHttp !== undefined) egress.allowIntranetHttp = allowIntranetHttp
      if (e['intranetSuffixes'] !== undefined) egress.intranetSuffixes = stringArray(e['intranetSuffixes'], path + '.network.egress.intranetSuffixes', { max: 128 })
      if (e['remoteHttpEffect'] !== undefined) egress.remoteHttpEffect = parseRuleEffect(e['remoteHttpEffect'], path + '.network.egress.remoteHttpEffect')
      if (e['onNonInteractive'] !== undefined) egress.onNonInteractive = parseNonInteractive(e['onNonInteractive'], path + '.network.egress.onNonInteractive')
      if (e['allowedCidrs'] !== undefined) {
        const isStrictIpv4 = (addr: string): boolean => {
          const octets = addr.split('.')
          return octets.length === 4 && octets.every(part => /^(?:0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255)
        }
        const isStrictIpv6 = (addr: string): boolean => {
          if (addr === '' || addr.includes('%')) return false
          const halves = addr.split('::')
          if (halves.length > 2) return false
          const parseSide = (side: string): number | undefined => {
            if (side === '') return 0
            const tokens = side.split(':')
            let groups = 0
            for (let i = 0; i < tokens.length; i += 1) {
              const tok = tokens[i] ?? ''
              if (tok.includes('.')) {
                if (i !== tokens.length - 1 || !isStrictIpv4(tok)) return undefined
                groups += 2
              } else {
                if (!/^[0-9a-f]{1,4}$/iu.test(tok)) return undefined
                groups += 1
              }
            }
            return groups
          }
          const left = parseSide(halves[0] ?? '')
          if (left === undefined) return false
          if (halves.length === 1) return left === 8
          const right = parseSide(halves[1] ?? '')
          return right !== undefined && left + right < 8
        }
        const cidrs = stringArray(e['allowedCidrs'], path + '.network.egress.allowedCidrs', { max: 64 })
        for (const cidr of cidrs) {
          const slash = cidr.indexOf('/')
          const prefixRaw = slash > 0 && slash === cidr.lastIndexOf('/') ? cidr.slice(slash + 1).trim() : ''
          const netPart = slash > 0 ? cidr.slice(0, slash).trim() : ''
          const validPrefix = /^(?:0|[1-9]\d{0,2})$/u.test(prefixRaw)
          const isIpv4Cidr = validPrefix && isStrictIpv4(netPart) && Number(prefixRaw) <= 32
          const isIpv6Cidr = validPrefix && netPart.includes(':') && isStrictIpv6(netPart) && Number(prefixRaw) <= 128
          if (!isIpv4Cidr && !isIpv6Cidr) {
            fail(path + '.network.egress.allowedCidrs', 'contains invalid CIDR: ' + cidr)
          }
        }
        egress.allowedCidrs = cidrs
      }
      if (e['hostnameAllowlist'] !== undefined) egress.hostnameAllowlist = stringArray(e['hostnameAllowlist'], path + '.network.egress.hostnameAllowlist', { max: 255 })
      out.network = { egress }
    }
  }

  if (raw['dlp'] !== undefined) {
    const d = record(raw['dlp'], path + '.dlp')
    onlyKeys(d, path + '.dlp', ['enabled', 'action', 'excludePublicExamples', 'ignorePatterns'])
    const dlp: NonNullable<DesiredSecurityPolicy['dlp']> = {}
    const enabled = optionalBoolean(d['enabled'], path + '.dlp.enabled')
    if (enabled !== undefined) dlp.enabled = enabled
    if (d['action'] !== undefined) dlp.action = parseDlpAction(d['action'], path + '.dlp.action')
    const excludePublicExamples = optionalBoolean(d['excludePublicExamples'], path + '.dlp.excludePublicExamples')
    if (excludePublicExamples !== undefined) dlp.excludePublicExamples = excludePublicExamples
    if (d['ignorePatterns'] !== undefined) dlp.ignorePatterns = stringArray(d['ignorePatterns'], path + '.dlp.ignorePatterns', { max: 256 })
    out.dlp = dlp
  }

  if (raw['gatewayDlpSummary'] !== undefined) {
    const s = record(raw['gatewayDlpSummary'], path + '.gatewayDlpSummary')
    onlyKeys(s, path + '.gatewayDlpSummary', ['enabled', 'action'])
    out.gatewayDlpSummary = {
      enabled: boolean(s['enabled'], path + '.gatewayDlpSummary.enabled'),
      action: parseDlpAction(s['action'], path + '.gatewayDlpSummary.action'),
    }
  }

  return out
}

function parseKnowledgeCreationPolicy(value: unknown, path: string): DesiredKnowledgeCreationPolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['enabled', 'allowedSpaceTypes', 'crossDeptAllowed', 'maxSpacesPerCreator', 'createdCount'])
  const enabled = boolean(raw['enabled'], path + '.enabled')
  const rawTypes = array(raw['allowedSpaceTypes'], path + '.allowedSpaceTypes', 10)
  const allowedSpaceTypes: KbSpaceType[] = []
  for (let i = 0; i < rawTypes.length; i += 1) {
    const item = string(rawTypes[i], `${path}.allowedSpaceTypes[${String(i)}]`)
    if (!(KB_SPACE_TYPES as readonly string[]).includes(item)) {
      fail(`${path}.allowedSpaceTypes[${String(i)}]`, 'must be one of ' + KB_SPACE_TYPES.join(', '))
    }
    if (!allowedSpaceTypes.includes(item as KbSpaceType)) {
      allowedSpaceTypes.push(item as KbSpaceType)
    }
  }
  const crossDeptAllowed = boolean(raw['crossDeptAllowed'], path + '.crossDeptAllowed')
  const maxSpacesPerCreator = integer(raw['maxSpacesPerCreator'], path + '.maxSpacesPerCreator', 0, 200)
  const createdCount = integer(raw['createdCount'], path + '.createdCount', 0, Number.MAX_SAFE_INTEGER)
  return { enabled, allowedSpaceTypes, crossDeptAllowed, maxSpacesPerCreator, createdCount }
}

function parseKnowledge(value: unknown, path: string): DesiredKnowledgeConfig {
  const raw = record(value, path)
  onlyKeys(raw, path, ['serverUrl', 'credential', 'spaces', 'maxFileBytes', 'maxLocalBytes', 'creationPolicy'])
  const serverUrl = httpUrl(raw['serverUrl'], path + '.serverUrl')
  const credential = string(raw['credential'], path + '.credential', { pattern: CREDENTIAL_NAME })
  const ids = new Set<string>()
  const slugs = new Set<string>()
  const spaces = array(raw['spaces'], path + '.spaces', 200).map((item, index) => {
    const at = path + '.spaces[' + String(index) + ']'
    const space = record(item, at)
    onlyKeys(space, at, ['id', 'slug', 'name', 'description', 'permission', 'syncPolicy', 'subscribed', 'spaceType', 'isManager', 'allowContributions', 'manifestRevision', 'manifestHash', 'maintainPrefixes'])
    const id = string(space['id'], at + '.id', { pattern: KB_SPACE_ID })
    if (ids.has(id)) fail(at + '.id', 'is a duplicate')
    ids.add(id)
    const slug = string(space['slug'], at + '.slug', { pattern: KB_SLUG })
    if (slugs.has(slug)) fail(at + '.slug', 'is a duplicate')
    slugs.add(slug)
    const name = string(space['name'], at + '.name', { max: 120 })
    const description = optionalString(space['description'], at + '.description', { max: 500 })
    const permission = string(space['permission'], at + '.permission')
    if (!(KB_PERMISSIONS as readonly string[]).includes(permission)) {
      fail(at + '.permission', 'must be one of ' + KB_PERMISSIONS.join(', '))
    }
    const syncPolicy = string(space['syncPolicy'], at + '.syncPolicy')
    if (!(KB_SYNC_POLICIES as readonly string[]).includes(syncPolicy)) {
      fail(at + '.syncPolicy', 'must be one of ' + KB_SYNC_POLICIES.join(', '))
    }
    const subscribed = boolean(space['subscribed'], at + '.subscribed')
    const out: ManagedKnowledgeSpace = {
      id,
      slug,
      name,
      ...(description !== undefined ? { description } : {}),
      permission: permission as KbPermission,
      syncPolicy: syncPolicy as KbSyncPolicy,
      subscribed,
    }
    if (space['spaceType'] !== undefined) {
      const spaceType = string(space['spaceType'], at + '.spaceType')
      if (!(KB_SPACE_TYPES as readonly string[]).includes(spaceType)) {
        fail(at + '.spaceType', 'must be one of ' + KB_SPACE_TYPES.join(', '))
      }
      out.spaceType = spaceType as KbSpaceType
    }
    if (space['isManager'] !== undefined) {
      out.isManager = boolean(space['isManager'], at + '.isManager')
    }
    if (space['allowContributions'] !== undefined) {
      out.allowContributions = boolean(space['allowContributions'], at + '.allowContributions')
    }
    if (space['manifestRevision'] !== undefined) {
      out.manifestRevision = integer(space['manifestRevision'], at + '.manifestRevision', 1, Number.MAX_SAFE_INTEGER)
    }
    if (space['manifestHash'] !== undefined) {
      out.manifestHash = string(space['manifestHash'], at + '.manifestHash', { max: 64, pattern: KB_SHA256 })
    }
    if (space['maintainPrefixes'] !== undefined) {
      out.maintainPrefixes = array(space['maintainPrefixes'], at + '.maintainPrefixes', 200).map((prefix, prefixIndex) => string(prefix, at + '.maintainPrefixes[' + prefixIndex + ']', { max: 4096 }))
    }
    return out
  })
  const out: DesiredKnowledgeConfig = { serverUrl, credential, spaces }
  if (raw['maxFileBytes'] !== undefined) {
    out.maxFileBytes = integer(raw['maxFileBytes'], path + '.maxFileBytes', 1, 524_288_000)
  }
  if (raw['maxLocalBytes'] !== undefined) {
    out.maxLocalBytes = integer(raw['maxLocalBytes'], path + '.maxLocalBytes', 1, 107_374_182_400)
  }
  if (raw['creationPolicy'] !== undefined) {
    out.creationPolicy = parseKnowledgeCreationPolicy(raw['creationPolicy'], path + '.creationPolicy')
  }
  return out
}

function parseTelemetry(value: unknown, path: string): DesiredTelemetryConfig {
  const raw = record(value, path)
  onlyKeys(raw, path, ['enabled', 'endpoint', 'batchSize', 'flushIntervalMs', 'maxSpoolBytes', 'uploadArtifacts'])
  const out: DesiredTelemetryConfig = {}
  const enabled = optionalBoolean(raw['enabled'], path + '.enabled')
  if (enabled !== undefined) out.enabled = enabled
  if (raw['endpoint'] !== undefined) out.endpoint = httpUrl(raw['endpoint'], path + '.endpoint')
  if (raw['batchSize'] !== undefined) out.batchSize = integer(raw['batchSize'], path + '.batchSize', 1, 500)
  if (raw['flushIntervalMs'] !== undefined) out.flushIntervalMs = integer(raw['flushIntervalMs'], path + '.flushIntervalMs', 1000, 300_000)
  if (raw['maxSpoolBytes'] !== undefined) out.maxSpoolBytes = integer(raw['maxSpoolBytes'], path + '.maxSpoolBytes', 65_536, 104_857_600)
  const uploadArtifacts = optionalBoolean(raw['uploadArtifacts'], path + '.uploadArtifacts')
  if (uploadArtifacts !== undefined) out.uploadArtifacts = uploadArtifacts
  return out
}

const UI_PREF_KEY = /^[A-Za-z0-9_.-]{1,64}$/
const FORBIDDEN_UI_PREF_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function parsePreferences(value: unknown, path: string): DesiredPreferencesConfig {
  const raw = record(value, path)
  onlyKeys(raw, path, ['manualPlugins', 'defaultModel', 'uiPrefs', 'updatedAt'])
  const out: DesiredPreferencesConfig = {}
  if (raw['manualPlugins'] !== undefined) {
    const items = array(raw['manualPlugins'], path + '.manualPlugins', 100)
    const plugins: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < items.length; i += 1) {
      const name = string(items[i], `${path}.manualPlugins[${String(i)}]`, { pattern: PACKAGE_NAME, max: 214 })
      if (!seen.has(name)) {
        seen.add(name)
        plugins.push(name)
      }
    }
    out.manualPlugins = plugins
  }
  if (raw['defaultModel'] !== undefined) {
    if (raw['defaultModel'] === null) {
      out.defaultModel = null
    } else {
      const sel = record(raw['defaultModel'], path + '.defaultModel')
      onlyKeys(sel, path + '.defaultModel', ['provider', 'model'])
      const provider = string(sel['provider'], path + '.defaultModel.provider', { pattern: PROVIDER_KEY })
      const model = string(sel['model'], path + '.defaultModel.model', { pattern: MODEL_ID })
      out.defaultModel = { provider, model }
    }
  }
  if (raw['uiPrefs'] !== undefined) {
    const prefs = record(raw['uiPrefs'], path + '.uiPrefs')
    const entries = Object.entries(prefs)
    if (entries.length > 64) fail(path + '.uiPrefs', 'too many keys (max 64)')
    const clean: Record<string, string | number | boolean> = {}
    for (const [key, val] of entries) {
      const at = `${path}.uiPrefs.${key}`
      if (!UI_PREF_KEY.test(key) || FORBIDDEN_UI_PREF_KEYS.has(key)) fail(at, 'must be 1..64 characters of [A-Za-z0-9_.-]')
      if (typeof val === 'boolean') {
        clean[key] = val
      } else if (typeof val === 'number') {
        if (!Number.isFinite(val)) fail(at, 'must be a finite number')
        clean[key] = val
      } else if (typeof val === 'string') {
        if (val.length > 256) fail(at, 'must be at most 256 characters')
        clean[key] = val
      } else {
        fail(at, 'must be a string, number, or boolean')
      }
    }
    out.uiPrefs = clean
  }
  if (raw['updatedAt'] !== undefined) {
    out.updatedAt = isoTimestamp(raw['updatedAt'], path + '.updatedAt')
  }
  return out
}

function parseWorkspacePolicy(value: unknown, path: string): DesiredWorkspacePolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['cloudExecutionEnabled', 'defaultKind', 'allowedKinds', 'autoEscalate', 'browserPoolEnabled', 'vdIdleDemoteMinutes'])
  const cloudExecutionEnabled = boolean(raw['cloudExecutionEnabled'], path + '.cloudExecutionEnabled')
  const rawDefaultKind = string(raw['defaultKind'], path + '.defaultKind')
  if (!(WEB_WORKSPACE_KINDS as readonly string[]).includes(rawDefaultKind)) {
    fail(path + '.defaultKind', 'must be one of ' + WEB_WORKSPACE_KINDS.join(', '))
  }
  const defaultKind = rawDefaultKind as WebWorkspaceKind
  const rawAllowedKinds = stringArray(raw['allowedKinds'], path + '.allowedKinds', { max: 32 })
  if (rawAllowedKinds.length === 0) {
    fail(path + '.allowedKinds', 'must not be empty')
  }
  const allowedKinds: WebWorkspaceKind[] = []
  for (let i = 0; i < rawAllowedKinds.length; i += 1) {
    const kind = rawAllowedKinds[i]
    if (kind === undefined || !(WEB_WORKSPACE_KINDS as readonly string[]).includes(kind)) {
      fail(path + '.allowedKinds[' + String(i) + ']', 'must be one of ' + WEB_WORKSPACE_KINDS.join(', '))
    }
    allowedKinds.push(kind as WebWorkspaceKind)
  }
  const autoEscalate = boolean(raw['autoEscalate'], path + '.autoEscalate')
  const browserPoolEnabled = boolean(raw['browserPoolEnabled'], path + '.browserPoolEnabled')
  const vdIdleDemoteMinutes = integer(raw['vdIdleDemoteMinutes'], path + '.vdIdleDemoteMinutes', 5, 1440)
  if (!allowedKinds.includes(defaultKind)) {
    fail(path + '.defaultKind', 'must be included in allowedKinds')
  }
  if (autoEscalate && (!cloudExecutionEnabled || !allowedKinds.includes('virtual_desktop'))) {
    fail(path + '.autoEscalate', 'requires cloudExecutionEnabled and virtual_desktop in allowedKinds')
  }
  return {
    cloudExecutionEnabled,
    defaultKind,
    allowedKinds,
    autoEscalate,
    browserPoolEnabled,
    vdIdleDemoteMinutes,
  }
}

function parseRemoteApprovalPolicy(value: unknown, path: string): DesiredRemoteApprovalPolicy {
  const raw = record(value, path)
  onlyKeys(raw, path, ['enabled'])
  return { enabled: boolean(raw['enabled'], path + '.enabled') }
}

function parse(value: unknown): DesiredState {
  const doc = record(value, '$')
  onlyKeys(doc, '$', ['schema', 'version', 'revision', 'issuedAt', 'expiresAt', 'organization', 'source', 'models',
    'credentials', 'plugins', 'skills', 'mcp', 'mcpPolicy', 'tools', 'security', 'updates', 'offline', 'wipe', 'allowPersonal', 'branding', 'agentRuntime', 'cua', 'knowledge', 'telemetry', 'preferences', 'schedule', 'workspace', 'remoteApproval'])
  if (doc['schema'] !== DESIRED_STATE_SCHEMA) fail('$.schema', 'must be ' + DESIRED_STATE_SCHEMA)
  if (doc['version'] !== DESIRED_STATE_VERSION) fail('$.version', 'unsupported version; update DSMatrix')
  const organization = record(doc['organization'], '$.organization')
  onlyKeys(organization, '$.organization', ['id', 'name'])
  const state: DesiredState = {
    schema: DESIRED_STATE_SCHEMA,
    version: DESIRED_STATE_VERSION,
    revision: integer(doc['revision'], '$.revision', 0, Number.MAX_SAFE_INTEGER),
    issuedAt: isoTimestamp(doc['issuedAt'], '$.issuedAt'),
    organization: {
      id: string(organization['id'], '$.organization.id', { pattern: ID }),
      name: string(organization['name'], '$.organization.name', { max: 200 }),
    },
  }
  if (doc['expiresAt'] !== undefined) state.expiresAt = isoTimestamp(doc['expiresAt'], '$.expiresAt')
  if (doc['source'] !== undefined) {
    const source = record(doc['source'], '$.source')
    onlyKeys(source, '$.source', ['profiles'])
    state.source = {
      profiles: array(source['profiles'], '$.source.profiles', 100).map((item, index) => {
        const at = '$.source.profiles[' + String(index) + ']'
        const profile = record(item, at)
        onlyKeys(profile, at, ['id', 'version'])
        return { id: string(profile['id'], at + '.id', { pattern: ID }), version: integer(profile['version'], at + '.version', 0, Number.MAX_SAFE_INTEGER) }
      }),
    }
  }
  if (doc['credentials'] !== undefined) {
    const credentials = record(doc['credentials'], '$.credentials')
    const values: Record<string, string> = {}
    for (const [name, secret] of Object.entries(credentials)) {
      const at = '$.credentials.' + name
      if (!CREDENTIAL_NAME.test(name)) fail(at, 'must be an UPPER_SNAKE reference name')
      values[name] = string(secret, at, { max: 8192 })
    }
    state.credentials = values
  }
  if (doc['models'] !== undefined) {
    const models = record(doc['models'], '$.models')
    onlyKeys(models, '$.models', ['providers', 'default'])
    const providers = record(models['providers'], '$.models.providers')
    const routes: Record<string, ModelRoute> = {}
    for (const [key, route] of Object.entries(providers)) {
      if (!PROVIDER_KEY.test(key)) fail('$.models.providers.' + key, 'must be a lowercase hyphenated route key')
      routes[key] = modelRoute(route, '$.models.providers.' + key)
    }
    state.models = { providers: routes }
    if (models['default'] !== undefined) {
      const selection = record(models['default'], '$.models.default')
      onlyKeys(selection, '$.models.default', ['provider', 'model'])
      const provider = string(selection['provider'], '$.models.default.provider', { pattern: PROVIDER_KEY })
      const model = string(selection['model'], '$.models.default.model', { pattern: MODEL_ID })
      if (!routes[provider]?.models.some(entry => entry.id === model)) fail('$.models.default', 'must name a listed provider and model')
      state.models.default = { provider, model }
    }
  }
  if (doc['plugins'] !== undefined) {
    const plugins = record(doc['plugins'], '$.plugins')
    onlyKeys(plugins, '$.plugins', ['indexes', 'registry', 'fallbackRegistries', 'required', 'blocked'])
    state.plugins = {}
    if (plugins['indexes'] !== undefined) {
      state.plugins.indexes = stringArray(plugins['indexes'], '$.plugins.indexes').map((url, index) => httpUrl(url, '$.plugins.indexes[' + String(index) + ']'))
    }
    if (plugins['registry'] !== undefined) state.plugins.registry = httpUrl(plugins['registry'], '$.plugins.registry')
    if (plugins['fallbackRegistries'] !== undefined) {
      state.plugins.fallbackRegistries = stringArray(plugins['fallbackRegistries'], '$.plugins.fallbackRegistries')
        .map((url, index) => httpUrl(url, '$.plugins.fallbackRegistries[' + String(index) + ']'))
    }
    if (plugins['blocked'] !== undefined) state.plugins.blocked = stringArray(plugins['blocked'], '$.plugins.blocked', { pattern: PACKAGE_NAME, max: 214 })
    if (plugins['required'] !== undefined) {
      const names = new Set<string>()
      state.plugins.required = array(plugins['required'], '$.plugins.required', 200).map((item, index) => {
        const at = '$.plugins.required[' + String(index) + ']'
        const plugin = record(item, at)
        onlyKeys(plugin, at, ['name', 'spec', 'policy'])
        const name = string(plugin['name'], at + '.name', { pattern: PACKAGE_NAME, max: 214 })
        if (names.has(name)) fail(at + '.name', 'is a duplicate')
        if (state.plugins?.blocked?.includes(name) === true) fail(at + '.name', 'is also blocked')
        let policy: PluginInstallPolicy | undefined
        if (plugin['policy'] !== undefined) {
          const rawPolicy = string(plugin['policy'], at + '.policy')
          if (!(PLUGIN_INSTALL_POLICIES as readonly string[]).includes(rawPolicy)) {
            fail(at + '.policy', 'must be one of ' + PLUGIN_INSTALL_POLICIES.join(', '))
          }
          policy = rawPolicy as PluginInstallPolicy
        }
        names.add(name)
        return {
          name,
          spec: pluginSpec(name, plugin['spec'], at + '.spec'),
          ...policy !== undefined && { policy },
        }
      })
    }
  }
  if (doc['skills'] !== undefined) {
    const names = new Set<string>()
    state.skills = array(doc['skills'], '$.skills', 200).map((item, index) => {
      const at = '$.skills[' + String(index) + ']'
      const skill = record(item, at)
      onlyKeys(skill, at, ['name', 'files', 'bundle'])
      const name = string(skill['name'], at + '.name', { pattern: SKILL_NAME })
      if (names.has(name)) fail(at + '.name', 'is a duplicate')
      names.add(name)
      if (skill['files'] === undefined && skill['bundle'] === undefined) {
        fail(at, 'must include files or bundle')
      }
      if (skill['files'] !== undefined && skill['bundle'] !== undefined) {
        fail(at, 'must not specify both files and bundle')
      }
      if (skill['bundle'] !== undefined) {
        const bundle = record(skill['bundle'], at + '.bundle')
        onlyKeys(bundle, at + '.bundle', ['sha256', 'fileCount', 'totalBytes'])
        const sha256 = string(bundle['sha256'], at + '.bundle.sha256', { pattern: /^[0-9a-f]{64}$/ })
        const fileCount = integer(bundle['fileCount'], at + '.bundle.fileCount', 1, MAX_SKILL_FILES)
        const totalBytes = integer(bundle['totalBytes'], at + '.bundle.totalBytes', 0, MAX_SKILL_BUNDLE_BYTES)
        return { name, bundle: { sha256, fileCount, totalBytes } }
      }
      const out = parseSkillFilesObject(skill['files'], at + '.files')
      return { name, files: out }
    })
  }
  if (doc['mcp'] !== undefined) {
    const names = new Set<string>()
    state.mcp = array(doc['mcp'], '$.mcp', 200).map((item, index) => {
      const at = '$.mcp[' + String(index) + ']'
      const parsed = mcpServer(item, at)
      if (names.has(parsed.name)) fail(at + '.name', 'is a duplicate')
      names.add(parsed.name)
      return parsed
    })
  }
  if (doc['mcpPolicy'] !== undefined) {
    state.mcpPolicy = parseMcpPolicy(doc['mcpPolicy'], '$.mcpPolicy')
  }
  if (doc['tools'] !== undefined) {
    const tools = record(doc['tools'], '$.tools')
    onlyKeys(tools, '$.tools', ['deny', 'denyCapabilities', 'denyMcp', 'message'])
    state.tools = {}
    if (tools['deny'] !== undefined) state.tools.deny = stringArray(tools['deny'], '$.tools.deny', { pattern: TOOL_NAME })
    if (tools['denyCapabilities'] !== undefined) {
      const caps = stringArray(tools['denyCapabilities'], '$.tools.denyCapabilities')
      for (let i = 0; i < caps.length; i += 1) {
        const cap = caps[i]
        if (cap === undefined || !(PROTOCOL_TOOL_CAPABILITIES as readonly string[]).includes(cap)) {
          fail('$.tools.denyCapabilities[' + String(i) + ']', 'must be one of ' + PROTOCOL_TOOL_CAPABILITIES.join(', '))
        }
      }
      state.tools.denyCapabilities = caps as ProtocolToolCapability[]
    }
    if (tools['denyMcp'] !== undefined) {
      state.tools.denyMcp = array(tools['denyMcp'], '$.tools.denyMcp', 200).map((item, idx) => {
        const at = '$.tools.denyMcp[' + String(idx) + ']'
        const ref = record(item, at)
        onlyKeys(ref, at, ['server', 'tool'])
        const server = string(ref['server'], at + '.server', { pattern: MCP_NAME })
        const tool = optionalString(ref['tool'], at + '.tool', { max: 128 })
        return tool === undefined ? { server } : { server, tool }
      })
    }
    const message = optionalString(tools['message'], '$.tools.message', { max: 500 })
    if (message !== undefined) state.tools.message = message
  }
  if (doc['security'] !== undefined) {
    state.security = parseSecurity(doc['security'], '$.security')
  }
  if (doc['updates'] !== undefined) {
    const updates = record(doc['updates'], '$.updates')
    onlyKeys(updates, '$.updates', ['feedUrl', 'autoCheck', 'force', 'minVersion'])
    state.updates = {}
    if (updates['feedUrl'] !== undefined) state.updates.feedUrl = httpUrl(updates['feedUrl'], '$.updates.feedUrl')
    const autoCheck = optionalBoolean(updates['autoCheck'], '$.updates.autoCheck')
    if (autoCheck !== undefined) state.updates.autoCheck = autoCheck
    const force = optionalBoolean(updates['force'], '$.updates.force')
    if (force !== undefined) state.updates.force = force
    const minVersion = optionalString(updates['minVersion'], '$.updates.minVersion', { max: 64, pattern: CLIENT_VERSION_RE })
    if (minVersion !== undefined) state.updates.minVersion = minVersion
  }
  if (doc['offline'] !== undefined) {
    const offline = record(doc['offline'], '$.offline')
    onlyKeys(offline, '$.offline', ['graceDays'])
    state.offline = {}
    if (offline['graceDays'] !== undefined) state.offline.graceDays = integer(offline['graceDays'], '$.offline.graceDays', 0, 365)
  }
  if (doc['wipe'] !== undefined) state.wipe = boolean(doc['wipe'], '$.wipe')
  if (doc['allowPersonal'] !== undefined) state.allowPersonal = boolean(doc['allowPersonal'], '$.allowPersonal')
  if (doc['branding'] !== undefined) {
    const raw = record(doc['branding'], '$.branding')
    onlyKeys(raw, '$.branding', ['appName', 'workbenchTitle', 'logoSvg'])
    const branding: EnterpriseBranding = {}
    const appName = optionalString(raw['appName'], '$.branding.appName', { max: 60 })
    if (appName !== undefined && appName.trim() !== '') branding.appName = appName.trim()
    const workbenchTitle = optionalString(raw['workbenchTitle'], '$.branding.workbenchTitle', { max: 40 })
    if (workbenchTitle !== undefined && workbenchTitle.trim() !== '') branding.workbenchTitle = workbenchTitle.trim()
    if (raw['logoSvg'] !== undefined) {
      branding.logoSvg = validateSafeLogoSvg(raw['logoSvg'], '$.branding.logoSvg')
    }
    if (branding.appName !== undefined || branding.workbenchTitle !== undefined || branding.logoSvg !== undefined) {
      state.branding = branding
    }
  }
  if (doc['agentRuntime'] !== undefined) {
    state.agentRuntime = parseAgentRuntime(doc['agentRuntime'], '$.agentRuntime')
  }
  if (doc['cua'] !== undefined) {
    state.cua = parseCua(doc['cua'], '$.cua')
  }
  if (doc['knowledge'] !== undefined) {
    state.knowledge = parseKnowledge(doc['knowledge'], '$.knowledge')
  }
  if (doc['telemetry'] !== undefined) {
    state.telemetry = parseTelemetry(doc['telemetry'], '$.telemetry')
  }
  if (doc['preferences'] !== undefined) {
    state.preferences = parsePreferences(doc['preferences'], '$.preferences')
  }
  if (doc['schedule'] !== undefined) {
    state.schedule = parseSchedulePolicy(doc['schedule'], '$.schedule')
  }
  if (doc['workspace'] !== undefined) {
    state.workspace = parseWorkspacePolicy(doc['workspace'], '$.workspace')
  }
  if (doc['remoteApproval'] !== undefined) {
    state.remoteApproval = parseRemoteApprovalPolicy(doc['remoteApproval'], '$.remoteApproval')
  }
  return state
}

/** Validate an untrusted document. Unknown fields are refused, not ignored. */
export function validateDesiredState(value: unknown): Result<DesiredState> {
  return asResult(() => parse(value))
}

/** Default offline grace when a document does not say. */
export const DEFAULT_GRACE_DAYS = 7

/** Maximum tolerated backward clock jump before rejecting offline cache usage. */
export const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000

/** Whether a cached document may still be applied at `now`. */
export function usableOffline(state: DesiredState, receivedAt: number, now: number): boolean {
  if (!Number.isFinite(receivedAt) || !Number.isFinite(now)) return false
  if (now + CLOCK_ROLLBACK_TOLERANCE_MS < receivedAt) return false
  const issuedAtMs = Date.parse(state.issuedAt)
  if (
    receivedAt > 0
    && Number.isFinite(issuedAtMs)
    && receivedAt + CLOCK_ROLLBACK_TOLERANCE_MS >= issuedAtMs
    && now + CLOCK_ROLLBACK_TOLERANCE_MS < issuedAtMs
  ) {
    return false
  }
  if (state.expiresAt !== undefined && Date.parse(state.expiresAt) <= now) return false
  const graceDays = state.offline?.graceDays ?? DEFAULT_GRACE_DAYS
  return now - receivedAt <= graceDays * 24 * 60 * 60 * 1000
}
