/**
 * Managed plugin sync, command execution, and catalog operations for `dsmatrix web`
 * (`web_managed` and `web_cli`). Pure Node module: must never import `electron`.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import {
  isValidPluginPackageName,
  type CompanyPluginItem,
  type DesiredState,
} from '@dsmatrix/protocol'
import {
  allowedRegistriesForPluginItem,
  createPluginRetryScheduler,
  fallbackCompanyPluginItems,
  installSinglePlugin,
  isPluginPolicySatisfied,
  planPluginSync,
  pluginPolicyFingerprint,
  pluginRegistries,
  protectedPluginRemovalReason,
  readLocalInstalledPlugins,
  readManagedSeededPlugins,
  redactMarketTokens,
  removeSinglePlugin,
  syncManagedPluginsDetailed,
  type PluginCommandRunner,
  type PluginSyncFailure,
} from '@dsmatrix/runtime-reconciler'
import { rebaseCompanyPluginItems } from './server-origin-rebase.ts'

export interface WebCompanyPluginView extends Omit<CompanyPluginItem, 'registry'> {
  installed: boolean
  active: boolean
  installedVersion?: string
  satisfied: boolean
  actionRequired: boolean
  canUninstall: boolean
  lastError?: string
  retryable?: boolean
}

export interface DecorateWebCompanyPluginsOptions {
  readonly state?: DesiredState | undefined
  readonly lastPluginFailures?: readonly PluginSyncFailure[]
  readonly manualPluginErrors?: ReadonlyMap<string, { message: string; retryable: boolean }>
}

export interface WebPluginInstallResult {
  plugins: WebCompanyPluginView[]
  installed: boolean
  error?: string
}

export interface WebPluginRemoveResult {
  plugins: WebCompanyPluginView[]
  removed: boolean
  error?: string
}

export interface WebPluginBatchInstallResult {
  ok: boolean
  plugins: WebCompanyPluginView[]
  attempted: number
  succeeded: number
  failed: number
  errors: string[]
}

export interface WebPluginSyncResult {
  problems: string[]
  failures: PluginSyncFailure[]
  changed: boolean
}

const MAX_PLUGIN_CMD_OUTPUT_BYTES = 16 * 1024 * 1024
const DEFAULT_PLUGIN_CMD_TIMEOUT_MS = 180_000

function isEnforcedWebPluginItem(item: CompanyPluginItem, seededSet: ReadonlySet<string>): boolean {
  if (item.distribution === 'exact' || item.distribution === 'min') return true
  if (item.distribution === 'seed') return !seededSet.has(item.name)
  return false
}

export function decorateWebCompanyPlugins(
  items: readonly CompanyPluginItem[],
  dshHome: string,
  options?: DecorateWebCompanyPluginsOptions,
): WebCompanyPluginView[] {
  const installedMap = readLocalInstalledPlugins(dshHome, 'web')
  const seededSet = new Set(readManagedSeededPlugins(dshHome, 'web'))
  const failureByName = new Map(
    (options?.lastPluginFailures ?? [])
      .filter((f) => f.name !== '')
      .map((f) => [f.name, f]),
  )
  const manualErrors = options?.manualPluginErrors
  return items.map((item) => {
    const local = installedMap.get(item.name)
    const installed = local?.version !== undefined
    const failure = failureByName.get(item.name) ?? manualErrors?.get(item.name)
    const signedReq = item.distribution === 'optional'
      ? undefined
      : options?.state?.plugins?.required?.find((req) => req.name === item.name)
    const effectiveSpec = signedReq?.spec ?? item.spec
    const satisfied = item.distribution === 'optional'
      ? (installed && local.active)
      : isPluginPolicySatisfied({ name: item.name, spec: effectiveSpec, policy: item.distribution }, local)
    const actionRequired = isEnforcedWebPluginItem(item, seededSet) && !satisfied
    const canUninstall = protectedPluginRemovalReason(item.name, item, options?.state) === undefined
    const { registry: _omittedRegistry, ...publicItem } = item
    return {
      ...publicItem,
      installed,
      active: local?.active === true,
      ...(local?.version !== undefined ? { installedVersion: local.version } : {}),
      satisfied,
      actionRequired,
      canUninstall,
      ...(failure !== undefined ? { lastError: failure.message, retryable: failure.retryable } : {}),
    }
  })
}

export function summarizeEnterprisePolicy(
  state: DesiredState | undefined,
): { models: string[]; defaultModel?: string; deniedTools: string[] } | undefined {
  if (state === undefined) return undefined
  const models: string[] = []
  let defaultModel: string | undefined
  if (state.models !== undefined) {
    for (const [providerKey, route] of Object.entries(state.models.providers)) {
      for (const model of route.models) {
        const label = typeof model.name === 'string' && model.name !== '' ? model.name : model.id
        if (!models.includes(label)) models.push(label)
        if (
          state.models.default !== undefined
          && state.models.default.provider === providerKey
          && state.models.default.model === model.id
        ) {
          defaultModel = label
        }
      }
    }
    if (state.models.default !== undefined && defaultModel === undefined) {
      defaultModel = state.models.default.model
    }
  }
  return {
    models,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    deniedTools: [...(state.tools?.deny ?? [])],
  }
}

export function killPluginChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined || pid <= 0) {
    try { child.kill(signal) } catch (_childKillErr) { /* child already exited */ }
    return
  }
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal)
    else child.kill(signal)
  } catch (_groupKillErr) {
    // Process group may have exited or not be a leader; fall back to direct child signal.
    try { child.kill(signal) } catch (_directKillErr) { /* child already exited */ }
  }
}

export interface CreateWebPluginCommandRunnerOptions {
  readonly dshBin: string
  readonly dshHome: string
  readonly dataDir: string
  readonly childHome: string
  readonly passthroughEnvKeys: readonly string[]
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly onLog?: (line: string) => void
}

export function createWebPluginCommandRunner(options: CreateWebPluginCommandRunnerOptions): PluginCommandRunner {
  const isJsEntry = options.dshBin.endsWith('.js') || options.dshBin.endsWith('.mjs')
  const spawnCmd = isJsEntry ? process.execPath : options.dshBin
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLUGIN_CMD_TIMEOUT_MS
  const defaultStoreDir = join(options.dataDir, 'pnpm-store')
  const defaultCacheDir = join(options.dataDir, 'pnpm-cache')

  return async (args, target) => {
    if (options.signal?.aborted === true) {
      return { ok: false, output: 'aborted' }
    }
    const targetHome = target?.dshHome ?? options.dshHome
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: options.childHome,
      LANG: process.env['LANG'] ?? 'C.UTF-8',
      DSH_HOME: targetHome,
      DSH_TELEMETRY_DISABLED: '1',
      pnpm_config_store_dir: process.env['pnpm_config_store_dir'] ?? defaultStoreDir,
      pnpm_config_cache_dir: process.env['pnpm_config_cache_dir'] ?? defaultCacheDir,
    }
    for (const key of options.passthroughEnvKeys) {
      const val = process.env[key]
      if (val !== undefined && val !== '') env[key] = val
    }
    const spawnArgs = isJsEntry ? [options.dshBin, ...args] : [...args]
    return new Promise<{ ok: boolean; output: string }>((resolveCmd) => {
      let settled = false
      let timedOut = false
      let totalBytes = 0
      const chunks: Buffer[] = []
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: targetHome,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const terminateChild = (): void => {
        if (child.exitCode !== null || child.signalCode !== null) return
        killPluginChildTree(child, 'SIGTERM')
        if (killTimer === undefined) {
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              killPluginChildTree(child, 'SIGKILL')
            }
          }, 5_000)
          killTimer.unref()
        }
      }
      const timeoutTimer = setTimeout(() => {
        timedOut = true
        terminateChild()
      }, timeoutMs)
      timeoutTimer.unref()
      const onAbort = (): void => { terminateChild() }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const collect = (chunk: Buffer): void => {
        if (totalBytes >= MAX_PLUGIN_CMD_OUTPUT_BYTES) return
        const remaining = MAX_PLUGIN_CMD_OUTPUT_BYTES - totalBytes
        const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining)
        chunks.push(slice)
        totalBytes += slice.byteLength
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)

      const finish = (ok: boolean, extra = ''): void => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        if (killTimer !== undefined) clearTimeout(killTimer)
        options.signal?.removeEventListener('abort', onAbort)
        const raw = Buffer.concat(chunks).toString('utf8') + extra
        const output = timedOut ? `ETIMEDOUT ${raw}` : raw
        if (!ok && output.trim() !== '') {
          options.onLog?.(`[dsmatrix:web:plugin] ${redactMarketTokens(output).slice(-600)}\n`)
        }
        resolveCmd({ ok, output })
      }
      child.once('error', (err) => {
        finish(false, err.message)
      })
      child.once('close', (code) => {
        finish(code === 0 && !timedOut && options.signal?.aborted !== true)
      })
    })
  }
}

export interface WebPluginOpsDeps {
  readonly dshHome: string
  readonly serverUrl: string
  readonly publicUrl?: string
  readonly getState: () => DesiredState | undefined
  readonly fetchCompanyPlugins: () => Promise<CompanyPluginItem[]>
  readonly runPluginCommand: PluginCommandRunner
  readonly chinese?: () => boolean
  readonly maxAutoPluginRetries?: number
  readonly pluginRetryBaseMs?: number
  readonly onProblemsChanged?: () => void
  readonly onLog?: (line: string) => void
}

export function createWebPluginOps(deps: WebPluginOpsDeps) {
  const {
    dshHome,
    serverUrl,
    publicUrl,
    getState,
    fetchCompanyPlugins,
    runPluginCommand,
    chinese,
    onProblemsChanged,
    onLog,
  } = deps
  const zh = (chineseText: string, englishText: string): string => (chinese?.() === true ? chineseText : englishText)

  const pluginScheduler = createPluginRetryScheduler({
    maxAutoPluginRetries: deps.maxAutoPluginRetries,
    pluginRetryBaseMs: deps.pluginRetryBaseMs,
  })
  let lastPluginFailures: PluginSyncFailure[] = []
  const manualPluginErrors = new Map<string, { message: string; retryable: boolean }>()
  let lastPluginPolicyFingerprint: string | undefined
  let opChain: Promise<unknown> = Promise.resolve()

  const runSerialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = opChain.catch(() => undefined).then(() => work())
    opChain = next.catch(() => undefined)
    return next
  }

  const decorate = (items: readonly CompanyPluginItem[]): WebCompanyPluginView[] =>
    decorateWebCompanyPlugins(items, dshHome, {
      state: getState(),
      lastPluginFailures,
      manualPluginErrors,
    })

  async function resolveItems(): Promise<CompanyPluginItem[]> {
    const state = getState()
    let raw: CompanyPluginItem[] | undefined
    try {
      raw = await fetchCompanyPlugins()
    } catch (_fetchPluginsErr) {
      // Fall back to required plugins from verified DesiredState when /v1/plugins is unavailable.
      raw = undefined
    }
    const items = raw !== undefined && (raw.length > 0 || (state?.plugins?.required?.length ?? 0) === 0)
      ? raw
      : fallbackCompanyPluginItems(state)
    return rebaseCompanyPluginItems(items, serverUrl, state, publicUrl)
  }

  async function resolveHostedRegistries(state: DesiredState): Promise<ReadonlyMap<string, string>> {
    if (state.plugins?.registry?.includes('/v1/market/') !== true) return new Map()
    const items = await resolveItems()
    const out = new Map<string, string>()
    for (const item of items) {
      if (item.sourceType === 'hosted' && typeof item.registry === 'string' && item.registry !== '') {
        out.set(item.name, item.registry)
      }
    }
    return out
  }

  function pruneResolvedManualErrors(state: DesiredState, failures: readonly PluginSyncFailure[]): void {
    const failedNames = new Set(failures.map((f) => f.name).filter(Boolean))
    const installedAfter = readLocalInstalledPlugins(dshHome, 'web')
    const requiredPolicies = new Map((state.plugins?.required ?? []).map((p) => [p.name, p]))
    for (const errName of [...manualPluginErrors.keys()]) {
      if (failedNames.has(errName)) {
        manualPluginErrors.delete(errName)
        continue
      }
      const req = requiredPolicies.get(errName)
      const local = installedAfter.get(errName)
      const isSatisfied = req !== undefined
        ? isPluginPolicySatisfied(req, local)
        : (local?.version !== undefined && local.active)
      if (isSatisfied) manualPluginErrors.delete(errName)
    }
  }

  async function syncManagedPlugins(state: DesiredState, opts: { force?: boolean } = {}): Promise<WebPluginSyncResult> {
    return runSerialized(async () => {
      const fingerprint = pluginPolicyFingerprint(state)
      if (fingerprint !== lastPluginPolicyFingerprint || opts.force === true) {
        pluginScheduler.reset()
        lastPluginPolicyFingerprint = fingerprint
      }
      const now = Date.now()
      const plan = planPluginSync(state, dshHome, 'web')
      pluginScheduler.pruneStale(plan, true)
      const skipInstallNames = new Set(
        plan.install.filter((item) => pluginScheduler.isBlocked('install', item.name, item.spec, now)).map((item) => item.name),
      )
      const skipRemoveNames = new Set(
        plan.remove.filter((name) => pluginScheduler.isBlocked('remove', name, name, now)),
      )
      const runnableInstalls = plan.install.filter((item) => !skipInstallNames.has(item.name))
      const runnableRemovals = plan.remove.filter((name) => !skipRemoveNames.has(name))
      if (runnableInstalls.length === 0 && runnableRemovals.length === 0) {
        if (plan.install.length === 0 && plan.remove.length === 0) {
          pluginScheduler.reset()
        }
        lastPluginFailures = pluginScheduler.allFailures()
        pruneResolvedManualErrors(state, lastPluginFailures)
        onProblemsChanged?.()
        return {
          problems: lastPluginFailures.map((f) => f.message),
          failures: [...lastPluginFailures],
          changed: false,
        }
      }
      const hostedMap = runnableInstalls.length > 0
        ? await resolveHostedRegistries(state)
        : new Map<string, string>()
      const reportResult = await syncManagedPluginsDetailed(state, dshHome, runPluginCommand, {
        targetProfile: 'web',
        ...(chinese !== undefined ? { chinese } : {}),
        registries: pluginRegistries(state),
        ...(hostedMap.size > 0
          ? {
              registriesForPlugin: (name: string) => {
                const url = hostedMap.get(name)
                return url !== undefined ? [url] : undefined
              },
            }
          : {}),
        skipInstallNames,
        skipRemoveNames,
      })
      const combinedFailures = pluginScheduler.recordOutcome(
        { install: runnableInstalls, remove: runnableRemovals },
        reportResult.failures,
        Date.now(),
      )
      lastPluginFailures = [...combinedFailures]
      pruneResolvedManualErrors(state, lastPluginFailures)
      for (const problem of reportResult.problems) {
        onLog?.(`[dsmatrix:web:plugin] ${problem}\n`)
      }
      onProblemsChanged?.()
      const attemptedCount = runnableInstalls.length + runnableRemovals.length
      const changed = attemptedCount > reportResult.failures.length
      return {
        problems: lastPluginFailures.map((f) => f.message),
        failures: [...lastPluginFailures],
        changed,
      }
    })
  }

  async function installSingleUnlocked(
    item: CompanyPluginItem,
    state: DesiredState | undefined,
  ): Promise<{ ok: boolean; error?: string }> {
    const blocked = new Set(state?.plugins?.blocked ?? [])
    if (blocked.has(item.name)) {
      return { ok: false, error: zh('该插件已被企业禁用，无法安装', 'This plugin is blocked by your organisation') }
    }
    const signedReq = item.distribution === 'optional'
      ? undefined
      : state?.plugins?.required?.find((req) => req.name === item.name)
    const effectiveSpec = signedReq?.spec ?? item.spec
    const enforced = isEnforcedWebPluginItem(item, new Set(readManagedSeededPlugins(dshHome, 'web')))
    const res = await installSinglePlugin(
      {
        name: item.name,
        spec: effectiveSpec,
        markSeeded: item.distribution === 'seed',
        trackRequired: item.distribution === 'exact' || item.distribution === 'min',
      },
      dshHome,
      runPluginCommand,
      {
        targetProfile: 'web',
        ...(chinese !== undefined ? { chinese } : {}),
        registries: allowedRegistriesForPluginItem(item, state),
      },
    )
    if (res.ok) {
      manualPluginErrors.delete(item.name)
      pluginScheduler.clearEntry('install', item.name)
      if (lastPluginFailures.some((f) => f.name === item.name)) {
        lastPluginFailures = lastPluginFailures.filter((f) => f.name !== item.name)
        onProblemsChanged?.()
      }
      return { ok: true }
    }
    if (res.failure !== undefined) {
      const hadGlobalFailure = lastPluginFailures.some((f) => f.name === item.name)
      if (enforced || hadGlobalFailure) {
        lastPluginFailures = pluginScheduler.recordOutcome(
          { install: [{ name: item.name, spec: effectiveSpec }], remove: [] },
          [res.failure],
          Date.now(),
        )
        manualPluginErrors.delete(item.name)
        onProblemsChanged?.()
      } else {
        manualPluginErrors.set(item.name, { message: res.failure.message, retryable: res.failure.retryable })
      }
    }
    return { ok: false, ...(res.failure?.message !== undefined ? { error: res.failure.message } : {}) }
  }

  function removalProtectionMessage(
    name: string,
    target: CompanyPluginItem | undefined,
    state: DesiredState | undefined,
  ): string | undefined {
    const reason = protectedPluginRemovalReason(name, target, state)
    if (reason === 'required') {
      return zh('该插件为企业必装插件，无法卸载', 'This plugin is required by your organisation and cannot be removed')
    }
    if (reason === 'market_policy') {
      return zh('该组件由企业插件市场策略锁定，无法卸载', 'This bundle is protected by your organisation plugin index policy')
    }
    return undefined
  }

  async function companyPlugins(): Promise<WebCompanyPluginView[]> {
    return decorate(await resolveItems())
  }

  async function installCompanyPlugin(name: string): Promise<WebPluginInstallResult> {
    if (!isValidPluginPackageName(name)) {
      return { plugins: await companyPlugins(), installed: false, error: 'Invalid plugin name' }
    }
    const items = await resolveItems()
    const target = items.find((item) => item.name === name)
    if (target === undefined) {
      return {
        plugins: decorate(items),
        installed: false,
        error: zh('未在当前企业配置或插件市场中找到该插件', 'Plugin is not listed in your organisation policy or market'),
      }
    }
    const outcome = await runSerialized(() => installSingleUnlocked(target, getState()))
    return {
      plugins: decorate(items),
      installed: outcome.ok,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    }
  }

  async function removeCompanyPlugin(name: string): Promise<WebPluginRemoveResult> {
    if (!isValidPluginPackageName(name)) {
      return { plugins: await companyPlugins(), removed: false, error: 'Invalid plugin name' }
    }
    const items = await resolveItems()
    const target = items.find((item) => item.name === name)
    const preCheckError = removalProtectionMessage(name, target, getState())
    if (preCheckError !== undefined) {
      return { plugins: decorate(items), removed: false, error: preCheckError }
    }
    if (target === undefined) {
      return {
        plugins: decorate(items),
        removed: false,
        error: zh('未在当前企业配置或插件市场中找到该插件', 'Plugin is not listed in your organisation policy or market'),
      }
    }
    const outcome = await runSerialized(async () => {
      const state = getState()
      const lockedError = removalProtectionMessage(name, target, state)
      if (lockedError !== undefined) {
        return { ok: false, error: lockedError }
      }
      const res = await removeSinglePlugin(name, dshHome, runPluginCommand, {
        targetProfile: 'web',
        ...(chinese !== undefined ? { chinese } : {}),
        registries: state === undefined ? [] : pluginRegistries(state),
      })
      if (res.ok) {
        manualPluginErrors.delete(name)
        pluginScheduler.clearEntry('remove', name)
        if (lastPluginFailures.some((f) => f.name === name)) {
          lastPluginFailures = lastPluginFailures.filter((f) => f.name !== name)
          onProblemsChanged?.()
        }
        return { ok: true }
      }
      if (res.failure !== undefined) {
        manualPluginErrors.set(name, { message: res.failure.message, retryable: res.failure.retryable })
      }
      return { ok: false, ...(res.failure?.message !== undefined ? { error: res.failure.message } : {}) }
    })
    return {
      plugins: decorate(items),
      removed: outcome.ok,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    }
  }

  async function installAllPendingPlugins(): Promise<WebPluginBatchInstallResult> {
    const items = await resolveItems()
    const pendingNames = new Set(decorate(items).filter((item) => item.actionRequired).map((item) => item.name))
    const pending = items.filter((item) => pendingNames.has(item.name))
    let succeeded = 0
    const errors: string[] = []
    if (pending.length > 0) {
      await runSerialized(async () => {
        const state = getState()
        for (const item of pending) {
          const outcome = await installSingleUnlocked(item, state)
          if (outcome.ok) succeeded += 1
          else if (outcome.error !== undefined) errors.push(outcome.error)
        }
      })
    }
    return {
      ok: true,
      plugins: decorate(items),
      attempted: pending.length,
      succeeded,
      failed: pending.length - succeeded,
      errors,
    }
  }

  return {
    syncManagedPlugins,
    companyPlugins,
    installCompanyPlugin,
    removeCompanyPlugin,
    installAllPendingPlugins,
    hasDueRetry: (now: number): boolean => pluginScheduler.hasDue(now),
    pluginProblems: (): string[] => lastPluginFailures.map((f) => f.message),
  }
}
