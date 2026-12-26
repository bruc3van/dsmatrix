/**
 * Apply a desired-state document to one DSH home, idempotently.
 *
 * Only files are touched, so the same code runs in two places: in the managed
 * CLI child right before DSH reads its profile (the first launch has no
 * profile until then), and in the main process while a runtime is serving —
 * DSH watches the patch layer and the credential file, so most changes apply
 * live without a restart.
 *
 * Everything the client writes is either inside one delimited block at the
 * end of the profile patch layer, or recorded in a ledger next to the home.
 * The block is replaced whole on every pass, which is also drift correction:
 * a hand edit inside it does not survive the next pass, and because the block
 * comes last it wins over any earlier row the user or the official UI wrote.
 * Nothing outside the block or the ledger is ever modified or removed.
 *
 * Installing and removing plugin packages is not done here: that needs the
 * runtime's own package manager, see `plugin-sync.ts`.
 * @module dsmatrix/enterprise/reconcile
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { canonicalJson, isScriptPath, MAX_SKILL_BUNDLE_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, validateSkillFiles, type DesiredState, type ManagedSkill } from '@dsmatrix/protocol'
import { compileDeniedTools } from '@dsmatrix/security-policy/catalog'
import { dump, load } from 'js-yaml'
import { parsePatch, PLUGIN_MARKET_BUNDLE } from '../bundled-market/index.ts'
import { DESKTOP_PROFILE } from './profile-name.ts'

export const MANAGED_BLOCK_START = '# --- dsmatrix managed (written by DSMatrix; edits here are replaced) ---'
export const MANAGED_BLOCK_END = '# --- end dsmatrix managed ---'
export const LEDGER_FILE = '.dsmatrix-managed.json'
export const SKILL_MARKER = '.dsmatrix-managed'
export const POLICY_PLUGIN_ID = 'dsmatrix-policy'
export const WORKBENCH_PLUGIN_ID = 'dsmatrix-workbench'
export const KNOWLEDGE_PLUGIN_ID = 'dsmatrix-knowledge'
export const KNOWLEDGE_PACKAGE_NAME = '@dsmatrix/plugin-knowledge'
export const KNOWLEDGE_DIRNAME = 'knowledge'
export const KNOWLEDGE_DESIRED_FILE = '.desired-spaces.json'
export const KNOWLEDGE_WIPE_PENDING_FILE = '.knowledge-wipe-pending'
export const LOCKED_OVERLAY_FILENAME = 'enterprise-locked.patch.yml'
export const LOCKED_PATCH_IDS = new Set([
  'ui-settings-account', 'ui-account-notifications', 'deepseek-account',
  'ui-settings-models', 'llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account', 'agent-default-model',
  'ui-settings-web-search', 'web-search-deepseek', 'web-deepseek-api', 'web',
  'ui-cua', 'cua-runtime',
  'ptc-runtime', 'permission', 'approval', 'sandbox-policy',
  'plugin-market',
  'plugin-manager',
  // Block upstream telemetry, session log uploads, feedback prompts, external pairing and recommendation cards.
  'remote-config', 'desktop-product-telemetry', 'product-analytics',
  'otel', 'session-telemetry-otel', 'session-log-deepseek', 'command-feedback',
  'message-feedback', 'ui-message-feedback', 'ui-settings-session-log', 'deepseek-chat-import',
  'remote-connection', 'ui-device-info',
  'plugin-recommendations', 'client-ui-plugin-recommendations',
  WORKBENCH_PLUGIN_ID,
  POLICY_PLUGIN_ID,
  KNOWLEDGE_PLUGIN_ID,
])
/** Top-level patch entry IDs written by `managedPatchEntries`, used to distinguish managed rows from user rows appended inside the block. */
const MANAGED_PATCH_IDS: ReadonlySet<string> = new Set([
  ...LOCKED_PATCH_IDS,
  'mcp-manager',
])
/** Where the policy plugin records refused calls until the client uploads them. */
export const DENIAL_LOG_FILE = '.dsmatrix-denials.jsonl'
export const MANAGED_STREAM_IDLE_TIMEOUT_MS = 300_000
export const MANAGED_RETRY_MAX_RETRIES = 5

export interface ReconcileOptions {
  dshHome: string
  /** Controlled DSMatrix client home directory (e.g. ~/.dsmatrix) injected into workbench security guard. */
  clientHome?: string
  /** Dedicated read-only `--patch-file` overlay path for enterprise locked rows. */
  lockedOverlayPath?: string
  /** Whether the unified workbench/policy plugin is available in this build. */
  policyPluginAvailable?: boolean
  /** Enterprise server origin passed to the workbench host plugin for in-chat skill submissions. */
  serverUrl?: string
  /** Local cache directory containing verified `<sha256>.json` skill bundles (protocol >= 10). */
  skillBlobsDir?: string
  /** Employee-facing problem copy follows the host UI language. */
  chinese?(): boolean
}

function zh(options: Pick<ReconcileOptions, 'chinese'>, chineseText: string, englishText: string): string {
  return options.chinese?.() === true ? chineseText : englishText
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface ReconcileResult {
  /** Human-readable reasons a part of the document could not be applied. */
  problems: string[]
  /** Whether any file changed on this pass. */
  changed: boolean
}

interface Ledger {
  credentials: string[]
  skills: string[]
  bundles: string[]
  mcps: string[]
  requiredPlugins: string[]
  seededPlugins: string[]
}

function profileDir(dshHome: string): string {
  return join(dshHome, 'profiles', DESKTOP_PROFILE)
}

function readLedgerState(dshHome: string): { ledger: Ledger; hasMcpsLedger: boolean } {
  try {
    const parsed = JSON.parse(readFileSync(join(dshHome, LEDGER_FILE), 'utf8')) as Partial<Ledger> | null
    const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
    return {
      ledger: {
        credentials: list(parsed?.credentials),
        skills: list(parsed?.skills),
        bundles: list(parsed?.bundles),
        mcps: list(parsed?.mcps),
        requiredPlugins: list(parsed?.requiredPlugins),
        seededPlugins: list(parsed?.seededPlugins),
      },
      hasMcpsLedger: Array.isArray(parsed?.mcps),
    }
  } catch {
    return {
      ledger: { credentials: [], skills: [], bundles: [], mcps: [], requiredPlugins: [], seededPlugins: [] },
      hasMcpsLedger: false,
    }
  }
}

export function readManagedRequiredPlugins(dshHome: string): string[] {
  return readLedgerState(dshHome).ledger.requiredPlugins
}

export function writeManagedRequiredPlugins(dshHome: string, names: readonly string[]): void {
  if (!existsSync(dshHome)) return
  const { ledger } = readLedgerState(dshHome)
  const next = [...new Set(names)]
  if (JSON.stringify(ledger.requiredPlugins) === JSON.stringify(next)) return
  ledger.requiredPlugins = next
  if (ledger.credentials.length + ledger.skills.length + ledger.bundles.length + ledger.mcps.length + ledger.requiredPlugins.length + ledger.seededPlugins.length === 0) {
    rmSync(join(dshHome, LEDGER_FILE), { force: true })
  } else {
    writeLedger(dshHome, ledger)
  }
}

export function readManagedSeededPlugins(dshHome: string): string[] {
  return readLedgerState(dshHome).ledger.seededPlugins
}

export function writeManagedSeededPlugins(dshHome: string, names: readonly string[]): void {
  if (!existsSync(dshHome)) return
  const { ledger } = readLedgerState(dshHome)
  const next = [...new Set(names)]
  if (JSON.stringify(ledger.seededPlugins) === JSON.stringify(next)) return
  ledger.seededPlugins = next
  if (ledger.credentials.length + ledger.skills.length + ledger.bundles.length + ledger.mcps.length + ledger.requiredPlugins.length + ledger.seededPlugins.length === 0) {
    rmSync(join(dshHome, LEDGER_FILE), { force: true })
  } else {
    writeLedger(dshHome, ledger)
  }
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

/** Same-directory temporary file and rename: a torn read must never reach DSH. */
function writeAtomic(file: string, content: string): boolean {
  let previous: string | undefined
  try { previous = readFileSync(file, 'utf8') } catch { previous = undefined }
  if (previous === content) return false
  mkdirSync(dirname(file), { recursive: true })
  const temporary = file + '.' + String(process.pid) + '.managed.tmp'
  const backup = file + '.' + String(process.pid) + '.managed.bak'
  writeFileSync(temporary, content, { mode: 0o600 })
  const maxAttempts = process.platform === 'win32' ? 5 : 1
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(temporary, file)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt + 1 < maxAttempts && code !== undefined && TRANSIENT_RENAME_CODES.has(code)) {
        Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, 25 * (attempt + 1))
        continue
      }
      break
    }
  }
  try { rmSync(backup, { force: true }) } catch { /* nothing to clean up */ }
  try {
    try { renameSync(file, backup) } catch { /* nothing there yet */ }
    renameSync(temporary, file)
  } catch (error) {
    if (!existsSync(file)) {
      try { renameSync(backup, file) } catch { /* best effort */ }
    }
    try { rmSync(temporary, { force: true }) } catch { /* nothing to clean up */ }
    throw error
  }
  try { rmSync(backup, { force: true }) } catch { /* best effort */ }
  return true
}

function writeLedger(dshHome: string, ledger: Ledger): boolean {
  return writeAtomic(join(dshHome, LEDGER_FILE), JSON.stringify(ledger, undefined, 2) + '\n')
}

/** The patch rows this document asks for, in the order they are written. */
export function managedPatchEntries(
  state: DesiredState,
  options: {
    policyPluginAvailable?: boolean
    dshHome?: string
    clientHome?: string
    serverUrl?: string
    inheritedMcpServers?: Record<string, unknown>
  } = {},
): unknown[] {
  const entries: unknown[] = []
  const allowUserDefinedMcp = state.mcpPolicy?.allowUserDefined !== false
  const inheritedMcpServers = allowUserDefinedMcp ? (options.inheritedMcpServers ?? {}) : {}
  // A managed data home must not offer a personal DeepSeek account as a way
  // around the organisation. Disabling the provider alone leaves the settings
  // launcher entry mounted, and the notification row injects the same account
  // UI, so all three rows are disabled together.
  entries.push(
    { id: 'ui-settings-account', disabled: true },
    { id: 'ui-account-notifications', disabled: true },
    { id: 'deepseek-account', disabled: true },
    // The workbench lists assigned models. The upstream editor also owns API-key onboarding.
    { id: 'ui-settings-models', disabled: true },
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    // Enterprise policy does not currently provision a search credential.
    { id: 'ui-settings-web-search', disabled: true },
    { id: 'web-search-deepseek', disabled: true },
    { id: 'web-deepseek-api', disabled: true },
    { id: 'web', config: { fetchProvider: 'http' } },
    // Lock out upstream telemetry, session-log exfiltration, feedback reporting, external browser pairing and recommendation cards.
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
  const denyCapabilities = state.tools?.denyCapabilities ?? []
  const rawToolDeny = state.tools?.deny ?? []
  const cuaDisabled = state.cua?.disabled === true
    || denyCapabilities.includes('desktop-automation')
    || (rawToolDeny.includes('cua') && rawToolDeny.includes('cua_run_code'))
  if (cuaDisabled) {
    entries.push(
      { id: 'ui-cua', disabled: true },
      { id: 'cua-runtime', disabled: true },
    )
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
    // Do not revive locally configured routes when the organisation removes its last model.
    entries.push({ id: 'llm-pi-ai', disabled: true })
  }
  const indexes = state.plugins?.indexes ?? []
  if (indexes.length > 0) entries.push({ id: 'plugin-market', disabled: false, config: { indexes } })
  if (state.plugins?.registry !== undefined || state.plugins?.fallbackRegistries !== undefined) {
    entries.push({ id: 'plugin-manager', disabled: false, config: {
      ...state.plugins.registry !== undefined && { registry: state.plugins.registry },
      fallbackRegistries: state.plugins.fallbackRegistries ?? [],
    } })
  }
  const mcps = state.mcp ?? []
  if (mcps.length > 0 || !allowUserDefinedMcp) {
    // The patch row replaces the whole `servers` map, so carry forward the
    // person's own static entries first only when user-defined MCPs are permitted.
    const servers: Record<string, unknown> = { ...inheritedMcpServers }
    for (const server of mcps) {
      servers[server.name] = server.transport === 'stdio'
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
    entries.push({ id: 'mcp-manager', disabled: false, config: { servers } })
  }
  const managedMcps = mcps.map(server => server.name)
  const compiledDeny = compileDeniedTools(state.tools, managedMcps)
  // Search needs an enterprise-provisioned provider. Direct URL fetch is separate.
  const deny = [...new Set([...compiledDeny.exact, 'web_search'])]

  // Lock PTC runtime disableNodeApi when run_code remains available alongside file/network/tool guardrails.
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
    state.security?.disablePtcNodeApi === true
    || hasFileRestrictions
    || hasNetworkRestrictions
    || hasExtraToolDenials
  )
  if (shouldDisablePtcNodeApi) {
    entries.push({ id: 'ptc-runtime', disabled: false, config: { disableNodeApi: true } })
  }

  // Lock permission presets, approval policy, and sandbox mode when danger-full-access is disallowed.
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
        ...(state.knowledge.maxFileBytes !== undefined ? { maxFileBytes: state.knowledge.maxFileBytes } : {}),
        ...(state.knowledge.maxLocalBytes !== undefined ? { maxLocalBytes: state.knowledge.maxLocalBytes } : {}),
      },
    })
  } else if (options.dshHome !== undefined) {
    entries.push({
      id: KNOWLEDGE_PLUGIN_ID,
      disabled: true,
    })
  }
  const lockedIds = [
    ...new Set([
      ...entries
        .map(row => (row as { id?: unknown }).id)
        .filter((id): id is string => typeof id === 'string' && LOCKED_PATCH_IDS.has(id)),
      WORKBENCH_PLUGIN_ID,
    ]),
  ]
  const managedCredentials = Object.keys(state.credentials ?? {})
  const hasSkillToken = state.credentials?.['DSMATRIX_SKILL_TOKEN'] !== undefined
  const skillSubmit = options.serverUrl !== undefined && options.serverUrl !== '' && hasSkillToken
    ? {
        serverUrl: options.serverUrl,
        credential: 'DSMATRIX_SKILL_TOKEN',
        ...(options.dshHome !== undefined ? { dshHome: options.dshHome } : {}),
      }
    : undefined
  if (options.policyPluginAvailable === true) {
    entries.push({
      id: WORKBENCH_PLUGIN_ID,
      disabled: false,
      config: {
        enterprise: true,
        ...options.clientHome !== undefined && { clientHome: options.clientHome },
        deny,
        ...denyCapabilities.length > 0 && { denyCapabilities },
        ...(state.tools?.denyMcp?.length ?? 0) > 0 && { denyMcp: state.tools?.denyMcp },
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
      // Cordis replaces `target.config` wholesale on each subsequent row with `config`.
      out = {}
      const servers = (row.config as { servers?: unknown }).servers
      if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) continue
      for (const [name, value] of Object.entries(servers)) {
        // The managed block is emitted as JSON-compatible YAML. Keep only values
        // that survive that representation rather than silently changing !!js rows.
        const plain = JSON.parse(JSON.stringify(value)) as unknown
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

/** Static MCP servers from the person's own patch rows, respecting additions, edits, and deletions made inside the managed block. */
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
  // Keep any outside personal server that was previously shadowed by an enterprise MCP of the same name,
  // while treating the managed block's non-managed entries as authoritative for additions, edits, and deletions.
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

/**
 * Extract top-level YAML list items from inside the managed block that do not
 * belong to enterprise-managed IDs (e.g. DSH UI settings appended at EOF).
 */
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

/** The patch source without our block, or undefined when the rest is in a shape we do not edit. */
function withoutManagedBlock(source: string): string {
  return stripManagedBlock(source).rest
}

/** The patch layer with exactly this block at its end, or undefined for a layer we cannot edit safely. */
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
    // Nothing managed: leave an empty layer valid YAML for the loader.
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
  const block = entries.length === 0 ? '' : MANAGED_BLOCK_START + '\n'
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
    return { id, disabled: false, config: {
      provider: saved.provider, model: saved.model,
      ...typeof saved.reasoningEffort === 'string' && { reasoningEffort: saved.reasoningEffort },
    } }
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
  state: DesiredState | undefined,
  ledger: Ledger,
  hasMcpsLedger: boolean,
  options: ReconcileOptions,
  result: ReconcileResult,
): void {
  const file = join(profileDir(dshHome), 'cordis.patch.yml')
  let source = ''
  try { source = readFileSync(file, 'utf8') } catch { source = '' }
  const personalMcps = collectPersonalMcpServers(source, new Set(ledger.mcps), hasMcpsLedger)
  const rows = state === undefined
    ? []
    : managedPatchEntries(state, {
        policyPluginAvailable: options.policyPluginAvailable === true,
        dshHome,
        ...(options.clientHome !== undefined ? { clientHome: options.clientHome } : {}),
        ...(options.serverUrl !== undefined ? { serverUrl: options.serverUrl } : {}),
        inheritedMcpServers: personalMcps.effective,
      })
  const homePatch = join(dshHome, 'cordis.patch.yml')
  let homeSource = ''
  try { homeSource = readFileSync(homePatch, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const locked = rows.filter(row => isManagedPatchEntry(row, LOCKED_PATCH_IDS))
  const entries = rows.filter(row => !locked.includes(row))
  // 只有组织指定的默认值进入只读覆盖层，用户选择留在上游配置编辑器使用的可写层。
  const lockedHasDefaultModel = locked.some(row => isManagedPatchEntry(row, new Set(['agent-default-model'])))
  const homeModelSource = options.lockedOverlayPath !== undefined ? homeSource : withoutManagedBlock(homeSource)
  const homeSelection = savedModel(homeModelSource)
  const preference = writableModelRow(state?.models, homeSelection ?? savedModel(source))
  const homeEntries = preference && homeSelection && !(options.lockedOverlayPath === undefined && lockedHasDefaultModel) ? [preference] : []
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
    if (options.lockedOverlayPath === undefined) return
  }

  if (options.lockedOverlayPath !== undefined) {
    const editHome = homeEntries.length > 0 || homeSource.includes(MANAGED_BLOCK_START)
    const homePatchExists = existsSync(homePatch)
    const validatedHomePatch = homePatchExists && homeSource.trim() !== ''
      ? patchWithManagedBlock(homeSource, homeEntries, LOCKED_PATCH_IDS)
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

    const editOverlay = locked.length > 0 || existsSync(options.lockedOverlayPath)
    const nextOverlay = locked.length > 0
      ? '# Generated by DSMatrix (enterprise locked overlay; edits here are replaced)\n'
        + dump(locked, { lineWidth: -1, noRefs: true, quotingType: '"' })
      : '[]\n'
    const parsedOverlay = parsePatch(nextOverlay)
    if (!Array.isArray(parsedOverlay)) throw new Error('the enterprise overlay layer is not a YAML list')

    if (editOverlay && writeAtomic(options.lockedOverlayPath, nextOverlay)) result.changed = true
    if (!resetCorruptedHome && editHome && validatedHomePatch !== undefined && writeAtomic(homePatch, validatedHomePatch)) {
      result.changed = true
    }
    if (editProfile && next !== undefined && writeAtomic(file, next)) result.changed = true
  } else {
    // Fallback path when no external --patch-file overlay is configured.
    const editHome = locked.length > 0 || homeEntries.length > 0 || homeSource.includes(MANAGED_BLOCK_START)
    const nextHomePatch = editHome ? patchWithManagedBlock(homeSource, [...homeEntries, ...locked], LOCKED_PATCH_IDS) : homeSource
    if (nextHomePatch === undefined) throw new Error('the home patch layer is not a YAML list')
    if (editHome && writeAtomic(homePatch, nextHomePatch)) result.changed = true
    if (editProfile && next !== undefined && writeAtomic(file, next)) result.changed = true
  }

  if (next !== undefined) {
    ledger.mcps = (state?.mcp ?? []).map(server => server.name)
  }
  if (state !== undefined && options.policyPluginAvailable !== true) {
    result.problems.push(zh(options,
      '企业工具限制没有生效：此客户端安装包缺少策略插件。请联系管理员/IT 重新安装或升级客户端。（the tool policy plugin is not available in this build）',
      'Organisation tool restrictions are not enforced: this client build does not include the policy plugin. Contact your administrator/IT to reinstall or upgrade the client. (the tool policy plugin is not available in this build)'))
  }
}

function reconcileBundles(dshHome: string, state: DesiredState | undefined, ledger: Ledger, result: ReconcileResult, options: ReconcileOptions): void {
  const file = join(profileDir(dshHome), 'package.json')
  if (!existsSync(file)) return
  let manifest: { dsh?: { profile?: { bundles?: unknown } } } & Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as typeof manifest
  } catch {
    result.problems.push(zh(options,
      '企业配置没有完全应用：无法读取 Web Profile 清单，已保留原样。请联系管理员/IT。（the web profile manifest could not be read）',
      'Some organisation settings were not applied: the web profile manifest could not be read, so it was left unchanged. Contact your administrator/IT. (the web profile manifest could not be read)'))
    return
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return
  const wanted = new Set<string>()
  if ((state?.plugins?.indexes?.length ?? 0) > 0) wanted.add(PLUGIN_MARKET_BUNDLE)
  let edited = false
  for (const bundle of wanted) {
    if (bundles.includes(bundle)) continue
    bundles.push(bundle)
    if (!ledger.bundles.includes(bundle)) ledger.bundles.push(bundle)
    edited = true
  }
  // Only a bundle this client added is ever taken out again.
  for (const bundle of [...ledger.bundles]) {
    if (wanted.has(bundle)) continue
    const index = bundles.indexOf(bundle)
    if (index >= 0) { bundles.splice(index, 1); edited = true }
    ledger.bundles.splice(ledger.bundles.indexOf(bundle), 1)
  }
  if (edited && writeAtomic(file, JSON.stringify(manifest, undefined, 2) + '\n')) result.changed = true
}

interface CredentialDocument { version?: unknown; refs?: Record<string, unknown> | null; [key: string]: unknown }

function reconcileCredentials(dshHome: string, state: DesiredState | undefined, ledger: Ledger, result: ReconcileResult, options: ReconcileOptions): void {
  const desired = state?.credentials ?? {}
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
      // Never overwrite a credential file DSH itself would refuse to read.
      result.problems.push(zh(options,
        '企业凭据没有写入：现有 DSH 凭据文件无法解析，为避免破坏它已保留原样。请联系管理员/IT。（the DSH credential file could not be parsed）',
        'Organisation credentials were not written: the existing DSH credential file could not be parsed, so it was left unchanged rather than damaged. Contact your administrator/IT. (the DSH credential file could not be parsed)'))
      return
    }
  }
  const refs: Record<string, unknown> = doc.refs !== null && typeof doc.refs === 'object' && !Array.isArray(doc.refs) ? { ...doc.refs } : {}
  for (const name of ledger.credentials) if (!Object.hasOwn(desired, name)) Reflect.deleteProperty(refs, name)
  for (const [name, value] of Object.entries(desired)) refs[name] = value
  ledger.credentials = Object.keys(desired)
  const next: CredentialDocument = { ...doc, version: doc.version ?? 1 }
  if (Object.keys(refs).length > 0) next.refs = refs
  else Reflect.deleteProperty(next, 'refs')
  if (writeAtomic(file, dump(next, { lineWidth: -1, noRefs: true }))) result.changed = true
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
  const walk = (relative: string): void => {
    if (aborted) return
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        aborted = true
        return
      }
      const path = relative === '' ? entry.name : relative + '/' + entry.name
      if (entry.isDirectory()) {
        walk(path)
        if (aborted) return
        continue
      }
      if (path === SKILL_MARKER) continue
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
    const parsed = JSON.parse(raw) as unknown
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

function reconcileSkills(dshHome: string, state: DesiredState | undefined, ledger: Ledger, result: ReconcileResult, options: ReconcileOptions): void {
  const root = join(dshHome, 'skills')
  const desired = new Map((state?.skills ?? []).map(skill => [skill.name, skill]))
  for (const name of [...ledger.skills]) {
    if (desired.has(name)) continue
    const dir = join(root, name)
    if (readMarker(dir)) { rmSync(dir, { recursive: true, force: true }); result.changed = true }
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
    // Stage the whole skill and swap it in: DSH watches this directory and
    // must never pick up a half-written skill.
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
    rmSync(dir, { recursive: true, force: true })
    renameSync(staging, dir)
    result.changed = true
  }
}

function makeTreeWritable(dir: string): void {
  try { chmodSync(dir, 0o755) } catch { /* ignore */ }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    try {
      if (entry.isDirectory()) {
        chmodSync(full, 0o755)
        makeTreeWritable(full)
      } else {
        chmodSync(full, 0o644)
      }
    } catch {
      // Best-effort on filesystems without POSIX mode bits.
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
    try {
      makeTreeWritable(knowledgeDir)
      rmSync(knowledgeDir, { recursive: true, force: true })
      if (!existsSync(knowledgeDir)) return true
    } catch {
      // Retry with backoff before marking wipe pending.
    }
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

function reconcileKnowledge(dshHome: string, state: DesiredState | undefined, result: ReconcileResult): void {
  const knowledgeDir = join(dshHome, KNOWLEDGE_DIRNAME)
  const desiredPath = join(knowledgeDir, KNOWLEDGE_DESIRED_FILE)
  const marker = join(dshHome, KNOWLEDGE_WIPE_PENDING_FILE)
  if (state === undefined) {
    if (tryRemoveKnowledgeDir(knowledgeDir)) {
      if (existsSync(marker)) rmSync(marker, { force: true })
      result.changed = true
    } else {
      mkdirSync(dshHome, { recursive: true })
      writeFileSync(marker, new Date().toISOString() + '\n', 'utf8')
      throw new Error('knowledge directory is locked; wipe scheduled for next launch')
    }
    return
  }
  if (state.knowledge !== undefined) {
    // Re-enabling knowledge cancels any deferred wipe scheduled during a prior locked removal.
    if (existsSync(marker)) rmSync(marker, { force: true })
    const payload = JSON.stringify({ version: 1, spaces: state.knowledge.spaces }, null, 2) + '\n'
    if (writeAtomic(desiredPath, payload)) result.changed = true
  } else if (existsSync(knowledgeDir)) {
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

/** Apply a document. Every part is attempted; failures become `problems`. */
export function applyDesiredState(state: DesiredState, options: ReconcileOptions): ReconcileResult {
  return reconcile(state, options)
}

/** Remove everything the client wrote for an organisation (sign-out or a revoked device). */
export function removeManagedConfiguration(options: ReconcileOptions): ReconcileResult {
  return reconcile(undefined, options)
}

function reconcile(state: DesiredState | undefined, options: ReconcileOptions): ReconcileResult {
  const result: ReconcileResult = { problems: [], changed: false }
  const { ledger, hasMcpsLedger } = readLedgerState(options.dshHome)
  const steps: Array<[string, () => void]> = [
    ['credentials', () => { reconcileCredentials(options.dshHome, state, ledger, result, options) }],
    ['profile patch layer', () => { reconcilePatch(options.dshHome, state, ledger, hasMcpsLedger, options, result) }],
    ['profile bundles', () => { reconcileBundles(options.dshHome, state, ledger, result, options) }],
    ['skills', () => { reconcileSkills(options.dshHome, state, ledger, result, options) }],
    ['knowledge', () => { reconcileKnowledge(options.dshHome, state, result) }],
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
  if (state === undefined && ledger.credentials.length + ledger.skills.length + ledger.bundles.length + ledger.mcps.length + ledger.requiredPlugins.length + ledger.seededPlugins.length === 0) {
    rmSync(join(options.dshHome, LEDGER_FILE), { force: true })
  } else {
    try {
      if (existsSync(options.dshHome) && writeLedger(options.dshHome, ledger)) result.changed = true
    } catch (error) {
      result.problems.push(zh(options,
        '企业配置记录没有保存，下一次同步会重试；如果仍然失败，请联系管理员/IT。（ledger: ' + errorDetail(error) + '）',
        'The organisation configuration record was not saved. The next sync will retry; if this keeps happening, contact your administrator/IT. (ledger: ' + errorDetail(error) + ')'))
    }
  }
  return result
}
