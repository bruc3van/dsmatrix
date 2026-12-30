import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { canonicalJson, isScriptPath, MAX_SKILL_BUNDLE_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, validateSkillFiles, type DesiredState, type ManagedSkill, type WebWorkspaceKind } from '@dsmatrix/protocol'
import { compileDeniedTools } from '@dsmatrix/security-policy/catalog'
import { dump, load } from 'js-yaml'
import { writeAtomic } from './atomic-file.ts'
import { parsePatch, PLUGIN_MARKET_BUNDLE } from './patch-yaml.ts'

export type TargetProfile = 'desktop' | 'headless' | 'web'

const ALL_TARGET_PROFILES: readonly TargetProfile[] = ['desktop', 'headless', 'web']
export const WEB_SHIPPED_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] as const
export const DESKTOP_PROFILE: TargetProfile = 'desktop'
export const MANAGED_BLOCK_START = '# --- dsmatrix managed (written by DSMatrix; edits here are replaced) ---'
export const MANAGED_BLOCK_END = '# --- end dsmatrix managed ---'
export const LEGACY_LEDGER_FILE = '.dsmatrix-managed.json'
export function ledgerFileName(targetProfile: TargetProfile = DESKTOP_PROFILE): string {
  return `.dsmatrix-managed.${targetProfile}.json`
}
export const LEDGER_FILE = ledgerFileName(DESKTOP_PROFILE)
export const SKILL_MARKER = '.dsmatrix-managed'
export const POLICY_PLUGIN_ID = 'dsmatrix-policy'
export const WORKBENCH_PLUGIN_ID = 'dsmatrix-workbench'
export const KNOWLEDGE_PLUGIN_ID = 'dsmatrix-knowledge'
export const ENTERPRISE_HOST_PLUGIN_ID = 'dsmatrix-enterprise-host'
export const KNOWLEDGE_PACKAGE_NAME = '@dsmatrix/plugin-knowledge'
export const KNOWLEDGE_DIRNAME = 'knowledge'
export const KNOWLEDGE_DESIRED_FILE = '.desired-spaces.json'
export const KNOWLEDGE_WIPE_PENDING_FILE = '.knowledge-wipe-pending'
export const LOCKED_OVERLAY_FILENAME = 'enterprise-locked.patch.yml'
export const CUA_COMPUTER_USE_ID = 'cua-computer-use'
export const CUA_DRIVER_MCP_ID = 'cua-driver-mcp'
export const CUA_ANIMATIONS_ID = 'cua-animations'
export const AUXILIARY_MODEL_PATCH_IDS = [
  'auxiliary-model',
  'auxiliary-model-session-title',
  'auxiliary-model-timeline-report',
  'auxiliary-model-translation',
  'auxiliary-model-auto-review',
] as const
export const LOCKED_PATCH_IDS = new Set([
  'ui-settings-account', 'ui-account-notifications', 'deepseek-account',
  'ui-settings-models', 'llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account', 'agent-default-model',
  ...AUXILIARY_MODEL_PATCH_IDS,
  'ui-settings-web-search', 'web-search-deepseek', 'web-deepseek-api', 'web',
  'ui-cua', 'cua-runtime', CUA_COMPUTER_USE_ID, CUA_DRIVER_MCP_ID, CUA_ANIMATIONS_ID,
  'ptc-runtime', 'permission', 'approval', 'sandbox-policy',
  'plugin-market',
  'plugin-manager',
  // Block upstream telemetry, session log uploads, feedback prompts, external pairing and recommendation cards.
  'remote-config', 'desktop-product-telemetry', 'product-analytics',
  'otel', 'session-telemetry-otel', 'session-log-deepseek', 'command-feedback',
  'message-feedback', 'ui-message-feedback', 'ui-settings-session-log', 'deepseek-chat-import',
  'remote-connection', 'ui-device-info', 'authentication-token',
  'schedule', 'ui-schedule',
  'plugin-recommendations', 'client-ui-plugin-recommendations',
  'credentials', 'authorization',
  'headless-tool-present', 'headless-deliverable-file-references',
  'headless-office-kit', 'headless-tool-document', 'headless-skill-office',
  'session-search-sqlite',
  WORKBENCH_PLUGIN_ID,
  POLICY_PLUGIN_ID,
  KNOWLEDGE_PLUGIN_ID,
  ENTERPRISE_HOST_PLUGIN_ID,
])
const MANAGED_PATCH_IDS: ReadonlySet<string> = new Set([
  ...LOCKED_PATCH_IDS,
  'mcp-manager',
])
export const DENIAL_LOG_FILE = '.dsmatrix-denials.jsonl'
export const MANAGED_STREAM_IDLE_TIMEOUT_MS = 300_000
export const MANAGED_RETRY_MAX_RETRIES = 5

const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

export interface BuiltinPluginEntries {
  readonly workbench?: string | undefined
  readonly knowledge?: string | undefined
  readonly enterpriseHost?: string | undefined
}

export interface VirtualDesktopCuaOptions {
  readonly driverCommand?: string | undefined
  readonly cuaDriverMcpEntry?: string | undefined
  readonly browserUseEntries?: ReadonlyArray<{
    readonly id: string
    readonly entry: string
    readonly config?: Record<string, unknown> | undefined
  }> | undefined
}

export interface ReconcileOptions {
  dshHome: string
  targetProfile?: TargetProfile
  clientHome?: string
  lockedOverlayPath?: string
  policyPluginAvailable?: boolean
  builtinPlugins?: BuiltinPluginEntries
  serverUrl?: string
  organizationId?: string
  skillBlobsDir?: string
  kbPreloadFiles?: boolean
  webManaged?: boolean
  webUserHomeDir?: string
  workspaceKind?: WebWorkspaceKind
  /** Explicit signal that the runtime bridge exposes `/browser/*` proxy routes. */
  browserPoolBridgeAvailable?: boolean
  personalScheduleEnabled?: boolean
  virtualDesktopCua?: VirtualDesktopCuaOptions
  forceCuaApprovalRequired?: boolean
  enableCuaAnimations?: boolean
  remoteApprovalConfig?: Record<string, unknown>
  enterpriseHostAvailable?: boolean
  enterpriseHostConfig?: Record<string, unknown>
  /** Optional persistent sessions root for headless device runs continuing local sessions. */
  sessionPersistenceRoot?: string
  /** Optional persistent DSH_HOME for attachment-local in headless device runs. */
  attachmentDshHome?: string
  chinese?(): boolean
}

export interface ReconcileResult {
  problems: string[]
  changed: boolean
}

interface Ledger {
  credentials: string[]
  skills: string[]
  bundles: string[]
  mcps: string[]
  requiredPlugins: string[]
  seededPlugins: string[]
  knowledge?: boolean
}

interface OtherProfileClaims {
  credentials: Set<string>
  skills: Set<string>
  knowledge: boolean
}

function zh(options: Pick<ReconcileOptions, 'chinese'>, chineseText: string, englishText: string): string {
  return options.chinese?.() === true ? chineseText : englishText
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function profileDir(dshHome: string, targetProfile: TargetProfile = DESKTOP_PROFILE): string {
  return join(dshHome, 'profiles', targetProfile)
}

export function hasInstalledMarketKnowledge(
  dshHome: string,
  profileDirPath: string,
  requiredPluginNames: readonly string[] = [],
  enterpriseActive = true,
): boolean {
  const pkgSegments = KNOWLEDGE_PACKAGE_NAME.split('/')
  const installed = existsSync(join(dshHome, 'node_modules', ...pkgSegments, 'package.json'))
    || existsSync(join(profileDirPath, 'node_modules', ...pkgSegments, 'package.json'))
  return installed || (enterpriseActive && requiredPluginNames.includes(KNOWLEDGE_PACKAGE_NAME))
}

export function buildBuiltinPluginInsertRow(options: {
  readonly dshHome: string
  readonly targetProfile?: TargetProfile
  readonly profileDir?: string
  readonly clientHome?: string
  readonly enterpriseActive: boolean
  readonly requiredPluginNames?: readonly string[]
  readonly builtinPlugins?: BuiltinPluginEntries
}): { insert: Array<Record<string, unknown>> } | undefined {
  const builtin = options.builtinPlugins
  if (builtin === undefined) return undefined
  const insertEntries: Array<Record<string, unknown>> = []
  if (builtin.workbench !== undefined && builtin.workbench !== '') {
    insertEntries.push({
      id: WORKBENCH_PLUGIN_ID,
      name: builtin.workbench.replaceAll('\\', '/'),
      config: {
        ...(options.clientHome !== undefined ? { clientHome: options.clientHome } : {}),
        enterprise: options.enterpriseActive,
      },
    })
  }
  const resolvedProfileDir = options.profileDir ?? profileDir(options.dshHome, options.targetProfile ?? DESKTOP_PROFILE)
  const marketKnowledgePresent = hasInstalledMarketKnowledge(
    options.dshHome,
    resolvedProfileDir,
    options.requiredPluginNames,
    options.enterpriseActive,
  )
  if (builtin.knowledge !== undefined && builtin.knowledge !== '' && !marketKnowledgePresent) {
    insertEntries.push({
      id: KNOWLEDGE_PLUGIN_ID,
      name: builtin.knowledge.replaceAll('\\', '/'),
      disabled: true,
    })
  }
  if (builtin.enterpriseHost !== undefined && builtin.enterpriseHost !== '') {
    insertEntries.push({
      id: ENTERPRISE_HOST_PLUGIN_ID,
      name: builtin.enterpriseHost.replaceAll('\\', '/'),
    })
  }
  return insertEntries.length > 0 ? { insert: insertEntries } : undefined
}

function ledgerPaths(dshHome: string, targetProfile: TargetProfile): { primary: string; legacy?: string } {
  const primary = join(dshHome, ledgerFileName(targetProfile))
  if (targetProfile === DESKTOP_PROFILE) {
    return { primary, legacy: join(dshHome, LEGACY_LEDGER_FILE) }
  }
  return { primary }
}

function isLedgerEmpty(ledger: Ledger): boolean {
  return ledger.credentials.length
    + ledger.skills.length
    + ledger.bundles.length
    + ledger.mcps.length
    + ledger.requiredPlugins.length
    + ledger.seededPlugins.length === 0
    && ledger.knowledge !== true
}

function removeLedgerFiles(dshHome: string, targetProfile: TargetProfile): void {
  const { primary, legacy } = ledgerPaths(dshHome, targetProfile)
  rmSync(primary, { force: true })
  if (legacy !== undefined) rmSync(legacy, { force: true })
}

function readLedgerState(
  dshHome: string,
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): { ledger: Ledger; hasMcpsLedger: boolean; migratedFromLegacy: boolean; corrupt: boolean } {
  const { primary, legacy } = ledgerPaths(dshHome, targetProfile)
  let readTarget = primary
  if (!existsSync(primary) && legacy !== undefined && existsSync(legacy)) {
    readTarget = legacy
  }
  const migratedFromLegacy = readTarget === legacy
  if (!existsSync(readTarget)) {
    return {
      ledger: { credentials: [], skills: [], bundles: [], mcps: [], requiredPlugins: [], seededPlugins: [] },
      hasMcpsLedger: false,
      migratedFromLegacy: false,
      corrupt: false,
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(readTarget, 'utf8')) as Partial<Ledger> | null
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('ledger root is not an object')
    }
    const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
    return {
      ledger: {
        credentials: list(parsed.credentials),
        skills: list(parsed.skills),
        bundles: list(parsed.bundles),
        mcps: list(parsed.mcps),
        requiredPlugins: list(parsed.requiredPlugins),
        seededPlugins: list(parsed.seededPlugins),
        ...(parsed.knowledge === true ? { knowledge: true } : {}),
      },
      hasMcpsLedger: Array.isArray(parsed.mcps),
      migratedFromLegacy,
      corrupt: false,
    }
  } catch {
    return {
      ledger: { credentials: [], skills: [], bundles: [], mcps: [], requiredPlugins: [], seededPlugins: [] },
      hasMcpsLedger: false,
      migratedFromLegacy,
      corrupt: true,
    }
  }
}

function readOtherProfileClaims(dshHome: string, currentProfile: TargetProfile): OtherProfileClaims {
  const credentials = new Set<string>()
  const skills = new Set<string>()
  let knowledge = false
  for (const profile of ALL_TARGET_PROFILES) {
    if (profile === currentProfile) continue
    const { ledger } = readLedgerState(dshHome, profile)
    for (const key of ledger.credentials) credentials.add(key)
    for (const skill of ledger.skills) skills.add(skill)
    if (ledger.knowledge === true) knowledge = true
  }
  return { credentials, skills, knowledge }
}

function writeLedger(
  dshHome: string,
  ledger: Ledger,
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): boolean {
  const { primary, legacy } = ledgerPaths(dshHome, targetProfile)
  const changed = writeAtomic(primary, JSON.stringify(ledger, undefined, 2) + '\n')
  if (legacy !== undefined && existsSync(legacy)) {
    rmSync(legacy, { force: true })
    return true
  }
  return changed
}

export function readManagedRequiredPlugins(
  dshHome: string,
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): string[] {
  return readLedgerState(dshHome, targetProfile).ledger.requiredPlugins
}

export function writeManagedRequiredPlugins(
  dshHome: string,
  names: readonly string[],
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): void {
  if (!existsSync(dshHome)) return
  const { ledger, migratedFromLegacy } = readLedgerState(dshHome, targetProfile)
  const next = [...new Set(names)]
  if (!migratedFromLegacy && JSON.stringify(ledger.requiredPlugins) === JSON.stringify(next)) return
  ledger.requiredPlugins = next
  if (isLedgerEmpty(ledger)) {
    removeLedgerFiles(dshHome, targetProfile)
  } else {
    writeLedger(dshHome, ledger, targetProfile)
  }
}

export function readManagedSeededPlugins(
  dshHome: string,
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): string[] {
  return readLedgerState(dshHome, targetProfile).ledger.seededPlugins
}

export function writeManagedSeededPlugins(
  dshHome: string,
  names: readonly string[],
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): void {
  if (!existsSync(dshHome)) return
  const { ledger, migratedFromLegacy } = readLedgerState(dshHome, targetProfile)
  const next = [...new Set(names)]
  if (!migratedFromLegacy && JSON.stringify(ledger.seededPlugins) === JSON.stringify(next)) return
  ledger.seededPlugins = next
  if (isLedgerEmpty(ledger)) {
    removeLedgerFiles(dshHome, targetProfile)
  } else {
    writeLedger(dshHome, ledger, targetProfile)
  }
}

export function isCuaDisabledByPolicy(state: DesiredState): boolean {
  const denyCapabilities = state.tools?.denyCapabilities ?? []
  const rawToolDeny = state.tools?.deny ?? []
  return state.cua?.disabled === true
    || state.cua?.mode === 'disabled'
    || denyCapabilities.includes('desktop-automation')
    || (rawToolDeny.includes('cua') && rawToolDeny.includes('cua_run_code'))
}

export function isCuaEffectivelyDisabled(state: DesiredState, options?: { enterpriseHostAvailable?: boolean; forceCuaApprovalRequired?: boolean }): boolean {
  if (isCuaDisabledByPolicy(state)) return true
  return (options?.forceCuaApprovalRequired === true || state.cua?.mode === 'approval-required') && options?.enterpriseHostAvailable !== true
}

export function managedPatchEntries(
  state: DesiredState,
  options: {
    policyPluginAvailable?: boolean
    targetProfile?: TargetProfile
    builtinPlugins?: BuiltinPluginEntries
    dshHome?: string
    clientHome?: string
    serverUrl?: string
    organizationId?: string
    kbPreloadFiles?: boolean
    webManaged?: boolean
    workspaceKind?: WebWorkspaceKind
    webUserHomeDir?: string
    personalScheduleEnabled?: boolean
    virtualDesktopCua?: VirtualDesktopCuaOptions
    forceCuaApprovalRequired?: boolean
    enableCuaAnimations?: boolean
    remoteApprovalConfig?: Record<string, unknown>
    enterpriseHostAvailable?: boolean
    enterpriseHostConfig?: Record<string, unknown>
    browserPoolBridgeAvailable?: boolean
    sessionPersistenceRoot?: string
    attachmentDshHome?: string
    inheritedMcpServers?: Record<string, unknown>
  } = {},
): unknown[] {
  const entries: unknown[] = []
  const targetProfile = options.targetProfile ?? DESKTOP_PROFILE
  const isWeb = targetProfile === 'web'
  const allowUserDefinedMcp = state.mcpPolicy?.allowUserDefined !== false
  const inheritedMcpServers = allowUserDefinedMcp ? (options.inheritedMcpServers ?? {}) : {}

  if (options.builtinPlugins !== undefined && options.dshHome !== undefined) {
    const effectiveBuiltin: BuiltinPluginEntries = options.policyPluginAvailable === false
      ? {
          ...(options.builtinPlugins.knowledge !== undefined ? { knowledge: options.builtinPlugins.knowledge } : {}),
          ...(options.builtinPlugins.enterpriseHost !== undefined ? { enterpriseHost: options.builtinPlugins.enterpriseHost } : {}),
        }
      : options.builtinPlugins
    const autoRequiredPluginNames = (state.plugins?.required ?? [])
      .filter(plugin => plugin.policy !== 'manual')
      .map(plugin => plugin.name)
    const insertRow = buildBuiltinPluginInsertRow({
      dshHome: options.dshHome,
      targetProfile,
      ...(options.clientHome !== undefined ? { clientHome: options.clientHome } : {}),
      enterpriseActive: true,
      requiredPluginNames: autoRequiredPluginNames,
      builtinPlugins: effectiveBuiltin,
    })
    if (insertRow !== undefined) entries.push(insertRow)
  }

  entries.push(
    { id: 'ui-settings-account', disabled: true },
    { id: 'ui-account-notifications', disabled: true },
    { id: 'deepseek-account', disabled: true },
    { id: 'ui-settings-models', disabled: true },
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'auxiliary-model', config: { model: 'automatic', candidates: [] } },
    { id: 'auxiliary-model-session-title', config: { model: 'primary' } },
    { id: 'auxiliary-model-timeline-report', config: { model: 'primary' } },
    { id: 'auxiliary-model-translation', config: { model: 'primary' } },
    { id: 'auxiliary-model-auto-review', config: { model: 'primary' } },
    { id: 'ui-settings-web-search', disabled: true },
    { id: 'web-search-deepseek', disabled: true },
    { id: 'web-deepseek-api', disabled: true },
    { id: 'web', config: { fetchProvider: 'http' } },
    { id: 'remote-config', disabled: true },
    { id: 'desktop-product-telemetry', disabled: true },
    { id: 'product-analytics', disabled: true },
    { id: 'otel', disabled: true },
    { id: 'session-telemetry-otel', disabled: true },
    { id: 'session-log-deepseek', disabled: true },
    { id: 'command-feedback', disabled: true },
    { id: 'message-feedback', disabled: true },
    { id: 'ui-message-feedback', disabled: true },
    { id: 'ui-settings-session-log', disabled: true },
    { id: 'deepseek-chat-import', disabled: true },
    { id: 'remote-connection', disabled: true },
    { id: 'ui-device-info', disabled: true },
    { id: 'plugin-recommendations', disabled: true },
    { id: 'client-ui-plugin-recommendations', disabled: true },
  )
  const isHeadless = targetProfile === 'headless'
  const effectivePersonalScheduleEnabled = state.schedule?.personalEnabled === false
    ? false
    : options.personalScheduleEnabled !== undefined
      ? options.personalScheduleEnabled
      : isWeb
        ? state.schedule?.personalEnabled === true
        : true
  const webUserHomeDir = isWeb
    && options.webManaged === true
    && options.webUserHomeDir !== undefined
    && options.webUserHomeDir !== ''
    ? options.webUserHomeDir
    : undefined
  if (isWeb) {
    entries.push({ id: 'authentication-token', disabled: true })
    if (options.webManaged === true) {
      entries.push({ id: 'ui-plugin-manager', disabled: true })
      const dshHomeHash = createHash('sha256').update(options.dshHome ?? options.webUserHomeDir ?? 'default').digest('hex').slice(0, 16)
      const localSearchIndexPath = join(tmpdir(), `dsmatrix-session-search-${dshHomeHash}`, 'index.sqlite')
      entries.push({ id: 'session-search-sqlite', config: { indexPath: localSearchIndexPath } })
    }
    if (webUserHomeDir !== undefined) {
      if (!webUserHomeDir.startsWith('/') && !isAbsolute(webUserHomeDir)) {
        throw new Error(`webUserHomeDir must be an absolute path, got: ${webUserHomeDir}`)
      }
      const documentsDirectory = webUserHomeDir.startsWith('/') && !webUserHomeDir.includes('\\')
        ? posix.join(webUserHomeDir, 'Documents')
        : join(webUserHomeDir, 'Documents')
      entries.push(
        { id: 'working-directory', disabled: false, config: { defaultDirectory: webUserHomeDir } },
        { id: 'workspace-controller', disabled: false, config: { documentsDirectory } },
      )
    }
    if (!effectivePersonalScheduleEnabled) {
      entries.push(
        { id: 'schedule', disabled: true },
        { id: 'ui-schedule', disabled: true },
      )
    }
  } else if (!isHeadless && !effectivePersonalScheduleEnabled) {
    entries.push(
      { id: 'schedule', disabled: true },
      { id: 'ui-schedule', disabled: true },
    )
  }
  const mcps = state.mcp ?? []
  const mcpServers: Record<string, unknown> = { ...inheritedMcpServers }
  for (const server of mcps) {
    mcpServers[server.name] = server.transport === 'stdio'
      ? {
          transport: 'stdio',
          command: server.command,
          ...server.args !== undefined && server.args.length > 0 && { args: [...server.args] },
          ...server.env !== undefined && Object.keys(server.env).length > 0 && { env: { ...server.env } },
          ...server.cwd !== undefined && { cwd: server.cwd },
          enabled: server.enabled !== false,
        }
      : {
          transport: 'streamable-http',
          url: server.url,
          ...server.headers !== undefined && Object.keys(server.headers).length > 0 && { headers: { ...server.headers } },
          enabled: server.enabled !== false,
        }
  }
  if (isHeadless) {
    // Upstream headless patch disables credentials by default; re-enable for managed MCP and KB tokens.
    // Keep mcp-manager in its own insert entry so locked-overlay partitioning stays explicit.
    entries.push(
      { id: 'credentials', disabled: false },
      { id: 'authorization', disabled: false },
      {
        insert: [
          { id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: mcpServers } },
        ],
      },
      {
        insert: [
          { id: 'headless-tool-present', name: '@deepseek-ai/dsh-tool-present' },
          { id: 'headless-deliverable-file-references', name: '@deepseek-ai/dsh-deliverable-file-references' },
          {
            id: 'headless-office-kit',
            name: '@deepseek-ai/dsh-office-kit',
            ...(options.dshHome !== undefined ? { config: { outputDirectory: join(options.dshHome, 'office-kit', 'outputs') } } : {}),
          },
          { id: 'headless-tool-document', name: '@deepseek-ai/dsh-tool-document' },
          { id: 'headless-skill-office', name: '@deepseek-ai/dsh-skill-office', config: { pythonEnvironment: 'user' } },
        ],
      },
    )
    if (options.sessionPersistenceRoot !== undefined && options.sessionPersistenceRoot !== '') {
      entries.push({ id: 'session-persistence-jsonl', config: { root: options.sessionPersistenceRoot } })
    }
    if (options.attachmentDshHome !== undefined && options.attachmentDshHome !== '') {
      entries.push({ id: 'attachment-local', config: { dshHome: options.attachmentDshHome } })
    }
  }
  const denyCapabilities = state.tools?.denyCapabilities ?? []
  const hasEnterpriseHostPlugin = options.enterpriseHostAvailable === true
    || (options.builtinPlugins?.enterpriseHost !== undefined && options.builtinPlugins.enterpriseHost !== '')
  // Fail-closed: if policy requires CUA approval but enterprise-host-plugin is unavailable, disable CUA entirely.
  const cuaDisabled = isCuaEffectivelyDisabled(state, { enterpriseHostAvailable: hasEnterpriseHostPlugin, forceCuaApprovalRequired: options.forceCuaApprovalRequired })
  const effectiveCuaMode: 'disabled' | 'approval-required' | 'enabled' = cuaDisabled ? 'disabled' : (options.forceCuaApprovalRequired === true || state.cua?.mode === 'approval-required') ? 'approval-required' : 'enabled'
  const currentWorkspaceKind: WebWorkspaceKind = options.workspaceKind
    ?? (options.virtualDesktopCua !== undefined ? 'virtual_desktop' : 'web')
  const browserPoolEnabled = (options.webManaged === true || options.browserPoolBridgeAvailable === true)
    && state.workspace?.browserPoolEnabled === true
  const workspaceEscalationEnabled = options.webManaged === true
    && currentWorkspaceKind === 'web'
    && state.workspace?.autoEscalate === true
  const guiActivityEnabled = options.webManaged === true
    && currentWorkspaceKind === 'virtual_desktop'
  const extraBrowserUseIds = browserPoolEnabled
    ? []
    : (options.virtualDesktopCua?.browserUseEntries ?? []).map((e) => e.id)
  if (effectiveCuaMode === 'disabled') {
    entries.push(
      { id: 'ui-cua', disabled: true },
      { id: 'cua-runtime', disabled: true },
    )
  } else if ((isWeb || isHeadless) && options.virtualDesktopCua?.cuaDriverMcpEntry !== undefined && options.virtualDesktopCua.cuaDriverMcpEntry !== '') {
    const vdInsert: Array<Record<string, unknown>> = [
      { id: CUA_COMPUTER_USE_ID, name: '@deepseek-ai/dsh-computer-use' },
      {
        id: CUA_DRIVER_MCP_ID,
        name: options.virtualDesktopCua.cuaDriverMcpEntry,
        config: {
          command: options.virtualDesktopCua.driverCommand ?? '/usr/local/bin/cua-driver',
          args: ['mcp'],
        },
      },
    ]
    if (!browserPoolEnabled) {
      for (const extra of options.virtualDesktopCua.browserUseEntries ?? []) {
        vdInsert.push({
          id: extra.id,
          name: extra.entry,
          ...(extra.config !== undefined ? { config: extra.config } : {}),
        })
      }
    }
    entries.push({ insert: vdInsert })
  } else if (targetProfile === DESKTOP_PROFILE && options.enableCuaAnimations === true) {
    // Keep cua-animations enabled for controlled-window borders without overriding ui-cua.config,
    // which would cause ConfigEditor to reject all local ui-cua preference edits.
    entries.push({ id: CUA_ANIMATIONS_ID, disabled: false })
  }
  if (state.models !== undefined && Object.keys(state.models.providers).length > 0) {
    const providers: Record<string, unknown> = {}
    for (const [key, route] of Object.entries(state.models.providers)) {
      providers[key] = {
        ...route.displayName !== undefined && { displayName: route.displayName },
        api: route.api,
        baseURL: route.baseURL,
        ...route.credential !== undefined && { apiKeyEnv: route.credential },
        streamIdleTimeoutMs: MANAGED_STREAM_IDLE_TIMEOUT_MS,
        retryPolicy: { mode: 'normal', maxRetries: MANAGED_RETRY_MAX_RETRIES },
        models: route.models.map(model => ({
          id: model.id,
          ...model.name !== undefined && { name: model.name },
          ...model.contextWindow !== undefined && { contextWindow: model.contextWindow },
          ...model.maxTokens !== undefined && { maxTokens: model.maxTokens },
          ...model.input !== undefined && { input: [...model.input] },
          ...model.reasoningEfforts !== undefined && {
            reasoningEfforts: model.reasoningEfforts === false ? false : { ...model.reasoningEfforts },
          },
        })),
      }
    }
    entries.push({ id: 'llm-pi-ai', disabled: false, config: { providers } })
    if (state.models.default) entries.push({ id: 'agent-default-model', disabled: false, config: { ...state.models.default } })
  } else {
    entries.push({ id: 'llm-pi-ai', disabled: true })
  }
  const indexes = state.plugins?.indexes ?? []
  if (indexes.length > 0) entries.push({ id: 'plugin-market', disabled: false, config: { indexes } })
  if (state.plugins?.registry !== undefined || state.plugins?.fallbackRegistries !== undefined) {
    entries.push({
      id: 'plugin-manager',
      disabled: false,
      config: {
        ...state.plugins.registry !== undefined && { registry: state.plugins.registry },
        fallbackRegistries: state.plugins.fallbackRegistries ?? [],
      },
    })
  }
  if (!isHeadless && (mcps.length > 0 || !allowUserDefinedMcp)) {
    entries.push({ id: 'mcp-manager', disabled: false, config: { servers: mcpServers } })
  }
  const managedMcps = mcps.map(server => server.name)
  const compiledDeny = compileDeniedTools(state.tools, managedMcps)
  const headlessDefaultDeny = isHeadless ? ['ask_user_question', 'plugin_manager', 'plugin_market'] : []
  const webDefaultDeny = isWeb
    ? [
        'plugin_manager',
        'plugin_market',
        ...(!effectivePersonalScheduleEnabled
          ? ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
          : []),
      ]
    : (!isHeadless && !effectivePersonalScheduleEnabled
      ? ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
      : [])
  const deny = [...new Set([...compiledDeny.exact, 'web_search', ...headlessDefaultDeny, ...webDefaultDeny])]

  const hasNetworkRestrictions = (state.security?.network?.egress?.denyDomains?.length ?? 0) > 0
    || (state.security?.network?.egress?.allowDomains?.length ?? 0) > 0
    || (state.security?.network?.egress?.hostnameAllowlist?.length ?? 0) > 0
    || (state.security?.network?.egress?.allowedCidrs?.length ?? 0) > 0
    || state.security?.network?.egress?.remoteHttpEffect === 'prompt'
    || state.security?.network?.egress?.remoteHttpEffect === 'deny'
  const hasExtraToolDenials = deny.some(item => item !== 'web_search')
  const hasFileRestrictions = state.security !== undefined && (
    state.security.files?.protectSensitiveRead !== false
    || state.security.files?.protectEnvFiles !== false
    || (state.security.files?.rules?.length ?? 0) > 0
    || (state.security.files?.boundary !== undefined && state.security.files.boundary.mode !== 'host')
  )
  const shouldDisablePtcNodeApi = !deny.includes('run_code') && (
    isHeadless
    || options.webManaged === true
    || state.security?.disablePtcNodeApi === true
    || hasFileRestrictions
    || hasNetworkRestrictions
    || hasExtraToolDenials
  )
  if (shouldDisablePtcNodeApi) {
    entries.push({ id: 'ptc-runtime', disabled: false, config: { disableNodeApi: true } })
  }

  if (state.security?.disallowDangerFullAccess === true) {
    entries.push(
      {
        id: 'permission',
        disabled: false,
        config: {
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask', name: 'Read-only' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace write' },
          },
          defaultPreset: 'workspace-write',
        },
      },
      { id: 'approval', disabled: false, config: { policy: 'ask' } },
      { id: 'sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    )
  }
  if (state.knowledge !== undefined && options.dshHome !== undefined) {
    const knowledgeDir = join(options.dshHome, KNOWLEDGE_DIRNAME)
    entries.push({
      id: KNOWLEDGE_PLUGIN_ID,
      disabled: false,
      config: {
        enabled: true,
        serverUrl: state.knowledge.serverUrl,
        credential: state.knowledge.credential,
        knowledgeDir,
        desiredFile: join(knowledgeDir, KNOWLEDGE_DESIRED_FILE),
        dshHome: options.dshHome,
        ...(isHeadless ? { onDemandOnly: options.kbPreloadFiles !== true } : {}),
        ...(state.knowledge.maxFileBytes !== undefined ? { maxFileBytes: state.knowledge.maxFileBytes } : {}),
        ...(state.knowledge.autoSyncMaxFileBytes !== undefined ? { autoSyncMaxFileBytes: state.knowledge.autoSyncMaxFileBytes } : {}), ...(state.knowledge.maxLocalBytes !== undefined ? { maxLocalBytes: state.knowledge.maxLocalBytes } : {}),
      },
    })
  } else if (options.dshHome !== undefined) {
    entries.push({
      id: KNOWLEDGE_PLUGIN_ID,
      disabled: true,
    })
  }
  const hasRemoteApproval = options.remoteApprovalConfig !== undefined
    || effectiveCuaMode === 'approval-required'
  if (
    hasEnterpriseHostPlugin
    && (
      state.telemetry !== undefined
      || options.enterpriseHostConfig !== undefined
      || hasRemoteApproval
      || browserPoolEnabled
      || workspaceEscalationEnabled
      || guiActivityEnabled
    )
  ) {
    const rawHostConfig = options.enterpriseHostConfig
    const rawExistingTelemetry = rawHostConfig?.['telemetry']
    const hasExistingTelemetry = rawExistingTelemetry !== undefined
      && typeof rawExistingTelemetry === 'object'
      && rawExistingTelemetry !== null
    const existingTelemetryCfg = hasExistingTelemetry
      ? rawExistingTelemetry as Record<string, unknown>
      : {}
    const existingDlpCfg = existingTelemetryCfg['dlp'] !== undefined && typeof existingTelemetryCfg['dlp'] === 'object' && existingTelemetryCfg['dlp'] !== null
      ? existingTelemetryCfg['dlp'] as Record<string, unknown>
      : {}
    const stateDlp = state.security?.dlp
    const mergedDlp = stateDlp !== undefined || Object.keys(existingDlpCfg).length > 0
      ? {
          ...existingDlpCfg,
          enabled: stateDlp?.enabled ?? true,
          ...(stateDlp?.excludePublicExamples !== undefined ? { excludePublicExamples: stateDlp.excludePublicExamples } : {}),
          ...(stateDlp?.ignorePatterns !== undefined ? { ignorePatterns: [...stateDlp.ignorePatterns] } : {}),
          action: 'redact' as const,
        }
      : undefined
    const includeTelemetry = state.telemetry !== undefined || hasExistingTelemetry
    const telemetryCfg = includeTelemetry
      ? {
          ...existingTelemetryCfg,
          ...(state.telemetry ?? {}),
          ...(mergedDlp !== undefined ? { dlp: mergedDlp } : {}),
          ...(options.dshHome !== undefined ? { dshHome: options.dshHome } : {}),
        }
      : undefined
    const rawExistingApproval = rawHostConfig?.['remoteApproval']
    const existingApprovalCfg = rawExistingApproval !== undefined && typeof rawExistingApproval === 'object' && rawExistingApproval !== null
      ? rawExistingApproval as Record<string, unknown>
      : {}
    const remoteApprovalCfg = hasRemoteApproval || Object.keys(existingApprovalCfg).length > 0
      ? {
          enabled: true,
          ...existingApprovalCfg,
          ...(options.remoteApprovalConfig ?? {}),
          cuaMode: effectiveCuaMode,
        }
      : undefined
    const existingBrowserPoolCfg = rawHostConfig?.['browserPool'] !== undefined && typeof rawHostConfig['browserPool'] === 'object' && rawHostConfig['browserPool'] !== null
      ? rawHostConfig['browserPool'] as Record<string, unknown>
      : {}
    const existingEscalationCfg = rawHostConfig?.['workspaceEscalation'] !== undefined && typeof rawHostConfig['workspaceEscalation'] === 'object' && rawHostConfig['workspaceEscalation'] !== null
      ? rawHostConfig['workspaceEscalation'] as Record<string, unknown>
      : {}
    const existingGuiCfg = rawHostConfig?.['guiActivity'] !== undefined && typeof rawHostConfig['guiActivity'] === 'object' && rawHostConfig['guiActivity'] !== null
      ? rawHostConfig['guiActivity'] as Record<string, unknown>
      : {}
    const baseHostCfg: Record<string, unknown> = { ...(options.enterpriseHostConfig ?? {}) }
    if (!workspaceEscalationEnabled) delete baseHostCfg['workspaceEscalation']
    if (!browserPoolEnabled) delete baseHostCfg['browserPool']
    if (!guiActivityEnabled) delete baseHostCfg['guiActivity']
    entries.push({
      id: ENTERPRISE_HOST_PLUGIN_ID,
      disabled: false,
      config: {
        ...baseHostCfg,
        ...(telemetryCfg !== undefined ? { telemetry: telemetryCfg } : {}),
        ...(remoteApprovalCfg !== undefined ? { remoteApproval: remoteApprovalCfg } : {}),
        ...(browserPoolEnabled ? { browserPool: { ...existingBrowserPoolCfg, enabled: true } } : {}),
        ...(workspaceEscalationEnabled ? { workspaceEscalation: { ...existingEscalationCfg, enabled: true } } : {}),
        ...(guiActivityEnabled ? { guiActivity: { ...existingGuiCfg, enabled: true } } : {}),
      },
    })
  }
  const lockedIdSet = new Set([
    ...LOCKED_PATCH_IDS,
    ...(isHeadless ? ['mcp-manager', 'session-persistence-jsonl', 'attachment-local'] : []),
    ...(isWeb && options.webManaged === true ? ['ui-plugin-manager'] : []),
    ...(state.mcpPolicy?.allowUserDefined === false ? ['mcp-manager'] : []),
    ...(webUserHomeDir !== undefined ? ['working-directory', 'workspace-controller'] : []),
    ...extraBrowserUseIds,
  ])
  const entryIds = new Set<string>()
  collectEntryIds(entries, entryIds)
  const lockedIds = [
    ...new Set([
      ...[...entryIds].filter(id => lockedIdSet.has(id)),
      WORKBENCH_PLUGIN_ID,
    ]),
  ]
  const managedCredentials = Object.entries(state.credentials ?? {})
    .filter(([, value]) => typeof value === 'string' && value.length > 0)
    .map(([name]) => name)
  const hasSkillToken = managedCredentials.includes('DSMATRIX_SKILL_TOKEN')
  const skillSubmit = options.serverUrl !== undefined && options.serverUrl !== '' && hasSkillToken
    ? {
        serverUrl: options.serverUrl,
        credential: 'DSMATRIX_SKILL_TOKEN',
        ...(options.dshHome !== undefined ? { dshHome: options.dshHome } : {}),
      }
    : undefined
  const policyAvailable = options.policyPluginAvailable
    ?? (options.dshHome !== undefined && options.builtinPlugins?.workbench !== undefined && options.builtinPlugins.workbench !== '')
  const effectiveDenyMcp = [
    ...(state.tools?.denyMcp ?? []),
    ...(effectiveCuaMode === 'disabled' && !(state.tools?.denyMcp ?? []).some((m) => m.server === 'cua-driver-mcp' && m.tool === undefined)
      ? [{ server: 'cua-driver-mcp' }]
      : []),
  ]
  const enterpriseHostScheduleCfg = options.enterpriseHostConfig?.['scheduleSync']
  const sourceDeviceId = enterpriseHostScheduleCfg !== null
    && typeof enterpriseHostScheduleCfg === 'object'
    && !Array.isArray(enterpriseHostScheduleCfg)
    && typeof (enterpriseHostScheduleCfg as Record<string, unknown>)['sourceDeviceId'] === 'string'
    ? String((enterpriseHostScheduleCfg as Record<string, unknown>)['sourceDeviceId']).trim()
    : ''
  const scopeParts = [
    options.serverUrl?.trim() ?? '',
    options.organizationId?.trim() ?? '',
    sourceDeviceId,
  ]
  const sessionCatalogScopeKey = scopeParts.some((p) => p !== '')
    ? createHash('sha256').update(scopeParts.join('|'), 'utf8').digest('hex').slice(0, 32)
    : undefined
  if (policyAvailable) {
    entries.push({
      id: WORKBENCH_PLUGIN_ID,
      disabled: false,
      config: {
        enterprise: true,
        ...options.webManaged === true && { webManaged: true },
        ...targetProfile !== DESKTOP_PROFILE && { targetProfile },
        ...options.clientHome !== undefined && { clientHome: options.clientHome },
        ...options.dshHome !== undefined && { sessionCatalogSpoolDir: options.dshHome },
        ...sessionCatalogScopeKey !== undefined && { sessionCatalogScopeKey },
        deny,
        ...denyCapabilities.length > 0 && { denyCapabilities },
        ...effectiveDenyMcp.length > 0 && { denyMcp: effectiveDenyMcp },
        ...state.tools?.message !== undefined && { message: state.tools.message },
        ...managedMcps.length > 0 && { managedMcps },
        ...!allowUserDefinedMcp && { allowUserDefinedMcp: false },
        ...state.security !== undefined && { security: state.security },
        ...lockedIds.length > 0 && { lockedIds },
        ...managedCredentials.length > 0 && { managedCredentials },
        ...skillSubmit !== undefined && { skillSubmit },
        disableSettingsDocument: true,
        ...options.dshHome !== undefined && { log: join(options.dshHome, DENIAL_LOG_FILE) },
      },
    })
  }
  return entries
}

function parseStaticMcpServers(yamlSource: string, options: { includeDisabled?: boolean } = {}): Record<string, unknown> {
  try {
    const parsed = parsePatch(yamlSource)
    if (!Array.isArray(parsed)) return {}
    let out: Record<string, unknown> = {}
    for (const entry of parsed) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const row = entry as { id?: unknown; disabled?: unknown; config?: unknown }
      if (row.id !== 'mcp-manager' || (!options.includeDisabled && row.disabled === true) || row.config === null || typeof row.config !== 'object' || Array.isArray(row.config)) continue
      out = {}
      const servers = (row.config as { servers?: unknown }).servers
      if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) continue
      for (const [name, value] of Object.entries(servers)) {
        const serialized = JSON.stringify(value)
        if (serialized === undefined) continue
        const plain: unknown = JSON.parse(serialized)
        if (plain !== undefined) out[name] = plain
      }
    }
    return out
  } catch {
    return {}
  }
}

function extractManagedBlockText(source: string): string | undefined {
  const lines = source.split(/\r?\n/)
  const start = lines.indexOf(MANAGED_BLOCK_START)
  if (start < 0) return undefined
  const endOffset = lines.slice(start).indexOf(MANAGED_BLOCK_END)
  const blockLines = endOffset < 0 ? lines.slice(start + 1) : lines.slice(start + 1, start + endOffset)
  return blockLines.join('\n')
}

function hasMcpManagerRow(yamlSource: string): boolean {
  try {
    const parsed = parsePatch(yamlSource)
    if (!Array.isArray(parsed)) return false
    return parsed.some((entry) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false
      const row = entry as { id?: unknown }
      return row.id === 'mcp-manager'
    })
  } catch {
    return false
  }
}

function sameMcpServerMap(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every(key => Object.hasOwn(b, key) && JSON.stringify(a[key]) === JSON.stringify(b[key]))
}

function collectPersonalMcpServers(
  source: string,
  previousManagedMcps: ReadonlySet<string>,
  hasMcpsLedger: boolean,
): { outside: Record<string, unknown>; effective: Record<string, unknown>; hasManagedBlockMcp: boolean } {
  const normalised = source.replaceAll(String.fromCharCode(13, 10), String.fromCharCode(10))
  const outside = parseStaticMcpServers(withoutManagedBlock(normalised))
  const blockText = extractManagedBlockText(normalised)
  const hasManagedBlockMcp = hasMcpsLedger && blockText !== undefined && hasMcpManagerRow(blockText)
  if (!hasManagedBlockMcp || blockText === undefined) {
    return { outside, effective: outside, hasManagedBlockMcp: false }
  }
  const effective: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(outside)) {
    if (previousManagedMcps.has(name)) effective[name] = value
  }
  for (const [name, value] of Object.entries(parseStaticMcpServers(blockText, { includeDisabled: true }))) {
    if (!previousManagedMcps.has(name)) effective[name] = value
  }
  return { outside, effective, hasManagedBlockMcp: true }
}

function isManagedPatchEntry(entry: unknown, managedIds: ReadonlySet<string>): boolean {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false
  const record = entry as { id?: unknown; insert?: unknown }
  if (typeof record.id === 'string') return managedIds.has(record.id)
  if (Array.isArray(record.insert) && record.insert.length > 0) {
    return record.insert.every(item => isManagedPatchEntry(item, managedIds))
  }
  return false
}

function collectEntryIds(entries: readonly unknown[], target: Set<string>): void {
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as { id?: unknown; insert?: unknown }
    if (typeof record.id === 'string') target.add(record.id)
    if (Array.isArray(record.insert)) collectEntryIds(record.insert, target)
  }
}

function extractUnmanagedBlockEntries(blockLines: readonly string[], managedIds: ReadonlySet<string>): string[] {
  const chunks: string[][] = []
  for (const line of blockLines) {
    if (/^-(?:\s|$)/.test(line)) {
      chunks.push([line])
      continue
    }
    const current = chunks[chunks.length - 1]
    if (current === undefined) {
      const trimmed = line.trim()
      if (trimmed !== '' && !trimmed.startsWith('#')) return []
      continue
    }
    current.push(line)
  }
  const rescued: string[] = []
  for (const chunk of chunks) {
    while (chunk.length > 0 && chunk[chunk.length - 1]?.trim() === '') chunk.pop()
    const text = chunk.join('\n')
    try {
      const parsed = parsePatch(text)
      if (!Array.isArray(parsed) || parsed.length !== 1) return []
      if (!isManagedPatchEntry(parsed[0], managedIds)) rescued.push(text)
    } catch {
      return []
    }
  }
  return rescued
}

function stripManagedBlock(source: string, managedIds?: ReadonlySet<string>): { rest: string; rescued: string[] } {
  const lines = source.split(/\r?\n/)
  const start = lines.indexOf(MANAGED_BLOCK_START)
  if (start < 0) return { rest: source, rescued: [] }
  const endOffset = lines.slice(start).indexOf(MANAGED_BLOCK_END)
  const blockLines = endOffset < 0 ? lines.slice(start + 1) : lines.slice(start + 1, start + endOffset)
  const end = endOffset < 0 ? lines.length - 1 : start + endOffset
  const rescued = managedIds === undefined ? [] : extractUnmanagedBlockEntries(blockLines, managedIds)
  lines.splice(start, end - start + 1)
  return { rest: lines.join('\n'), rescued }
}

function withoutManagedBlock(source: string): string {
  return stripManagedBlock(source).rest
}

export function patchWithManagedBlock(
  source: string,
  entries: readonly unknown[],
  managedIds?: ReadonlySet<string>,
  extraRescued: readonly string[] = [],
): string | undefined {
  let knownManagedIds: Set<string> | undefined
  if (managedIds !== undefined) {
    knownManagedIds = new Set(managedIds)
    collectEntryIds(entries, knownManagedIds)
  }
  const stripped = stripManagedBlock(source.replace(/\r\n/g, '\n'), knownManagedIds)
  let rest = stripped.rest
  const rescued = [...stripped.rescued, ...extraRescued]
  const content = rest.split('\n').map((line, index) => ({ line, index, text: line.trim() }))
    .filter(({ text }) => text !== '' && !text.startsWith('#'))
  const first = content[0]
  const hasEntries = entries.length > 0 || rescued.length > 0
  if (!hasEntries) {
    if (first === undefined) rest = rest.replace(/\n*$/, '\n') + '[]\n'
  } else if (first !== undefined && content.length === 1 && /^\[\s*\](?:\s+#.*)?$/.test(first.text)) {
    const lines = rest.split('\n')
    lines.splice(first.index, 1)
    rest = lines.join('\n')
  } else if (first !== undefined && !/^-(?:\s|$)/.test(first.line)) {
    return undefined
  }
  rest = rest.replace(/\n*$/, '')
  if (rescued.length > 0) {
    const rescuedText = rescued.join('\n')
    rest = rest === '' ? rescuedText : rest + '\n' + rescuedText
  }
  const block = entries.length === 0
    ? ''
    : MANAGED_BLOCK_START + '\n'
      + dump(entries, { lineWidth: -1, noRefs: true, quotingType: '"' }) + MANAGED_BLOCK_END + '\n'
  const next = rest === ''
    ? block
    : block === ''
      ? rest + '\n'
      : rest + '\n' + block
  try {
    const parsed = parsePatch(next)
    if (!Array.isArray(parsed)) return undefined
  } catch {
    return undefined
  }
  return next
}

function savedModel(source: string): { provider: string; model: string; reasoningEffort?: string } | undefined {
  try {
    const rows = parsePatch(source)
    if (!Array.isArray(rows)) return undefined
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index] as { id?: unknown; disabled?: unknown; config?: unknown } | null
      if (row?.id !== 'agent-default-model' || row.disabled === true) continue
      if (row.config === null || typeof row.config !== 'object' || Array.isArray(row.config)) continue
      const config = row.config as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      if (typeof config.provider !== 'string' || typeof config.model !== 'string') continue
      return {
        provider: config.provider,
        model: config.model,
        ...typeof config.reasoningEffort === 'string' && { reasoningEffort: config.reasoningEffort },
      }
    }
  } catch {
    return undefined
  }
}

function writableModelRow(models: DesiredState['models'], saved: ReturnType<typeof savedModel>) {
  if (!models) return undefined
  const id = 'agent-default-model'
  if (typeof saved?.provider === 'string' && typeof saved.model === 'string'
    && Object.hasOwn(models.providers, saved.provider)
    && models.providers[saved.provider]?.models.some(entry => entry.id === saved.model)) {
    return {
      id,
      disabled: false,
      config: {
        provider: saved.provider,
        model: saved.model,
        ...typeof saved.reasoningEffort === 'string' && { reasoningEffort: saved.reasoningEffort },
      },
    }
  }
  if (models.default) return undefined
  for (const [provider, route] of Object.entries(models.providers)) {
    const first = route.models[0]
    if (first) return { id, disabled: false, config: { provider, model: first.id } }
  }
  return undefined
}

function reconcilePatch(
  dshHome: string,
  targetProfile: TargetProfile,
  state: DesiredState | undefined,
  ledger: Ledger,
  hasMcpsLedger: boolean,
  options: ReconcileOptions,
  result: ReconcileResult,
): void {
  const file = join(profileDir(dshHome, targetProfile), 'cordis.patch.yml')
  const effectiveLockedOverlayPath = options.lockedOverlayPath
    ?? (targetProfile !== DESKTOP_PROFILE ? join(profileDir(dshHome, targetProfile), LOCKED_OVERLAY_FILENAME) : undefined)
  let source = ''
  try { source = readFileSync(file, 'utf8') } catch { source = '' }
  const personalMcps = collectPersonalMcpServers(source, new Set(ledger.mcps), hasMcpsLedger)
  const policyAvailable = options.policyPluginAvailable ?? (options.builtinPlugins?.workbench !== undefined && options.builtinPlugins.workbench !== '')
  const rows = state === undefined
    ? []
    : managedPatchEntries(state, {
        policyPluginAvailable: policyAvailable,
        targetProfile,
        ...(options.builtinPlugins !== undefined ? { builtinPlugins: options.builtinPlugins } : {}),
        dshHome,
        ...(options.clientHome !== undefined ? { clientHome: options.clientHome } : {}),
        ...(options.serverUrl !== undefined ? { serverUrl: options.serverUrl } : {}),
        ...(options.organizationId !== undefined ? { organizationId: options.organizationId } : {}),
        ...(options.kbPreloadFiles !== undefined ? { kbPreloadFiles: options.kbPreloadFiles } : {}),
        ...(options.webManaged !== undefined ? { webManaged: options.webManaged } : {}),
        ...(options.webUserHomeDir !== undefined ? { webUserHomeDir: options.webUserHomeDir } : {}),
        ...(options.workspaceKind !== undefined ? { workspaceKind: options.workspaceKind } : {}),
        ...(options.browserPoolBridgeAvailable !== undefined ? { browserPoolBridgeAvailable: options.browserPoolBridgeAvailable } : {}),
        ...(options.personalScheduleEnabled !== undefined ? { personalScheduleEnabled: options.personalScheduleEnabled } : {}),
        ...(options.virtualDesktopCua !== undefined ? { virtualDesktopCua: options.virtualDesktopCua } : {}),
        ...(options.forceCuaApprovalRequired !== undefined ? { forceCuaApprovalRequired: options.forceCuaApprovalRequired } : {}),
        ...(options.enableCuaAnimations !== undefined ? { enableCuaAnimations: options.enableCuaAnimations } : {}),
        ...(options.remoteApprovalConfig !== undefined ? { remoteApprovalConfig: options.remoteApprovalConfig } : {}),
        ...(options.enterpriseHostAvailable !== undefined ? { enterpriseHostAvailable: options.enterpriseHostAvailable } : {}),
        ...(options.enterpriseHostConfig !== undefined ? { enterpriseHostConfig: options.enterpriseHostConfig } : {}),
        ...(options.sessionPersistenceRoot !== undefined ? { sessionPersistenceRoot: options.sessionPersistenceRoot } : {}),
        ...(options.attachmentDshHome !== undefined ? { attachmentDshHome: options.attachmentDshHome } : {}),
        inheritedMcpServers: personalMcps.effective,
      })
  const homePatch = join(dshHome, 'cordis.patch.yml')
  let homeSource = ''
  try { homeSource = readFileSync(homePatch, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const extraBrowserUseIds = (options.virtualDesktopCua?.browserUseEntries ?? []).map((e) => e.id)
  const webManagedHomeIds = targetProfile === 'web'
    && options.webManaged === true
    && options.webUserHomeDir !== undefined
    && options.webUserHomeDir !== ''
    ? ['working-directory', 'workspace-controller']
    : []
  const effectiveLockedIds: ReadonlySet<string> = new Set([
    ...LOCKED_PATCH_IDS,
    ...(targetProfile === 'headless' ? ['mcp-manager', 'session-persistence-jsonl', 'attachment-local'] : []),
    ...(targetProfile === 'web' && options.webManaged === true ? ['ui-plugin-manager'] : []),
    ...(state?.mcpPolicy?.allowUserDefined === false ? ['mcp-manager'] : []),
    ...webManagedHomeIds,
    ...extraBrowserUseIds,
  ])
  const locked = rows.filter(row => isManagedPatchEntry(row, effectiveLockedIds))
  const entries = rows.filter(row => !locked.includes(row))
  const lockedHasDefaultModel = locked.some(row => isManagedPatchEntry(row, new Set(['agent-default-model'])))
  const homeModelSource = effectiveLockedOverlayPath !== undefined ? homeSource : withoutManagedBlock(homeSource)
  const homeSelection = savedModel(homeModelSource)
  const prefModel = state?.preferences?.defaultModel ?? undefined
  const preference = writableModelRow(state?.models, homeSelection ?? prefModel ?? savedModel(source))
  const homeEntries = preference && homeSelection && !(effectiveLockedOverlayPath === undefined && lockedHasDefaultModel) ? [preference] : []
  if (preference && !homeSelection) entries.push(preference)
  const hasManagedMcpRow = entries.some(row => isManagedPatchEntry(row, new Set(['mcp-manager'])))
  const rescuedMcpRows: string[] = []
  if (!hasManagedMcpRow && personalMcps.hasManagedBlockMcp && !sameMcpServerMap(personalMcps.outside, personalMcps.effective)) {
    rescuedMcpRows.push(dump([{ id: 'mcp-manager', config: { servers: personalMcps.effective } }], { lineWidth: -1, noRefs: true, quotingType: '"' }).replace(/\n$/, ''))
  }
  const editProfile = entries.length > 0 || rescuedMcpRows.length > 0 || source.includes(MANAGED_BLOCK_START)
  const next = editProfile ? patchWithManagedBlock(source, entries, MANAGED_PATCH_IDS, rescuedMcpRows) : source
  if (next === undefined) {
    result.problems.push(zh(options,
      '企业配置没有完全应用：本机 DSH 配置补丁的格式无法安全修改，已保留原样。请联系管理员/IT 重新下发或修复配置。（the profile patch layer is not a YAML list）',
      'Some organisation settings were not applied: the local DSH profile patch layer is not in a format this client can safely edit, so it was left unchanged. Contact your administrator/IT. (the profile patch layer is not a YAML list)'))
    if (effectiveLockedOverlayPath === undefined) return
  }

  const allKnownHomeManagedIds: ReadonlySet<string> = new Set([
    ...MANAGED_PATCH_IDS,
    ...LOCKED_PATCH_IDS,
    ...effectiveLockedIds,
    'ui-plugin-manager',
    'mcp-manager',
  ])
  if (effectiveLockedOverlayPath !== undefined) {
    const editHome = homeEntries.length > 0 || homeSource.includes(MANAGED_BLOCK_START)
    const homePatchExists = existsSync(homePatch)
    const validatedHomePatch = homePatchExists && homeSource.trim() !== ''
      ? patchWithManagedBlock(homeSource, homeEntries, allKnownHomeManagedIds)
      : homeSource
    let resetCorruptedHome = false
    if (validatedHomePatch === undefined) {
      const backupPath = `${homePatch}.corrupt-${String(Date.now())}.bak`
      writeAtomic(backupPath, homeSource)
      resetCorruptedHome = writeAtomic(homePatch, '[]\n')
      if (resetCorruptedHome) result.changed = true
      result.problems.push(zh(options,
        '企业全局补丁文件格式损坏，已自动备份并重置为默认空配置，不影响企业策略生效。',
        'The global DSH patch file was corrupted and could not be parsed as a YAML list; it was backed up and reset to an empty list.'))
    }

    const editOverlay = locked.length > 0 || existsSync(effectiveLockedOverlayPath)
    const nextOverlay = locked.length > 0
      ? '# Generated by DSMatrix (enterprise locked overlay; edits here are replaced)\n'
        + dump(locked, { lineWidth: -1, noRefs: true, quotingType: '"' })
      : '[]\n'
    const parsedOverlay = parsePatch(nextOverlay)
    if (!Array.isArray(parsedOverlay)) throw new Error('the enterprise overlay layer is not a YAML list')

    if (editOverlay && writeAtomic(effectiveLockedOverlayPath, nextOverlay)) result.changed = true
    if (!resetCorruptedHome && editHome && validatedHomePatch !== undefined && writeAtomic(homePatch, validatedHomePatch)) {
      result.changed = true
    }
    if (editProfile && next !== undefined && writeAtomic(file, next)) result.changed = true
  } else {
    const editHome = locked.length > 0 || homeEntries.length > 0 || homeSource.includes(MANAGED_BLOCK_START)
    const nextHomePatch = editHome ? patchWithManagedBlock(homeSource, [...homeEntries, ...locked], allKnownHomeManagedIds) : homeSource
    if (nextHomePatch === undefined) throw new Error('the home patch layer is not a YAML list')
    if (editHome && writeAtomic(homePatch, nextHomePatch)) result.changed = true
    if (editProfile && next !== undefined && writeAtomic(file, next)) result.changed = true
  }

  if (next !== undefined) {
    ledger.mcps = (state?.mcp ?? []).map(server => server.name)
  }
  if (state !== undefined && !policyAvailable) {
    result.problems.push(zh(options,
      '企业工具限制没有生效：此客户端安装包缺少策略插件。请联系管理员/IT 重新安装或升级客户端。（the tool policy plugin is not available in this build）',
      'Organisation tool restrictions are not enforced: this client build does not include the policy plugin. Contact your administrator/IT to reinstall or upgrade the client. (the tool policy plugin is not available in this build)'))
  }
  const hasEnterpriseHostPlugin = options.enterpriseHostAvailable === true
    || (options.builtinPlugins?.enterpriseHost !== undefined && options.builtinPlugins.enterpriseHost !== '')
  const needsApprovalCua = state !== undefined
    && state.cua?.disabled !== true
    && state.cua?.mode !== 'disabled'
    && (options.forceCuaApprovalRequired === true || state.cua?.mode === 'approval-required')
  if (needsApprovalCua && !hasEnterpriseHostPlugin) {
    result.problems.push(zh(options,
      '企业桌面控制审批插件不可用，已按默认拒绝原则临时禁用桌面自动化能力。（enterprise-host-plugin is required for cua.mode=approval-required）',
      'Desktop automation has been disabled (fail-closed) because enterprise-host-plugin is unavailable for cua.mode=approval-required.'))
  }
}

function reconcileBundles(
  dshHome: string,
  targetProfile: TargetProfile,
  state: DesiredState | undefined,
  ledger: Ledger,
  result: ReconcileResult,
  options: ReconcileOptions,
): void {
  const file = join(profileDir(dshHome, targetProfile), 'package.json')
  const wanted = new Set<string>()
  if ((state?.plugins?.indexes?.length ?? 0) > 0) wanted.add(PLUGIN_MARKET_BUNDLE)

  if (!existsSync(file)) {
    if (targetProfile === 'web' && state !== undefined && wanted.size > 0) {
      const webDir = profileDir(dshHome, targetProfile)
      mkdirSync(webDir, { recursive: true, mode: 0o700 })
      const seed = {
        name: 'dsh-profile-web',
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: [...WEB_SHIPPED_BUNDLES] } },
      }
      writeAtomic(file, JSON.stringify(seed, undefined, 2) + '\n')
      // Match upstream initProfile() pnpm-workspace.yaml so hoisted plugin resolution stays intact.
      const wsYaml = join(webDir, 'pnpm-workspace.yaml')
      if (!existsSync(wsYaml)) {
        writeAtomic(wsYaml, 'nodeLinker: hoisted\nautoInstallPeers: false\n')
      }
      result.changed = true
    } else {
      return
    }
  }
  let manifest: { dsh?: { profile?: { bundles?: unknown } } } & Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as typeof manifest
  } catch {
    result.problems.push(zh(options,
      '企业配置没有完全应用：无法读取 ' + targetProfile + ' Profile 清单，已保留原样。请联系管理员/IT。（the ' + targetProfile + ' profile manifest could not be read）',
      'Some organisation settings were not applied: the ' + targetProfile + ' profile manifest could not be read, so it was left unchanged. Contact your administrator/IT. (the ' + targetProfile + ' profile manifest could not be read)'))
    return
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return
  let edited = false
  if (targetProfile === 'web') {
    const managedSet = new Set([...ledger.bundles, PLUGIN_MARKET_BUNDLE])
    const allExistingManaged = bundles.every((item) => typeof item === 'string' && managedSet.has(item))
    const missingBothShipped = WEB_SHIPPED_BUNDLES.every((shipped) => !bundles.includes(shipped))
    if (allExistingManaged || missingBothShipped) {
      const missingShipped = WEB_SHIPPED_BUNDLES.filter((shipped) => !bundles.includes(shipped))
      if (missingShipped.length > 0) {
        bundles.unshift(...missingShipped)
        edited = true
      }
    }
  }
  for (const bundle of wanted) {
    if (bundles.includes(bundle)) continue
    bundles.push(bundle)
    if (!ledger.bundles.includes(bundle)) ledger.bundles.push(bundle)
    edited = true
  }
  for (const bundle of [...ledger.bundles]) {
    if (wanted.has(bundle)) continue
    const index = bundles.indexOf(bundle)
    if (index >= 0) { bundles.splice(index, 1); edited = true }
    ledger.bundles.splice(ledger.bundles.indexOf(bundle), 1)
  }
  if (edited && writeAtomic(file, JSON.stringify(manifest, undefined, 2) + '\n')) result.changed = true
}

interface CredentialDocument { version?: unknown; refs?: Record<string, unknown> | null; [key: string]: unknown }

function reconcileCredentials(
  dshHome: string,
  state: DesiredState | undefined,
  ledger: Ledger,
  otherClaims: OtherProfileClaims,
  result: ReconcileResult,
  options: ReconcileOptions,
): void {
  const rawDesired = state?.credentials ?? {}
  const desired: Record<string, string> = {}
  for (const [name, value] of Object.entries(rawDesired)) {
    // Upstream credentials-local parseRefs rejects empty string values.
    if (typeof value === 'string' && value.length > 0) {
      desired[name] = value
    }
  }
  if (Object.keys(desired).length === 0 && ledger.credentials.length === 0) return
  const file = join(dshHome, '.credentials.yaml')
  let doc: CredentialDocument = { version: 1 }
  if (existsSync(file)) {
    try {
      const parsed = load(readFileSync(file, 'utf8')) as CredentialDocument | null | undefined
      if (parsed !== null && parsed !== undefined) {
        if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a mapping')
        doc = parsed
      }
    } catch {
      result.problems.push(zh(options,
        '企业凭据没有写入：现有 DSH 凭据文件无法解析，为避免破坏它已保留原样。请联系管理员/IT。（the DSH credential file could not be parsed）',
        'Organisation credentials were not written: the existing DSH credential file could not be parsed, so it was left unchanged rather than damaged. Contact your administrator/IT. (the DSH credential file could not be parsed)'))
      return
    }
  }
  const refs: Record<string, unknown> = doc.refs !== null && typeof doc.refs === 'object' && !Array.isArray(doc.refs) ? { ...doc.refs } : {}
  for (const name of ledger.credentials) {
    if (!Object.hasOwn(desired, name) && !otherClaims.credentials.has(name)) {
      Reflect.deleteProperty(refs, name)
    }
  }
  for (const [name, value] of Object.entries(desired)) refs[name] = value
  ledger.credentials = Object.keys(desired)
  const next: CredentialDocument = { ...doc, version: doc.version ?? 1 }
  if (Object.keys(refs).length > 0) next.refs = refs
  else Reflect.deleteProperty(next, 'refs')
  if (writeAtomic(file, dump(next, { lineWidth: -1, noRefs: true }), { mode: 0o600, enforceMode: true })) result.changed = true
}

function readMarker(dir: string): boolean {
  try {
    return readFileSync(join(dir, SKILL_MARKER), 'utf8').startsWith('dsmatrix')
  } catch {
    return false
  }
}

function skillContent(dir: string): Record<string, string> | undefined {
  const files: Record<string, string> = {}
  let fileCount = 0
  let totalBytes = 0
  let aborted = false
  const walk = (relativePath: string): void => {
    if (aborted) return
    for (const entry of readdirSync(join(dir, relativePath), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        aborted = true
        return
      }
      const path = relativePath === '' ? entry.name : relativePath + '/' + entry.name
      if (entry.isDirectory()) {
        walk(path)
        if (aborted) return
        continue
      }
      if (path.toLowerCase() === SKILL_MARKER.toLowerCase()) continue
      if (!entry.isFile()) {
        aborted = true
        return
      }
      fileCount += 1
      if (fileCount > MAX_SKILL_FILES) {
        aborted = true
        return
      }
      const fullPath = join(dir, path)
      const stat = lstatSync(fullPath)
      if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES || totalBytes + stat.size > MAX_SKILL_BUNDLE_BYTES) {
        aborted = true
        return
      }
      totalBytes += stat.size
      files[path] = readFileSync(fullPath, 'utf8')
    }
  }
  try { walk('') } catch { return undefined }
  return aborted ? undefined : files
}

function sameFiles(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  if (a === undefined) return false
  const keys = Object.keys(b)
  return Object.keys(a).length === keys.length && keys.every(key => a[key] === b[key])
}

function resolveSkillFiles(skill: ManagedSkill, options: ReconcileOptions): Record<string, string> | undefined {
  if (skill.files !== undefined) return skill.files
  if (skill.bundle === undefined || options.skillBlobsDir === undefined) return undefined
  if (!/^[0-9a-f]{64}$/.test(skill.bundle.sha256)) return undefined
  const blobPath = join(options.skillBlobsDir, skill.bundle.sha256 + '.json')
  try {
    const info = lstatSync(blobPath)
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024) {
      return undefined
    }
    const raw = readFileSync(blobPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const checked = validateSkillFiles(parsed, '$.files')
    if (!checked.ok) return undefined
    const files = checked.value
    const entries = Object.entries(files)
    const totalBytes = entries.reduce((sum, [, content]) => sum + Buffer.byteLength(content, 'utf8'), 0)
    if (entries.length !== skill.bundle.fileCount || totalBytes !== skill.bundle.totalBytes) return undefined
    const digest = createHash('sha256').update(canonicalJson(files)).digest('hex')
    if (digest !== skill.bundle.sha256) return undefined
    return files
  } catch {
    return undefined
  }
}

function reconcileSkills(
  dshHome: string,
  state: DesiredState | undefined,
  ledger: Ledger,
  otherClaims: OtherProfileClaims,
  result: ReconcileResult,
  options: ReconcileOptions,
): void {
  const root = join(dshHome, 'skills')
  const desired = new Map((state?.skills ?? []).map(skill => [skill.name, skill]))
  for (const name of [...ledger.skills]) {
    if (desired.has(name)) continue
    const dir = join(root, name)
    if (!otherClaims.skills.has(name) && readMarker(dir)) {
      rmSync(dir, { recursive: true, force: true })
      result.changed = true
    }
    ledger.skills.splice(ledger.skills.indexOf(name), 1)
  }
  for (const [name, skill] of desired) {
    const files = resolveSkillFiles(skill, options)
    if (files === undefined) {
      result.problems.push(zh(options,
        '公司 Skill「' + name + '」的资源包尚未就绪或校验失败，已暂跳过更新。',
        'Company skill "' + name + '" bundle is missing or failed verification and was skipped.'))
      continue
    }
    const dir = join(root, name)
    if (existsSync(dir) && !readMarker(dir) && !ledger.skills.includes(name)) {
      result.problems.push(zh(options,
        '公司 Skill「' + name + '」没有安装：本机已有同名 Skill，而且不是客户端创建的，已保留原样。请改用自己的名称，或联系管理员/IT。',
        'Company skill "' + name + '" was not installed: a skill with the same name already exists and was not created by DSMatrix, so it was left unchanged. Rename your own skill or contact your administrator/IT.'))
      continue
    }
    if (!ledger.skills.includes(name)) ledger.skills.push(name)
    if (readMarker(dir) && sameFiles(skillContent(dir), files)) continue
    const staging = join(root, '.' + name + '.' + String(process.pid) + '.staging')
    rmSync(staging, { recursive: true, force: true })
    const canonicalStaging = resolve(staging)
    const stagingPrefix = canonicalStaging.endsWith(sep) ? canonicalStaging : canonicalStaging + sep
    let unsafePath = false
    for (const [path, content] of Object.entries(files)) {
      const target = resolve(canonicalStaging, path)
      const rel = relative(canonicalStaging, target)
      if (!target.startsWith(stagingPrefix) || rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        rmSync(staging, { recursive: true, force: true })
        result.problems.push(zh(options,
          '公司 Skill「' + name + '」包含不安全文件路径，已跳过安装。',
          'Company skill "' + name + '" contains an unsafe file path and was skipped.'))
        unsafePath = true
        break
      }
      mkdirSync(dirname(target), { recursive: true })
      const executable = process.platform !== 'win32' && (isScriptPath(path) || content.startsWith('#!'))
      writeFileSync(target, content, executable ? { mode: 0o755 } : undefined)
    }
    if (unsafePath) continue
    writeFileSync(join(staging, SKILL_MARKER), 'dsmatrix managed skill; replaced on every sync\n')
    const renameDirWithRetry = (src: string, dst: string): void => {
      const delays = [10, 20, 40, 80]
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        try {
          renameSync(src, dst)
          return
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === delays.length) {
            throw err
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt] ?? 10)
        }
      }
    }
    const backup = join(root, '.' + name + '.' + String(process.pid) + '.bak')
    rmSync(backup, { recursive: true, force: true })
    const hadExisting = existsSync(dir)
    try {
      if (hadExisting) {
        renameDirWithRetry(dir, backup)
      }
      renameDirWithRetry(staging, dir)
    } catch (swapErr) {
      if (hadExisting && existsSync(backup) && !existsSync(dir)) {
        try { renameDirWithRetry(backup, dir) } catch (_rollbackErr) { /* best-effort rollback */ }
      }
      rmSync(staging, { recursive: true, force: true })
      throw swapErr
    }
    if (hadExisting) rmSync(backup, { recursive: true, force: true })
    result.changed = true
  }
}

function tryChmod(target: string, mode: number): void {
  try {
    chmodSync(target, mode)
  } catch (_chmodUnsupported) {
    // Best-effort on filesystems without POSIX mode bits.
  }
}

function makeTreeWritable(dir: string): void {
  tryChmod(dir, 0o755)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      tryChmod(full, 0o755)
      makeTreeWritable(full)
    } else {
      tryChmod(full, 0o644)
    }
  }
}

function tryRemoveKnowledgeDir(knowledgeDir: string): boolean {
  if (!existsSync(knowledgeDir)) return true
  const delays = [0, 50, 150, 350]
  for (const delay of delays) {
    if (delay > 0) {
      Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, delay)
    }
    makeTreeWritable(knowledgeDir)
    try {
      rmSync(knowledgeDir, { recursive: true, force: true })
    } catch (_removeRetryError) {
      // Retry with backoff before marking wipe pending.
    }
    if (!existsSync(knowledgeDir)) return true
  }
  return false
}

export function cleanupPendingKnowledgeWipe(dshHome: string): boolean {
  const marker = join(dshHome, KNOWLEDGE_WIPE_PENDING_FILE)
  if (!existsSync(marker)) return false
  const knowledgeDir = join(dshHome, KNOWLEDGE_DIRNAME)
  if (tryRemoveKnowledgeDir(knowledgeDir)) {
    rmSync(marker, { force: true })
    return true
  }
  return false
}

function reconcileKnowledge(
  dshHome: string,
  state: DesiredState | undefined,
  ledger: Ledger,
  otherClaims: OtherProfileClaims,
  result: ReconcileResult,
): void {
  const knowledgeDir = join(dshHome, KNOWLEDGE_DIRNAME)
  const desiredPath = join(knowledgeDir, KNOWLEDGE_DESIRED_FILE)
  const marker = join(dshHome, KNOWLEDGE_WIPE_PENDING_FILE)
  if (state === undefined) {
    Reflect.deleteProperty(ledger, 'knowledge')
    if (otherClaims.knowledge) return
    const hadDirOrMarker = existsSync(knowledgeDir) || existsSync(marker)
    if (tryRemoveKnowledgeDir(knowledgeDir)) {
      if (existsSync(marker)) rmSync(marker, { force: true })
      if (hadDirOrMarker) result.changed = true
    } else {
      mkdirSync(dshHome, { recursive: true })
      writeFileSync(marker, new Date().toISOString() + '\n', 'utf8')
      throw new Error('knowledge directory is locked; wipe scheduled for next launch')
    }
    return
  }
  if (state.knowledge !== undefined) {
    ledger.knowledge = true
    if (existsSync(marker)) rmSync(marker, { force: true })
    const payload = JSON.stringify({
      version: 1,
      spaces: state.knowledge.spaces,
      ...(state.knowledge.creationPolicy !== undefined ? { creationPolicy: state.knowledge.creationPolicy } : {}),
    }, null, 2) + '\n'
    if (writeAtomic(desiredPath, payload)) result.changed = true
  } else {
    Reflect.deleteProperty(ledger, 'knowledge')
    if (!otherClaims.knowledge && existsSync(knowledgeDir)) {
      if (tryRemoveKnowledgeDir(knowledgeDir)) {
        if (existsSync(marker)) rmSync(marker, { force: true })
        result.changed = true
      } else {
        mkdirSync(dshHome, { recursive: true })
        writeFileSync(marker, new Date().toISOString() + '\n', 'utf8')
        throw new Error('knowledge directory is locked; wipe scheduled for next launch')
      }
    }
  }
}

export function applyDesiredState(state: DesiredState, options: ReconcileOptions): ReconcileResult {
  return reconcile(state, options)
}

export function removeManagedConfiguration(options: ReconcileOptions): ReconcileResult {
  return reconcile(undefined, options)
}

function reconcilePreferences(
  dshHome: string,
  targetProfile: TargetProfile,
  state: DesiredState | undefined,
  result: ReconcileResult,
): void {
  const prefFile = join(dshHome, `.dsmatrix-preferences.${targetProfile}.json`)
  if (state === undefined || state.preferences === undefined) {
    if (existsSync(prefFile)) {
      rmSync(prefFile, { force: true })
      result.changed = true
    }
    return
  }
  const serialized = JSON.stringify(state.preferences, null, 2) + '\n'
  if (writeAtomic(prefFile, serialized)) result.changed = true
}

function reconcile(state: DesiredState | undefined, options: ReconcileOptions): ReconcileResult {
  const result: ReconcileResult = { problems: [], changed: false }
  const targetProfile = options.targetProfile ?? DESKTOP_PROFILE
  const { ledger, hasMcpsLedger, corrupt } = readLedgerState(options.dshHome, targetProfile)
  if (corrupt) {
    result.problems.push(zh(options,
      '企业配置台账文件已损坏，本次同步已自动重建台账。',
      'The organisation configuration ledger was corrupted and has been rebuilt during this sync.'))
  }
  const otherClaims = readOtherProfileClaims(options.dshHome, targetProfile)
  const steps: Array<[string, () => void]> = [
    ['credentials', () => { reconcileCredentials(options.dshHome, state, ledger, otherClaims, result, options) }],
    ['profile patch layer', () => { reconcilePatch(options.dshHome, targetProfile, state, ledger, hasMcpsLedger, options, result) }],
    ['profile bundles', () => { reconcileBundles(options.dshHome, targetProfile, state, ledger, result, options) }],
    ['skills', () => { reconcileSkills(options.dshHome, state, ledger, otherClaims, result, options) }],
    ['knowledge', () => { reconcileKnowledge(options.dshHome, state, ledger, otherClaims, result) }],
    ['preferences', () => { reconcilePreferences(options.dshHome, targetProfile, state, result) }],
  ]
  for (const [label, step] of steps) {
    try {
      step()
    } catch (error) {
      result.problems.push(zh(options,
        '企业配置没有完全应用。客户端会稍后重试；如果仍然失败，请联系管理员/IT。（' + label + ': ' + errorDetail(error) + '）',
        'Some organisation settings were not applied. The client will retry; if this keeps happening, contact your administrator/IT. (' + label + ': ' + errorDetail(error) + ')'))
    }
  }
  if (state === undefined) ledger.seededPlugins = []
  if (state === undefined && isLedgerEmpty(ledger)) {
    try {
      removeLedgerFiles(options.dshHome, targetProfile)
    } catch (error) {
      result.problems.push(zh(options,
        '企业配置记录未能完全清理，下一次启动会重试。（ledger: ' + errorDetail(error) + '）',
        'The organisation configuration record could not be removed cleanly and will retry on next launch. (ledger: ' + errorDetail(error) + ')'))
    }
  } else {
    try {
      if (existsSync(options.dshHome) && writeLedger(options.dshHome, ledger, targetProfile)) result.changed = true
    } catch (error) {
      result.problems.push(zh(options,
        '企业配置记录没有保存，下一次同步会重试；如果仍然失败，请联系管理员/IT。（ledger: ' + errorDetail(error) + '）',
        'The organisation configuration record was not saved. The next sync will retry; if this keeps happening, contact your administrator/IT. (ledger: ' + errorDetail(error) + ')'))
    }
  }
  return result
}
