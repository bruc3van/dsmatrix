import { randomBytes } from 'node:crypto'
import { app } from 'electron'
import { CONTROL_BRIDGE_SOCKET_ENV, CONTROL_BRIDGE_TOKEN_ENV, type DeviceAgentRuntimeReport } from '@dsmatrix/protocol'
import { SECURITY_SESSION_NONCE_ENV } from '../workbench-plugin/host/security/session-allowances.ts'
import type { UserControlBridgeHandle } from '@dsmatrix/runner/user-control-bridge'
import { DESKTOP_PROFILE, profileDir as resolveProfileDir } from '@dsmatrix/runtime-reconciler'
import {
  buildAgentRuntimeLaunchEnv,
  buildDeviceAgentRuntimeReport,
  hasBundledOfficeLibraries,
  probeLocalOfficeDetails,
  readPathEnv,
  removePathEntries,
  resolvePythonBinDirs,
  summarizeOfficeLibraries,
  syncAgentRuntimeOverlayPatch,
  type AgentRuntimeState,
  type CachedLocalPythonObservation,
} from './agent-runtime/index.ts'
import { seatBundledMarketForDesktop } from './bundled-market/index.ts'
import type { ClientSettings } from './client-settings.ts'
import type { DiagnosticsRecorder } from './diagnostics/index.ts'
import type { EnterpriseController, Readiness } from './enterprise/controller.ts'
import { DESKTOP_PLUGIN_POLICY_ENV, DESKTOP_PLUGIN_POLICY_KEY_ENV } from './enterprise/plugin-policy-cache.ts'
import { createHostOutputRedactor } from './host-output-redactor.ts'
import {
  assembleHostOverlays,
  localSecurityDisableNodeApi,
  resolvePluginManagerGuardPath,
  type AssembleHostOverlaysInput,
  type DesktopPluginsOverlayInput,
  type HostOverlayTracker,
} from './host-overlays.ts'
import { legacyTargetHome, readPendingPluginReinstall, type LegacyImportScope } from './migration/legacy-import.ts'
import { prepareLegacyPlugins, reinstallLegacyPlugins, restorePendingLegacyPlugins } from './migration/legacy-plugins.ts'
import { migrateWebProfileToDesktop } from './migration/web-to-desktop.ts'
import {
  buildPluginManagerOverlayConfig,
  ensureLoopbackNoProxyEnv,
  networkProxySignature,
  normalizeDesktopProxyMode,
  normalizePluginRegistryMode,
  pluginRegistrySignature,
  readExistingPluginManagerPatchConfig,
  readUserNpmRegistry,
  runtimeNetworkEnv,
} from './network/index.ts'
import { resolveResourceDirs } from './resources.ts'
import type { ProAfterApplyReleaseOptions, ProHostLaunchBase, ProHostLaunchResult } from './types.ts'

export interface HostLaunchState {
  activeDshHome: string | undefined
  activeBundledDshVersion: string
  activeRuntimeAnchor: string
  activePrimaryRuntimeDir: string
  activeHostPrimaryRuntimeDir: string | undefined
  activeAgentRuntime: AgentRuntimeState | undefined
  activeHostEffectivePython: 'bundled' | 'local' | 'missing' | undefined
  activeHostBundledOfficeAvailable: boolean | undefined
  activeHostRuntimeReport: DeviceAgentRuntimeReport | undefined
  activeHostProxySignature: string | undefined
  activeHostRegistrySignature: string | undefined
  activeSecuritySessionNonce: string | undefined
  nodeModeRestartRequired: boolean
  agentRuntimeRestartPending: boolean
  lastHostBaseEnv: NodeJS.ProcessEnv | undefined
  cachedLocalPython: CachedLocalPythonObservation | undefined
  resolvedSystemProxy: string | undefined
}

export interface HostLaunchDeps {
  readonly clientHome: string
  readonly userHome: string
  readonly policyHmacKey: string
  readonly preloadImportMetaUrl: string
  readonly state: HostLaunchState
  readonly hostOverlayTracker: HostOverlayTracker
  readonly isChineseLocale: () => boolean
  readonly loadSettings: () => ClientSettings
  readonly enterprise: () => EnterpriseController
  readonly diagnosticsRecorder: DiagnosticsRecorder
  readonly legacyScope: () => LegacyImportScope
  readonly matchesLegacyTarget: (scope: LegacyImportScope, runtimeHome: string) => boolean
  readonly computeEffectiveDshHome: () => string
  readonly showBootSplash: (statusText?: string) => void
  readonly broadcastStatus: () => void
  readonly syncPolicySnapshot: () => string
  readonly ensureControlBridge: () => Promise<void>
  readonly getActiveControlBridge: () => UserControlBridgeHandle | undefined
  readonly syncDeviceRunPoller: () => void
  readonly handleEnterpriseRetired: (readiness: Readiness) => Promise<void>
  readonly checkAndEnforceMandatoryUpdate: () => Promise<void>
  readonly refreshActiveAgentRuntime: (settings: ClientSettings, bundledPrimaryRuntime?: string) => AgentRuntimeState | undefined
  readonly applyCaEnvToTarget: (env: NodeJS.ProcessEnv) => void
  readonly runDshPluginCommand: (args: string[], targetHome: string, extraEnv?: Record<string, string | undefined>) => Promise<{ ok: boolean; output: string }>
  readonly setLaunchedLocalSecurityDisableNodeApi: (next: boolean | undefined) => void
  readonly setLastDesktopPluginsOverlayInput: (next: DesktopPluginsOverlayInput | undefined) => void
}

export function createHostLaunchOps(deps: HostLaunchDeps) {
  const {
    clientHome,
    userHome,
    policyHmacKey,
    preloadImportMetaUrl,
    state: shared,
    hostOverlayTracker,
    isChineseLocale,
    loadSettings,
    diagnosticsRecorder,
    legacyScope,
    matchesLegacyTarget,
    computeEffectiveDshHome,
    showBootSplash,
    broadcastStatus,
    syncPolicySnapshot,
    ensureControlBridge,
    getActiveControlBridge,
    syncDeviceRunPoller,
    handleEnterpriseRetired,
    checkAndEnforceMandatoryUpdate,
    refreshActiveAgentRuntime,
    applyCaEnvToTarget,
    runDshPluginCommand,
    setLaunchedLocalSecurityDisableNodeApi,
    setLastDesktopPluginsOverlayInput,
  } = deps
  const ent = (): EnterpriseController => deps.enterprise()

  async function runAfterApplyRelease(options: ProAfterApplyReleaseOptions): Promise<void> {
    shared.activeDshHome = options.dshHome
    shared.activeBundledDshVersion = options.bundledDshVersion
    shared.activeRuntimeAnchor = options.runtimeAnchor
    const settings = loadSettings()

    const webMigrationResult = migrateWebProfileToDesktop({
      dshHome: options.dshHome,
      mode: ent().active() ? 'enterprise' : 'personal-isolated',
    })
    if (
      webMigrationResult.reason === 'invalid-desktop-package-json'
      || webMigrationResult.reason === 'invalid-web-package-json'
    ) {
      console.warn(`[pro] skipped web-to-desktop migration (${webMigrationResult.reason}):`, webMigrationResult.error ?? 'invalid JSON')
    }

    const scope = legacyScope()
    const root = legacyTargetHome(clientHome, scope)
    const pending = matchesLegacyTarget(scope, options.dshHome) && readPendingPluginReinstall(root).length > 0
    let prepared = false
    if (pending) {
      try {
        prepared = prepareLegacyPlugins(root)
      } catch (error) {
        console.warn('[legacy-import] failed to prepare legacy plugins; deferring reinstall:', error)
      }
    }
    const managed = scope === 'enterprise'
    const ready = !managed || await ent().afterRuntimeReady().then(
      () => true,
      () => {
        console.warn('[legacy-import] enterprise runtime preparation failed; legacy plugin reinstall deferred until next launch')
        return false
      },
    )
    const state = managed ? ent().currentDesiredState() : null
    if (prepared && ready && state !== undefined) {
      showBootSplash(isChineseLocale() ? '正在重新安装插件…' : 'Reinstalling plugins…')
      const profileDir = resolveProfileDir(options.dshHome, DESKTOP_PROFILE)
      const overlay = buildPluginManagerOverlayConfig({
        enterpriseActive: managed,
        chinese: isChineseLocale(),
        registryMode: settings.pluginRegistryMode ?? 'auto',
        registryUrl: settings.pluginRegistryUrl,
        userNpmRegistry: readUserNpmRegistry(userHome, profileDir, process.env),
      })
      const fallback = overlay?.['fallbackRegistries']
      const defaults = [overlay?.['registry'], ...(Array.isArray(fallback) ? fallback : [])]
        .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      try {
        await reinstallLegacyPlugins(root, state, defaults, runDshPluginCommand)
      } catch (error) {
        console.warn('[legacy-import] legacy plugin reinstall failed; restoring declarations:', error)
        try {
          restorePendingLegacyPlugins(root)
        } catch (restoreError) {
          console.warn('[legacy-import] failed to restore pending legacy plugin declarations:', restoreError)
        }
      }
      broadcastStatus()
    } else if (prepared) {
      try {
        restorePendingLegacyPlugins(root)
      } catch (error) {
        console.warn('[legacy-import] failed to restore pending legacy plugin declarations:', error)
      }
      console.warn('[legacy-import] legacy plugin reinstall deferred until next launch; declarations restored')
      broadcastStatus()
    }

    if (managed) {
      syncPolicySnapshot()
      await ensureControlBridge().catch((err: unknown) => {
        console.warn('[pro] failed to start local user control bridge:', err)
      })
      syncDeviceRunPoller()
      ent().startPolling((readiness) => {
        void handleEnterpriseRetired(readiness)
      })
      const managedUpdate = ent().managedUpdates()
      if (managedUpdate !== undefined && (managedUpdate.force === true || managedUpdate.minVersion !== undefined)) {
        void checkAndEnforceMandatoryUpdate()
      }
      return
    }

    const { bundledMarketDir } = resolveResourceDirs()
    seatBundledMarketForDesktop({
      dshHome: options.dshHome,
      profileName: 'desktop',
      pluginDir: bundledMarketDir,
      runtimeAnchor: options.runtimeAnchor,
      disabled: settings.bundledMarketDisabled === true,
    })
  }

  function buildHostLaunchOptions(base: ProHostLaunchBase): ProHostLaunchResult {
    diagnosticsRecorder.markMilestone('host_launch_options')
    diagnosticsRecorder.noteHostSpawn()
    const settings = loadSettings()
    const dshHome = shared.activeDshHome ?? computeEffectiveDshHome()
    const profileDir = resolveProfileDir(dshHome, DESKTOP_PROFILE)
    const networkConfig = buildPluginManagerOverlayConfig({
      enterpriseActive: ent().active(),
      chinese: isChineseLocale(),
      registryMode: settings.pluginRegistryMode ?? 'auto',
      registryUrl: settings.pluginRegistryUrl,
      userNpmRegistry: readUserNpmRegistry(userHome, profileDir, base.environment),
      existingConfig: readExistingPluginManagerPatchConfig(profileDir, dshHome),
    })

    const { workbenchPluginEntry, knowledgePluginEntry, enterpriseHostPluginEntry, bundledOverlayFile } = resolveResourceDirs()
    const policySnapshotPath = ent().active() ? syncPolicySnapshot() : undefined
    shared.lastHostBaseEnv = { ...base.environment }
    const runtimeDir = shared.activePrimaryRuntimeDir || base.primaryRuntime
    if (runtimeDir) {
      refreshActiveAgentRuntime(settings, runtimeDir)
    }
    const baseEnv: NodeJS.ProcessEnv = {
      ...base.environment,
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: '1',
    }
    const pluginGuardPath = resolvePluginManagerGuardPath(preloadImportMetaUrl, process.resourcesPath, app.isPackaged)
    if (pluginGuardPath !== undefined) {
      baseEnv['DSH_PRO_PLUGIN_MANAGER_GUARD'] = pluginGuardPath
    } else {
      Reflect.deleteProperty(baseEnv, 'DSH_PRO_PLUGIN_MANAGER_GUARD')
    }
    const networkOverlay = runtimeNetworkEnv({
      proxyMode: settings.networkProxyMode ?? 'system',
      proxyUrl: settings.networkProxyUrl,
      systemProxy: shared.resolvedSystemProxy,
      baseEnv,
    })
    const env: NodeJS.ProcessEnv = { ...baseEnv }
    for (const [key, value] of Object.entries(networkOverlay)) {
      if (value === undefined || value === null) Reflect.deleteProperty(env, key)
      else env[key] = String(value)
    }
    if ((settings.networkProxyMode ?? 'system') !== 'direct') {
      ensureLoopbackNoProxyEnv(env)
    }
    applyCaEnvToTarget(env)
    if (policySnapshotPath !== undefined) {
      env[DESKTOP_PLUGIN_POLICY_ENV] = policySnapshotPath
      env[DESKTOP_PLUGIN_POLICY_KEY_ENV] = policyHmacKey
    } else {
      Reflect.deleteProperty(env, DESKTOP_PLUGIN_POLICY_ENV)
      Reflect.deleteProperty(env, DESKTOP_PLUGIN_POLICY_KEY_ENV)
    }
    const activeControlBridge = getActiveControlBridge()
    if (ent().active() && activeControlBridge !== undefined) {
      env[CONTROL_BRIDGE_SOCKET_ENV] = activeControlBridge.socketEndpoint
      env[CONTROL_BRIDGE_TOKEN_ENV] = activeControlBridge.token
    } else {
      Reflect.deleteProperty(env, CONTROL_BRIDGE_SOCKET_ENV)
      Reflect.deleteProperty(env, CONTROL_BRIDGE_TOKEN_ENV)
    }
    const activeDevId = ent().active() ? ent().currentDeviceId() : undefined
    if (activeDevId !== undefined) {
      env['DSMATRIX_DEVICE_ID'] = activeDevId
    } else {
      Reflect.deleteProperty(env, 'DSMATRIX_DEVICE_ID')
    }
    if (!ent().active()) {
      const nonce = randomBytes(16).toString('hex')
      shared.activeSecuritySessionNonce = nonce
      env[SECURITY_SESSION_NONCE_ENV] = nonce
    } else {
      shared.activeSecuritySessionNonce = undefined
      Reflect.deleteProperty(env, SECURITY_SESSION_NONCE_ENV)
    }
    let launchEnv = env
    let runtimePatchFile: string | undefined
    if (shared.activeAgentRuntime !== undefined) {
      const pathKeyForLaunch = readPathEnv(env)
      const effectiveDirForLaunch = shared.activeAgentRuntime.effectivePrimaryRuntime
      const cachedProbe = shared.cachedLocalPython !== undefined
        && shared.cachedLocalPython.pathKey === pathKeyForLaunch
        && shared.cachedLocalPython.runtimeDir === effectiveDirForLaunch
        ? shared.cachedLocalPython.probe
        : undefined
      const runtimeEnv = buildAgentRuntimeLaunchEnv({
        state: shared.activeAgentRuntime,
        baseEnv: env,
        ...(cachedProbe !== undefined ? { localPython: cachedProbe } : {}),
      })
      launchEnv = runtimeEnv.env
      const bundledOfficeAvailable = hasBundledOfficeLibraries(shared.activeAgentRuntime)
      shared.activeHostEffectivePython = runtimeEnv.effectivePython
      shared.activeHostBundledOfficeAvailable = bundledOfficeAvailable
      runtimePatchFile = syncAgentRuntimeOverlayPatch(clientHome, runtimeEnv.effectivePython, {
        bundledOfficeAvailable,
      })
      let hostOfficeReady: boolean | undefined
      let hostOfficeCapabilities: CachedLocalPythonObservation['officeCapabilities']
      if (runtimeEnv.localPython !== undefined) {
        const pathKey = readPathEnv(env)
        const effectiveDir = shared.activeAgentRuntime.effectivePrimaryRuntime
        const canReuseOffice = shared.cachedLocalPython !== undefined
          && shared.cachedLocalPython.pathKey === pathKey
          && shared.cachedLocalPython.runtimeDir === effectiveDir
          && shared.cachedLocalPython.probe.kind === 'found'
          && runtimeEnv.localPython.kind === 'found'
          && shared.cachedLocalPython.probe.path === runtimeEnv.localPython.path
        const existingCaps = canReuseOffice ? shared.cachedLocalPython?.officeCapabilities : undefined
        const existingExternallyManaged = canReuseOffice ? shared.cachedLocalPython?.externallyManaged : undefined
        const probeEnv = removePathEntries(env, resolvePythonBinDirs(effectiveDir))
        // Skip synchronous local office probe when bundled runtime already provides all 5 office/data libraries.
        const probedDetails = !bundledOfficeAvailable && existingCaps === undefined && runtimeEnv.localPython.kind === 'found'
          ? probeLocalOfficeDetails(runtimeEnv.localPython.path, probeEnv)
          : undefined
        const officeCapabilities = existingCaps ?? probedDetails?.capabilities
        const externallyManaged = existingExternallyManaged ?? probedDetails?.externallyManaged
        const officeReady = officeCapabilities !== undefined
          ? summarizeOfficeLibraries(officeCapabilities) === 'ready'
          : undefined
        hostOfficeReady = officeReady
        hostOfficeCapabilities = officeCapabilities
        shared.cachedLocalPython = {
          pathKey,
          runtimeDir: effectiveDir,
          probe: runtimeEnv.localPython,
          ...(officeReady !== undefined ? { officeReady } : {}),
          ...(officeCapabilities !== undefined ? { officeCapabilities } : {}),
          ...(externallyManaged === true ? { externallyManaged: true } : {}),
        }
      }
      shared.activeHostRuntimeReport = buildDeviceAgentRuntimeReport(
        shared.activeAgentRuntime,
        runtimeEnv.localPython,
        hostOfficeReady,
        undefined,
        undefined,
        hostOfficeCapabilities,
      )
    } else {
      shared.activeHostEffectivePython = undefined
      shared.activeHostBundledOfficeAvailable = undefined
      shared.activeHostRuntimeReport = undefined
      syncAgentRuntimeOverlayPatch(clientHome, 'missing')
    }
    const overlayInput: AssembleHostOverlaysInput = {
      clientHome,
      dshHome,
      profileDir,
      enterpriseActive: ent().active(),
      requiredPluginNames: (ent().currentDesiredState()?.plugins?.required ?? [])
        .filter(p => p.policy !== 'manual')
        .map(p => p.name),
      lockedOverlayPath: ent().lockedOverlayPath(),
      bundledOverlayFile,
      workbenchPluginEntry,
      knowledgePluginEntry,
      enterpriseHostPluginEntry,
      networkConfig,
      basePatchFiles: base.patchFiles,
      runtimePatchFile,
    }
    setLaunchedLocalSecurityDisableNodeApi(ent().active() ? undefined : localSecurityDisableNodeApi(clientHome))
    const overlays = assembleHostOverlays(overlayInput)
    setLastDesktopPluginsOverlayInput({
      clientHome: overlayInput.clientHome,
      dshHome: overlayInput.dshHome,
      profileDir: overlayInput.profileDir,
      enterpriseActive: overlayInput.enterpriseActive,
      requiredPluginNames: overlayInput.requiredPluginNames,
      workbenchPluginEntry: overlayInput.workbenchPluginEntry,
      knowledgePluginEntry: overlayInput.knowledgePluginEntry,
      enterpriseHostPluginEntry: overlayInput.enterpriseHostPluginEntry,
    })
    hostOverlayTracker.recordLaunched(overlays.contentHash)
    const primaryRuntime = shared.activeAgentRuntime?.effectivePrimaryRuntime ?? base.primaryRuntime
    shared.activeHostPrimaryRuntimeDir = primaryRuntime
    shared.activeHostProxySignature = networkProxySignature(normalizeDesktopProxyMode(settings.networkProxyMode), settings.networkProxyUrl, shared.resolvedSystemProxy)
    shared.activeHostRegistrySignature = pluginRegistrySignature(normalizePluginRegistryMode(settings.pluginRegistryMode), settings.pluginRegistryUrl)
    shared.agentRuntimeRestartPending = false
    shared.nodeModeRestartRequired = false
    return {
      environment: launchEnv,
      primaryRuntime,
      patchFiles: overlays.patchFiles,
      createOutputRedactor: createHostOutputRedactor,
    }
  }

  return { runAfterApplyRelease, buildHostLaunchOptions }
}
