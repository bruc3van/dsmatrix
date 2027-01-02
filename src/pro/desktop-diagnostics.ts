import { join } from 'node:path'
import { app, clipboard, dialog, session } from 'electron'
import { API, type DeviceAgentRuntimeReport } from '@dsmatrix/protocol'
import {
  buildAgentRuntimeDiagnosticsView,
  computeTargetEffectivePython,
  currentRuntimePlatformKey,
  detectLocalPythonAsync,
  hasBundledOfficeLibraries,
  inspectLegacyAgentRuntime,
  installEnterpriseCustomRuntime,
  isAgentRuntimeRestartNeeded,
  lookupAgentRuntimePackage,
  probeLocalOfficeDetailsAsync,
  readPathEnv,
  removePathEntries,
  resolveEffectiveAgentRuntime,
  resolvePythonBinDirs,
  summarizeOfficeLibraries,
  syncAgentRuntimeOverlayPatch,
  type AgentRuntimeState,
  type CachedLocalPythonObservation,
  type LocalOfficeCapabilities,
  type LocalPythonProbe,
} from './agent-runtime/index.ts'
import { inspectBundledMarketInstallation } from './bundled-market/index.ts'
import type { ClientSettings } from './client-settings.ts'
import {
  buildDiagnosticsZipBundle,
  collectDiagnostics,
  resolveDesktopManagedProbeUrls,
  type ConnectivityProbeTarget,
  type DiagnosticsCopyResult,
  type DiagnosticsExportResult,
  type DiagnosticsPrivacyLevel,
  type DiagnosticsRecorder,
  type DiagnosticsRequestOptions,
} from './diagnostics/index.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { systemManagedDir } from './enterprise/managed-source.ts'
import {
  legacyTargetHome,
  listLegacyBackupDirs,
  readPendingPluginReinstall,
  readRemovedLegacyPlugins,
  type LegacyImportScope,
} from './migration/legacy-import.ts'
import {
  networkProxySignature,
  normalizeDesktopProxyMode,
  normalizePluginRegistryMode,
  pluginRegistrySignature,
  redactPluginRegistryUrlForDisplay,
  redactProxyUrlForDisplay,
} from './network/index.ts'
import { writeAtomicFile } from './resources.ts'
import type { ProUpdater } from './updater/index.ts'

export function toPythonMode(source: 'auto' | 'bundled' | undefined): 'bundled' | 'local-first' {
  return source === 'bundled' ? 'bundled' : 'local-first'
}

function tryBuildProbeUrl(pathname: string, origin: string): string | undefined {
  try {
    return new URL(pathname, origin).toString()
  } catch (_malformedUrl) {
    // Ignore malformed enrollment URL during connectivity probes.
    return undefined
  }
}

export interface DesktopDiagnosticsState {
  activePrimaryRuntimeDir: string
  activeHostPrimaryRuntimeDir: string | undefined
  activeAgentRuntime: AgentRuntimeState | undefined
  activeHostEffectivePython: 'bundled' | 'local' | 'missing' | undefined
  activeHostBundledOfficeAvailable: boolean | undefined
  activeHostRuntimeReport: DeviceAgentRuntimeReport | undefined
  activeHostProxySignature: string | undefined
  activeHostRegistrySignature: string | undefined
  nodeModeRestartRequired: boolean
  lastEnterpriseRuntimeSig: string
  agentRuntimeRestartPending: boolean
  liveAgentRuntimeSyncChain: Promise<void>
  lastHostBaseEnv: NodeJS.ProcessEnv | undefined
  cachedLocalPython: CachedLocalPythonObservation | undefined
  localPythonWarmingKey: string | undefined
  localPythonWarmingPromise: Promise<void> | undefined
  activeBundledDshVersion: string
  activeDshHome: string | undefined
  resolvedSystemProxy: string | undefined
  activeShellError: { title?: string; message: string; detail?: string }
}

export interface DesktopDiagnosticsDeps {
  readonly clientHome: string
  readonly desktopVersion: string
  readonly defaultEmergencyStopShortcut: string
  readonly state: DesktopDiagnosticsState
  readonly isChineseLocale: () => boolean
  readonly resolveBrandName: () => string
  readonly legacyScope: () => LegacyImportScope
  readonly loadSettings: () => ClientSettings
  readonly enterprise: () => EnterpriseController
  readonly updater: () => ProUpdater
  readonly diagnosticsRecorder: DiagnosticsRecorder
  readonly electronOmitCredsFetch: typeof fetch
  readonly broadcastStatus: () => void
  readonly flushRendererErrorSuppressed: () => void
  readonly computeEffectiveDshHome: () => string
  readonly readDshEnvOverride: () => string | undefined
  readonly getMainWindow: () => Electron.BrowserWindow | undefined
  readonly getHostState: () => { readonly pid?: number; readonly url?: string; readonly lastError?: string }
  readonly getShellWindow: () => Electron.BrowserWindow | undefined
  readonly isEmergencyStopLatched: () => boolean
  readonly getEmergencyStopLastError: () => string | undefined
  readonly isEmergencyStopShortcutRegistered: () => boolean
  readonly isLocalSecurityOverlayRestartRequired?: () => boolean
}

export function createDesktopDiagnostics(deps: DesktopDiagnosticsDeps) {
  const {
    clientHome,
    desktopVersion,
    defaultEmergencyStopShortcut,
    state: ext,
    isChineseLocale,
    resolveBrandName,
    legacyScope,
    loadSettings,
    diagnosticsRecorder,
    electronOmitCredsFetch,
    broadcastStatus,
    flushRendererErrorSuppressed,
    computeEffectiveDshHome,
    readDshEnvOverride,
    isEmergencyStopLatched,
    getEmergencyStopLastError,
    isEmergencyStopShortcutRegistered,
  } = deps
  const settingsStore = { loadSettings }
  const ent = (): EnterpriseController => deps.enterprise()
  const getUpdater = (): ProUpdater => deps.updater()

  const buildStatusSnapshot = (): Record<string, unknown> => {
    const emergencyStopLatched = isEmergencyStopLatched()
    const emergencyStopLastError = getEmergencyStopLastError()
    const registeredEmergencyShortcut = isEmergencyStopShortcutRegistered()
    const settings = settingsStore.loadSettings()
    const dshHome = ext.activeDshHome ?? computeEffectiveDshHome()
    const dshHomeOverridden = readDshEnvOverride() !== undefined
    const runtimePolicy = ent().active() ? ent().agentRuntimePolicy() : undefined
    const runtimeState = refreshActiveAgentRuntime(settings)
    const legacyCleanup = inspectLegacyAgentRuntime(clientHome)
    const localObservation = getLocalPythonObservation(runtimeState)
    const diagnosticsView = runtimeState
      ? buildAgentRuntimeDiagnosticsView({
        state: runtimeState,
        enterpriseActive: ent().active(),
        enterpriseEnforced: ent().active() && ent().pythonMode() === 'bundled',
        personalPythonSource: settings.agentPythonSource ?? 'auto',
        autoImportDisabled: settings.agentRuntimeAutoImportDisabled === true,
        policy: runtimePolicy,
        ...(localObservation.probe !== undefined ? { localPython: localObservation.probe } : {}),
        ...(localObservation.officeReady !== undefined ? { localOfficeReady: localObservation.officeReady } : {}),
        ...(localObservation.officeCapabilities !== undefined ? { localOfficeCapabilities: localObservation.officeCapabilities } : {}),
        ...(localObservation.externallyManaged === true ? { localExternallyManaged: true } : {}),
        ...(ext.agentRuntimeRestartPending ? { restartRequired: true } : {}),
      })
      : undefined
    const hostState = deps.getHostState()
    const marketInstall = inspectBundledMarketInstallation({
      dshHome,
      profileName: 'desktop',
    })
    const entStatus = ent().status()
    const legacyRoot = legacyTargetHome(clientHome, legacyScope())
    const removedPlugins = readRemovedLegacyPlugins(legacyRoot)
    const lastError = hostState.lastError || ext.activeShellError.message || undefined

    return {
      mode: ent().active() ? 'enterprise' : 'local',
      targetUrl: hostState.url ?? '',
      desktopVersion,
      dshVersion: ext.activeBundledDshVersion,
      canSwitch: !ent().active(),
      ...(hostState.pid !== undefined ? { childPid: hostState.pid } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      runtimeSource: 'bundled',
      installedDshVersion: ext.activeBundledDshVersion,
      dshDataHome: dshHome,
      dshHomeOverridden,
      trayIconEnabled: settings.trayIconEnabled !== false,
      computerNodeMode: settings.computerNodeMode === true,
      allowRemoteDispatch: settings.allowRemoteDispatch === true,
      emergencyStopShortcut: settings.emergencyStopShortcut ?? defaultEmergencyStopShortcut,
      emergencyStopShortcutRegistered: registeredEmergencyShortcut,
      emergencyStopLatched,
      ...(emergencyStopLastError !== undefined ? { emergencyStopLastError } : {}),
      nodeModeRestartRequired: ext.nodeModeRestartRequired,
      networkProxyMode: normalizeDesktopProxyMode(settings.networkProxyMode),
      ...(settings.networkProxyUrl !== undefined
        ? { networkProxyUrl: redactProxyUrlForDisplay(settings.networkProxyUrl) }
        : {}),
      ...(ext.resolvedSystemProxy !== undefined ? { resolvedSystemProxy: ext.resolvedSystemProxy } : {}),
      networkProxyRestartRequired: ext.activeHostProxySignature !== undefined
        && networkProxySignature(normalizeDesktopProxyMode(settings.networkProxyMode), settings.networkProxyUrl, ext.resolvedSystemProxy) !== ext.activeHostProxySignature,
      localSecurityRestartRequired: !ent().active() && (deps.isLocalSecurityOverlayRestartRequired?.() ?? false),
      pluginRegistryMode: normalizePluginRegistryMode(settings.pluginRegistryMode),
      ...(settings.pluginRegistryUrl !== undefined
        ? { pluginRegistryUrl: redactPluginRegistryUrlForDisplay(settings.pluginRegistryUrl) }
        : {}),
      pluginRegistryRestartRequired: ext.activeHostRegistrySignature !== undefined
        && pluginRegistrySignature(normalizePluginRegistryMode(settings.pluginRegistryMode), settings.pluginRegistryUrl) !== ext.activeHostRegistrySignature,
      bundledMarketEnabled: settings.bundledMarketDisabled !== true,
      marketRestartAvailable: true,
      bundledMarketInstallation: marketInstall,
      legacyBackupDirs: listLegacyBackupDirs(legacyRoot),
      legacyImportRemovedPlugins: removedPlugins.map(entry => entry.name),
      legacyImportRemovedPluginDetails: removedPlugins,
      legacyImportPendingPlugins: readPendingPluginReinstall(legacyRoot),
      legacyAgentRuntimePresent: legacyCleanup.present,
      legacyAgentRuntimeDir: legacyCleanup.legacyDir,
      ...(diagnosticsView !== undefined ? { agentRuntime: diagnosticsView } : {}),
      enterprise: entStatus,
    }
  }

  const buildAboutInfo = (): { readonly productName: string; readonly detail: string; readonly copyright: string } => {
    const productName = resolveBrandName()
    const zh = isChineseLocale()
    const copyright = zh
      ? '基于 DeepSeek Harness (dsh) 的开源企业级桌面客户端与私有化管理平台（DSMatrix 开源许可证，修改版 Apache-2.0）。'
      : 'Open-source enterprise desktop client and self-hosted management platform based on DeepSeek Harness (dsh) (DSMatrix Open Source License, modified Apache-2.0).'
    const versionLine = zh
      ? `版本 v${desktopVersion}（内置 DeepSeek Harness v${ext.activeBundledDshVersion}）`
      : `Version v${desktopVersion} (Bundled DeepSeek Harness v${ext.activeBundledDshVersion})`
    return {
      productName,
      detail: `${versionLine}\n\n${copyright}`,
      copyright,
    }
  }

  const effectiveRuntimePreferredMode = (settings: ClientSettings): 'bundled' | 'local-first' => {
    if (!ent().active()) return toPythonMode(settings.agentPythonSource)
    const orgMode = ent().pythonMode()
    if (orgMode === 'bundled') return 'bundled'
    return settings.enterpriseAgentPythonSource === 'bundled' ? 'bundled' : 'local-first'
  }

  const refreshActiveAgentRuntime = (
    settings: ClientSettings,
    bundledPrimaryRuntime = ext.activePrimaryRuntimeDir,
  ): AgentRuntimeState | undefined => {
    if (!bundledPrimaryRuntime) return ext.activeAgentRuntime
    const runtimePolicy = ent().active() ? ent().agentRuntimePolicy() : undefined
    ext.activeAgentRuntime = resolveEffectiveAgentRuntime({
      clientHome,
      bundledPrimaryRuntime,
      policy: runtimePolicy,
      preferredMode: effectiveRuntimePreferredMode(settings),
    })
    return ext.activeAgentRuntime
  }

  const enterpriseRuntimeSignature = (): string => JSON.stringify({
    active: ent().active(),
    mode: ent().pythonMode(),
    policy: ent().agentRuntimePolicy() ?? null,
  })

  const syncLiveEnterpriseAgentRuntime = (): void => {
    const nextSig = enterpriseRuntimeSignature()
    if (!ent().active() || nextSig === ext.lastEnterpriseRuntimeSig) return
    ext.lastEnterpriseRuntimeSig = nextSig
    ext.liveAgentRuntimeSyncChain = ext.liveAgentRuntimeSyncChain.then(async () => {
      if (!ent().active()) return
      const runtimePolicy = ent().agentRuntimePolicy()
      const platformKey = currentRuntimePlatformKey()
      const customPkg = lookupAgentRuntimePackage(runtimePolicy, platformKey)
      if (
        customPkg?.url
        && customPkg.sha256
        && ext.activeAgentRuntime?.customVersion !== customPkg.sha256.slice(0, 12)
      ) {
        await installEnterpriseCustomRuntime({
          clientHome,
          version: customPkg.sha256.slice(0, 12),
          url: customPkg.url,
          sha256: customPkg.sha256,
          fetchFn: electronOmitCredsFetch,
        }).catch((err: unknown) => { console.warn('[pro] live custom agent runtime install failed:', err) })
      }
      ext.cachedLocalPython = undefined
      ext.localPythonWarmingKey = undefined
      ext.localPythonWarmingPromise = undefined
      const state = refreshActiveAgentRuntime(settingsStore.loadSettings())
      if (state !== undefined) {
        if (state.mode === 'local-first') {
          await warmLocalPythonObservation(state)
        }
        const obs = getLocalPythonObservation(state)
        const nextEffective = computeTargetEffectivePython(state, obs.probe)
        const bundledOfficeAvailable = hasBundledOfficeLibraries(state)
        syncAgentRuntimeOverlayPatch(clientHome, nextEffective, { bundledOfficeAvailable })
        const hostRunning = deps.getHostState().pid !== undefined
        ext.agentRuntimeRestartPending = hostRunning && isAgentRuntimeRestartNeeded({
          state,
          localPython: obs.probe,
          activeHostEffectivePython: ext.activeHostEffectivePython,
          activeHostPrimaryRuntimeDir: ext.activeHostPrimaryRuntimeDir,
          activeHostBundledOfficeAvailable: ext.activeHostBundledOfficeAvailable,
        })
      }
      broadcastStatus()
      ent().reportAgentRuntimeChange()
    }).catch((err: unknown) => {
      console.warn('[pro] live agent runtime sync failed:', err)
    })
  }

  const probeLocalPythonObservationOnce = async (
    baseEnv: NodeJS.ProcessEnv,
    excludeDirs: readonly string[],
    probeEnv: NodeJS.ProcessEnv,
    pathKey: string,
    runtimeDir: string,
    skipOfficeProbe: boolean,
  ): Promise<CachedLocalPythonObservation> => {
    const probe = await detectLocalPythonAsync({ env: baseEnv, excludeDirs })
    const details = !skipOfficeProbe && probe.kind === 'found'
      ? await probeLocalOfficeDetailsAsync(probe.path, probeEnv)
      : undefined
    const officeCapabilities = details?.capabilities
    const officeReady = officeCapabilities !== undefined
      ? summarizeOfficeLibraries(officeCapabilities) === 'ready'
      : undefined
    return {
      pathKey,
      runtimeDir,
      probe,
      ...(officeReady !== undefined ? { officeReady } : {}),
      ...(officeCapabilities !== undefined ? { officeCapabilities } : {}),
      ...(details?.externallyManaged === true ? { externallyManaged: true } : {}),
    }
  }

  const warmLocalPythonObservation = (state: AgentRuntimeState | undefined): Promise<void> => {
    if (state?.mode !== 'local-first') return Promise.resolve()
    const runtimeDir = state.effectivePrimaryRuntime
    const baseEnv = ext.lastHostBaseEnv ?? process.env
    const pathKey = readPathEnv(baseEnv)
    const cacheKey = `${pathKey}\0${runtimeDir}`
    if (ext.cachedLocalPython?.pathKey === pathKey && ext.cachedLocalPython.runtimeDir === runtimeDir) return Promise.resolve()
    if (ext.localPythonWarmingKey === cacheKey && ext.localPythonWarmingPromise !== undefined) return ext.localPythonWarmingPromise
    ext.localPythonWarmingKey = cacheKey
    const excludeDirs = resolvePythonBinDirs(runtimeDir)
    const probeEnv = removePathEntries(baseEnv, excludeDirs)
    const skipOfficeProbe = hasBundledOfficeLibraries(state)
    const notifyObservation = () => {
      broadcastStatus()
      ent().reportAgentRuntimeChange()
    }
    const taskRef: { current?: Promise<void> } = {}
    const task = (async () => {
      let observed: CachedLocalPythonObservation | undefined
      try {
        observed = await probeLocalPythonObservationOnce(baseEnv, excludeDirs, probeEnv, pathKey, runtimeDir, skipOfficeProbe)
      } catch (_probeErr) {
        // Keep cached observation absent on transient probe failure.
      }
      const isCurrent = ext.localPythonWarmingKey === cacheKey && ext.localPythonWarmingPromise === taskRef.current
      if (isCurrent) {
        ext.localPythonWarmingKey = undefined
        ext.localPythonWarmingPromise = undefined
      }
      if (!isCurrent || observed === undefined) return
      ext.cachedLocalPython = observed
      try {
        notifyObservation()
      } catch (_notifyErr) {
        // Background Python observation notification failure must not surface as an unhandled rejection.
      }
    })()
    taskRef.current = task
    ext.localPythonWarmingPromise = task
    return task
  }

  const getLocalPythonObservation = (
    state: AgentRuntimeState | undefined,
  ): { readonly probe?: LocalPythonProbe; readonly officeReady?: boolean; readonly officeCapabilities?: LocalOfficeCapabilities; readonly externallyManaged?: boolean } => {
    if (state?.mode !== 'local-first') return {}
    const runtimeDir = state.effectivePrimaryRuntime
    const baseEnv = ext.lastHostBaseEnv ?? process.env
    const pathKey = readPathEnv(baseEnv)
    if (ext.cachedLocalPython?.pathKey === pathKey && ext.cachedLocalPython.runtimeDir === runtimeDir) {
      return {
        probe: ext.cachedLocalPython.probe,
        ...(ext.cachedLocalPython.officeReady !== undefined ? { officeReady: ext.cachedLocalPython.officeReady } : {}),
        ...(ext.cachedLocalPython.officeCapabilities !== undefined ? { officeCapabilities: ext.cachedLocalPython.officeCapabilities } : {}),
        ...(ext.cachedLocalPython.externallyManaged === true ? { externallyManaged: true } : {}),
      }
    }
    warmLocalPythonObservation(state)
    return {}
  }

  const normalizeDiagnosticsOptions = (raw: unknown): { privacyLevel: DiagnosticsPrivacyLevel; includeProbes: boolean } => {
    const obj = (raw !== null && typeof raw === 'object' ? raw : {}) as DiagnosticsRequestOptions
    const requestedLevel = obj.privacyLevel === 'enterprise-it' ? 'enterprise-it' : 'anonymous'
    const privacyLevel: DiagnosticsPrivacyLevel = ent().active() ? requestedLevel : 'anonymous'
    const includeProbes = obj.includeProbes !== false
    return { privacyLevel, includeProbes }
  }

  const diagnosticsCollectInFlight = new Map<string, ReturnType<typeof collectDiagnostics>>()
  let diagnosticsExportInFlight: Promise<DiagnosticsExportResult> | undefined

  const collectDesktopDiagnostics = async (rawOptions?: unknown) => {
    const opts = normalizeDiagnosticsOptions(rawOptions)
    const key = `${opts.privacyLevel}:${String(opts.includeProbes)}`
    const existing = diagnosticsCollectInFlight.get(key)
    if (existing !== undefined) return await existing

    const task = (async () => {
      flushRendererErrorSuppressed()
      const settings = settingsStore.loadSettings()
      const status = buildStatusSnapshot()
      const hostState = deps.getHostState() ?? {}
      const updateState = getUpdater().getState()
      const entActive = ent().active()
      const entDiag = entActive ? ent().diagnostics() : null
      const enterpriseSource = ent().source
      const enterpriseServerOrigin = enterpriseSource.kind === 'server'
        ? enterpriseSource.enrollment.server
        : undefined
      const knownUserStrings: string[] = []
      if (typeof entDiag?.user === 'string' && entDiag.user.trim() !== '') knownUserStrings.push(entDiag.user)
      const entStatusObj = ent().status()
      if (typeof entStatusObj.user === 'string' && entStatusObj.user.trim() !== '') knownUserStrings.push(entStatusObj.user)

      const probeTargets: ConnectivityProbeTarget[] = []
      if (typeof hostState.url === 'string' && hostState.url !== '') {
        probeTargets.push({
          target: 'local-host',
          url: hostState.url.replace(/[?#].*$/u, ''),
          method: 'HEAD',
          acceptAuthStatus: true,
        })
      }
      if (entActive && enterpriseServerOrigin !== undefined) {
        const healthUrl = tryBuildProbeUrl('/healthz', enterpriseServerOrigin)
        const fallbackUrl = tryBuildProbeUrl(API.discovery, enterpriseServerOrigin)
        if (healthUrl !== undefined && fallbackUrl !== undefined) {
          probeTargets.push({
            target: 'enterprise-server',
            url: healthUrl,
            fallbackUrl,
            method: 'GET',
          })
        }
      }
      const managedUpdates = ent().managedUpdates()
      const managedPlugins = ent().managedPlugins()
      const registryMode = normalizePluginRegistryMode(settings.pluginRegistryMode)
      const managedProbeUrls = resolveDesktopManagedProbeUrls({
        enterpriseActive: entActive,
        enterpriseMode: entStatusObj.mode,
        managedUpdateFeedUrl: managedUpdates?.feedUrl,
        managedPluginRegistry: managedPlugins?.registry,
        managedPluginFallbackRegistries: managedPlugins?.fallbackRegistries,
        personalRegistryMode: registryMode,
        personalRegistryUrl: settings.pluginRegistryUrl,
      })
      if (managedProbeUrls.updateFeedUrl !== undefined) {
        probeTargets.push({ target: 'update-feed', url: managedProbeUrls.updateFeedUrl, method: 'HEAD' })
      }
      if (managedProbeUrls.pluginRegistryUrl !== undefined) {
        probeTargets.push({ target: 'plugin-registry', url: managedProbeUrls.pluginRegistryUrl, method: 'HEAD' })
      }

      const activeCa = ent().activeEnterpriseCa()
      let crashLogsDir: string | undefined
      let pluginOperationsDir: string | undefined
      try { crashLogsDir = app.getPath('logs') } catch { crashLogsDir = undefined }
      try { pluginOperationsDir = join(app.getPath('userData'), 'plugin-operations') } catch { pluginOperationsDir = undefined }

      const permissions: Record<string, string> | null = process.platform === 'darwin'
        ? { platform: 'darwin', folderAccessHintDismissedCount: String((settings.macFolderAccessHintDismissed ?? []).length) }
        : null

      return await collectDiagnostics({
        privacyLevel: opts.privacyLevel,
        includeProbes: opts.includeProbes,
        desktopVersion,
        dshVersion: ext.activeBundledDshVersion,
        electronVersion: process.versions.electron,
        chromeVersion: process.versions.chrome,
        packaged: app.isPackaged,
        locale: app.getLocale() || 'en',
        mode: entActive ? 'enterprise' : 'personal',
        clientHome,
        dshHome: ext.activeDshHome ?? computeEffectiveDshHome(),
        dshHomeOverridden: readDshEnvOverride() !== undefined,
        managedDir: (!app.isPackaged ? process.env.DSH_DESKTOP_MANAGED_DIR?.trim() : undefined) || systemManagedDir(),
        enterpriseServerOrigin,
        knownUserStrings,
        hostPid: hostState.pid,
        hostUrl: hostState.url,
        enterpriseDiagnostics: entDiag,
        agentRuntime: (status.agentRuntime && typeof status.agentRuntime === 'object') ? status.agentRuntime as Record<string, unknown> : null,
        permissions,
        network: {
          proxyMode: normalizeDesktopProxyMode(settings.networkProxyMode),
          proxyUrl: settings.networkProxyUrl,
          resolvedSystemProxy: ext.resolvedSystemProxy,
          proxyRestartRequired: Boolean(status.networkProxyRestartRequired),
          pluginRegistryMode: registryMode,
          pluginRegistryUrl: settings.pluginRegistryUrl,
          pluginRegistryRestartRequired: Boolean(status.pluginRegistryRestartRequired),
          tlsCaConfigured: activeCa !== undefined,
          tlsCaSource: activeCa?.source,
        },
        updater: {
          phase: updateState.phase,
          availableVersion: updateState.info?.availableVersion,
          failure: updateState.failure,
          error: updateState.error ?? undefined,
          mandatory: updateState.mandatory,
        },
        probeTargets,
        fetchImpl: electronOmitCredsFetch,
        resolveProxy: async (url) => {
          try {
            return await session.defaultSession.resolveProxy(url)
          } catch {
            return undefined
          }
        },
        getAppMetrics: () => {
          try {
            return app.getAppMetrics().map(metric => ({
              type: metric.type,
              pid: metric.pid,
              workingSetKb: metric.memory?.workingSetSize,
              privateKb: metric.memory?.privateBytes,
              cpuPercent: metric.cpu?.percentCPUUsage,
              creationTimeMs: metric.creationTime,
            }))
          } catch {
            return []
          }
        },
        crashLogsDir,
        pluginOperationsDir,
        recorder: diagnosticsRecorder,
      })
    })().finally(() => {
      if (diagnosticsCollectInFlight.get(key) === task) {
        diagnosticsCollectInFlight.delete(key)
      }
    })

    diagnosticsCollectInFlight.set(key, task)
    return await task
  }

  const copyDiagnosticsSummary = async (rawOptions?: unknown): Promise<DiagnosticsCopyResult> => {
    try {
      const bundle = await collectDesktopDiagnostics(rawOptions)
      clipboard.writeText(bundle.summaryMarkdown)
      return {
        ok: true,
        text: bundle.summaryMarkdown,
        privacyLevel: bundle.snapshot.privacyLevel,
        redactionCount: bundle.snapshot.redaction.totalRedactions,
        probeSummary: bundle.probeSummary,
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const exportEnterpriseDiagnostics = async (rawOptions?: unknown): Promise<DiagnosticsExportResult> => {
    if (diagnosticsExportInFlight !== undefined) {
      return {
        ok: false,
        error: isChineseLocale()
          ? '已有诊断包导出正在进行，请完成后重试'
          : 'A diagnostics export is already in progress; try again after it finishes',
      }
    }
    const task = (async (): Promise<DiagnosticsExportResult> => {
      try {
        const bundle = await collectDesktopDiagnostics(rawOptions)
        const zipBuffer = buildDiagnosticsZipBundle(bundle)
        const stamp = new Date().toISOString().replaceAll(/[:.]/gu, '-')
        const activeShellWin = deps.getShellWindow()
        const saveTarget = (activeShellWin && !activeShellWin.isDestroyed() ? activeShellWin : deps.getMainWindow())
        const dialogOptions: Electron.SaveDialogOptions = {
          defaultPath: `dsmatrix-diagnostics-${stamp}.zip`,
          filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
        }
        const { canceled, filePath } = saveTarget && !saveTarget.isDestroyed()
          ? await dialog.showSaveDialog(saveTarget, dialogOptions)
          : await dialog.showSaveDialog(dialogOptions)
        if (canceled || !filePath) return { ok: false, cancelled: true }
        writeAtomicFile(filePath, zipBuffer)
        return {
          ok: true,
          filePath,
          sizeBytes: zipBuffer.byteLength,
          privacyLevel: bundle.snapshot.privacyLevel,
          redactionCount: bundle.snapshot.redaction.totalRedactions,
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })().finally(() => {
      if (diagnosticsExportInFlight === task) {
        diagnosticsExportInFlight = undefined
      }
    })
    diagnosticsExportInFlight = task
    return await task
  }


  return {
    effectiveRuntimePreferredMode,
    refreshActiveAgentRuntime,
    enterpriseRuntimeSignature,
    syncLiveEnterpriseAgentRuntime,
    warmLocalPythonObservation,
    getLocalPythonObservation,
    buildStatusSnapshot,
    buildAboutInfo,
    collectDesktopDiagnostics,
    copyDiagnosticsSummary,
    exportEnterpriseDiagnostics,
  }
}
