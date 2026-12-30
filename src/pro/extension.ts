import { execFile } from 'node:child_process'
import { randomBytes, type X509Certificate } from 'node:crypto'
import { existsSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import {
  BrowserWindow,
  Menu,
  app,
  clipboard,
  dialog,
  globalShortcut,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
  webContents,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron'
import { API, CONTROL_BRIDGE_SOCKET_ENV, CONTROL_BRIDGE_TOKEN_ENV, isValidPluginPackageName, type RunnerLeasedRun } from '@dsmatrix/protocol'
import { executeDeviceLeasedRun } from '@dsmatrix/runner/device-executor'
import { startUserControlBridge, type UserControlBridgeHandle } from '@dsmatrix/runner/user-control-bridge'
import { rewriteBrandTitle } from '../workbench-plugin/client/shared/brand-title.ts'
import {
  buildAgentRuntimeDiagnosticsView,
  buildAgentRuntimeLaunchEnv,
  buildDeviceAgentRuntimeReport,
  currentRuntimePlatformKey,
  detectLocalPythonAsync,
  inspectLegacyAgentRuntime,
  installEnterpriseCustomRuntime,
  lookupAgentRuntimePackage,
  probeLocalOfficeCapabilities,
  probeLocalOfficeCapabilitiesAsync,
  readPathEnv,
  removePathEntries,
  resolveEffectiveAgentRuntime,
  resolvePythonBinDirs,
  syncAgentRuntimeOverlayPatch,
  type AgentRuntimeState,
  type LocalOfficeCapabilities,
  type LocalPythonProbe,
} from './agent-runtime/index.ts'
import {
  inspectBundledMarketInstallation,
  PLUGIN_MARKET_BUNDLE,
  seatBundledMarketForDesktop,
} from './bundled-market/index.ts'
import {
  buildEnterprisePreBootMenuTemplate,
  createEnterpriseDevToolsGuard,
  filterApplicationMenuItems,
} from './application-menu.ts'
import { createClientSettingsStore, shouldShowOnboarding, type ClientSettings } from './client-settings.ts'
import {
  DiagnosticsRecorder,
  buildDiagnosticsZipBundle,
  collectDiagnostics,
  type ConnectivityProbeTarget,
  type DiagnosticsCopyResult,
  type DiagnosticsExportResult,
  type DiagnosticsPrivacyLevel,
  type DiagnosticsRequestOptions,
} from './diagnostics/index.ts'
import { resolveClientHome, resolveEffectiveDshHome } from './data-home.ts'
import { createEnterpriseController, type Readiness } from './enterprise/controller.ts'
import { systemManagedDir } from './enterprise/managed-source.ts'
import {
  DESKTOP_PLUGIN_POLICY_ENV,
  DESKTOP_PLUGIN_POLICY_KEY_ENV,
  createDesktopPluginPolicyKey,
  serializeDesktopPluginPolicy,
  writeDesktopPluginPolicyFile,
} from './enterprise/plugin-policy-cache.ts'
import {
  cleanupPendingKnowledgeWipe, DESKTOP_PROFILE, profileDir as resolveProfileDir, readManagedRequiredPlugins,
} from '@dsmatrix/runtime-reconciler'
import {
  buildNodeCaEnv,
  normalizeTlsHost,
  verifyPeerCertificateAgainstCa,
  type ActiveEnterpriseCa,
} from './enterprise/tls-ca.ts'
import { createHostOutputRedactor } from './host-output-redactor.ts'
import { formatFatalErrorForDisplay, isCredentialsDocumentInvalidError } from './fatal-error.ts'
import {
  assembleHostOverlays,
  HostOverlayTracker,
  localSecurityDisableNodeApi,
  resolvePluginManagerGuardPath,
  syncDesktopPluginsOverlay,
  type AssembleHostOverlaysInput,
  type DesktopPluginsOverlayInput,
} from './host-overlays.ts'
import { PRO_IPC } from './ipc-channels.ts'
import { createBrandTitleGuard, registerProIpcHandlers } from './ipc-handlers.ts'
import { validateSkillSubmissionPayload } from './ipc-validation.ts'
import {
  clearPendingLegacyImport,
  hasPendingLegacyImport,
  legacyTargetHome,
  listLegacyBackupDirs,
  readPendingPluginReinstall,
  readRemovedLegacyPlugins,
  runPendingLegacyImport,
  type LegacyImportScope,
} from './migration/legacy-import.ts'
import { prepareLegacyPlugins, reinstallLegacyPlugins, restorePendingLegacyPlugins } from './migration/legacy-plugins.ts'
import { migrateWebProfileToDesktop } from './migration/web-to-desktop.ts'
import {
  applySessionProxy,
  buildPluginManagerOverlayConfig,
  createDirectLoopbackFetch,
  ensureLoopbackNoProxyEnv,
  networkProxySignature,
  normalizeDesktopProxyMode,
  normalizePluginRegistryMode,
  parseElectronProxyResult,
  pluginRegistrySignature,
  readExistingPluginManagerPatchConfig,
  readUserNpmRegistry,
  redactPluginRegistryUrlForDisplay,
  redactProxyUrlForDisplay,
  runtimeNetworkEnv,
} from './network/index.ts'
import {
  PRO_WELCOME_BRAND_SVG,
  readPackageVersion,
  resolveKeychainRuntimeRoot,
  resolveResourceDirs,
  writeAtomicFile,
} from './resources.ts'
import {
  FILES_AND_FOLDERS_SETTINGS_URL,
  createMacFolderAccessController,
  type ProtectedFolder,
} from './security/mac-folder-access.ts'
import { CredentialEncryptionError, MacKeychainAccessError, createPlatformSecretCodecManager, defaultOpenMacKeychain } from './security/secret-codec.ts'
import {
  extractShellPageCsp,
  renderBootSplashHtml,
  renderConfirmDialogHtml,
  renderEnterpriseLoginHtml,
  renderErrorHtml,
  renderOnboardingHtml,
  renderUpdateDialogHtml,
  type ShellConfirmButton,
} from './shell-pages/index.ts'
import { createShellModalController, type ActiveShellEnterpriseState, type ShellModalController } from './shell-pages/modal-controller.ts'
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
import {
  ProUpdater,
  clearPendingInstall,
  evaluatePendingInstall,
  toDesktopUpdatePresentation,
} from './updater/index.ts'

export type {
  ProAfterApplyReleaseOptions,
  ProBeforeBootOptions,
  ProBeforeBootResult,
  ProBrandingBridgeContext,
  ProExtensionHooks,
  ProHostLaunchBase,
  ProHostLaunchResult,
}

const runExecFile = promisify(execFile)

function toPythonMode(source: 'auto' | 'bundled' | undefined): 'bundled' | 'local-first' {
  return source === 'bundled' ? 'bundled' : 'local-first'
}

function isChineseLocale(): boolean {
  const loc = (app.getLocale() || '').toLowerCase()
  return loc.startsWith('zh')
}

export function createProExtension(): ProExtensionHooks {
  const userHome = homedir()
  const clientHome = resolveClientHome(process.env, userHome)
  const settingsStore = createClientSettingsStore(clientHome)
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

  let activeDshHome: string | undefined
  let activeRuntimeAnchor = ''
  let activeBundledDshVersion = desktopVersion
  let activePrimaryRuntimeDir = ''
  let activeHostPrimaryRuntimeDir: string | undefined
  let activeAgentRuntime: AgentRuntimeState | undefined
  let activeHostEffectivePython: 'bundled' | 'local' | 'missing' | undefined
  let activeHostProxySignature: string | undefined
  let activeHostRegistrySignature: string | undefined
  let nodeModeRestartRequired = false
  let lastEnterpriseRuntimeSig = ''
  let agentRuntimeRestartPending = false
  let liveAgentRuntimeSyncChain: Promise<void> = Promise.resolve()
  let lastHostBaseEnv: NodeJS.ProcessEnv | undefined
  let cachedLocalPython: { pathKey: string; runtimeDir: string; probe: LocalPythonProbe; officeReady?: boolean; officeCapabilities?: LocalOfficeCapabilities } | undefined
  let localPythonWarmingKey: string | undefined
  let localPythonWarmingPromise: Promise<void> | undefined
  let creatingBootstrapSession = false
  let lastAutoCheckAttemptAt = 0
  const initialRaiseAttached = new WeakSet<BrowserWindow>()
  const mainRaiseAttached = new WeakSet<BrowserWindow>()
  let resolvedSystemProxy: string | undefined
  let bridgeContext: ProBrandingBridgeContext | undefined
  const hostOverlayTracker = new HostOverlayTracker()
  let lastDesktopPluginsOverlayInput: DesktopPluginsOverlayInput | undefined
  let launchedLocalSecurityDisableNodeApi: boolean | undefined
  let openUrlListener: ((event: Electron.Event, url: string) => void) | undefined
  let activeControlBridge: UserControlBridgeHandle | undefined
  const closeControlBridge = async (): Promise<void> => {
    const handle = activeControlBridge
    activeControlBridge = undefined
    if (handle !== undefined) {
      await handle.close().catch(() => undefined)
    }
  }
  const ensureControlBridge = async (): Promise<void> => {
    if (!enterprise.active() || enterprise.source.kind !== 'server' || activeControlBridge !== undefined) return
    activeControlBridge = await startUserControlBridge({
      socketDir: join(clientHome, 'enterprise'),
      webManaged: false,
      backend: {
        webManaged: false,
        getStatus: async () => buildStatusSnapshot(),
        getSkills: async () => ({ ok: true, skills: await enterprise.companySkills() }),
        setSkillSubscription: async (skillId, installed) => {
          const result = await enterprise.setCompanySkill(skillId, installed)
          return { saved: true, skills: result.skills, synced: result.synced }
        },
        getMcps: async () => ({ ok: true, mcps: await enterprise.companyMcps() }),
        setMcpSubscription: async (mcpId, installed) => {
          const result = await enterprise.setCompanyMcp(mcpId, installed)
          return { saved: true, mcps: result.mcps, synced: result.synced }
        },
        getPlugins: async () => ({ ok: true, plugins: await enterprise.companyPlugins() }),
        getQuotas: async () => ({ ok: true, ...(await enterprise.companyQuotas()) }),
        getAccount: async () => ({ ok: true, account: await enterprise.companyAccount() }),
        revokeDevice: async (deviceId) => ({ ok: true, account: await enterprise.revokeOwnDevice(deviceId) }),
        changePassword: async ({ currentPassword, newPassword }) => {
          await enterprise.changeOwnPassword(currentPassword, newPassword)
          return { ok: true }
        },
        getPreferences: async () => enterprise.getPreferences(),
        updatePreferences: async (patch) => enterprise.updatePreferences(patch),
        listSessions: async () => enterprise.listSessionCatalog(),
        syncSessions: async (payload) => enterprise.syncSessionCatalog(payload.entries),
        syncPersonalSchedules: async (payload) => enterprise.syncPersonalSchedules(payload),
        syncPersonalScheduleChunk: async (payload) => enterprise.syncPersonalScheduleChunk(payload),
        syncNow: async () => {
          await enterprise.checkNow()
          return { ok: true }
        },
        enterpriseAction: async (action) => {
          if (action === 'sync') {
            await enterprise.checkNow()
            return { ok: true }
          }
          return { ok: false, error: 'unsupported_bridge_action' }
        },
        listComputerNodes: () => enterprise.listComputerNodes(),
        getWorkspace: () => enterprise.getWorkspace(),
        getPersonalIm: () => enterprise.getPersonalIm(),
        createPersonalImBindCode: (provider, accountId) => enterprise.createPersonalImBindCode(provider, accountId),
        startPersonalWeixinQr: () => enterprise.startPersonalWeixinQr(),
        pollPersonalWeixinQr: (qrId) => enterprise.pollPersonalWeixinQr(qrId),
        unbindPersonalImAccount: (accountId) => enterprise.unbindPersonalImAccount(accountId),
        listSchedules: (opts) => enterprise.listSchedules(opts),
        listRuns: (status) => enterprise.listRuns(status),
        getRunDetail: (runId, opts) => enterprise.getRunDetail(runId, opts),
        createRun: (payload) => enterprise.createRun(payload),
        cancelRun: (runId, reason) => enterprise.cancelRun(runId, reason),
        listApprovals: (status) => enterprise.listApprovals(status),
        createApproval: (input) => enterprise.createApproval(input),
        getApproval: (id, waitMs, signal) => enterprise.getApproval(id, waitMs, signal),
        decideApproval: (id, input) => enterprise.decideApproval(id, input),
        requestVncTicket: (id) => enterprise.requestVncTicket(id),
        uploadApprovalScreenshot: (png) => enterprise.uploadApprovalScreenshot(png),
        getApprovalScreenshotDataUrl: (id) => enterprise.fetchApprovalScreenshotDataUrl(id),
      },
    })
  }
  const DEFAULT_EMERGENCY_STOP_SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'
  let registeredEmergencyShortcut: string | undefined
  let deviceRunPollerAc: AbortController | undefined
  let activeDeviceRunAbort: AbortController | undefined
  let activeDeviceRunTask: Promise<void> | undefined
  let deviceRunPollerTask: Promise<void> | undefined
  let deviceRunPollerGeneration = 0
  let emergencyStopActive = false
  let emergencyStopLatched = false
  let emergencyStopLastError: string | undefined
  let inFlightEmergencyStop: Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }> | undefined
  const stopDeviceRunPoller = async (): Promise<void> => {
    deviceRunPollerGeneration += 1
    const ac = deviceRunPollerAc
    deviceRunPollerAc = undefined
    ac?.abort()
    const task = deviceRunPollerTask
    deviceRunPollerTask = undefined
    if (task !== undefined) {
      await task.catch(() => undefined)
    }
  }
  const executeLeasedDesktopRun = async (leased: RunnerLeasedRun, pollSignal: AbortSignal, leasedAtMono: number): Promise<void> => {
    const targetHome = activeDshHome ?? enterprise.dshHome()
    const devId = enterprise.currentDeviceId()
    const srvUrl = enterprise.serverUrl()
    if (devId === undefined || srvUrl === undefined) {
      await enterprise.completeDeviceRun(leased.runId, leased.leaseToken, {
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: false,
        finalReason: 'device_not_enrolled',
        errorSummary: 'enterprise device session is not enrolled',
      }).catch(() => undefined)
      return
    }
    const desktopCliEntry = activeRuntimeAnchor
      ? join(dirname(dirname(activeRuntimeAnchor)), 'dsh-desktop-host', 'lib', 'cli.js')
      : ''
    const fallbackCliEntry = activeRuntimeAnchor ? join(dirname(activeRuntimeAnchor), 'lib', 'bin.js') : ''
    const cliEntry = desktopCliEntry && existsSync(desktopCliEntry) ? desktopCliEntry : fallbackCliEntry
    if (!cliEntry || !existsSync(cliEntry)) {
      await enterprise.completeDeviceRun(leased.runId, leased.leaseToken, {
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: false,
        finalReason: 'cli_entry_missing',
        errorSummary: 'bundled dsh CLI entry is unavailable',
      }).catch(() => undefined)
      return
    }
    const settings = settingsStore.loadSettings()
    const baseEnv: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1',
    }
    const netEnv = runtimeNetworkEnv({
      proxyMode: settings.networkProxyMode ?? 'system',
      proxyUrl: settings.networkProxyUrl,
      systemProxy: resolvedSystemProxy,
      baseEnv: { ...process.env, ...baseEnv },
    })
    const extraEnv: NodeJS.ProcessEnv = { ...baseEnv }
    if ((settings.networkProxyMode ?? 'system') === 'direct') {
      extraEnv['HTTP_PROXY'] = undefined
      extraEnv['HTTPS_PROXY'] = undefined
      extraEnv['NO_PROXY'] = undefined
      extraEnv['http_proxy'] = undefined
      extraEnv['https_proxy'] = undefined
      extraEnv['no_proxy'] = undefined
    }
    for (const [key, value] of Object.entries(netEnv)) {
      extraEnv[key] = value
    }
    applyCaEnvToTarget(extraEnv)
    const { workbenchPluginEntry, knowledgePluginEntry, enterpriseHostPluginEntry } = resolveResourceDirs()
    const pluginGuardPath = resolvePluginManagerGuardPath(import.meta.url, process.resourcesPath, app.isPackaged)
    const enterpriseRoot = join(clientHome, 'enterprise')
    const runAbort = new AbortController()
    const onPollAbort = (): void => runAbort.abort()
    if (pollSignal.aborted) {
      runAbort.abort()
    } else {
      pollSignal.addEventListener('abort', onPollAbort, { once: true })
    }
    activeDeviceRunAbort = runAbort
    let runTask: Promise<void> | undefined
    try {
      runTask = (async () => {
        const result = await executeDeviceLeasedRun({
          run: leased,
          leasedAtMono,
          deviceId: devId,
          serverUrl: srvUrl,
          trustedKeys: enterprise.trustedKeys(),
          deviceDshHome: targetHome,
          runRoot: join(enterpriseRoot, 'device-runs'),
          workDir: join(enterpriseRoot, 'remote-work'),
          skillCacheDir: enterprise.skillBlobsDir(),
          builtinPlugins: {
            ...(workbenchPluginEntry !== undefined ? { workbench: workbenchPluginEntry } : {}),
            ...(knowledgePluginEntry !== undefined ? { knowledge: knowledgePluginEntry } : {}),
            ...(enterpriseHostPluginEntry !== undefined ? { enterpriseHost: enterpriseHostPluginEntry } : {}),
          },
          ...(pluginGuardPath !== undefined ? { pluginManagerGuardPath: pluginGuardPath } : {}),
          spawnSpec: {
            command: process.execPath,
            args: (p) => [
              '--expose-internals',
              cliEntry,
              '--profile', 'headless',
              '--patch', p.lockedOverlayPath,
              '--json',
              '--permission-mode', p.permissionMode,
              '--approval-policy', 'ask',
              ...(p.run.dshSessionId !== undefined && p.run.dshSessionId !== '' ? ['--session-id', p.run.dshSessionId] : []),
              '-',
            ],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
          extraEnv,
          signal: runAbort.signal,
          callbacks: {
            heartbeat: (runId, leaseToken, body, hbSignal) => enterprise.heartbeatDeviceRun(runId, leaseToken, body, hbSignal),
            postEvents: (runId, leaseToken, body) => enterprise.postDeviceRunEvents(runId, leaseToken, body),
            complete: (runId, leaseToken, body) => enterprise.completeDeviceRun(runId, leaseToken, body),
            uploadArtifact: (runId, leaseToken, relPath, data, contentType) =>
              enterprise.uploadDeviceRunArtifact(runId, leaseToken, relPath, data, contentType),
            fetchSkillBundle: (sha256) => enterprise.fetchSkillBundle(sha256),
            createApproval: (input) => enterprise.createApproval(input),
            getApproval: (id, waitMs, sig) => enterprise.getApproval(id, waitMs, sig),
            decideApproval: (id, input) => enterprise.decideApproval(id, input),
            uploadApprovalScreenshot: (png) => enterprise.uploadApprovalScreenshot(png),
            hasHostSessionRunner: () => activeControlBridge?.hasHostSessionRunner() ?? false,
            dispatchHostRun: (req, hooks) => {
              if (activeControlBridge === undefined) {
                return Promise.reject(new Error('host_session_runner_unavailable'))
              }
              return activeControlBridge.dispatchHostRun(req, hooks)
            },
          },
        })
        if (result.finalReason === 'desired_state_signature_invalid') {
          await enterprise.checkNow().catch(() => undefined)
        }
      })()
      activeDeviceRunTask = runTask
      await runTask
    } finally {
      pollSignal.removeEventListener('abort', onPollAbort)
      if (activeDeviceRunAbort === runAbort) {
        activeDeviceRunAbort = undefined
      }
      if (activeDeviceRunTask === runTask) {
        activeDeviceRunTask = undefined
      }
    }
  }
  const syncDeviceRunPoller = (): void => {
    const settings = settingsStore.loadSettings()
    const shouldPoll = !emergencyStopActive
      && !emergencyStopLatched
      && enterprise.active()
      && enterprise.source.kind === 'server'
      && (settings.allowRemoteDispatch === true || settings.computerNodeMode === true)
    if (!shouldPoll) {
      if (deviceRunPollerAc !== undefined) {
        void stopDeviceRunPoller()
      }
      return
    }
    if (deviceRunPollerAc !== undefined) return
    const generation = ++deviceRunPollerGeneration
    const prevTask = deviceRunPollerTask
    const ac = new AbortController()
    deviceRunPollerAc = ac
    deviceRunPollerTask = (async (): Promise<void> => {
      if (prevTask !== undefined) {
        await prevTask.catch(() => undefined)
      }
      while (!ac.signal.aborted && generation === deviceRunPollerGeneration) {
        let pollDelayMs = 3_000
        try {
          const pollStartedMono = performance.now()
          const polled = await enterprise.pollDeviceRun(ac.signal)
          pollDelayMs = Math.max(500, Math.min(15_000, polled.pollIntervalMs || 3_000))
          if (polled.run !== null && !ac.signal.aborted && generation === deviceRunPollerGeneration) {
            await executeLeasedDesktopRun(polled.run, ac.signal, pollStartedMono)
            continue
          }
        } catch (_pollErr) {
          if (ac.signal.aborted) break
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            ac.signal.removeEventListener('abort', onStop)
            resolveWait()
          }, pollDelayMs)
          const onStop = (): void => {
            clearTimeout(timer)
            resolveWait()
          }
          ac.signal.addEventListener('abort', onStop, { once: true })
        })
      }
    })()
  }
  const unregisterEmergencyStopShortcut = (): void => {
    if (registeredEmergencyShortcut === undefined) return
    try {
      globalShortcut.unregister(registeredEmergencyShortcut)
    } catch (_unregisterErr) {
      // Ignore shortcut teardown errors during shutdown.
    }
    registeredEmergencyShortcut = undefined
  }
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
  let ipcRegistered = false
  let pendingUpdatePresentation: ((presentation: ReturnType<typeof toDesktopUpdatePresentation>) => void) | undefined
  const pendingDeepLinks: string[] = []
  let drainingDeepLinks = false
  let fatalErrorShowing = false
  let enterpriseRetiring = false
  let signingOut = false
  let signOutPrompting = false
  let mandatoryUpdateEnforcing = false
  let shellModals: ShellModalController | undefined
  let activeShellError: { title?: string; message: string; detail?: string } = { message: '' }
  let activeShellEnterprise: ActiveShellEnterpriseState = {}
  const managedSessions = new Set<Electron.Session>()
  const policyHmacKey = createDesktopPluginPolicyKey()
  let lastActivityNotedAt = 0

  const effectiveRuntimePreferredMode = (settings: ClientSettings): 'bundled' | 'local-first' => (
    enterprise.active() ? enterprise.pythonMode() : toPythonMode(settings.agentPythonSource)
  )

  const refreshActiveAgentRuntime = (
    settings: ClientSettings,
    bundledPrimaryRuntime = activePrimaryRuntimeDir,
  ): AgentRuntimeState | undefined => {
    if (!bundledPrimaryRuntime) return activeAgentRuntime
    const runtimePolicy = enterprise.active() ? enterprise.agentRuntimePolicy() : undefined
    activeAgentRuntime = resolveEffectiveAgentRuntime({
      clientHome,
      bundledPrimaryRuntime,
      policy: runtimePolicy,
      preferredMode: effectiveRuntimePreferredMode(settings),
    })
    return activeAgentRuntime
  }

  const enterpriseRuntimeSignature = (): string => JSON.stringify({
    active: enterprise.active(),
    mode: enterprise.pythonMode(),
    policy: enterprise.agentRuntimePolicy() ?? null,
  })

  const syncLiveEnterpriseAgentRuntime = (): void => {
    const nextSig = enterpriseRuntimeSignature()
    if (!enterprise.active() || nextSig === lastEnterpriseRuntimeSig) return
    lastEnterpriseRuntimeSig = nextSig
    liveAgentRuntimeSyncChain = liveAgentRuntimeSyncChain.then(async () => {
      if (!enterprise.active()) return
      const runtimePolicy = enterprise.agentRuntimePolicy()
      const platformKey = currentRuntimePlatformKey()
      const customPkg = lookupAgentRuntimePackage(runtimePolicy, platformKey)
      if (
        customPkg?.url
        && customPkg.sha256
        && activeAgentRuntime?.customVersion !== customPkg.sha256.slice(0, 12)
      ) {
        await installEnterpriseCustomRuntime({
          clientHome,
          version: customPkg.sha256.slice(0, 12),
          url: customPkg.url,
          sha256: customPkg.sha256,
          fetchFn: electronOmitCredsFetch,
        }).catch((err: unknown) => { console.warn('[pro] live custom agent runtime install failed:', err) })
      }
      cachedLocalPython = undefined
      const state = refreshActiveAgentRuntime(settingsStore.loadSettings())
      if (state !== undefined) {
        const runtimeEnv = buildAgentRuntimeLaunchEnv({
          state,
          baseEnv: lastHostBaseEnv ?? process.env,
        })
        syncAgentRuntimeOverlayPatch(clientHome, runtimeEnv.effectivePython)
        const hostRunning = bridgeContext?.getHostState().pid !== undefined
        agentRuntimeRestartPending = hostRunning && (
          runtimeEnv.effectivePython !== activeHostEffectivePython
          || state.effectivePrimaryRuntime !== activeHostPrimaryRuntimeDir
        )
      }
      broadcastStatus()
      enterprise.reportAgentRuntimeChange()
    }).catch((err: unknown) => {
      console.warn('[pro] live agent runtime sync failed:', err)
    })
  }

  const warmLocalPythonObservation = (state: AgentRuntimeState | undefined): Promise<void> => {
    if (state?.mode !== 'local-first') return Promise.resolve()
    const runtimeDir = state.effectivePrimaryRuntime
    const baseEnv = lastHostBaseEnv ?? process.env
    const pathKey = readPathEnv(baseEnv)
    const cacheKey = `${pathKey}\0${runtimeDir}`
    if (cachedLocalPython?.pathKey === pathKey && cachedLocalPython.runtimeDir === runtimeDir) return Promise.resolve()
    if (localPythonWarmingKey === cacheKey && localPythonWarmingPromise !== undefined) return localPythonWarmingPromise
    localPythonWarmingKey = cacheKey
    const excludeDirs = resolvePythonBinDirs(runtimeDir)
    const probeEnv = removePathEntries(baseEnv, excludeDirs)
    const task = (async () => {
      try {
        const probe = await detectLocalPythonAsync({ env: baseEnv, excludeDirs })
        const officeCapabilities = probe.kind === 'found'
          ? await probeLocalOfficeCapabilitiesAsync(probe.path, probeEnv)
          : undefined
        const officeReady = officeCapabilities !== undefined
          ? officeCapabilities.word && officeCapabilities.excel && officeCapabilities.ppt
          : undefined
        if (localPythonWarmingKey !== cacheKey) return
        cachedLocalPython = {
          pathKey,
          runtimeDir,
          probe,
          ...(officeReady !== undefined ? { officeReady } : {}),
          ...(officeCapabilities !== undefined ? { officeCapabilities } : {}),
        }
        broadcastStatus()
        enterprise.reportAgentRuntimeChange()
      } catch {
        // Keep cached observation absent on transient probe failure.
      } finally {
        if (localPythonWarmingKey === cacheKey) {
          localPythonWarmingKey = undefined
          localPythonWarmingPromise = undefined
        }
      }
    })()
    localPythonWarmingPromise = task
    return task
  }

  const getLocalPythonObservation = (
    state: AgentRuntimeState | undefined,
  ): { readonly probe?: LocalPythonProbe; readonly officeReady?: boolean; readonly officeCapabilities?: LocalOfficeCapabilities } => {
    if (state?.mode !== 'local-first') return {}
    const runtimeDir = state.effectivePrimaryRuntime
    const baseEnv = lastHostBaseEnv ?? process.env
    const pathKey = readPathEnv(baseEnv)
    if (cachedLocalPython?.pathKey === pathKey && cachedLocalPython.runtimeDir === runtimeDir) {
      return {
        probe: cachedLocalPython.probe,
        ...(cachedLocalPython.officeReady !== undefined ? { officeReady: cachedLocalPython.officeReady } : {}),
        ...(cachedLocalPython.officeCapabilities !== undefined ? { officeCapabilities: cachedLocalPython.officeCapabilities } : {}),
      }
    }
    warmLocalPythonObservation(state)
    return {}
  }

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

  const showNativePermissionBox = async (
    box: Electron.MessageBoxOptions,
    parent?: Electron.BrowserWindow,
  ): Promise<Electron.MessageBoxReturnValue> => (
    parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, box)
      : await dialog.showMessageBox(box)
  )

  const secretCodec = createPlatformSecretCodecManager({
    platform: process.platform,
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (plain) => safeStorage.encryptString(plain),
    decryptString: (cipher) => safeStorage.decryptString(cipher),
    applicationName: app.isPackaged ? app.getName() : 'Electron',
    chinese: isChineseLocale,
    allowPlaintextFallback: !app.isPackaged && process.env.DSH_DESKTOP_ALLOW_PLAINTEXT_SECRETS === '1',
    openKeychain: () => defaultOpenMacKeychain(resolveKeychainRuntimeRoot(activeRuntimeAnchor)),
    confirmAuthorization: async (opts) => {
      const res = await showNativePermissionBox({
        type: 'question',
        title: opts.title,
        message: opts.message,
        detail: opts.detail,
        buttons: [...opts.buttons],
        defaultId: opts.defaultId,
        cancelId: opts.cancelId,
      }, bridgeContext?.getMainWindow())
      return res.response
    },
  })

  const applyCaEnvToTarget = (env: NodeJS.ProcessEnv): void => {
    const caOverlay = buildNodeCaEnv(env, enterprise.activeEnterpriseCa()?.path, join(clientHome, 'enterprise'), {
      onWarn: (msg) => { console.warn('[pro]', msg) },
    })
    for (const [key, value] of Object.entries(caOverlay)) {
      if (value === undefined) Reflect.deleteProperty(env, key)
      else env[key] = value
    }
  }

  let activeEnterpriseCa: ActiveEnterpriseCa | undefined
  const trialEnterpriseCas = new Map<symbol, { serverOrigin: string; pem: string; certs: X509Certificate[] }>()

  const collectCertificateChainPems = (cert: Electron.Certificate): { peerCertPem: string; issuerChainPems: string[] } => {
    const issuerChainPems: string[] = []
    let cursor = cert.issuerCert
    const seen = new Set<string>([cert.data])
    while (cursor && cursor.data && !seen.has(cursor.data) && issuerChainPems.length < 8) {
      seen.add(cursor.data)
      issuerChainPems.push(cursor.data)
      cursor = cursor.issuerCert
    }
    return { peerCertPem: cert.data, issuerChainPems }
  }

  const applyEnterpriseTlsToSession = (targetSession: Electron.Session): void => {
    targetSession.setCertificateVerifyProc((request, callback) => {
      if (request.errorCode === 0) {
        callback(-3)
        return
      }
      const candidates = [
        ...trialEnterpriseCas.values(),
        ...(activeEnterpriseCa !== undefined ? [activeEnterpriseCa] : []),
      ]
      if (candidates.length === 0) {
        callback(-3)
        return
      }
      const reqHost = normalizeTlsHost(request.hostname)
      const matched = candidates.filter((item) => {
        try {
          return normalizeTlsHost(new URL(item.serverOrigin).hostname) === reqHost
        } catch {
          return false
        }
      })
      if (matched.length === 0) {
        callback(-3)
        return
      }
      const { peerCertPem, issuerChainPems } = collectCertificateChainPems(request.certificate)
      const ok = matched.some((item) => verifyPeerCertificateAgainstCa({
        hostname: request.hostname,
        peerCertPem,
        issuerChainPems,
        trustedCaCerts: item.certs,
      }))
      callback(ok ? 0 : -3)
    })
  }

  const applyEnterpriseTlsToAllSessions = (): void => {
    const targets = new Set<Electron.Session>([session.defaultSession, ...managedSessions])
    for (const sess of targets) {
      applyEnterpriseTlsToSession(sess)
    }
  }

  const electronFetch: typeof fetch = async (input, init) => {
    const startedAt = performance.now()
    const rawUrl = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input)
    let pathLabel = rawUrl
    try {
      const parsed = new URL(rawUrl)
      pathLabel = parsed.pathname
    } catch {
      pathLabel = rawUrl.split('?')[0] ?? rawUrl
    }
    try {
      const fetchInit: RequestInit = init?.credentials !== undefined ? init : { ...init, credentials: 'omit' }
      const response = typeof net?.fetch === 'function'
        ? await net.fetch(typeof Request !== 'undefined' && input instanceof Request ? input : String(input), fetchInit)
        : await fetch(input, fetchInit)
      const requestId = response.headers.get('x-request-id') ?? response.headers.get('x-correlation-id') ?? response.headers.get('cf-ray') ?? undefined
      if (requestId !== undefined && requestId.trim() !== '') {
        diagnosticsRecorder.noteRequestId(requestId)
      }
      const durationMs = Math.round(performance.now() - startedAt)
      if (!response.ok || durationMs >= 1_000) {
        diagnosticsRecorder.record({
          category: 'network',
          level: response.ok ? 'info' : response.status >= 500 ? 'error' : 'warn',
          code: response.ok ? 'enterprise_http_slow' : 'enterprise_http_status',
          message: `${init?.method ?? 'GET'} ${pathLabel} -> HTTP ${String(response.status)}`,
          durationMs,
          httpStatus: response.status,
          ...(requestId !== undefined ? { requestId } : {}),
        })
      }
      return response
    } catch (error) {
      const durationMs = Math.round(performance.now() - startedAt)
      const errCode = error instanceof Error
        ? ((error as { code?: string; cause?: { code?: string } }).code ?? (error.cause as { code?: string } | undefined)?.code ?? error.name)
        : 'fetch_error'
      diagnosticsRecorder.record({
        category: 'network',
        level: 'error',
        code: 'enterprise_http_error',
        message: `${init?.method ?? 'GET'} ${pathLabel} failed: ${errCode}`,
        durationMs,
      })
      throw error
    }
  }

  const electronOmitCredsFetch: typeof fetch = (input, init) => {
    if (typeof net?.fetch === 'function') {
      const target = typeof Request !== 'undefined' && input instanceof Request ? input : String(input)
      return net.fetch(target, { credentials: 'omit', ...init })
    }
    return fetch(input, { credentials: 'omit', ...init })
  }

  const fetchTlsCaViaElectronSession = async (
    serverOrigin: string,
    timeoutMs = 15_000,
  ): Promise<{ status: number; body?: unknown }> => {
    const target = new URL(API.tlsCa, serverOrigin)
    if (target.protocol !== 'https:') {
      throw new Error('TLS CA bootstrap requires HTTPS origin')
    }
    const targetHost = normalizeTlsHost(target.hostname)
    let bootstrapSession: Electron.Session
    creatingBootstrapSession = true
    try {
      bootstrapSession = session.fromPartition(`inmemory-tls-ca-bootstrap-${randomBytes(6).toString('hex')}`, { cache: false })
    } finally {
      creatingBootstrapSession = false
    }
    const currentSettings = settingsStore.loadSettings()
    await applySessionProxy(bootstrapSession, currentSettings.networkProxyMode ?? 'system', currentSettings.networkProxyUrl)
    bootstrapSession.setCertificateVerifyProc((req, cb) => {
      cb(normalizeTlsHost(req.hostname) === targetHost ? 0 : -3)
    })
    try {
      return await new Promise<{ status: number; body?: unknown }>((resolve, reject) => {
        const req = net.request({
          url: target.toString(),
          method: 'GET',
          session: bootstrapSession,
          redirect: 'manual',
          credentials: 'omit',
          headers: { accept: 'application/json' },
        })
        let settled = false
        const done = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          fn()
        }
        const timer = setTimeout(() => {
          req.abort()
          done(() => reject(new Error('TLS CA bootstrap request timed out')))
        }, timeoutMs)
        timer.unref?.()
        req.on('redirect', () => {
          req.abort()
          done(() => reject(new Error('TLS CA bootstrap refused redirect')))
        })
        req.on('response', (res) => {
          const status = res.statusCode ?? 0
          const chunks: Buffer[] = []
          let total = 0
          res.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > 512 * 1024) {
              req.abort()
              done(() => reject(new Error('TLS CA response exceeds size limit')))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body: unknown
            try {
              body = text === '' ? undefined : JSON.parse(text)
            } catch {
              body = undefined
            }
            done(() => resolve({ status, body }))
          })
          res.on('error', (err) => {
            done(() => reject(err))
          })
        })
        req.on('error', (err) => {
          done(() => reject(err))
        })
        req.end()
      })
    } finally {
      bootstrapSession.setCertificateVerifyProc(null)
      void bootstrapSession.clearStorageData().catch(() => undefined)
    }
  }

  const runDshPluginCommand = async (
    args: string[],
    targetHome: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<{ ok: boolean; output: string }> => {
    const desktopCliEntry = activeRuntimeAnchor
      ? join(dirname(dirname(activeRuntimeAnchor)), 'dsh-desktop-host', 'lib', 'cli.js')
      : ''
    const fallbackCliEntry = activeRuntimeAnchor ? join(dirname(activeRuntimeAnchor), 'lib', 'bin.js') : ''
    const cliEntry = desktopCliEntry && existsSync(desktopCliEntry) ? desktopCliEntry : fallbackCliEntry
    if (!cliEntry || !existsSync(cliEntry)) {
      return { ok: false, output: 'bundled dsh CLI entry is unavailable' }
    }
    const settings = settingsStore.loadSettings()
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: targetHome,
      DSH_TELEMETRY_DISABLED: '1',
    }
    const guardPath = resolvePluginManagerGuardPath(import.meta.url, process.resourcesPath, app.isPackaged)
    if (guardPath !== undefined) baseEnv['DSH_PRO_PLUGIN_MANAGER_GUARD'] = guardPath
    else Reflect.deleteProperty(baseEnv, 'DSH_PRO_PLUGIN_MANAGER_GUARD')
    const netEnv = runtimeNetworkEnv({
      proxyMode: settings.networkProxyMode ?? 'system',
      proxyUrl: settings.networkProxyUrl,
      systemProxy: resolvedSystemProxy,
      baseEnv,
    })
    const env: NodeJS.ProcessEnv = { ...baseEnv }
    for (const [key, value] of Object.entries(netEnv)) {
      if (value === undefined) Reflect.deleteProperty(env, key)
      else env[key] = value
    }
    applyCaEnvToTarget(env)
    if (extraEnv !== undefined) {
      for (const [key, value] of Object.entries(extraEnv)) {
        if (value === undefined) Reflect.deleteProperty(env, key)
        else env[key] = value
      }
    }
    try {
      const { stdout, stderr } = await runExecFile(process.execPath, ['--expose-internals', cliEntry, ...args], {
        cwd: targetHome,
        env,
        timeout: 180_000,
        windowsHide: true,
      })
      return { ok: true, output: `${stdout}${stderr}` }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean }
      const timeout = err.killed ? 'ETIMEDOUT ' : ''
      return { ok: false, output: timeout + `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}` }
    }
  }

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
        : (splashWindow && !splashWindow.isDestroyed())
          ? splashWindow
          : undefined
      if (target) bringWindowToFront(target)
      else if (process.platform === 'darwin') app.focus({ steal: true })
    },
    runPluginCommand: (args, cmdOptions) => runDshPluginCommand(args, cmdOptions?.dshHome ?? activeDshHome ?? enterprise.dshHome()),
    dshVersion: () => activeBundledDshVersion,
    systemIdleSeconds: () => {
      try { return powerMonitor.getSystemIdleTime() } catch { return 0 }
    },
    isSystemLocked: () => {
      try { return powerMonitor.getSystemIdleState(60) === 'locked' } catch { return false }
    },
    agentRuntimeReport: () => {
      if (!activeAgentRuntime) return undefined
      const local = getLocalPythonObservation(activeAgentRuntime)
      return buildDeviceAgentRuntimeReport(activeAgentRuntime, local.probe, local.officeReady)
    },
    fetchImpl: electronFetch,
    fetchTlsCaUntrusted: fetchTlsCaViaElectronSession,
    onTlsCaChanged: (next) => {
      activeEnterpriseCa = next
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
      refreshActiveAgentRuntime(settingsStore.loadSettings())
      syncPolicySnapshot()
      broadcastStatus()
      syncLiveEnterpriseAgentRuntime()
      const managedUpdate = enterprise.managedUpdates()
      if (managedUpdate !== undefined && (managedUpdate.force === true || managedUpdate.minVersion !== undefined)) {
        void checkAndEnforceMandatoryUpdate()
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
    const policy = serializeDesktopPluginPolicy(enterprise.active() ? enterprise.currentDesiredState() : undefined)
    return writeDesktopPluginPolicyFile(policyFilePath, policy, policyHmacKey)
  }

  const macFolderAccess = createMacFolderAccessController({
    platform: process.platform,
    home: userHome,
    dshHome: () => activeDshHome ?? join(clientHome, 'dsh'),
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

  const applyProxyToAllSessions = async (settings: ClientSettings): Promise<string | undefined> => {
    const mode = settings.networkProxyMode ?? 'system'
    const targets = new Set<Electron.Session>([session.defaultSession, ...managedSessions])
    await Promise.all([...targets].map((sess) => applySessionProxy(sess, mode, settings.networkProxyUrl)))
    if (mode !== 'system') return undefined
    const raw = await session.defaultSession.resolveProxy('https://registry.npmjs.org').catch(() => '')
    return parseElectronProxyResult(raw)
  }

  const onSessionCreated = (created: Electron.Session): void => {
    if (creatingBootstrapSession) return
    managedSessions.add(created)
    applyEnterpriseTlsToSession(created)
    const current = settingsStore.loadSettings()
    void applySessionProxy(created, current.networkProxyMode ?? 'system', current.networkProxyUrl).catch(() => undefined)
  }
  app.on('session-created', onSessionCreated)

  const quitClient = (): void => {
    if (bridgeContext?.quitWithoutConfirmation !== undefined) {
      bridgeContext.quitWithoutConfirmation()
      return
    }
    app.quit()
  }

  const restoreWindowsAfterUpdateFailure = (modalWin?: BrowserWindow): void => {
    const mainWin = bridgeContext?.getMainWindow()
    if (mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) {
      if (modalWin && !modalWin.isDestroyed() && typeof mainWin.showInactive === 'function') {
        mainWin.showInactive()
      } else {
        mainWin.show()
      }
    }
    if (modalWin && !modalWin.isDestroyed()) {
      if (!modalWin.isVisible()) modalWin.show()
      modalWin.focus()
    }
  }

  let lastUpdaterPhase: string | undefined
  let lastUpdaterVersion: string | undefined

  const updater = new ProUpdater({
    currentVersion: desktopVersion,
    downloadDir: join(clientHome, 'updates'),
    loadPersistence: () => {
      const s = settingsStore.loadSettings()
      return { dismissedVersion: s.updateDismissedVersion, lastCheckedAt: s.updateLastCheckedAt }
    },
    savePersistence: (next) => {
      settingsStore.patchSettings({
        ...(next.dismissedVersion !== undefined ? { updateDismissedVersion: next.dismissedVersion } : {}),
        ...(next.lastCheckedAt !== undefined ? { updateLastCheckedAt: next.lastCheckedAt } : {}),
      })
    },
    managedPolicy: () => enterprise.managedUpdates(),
    managedUpdateTrust: () => enterprise.managedUpdateTrust(),
    hostControl: () => {
      const ctrl = bridgeContext?.setHostUpdateControl
      if (ctrl === undefined) return undefined
      const hostUpdateTasks = ctrl.updateTasks
      return {
        ...(ctrl.inspectQuit !== undefined ? { inspectQuit: ctrl.inspectQuit } : {}),
        ...(hostUpdateTasks !== undefined
          ? {
              updateTasks: async (action: 'inspect' | 'lock' | 'unlock') => {
                if (action !== 'unlock' && bridgeContext?.getHostState().pid === undefined) {
                  throw new Error(isChineseLocale()
                    ? '本地服务未就绪，无法校验进行中的任务，已中止安装更新。'
                    : 'Local host process is not running; cannot verify active tasks before installing update.')
                }
                return await hostUpdateTasks(action)
              },
            }
          : {}),
      }
    },
    stopRuntimeForUpdate: async () => {
      const mainWin = bridgeContext?.getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.hide()
      }
      await stopHostAndRecord('update')
    },
    recoverRuntimeAfterUpdateFailure: async () => {
      if (typeof bridgeContext?.recoverHost === 'function') {
        try {
          await bridgeContext.recoverHost()
          return
        } catch (recoverErr) {
          console.error('[pro] in-place recoverHost after update failure failed; falling back to relaunch:', recoverErr)
        }
      }
      relaunchClient()
    },
    quitForUpdate: quitClient,
    chinese: isChineseLocale,
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    onStateChange: (state, presentation) => {
      const prevPhase = lastUpdaterPhase
      const prevVersion = lastUpdaterVersion
      lastUpdaterPhase = state.phase
      lastUpdaterVersion = state.info?.availableVersion
      pendingUpdatePresentation?.(presentation)
      const mainWin = bridgeContext?.getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        const payload = state.phase === 'downloading'
          && prevPhase === 'downloading'
          && state.info !== null
          && state.info.availableVersion === prevVersion
          ? { ...state, info: { ...state.info, notes: undefined } }
          : state
        mainWin.webContents.send(PRO_IPC.updateStatusChanged, payload)
      }
      const currentShellWin = shellModals?.getWindow()
      if (shellModals?.getRoute() === 'update' && currentShellWin && !currentShellWin.isDestroyed()) {
        if (state.phase === 'downloading' && prevPhase === 'downloading') {
          const percent = Math.max(0, Math.min(100, Math.round(state.progress?.percent ?? 0)))
          const label = isChineseLocale() ? `正在下载 ${String(percent)}%…` : `Downloading ${String(percent)}%…`
          const width = `${String(Math.max(4, percent))}%`
          void currentShellWin.webContents.executeJavaScript(
            `(() => { const fill = document.getElementById('progress-fill'); if (fill) fill.style.width = ${JSON.stringify(width)}; const btn = document.getElementById('install-btn'); if (btn) btn.textContent = ${JSON.stringify(label)}; })();`,
          ).catch(() => undefined)
        } else {
          shellModals.reload()
        }
      }
      if (state.phase === 'error' && prevPhase !== 'error') {
        diagnosticsRecorder.record({
          category: 'update',
          level: 'error',
          code: `update_${state.failure ?? 'error'}`,
          message: state.error ?? 'update failed',
        })
      }
      if (state.phase !== prevPhase || state.info?.availableVersion !== prevVersion) {
        syncTray()
      }
      if (state.mandatory === true && state.phase === 'downloaded' && prevPhase !== 'downloaded' && !mandatoryUpdateEnforcing) {
        void enforceMandatoryUpdateModal()
      }
    },
  })

  const buildStatusSnapshot = (): Record<string, unknown> => {
    const settings = settingsStore.loadSettings()
    const dshHome = activeDshHome ?? computeEffectiveDshHome()
    const dshHomeOverridden = readDshEnvOverride() !== undefined
    const runtimePolicy = enterprise.active() ? enterprise.agentRuntimePolicy() : undefined
    const runtimeState = refreshActiveAgentRuntime(settings)
    const legacyCleanup = inspectLegacyAgentRuntime(clientHome)
    const localObservation = getLocalPythonObservation(runtimeState)
    const diagnosticsView = runtimeState
      ? buildAgentRuntimeDiagnosticsView({
        state: runtimeState,
        enterpriseActive: enterprise.active(),
        enterpriseEnforced: runtimePolicy?.python === 'bundled',
        personalPythonSource: settings.agentPythonSource ?? 'auto',
        autoImportDisabled: settings.agentRuntimeAutoImportDisabled === true,
        policy: runtimePolicy,
        ...(localObservation.probe !== undefined ? { localPython: localObservation.probe } : {}),
        ...(localObservation.officeReady !== undefined ? { localOfficeReady: localObservation.officeReady } : {}),
        ...(localObservation.officeCapabilities !== undefined ? { localOfficeCapabilities: localObservation.officeCapabilities } : {}),
        ...(agentRuntimeRestartPending ? { restartRequired: true } : {}),
      })
      : undefined
    const hostState = bridgeContext?.getHostState() ?? {}
    const marketInstall = inspectBundledMarketInstallation({
      dshHome,
      profileName: 'desktop',
    })
    const entStatus = enterprise.status()
    const legacyRoot = legacyTargetHome(clientHome, legacyScope())
    const removedPlugins = readRemovedLegacyPlugins(legacyRoot)
    const lastError = hostState.lastError || activeShellError.message || undefined

    return {
      mode: enterprise.active() ? 'enterprise' : 'local',
      targetUrl: hostState.url ?? '',
      desktopVersion,
      dshVersion: activeBundledDshVersion,
      canSwitch: !enterprise.active(),
      ...(hostState.pid !== undefined ? { childPid: hostState.pid } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      runtimeSource: 'bundled',
      installedDshVersion: activeBundledDshVersion,
      dshDataHome: dshHome,
      dshHomeOverridden,
      trayIconEnabled: settings.trayIconEnabled !== false,
      computerNodeMode: settings.computerNodeMode === true,
      allowRemoteDispatch: settings.allowRemoteDispatch === true,
      emergencyStopShortcut: settings.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT,
      emergencyStopShortcutRegistered: registeredEmergencyShortcut !== undefined,
      emergencyStopLatched,
      ...(emergencyStopLastError !== undefined ? { emergencyStopLastError } : {}),
      nodeModeRestartRequired,
      networkProxyMode: normalizeDesktopProxyMode(settings.networkProxyMode),
      ...(settings.networkProxyUrl !== undefined
        ? { networkProxyUrl: redactProxyUrlForDisplay(settings.networkProxyUrl) }
        : {}),
      ...(resolvedSystemProxy !== undefined ? { resolvedSystemProxy } : {}),
      networkProxyRestartRequired: activeHostProxySignature !== undefined
        && networkProxySignature(normalizeDesktopProxyMode(settings.networkProxyMode), settings.networkProxyUrl, resolvedSystemProxy) !== activeHostProxySignature,
      pluginRegistryMode: normalizePluginRegistryMode(settings.pluginRegistryMode),
      ...(settings.pluginRegistryUrl !== undefined
        ? { pluginRegistryUrl: redactPluginRegistryUrlForDisplay(settings.pluginRegistryUrl) }
        : {}),
      pluginRegistryRestartRequired: activeHostRegistrySignature !== undefined
        && pluginRegistrySignature(normalizePluginRegistryMode(settings.pluginRegistryMode), settings.pluginRegistryUrl) !== activeHostRegistrySignature,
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

  const resolveBrandName = (): string => {
    const appName = enterprise.active() ? enterprise.branding()?.appName : undefined
    return appName?.trim() || 'DSMatrix'
  }

  const buildAboutInfo = (): { readonly productName: string; readonly detail: string; readonly copyright: string } => {
    const productName = resolveBrandName()
    const zh = isChineseLocale()
    const copyright = zh
      ? '基于 DeepSeek Harness (dsh) 的开源企业级桌面客户端与私有化管理平台（DSMatrix 开源许可证，修改版 Apache-2.0）。'
      : 'Open-source enterprise desktop client and self-hosted management platform based on DeepSeek Harness (dsh) (DSMatrix Open Source License, modified Apache-2.0).'
    const versionLine = zh
      ? `版本 v${desktopVersion}（内置 DeepSeek Harness v${activeBundledDshVersion}）`
      : `Version v${desktopVersion} (Bundled DeepSeek Harness v${activeBundledDshVersion})`
    return {
      productName,
      detail: `${versionLine}\n\n${copyright}`,
      copyright,
    }
  }

  const applyBrandTitle = (title: string, previousBrandName?: string) => {
    const targetName = resolveBrandName()
    const rewritten = rewriteBrandTitle(title, targetName, previousBrandName)
    return { title: rewritten.title, matched: rewritten.matched, brandName: targetName }
  }

  let brandedWindow: BrowserWindow | undefined
  let splashWindow: BrowserWindow | undefined
  const brandTitleGuard = createBrandTitleGuard({
    applyBrandTitle,
    isExcluded: win => win === splashWindow || win === shellModals?.getWindow(),
  })
  let creatingInternalWindow = false
  let initialWindowRaised = false
  let mainWindowRaised = false
  let bootKeepAliveActive = false
  let bootKeepAliveReleaseTimer: ReturnType<typeof setTimeout> | undefined

  // Prevent Electron's default window-all-closed -> app.quit() from firing when closing
  // pre-boot modals (onboarding / enterprise login / boot splash) before main.ts mounts mainWindow.
  const keepAliveDuringBoot = (): void => {}

  const acquireBootKeepAlive = (): void => {
    if (bootKeepAliveReleaseTimer !== undefined) {
      clearTimeout(bootKeepAliveReleaseTimer)
      bootKeepAliveReleaseTimer = undefined
    }
    if (bootKeepAliveActive || initialWindowRaised) return
    bootKeepAliveActive = true
    app.on('window-all-closed', keepAliveDuringBoot)
  }

  const releaseBootKeepAlive = (immediate = false): void => {
    if (!bootKeepAliveActive && bootKeepAliveReleaseTimer === undefined) return
    bootKeepAliveActive = false
    if (bootKeepAliveReleaseTimer !== undefined) {
      clearTimeout(bootKeepAliveReleaseTimer)
      bootKeepAliveReleaseTimer = undefined
    }
    if (immediate) {
      app.off('window-all-closed', keepAliveDuringBoot)
      return
    }
    bootKeepAliveReleaseTimer = setTimeout(() => {
      bootKeepAliveReleaseTimer = undefined
      if (!bootKeepAliveActive) app.off('window-all-closed', keepAliveDuringBoot)
    }, 100)
  }

  const closeBootSplash = (): void => {
    const win = splashWindow
    splashWindow = undefined
    if (win && !win.isDestroyed()) {
      win.close()
    }
  }

  const showBootSplash = (statusText?: string): void => {
    if (mainWindowRaised) return
    if (splashWindow && !splashWindow.isDestroyed()) {
      if (statusText !== undefined) {
        const html = renderBootSplashHtml({
          chinese: isChineseLocale(),
          dark: nativeTheme.shouldUseDarkColors,
          brandName: resolveBrandName(),
          version: desktopVersion,
          statusText,
        })
        void splashWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      }
      return
    }
    acquireBootKeepAlive()
    const html = renderBootSplashHtml({
      chinese: isChineseLocale(),
      dark: nativeTheme.shouldUseDarkColors,
      brandName: resolveBrandName(),
      version: desktopVersion,
      ...(statusText !== undefined ? { statusText } : {}),
    })
    creatingInternalWindow = true
    let win: BrowserWindow
    try {
      win = new BrowserWindow({
        width: 400,
        height: 230,
        resizable: false,
        minimizable: false,
        maximizable: false,
        frame: false,
        center: true,
        show: false,
        skipTaskbar: false,
        autoHideMenuBar: true,
        title: resolveBrandName(),
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff',
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          devTools: !app.isPackaged || !enterprise.active(),
          // Non-persistent in-memory partition avoids touching session.defaultSession before Keychain auth.
          partition: 'dsmatrix-boot-splash',
        },
      })
      splashWindow = win
    } finally {
      creatingInternalWindow = false
    }
    win.removeMenu()
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => { event.preventDefault() })
    win.once('closed', () => {
      if (splashWindow === win) splashWindow = undefined
    })
    win.once('ready-to-show', () => {
      if (!mainWindowRaised && !win.isDestroyed()) {
        bringWindowToFront(win)
      }
    })
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  }

  const bringWindowToFront = (win: BrowserWindow): void => {
    if (win.isDestroyed()) return
    if (!win.isVisible()) win.show()
    if (win.isMinimized()) win.restore()
    if (process.platform === 'win32') {
      // Keep always-on-top briefly so DWM commits Z-order promotion before releasing topmost.
      win.setAlwaysOnTop(true)
      win.moveTop()
      win.focus()
      setTimeout(() => {
        if (!win.isDestroyed()) win.setAlwaysOnTop(false)
      }, 150)
      return
    }
    if (process.platform === 'darwin') {
      app.focus({ steal: true })
    }
    win.moveTop()
    win.focus()
  }

  const attachBrandTitleGuard = (win: BrowserWindow): void => {
    brandTitleGuard.attach(win)
  }

  const devToolsGuard = createEnterpriseDevToolsGuard({
    app,
    getAllWebContents: () => webContents.getAllWebContents(),
    isPackaged: () => app.isPackaged,
    isEnterpriseActive: () => enterprise.active(),
  })

  const applyEnterprisePreBootMenu = (): void => {
    if (!enterprise.active()) return
    const template = buildEnterprisePreBootMenuTemplate({
      platform: process.platform,
      appName: resolveBrandName(),
      chinese: isChineseLocale(),
    })
    Menu.setApplicationMenu(
      template === null ? null : Menu.buildFromTemplate(template as MenuItemConstructorOptions[]),
    )
  }

  const syncEnterprisePreBootControls = (): void => {
    applyEnterprisePreBootMenu()
    devToolsGuard.enforceExisting()
  }

  const onBrowserWindowCreated = (_event: Electron.Event, win: BrowserWindow): void => {
    if (creatingInternalWindow) return
    attachInitialWindowRaise(win)
    attachBrandTitleGuard(win)
  }

  const attachInitialWindowRaise = (win: BrowserWindow): void => {
    if (initialWindowRaised || win.isDestroyed() || win === splashWindow || win === shellModals?.getWindow()) return
    const finishBoot = (): void => {
      closeBootSplash()
      releaseBootKeepAlive()
    }
    const raiseOnce = (): void => {
      if (initialWindowRaised || win.isDestroyed() || win === splashWindow || win === shellModals?.getWindow()) return
      initialWindowRaised = true
      finishBoot()
      bringWindowToFront(win)
    }
    if (win.isVisible()) {
      raiseOnce()
      return
    }
    if (initialRaiseAttached.has(win)) return
    initialRaiseAttached.add(win)
    win.once('show', raiseOnce)
    win.webContents.once('did-finish-load', finishBoot)
    win.once('closed', finishBoot)
  }

  app.on('browser-window-created', onBrowserWindowCreated)

  const onMainWindowUserActivity = (): void => {
    const now = Date.now()
    if (now - lastActivityNotedAt < 10_000) return
    lastActivityNotedAt = now
    enterprise.noteUserActivity()
  }

  const MAX_RENDERER_ERRORS_PER_SEC = 20
  const rendererErrorTimestamps: number[] = []
  let rendererErrorSuppressed = 0

  const flushRendererErrorSuppressed = (): void => {
    if (rendererErrorSuppressed <= 0) return
    const count = rendererErrorSuppressed
    rendererErrorSuppressed = 0
    diagnosticsRecorder.record({
      category: 'error',
      level: 'warn',
      code: 'renderer_console_error_suppressed',
      message: `suppressed ${String(count)} error console messages in sliding 1s window`,
    })
  }

  const onMainRenderProcessGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails): void => {
    flushRendererErrorSuppressed()
    diagnosticsRecorder.record({
      category: 'error',
      level: 'error',
      code: 'render_process_gone',
      message: `reason=${details.reason} exitCode=${String(details.exitCode)}`,
    })
    diagnosticsRecorder.flushSync()
  }

  const onMainConsoleMessage = (details: Electron.Event<Electron.WebContentsConsoleMessageEventParams>, legacyLevel?: unknown, legacyMessage?: unknown): void => {
    const rawLevel: unknown = 'level' in details ? details.level : undefined
    const rawMessage: unknown = 'message' in details ? details.message : undefined
    const level = typeof rawLevel === 'string' || typeof rawLevel === 'number' ? rawLevel : legacyLevel
    const message = typeof rawMessage === 'string' ? rawMessage : typeof legacyMessage === 'string' ? legacyMessage : ''
    if (level !== 3 && level !== 'error') return
    const now = Date.now()
    while (rendererErrorTimestamps.length > 0 && now - (rendererErrorTimestamps[0] ?? 0) >= 1_000) {
      rendererErrorTimestamps.shift()
    }
    if (rendererErrorTimestamps.length >= MAX_RENDERER_ERRORS_PER_SEC) {
      rendererErrorSuppressed += 1
      return
    }
    flushRendererErrorSuppressed()
    rendererErrorTimestamps.push(now)
    diagnosticsRecorder.record({
      category: 'error',
      level: 'error',
      code: 'renderer_console_error',
      message,
    })
  }

  const syncWindowBranding = (): void => {
    brandTitleGuard.refreshAll()
    const win = bridgeContext?.getMainWindow()
    if (!win || win.isDestroyed()) return
    attachInitialWindowRaise(win)
    attachBrandTitleGuard(win)
    if (!mainWindowRaised) {
      const raiseMain = (): void => {
        if (mainWindowRaised || win.isDestroyed()) return
        mainWindowRaised = true
        diagnosticsRecorder.markMilestone('main_window_shown')
        closeBootSplash()
        releaseBootKeepAlive()
        bringWindowToFront(win)
      }
      if (win.isVisible()) raiseMain()
      else if (!mainRaiseAttached.has(win)) {
        mainRaiseAttached.add(win)
        win.once('show', raiseMain)
      }
    }
    trayController.watchTaskbarTheme(win)
    if (brandedWindow !== win) {
      brandedWindow?.off('focus', onMainWindowUserActivity)
      if (brandedWindow && !brandedWindow.isDestroyed()) {
        brandedWindow.webContents.off('before-input-event', onMainWindowUserActivity)
        brandedWindow.webContents.off('render-process-gone', onMainRenderProcessGone)
        brandedWindow.webContents.off('console-message', onMainConsoleMessage)
      }
      brandedWindow = win
      win.on('focus', onMainWindowUserActivity)
      win.webContents.on('before-input-event', onMainWindowUserActivity)
      win.webContents.on('render-process-gone', onMainRenderProcessGone)
      win.webContents.on('console-message', onMainConsoleMessage)
    }
  }

  const broadcastStatus = (): void => {
    const status = buildStatusSnapshot()
    const mainWin = bridgeContext?.getMainWindow()
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send(PRO_IPC.connectionStatusChanged, status)
    }
    syncWindowBranding()
    syncTray()
  }

  const focusAndRaisePrimaryWindow = (focusFn?: () => void): void => {
    if (focusFn !== undefined) focusFn()
    else bridgeContext?.focusPrimaryWindow()
    const main = bridgeContext?.getMainWindow()
    const target = (main && !main.isDestroyed() && (mainWindowRaised || main.isVisible()))
      ? main
      : (splashWindow && !splashWindow.isDestroyed())
        ? splashWindow
        : BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed() && candidate.isVisible())
    if (target && !target.isDestroyed()) {
      bringWindowToFront(target)
    }
  }

  const sendNavigate = (tab: string): void => {
    focusAndRaisePrimaryWindow()
    const win = bridgeContext?.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(PRO_IPC.workbenchNavigate, { target: 'workbench', tab })
    }
  }

  const normalizeDiagnosticsOptions = (raw: unknown): { privacyLevel: DiagnosticsPrivacyLevel; includeProbes: boolean } => {
    const obj = (raw !== null && typeof raw === 'object' ? raw : {}) as DiagnosticsRequestOptions
    const requestedLevel = obj.privacyLevel === 'enterprise-it' ? 'enterprise-it' : 'anonymous'
    const privacyLevel: DiagnosticsPrivacyLevel = enterprise.active() ? requestedLevel : 'anonymous'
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
      const hostState = bridgeContext?.getHostState() ?? {}
      const updateState = updater.getState()
      const entActive = enterprise.active()
      const entDiag = entActive ? enterprise.diagnostics() : null
      const enterpriseServerOrigin = enterprise.source.kind === 'server'
        ? enterprise.source.enrollment.server
        : undefined
      const knownUserStrings: string[] = []
      if (typeof entDiag?.user === 'string' && entDiag.user.trim() !== '') knownUserStrings.push(entDiag.user)
      const entStatusObj = enterprise.status()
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
        try {
          probeTargets.push({
            target: 'enterprise-server',
            url: new URL('/healthz', enterpriseServerOrigin).toString(),
            fallbackUrl: new URL(API.discovery, enterpriseServerOrigin).toString(),
            method: 'GET',
          })
        } catch {
          // Ignore malformed enrollment URL.
        }
      }
      const managedUpdates = enterprise.managedUpdates()
      probeTargets.push({
        target: 'update-feed',
        url: managedUpdates?.feedUrl ?? 'https://downloads.dsmatrix.app/desktop/dsmatrix-latest.json',
        method: 'HEAD',
      })
      const registryMode = normalizePluginRegistryMode(settings.pluginRegistryMode)
      const registryProbeUrl = registryMode === 'official'
        ? 'https://registry.npmjs.org'
        : registryMode === 'custom' && settings.pluginRegistryUrl !== undefined
          ? settings.pluginRegistryUrl
          : 'https://registry.npmmirror.com'
      probeTargets.push({ target: 'plugin-registry', url: registryProbeUrl, method: 'HEAD' })

      const activeCa = enterprise.activeEnterpriseCa()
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
        dshVersion: activeBundledDshVersion,
        electronVersion: process.versions.electron,
        chromeVersion: process.versions.chrome,
        packaged: app.isPackaged,
        locale: app.getLocale() || 'en',
        mode: entActive ? 'enterprise' : 'personal',
        clientHome,
        dshHome: activeDshHome ?? computeEffectiveDshHome(),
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
          resolvedSystemProxy,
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
        const activeShellWin = shellModals?.getWindow()
        const saveTarget = (activeShellWin && !activeShellWin.isDestroyed() ? activeShellWin : bridgeContext?.getMainWindow())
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

  const relaunchClient = (): void => {
    if (bridgeContext !== undefined) {
      void bridgeContext.restartHost().catch((error: unknown) => {
        console.error('[pro] restartHost failed:', error)
        app.relaunch()
        quitClient()
      })
      return
    }
    app.relaunch()
    quitClient()
  }

  const syncTray = (): void => {
    if (!bridgeContext) return
    const settings = settingsStore.loadSettings()
    const { iconsDir } = resolveResourceDirs()
    const updateState = updater.getState()
    const updateInfo = updateState.info
    const entStatus = enterprise.status()
    const personalOpt = enterprise.personalOption()
    const switchMode = enterprise.active() && personalOpt
      ? {
        zh: '切换到个人模式',
        en: 'Switch to Personal Mode',
        click: () => {
          void enterprise.choosePersonal(true).then(() => { relaunchClient() })
        },
      }
      : !enterprise.active() && entStatus.available
        ? {
          zh: `切回 ${entStatus.available}`,
          en: `Return to ${entStatus.available}`,
          click: () => {
            void enterprise.choosePersonal(false).then(() => { relaunchClient() })
          },
        }
        : undefined
    const signOut = entStatus.mode === 'server'
      ? {
        leaves: entStatus.joined === true,
        click: () => {
          void confirmAndSignOutOrganisation()
        },
      }
      : undefined
    trayController.sync({
      chinese: isChineseLocale(),
      enabled: settings.trayIconEnabled !== false,
      updateAvailableVersion: updateInfo?.availableVersion,
      updatePhase: updateState.phase,
      iconsDir,
      actions: {
        showWindow: () => { focusAndRaisePrimaryWindow() },
        openSettings: () => { sendNavigate(enterprise.active() ? 'client' : 'connection') },
        checkUpdates: () => { void openUpdatePrompt(true) },
        exportDiagnostics: () => { void exportEnterpriseDiagnostics({ privacyLevel: enterprise.active() ? 'enterprise-it' : 'anonymous', includeProbes: true }) },
        ...(switchMode !== undefined ? { switchMode } : {}),
        ...(signOut !== undefined ? { signOut } : {}),
        restart: () => { relaunchClient() },
        quit: () => { quitClient() },
      },
    })
  }

  const assertProductSender = (event: IpcMainInvokeEvent | IpcMainEvent): void => {
    const win = bridgeContext?.getMainWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('pro: rejected IPC from non-primary sender')
    }
    const url = event.senderFrame.url
    if (!url.startsWith('dsh-app://app/')) {
      throw new Error('pro: rejected IPC from unowned origin')
    }
  }

  const renderShellRouteHtml = (route: string): string | undefined => {
    const dark = nativeTheme.shouldUseDarkColors
    const chinese = isChineseLocale()
    if (route === 'onboarding') return renderOnboardingHtml({ chinese, dark })
    if (route === 'error') {
      return renderErrorHtml({
        chinese,
        dark,
        title: activeShellError.title,
        message: activeShellError.message || (chinese ? '运行环境初始化失败' : 'Failed to initialize runtime'),
        detail: activeShellError.detail,
      })
    }
    if (route === 'enterprise') {
      return renderEnterpriseLoginHtml({
        chinese,
        dark,
        serverUrl: activeShellEnterprise.serverUrl,
        orgName: activeShellEnterprise.orgName,
        reasonCode: activeShellEnterprise.reasonCode,
        error: activeShellEnterprise.error,
        personalAllowed: activeShellEnterprise.personalAllowed,
        lockedServer: activeShellEnterprise.lockedServer,
      })
    }
    if (route === 'update') {
      const state = updater.getState()
      return renderUpdateDialogHtml({
        chinese,
        dark,
        currentVersion: state.currentVersion,
        availableVersion: state.info?.availableVersion ?? desktopVersion,
        notes: state.info?.notes,
        mandatory: state.mandatory,
        percent: state.progress?.percent,
        phase: state.phase,
        failure: state.failure,
        manualInstallReason: state.manualInstallReason,
        error: state.error ?? undefined,
      })
    }
    return undefined
  }

  const disableThirdPartyPluginsSafely = (): void => {
    const dshHome = activeDshHome ?? computeEffectiveDshHome()
    const patchPath = join(resolveProfileDir(dshHome, DESKTOP_PROFILE), 'cordis.patch.yml')
    if (existsSync(patchPath)) {
      const backupPath = `${patchPath}.backup-${String(Date.now())}`
      renameSync(patchPath, backupPath)
      writeAtomicFile(patchPath, '[]\n')
    }
    if (enterprise.active()) {
      enterprise.reapplyLocalFiles()
    }
  }

  const openShellConfirmModal = async (options: {
    readonly eyebrow?: string
    readonly title: string
    readonly message: string
    readonly detail?: string
    readonly badge?: string
    readonly tone?: 'default' | 'warning' | 'danger' | 'error'
    readonly buttons: readonly ShellConfirmButton[]
    readonly defaultId?: number
    readonly cancelId?: number
    readonly parentWindow?: BrowserWindow
  }): Promise<number> => {
    const cancelId = options.cancelId ?? Math.max(0, options.buttons.length - 1)
    const mainWin = bridgeContext?.getMainWindow()
    const activeShellWin = shellModals?.getWindow()
    const candidateParent = options.parentWindow
      ?? (activeShellWin && !activeShellWin.isDestroyed() ? activeShellWin : undefined)
      ?? (mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized() ? mainWin : undefined)
    if (candidateParent === undefined) {
      acquireBootKeepAlive()
    }
    const html = renderConfirmDialogHtml({
      chinese: isChineseLocale(),
      dark: nativeTheme.shouldUseDarkColors,
      eyebrow: options.eyebrow,
      title: options.title,
      message: options.message,
      detail: options.detail,
      badge: options.badge,
      tone: options.tone,
      buttons: options.buttons,
      defaultId: options.defaultId,
    })
    const dialogWidth = options.badge || options.buttons.length >= 3 || (options.detail?.length ?? 0) > 72
      ? 440
      : 380
    const initialHeight = options.detail ? 196 : 156
    return await new Promise<number>((resolveResponse) => {
      creatingInternalWindow = true
      let prompt: BrowserWindow
      try {
        prompt = new BrowserWindow({
          width: dialogWidth,
          height: initialHeight,
          useContentSize: true,
          resizable: false,
          minimizable: false,
          maximizable: false,
          show: false,
          autoHideMenuBar: true,
          title: options.title,
          backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff',
          modal: candidateParent !== undefined,
          ...(candidateParent !== undefined ? { parent: candidateParent } : {}),
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged || !enterprise.active(),
          },
        })
      } finally {
        creatingInternalWindow = false
      }
      prompt.removeMenu()
      let settled = false
      let response = cancelId
      const settle = (value: number): void => {
        if (settled) return
        settled = true
        resolveResponse(value)
      }
      const handleActionUrl = (url: string): boolean => {
        const match = /^dsmatrix-confirm:(\d+)$/.exec(url)
        if (!match) return false
        const index = Number(match[1])
        if (Number.isInteger(index) && index >= 0 && index < options.buttons.length) {
          response = index
          if (!prompt.isDestroyed()) prompt.close()
          return true
        }
        return false
      }
      prompt.webContents.setWindowOpenHandler(({ url }) => {
        handleActionUrl(url)
        return { action: 'deny' }
      })
      prompt.webContents.on('will-navigate', (event, url) => {
        event.preventDefault()
        handleActionUrl(url)
      })
      prompt.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return
        if (input.key === 'Escape') {
          event.preventDefault()
          if (!prompt.isDestroyed()) prompt.close()
          return
        }
        if (input.key === ' ') {
          event.preventDefault()
          void prompt.webContents.executeJavaScript(
            '(() => { const a = document.activeElement; if (a && a.matches("a[role=button]")) a.click(); })()',
          ).catch(() => undefined)
          return
        }
        if (input.key === 'ArrowLeft' || input.key === 'ArrowRight') {
          event.preventDefault()
          const delta = input.key === 'ArrowRight' ? 1 : -1
          void prompt.webContents.executeJavaScript(
            `(() => { document.body.classList.add("kbd"); const btns = Array.from(document.querySelectorAll("footer a[role=button]")); if (!btns.length) return; const idx = btns.indexOf(document.activeElement); const next = idx < 0 ? 0 : (idx + (${String(delta)}) + btns.length) % btns.length; btns[next].focus(); })()`,
          ).catch(() => undefined)
          return
        }
        if (input.key === 'Tab') {
          void prompt.webContents.executeJavaScript('document.body.classList.add("kbd")').catch(() => undefined)
        }
      })
      prompt.once('closed', () => {
        settle(response)
      })
      void prompt.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
        .then(async () => {
          if (prompt.isDestroyed()) return
          const measured = await prompt.webContents.executeJavaScript(
            '(() => { const c = document.querySelector(".content"); const inner = document.querySelector(".content-inner"); const f = document.querySelector("footer"); if (!c || !inner || !f) return 0; const pt = parseFloat(getComputedStyle(c).paddingTop) || 0; return Math.ceil(pt + inner.getBoundingClientRect().height + f.getBoundingClientRect().height); })()',
          ).catch(() => 0)
          if (!prompt.isDestroyed() && typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
            const fittedHeight = Math.min(520, Math.max(140, measured))
            if (fittedHeight !== initialHeight) {
              prompt.setResizable(true)
              prompt.setContentSize(dialogWidth, fittedHeight)
              prompt.setResizable(false)
              if (candidateParent === undefined) prompt.center()
            }
          }
          if (prompt.isDestroyed()) return
          await prompt.webContents.executeJavaScript('document.getElementById("default-action")?.focus()').catch(() => undefined)
          if (!prompt.isDestroyed()) bringWindowToFront(prompt)
        })
        .catch(() => {
          if (!prompt.isDestroyed()) prompt.close()
        })
    })
  }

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
    setCreatingInternalWindow: (creating) => { creatingInternalWindow = creating },
    renderShellRouteHtml,
    getActiveShellError: () => activeShellError,
    getActiveShellEnterprise: () => activeShellEnterprise,
    setActiveShellEnterprise: (next) => { activeShellEnterprise = next },
    patchSettings: (patch, removeKeys) => { settingsStore.patchSettings(patch, removeKeys) },
    loadSettings: () => settingsStore.loadSettings(),
    applyProxyToAllSessions,
    setResolvedSystemProxy: (proxy) => { resolvedSystemProxy = proxy },
    handleJoinOrganisation: (serverInput, options) => handleJoinOrganisation(serverInput, options),
    disableThirdPartyPluginsSafely,
    openShellConfirmModal,
    exportEnterpriseDiagnostics,
    restoreWindowsAfterUpdateFailure,
    relaunchClient,
    quitClient,
  })

  shellModals = modalController

  const openShellModal = (
    route: 'onboarding' | 'error' | 'enterprise' | 'update',
    options: { readonly replace?: boolean } = {},
  ): Promise<string | null> => modalController.open(route, options)

  const enforceMandatoryUpdateModal = async (): Promise<void> => {
    if (mandatoryUpdateEnforcing) return
    const state = updater.getState()
    if (state.mandatory !== true) return
    if (state.phase !== 'available' && state.phase !== 'downloading' && state.phase !== 'downloaded') return
    mandatoryUpdateEnforcing = true
    try {
      const choice = await openShellModal('update', { replace: true })
      const after = updater.getState()
      if (
        choice !== 'replaced'
        && !fatalErrorShowing
        && (
          after.phase === 'restartRequired'
          || (
            choice !== 'install'
            && choice !== 'busy'
            && after.mandatory === true
            && after.phase !== 'installing'
          )
        )
      ) {
        await stopHostAndRecord('mandatory_update').catch(() => undefined)
        quitClient()
      }
    } finally {
      mandatoryUpdateEnforcing = false
    }
  }

  const checkAndEnforceMandatoryUpdate = async (): Promise<void> => {
    const state = await updater.checkForUpdates(false)
    if (state.mandatory === true && (state.phase === 'available' || state.phase === 'downloading' || state.phase === 'downloaded')) {
      await enforceMandatoryUpdateModal()
    }
  }

  const promptEnterpriseBlockedRecovery = async (
    readiness: Extract<Readiness, { kind: 'blocked' }>,
  ): Promise<'reset-sign-in' | 'personal' | 'quit'> => {
    const zh = isChineseLocale()
    const canPersonal = readiness.personalAllowed === true
    const canResetDeviceKey = readiness.recoverableDeviceKey === true
    const actions: Array<'quit' | 'personal' | 'reset-sign-in'> = ['quit']
    const buttons: ShellConfirmButton[] = [{ label: zh ? '退出应用' : 'Quit', variant: 'secondary' }]
    if (canPersonal) {
      actions.push('personal')
      buttons.push({ label: zh ? '切换到个人模式' : 'Switch to personal mode', variant: canResetDeviceKey ? 'secondary' : 'primary' })
    }
    if (canResetDeviceKey) {
      actions.push('reset-sign-in')
      buttons.push({ label: zh ? '重置设备凭据并重新登录' : 'Reset device credentials and sign in', variant: 'primary' })
    } else if (!canPersonal) {
      buttons[0] = { label: zh ? '退出应用' : 'Quit', variant: 'primary' }
    }
    const answer = await openShellConfirmModal({
      tone: 'error',
      title: readiness.title,
      message: readiness.title,
      detail: readiness.reason,
      buttons,
      defaultId: buttons.length - 1,
      cancelId: 0,
    })
    return actions[answer] ?? 'quit'
  }

  const handleEnterpriseRetired = async (readiness: Readiness): Promise<void> => {
    syncPolicySnapshot()
    syncTray()
    broadcastStatus()
    if (signingOut || readiness.kind === 'ready' || enterpriseRetiring) return
    enterpriseRetiring = true
    try {
      unregisterEmergencyStopShortcut()
      await stopDeviceRunPoller()
      await stopHostAndRecord('retired').catch(() => undefined)
      if (signingOut) return
      let currentReadiness: Readiness = readiness
      if (currentReadiness.kind === 'blocked') {
        const decision = await promptEnterpriseBlockedRecovery(currentReadiness)
        if (decision === 'personal') {
          await enterprise.choosePersonal(true)
          relaunchClient()
          return
        }
        if (decision === 'reset-sign-in') {
          enterprise.resetLocalCredentials()
          currentReadiness = await enterprise.prepare(false)
          if (currentReadiness.kind === 'ready') {
            relaunchClient()
            return
          }
        } else {
          quitClient()
          return
        }
      }
      if (currentReadiness.kind === 'sign-in') {
        activeShellEnterprise = {
          serverUrl: currentReadiness.server,
          orgName: currentReadiness.organization,
          error: currentReadiness.reason,
          reasonCode: currentReadiness.reasonCode,
          personalAllowed: currentReadiness.personalAllowed,
          lockedServer: true,
        }
        const choice = await openShellModal('enterprise', { replace: true })
        if (choice === 'personal') {
          relaunchClient()
          return
        }
        if (choice !== 'enterprise' && choice !== 'replaced' && !fatalErrorShowing) {
          quitClient()
        }
        return
      }
      if (currentReadiness.kind === 'blocked') {
        quitClient()
      }
    } finally {
      enterpriseRetiring = false
    }
  }

  const openUpdatePrompt = async (manual = false): Promise<void> => {
    const current = updater.getState()
    if (
      current.info !== null
      && (current.phase === 'downloading'
        || current.phase === 'downloaded'
        || current.phase === 'installing'
        || current.phase === 'restartRequired')
    ) {
      if (current.mandatory === true) {
        await enforceMandatoryUpdateModal()
        return
      }
      const choice = await openShellModal('update')
      const postState = updater.getState()
      if (
        choice !== 'replaced'
        && !fatalErrorShowing
        && postState.phase === 'restartRequired'
        && (postState.manualInstallReason !== 'mac-permission' || postState.mandatory === true)
      ) {
        quitClient()
      }
      return
    }
    if (
      !manual
      && current.phase === 'error'
      && current.info !== null
      && (current.failure === 'download' || current.failure === 'install')
    ) {
      if (current.mandatory === true) {
        await enforceMandatoryUpdateModal()
        return
      }
      const choice = await openShellModal('update')
      const postState = updater.getState()
      if (
        choice !== 'replaced'
        && !fatalErrorShowing
        && postState.phase === 'restartRequired'
        && (postState.manualInstallReason !== 'mac-permission' || postState.mandatory === true)
      ) {
        quitClient()
      }
      return
    }
    const state = await updater.checkForUpdates(manual)
    if ((state.phase === 'available' || state.phase === 'downloading' || state.phase === 'downloaded') && state.info) {
      if (state.mandatory === true) {
        await enforceMandatoryUpdateModal()
        return
      }
      const choice = await openShellModal('update')
      const postState = updater.getState()
      if (
        choice !== 'replaced'
        && !fatalErrorShowing
        && postState.phase === 'restartRequired'
        && (postState.manualInstallReason !== 'mac-permission' || postState.mandatory === true)
      ) {
        quitClient()
      }
      return
    }
    if (manual) {
      const zh = isChineseLocale()
      if (state.phase === 'error') {
        await openShellConfirmModal({
          tone: 'error',
          title: zh ? '检查更新失败' : 'Update check failed',
          message: zh ? '检查更新失败' : 'Update check failed',
          detail: state.error ?? (zh ? '无法连接更新服务器' : 'Unable to reach update server'),
          buttons: [{ label: zh ? '知道了' : 'OK', variant: 'primary' }],
          defaultId: 0,
          cancelId: 0,
        })
      } else {
        await openShellConfirmModal({
          title: zh ? '检查更新' : 'Check for updates',
          message: zh ? '当前已是最新版本' : 'You are up to date',
          detail: `${resolveBrandName()} v${desktopVersion}`,
          buttons: [{ label: zh ? '确定' : 'OK', variant: 'primary' }],
          defaultId: 0,
          cancelId: 0,
        })
      }
    }
  }

  const handleJoinOrganisation = async (
    serverInput: string,
    options?: {
      parentWindow?: BrowserWindow
      signal?: AbortSignal
      confirmedPreview?: {
        server: string
        orgId: string
        orgName: string
        checked: boolean
        plainHttp: boolean
      }
    },
  ): Promise<{ saved: boolean; cancelled?: boolean; error?: string }> => {
    const result = await enterprise.joinOrganisation(serverInput, async (org, server, check, orgId) => {
      const expected = options?.confirmedPreview
      if (
        expected !== undefined
        && org === expected.orgName
        && server === expected.server
        && check.checked === expected.checked
        && check.plainHttp === expected.plainHttp
        && orgId === expected.orgId
      ) {
        return true
      }
      const zh = isChineseLocale()
      const securityNote = !check.checked
        ? (zh ? '（当前地址未附带公钥校验码，请确认地址来自管理员/IT）' : ' (No verification code in URL; verify this address came from your IT administrator.)')
        : check.plainHttp
          ? (zh ? '（HTTP 明文连接，已附带公钥校验码）' : ' (Plain HTTP with verification code.)')
          : (zh ? '（HTTPS 连接，已核验组织公钥校验码）' : ' (HTTPS with verified organisation key check code.)')
      const detail = (zh
        ? `会在浏览器里打开 ${server} 的登录页，使用你的企业账号登录。登录成功后客户端会重启并应用组织配置的模型、插件与工具权限，企业数据与个人数据完全隔离。`
        : `Your browser will open the sign-in page at ${server} for your organisation account. After signing in, the client restarts with organisation models, plugins, and policies, isolated from your personal data.`) + securityNote
      const response = await openShellConfirmModal({
        title: zh ? '加入企业组织' : 'Join organisation',
        message: zh ? `确认加入「${org}」？` : `Join "${org}"?`,
        badge: server,
        detail,
        buttons: [
          { label: zh ? '取消' : 'Cancel', variant: 'secondary' },
          { label: zh ? '继续并在浏览器登录' : 'Continue in browser', variant: 'primary' },
        ],
        defaultId: 1,
        cancelId: 0,
        ...(options?.parentWindow !== undefined ? { parentWindow: options.parentWindow } : {}),
      })
      return response === 1
    }, options?.signal)
    if (result.ok) {
      broadcastStatus()
      return { saved: true }
    }
    return {
      saved: false,
      ...(result.cancelled === true ? { cancelled: true } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  }

  const confirmAndSignOutOrganisation = async (skipConfirm = false): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> => {
    if (signingOut || signOutPrompting) return { ok: false, error: 'Sign-out already in progress' }
    if (enterprise.source.kind !== 'server') return { ok: false, error: 'Not in server mode' }
    const entStatus = enterprise.status()
    const zh = isChineseLocale()
    const leaving = entStatus.joined === true
    const organization = entStatus.organization ?? entStatus.available ?? ''
    if (!skipConfirm) {
      signOutPrompting = true
      let answer = 0
      try {
        answer = await openShellConfirmModal({
          tone: 'danger',
          title: leaving ? (zh ? '离开组织' : 'Leave organisation') : (zh ? '退出企业账号' : 'Sign out'),
          message: leaving
            ? (zh ? `确定离开组织「${organization}」？` : `Leave "${organization}"?`)
            : (zh ? `确定退出「${organization}」企业账号？` : `Sign out of "${organization}"?`),
          detail: leaving
            ? (zh
              ? '将退出企业账号，移除组织下发的模型凭据、插件配置与 Skill，并重启客户端回到启动引导页，可重新选择个人使用或加入其他组织。企业的会话记录仍保留在本机。'
              : 'This signs you out, removes organisation credentials, plugin settings, and skills, and restarts to the start guide so you can choose personal use or join another organisation. Existing sessions stay on this computer.')
            : (zh
              ? '将退出企业账号并清理组织下发的配置与凭据，重启后需重新登录企业账号。'
              : 'This signs you out and clears organisation configuration and credentials. You will need to sign in again after restart.'),
          buttons: [
            { label: zh ? '取消' : 'Cancel', variant: 'secondary' },
            { label: leaving ? (zh ? '离开组织' : 'Leave organisation') : (zh ? '退出账号' : 'Sign out'), variant: 'danger' },
          ],
          defaultId: 0,
          cancelId: 0,
        })
      } finally {
        signOutPrompting = false
      }
      if (answer !== 1) return { ok: true, cancelled: true }
    }
    signingOut = true
    try {
      unregisterEmergencyStopShortcut()
      await stopDeviceRunPoller()
      enterprise.stop()
      await stopHostAndRecord('sign_out').catch(() => undefined)
      await enterprise.signOut()
      if (leaving) {
        settingsStore.patchSettings({ onboardingCompleted: false })
      }
      relaunchClient()
      return { ok: true }
    } catch (error) {
      signingOut = false
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const triggerEmergencyStop = (): Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }> => {
    if (inFlightEmergencyStop !== undefined) {
      return inFlightEmergencyStop
    }
    const execute = async (): Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }> => {
      let cancelled = 0
      emergencyStopActive = true
      try {
        const stopPollerPromise = stopDeviceRunPoller()
        activeDeviceRunAbort?.abort()
        const runningTask = activeDeviceRunTask
        if (runningTask !== undefined) {
          await Promise.race([
            runningTask.catch(() => undefined),
            new Promise<void>((resolveWait) => setTimeout(resolveWait, 3_500)),
          ])
        }
        await Promise.race([
          stopPollerPromise,
          new Promise<void>((resolveWait) => setTimeout(resolveWait, 1_000)),
        ])
        if (enterprise.active()) {
          const res = await enterprise.emergencyStopDeviceRuns('emergency_stop')
          cancelled = res.cancelled
          if (!res.ok || res.remainingActive > 0 || res.failedRunIds.length > 0) {
            emergencyStopLatched = true
            const detail = res.error
              ?? `emergency_stop_incomplete:remaining=${String(res.remainingActive)},failed=${String(res.failedRunIds.length)}`
            emergencyStopLastError = detail
            broadcastStatus()
            return { ok: false, cancelled, error: detail }
          }
        }
        emergencyStopLatched = false
        emergencyStopLastError = undefined
        broadcastStatus()
        return { ok: true, cancelled }
      } catch (error) {
        emergencyStopLatched = true
        const detail = error instanceof Error ? error.message : String(error)
        emergencyStopLastError = detail
        broadcastStatus()
        return { ok: false, cancelled, error: detail }
      }
    }
    const run = execute().finally(() => {
      if (inFlightEmergencyStop === run) {
        inFlightEmergencyStop = undefined
        emergencyStopActive = false
        syncDeviceRunPoller()
      }
    })
    inFlightEmergencyStop = run
    return run
  }

  const clearEmergencyStopLatchOnReenable = async (): Promise<{ readonly ok: boolean; readonly error?: string }> => {
    if (!emergencyStopLatched) return { ok: true }
    const res = await triggerEmergencyStop()
    return res.ok ? { ok: true } : { ok: false, ...(res.error !== undefined ? { error: res.error } : {}) }
  }

  const syncEmergencyStopShortcut = (): void => {
    unregisterEmergencyStopShortcut()
    if (!app.isReady() || !enterprise.active()) return
    const settings = settingsStore.loadSettings()
    if (settings.allowRemoteDispatch !== true && settings.computerNodeMode !== true) return
    const accel = settings.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT
    let registered = false
    try {
      registered = globalShortcut.register(accel, () => {
        void triggerEmergencyStop().then((res) => {
          if (!res.ok) console.warn('[pro] emergency stop shortcut failed:', res.error)
        })
      })
    } catch (_registerErr) {
      // Ignore invalid or OS-reserved global shortcut accelerators.
    }
    if (registered) registeredEmergencyShortcut = accel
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
      getResolvedSystemProxy: () => resolvedSystemProxy,
      setResolvedSystemProxy: (proxy) => { resolvedSystemProxy = proxy },
      getActiveHostProxySignature: () => activeHostProxySignature,
      getActiveHostRegistrySignature: () => activeHostRegistrySignature,
      getActiveDshHome: () => activeDshHome,
      computeEffectiveDshHome,
      getLastHostBaseEnv: () => lastHostBaseEnv,
      resolveResourceDirs,
      getActiveRuntimeAnchor: () => activeRuntimeAnchor,
      legacyScope,
      matchesLegacyTarget,
      refreshActiveAgentRuntime: (settings) => refreshActiveAgentRuntime(settings),
      clearLocalPythonCache: () => {
        cachedLocalPython = undefined
        localPythonWarmingKey = undefined
        localPythonWarmingPromise = undefined
      },
      inspectQuit: () => bridgeContext?.setHostUpdateControl.inspectQuit?.() ?? Promise.resolve(undefined),
      openShellConfirmModal,
      getAgentRuntimeRestartPending: () => agentRuntimeRestartPending,
      setAgentRuntimeRestartPending: (pending) => { agentRuntimeRestartPending = pending },
      warmLocalPythonObservation,
      getLocalPythonObservation,
      getActiveHostEffectivePython: () => activeHostEffectivePython,
      getActiveHostPrimaryRuntimeDir: () => activeHostPrimaryRuntimeDir,
      collectDesktopDiagnostics,
      copyDiagnosticsSummary,
      exportEnterpriseDiagnostics,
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
        if (changed) nodeModeRestartRequired = true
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

  const drainPendingDeepLinks = async (): Promise<void> => {
    if (drainingDeepLinks || !bridgeContext) return
    drainingDeepLinks = true
    try {
      while (pendingDeepLinks.length > 0) {
        const nextUrl = pendingDeepLinks.shift()
        if (!nextUrl) continue
        if (nextUrl.startsWith('dsmatrix://onboarding-enterprise')) {
          activeShellEnterprise = {}
          await openShellModal('enterprise')
          continue
        }
        if (nextUrl.startsWith('dsmatrix://')) {
          const result = await handleJoinOrganisation(nextUrl)
          if (result.saved) {
            relaunchClient()
            return
          }
          if (result.error) {
            const zh = isChineseLocale()
            await openShellConfirmModal({
              tone: 'error',
              title: zh ? '加入企业组织失败' : 'Failed to join organisation',
              message: zh ? '加入企业组织失败' : 'Failed to join organisation',
              detail: result.error,
              buttons: [{ label: zh ? '知道了' : 'OK', variant: 'primary' }],
              defaultId: 0,
              cancelId: 0,
            })
          }
        }
      }
    } finally {
      drainingDeepLinks = false
    }
  }

  return {
    version: desktopVersion,
    currentDshHome: () => activeDshHome,
    brandName: () => resolveBrandName(),
    singleInstance: {
      registerProtocol(focusPrimaryWindow, initialUrls) {
        if (initialUrls) {
          for (const url of initialUrls) {
            if (url.startsWith('dsmatrix://')) pendingDeepLinks.push(url)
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
            pendingDeepLinks.push(url)
            focusPrimaryWindow()
            void drainPendingDeepLinks()
          }
        }
        app.on('open-url', openUrlListener)
        if (pendingDeepLinks.length > 0 && bridgeContext) {
          focusPrimaryWindow()
          void drainPendingDeepLinks()
        }
      },
      onSecondInstance(argv, _workingDirectory, focusPrimaryWindow) {
        const deepLink = argv?.find((arg) => arg.startsWith('dsmatrix://'))
        if (deepLink) {
          pendingDeepLinks.push(deepLink)
          void drainPendingDeepLinks()
        }
        focusAndRaisePrimaryWindow(focusPrimaryWindow)
      },
    },
    async beforeBoot(options) {
      ensureLoopbackNoProxyEnv(process.env)
      diagnosticsRecorder.markMilestone('before_boot_start')
      activeBundledDshVersion = options.bundledDshVersion
      activePrimaryRuntimeDir = options.defaultPrimaryRuntime
      syncEnterprisePreBootControls()
      // Always finish any deferred enterprise knowledge wipe before Host starts,
      // even after the user has left the organisation or switched to personal mode.
      cleanupPendingKnowledgeWipe(join(clientHome, 'enterprise', 'dsh'))

      const pendingImport = hasPendingLegacyImport(clientHome)
      if (pendingImport && !matchesLegacyTarget(legacyScope(), computeEffectiveDshHome())) {
        clearPendingLegacyImport(clientHome)
        console.warn('[legacy-import] cancelled pending import because DSH_HOME overrides the destination')
      } else if (pendingImport) {
        showBootSplash(isChineseLocale() ? '正在导入旧版数据…' : 'Importing legacy data…')
        try {
          await runPendingLegacyImport({
            scope: legacyScope(),
            userHome,
            clientHome,
            chinese: isChineseLocale(),
            log: (line) => { console.info(line) },
          })
        } catch (error) {
          closeBootSplash()
          const zh = isChineseLocale()
          await openShellConfirmModal({
            tone: 'warning',
            title: zh ? '旧版数据导入未完成' : 'Legacy data import failed',
            message: zh ? '未能完成旧版数据导入，已保留当前数据继续启动' : 'Could not complete legacy import; starting with current data',
            detail: error instanceof Error ? error.message : String(error),
            buttons: [{ label: zh ? '继续启动' : 'Continue', variant: 'primary' }],
            defaultId: 0,
            cancelId: 0,
          })
        }
      }

      const hasSettingsFile = settingsStore.hasSettingsFile()
      let settings = settingsStore.loadSettings()

      // Authorize macOS Keychain BEFORE touching session.defaultSession (which spawns
      // Chromium's OSCryptAsync Keychain lookup and causes a second concurrent prompt).
      if (process.platform === 'darwin' && enterprise.needsStartupSecrets()) {
        closeBootSplash()
        for (;;) {
          try {
            await secretCodec()
            break
          } catch (error) {
            if (!(error instanceof CredentialEncryptionError)) throw error
            const zh = isChineseLocale()
            const canPersonal = enterprise.personalOption() !== undefined
            const needsRestart = error instanceof MacKeychainAccessError && error.restartRequired
            const primaryLabel = needsRestart ? (zh ? '重新启动' : 'Restart') : (zh ? '重试' : 'Retry')
            const buttons = canPersonal
              ? [zh ? '退出' : 'Quit', zh ? '切换到个人模式' : 'Switch to Personal Mode', primaryLabel]
              : [zh ? '退出' : 'Quit', primaryLabel]
            const primaryIndex = buttons.length - 1
            const res = await showNativePermissionBox({
              type: 'warning',
              title: resolveBrandName(),
              message: zh ? '需要钥匙串访问权限' : 'Keychain access required',
              detail: error.message,
              buttons,
              defaultId: primaryIndex,
              cancelId: 0,
            })
            if (res.response === primaryIndex) {
              if (needsRestart) {
                closeBootSplash()
                releaseBootKeepAlive()
                relaunchClient()
                return await new Promise<never>(() => {})
              }
              continue
            }
            if (canPersonal && res.response === 1) {
              await enterprise.choosePersonal(true)
              enterprise.reloadManagedSource()
              break
            }
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
        }
      }

      resolvedSystemProxy = await applyProxyToAllSessions(settings)
      activeEnterpriseCa = enterprise.activeEnterpriseCa()
      applyEnterpriseTlsToAllSessions()

      if (shouldShowOnboarding({
        hasSettingsFile,
        onboardingCompleted: settings.onboardingCompleted,
        enterpriseActive: enterprise.active(),
        joinable: true,
        skipOnboarding: process.env.DSH_PRO_SKIP_ONBOARDING === '1',
      })) {
        const choice = await openShellModal('onboarding')
        if (choice === 'personal') {
          settingsStore.patchSettings({ onboardingCompleted: true })
          settings = settingsStore.loadSettings()
        } else if (choice === 'enterprise') {
          settingsStore.patchSettings({ onboardingCompleted: true })
          enterprise.reloadManagedSource()
          syncEnterprisePreBootControls()
          activeEnterpriseCa = enterprise.activeEnterpriseCa()
          applyEnterpriseTlsToAllSessions()
          settings = settingsStore.loadSettings()
        } else {
          closeBootSplash()
          releaseBootKeepAlive()
          quitClient()
          return await new Promise<never>(() => {})
        }
      }

      if (enterprise.active()) {
        let readiness = await enterprise.prepare(false)
        for (let round = 0; round < 2 && enterprise.active(); round += 1) {
          if (readiness.kind === 'sign-in') {
            activeShellEnterprise = {
              serverUrl: readiness.server,
              orgName: readiness.organization,
              error: readiness.reason,
              reasonCode: readiness.reasonCode,
              personalAllowed: readiness.personalAllowed,
              lockedServer: true,
            }
            const choice = await openShellModal('enterprise')
            enterprise.reloadManagedSource()
            syncEnterprisePreBootControls()
            activeEnterpriseCa = enterprise.activeEnterpriseCa()
            applyEnterpriseTlsToAllSessions()
            if (enterprise.active()) {
              readiness = choice === 'enterprise' && enterprise.currentDesiredState() !== undefined
                ? { kind: 'ready' }
                : await enterprise.prepare(false)
            }
          }
          if (!enterprise.active() || readiness.kind === 'ready') break
          if (readiness.kind === 'blocked') {
            const decision = await promptEnterpriseBlockedRecovery({
              ...readiness,
              recoverableDeviceKey: round === 0 && readiness.recoverableDeviceKey === true,
            })
            if (decision === 'personal') {
              await enterprise.choosePersonal(true)
              enterprise.reloadManagedSource()
              break
            }
            if (decision === 'reset-sign-in' && round === 0) {
              enterprise.resetLocalCredentials()
              readiness = await enterprise.prepare(false)
              continue
            }
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
          if (readiness.kind === 'sign-in') {
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
        }
        if (enterprise.active() && readiness.kind !== 'ready') {
          closeBootSplash()
          releaseBootKeepAlive()
          quitClient()
          return await new Promise<never>(() => {})
        }
      }

      const dshHome = computeEffectiveDshHome()
      activeDshHome = dshHome
      const runtimePolicy = enterprise.active() ? enterprise.agentRuntimePolicy() : undefined
      const platformKey = currentRuntimePlatformKey()
      const customPkg = lookupAgentRuntimePackage(runtimePolicy, platformKey)
      if (customPkg?.url && customPkg.sha256) {
        await installEnterpriseCustomRuntime({
          clientHome,
          version: customPkg.sha256.slice(0, 12),
          url: customPkg.url,
          sha256: customPkg.sha256,
          fetchFn: electronOmitCredsFetch,
        }).catch((err: unknown) => { console.warn('[pro] custom agent runtime install failed:', err) })
      }
      const resolvedRuntime = refreshActiveAgentRuntime(settings, options.defaultPrimaryRuntime)
      lastEnterpriseRuntimeSig = enterpriseRuntimeSignature()

      showBootSplash(isChineseLocale() ? '正在启动，请稍候…' : 'Starting, please wait…')
      return {
        dshHome,
        primaryRuntime: resolvedRuntime?.effectivePrimaryRuntime ?? options.defaultPrimaryRuntime,
      }
    },
    async afterApplyRelease(options) {
      activeDshHome = options.dshHome
      activeBundledDshVersion = options.bundledDshVersion
      activeRuntimeAnchor = options.runtimeAnchor
      const settings = settingsStore.loadSettings()

      const webMigrationResult = migrateWebProfileToDesktop({
        dshHome: options.dshHome,
        mode: enterprise.active() ? 'enterprise' : 'personal-isolated',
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
      const ready = !managed || await enterprise.afterRuntimeReady().then(
        () => true,
        () => {
          console.warn('[legacy-import] enterprise runtime preparation failed; legacy plugin reinstall deferred until next launch')
          return false
        },
      )
      const state = managed ? enterprise.currentDesiredState() : null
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
        enterprise.startPolling((readiness) => {
          void handleEnterpriseRetired(readiness)
        })
        const managedUpdate = enterprise.managedUpdates()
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
    },
    hostLaunchOptions(base) {
      diagnosticsRecorder.markMilestone('host_launch_options')
      diagnosticsRecorder.noteHostSpawn()
      const settings = settingsStore.loadSettings()
      const dshHome = activeDshHome ?? computeEffectiveDshHome()
      const profileDir = resolveProfileDir(dshHome, DESKTOP_PROFILE)
      const networkConfig = buildPluginManagerOverlayConfig({
        enterpriseActive: enterprise.active(),
        chinese: isChineseLocale(),
        registryMode: settings.pluginRegistryMode ?? 'auto',
        registryUrl: settings.pluginRegistryUrl,
        userNpmRegistry: readUserNpmRegistry(userHome, profileDir, base.environment),
        existingConfig: readExistingPluginManagerPatchConfig(profileDir, dshHome),
      })

      const { workbenchPluginEntry, knowledgePluginEntry, enterpriseHostPluginEntry, bundledOverlayFile } = resolveResourceDirs()
      const policySnapshotPath = enterprise.active() ? syncPolicySnapshot() : undefined
      lastHostBaseEnv = { ...base.environment }
      const runtimeDir = activePrimaryRuntimeDir || base.primaryRuntime
      if (runtimeDir) {
        refreshActiveAgentRuntime(settings, runtimeDir)
      }
      const baseEnv: NodeJS.ProcessEnv = {
        ...base.environment,
        DSH_HOME: dshHome,
        DSH_TELEMETRY_DISABLED: '1',
      }
      const pluginGuardPath = resolvePluginManagerGuardPath(import.meta.url, process.resourcesPath, app.isPackaged)
      if (pluginGuardPath !== undefined) {
        baseEnv['DSH_PRO_PLUGIN_MANAGER_GUARD'] = pluginGuardPath
      } else {
        Reflect.deleteProperty(baseEnv, 'DSH_PRO_PLUGIN_MANAGER_GUARD')
      }
      const networkOverlay = runtimeNetworkEnv({
        proxyMode: settings.networkProxyMode ?? 'system',
        proxyUrl: settings.networkProxyUrl,
        systemProxy: resolvedSystemProxy,
        baseEnv,
      })
      const env: NodeJS.ProcessEnv = { ...baseEnv }
      for (const [key, value] of Object.entries(networkOverlay)) {
        if (value === undefined) Reflect.deleteProperty(env, key)
        else env[key] = value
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
      if (enterprise.active() && activeControlBridge !== undefined) {
        env[CONTROL_BRIDGE_SOCKET_ENV] = activeControlBridge.socketEndpoint
        env[CONTROL_BRIDGE_TOKEN_ENV] = activeControlBridge.token
      } else {
        Reflect.deleteProperty(env, CONTROL_BRIDGE_SOCKET_ENV)
        Reflect.deleteProperty(env, CONTROL_BRIDGE_TOKEN_ENV)
      }
      const activeDevId = enterprise.active() ? enterprise.currentDeviceId() : undefined
      if (activeDevId !== undefined) {
        env['DSMATRIX_DEVICE_ID'] = activeDevId
      } else {
        Reflect.deleteProperty(env, 'DSMATRIX_DEVICE_ID')
      }
      let launchEnv = env
      let runtimePatchFile: string | undefined
      if (activeAgentRuntime !== undefined) {
        const pathKeyForLaunch = readPathEnv(env)
        const effectiveDirForLaunch = activeAgentRuntime.effectivePrimaryRuntime
        const cachedProbe = cachedLocalPython !== undefined
          && cachedLocalPython.pathKey === pathKeyForLaunch
          && cachedLocalPython.runtimeDir === effectiveDirForLaunch
          ? cachedLocalPython.probe
          : undefined
        const runtimeEnv = buildAgentRuntimeLaunchEnv({
          state: activeAgentRuntime,
          baseEnv: env,
          ...(cachedProbe !== undefined ? { localPython: cachedProbe } : {}),
        })
        launchEnv = runtimeEnv.env
        activeHostEffectivePython = runtimeEnv.effectivePython
        runtimePatchFile = syncAgentRuntimeOverlayPatch(clientHome, runtimeEnv.effectivePython)
        if (runtimeEnv.localPython !== undefined) {
          const pathKey = readPathEnv(env)
          const effectiveDir = activeAgentRuntime.effectivePrimaryRuntime
          const canReuseOffice = cachedLocalPython !== undefined
            && cachedLocalPython.pathKey === pathKey
            && cachedLocalPython.runtimeDir === effectiveDir
            && cachedLocalPython.probe.kind === 'found'
            && runtimeEnv.localPython.kind === 'found'
            && cachedLocalPython.probe.path === runtimeEnv.localPython.path
          const existingCaps = canReuseOffice ? cachedLocalPython?.officeCapabilities : undefined
          const probeEnv = removePathEntries(env, resolvePythonBinDirs(effectiveDir))
          const officeCapabilities = existingCaps ?? (runtimeEnv.localPython.kind === 'found'
            ? probeLocalOfficeCapabilities(runtimeEnv.localPython.path, probeEnv)
            : undefined)
          const officeReady = officeCapabilities !== undefined
            ? officeCapabilities.word && officeCapabilities.excel && officeCapabilities.ppt
            : undefined
          cachedLocalPython = {
            pathKey,
            runtimeDir: effectiveDir,
            probe: runtimeEnv.localPython,
            ...(officeReady !== undefined ? { officeReady } : {}),
            ...(officeCapabilities !== undefined ? { officeCapabilities } : {}),
          }
        }
      } else {
        activeHostEffectivePython = undefined
        syncAgentRuntimeOverlayPatch(clientHome, 'missing')
      }
      const overlayInput: AssembleHostOverlaysInput = {
        clientHome,
        dshHome,
        profileDir,
        enterpriseActive: enterprise.active(),
        requiredPluginNames: (enterprise.currentDesiredState()?.plugins?.required ?? [])
          .filter(p => p.policy !== 'manual')
          .map(p => p.name),
        lockedOverlayPath: enterprise.lockedOverlayPath(),
        bundledOverlayFile,
        workbenchPluginEntry,
        knowledgePluginEntry,
        enterpriseHostPluginEntry,
        networkConfig,
        basePatchFiles: base.patchFiles,
        runtimePatchFile,
      }
      launchedLocalSecurityDisableNodeApi = enterprise.active()
        ? undefined
        : localSecurityDisableNodeApi(clientHome)
      const overlays = assembleHostOverlays(overlayInput)
      lastDesktopPluginsOverlayInput = {
        clientHome: overlayInput.clientHome,
        dshHome: overlayInput.dshHome,
        profileDir: overlayInput.profileDir,
        enterpriseActive: overlayInput.enterpriseActive,
        requiredPluginNames: overlayInput.requiredPluginNames,
        workbenchPluginEntry: overlayInput.workbenchPluginEntry,
        knowledgePluginEntry: overlayInput.knowledgePluginEntry,
        enterpriseHostPluginEntry: overlayInput.enterpriseHostPluginEntry,
      }
      hostOverlayTracker.recordLaunched(overlays.contentHash)
      const primaryRuntime = activeAgentRuntime?.effectivePrimaryRuntime ?? base.primaryRuntime
      activeHostPrimaryRuntimeDir = primaryRuntime
      activeHostProxySignature = networkProxySignature(normalizeDesktopProxyMode(settings.networkProxyMode), settings.networkProxyUrl, resolvedSystemProxy)
      activeHostRegistrySignature = pluginRegistrySignature(normalizePluginRegistryMode(settings.pluginRegistryMode), settings.pluginRegistryUrl)
      agentRuntimeRestartPending = false
      nodeModeRestartRequired = false
      return {
        environment: launchEnv,
        primaryRuntime,
        patchFiles: overlays.patchFiles,
        createOutputRedactor: createHostOutputRedactor,
      }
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
        version: `DSH v${activeBundledDshVersion}`,
        copyright: about.copyright,
        iconPath: context.appIconPath,
      })
      registerIpcHandlers()
      syncEmergencyStopShortcut()
      syncWindowBranding()
      syncTray()

      if (pendingDeepLinks.length > 0) {
        void drainPendingDeepLinks()
      }

      if (process.platform === 'win32') {
        const updatesDir = join(clientHome, 'updates')
        const pendingEval = evaluatePendingInstall({
          downloadDir: updatesDir,
          currentVersion: desktopVersion,
        })
        if (pendingEval.kind === 'stuck' && updater.getState().mandatory !== true) {
          const rec = pendingEval.record
          const zh = isChineseLocale()
          void openShellConfirmModal({
            tone: 'warning',
            title: zh ? '检测到未完成的更新安装' : 'Pending Update Installation Detected',
            message: zh
              ? `版本 v${rec.targetVersion} 的自动安装未能完成`
              : `Automatic installation of v${rec.targetVersion} did not complete`,
            detail: zh
              ? '安装程序可能被 Windows SmartScreen 或系统策略（AppLocker）拦截。你可以直接打开下载目录手动双击运行安装包完成升级。'
              : 'The installer may have been blocked by Windows SmartScreen or AppLocker. Open the download folder and run the installer manually to finish upgrading.',
            buttons: [
              { label: zh ? '打开下载目录手动安装' : 'Open Download Folder', variant: 'primary' },
              { label: zh ? '稍后处理' : 'Dismiss', variant: 'secondary' },
            ],
            defaultId: 0,
            cancelId: 1,
          }).then((choice) => {
            if (choice === 0) {
              if (existsSync(rec.installerFile)) shell.showItemInFolder(rec.installerFile)
              else void shell.openPath(updatesDir)
            }
            clearPendingInstall(updatesDir)
          }).catch(() => undefined)
        }
      }

      return {
        handleShellRequest(request) {
          let parsed: URL
          try {
            parsed = new URL(request.url)
          } catch {
            return undefined
          }
          if (parsed.protocol !== 'dsh-app:' || parsed.hostname !== 'shell') return undefined
          if (parsed.pathname === '/assets/welcome-brand.svg') {
            return new Response(PRO_WELCOME_BRAND_SVG, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } })
          }
          const route = parsed.pathname.replace(/^\/pro\//, '/').slice(1)
          const html = renderShellRouteHtml(route)
          if (html === undefined) return undefined
          const csp = extractShellPageCsp(html)
          return new Response(html, {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              ...(csp !== undefined ? { 'content-security-policy': csp } : {}),
            },
          })
        },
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
      const dshHome = activeDshHome ?? enterprise.dshHome()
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
        if (!initialWindowRaised) releaseBootKeepAlive()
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
      if (fatalErrorShowing) return true
      fatalErrorShowing = true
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
      activeShellError = { message: formatted.message, detail: formatted.detail }
      void openShellModal('error', { replace: true }).then(async (choice) => {
        if (choice === 'reset-proxy' || choice === 'disable-plugins' || choice === 'personal' || choice === 'replaced') {
          return
        }
        if (choice === 'quit' || !mainWindowRaised) {
          await stopHostAndRecord(choice === 'quit' ? 'fatal_quit' : 'fatal_dismissed').catch(() => undefined)
          releaseBootKeepAlive(true)
          quitClient()
        }
      }).finally(() => {
        fatalErrorShowing = false
        if (!initialWindowRaised) releaseBootKeepAlive()
      })
      return true
    },
    dispose() {
      closeBootSplash()
      if (bootKeepAliveReleaseTimer !== undefined) {
        clearTimeout(bootKeepAliveReleaseTimer)
        bootKeepAliveReleaseTimer = undefined
      }
      bootKeepAliveActive = false
      app.off('window-all-closed', keepAliveDuringBoot)
      app.off('browser-window-created', onBrowserWindowCreated)
      app.off('session-created', onSessionCreated)
      if (openUrlListener !== undefined) {
        app.off('open-url', openUrlListener)
        openUrlListener = undefined
      }
      powerMonitor.off('lock-screen', onPowerLockScreen)
      powerMonitor.off('unlock-screen', onPowerUnlockScreen)
      powerMonitor.off('suspend', onPowerSuspend)
      powerMonitor.off('resume', onPowerResume)
      managedSessions.clear()
      shellModals?.dispose()
      shellModals = undefined
      brandTitleGuard.disposeAll()
      devToolsGuard.dispose()
      brandedWindow?.off('focus', onMainWindowUserActivity)
      if (brandedWindow && !brandedWindow.isDestroyed()) {
        brandedWindow.webContents.off('before-input-event', onMainWindowUserActivity)
        brandedWindow.webContents.off('render-process-gone', onMainRenderProcessGone)
        brandedWindow.webContents.off('console-message', onMainConsoleMessage)
      }
      brandedWindow = undefined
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
