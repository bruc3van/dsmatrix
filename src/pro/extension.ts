import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import {
  BrowserWindow,
  app,
  dialog,
  powerMonitor,
  safeStorage,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron'
import { isValidPluginPackageName, type DeviceAgentRuntimeReport } from '@dsmatrix/protocol'
import { buildDeviceAgentRuntimeReport, type AgentRuntimeState, type CachedLocalPythonObservation } from './agent-runtime/index.ts'
import { PLUGIN_MARKET_BUNDLE } from './bundled-market/index.ts'
import { filterApplicationMenuItems } from './application-menu.ts'
import { createClientSettingsStore, type ClientSettings } from './client-settings.ts'
import { DiagnosticsRecorder } from './diagnostics/index.ts'
import { resolveClientHome, resolveEffectiveDshHome } from './data-home.ts'
import { createEnterpriseController } from './enterprise/controller.ts'
import { systemManagedDir } from './enterprise/managed-source.ts'
import {
  createDesktopPluginPolicyKey,
  serializeDesktopPluginPolicy,
  writeDesktopPluginPolicyFile,
} from './enterprise/plugin-policy-cache.ts'
import { DESKTOP_PROFILE, readManagedRequiredPlugins } from '@dsmatrix/runtime-reconciler'
import type { ActiveEnterpriseCa } from './enterprise/tls-ca.ts'
import { formatFatalErrorForDisplay, isCredentialsDocumentInvalidError } from './fatal-error.ts'
import {
  HostOverlayTracker,
  localSecurityDisableNodeApi,
  syncDesktopPluginsOverlay,
  type DesktopPluginsOverlayInput,
} from './host-overlays.ts'
import { registerProIpcHandlers } from './ipc-handlers.ts'
import { validateSkillSubmissionPayload } from './ipc-validation.ts'
import { legacyTargetHome, type LegacyImportScope } from './migration/legacy-import.ts'
import { applySessionProxy, createDirectLoopbackFetch, parseElectronProxyResult } from './network/index.ts'
import { readPackageVersion, resolveResourceDirs } from './resources.ts'
import {
  FILES_AND_FOLDERS_SETTINGS_URL,
  createMacFolderAccessController,
  type ProtectedFolder,
} from './security/mac-folder-access.ts'
import {
  createShellModalController,
  type ActiveShellEnterpriseState,
  type ShellModalController,
} from './shell-pages/modal-controller.ts'
import { ProTrayAndDockController } from './tray-and-dock.ts'
import type {
  ProAfterApplyReleaseOptions,
  ProBeforeBootOptions,
  ProBeforeBootResult,
  ProBrandingBridgeContext,
  ProExtensionHooks,
  ProHostLaunchBase,
  ProHostLaunchResult,
} from './types.ts'
import { rewriteBrandTitle } from '../workbench-plugin/client/shared/brand-title.ts'
import { toDesktopUpdatePresentation } from './updater/index.ts'
import { createDesktopDiagnostics } from './desktop-diagnostics.ts'
import { createDesktopRunnerBridge } from './desktop-runner-bridge.ts'
import { createElectronNet } from './electron-net.ts'
import { createHostLaunchOps } from './host-launch.ts'
import { createShellDialogs } from './shell-dialogs.ts'
import { createDesktopUpdater } from './updater-bridge.ts'
import { createWindowLifecycle } from './window-lifecycle.ts'

export type {
  ProAfterApplyReleaseOptions,
  ProBeforeBootOptions,
  ProBeforeBootResult,
  ProBrandingBridgeContext,
  ProExtensionHooks,
  ProHostLaunchBase,
  ProHostLaunchResult,
}

const DEFAULT_EMERGENCY_STOP_SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'

function isChineseLocale(): boolean {
  const loc = (app.getLocale() || '').toLowerCase()
  return loc.startsWith('zh')
}

export function createProExtension(): ProExtensionHooks {
  const userHome = homedir()
  const clientHome = resolveClientHome(process.env, userHome)
  const settingsStore = createClientSettingsStore(clientHome, {
    proxySecretCodec: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      seal: (plain) => 'enc:v1:' + safeStorage.encryptString(plain).toString('base64'),
      open: (sealed) => {
        if (!sealed.startsWith('enc:v1:')) throw new Error('unsupported sealed proxy format')
        return safeStorage.decryptString(Buffer.from(sealed.slice(7), 'base64'))
      },
    },
  })
  const trayController = new ProTrayAndDockController()
  const desktopVersion = readPackageVersion()
  const welcomeFetch = createDirectLoopbackFetch()
  const diagnosticsRecorder = new DiagnosticsRecorder({
    logFilePath: join(clientHome, 'logs', 'diagnostics.jsonl'),
  })

  const onUncaughtExceptionMonitor = (error: unknown): void => {
    diagnosticsRecorder.record({
      category: 'error',
      level: 'error',
      code: 'uncaught_exception',
      message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    })
    diagnosticsRecorder.flushSync()
  }
  const onUnhandledRejection = (reason: unknown): void => {
    diagnosticsRecorder.record({
      category: 'error',
      level: 'error',
      code: 'unhandled_rejection',
      message: reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
    })
    void diagnosticsRecorder.flush()
  }
  process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor)
  process.on('unhandledRejection', onUnhandledRejection)


  const shared = {
    activeDshHome: undefined as string | undefined,
    activeRuntimeAnchor: '',
    activeBundledDshVersion: desktopVersion,
    activePrimaryRuntimeDir: '',
    activeHostPrimaryRuntimeDir: undefined as string | undefined,
    activeAgentRuntime: undefined as AgentRuntimeState | undefined,
    activeHostEffectivePython: undefined as 'bundled' | 'local' | 'missing' | undefined,
    activeHostBundledOfficeAvailable: undefined as boolean | undefined,
    activeHostRuntimeReport: undefined as DeviceAgentRuntimeReport | undefined,
    activeHostProxySignature: undefined as string | undefined,
    activeHostRegistrySignature: undefined as string | undefined,
    activeSecuritySessionNonce: undefined as string | undefined,
    nodeModeRestartRequired: false,
    lastEnterpriseRuntimeSig: '',
    agentRuntimeRestartPending: false,
    liveAgentRuntimeSyncChain: Promise.resolve() as Promise<void>,
    lastHostBaseEnv: undefined as NodeJS.ProcessEnv | undefined,
    cachedLocalPython: undefined as CachedLocalPythonObservation | undefined,
    localPythonWarmingKey: undefined as string | undefined,
    localPythonWarmingPromise: undefined as Promise<void> | undefined,
    creatingBootstrapSession: false,
    activeEnterpriseCa: undefined as ActiveEnterpriseCa | undefined,
    resolvedSystemProxy: undefined as string | undefined,
    managedSessions: new Set<Electron.Session>(),
    brandedWindow: undefined as BrowserWindow | undefined,
    splashWindow: undefined as BrowserWindow | undefined,
    creatingInternalWindow: false,
    initialWindowRaised: false,
    mainWindowRaised: false,
    bootKeepAliveActive: false,
    bootKeepAliveReleaseTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    lastActivityNotedAt: 0,
    activeShellError: { message: '' } as { title?: string; message: string; detail?: string },
    activeShellEnterprise: {} as ActiveShellEnterpriseState,
    mandatoryUpdateEnforcing: false,
    enterpriseRetiring: false,
    signingOut: false,
    signOutPrompting: false,
    fatalErrorShowing: false,
    drainingDeepLinks: false,
    pendingDeepLinks: [] as string[],
  }

  let lastAutoCheckAttemptAt = 0
  let bridgeContext: ProBrandingBridgeContext | undefined
  const hostOverlayTracker = new HostOverlayTracker()
  let lastDesktopPluginsOverlayInput: DesktopPluginsOverlayInput | undefined
  let launchedLocalSecurityDisableNodeApi: boolean | undefined
  let openUrlListener: ((event: Electron.Event, url: string) => void) | undefined
  let ipcRegistered = false
  let pendingUpdatePresentation: ((presentation: ReturnType<typeof toDesktopUpdatePresentation>) => void) | undefined
  let shellModals: ShellModalController | undefined
  const policyHmacKey = createDesktopPluginPolicyKey()

  const readDshEnvOverride = (): string | undefined => {
    const resolved = resolveEffectiveDshHome({
      clientHome,
      enterpriseActive: enterprise.active(),
      enterpriseDshHome: enterprise.dshHome(),
      env: process.env,
      isPackaged: app.isPackaged,
    })
    return resolved.overridden ? resolved.dshHome : undefined
  }

  const legacyScope = (): LegacyImportScope => enterprise.active() ? 'enterprise' : 'personal'

  const computeEffectiveDshHome = (): string => resolveEffectiveDshHome({
    clientHome,
    enterpriseActive: enterprise.active(),
    enterpriseDshHome: enterprise.dshHome(),
    env: process.env,
    isPackaged: app.isPackaged,
  }).dshHome

  const matchesLegacyTarget = (scope: LegacyImportScope, runtimeHome: string): boolean =>
    relative(join(legacyTargetHome(clientHome, scope), 'dsh'), runtimeHome) === ''

  const quitClient = (): void => {
    if (bridgeContext?.quitWithoutConfirmation !== undefined) {
      bridgeContext.quitWithoutConfirmation()
      return
    }
    app.quit()
  }

  const resolveBrandName = (): string => {
    const appName = enterprise.active() ? enterprise.branding()?.appName : undefined
    return appName?.trim() || 'DSMatrix'
  }

  const applyBrandTitle = (title: string, previousBrandName?: string) => {
    const targetName = resolveBrandName()
    const rewritten = rewriteBrandTitle(title, targetName, previousBrandName)
    return { title: rewritten.title, matched: rewritten.matched, brandName: targetName }
  }

  const applyProxyToAllSessions = async (settings: ClientSettings): Promise<string | undefined> => {
    const mode = settings.networkProxyMode ?? 'system'
    const targets = new Set<Electron.Session>([session.defaultSession, ...shared.managedSessions])
    await Promise.all([...targets].map((sess) => applySessionProxy(sess, mode, settings.networkProxyUrl)))
    if (mode !== 'system') return undefined
    const proxyProbeUrl = enterprise.active()
      ? (enterprise.serverUrl() ?? enterprise.managedUpdates()?.feedUrl ?? enterprise.managedPlugins()?.registry)
      : 'https://registry.npmjs.org'
    if (proxyProbeUrl === undefined) return undefined
    const raw = await session.defaultSession.resolveProxy(proxyProbeUrl).catch(() => '')
    return parseElectronProxyResult(raw)
  }

  const openShellModal = (
    route: 'onboarding' | 'error' | 'enterprise' | 'update',
    options: { readonly replace?: boolean } = {},
  ): Promise<string | null> => modalController.open(route, options)

  const electronNet = createElectronNet({
    clientHome,
    state: shared,
    isChineseLocale,
    loadSettings: () => settingsStore.loadSettings(),
    enterprise: () => enterprise,
    getMainWindow: () => bridgeContext?.getMainWindow(),
    diagnosticsRecorder,
  })
  const {
    showNativePermissionBox,
    secretCodec,
    applyCaEnvToTarget,
    trialEnterpriseCas,
    applyEnterpriseTlsToSession,
    applyEnterpriseTlsToAllSessions,
    electronFetch,
    electronOmitCredsFetch,
    fetchTlsCaViaElectronSession,
    runDshPluginCommand,
  } = electronNet

  const runnerBridge = createDesktopRunnerBridge({
    clientHome,
    state: shared,
    enterprise: () => enterprise,
    loadSettings: () => settingsStore.loadSettings(),
    buildStatusSnapshot: () => buildStatusSnapshot(),
    broadcastStatus: () => { windowLifecycle.broadcastStatus() },
    applyCaEnvToTarget,
    getMainWindow: () => bridgeContext?.getMainWindow(),
  })
  const {
    closeControlBridge,
    ensureControlBridge,
    getActiveControlBridge,
    stopDeviceRunPoller,
    syncDeviceRunPoller,
    unregisterEmergencyStopShortcut,
    triggerEmergencyStop,
    clearEmergencyStopLatchOnReenable,
    syncEmergencyStopShortcut,
  } = runnerBridge

  const stopHostAndRecord = async (reason: string): Promise<void> => {
    if (reason !== 'update') {
      unregisterEmergencyStopShortcut()
      await stopDeviceRunPoller()
      await closeControlBridge()
    }
    if (bridgeContext === undefined) return
    try {
      await bridgeContext.stopHost()
    } finally {
      diagnosticsRecorder.noteHostExit({ code: 0, reason })
    }
  }

  const windowLifecycle = createWindowLifecycle({
    desktopVersion,
    state: shared,
    isChineseLocale,
    resolveBrandName,
    applyBrandTitle,
    loadSettings: () => settingsStore.loadSettings(),
    enterprise: () => enterprise,
    updater: () => updater,
    trayController,
    diagnosticsRecorder,
    quitClient,
    hasBridgeContext: () => bridgeContext !== undefined,
    getMainWindow: () => bridgeContext?.getMainWindow(),
    focusPrimaryWindow: () => { bridgeContext?.focusPrimaryWindow() },
    restartHost: () => bridgeContext ? bridgeContext.restartHost() : Promise.resolve(),
    getShellWindow: () => shellModals?.getWindow(),
    buildStatusSnapshot: () => buildStatusSnapshot(),
    openShellModal,
    openShellConfirmModal: (opts) => shellDialogs.openShellConfirmModal(opts),
    openUpdatePrompt: (manual) => shellDialogs.openUpdatePrompt(manual),
    exportEnterpriseDiagnostics: (rawOptions) => diagnostics.exportEnterpriseDiagnostics(rawOptions),
    confirmAndSignOutOrganisation: (skip) => shellDialogs.confirmAndSignOutOrganisation(skip),
    handleJoinOrganisation: (input) => shellDialogs.handleJoinOrganisation(input),
  })

  const diagnostics = createDesktopDiagnostics({
    clientHome,
    desktopVersion,
    defaultEmergencyStopShortcut: DEFAULT_EMERGENCY_STOP_SHORTCUT,
    state: shared,
    isChineseLocale,
    resolveBrandName,
    legacyScope,
    loadSettings: () => settingsStore.loadSettings(),
    enterprise: () => enterprise,
    updater: () => updater,
    diagnosticsRecorder,
    electronOmitCredsFetch,
    broadcastStatus: () => { windowLifecycle.broadcastStatus() },
    flushRendererErrorSuppressed: () => { windowLifecycle.flushRendererErrorSuppressed() },
    computeEffectiveDshHome,
    isLocalSecurityOverlayRestartRequired: () => {
      if (enterprise.active() || launchedLocalSecurityDisableNodeApi === undefined) return false
      return launchedLocalSecurityDisableNodeApi !== localSecurityDisableNodeApi(clientHome)
    },
    readDshEnvOverride,
    getMainWindow: () => bridgeContext?.getMainWindow(),
    getHostState: () => bridgeContext?.getHostState() ?? {},
    getShellWindow: () => shellModals?.getWindow(),
    isEmergencyStopLatched: () => runnerBridge.isEmergencyStopLatched(),
    getEmergencyStopLastError: () => runnerBridge.getEmergencyStopLastError(),
    isEmergencyStopShortcutRegistered: () => runnerBridge.isEmergencyStopShortcutRegistered(),
  })
  const { buildStatusSnapshot, buildAboutInfo } = diagnostics

  const onSessionCreated = (created: Electron.Session): void => {
    if (shared.creatingBootstrapSession) return
    shared.managedSessions.add(created)
    applyEnterpriseTlsToSession(created)
    const current = settingsStore.loadSettings()
    void applySessionProxy(created, current.networkProxyMode ?? 'system', current.networkProxyUrl).catch(() => undefined)
  }
  app.on('session-created', onSessionCreated)

  const {
    brandTitleGuard,
    keepAliveDuringBoot,
    onMainWindowUserActivity,
    onMainRenderProcessGone,
    onMainConsoleMessage,
    restoreWindowsAfterUpdateFailure,
    acquireBootKeepAlive,
    releaseBootKeepAlive,
    closeBootSplash,
    showBootSplash,
    bringWindowToFront,
    syncEnterprisePreBootControls,
    flushRendererErrorSuppressed,
    syncWindowBranding,
    broadcastStatus,
    focusAndRaisePrimaryWindow,
    sendNavigate,
    relaunchClient,
    syncTray,
    drainPendingDeepLinks,
  } = windowLifecycle

  const enterprise = createEnterpriseController({
    clientHome,
    managedDir: (!app.isPackaged ? process.env.DSH_DESKTOP_MANAGED_DIR?.trim() : undefined) || systemManagedDir(),
    clientVersion: desktopVersion,
    chinese: isChineseLocale,
    policyPluginAvailable: () => resolveResourceDirs().workbenchPluginEntry !== undefined,
    enterpriseHostPluginAvailable: () => resolveResourceDirs().enterpriseHostPluginEntry !== undefined,
    desktopNodeOptions: () => {
      const s = settingsStore.loadSettings()
      return {
        allowRemoteDispatch: s.allowRemoteDispatch === true,
        computerNodeMode: s.computerNodeMode === true,
      }
    },
    beforeWipe: async () => {
      await stopHostAndRecord('wipe')
    },
    secrets: () => secretCodec(),
    openBrowser: async (url) => {
      await shell.openExternal(url)
    },
    focusApp: () => {
      if (bridgeContext) {
        bridgeContext.focusPrimaryWindow()
        return
      }
      const currentShellWin = shellModals?.getWindow()
      const target = (currentShellWin && !currentShellWin.isDestroyed())
        ? currentShellWin
        : (shared.splashWindow && !shared.splashWindow.isDestroyed())
          ? shared.splashWindow
          : undefined
      if (target) bringWindowToFront(target)
      else if (process.platform === 'darwin') app.focus({ steal: true })
    },
    runPluginCommand: (args, cmdOptions) => runDshPluginCommand(args, cmdOptions?.dshHome ?? shared.activeDshHome ?? enterprise.dshHome()),
    dshVersion: () => shared.activeBundledDshVersion,
    systemIdleSeconds: () => {
      try { return powerMonitor.getSystemIdleTime() } catch { return 0 }
    },
    isSystemLocked: () => {
      try { return powerMonitor.getSystemIdleState(60) === 'locked' } catch { return false }
    },
    agentRuntimeReport: () => {
      if (shared.agentRuntimeRestartPending && shared.activeHostRuntimeReport !== undefined) return shared.activeHostRuntimeReport
      if (!shared.activeAgentRuntime) return undefined
      const local = diagnostics.getLocalPythonObservation(shared.activeAgentRuntime)
      return buildDeviceAgentRuntimeReport(shared.activeAgentRuntime, local.probe, local.officeReady, undefined, undefined, local.officeCapabilities)
    },
    fetchImpl: electronFetch,
    fetchTlsCaUntrusted: fetchTlsCaViaElectronSession,
    onTlsCaChanged: (next) => {
      shared.activeEnterpriseCa = next
      applyEnterpriseTlsToAllSessions()
    },
    withTrialTlsCa: async (trial, fn) => {
      const token = Symbol('trial-enterprise-ca')
      trialEnterpriseCas.set(token, trial)
      applyEnterpriseTlsToAllSessions()
      try {
        return await fn()
      } finally {
        trialEnterpriseCas.delete(token)
        applyEnterpriseTlsToAllSessions()
      }
    },
    onStatusChanged: () => {
      diagnostics.refreshActiveAgentRuntime(settingsStore.loadSettings())
      syncPolicySnapshot()
      broadcastStatus()
      diagnostics.syncLiveEnterpriseAgentRuntime()
      const managedUpdate = enterprise.managedUpdates()
      if (managedUpdate !== undefined && (managedUpdate.force === true || managedUpdate.minVersion !== undefined)) {
        void shellDialogs.checkAndEnforceMandatoryUpdate()
      }
    },
    onSyncRecord: (record) => {
      diagnosticsRecorder.recordSync(record)
    },
    log: (line) => {
      console.info(line)
      diagnosticsRecorder.record({
        category: 'sync',
        level: /fail|error|invalid|denied/iu.test(line) ? 'warn' : 'info',
        code: 'enterprise_log',
        message: line,
      })
    },
  })

  const onPowerLockScreen = (): void => { enterprise.setScreenLocked(true) }
  const onPowerUnlockScreen = (): void => { enterprise.setScreenLocked(false) }
  const onPowerSuspend = (): void => { enterprise.setSuspended(true) }
  const onPowerResume = (): void => {
    enterprise.setSuspended(false)
    enterprise.noteUserActivity()
    if (enterprise.active()) {
      void enterprise.checkNow().catch(() => undefined)
    }
  }
  powerMonitor.on('lock-screen', onPowerLockScreen)
  powerMonitor.on('unlock-screen', onPowerUnlockScreen)
  powerMonitor.on('suspend', onPowerSuspend)
  powerMonitor.on('resume', onPowerResume)

  const policyFilePath = join(clientHome, 'desktop-plugin-policy.json')
  const syncPolicySnapshot = (): string => {
    const settings = settingsStore.loadSettings()
    const forceCuaApprovalRequired = settings.allowRemoteDispatch === true && settings.computerNodeMode !== true
    const policy = serializeDesktopPluginPolicy(
      enterprise.active() ? enterprise.currentDesiredState() : undefined,
      {
        enterpriseHostAvailable: resolveResourceDirs().enterpriseHostPluginEntry !== undefined,
        forceCuaApprovalRequired,
      },
    )
    return writeDesktopPluginPolicyFile(policyFilePath, policy, policyHmacKey)
  }

  const macFolderAccess = createMacFolderAccessController({
    platform: process.platform,
    home: userHome,
    dshHome: () => shared.activeDshHome ?? join(clientHome, 'dsh'),
    managesRuntime: () => true,
    chinese: isChineseLocale,
    dismissed: () => settingsStore.loadSettings().macFolderAccessHintDismissed ?? [],
    dismiss: (folders: readonly ProtectedFolder[]) => {
      const current = settingsStore.loadSettings().macFolderAccessHintDismissed ?? []
      settingsStore.patchSettings({ macFolderAccessHintDismissed: [...new Set([...current, ...folders])] })
    },
    ask: async (msg) => {
      const res = await showNativePermissionBox({
        type: 'warning',
        title: isChineseLocale() ? '文件夹访问权限受限' : 'Folder Access Blocked',
        message: msg.message,
        detail: msg.detail,
        buttons: msg.buttons,
        defaultId: 0,
        cancelId: 1,
        checkboxLabel: msg.checkboxLabel,
      }, bridgeContext?.getMainWindow())
      return { response: res.response, checkboxChecked: res.checkboxChecked }
    },
    openSettings: () => {
      void shell.openExternal(FILES_AND_FOLDERS_SETTINGS_URL)
    },
  })


  const updater = createDesktopUpdater({
    clientHome,
    desktopVersion,
    isChineseLocale,
    loadSettings: () => settingsStore.loadSettings(),
    patchSettings: (patch) => { settingsStore.patchSettings(patch) },
    enterprise: () => enterprise,
    diagnosticsRecorder,
    getBridgeContext: () => bridgeContext,
    getPendingUpdatePresentation: () => pendingUpdatePresentation,
    getShellModals: () => shellModals,
    isMandatoryUpdateEnforcing: () => shared.mandatoryUpdateEnforcing,
    stopHostAndRecord,
    relaunchClient,
    quitClient,
    syncTray,
    enforceMandatoryUpdateModal: () => shellDialogs.enforceMandatoryUpdateModal(),
  })


  const shellDialogs = createShellDialogs({
    clientHome,
    userHome,
    desktopVersion,
    state: shared,
    isChineseLocale,
    resolveBrandName,
    loadSettings: () => settingsStore.loadSettings(),
    patchSettings: (patch, removeKeys) => { settingsStore.patchSettings(patch, removeKeys) },
    hasSettingsFile: () => settingsStore.hasSettingsFile(),
    enterprise: () => enterprise,
    updater,
    diagnosticsRecorder,
    electronOmitCredsFetch,
    secretCodec: async () => await secretCodec(),
    showNativePermissionBox,
    applyProxyToAllSessions,
    applyEnterpriseTlsToAllSessions,
    computeEffectiveDshHome,
    legacyScope,
    matchesLegacyTarget,
    refreshActiveAgentRuntime: (settings, primary) => diagnostics.refreshActiveAgentRuntime(settings, primary),
    enterpriseRuntimeSignature: () => diagnostics.enterpriseRuntimeSignature(),
    syncEnterprisePreBootControls,
    showBootSplash,
    closeBootSplash,
    releaseBootKeepAlive,
    bringWindowToFront,
    restoreWindowsAfterUpdateFailure,
    relaunchClient,
    quitClient,
    getMainWindow: () => bridgeContext?.getMainWindow(),
    getShellWindow: () => shellModals?.getWindow(),
    openShellModal,
    stopHostAndRecord,
    acquireBootKeepAlive,
    syncPolicySnapshot,
    syncTray,
    broadcastStatus,
    unregisterEmergencyStopShortcut,
    stopDeviceRunPoller,
  })
  const {
    renderShellRouteHtml,
    disableThirdPartyPluginsSafely,
    openShellConfirmModal,
    enforceMandatoryUpdateModal,
    checkAndEnforceMandatoryUpdate,
    handleEnterpriseRetired,
    openUpdatePrompt,
    handleJoinOrganisation,
    confirmAndSignOutOrganisation,
    runBeforeBoot,
  } = shellDialogs

  const modalController = createShellModalController({
    clientHome,
    preloadImportMetaUrl: import.meta.url,
    enterprise,
    updater,
    isChineseLocale,
    resolveBrandName,
    hasBridgeContext: () => bridgeContext !== undefined,
    getMainWindow: () => bridgeContext?.getMainWindow(),
    acquireBootKeepAlive,
    bringWindowToFront,
    setCreatingInternalWindow: (creating) => { shared.creatingInternalWindow = creating },
    renderShellRouteHtml,
    getActiveShellError: () => shared.activeShellError,
    getActiveShellEnterprise: () => shared.activeShellEnterprise,
    setActiveShellEnterprise: (next) => { shared.activeShellEnterprise = next },
    patchSettings: (patch, removeKeys) => { settingsStore.patchSettings(patch, removeKeys) },
    loadSettings: () => settingsStore.loadSettings(),
    applyProxyToAllSessions,
    setResolvedSystemProxy: (proxy) => { shared.resolvedSystemProxy = proxy },
    handleJoinOrganisation: (serverInput, options) => handleJoinOrganisation(serverInput, options),
    disableThirdPartyPluginsSafely,
    openShellConfirmModal,
    exportEnterpriseDiagnostics: (rawOptions) => diagnostics.exportEnterpriseDiagnostics(rawOptions),
    restoreWindowsAfterUpdateFailure,
    relaunchClient,
    quitClient,
  })
  shellModals = modalController
  windowLifecycle.attachAppListeners()

  const assertProductSender = (event: IpcMainInvokeEvent | IpcMainEvent): void => {
    const win = bridgeContext?.getMainWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('pro: rejected IPC from non-primary sender')
    }
    let parsed: URL
    try {
      parsed = new URL(event.senderFrame.url)
    } catch {
      throw new Error('pro: rejected IPC from unowned origin')
    }
    if (parsed.protocol !== 'dsh-app:' || parsed.hostname !== 'app' || parsed.port !== '') {
      throw new Error('pro: rejected IPC from unowned origin')
    }
  }

  const registerIpcHandlers = (): void => {
    if (ipcRegistered) return
    ipcRegistered = true
    registerProIpcHandlers({
      clientHome,
      userHome,
      enterprise,
      updater,
      diagnosticsRecorder,
      assertProductSender,
      isChineseLocale,
      buildStatusSnapshot,
      broadcastStatus,
      relaunchClient,
      loadSettings: () => settingsStore.loadSettings(),
      patchSettings: (patch, removeKeys) => { settingsStore.patchSettings(patch, removeKeys) },
      applyProxyToAllSessions,
      getResolvedSystemProxy: () => shared.resolvedSystemProxy,
      setResolvedSystemProxy: (proxy) => { shared.resolvedSystemProxy = proxy },
      getActiveHostProxySignature: () => shared.activeHostProxySignature,
      getActiveHostRegistrySignature: () => shared.activeHostRegistrySignature,
      getActiveDshHome: () => shared.activeDshHome,
      computeEffectiveDshHome,
      getLastHostBaseEnv: () => shared.lastHostBaseEnv,
      resolveResourceDirs,
      getActiveRuntimeAnchor: () => shared.activeRuntimeAnchor,
      legacyScope,
      matchesLegacyTarget,
      refreshActiveAgentRuntime: (settings) => diagnostics.refreshActiveAgentRuntime(settings),
      clearLocalPythonCache: () => {
        shared.cachedLocalPython = undefined
        shared.localPythonWarmingKey = undefined
        shared.localPythonWarmingPromise = undefined
      },
      inspectQuit: () => bridgeContext?.setHostUpdateControl.inspectQuit?.() ?? Promise.resolve(undefined),
      openShellConfirmModal,
      getAgentRuntimeRestartPending: () => shared.agentRuntimeRestartPending,
      setAgentRuntimeRestartPending: (pending) => { shared.agentRuntimeRestartPending = pending },
      warmLocalPythonObservation: (state) => diagnostics.warmLocalPythonObservation(state),
      getLocalPythonObservation: (state) => diagnostics.getLocalPythonObservation(state),
      getActiveHostEffectivePython: () => shared.activeHostEffectivePython,
      getActiveHostPrimaryRuntimeDir: () => shared.activeHostPrimaryRuntimeDir,
      getActiveHostBundledOfficeAvailable: () => shared.activeHostBundledOfficeAvailable,
      getActiveSecuritySessionNonce: () => shared.activeSecuritySessionNonce,
      collectDesktopDiagnostics: (rawOptions) => diagnostics.collectDesktopDiagnostics(rawOptions),
      copyDiagnosticsSummary: (rawOptions) => diagnostics.copyDiagnosticsSummary(rawOptions),
      exportEnterpriseDiagnostics: (rawOptions) => diagnostics.exportEnterpriseDiagnostics(rawOptions),
      syncLocalSecurityOverlay: () => {
        if (enterprise.active() || lastDesktopPluginsOverlayInput === undefined) return false
        syncDesktopPluginsOverlay(lastDesktopPluginsOverlayInput)
        return launchedLocalSecurityDisableNodeApi !== undefined
          && launchedLocalSecurityDisableNodeApi !== localSecurityDisableNodeApi(clientHome)
      },
      isLocalSecurityOverlayRestartRequired: () => {
        if (enterprise.active() || launchedLocalSecurityDisableNodeApi === undefined) return false
        return launchedLocalSecurityDisableNodeApi !== localSecurityDisableNodeApi(clientHome)
      },
      restoreWindowsAfterUpdateFailure: () => { restoreWindowsAfterUpdateFailure() },
      handleEnterpriseRetired,
      confirmAndSignOutOrganisation,
      handleJoinOrganisation: (serverInput, options) => handleJoinOrganisation(serverInput, options),
      isValidPluginPackageName,
      validateSkillSubmissionPayload,
      onWebUiLoaded: () => macFolderAccess.onWebUiLoaded(),
      sendNavigate,
      onEmergencyStop: triggerEmergencyStop,
      onReenableRemoteDispatch: clearEmergencyStopLatchOnReenable,
      syncEmergencyStopShortcut,
      reapplyEnterpriseOverlay: () => {
        const changed = enterprise.reapplyLocalFiles().changed
        syncPolicySnapshot()
        if (changed) shared.nodeModeRestartRequired = true
        return changed
      },
      syncDeviceRunPoller,
      showSaveDialog: async (options) => {
        const mainWin = bridgeContext?.getMainWindow()
        return mainWin && !mainWin.isDestroyed()
          ? await dialog.showSaveDialog(mainWin, options)
          : await dialog.showSaveDialog(options)
      },
    })
  }

  const hostLaunch = createHostLaunchOps({
    clientHome,
    userHome,
    policyHmacKey,
    preloadImportMetaUrl: import.meta.url,
    state: shared,
    hostOverlayTracker,
    isChineseLocale,
    loadSettings: () => settingsStore.loadSettings(),
    enterprise: () => enterprise,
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
    refreshActiveAgentRuntime: (settings, primary) => diagnostics.refreshActiveAgentRuntime(settings, primary),
    applyCaEnvToTarget,
    runDshPluginCommand,
    setLaunchedLocalSecurityDisableNodeApi: (next) => { launchedLocalSecurityDisableNodeApi = next },
    setLastDesktopPluginsOverlayInput: (next) => { lastDesktopPluginsOverlayInput = next },
  })

  return {
    version: desktopVersion,
    currentDshHome: () => shared.activeDshHome,
    brandName: () => resolveBrandName(),
    singleInstance: {
      registerProtocol(focusPrimaryWindow, initialUrls) {
        if (initialUrls) {
          for (const url of initialUrls) {
            if (url.startsWith('dsmatrix://')) shared.pendingDeepLinks.push(url)
          }
        }
        if (app.isPackaged || process.env.DSH_DESKTOP_DEV_APP === '1') {
          app.setAsDefaultProtocolClient('dsmatrix')
        }
        if (openUrlListener !== undefined) {
          app.off('open-url', openUrlListener)
        }
        openUrlListener = (event, url) => {
          event.preventDefault()
          if (url.startsWith('dsmatrix://')) {
            shared.pendingDeepLinks.push(url)
            focusPrimaryWindow()
            void drainPendingDeepLinks()
          }
        }
        app.on('open-url', openUrlListener)
        if (shared.pendingDeepLinks.length > 0 && bridgeContext) {
          focusPrimaryWindow()
          void drainPendingDeepLinks()
        }
      },
      onSecondInstance(argv, _workingDirectory, focusPrimaryWindow) {
        const deepLink = argv?.find((arg) => arg.startsWith('dsmatrix://'))
        if (deepLink) {
          shared.pendingDeepLinks.push(deepLink)
          void drainPendingDeepLinks()
        }
        focusAndRaisePrimaryWindow(focusPrimaryWindow)
      },
    },
    async beforeBoot(options) {
      return await runBeforeBoot(options)
    },
    async afterApplyRelease(options) {
      await hostLaunch.runAfterApplyRelease(options)
    },
    hostLaunchOptions(base) {
      return hostLaunch.buildHostLaunchOptions(base)
    },
    updater: {
      status: () => toDesktopUpdatePresentation(updater.getState()),
      openPrompt: (manual = false) => openUpdatePrompt(manual),
      automaticCheck: () => {
        const policy = enterprise.managedUpdates()
        const isPolicyManaged = policy?.force === true || policy?.minVersion !== undefined
        if (policy?.autoCheck === false && !isPolicyManaged) return
        const state = updater.getState()
        if (state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'installing') return
        if (state.phase === 'downloaded') {
          if (state.mandatory === true) void enforceMandatoryUpdateModal()
          return
        }
        const now = Date.now()
        const AUTO_CHECK_MIN_COOLDOWN_MS = 5 * 60_000
        if (now - lastAutoCheckAttemptAt < AUTO_CHECK_MIN_COOLDOWN_MS) return
        const last = settingsStore.loadSettings().updateLastCheckedAt ?? 0
        if (isPolicyManaged || now - last >= 12 * 3600_000) {
          lastAutoCheckAttemptAt = now
          void checkAndEnforceMandatoryUpdate()
        }
      },
    },
    brandingAndBridge(context) {
      bridgeContext = context
      pendingUpdatePresentation = context.onUpdatePresentation
      const about = buildAboutInfo()
      app.setAboutPanelOptions({
        applicationName: about.productName,
        applicationVersion: desktopVersion,
        version: `DSH v${shared.activeBundledDshVersion}`,
        copyright: about.copyright,
        iconPath: context.appIconPath,
      })
      registerIpcHandlers()
      syncEmergencyStopShortcut()
      syncWindowBranding()
      syncTray()

      if (shared.pendingDeepLinks.length > 0) {
        void drainPendingDeepLinks()
      }

      shellDialogs.checkPendingStuckWindowsUpdate()

      return {
        handleShellRequest: (request) => shellDialogs.handleShellRequest(request),
        syncWindowBranding,
        hasActiveTray: () => trayController.hasActiveTray(),
      }
    },
    aboutInfo() {
      const { productName, detail } = buildAboutInfo()
      return { productName, detail }
    },
    filterApplicationMenu(items, cliCommandLabel) {
      return filterApplicationMenuItems(items, {
        enterpriseActive: enterprise.active(),
        cliCommandLabel,
      })
    },
    recoveryArgs() {
      if (!enterprise.active()) return []
      const dshHome = shared.activeDshHome ?? enterprise.dshHome()
      const cached = enterprise.currentDesiredState()
      const managedBundles = [
        ...new Set([
          ...readManagedRequiredPlugins(dshHome, DESKTOP_PROFILE),
          ...(cached?.plugins?.required?.map((plugin) => plugin.name) ?? []),
          ...((cached?.plugins?.indexes?.length ?? 0) > 0 ? [PLUGIN_MARKET_BUNDLE] : []),
        ]),
      ]
      return [
        managedBundles,
        async () => {
          enterprise.reapplyLocalFiles()
          syncPolicySnapshot()
        },
      ]
    },
    welcomeFetch,
    onFatalError(error, source) {
      if (source !== 'host' && source !== 'web-boot' && source !== 'backend' && source !== 'main') return false
      if (isCredentialsDocumentInvalidError(error)) {
        closeBootSplash()
        if (!shared.initialWindowRaised) releaseBootKeepAlive()
        const message = error instanceof Error ? error.message : String(error)
        diagnosticsRecorder.record({
          category: 'error',
          level: 'error',
          code: 'fatal_credentials_document',
          message,
        })
        diagnosticsRecorder.flushSync()
        return false
      }
      if (shared.fatalErrorShowing) return true
      shared.fatalErrorShowing = true
      closeBootSplash()
      const formatted = formatFatalErrorForDisplay(error, source, isChineseLocale())
      if (source === 'host') {
        const errObj = (error !== null && typeof error === 'object' ? error : {}) as { code?: unknown; signal?: unknown }
        diagnosticsRecorder.noteHostExit({
          ...(typeof errObj.code === 'number' || errObj.code === null ? { code: errObj.code } : {}),
          ...(typeof errObj.signal === 'string' || errObj.signal === null ? { signal: errObj.signal } : {}),
          reason: source,
        })
      }
      diagnosticsRecorder.record({
        category: 'error',
        level: 'error',
        code: `fatal_${source}`,
        message: formatted.logSummary,
      })
      shared.activeShellError = { message: formatted.message, detail: formatted.detail }
      void openShellModal('error', { replace: true }).then(async (choice) => {
        if (choice === 'reset-proxy' || choice === 'disable-plugins' || choice === 'personal' || choice === 'replaced') {
          return
        }
        if (choice === 'quit' || !shared.mainWindowRaised) {
          await stopHostAndRecord(choice === 'quit' ? 'fatal_quit' : 'fatal_dismissed').catch(() => undefined)
          releaseBootKeepAlive(true)
          quitClient()
        }
      }).finally(() => {
        shared.fatalErrorShowing = false
        if (!shared.initialWindowRaised) releaseBootKeepAlive()
      })
      return true
    },
    dispose() {
      closeBootSplash()
      if (shared.bootKeepAliveReleaseTimer !== undefined) {
        clearTimeout(shared.bootKeepAliveReleaseTimer)
        shared.bootKeepAliveReleaseTimer = undefined
      }
      shared.bootKeepAliveActive = false
      app.off('window-all-closed', keepAliveDuringBoot)
      windowLifecycle.disposeAppListeners()
      app.off('session-created', onSessionCreated)
      if (openUrlListener !== undefined) {
        app.off('open-url', openUrlListener)
        openUrlListener = undefined
      }
      powerMonitor.off('lock-screen', onPowerLockScreen)
      powerMonitor.off('unlock-screen', onPowerUnlockScreen)
      powerMonitor.off('suspend', onPowerSuspend)
      powerMonitor.off('resume', onPowerResume)
      shared.managedSessions.clear()
      shellModals?.dispose()
      shellModals = undefined
      brandTitleGuard.disposeAll()
      shared.brandedWindow?.off('focus', onMainWindowUserActivity)
      if (shared.brandedWindow && !shared.brandedWindow.isDestroyed()) {
        shared.brandedWindow.webContents.off('before-input-event', onMainWindowUserActivity)
        shared.brandedWindow.webContents.off('render-process-gone', onMainRenderProcessGone)
        shared.brandedWindow.webContents.off('console-message', onMainConsoleMessage)
      }
      shared.brandedWindow = undefined
      process.off('uncaughtExceptionMonitor', onUncaughtExceptionMonitor)
      process.off('unhandledRejection', onUnhandledRejection)
      flushRendererErrorSuppressed()
      diagnosticsRecorder.dispose()
      unregisterEmergencyStopShortcut()
      void stopDeviceRunPoller()
      void closeControlBridge()
      enterprise.stop()
      macFolderAccess.dispose()
      trayController.dispose()
      pendingUpdatePresentation = undefined
      bridgeContext = undefined
    },
  }
}
