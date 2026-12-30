import type {
  CompanyMcpServer,
  CompanyPluginItem,
  CompanySkill,
  DesiredState,
} from '@dsmatrix/protocol'
import {
  allowedRegistriesForPluginItem,
  DESKTOP_PROFILE,
  fallbackCompanyPluginItems,
  installSinglePlugin,
  isPluginPolicySatisfied,
  pluginRegistries,
  protectedPluginRemovalReason,
  readLocalInstalledPlugins,
  readManagedSeededPlugins,
  removeSinglePlugin,
} from '@dsmatrix/runtime-reconciler'
import { PLUGIN_MARKET_BUNDLE } from '../bundled-market/index.ts'
import type {
  CachedState,
  CompanyMcpUpdate,
  CompanyPluginBatchInstallResult,
  CompanyPluginInstallResult,
  CompanyPluginRemoveResult,
  CompanyPluginView,
  CompanySkillUpdate,
  ControllerBaseDeps,
} from './controller-types.ts'
import { isServerCacheUsableOffline } from './offline-policy.ts'
import { SessionError } from './server-session.ts'

export interface PluginCatalogDeps extends Pick<
  ControllerBaseDeps,
  | 'options'
  | 'state'
  | 'pluginScheduler'
  | 'zh'
  | 'active'
  | 'dshHome'
  | 'serverSession'
  | 'syncProblems'
  | 'runSerialized'
  | 'checkNow'
  | 'report'
  | 'runAuthenticatedSessionCall'
  | 'triggerMissingSession'
  | 'triggerTerminalSessionError'
> {
  readonly readCache: () => CachedState | undefined
}

export function createPluginCatalogOps(deps: PluginCatalogDeps) {
  const {
    options,
    state: ctrl,
    pluginScheduler,
    zh,
    active,
    dshHome,
    serverSession,
    syncProblems,
    runSerialized,
    checkNow,
    report,
    runAuthenticatedSessionCall,
    triggerMissingSession,
    triggerTerminalSessionError,
    readCache,
  } = deps

  async function companySkills(): Promise<CompanySkill[]> {
    const currentSource = ctrl.source
    if (currentSource.kind === 'file' && active()) {
      const updatedAt = currentSource.state.issuedAt
      return (currentSource.state.skills ?? []).map(skill => ({
        id: skill.name,
        title: skill.name,
        distribution: 'everyone' as const,
        version: currentSource.state.revision,
        updatedAt,
        installed: true,
      }))
    }
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看公司 Skill', 'Sign in to your organisation to see company skills'),
      current => current.listSkills(),
    )
  }

  /** Install or remove one optional skill, then apply the new document right away. */
  async function setCompanySkill(id: string, installed: boolean): Promise<CompanySkillUpdate> {
    const skills = await runAuthenticatedSessionCall(
      zh('登录企业账号后才能安装公司 Skill', 'Sign in to your organisation to install company skills'),
      current => current.setSkill(id, installed),
    )
    const outcome = await checkNow()
    // The server write succeeds before the local sync. The settings UI must not
    // call that "ready": only a clean application of the revision carrying the
    // subscription makes the skill available in a new conversation.
    const cached = readCache()
    const reflected = cached !== undefined && ((cached.state.skills ?? []).some(skill => skill.name === id) === installed)
    // 'unchanged' is only returned when the current revision already applied
    // cleanly, so both outcomes mean the subscription is in effect locally.
    const syncedNow = outcome === 'applied' || outcome === 'unchanged'
    return { skills, synced: reflected && syncedNow }
  }

  /** The organisation's MCP library as this person sees it (server mode, or read-only list in file mode). */
  async function companyMcps(): Promise<CompanyMcpServer[]> {
    const currentSource = ctrl.source
    if (currentSource.kind === 'file' && active()) {
      const updatedAt = currentSource.state.issuedAt
      return (currentSource.state.mcp ?? []).map(server => ({
        id: server.name,
        title: server.name,
        transport: server.transport,
        distribution: 'everyone' as const,
        version: currentSource.state.revision,
        updatedAt,
        installed: true,
      }))
    }
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看公司 MCP', 'Sign in to your organisation to see company MCP servers'),
      current => current.listMcps(),
    )
  }

  /** Enable or disable one optional MCP server, then apply the new document right away. */
  async function setCompanyMcp(id: string, installed: boolean): Promise<CompanyMcpUpdate> {
    const mcps = await runAuthenticatedSessionCall(
      zh('登录企业账号后才能安装公司 MCP', 'Sign in to your organisation to install company MCP servers'),
      current => current.setMcp(id, installed),
    )
    const outcome = await checkNow()
    // As with skills, the server write is not enough: the signed revision must
    // reach the managed profile before a new conversation can use the server.
    const cached = readCache()
    const reflected = cached !== undefined && ((cached.state.mcp ?? []).some(server => server.name === id) === installed)
    const syncedNow = outcome === 'applied' || outcome === 'unchanged'
    return { mcps, synced: reflected && syncedNow }
  }

  function fallbackPluginItems(state: DesiredState | undefined): CompanyPluginItem[] {
    return fallbackCompanyPluginItems(state)
  }

  function isEnforcedPluginItem(item: CompanyPluginItem, seededSet: ReadonlySet<string>): boolean {
    if (item.distribution === 'exact' || item.distribution === 'min') return true
    if (item.distribution === 'seed') return !seededSet.has(item.name)
    return false
  }

  function decorateCompanyPlugins(items: readonly CompanyPluginItem[]): CompanyPluginView[] {
    const installedMap = readLocalInstalledPlugins(dshHome(), DESKTOP_PROFILE)
    const seededSet = new Set(readManagedSeededPlugins(dshHome(), DESKTOP_PROFILE))
    const state = readCache()?.state
    const failureByName = new Map(ctrl.lastPluginFailures.filter(f => f.name !== '').map(f => [f.name, f]))
    return items.map((item) => {
      const local = installedMap.get(item.name)
      const installed = local?.version !== undefined
      const failure = failureByName.get(item.name) ?? ctrl.manualPluginErrors.get(item.name)
      const satisfied = item.distribution === 'optional'
        ? (local?.version !== undefined && local.active)
        : isPluginPolicySatisfied({ name: item.name, spec: item.spec, policy: item.distribution }, local)
      const actionRequired = isEnforcedPluginItem(item, seededSet) && !satisfied
      const canUninstall = isProtectedFromRemoval(item.name, item, state) === undefined
      const { registry: _omittedRegistry, ...publicItem } = item
      return {
        ...publicItem,
        installed,
        active: local?.active === true,
        ...local?.version !== undefined && { installedVersion: local.version },
        satisfied,
        actionRequired,
        canUninstall,
        ...failure !== undefined && { lastError: failure.message, retryable: failure.retryable },
      }
    })
  }

  async function resolveCompanyPluginItems(): Promise<CompanyPluginItem[]> {
    const currentSource = ctrl.source
    if (currentSource.kind === 'file' && active()) {
      return fallbackPluginItems(readCache()?.state ?? currentSource.state)
    }
    const notSignedInMsg = zh('登录企业账号后才能查看公司插件', 'Sign in to your organisation to see company plugins')
    const current = serverSession()
    if (!active() || current === undefined) throw new Error(notSignedInMsg)
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      throw new Error(notSignedInMsg)
    }
    try {
      const remote = await current.listPlugins()
      if (remote !== undefined) return remote
      const cached = readCache()
      return cached !== undefined && isServerCacheUsableOffline(cached, Date.now())
        ? fallbackPluginItems(cached.state)
        : []
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
        throw error
      }
      const cached = readCache()
      if (cached !== undefined && isServerCacheUsableOffline(cached, Date.now())) {
        return fallbackPluginItems(cached.state)
      }
      throw error
    }
  }

  async function companyPlugins(): Promise<CompanyPluginView[]> {
    return decorateCompanyPlugins(await resolveCompanyPluginItems())
  }

  function allowedRegistriesForItem(item: CompanyPluginItem, state: DesiredState | undefined): string[] {
    return allowedRegistriesForPluginItem(item, state)
  }

  async function syncGlobalPluginProblems(state: DesiredState | undefined): Promise<void> {
    ctrl.pluginProblems = ctrl.lastPluginFailures.map(f => f.message)
    syncProblems()
    if (state !== undefined) {
      ctrl.lastApplication = { revision: state.revision, applied: ctrl.problems.length === 0 }
      await report(state, ctrl.problems.length === 0 ? 'applied' : 'partial')
    }
    options.onStatusChanged?.()
  }

  async function installSingleCompanyPluginUnlocked(item: CompanyPluginItem, state: DesiredState | undefined): Promise<{ ok: boolean; error?: string }> {
    if (ctrl.stopped || !active()) {
      return { ok: false, error: zh('企业配置已停用，无法安装插件', 'Organisation configuration is no longer active') }
    }
    const blocked = new Set(state?.plugins?.blocked ?? [])
    if (blocked.has(item.name)) {
      return { ok: false, error: zh('该插件已被企业禁用，无法安装', 'This plugin is blocked by your organisation') }
    }
    const signedReq = item.distribution === 'optional'
      ? undefined
      : state?.plugins?.required?.find(req => req.name === item.name)
    const effectiveSpec = signedReq?.spec ?? item.spec
    const enforced = isEnforcedPluginItem(item, new Set(readManagedSeededPlugins(dshHome(), DESKTOP_PROFILE)))
    const res = await installSinglePlugin(
      {
        name: item.name,
        spec: effectiveSpec,
        markSeeded: item.distribution === 'seed',
        trackRequired: item.distribution === 'exact' || item.distribution === 'min',
      },
      dshHome(),
      options.runPluginCommand,
      {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: allowedRegistriesForItem(item, state),
      },
    )
    if (res.ok) {
      ctrl.manualPluginErrors.delete(item.name)
      pluginScheduler.clearEntry('install', item.name)
      const hadGlobalFailure = ctrl.lastPluginFailures.some(f => f.name === item.name)
      if (hadGlobalFailure) {
        ctrl.lastPluginFailures = ctrl.lastPluginFailures.filter(f => f.name !== item.name)
        await syncGlobalPluginProblems(state)
      }
    } else if (res.failure !== undefined) {
      const hadGlobalFailure = ctrl.lastPluginFailures.some(f => f.name === item.name)
      if (enforced || hadGlobalFailure) {
        ctrl.lastPluginFailures = pluginScheduler.recordOutcome(
          { install: [{ name: item.name, spec: effectiveSpec }], remove: [] },
          [res.failure],
          Date.now(),
        )
        ctrl.manualPluginErrors.delete(item.name)
        await syncGlobalPluginProblems(state)
      } else {
        ctrl.manualPluginErrors.set(item.name, { message: res.failure.message, retryable: res.failure.retryable })
      }
    }
    return res.ok ? { ok: true } : { ok: false, error: res.failure?.message }
  }

  async function installCompanyPlugin(name: string): Promise<CompanyPluginInstallResult> {
    const items = await resolveCompanyPluginItems()
    const target = items.find(item => item.name === name)
    if (target === undefined) {
      return {
        plugins: decorateCompanyPlugins(items),
        installed: false,
        error: zh('未在当前企业配置或插件市场中找到该插件', 'Plugin is not listed in your organisation policy or market'),
      }
    }
    const outcome = await runSerialized(() => installSingleCompanyPluginUnlocked(target, readCache()?.state))
    return {
      plugins: decorateCompanyPlugins(items),
      installed: outcome.ok,
      ...outcome.error !== undefined && { error: outcome.error },
    }
  }

  function isProtectedFromRemoval(name: string, target: CompanyPluginItem | undefined, state: DesiredState | undefined): string | undefined {
    const reason = protectedPluginRemovalReason(name, target, state, PLUGIN_MARKET_BUNDLE)
    if (reason === 'required') {
      return zh('该插件为企业必装插件，无法卸载', 'This plugin is required by your organisation and cannot be removed')
    }
    if (reason === 'market_policy') {
      return zh('该组件由企业插件市场策略锁定，无法卸载', 'This bundle is protected by your organisation plugin index policy')
    }
    return undefined
  }

  async function removeCompanyPlugin(name: string): Promise<CompanyPluginRemoveResult> {
    const items = await resolveCompanyPluginItems()
    const target = items.find(item => item.name === name)
    const preCheckError = isProtectedFromRemoval(name, target, readCache()?.state)
    if (preCheckError !== undefined) {
      return {
        plugins: decorateCompanyPlugins(items),
        removed: false,
        error: preCheckError,
      }
    }
    if (target === undefined) {
      return {
        plugins: decorateCompanyPlugins(items),
        removed: false,
        error: zh('未在当前企业配置或插件市场中找到该插件', 'Plugin is not listed in your organisation policy or market'),
      }
    }
    const outcome = await runSerialized(async () => {
      if (ctrl.stopped || !active()) {
        return { ok: false, error: zh('企业配置已停用，无法卸载插件', 'Organisation configuration is no longer active') }
      }
      const state = readCache()?.state
      const lockedError = isProtectedFromRemoval(name, target, state)
      if (lockedError !== undefined) {
        return { ok: false, error: lockedError }
      }
      const res = await removeSinglePlugin(name, dshHome(), options.runPluginCommand, {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: state === undefined ? [] : pluginRegistries(state),
      })
      if (res.ok) {
        ctrl.manualPluginErrors.delete(name)
        pluginScheduler.clearEntry('remove', name)
        if (ctrl.lastPluginFailures.some(f => f.name === name)) {
          ctrl.lastPluginFailures = ctrl.lastPluginFailures.filter(f => f.name !== name)
          await syncGlobalPluginProblems(state)
        }
        return { ok: true }
      }
      if (res.failure !== undefined) {
        ctrl.manualPluginErrors.set(name, { message: res.failure.message, retryable: res.failure.retryable })
      }
      return { ok: false, error: res.failure?.message }
    })
    return {
      plugins: decorateCompanyPlugins(items),
      removed: outcome.ok,
      ...outcome.error !== undefined && { error: outcome.error },
    }
  }

  async function installAllPendingPlugins(): Promise<CompanyPluginBatchInstallResult> {
    const items = await resolveCompanyPluginItems()
    const pendingNames = new Set(decorateCompanyPlugins(items).filter(item => item.actionRequired).map(item => item.name))
    const pending = items.filter(item => pendingNames.has(item.name))
    let succeeded = 0
    const errors: string[] = []
    if (pending.length > 0) {
      await runSerialized(async () => {
        const state = readCache()?.state
        for (const item of pending) {
          if (ctrl.stopped || !active()) {
            errors.push(zh('企业配置已停用，已中止批量安装', 'Organisation configuration is no longer active'))
            break
          }
          const outcome = await installSingleCompanyPluginUnlocked(item, state)
          if (outcome.ok) succeeded += 1
          else if (outcome.error !== undefined) errors.push(outcome.error)
        }
      })
    }
    return {
      plugins: decorateCompanyPlugins(items),
      attempted: pending.length,
      succeeded,
      failed: pending.length - succeeded,
      errors,
    }
  }

  return {
    companySkills,
    setCompanySkill,
    companyMcps,
    setCompanyMcp,
    companyPlugins,
    installCompanyPlugin,
    removeCompanyPlugin,
    installAllPendingPlugins,
  }
}
