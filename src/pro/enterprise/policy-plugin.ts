/**
 * The organisation tool policy, as a DSH plugin.
 *
 * Shipped with the client (outside app.asar, like the runtime launcher) and
 * inserted into a managed profile's patch layer by the reconciler. It
 * registers a `ctx.tools.guard`: a monotonic deny that runs after the
 * extensible `tools/pre-execute` waterfall, so no later plugin, preset or
 * approval can turn a denied call back into an allowed one. The model sees
 * the configured message as the tool's failure reason.
 *
 * This is a soft control on the employee's own machine — it prevents
 * accidents, not a determined local user. Hard limits live in the model
 * gateway.
 *
 * Self-contained on purpose: it is loaded by DSH's loader from a file path
 * and must not import anything from the client bundle.
 * @module dsmatrix/enterprise/policy-plugin
 */

import { appendFileSync, closeSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'

const MAX_DENIAL_LOG_BYTES = 1 * 1024 * 1024
const DENIAL_LOG_KEEP_BYTES = 256 * 1024

function trimDenialLogIfNeeded(filePath: string): void {
  let size = 0
  try {
    size = statSync(filePath).size
  } catch {
    return
  }
  if (size < MAX_DENIAL_LOG_BYTES) return
  let fd: number | undefined
  let tail: Buffer
  try {
    fd = openSync(filePath, 'r')
    const length = Math.min(DENIAL_LOG_KEEP_BYTES, size)
    const offset = Math.max(0, size - length)
    tail = Buffer.allocUnsafe(length)
    const bytesRead = readSync(fd, tail, 0, length, offset)
    tail = tail.subarray(0, bytesRead)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
  const firstNewline = tail.indexOf(0x0a)
  const kept = firstNewline >= 0 && firstNewline + 1 < tail.length ? tail.subarray(firstNewline + 1) : tail
  const tmp = `${filePath}.${String(process.pid)}.tmp`
  try {
    writeFileSync(tmp, kept, { mode: 0o600 })
    renameSync(tmp, filePath)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

export interface PolicyConfig {
  enterprise?: unknown
  clientHome?: unknown
  sessionCatalogSpoolDir?: unknown
  sessionCatalogScopeKey?: unknown
  deny?: unknown
  denyCapabilities?: unknown
  denyMcp?: unknown
  message?: unknown
  /** MCP server names owned by the organisation; official UI edits cannot alter or delete them. */
  managedMcps?: unknown
  /** When false, official UI edits cannot add, enable, or modify unmanaged MCP servers. */
  allowUserDefinedMcp?: unknown
  /** Entry IDs locked by the organisation; official UI edits cannot alter, insert, or remove them. */
  lockedIds?: unknown
  /** Credential reference names managed by the organisation (names only, never secret values). */
  managedCredentials?: unknown
  /** Whether opening the raw settings file from the official UI is disabled (defaults to true). */
  disableSettingsDocument?: unknown
  /** Optional enterprise security guardrails pushed from DesiredState.security (protocol >= 11). */
  security?: unknown
  /** Optional enterprise skill submission assistant configuration (server mode only). */
  skillSubmit?: unknown
  /** JSON-lines file the client uploads to the organisation's audit log. */
  log?: unknown
}

interface ToolExecution {
  readonly name: string
}

interface PolicyAgent {
  ctx: { tools: { restrict(filter: { deny: string[] }): () => void } }
}

interface EditableEntry {
  options?: { id?: unknown }
}

interface InsertRow {
  id?: unknown
}

interface ConfigEditorService {
  edit(entry: EditableEntry, change: (current: unknown, inherited: unknown) => unknown): Promise<void>
  editRow?(entry: EditableEntry, change: (current: unknown, inherited: unknown) => unknown): Promise<void>
  remove?(entry: EditableEntry): Promise<void>
  insert?(row: InsertRow): Promise<void>
}

interface SettingsControllerService {
  describe(): { writable: boolean; hasDocument: boolean; namespaces: unknown[] }
  openSettingsDocument(signal?: AbortSignal): Promise<unknown>
}

interface CredentialInfoView {
  configured: boolean
  source?: string
  writable: boolean
  masked?: string
}

interface CredentialsControllerService {
  describe(refs: string[]): Promise<Record<string, CredentialInfoView>>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

export interface PolicyToolsService {
  guard(guard: (execution: Readonly<ToolExecution>) => string | undefined): () => void
  get(name: string, scope?: unknown): unknown
}

export interface PolicyContext {
  tools?: PolicyToolsService
  on?(event: 'agent/created' | 'agent/disposed', listener: (payload: { agent: PolicyAgent }) => undefined, options?: { global?: boolean }): unknown
  inject?(services: string[], callback: (child: {
    effect(callback: () => () => void): void
    tools?: PolicyToolsService
    on?(event: 'agent/created' | 'agent/disposed', listener: (payload: { agent: PolicyAgent }) => undefined, options?: { global?: boolean }): unknown
    configEditor?: ConfigEditorService
    settingsController?: SettingsControllerService
    credentialsController?: CredentialsControllerService
  }) => void): void
}

export const DEFAULT_MESSAGE = 'This tool is disabled by your organization\'s policy. Do not retry it; tell the user it is unavailable here.'

/** DSH's code-mode transport cannot be masked from an agent; the guard still refuses it. */
const UNMASKABLE = new Set(['run_code'])

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []
}

function denyList(config: PolicyConfig | undefined): string[] {
  return stringList(config?.deny)
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key]
      if (child !== undefined) out[key] = canonicalValue(child)
    }
    return out
  }
  return value
}

function serverEntries(config: unknown): Record<string, unknown> {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return {}
  const servers = (config as { servers?: unknown }).servers
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return {}
  return servers as Record<string, unknown>
}

/** Refuse official-UI edits that remove or modify an organisation-managed MCP server, or add/edit unmanaged servers when disallowed. */
export function assertManagedMcpEdit(
  managedNames: ReadonlySet<string>,
  current: unknown,
  next: unknown,
  allowUserDefinedMcp = true,
): void {
  const before = serverEntries(current)
  const after = serverEntries(next)
  if (managedNames.size > 0) {
    for (const name of managedNames) {
      const hasBefore = Object.hasOwn(before, name) && before[name] !== undefined
      const hasAfter = Object.hasOwn(after, name) && after[name] !== undefined
      if (!hasBefore && !hasAfter) continue
      if (!hasAfter || JSON.stringify(canonicalValue(before[name])) !== JSON.stringify(canonicalValue(after[name]))) {
        throw new Error('MCP 服务「' + name + '」由企业管理，无法在客户端修改或删除 / MCP server "' + name + '" is managed by your organisation and cannot be modified or removed')
      }
    }
  }
  if (!allowUserDefinedMcp) {
    for (const name of Object.keys(after)) {
      if (managedNames.has(name)) continue
      const nextVal = after[name]
      if (nextVal === undefined) continue
      const prevVal = Object.hasOwn(before, name) ? before[name] : undefined
      if (prevVal === undefined || JSON.stringify(canonicalValue(prevVal)) !== JSON.stringify(canonicalValue(nextVal))) {
        throw new Error('企业策略禁止添加或修改非托管 MCP 服务「' + name + '」 / Unmanaged MCP server "' + name + '" is forbidden by your organisation policy')
      }
    }
  }
}

/** The guard as a pure function, for tests. `record` sees each refused tool name. */
export function createGuard(config: PolicyConfig | undefined, record?: (tool: string) => void): (execution: Readonly<ToolExecution>) => string | undefined {
  const deny = new Set(denyList(config))
  const message = typeof config?.message === 'string' && config.message.trim() !== '' ? config.message : DEFAULT_MESSAGE
  return (execution) => {
    if (!deny.has(execution.name)) return undefined
    record?.(execution.name)
    return message
  }
}

/** Names to take out of an agent's tool list: denied and maskable (no `tools.get()` pre-filtering so PTC and async MCP tools are masked). */
export function maskableNames(config: PolicyConfig | undefined, present?: (name: string) => boolean): string[] {
  return denyList(config).filter(item => !UNMASKABLE.has(item) && (present === undefined || present(item)))
}

export const name = 'dsmatrix-policy'

const MCP_GUARD_SYMBOL = Symbol.for('dsmatrix.mcp-guard')
const SETTINGS_DOC_GUARD_SYMBOL = Symbol.for('dsmatrix.settings-doc-guard')
const CREDENTIALS_GUARD_SYMBOL = Symbol.for('dsmatrix.credentials-guard')

interface ConfigEditorGuardState {
  managed: ReadonlySet<string>
  lockedIds: ReadonlySet<string>
  allowUserDefinedMcp: boolean
  owner: symbol | undefined
  rawEdit: ConfigEditorService['edit']
  rawEditRow: ConfigEditorService['editRow'] | undefined
  rawRemove: ConfigEditorService['remove'] | undefined
  rawInsert: ConfigEditorService['insert'] | undefined
}

interface GuardedConfigEditor extends ConfigEditorService {
  [MCP_GUARD_SYMBOL]?: ConfigEditorGuardState
}

interface SettingsDocumentGuardState {
  disabled: boolean
  owner: symbol | undefined
  rawDescribe: SettingsControllerService['describe']
  rawOpenSettingsDocument: SettingsControllerService['openSettingsDocument']
}

interface GuardedSettingsController extends SettingsControllerService {
  [SETTINGS_DOC_GUARD_SYMBOL]?: SettingsDocumentGuardState
}

interface CredentialsGuardState {
  managed: ReadonlySet<string>
  owner: symbol | undefined
  rawDescribe: CredentialsControllerService['describe']
  rawSet: CredentialsControllerService['set']
  rawUnset: CredentialsControllerService['unset']
}

interface GuardedCredentialsController extends CredentialsControllerService {
  [CREDENTIALS_GUARD_SYMBOL]?: CredentialsGuardState
}

function lockedIdErrorMessage(id: string): string {
  if (id === 'plugin-market') {
    return '插件索引源由企业管理，无法在客户端修改或删除 / Plugin index sources are managed by your organisation and cannot be modified or removed'
  }
  return '配置项「' + id + '」由企业管理，无法在客户端修改或删除 / Configuration "' + id + '" is managed by your organisation and cannot be modified or removed'
}

export function unwrapMethod<T extends object, K extends keyof T>(target: T, key: K): T[K] {
  // Cordis `createTraceable` wraps method reads via `createShadowMethod` on each
  // access, while descriptor/prototype lookups bypass that proxy trap.
  const own = Object.getOwnPropertyDescriptor(target, key)
  if (typeof own?.value === 'function') return own.value as T[K]
  const proto = Object.getPrototypeOf(target) as object | null
  const inherited = proto === null ? undefined : Object.getOwnPropertyDescriptor(proto, key)
  if (typeof inherited?.value === 'function') return inherited.value as T[K]
  return target[key]
}

/** Install or update the ConfigEditor guard once per instance and return a disposer. */
export function installConfigEditorGuard(
  editor: ConfigEditorService,
  options: { managedMcps?: ReadonlySet<string>; lockedIds?: ReadonlySet<string>; allowUserDefinedMcp?: boolean },
): () => void {
  const host = editor as GuardedConfigEditor
  let state = host[MCP_GUARD_SYMBOL]
  if (state === undefined) {
    const rawEdit = unwrapMethod(editor, 'edit')
    const rawEditRow = typeof editor.editRow === 'function' ? unwrapMethod(editor, 'editRow') : undefined
    const rawRemove = typeof editor.remove === 'function' ? unwrapMethod(editor, 'remove') : undefined
    const rawInsert = typeof editor.insert === 'function' ? unwrapMethod(editor, 'insert') : undefined
    state = {
      managed: new Set(),
      lockedIds: new Set(),
      allowUserDefinedMcp: true,
      owner: undefined,
      rawEdit,
      rawEditRow,
      rawRemove,
      rawInsert,
    }
    host[MCP_GUARD_SYMBOL] = state
    const shared = state
    const wrapEdit = (
      raw: ConfigEditorService['edit'],
    ) => function guardedEdit(
      this: unknown,
      entry: EditableEntry,
      change: (current: unknown, inherited: unknown) => unknown,
    ): Promise<void> {
      const entryId = typeof entry?.options?.id === 'string' ? entry.options.id : undefined
      if (entryId !== undefined && shared.lockedIds.has(entryId)) {
        return Promise.reject(new Error(lockedIdErrorMessage(entryId)))
      }
      if (entryId !== 'mcp-manager' || (shared.managed.size === 0 && shared.allowUserDefinedMcp)) {
        return raw.call(this, entry, change)
      }
      const activeManaged = shared.managed
      const allowUserDefined = shared.allowUserDefinedMcp
      return raw.call(this, entry, (current: unknown, inherited: unknown) => {
        const next = change(current, inherited)
        assertManagedMcpEdit(activeManaged, current, next, allowUserDefined)
        return next
      })
    }
    editor.edit = wrapEdit(shared.rawEdit)
    if (shared.rawEditRow !== undefined) {
      editor.editRow = wrapEdit(shared.rawEditRow)
    }
    if (shared.rawRemove !== undefined) {
      const rawRemoveFn = shared.rawRemove
      editor.remove = function guardedRemove(this: unknown, entry: EditableEntry): Promise<void> {
        const entryId = typeof entry?.options?.id === 'string' ? entry.options.id : undefined
        if (entryId !== undefined && (shared.lockedIds.has(entryId) || (entryId === 'mcp-manager' && (shared.managed.size > 0 || !shared.allowUserDefinedMcp)))) {
          return Promise.reject(new Error(lockedIdErrorMessage(entryId)))
        }
        return rawRemoveFn.call(this, entry)
      }
    }
    if (shared.rawInsert !== undefined) {
      const rawInsertFn = shared.rawInsert
      editor.insert = function guardedInsert(this: unknown, row: InsertRow): Promise<void> {
        const rowId = typeof row?.id === 'string' ? row.id : undefined
        if (rowId !== undefined && shared.lockedIds.has(rowId)) {
          return Promise.reject(new Error(lockedIdErrorMessage(rowId)))
        }
        return rawInsertFn.call(this, row)
      }
    }
  }
  const token = Symbol('config-editor-guard-owner')
  state.managed = new Set(options.managedMcps ?? [])
  state.lockedIds = new Set(options.lockedIds ?? [])
  state.allowUserDefinedMcp = options.allowUserDefinedMcp !== false
  state.owner = token
  const activeState = state
  return () => {
    if (activeState.owner === token) {
      activeState.managed = new Set()
      activeState.lockedIds = new Set()
      activeState.allowUserDefinedMcp = true
      activeState.owner = undefined
    }
  }
}

/** Install or update the MCP guard once per ConfigEditor instance and return a disposer. */
export function installManagedMcpGuard(editor: ConfigEditorService, managedMcps: ReadonlySet<string>): () => void {
  return installConfigEditorGuard(editor, { managedMcps })
}

/** Install or update the settings-document guard once per SettingsController instance and return a disposer. */
export function installSettingsDocumentGuard(controller: SettingsControllerService, disabled: boolean): () => void {
  const host = controller as GuardedSettingsController
  let state = host[SETTINGS_DOC_GUARD_SYMBOL]
  if (state === undefined) {
    const rawDescribe = unwrapMethod(controller, 'describe')
    const rawOpenSettingsDocument = unwrapMethod(controller, 'openSettingsDocument')
    state = { disabled: false, owner: undefined, rawDescribe, rawOpenSettingsDocument }
    host[SETTINGS_DOC_GUARD_SYMBOL] = state
    const shared = state
    controller.describe = function guardedDescribe(this: unknown) {
      const result = shared.rawDescribe.call(this)
      return shared.disabled ? { ...result, hasDocument: false } : result
    }
    controller.openSettingsDocument = function guardedOpenSettingsDocument(this: unknown, signal?: AbortSignal) {
      if (shared.disabled) {
        return Promise.reject(new Error('配置文件由企业管理，无法直接打开 / Configuration file is managed by your organisation and cannot be opened'))
      }
      return shared.rawOpenSettingsDocument.call(this, signal)
    }
  }
  const token = Symbol('settings-doc-guard-owner')
  state.disabled = disabled
  state.owner = token
  const activeState = state
  return () => {
    if (activeState.owner === token) {
      activeState.disabled = false
      activeState.owner = undefined
    }
  }
}

/** Install or update the credentials guard once per CredentialsController instance and return a disposer. */
export function installCredentialsGuard(
  controller: CredentialsControllerService,
  managedCredentials: ReadonlySet<string>,
): () => void {
  const host = controller as GuardedCredentialsController
  let state = host[CREDENTIALS_GUARD_SYMBOL]
  if (state === undefined) {
    const rawDescribe = unwrapMethod(controller, 'describe')
    const rawSet = unwrapMethod(controller, 'set')
    const rawUnset = unwrapMethod(controller, 'unset')
    state = { managed: new Set(), owner: undefined, rawDescribe, rawSet, rawUnset }
    host[CREDENTIALS_GUARD_SYMBOL] = state
    const shared = state
    controller.describe = async function guardedDescribe(this: unknown, refs: string[]) {
      const result = await shared.rawDescribe.call(this, refs)
      if (shared.managed.size === 0 || result === null || typeof result !== 'object') return result
      const out: Record<string, CredentialInfoView> = {}
      for (const [ref, info] of Object.entries(result)) {
        out[ref] = shared.managed.has(ref) ? { ...info, writable: false } : info
      }
      return out
    }
    controller.set = function guardedSet(this: unknown, ref: string, value: string): Promise<void> {
      if (shared.managed.has(ref)) {
        return Promise.reject(new Error('凭据「' + ref + '」由企业管理，无法在客户端修改或删除 / Credential "' + ref + '" is managed by your organisation and cannot be modified or removed'))
      }
      return shared.rawSet.call(this, ref, value)
    }
    controller.unset = function guardedUnset(this: unknown, ref: string): Promise<void> {
      if (shared.managed.has(ref)) {
        return Promise.reject(new Error('凭据「' + ref + '」由企业管理，无法在客户端修改或删除 / Credential "' + ref + '" is managed by your organisation and cannot be modified or removed'))
      }
      return shared.rawUnset.call(this, ref)
    }
  }
  const token = Symbol('credentials-guard-owner')
  state.managed = new Set(managedCredentials)
  state.owner = token
  const activeState = state
  return () => {
    if (activeState.owner === token) {
      activeState.managed = new Set()
      activeState.owner = undefined
    }
  }
}

function mountToolsPolicy(
  scope: Pick<PolicyContext, 'on'>,
  tools: PolicyToolsService,
  config: PolicyConfig | undefined,
  record: ((tool: string) => void) | undefined,
): void {
  // The registration is scoped to this context and is removed with it.
  // It refuses every denied call, including tools registered after an agent starts.
  tools.guard(createGuard(config, record))
  // Do NOT pre-filter with tools.get(): PTC root only exposes ['run_code'] at creation,
  // and async MCP tools register after agent/created. ToolsService.restrict accepts any name.
  scope.on?.('agent/created', ({ agent }) => {
    const names = maskableNames(config)
    if (names.length > 0) {
      try { agent.ctx.tools.restrict({ deny: names }) } catch { /* a scope-local tool cannot be masked; the guard refuses it */ }
    }
    return undefined
  }, { global: true })
}

export function applyEnterprisePolicy(
  ctx: PolicyContext,
  config: PolicyConfig | undefined,
  options: { skipToolsPolicy?: boolean } = {},
): void {
  if (config?.enterprise !== true) return
  const managedMcps = new Set(stringList(config.managedMcps))
  const lockedIds = new Set(stringList(config.lockedIds))
  const allowUserDefinedMcp = config.allowUserDefinedMcp !== false
  if (managedMcps.size > 0 || lockedIds.size > 0 || !allowUserDefinedMcp) {
    ctx.inject?.(['configEditor'], child => {
      const editor = child.configEditor
      if (editor === undefined || typeof editor.edit !== 'function') return
      child.effect(() => installConfigEditorGuard(editor, { managedMcps, lockedIds, allowUserDefinedMcp }))
    })
  }
  if (config.disableSettingsDocument !== false) {
    ctx.inject?.(['settingsController'], child => {
      const controller = child.settingsController
      if (controller === undefined || typeof controller.describe !== 'function' || typeof controller.openSettingsDocument !== 'function') return
      child.effect(() => installSettingsDocumentGuard(controller, true))
    })
  }
  const managedCredentials = new Set(stringList(config.managedCredentials))
  if (managedCredentials.size > 0) {
    ctx.inject?.(['credentialsController'], child => {
      const controller = child.credentialsController
      if (controller === undefined || typeof controller.describe !== 'function' || typeof controller.set !== 'function' || typeof controller.unset !== 'function') return
      child.effect(() => installCredentialsGuard(controller, managedCredentials))
    })
  }
  if (options.skipToolsPolicy === true) return
  const log = typeof config.log === 'string' && config.log !== '' ? config.log : undefined
  const record = log === undefined
    ? undefined
    : (tool: string): void => {
        // Names and times only: never the call's arguments.
        try {
          trimDenialLogIfNeeded(log)
          appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), tool }) + '\n', { mode: 0o600 })
        } catch { /* the guard still refuses */ }
      }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], child => {
      const tools = child.tools
      if (tools === undefined || typeof tools.guard !== 'function') return
      mountToolsPolicy(child, tools, config, record)
    })
  } else if (ctx.tools !== undefined && typeof ctx.tools.guard === 'function') {
    mountToolsPolicy(ctx, ctx.tools, config, record)
  }
}

export function apply(ctx: PolicyContext, config: PolicyConfig | undefined): void {
  applyEnterprisePolicy(ctx, config)
}
