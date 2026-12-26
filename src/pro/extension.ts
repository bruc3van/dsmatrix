import { execFile } from 'node:child_process'
import { randomBytes, type X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  BrowserWindow,
  Menu,
  app,
  clipboard,
  dialog,
  ipcMain,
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
import { dump } from 'js-yaml'
import { API, isValidPluginPackageName } from '@dsmatrix/protocol'
import { rewriteBrandTitle } from '../workbench-plugin/client/shared/brand-title.ts'
import {
  buildAgentRuntimeDiagnosticsView,
  buildAgentRuntimeLaunchEnv,
  buildDeviceAgentRuntimeReport,
  cleanupLegacyAgentRuntime,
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
  clearBundledMarketUninstallRecord,
  inspectBundledMarketInstallation,
  PLUGIN_MARKET_BUNDLE,
  seatBundledMarketForDesktop,
  withdrawBundledPlugin,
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
  type DiagnosticsPreviewResult,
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
  applyDesiredState, cleanupPendingKnowledgeWipe, KNOWLEDGE_PACKAGE_NAME, KNOWLEDGE_PLUGIN_ID, readManagedRequiredPlugins, WORKBENCH_PLUGIN_ID,
} from './enterprise/reconcile.ts'
import {
  buildNodeCaEnv,
  normalizeTlsHost,
  verifyPeerCertificateAgainstCa,
  type ActiveEnterpriseCa,
} from './enterprise/tls-ca.ts'
import {
  mergeEnterpriseAndLocalSecurity,
  type LocalSecurityGuardrails,
} from '@dsmatrix/security-policy/catalog'
import {
  clearLocalSecurityAuditLogs,
  readRecentLocalSecurityEvents,
} from '../workbench-plugin/host/security/audit-log.ts'
import {
  readLocalSecurityGuardrails,
  writeLocalSecurityGuardrails,
} from '../workbench-plugin/host/security/policy-store.ts'
import { PRO_IPC } from './ipc-channels.ts'
import { isAllowedModalNavigationUrl, isAllowedModalSender, validateSkillSubmissionPayload } from './ipc-validation.ts'
import {
  clearPendingLegacyImport,
  clearRemovedLegacyPlugins,
  detectLegacyInstall,
  hasPendingLegacyImport,
  legacyTargetHome,
  listLegacyBackupDirs,
  readPendingPluginReinstall,
  readRemovedLegacyPlugins,
  requestLegacyImport,
  runPendingLegacyImport,
  type LegacyImportScope,
} from './migration/legacy-import.ts'
import { prepareLegacyPlugins, reinstallLegacyPlugins, restorePendingLegacyPlugins } from './migration/legacy-plugins.ts'
import { migrateWebProfileToDesktop } from './migration/web-to-desktop.ts'
import {
  applySessionProxy,
  buildPluginManagerOverlayConfig,
  networkProxySignature,
  normalizeDesktopProxyMode,
  normalizeDesktopProxyUrl,
  normalizePluginRegistryMode,
  normalizePluginRegistryUrl,
  parseElectronProxyResult,
  pluginRegistrySignature,
  readExistingPluginManagerPatchConfig,
  readUserNpmRegistry,
  redactPluginRegistryUrlForDisplay,
  redactProxyUrlForDisplay,
  removeRuntimeNetworkOverlayPatch,
  runtimeNetworkEnv,
  writeRuntimeNetworkOverlayPatch,
} from './network/index.ts'
import {
  PRO_WELCOME_BRAND_SVG,
  readPackageVersion,
  resolveKeychainRuntimeRoot,
  resolveResourceDirs,
  shellPreloadPath,
  writeAtomicFile,
} from './resources.ts'
import {
  FILES_AND_FOLDERS_SETTINGS_URL,
  createMacFolderAccessController,
  type ProtectedFolder,
} from './security/mac-folder-access.ts'
import { CredentialEncryptionError, MacKeychainAccessError, createPlatformSecretCodecManager, defaultOpenMacKeychain } from './security/secret-codec.ts'
import {
  renderBootSplashHtml,
  renderConfirmDialogHtml,
  renderEnterpriseLoginHtml,
  renderErrorHtml,
  renderOnboardingHtml,
  renderUpdateDialogHtml,
  resolveShellModalWindowPolicy,
  type ShellConfirmButton,
} from './shell-pages/index.ts'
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
  let lastEnterpriseRuntimeSig = ''
  let agentRuntimeRestartPending = false
  let liveAgentRuntimeSyncChain: Promise<void> = Promise.resolve()
  let lastHostBaseEnv: NodeJS.ProcessEnv | undefined
  let cachedLocalPython: { pathKey: string; runtimeDir: string; probe: LocalPythonProbe; officeReady?: boolean; officeCapabilities?: LocalOfficeCapabilities } | undefined
  let localPythonWarmingKey: string | undefined
  let localPythonWarmingPromise: Promise<void> | undefined
  let creatingBootstrapSession = false
  let shellEnterpriseConnecting = false
  let lastAutoCheckAttemptAt = 0
  const initialRaiseAttached = new WeakSet<BrowserWindow>()
  const mainRaiseAttached = new WeakSet<BrowserWindow>()
  let resolvedSystemProxy: string | undefined
  let bridgeContext: ProBrandingBridgeContext | undefined
  const stopHostAndRecord = async (reason: string): Promise<void> => {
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
  let shellWindow: BrowserWindow | undefined
  let shellWindowRoute: 'onboarding' | 'error' | 'enterprise' | 'update' | undefined
  let shellWindowReload: (() => void) | undefined
  let shellWindowSettle: ((value: string | null) => void) | undefined
  let activeShellError: { title?: string; message: string; detail?: string } = { message: '' }
  let activeShellEnterprise: { serverUrl?: string; orgName?: string; error?: string; reasonCode?: string; personalAllowed?: boolean; lockedServer?: boolean } = {}
  let shellEnterpriseAbort: AbortController | undefined
  const managedSessions = new Set<Electron.Session>()
  const pendingJoinConfirmations = new Map<string, {
    input: string
    server: string
    orgId: string
    orgName: string
    checked: boolean
    plainHttp: boolean
    expiresAt: number
  }>()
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
    allowPlaintextFallback: process.env.DSH_DESKTOP_ALLOW_PLAINTEXT_SECRETS === '1',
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
      const response = typeof net?.fetch === 'function'
        ? await net.fetch(typeof Request !== 'undefined' && input instanceof Request ? input : String(input), init)
        : await fetch(input, init)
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
      const target = (shellWindow && !shellWindow.isDestroyed())
        ? shellWindow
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
      mainWin.show()
    }
    if (modalWin && !modalWin.isDestroyed() && !modalWin.isVisible()) {
      modalWin.show()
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
    hostControl: () => bridgeContext?.setHostUpdateControl,
    stopRuntimeForUpdate: async () => {
      const mainWin = bridgeContext?.getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.hide()
      }
      await stopHostAndRecord('update')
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
      if (shellWindowRoute === 'update' && shellWindow && !shellWindow.isDestroyed()) {
        if (state.phase === 'downloading' && prevPhase === 'downloading') {
          const percent = Math.max(0, Math.min(100, Math.round(state.progress?.percent ?? 0)))
          const label = isChineseLocale() ? `正在下载 ${String(percent)}%…` : `Downloading ${String(percent)}%…`
          const width = `${String(Math.max(4, percent))}%`
          void shellWindow.webContents.executeJavaScript(
            `(() => { const fill = document.getElementById('progress-fill'); if (fill) fill.style.width = ${JSON.stringify(width)}; const btn = document.getElementById('install-btn'); if (btn) btn.textContent = ${JSON.stringify(label)}; })();`,
          ).catch(() => undefined)
        } else {
          shellWindowReload?.()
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

  let lastAppliedBrandName: string | undefined

  const applyBrandTitle = (title: string): string => {
    const targetName = resolveBrandName()
    const rewritten = rewriteBrandTitle(title, targetName, lastAppliedBrandName)
    if (rewritten.matched) lastAppliedBrandName = targetName
    return rewritten.title
  }

  let brandedWindow: BrowserWindow | undefined
  const titleGuards = new Map<BrowserWindow, { enforce: () => void; cleanup: () => void }>()
  let splashWindow: BrowserWindow | undefined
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

  const releaseBootKeepAlive = (): void => {
    if (!bootKeepAliveActive) return
    bootKeepAliveActive = false
    if (bootKeepAliveReleaseTimer !== undefined) clearTimeout(bootKeepAliveReleaseTimer)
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
    if (win.isDestroyed() || win === splashWindow || win === shellWindow) return
    const enforceTitle = (): void => {
      if (win.isDestroyed()) return
      const next = applyBrandTitle(win.getTitle() || 'DeepSeek Harness')
      if (win.getTitle() !== next) win.setTitle(next)
    }
    if (!titleGuards.has(win)) {
      const handleTitleUpdated = (event: Electron.Event, title: string): void => {
        const next = applyBrandTitle(title)
        if (next !== title && !win.isDestroyed()) {
          event.preventDefault()
          win.setTitle(next)
        }
      }
      const cleanup = (): void => {
        titleGuards.delete(win)
        if (!win.isDestroyed()) {
          win.off('page-title-updated', handleTitleUpdated)
          win.off('show', enforceTitle)
          win.off('closed', cleanup)
          win.webContents.off('did-finish-load', enforceTitle)
        }
      }
      titleGuards.set(win, { enforce: enforceTitle, cleanup })
      win.on('page-title-updated', handleTitleUpdated)
      win.webContents.on('did-finish-load', enforceTitle)
      win.on('show', enforceTitle)
      win.once('closed', cleanup)
    }
    enforceTitle()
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
    if (initialWindowRaised || win.isDestroyed() || win === splashWindow || win === shellWindow) return
    const finishBoot = (): void => {
      closeBootSplash()
      releaseBootKeepAlive()
    }
    const raiseOnce = (): void => {
      if (initialWindowRaised || win.isDestroyed() || win === splashWindow || win === shellWindow) return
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
    const ev = details as unknown as { level?: unknown; message?: unknown }
    const level = typeof ev.level === 'string' || typeof ev.level === 'number' ? ev.level : legacyLevel
    const message = typeof ev.message === 'string' ? ev.message : typeof legacyMessage === 'string' ? legacyMessage : ''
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
    for (const [candidate, guard] of [...titleGuards.entries()]) {
      if (candidate.isDestroyed()) guard.cleanup()
      else guard.enforce()
    }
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

  const focusAndRaisePrimaryWindow = (): void => {
    bridgeContext?.focusPrimaryWindow()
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
        const saveTarget = (shellWindow && !shellWindow.isDestroyed() ? shellWindow : bridgeContext?.getMainWindow())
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
    const patchPath = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
    if (existsSync(patchPath)) {
      const backupPath = `${patchPath}.backup-${String(Date.now())}`
      renameSync(patchPath, backupPath)
      writeAtomicFile(patchPath, '[]\n')
    }
    if (enterprise.active()) {
      const cached = enterprise.currentDesiredState()
      const { workbenchPluginEntry } = resolveResourceDirs()
      if (cached !== undefined) {
        applyDesiredState(cached, {
          dshHome,
          lockedOverlayPath: enterprise.lockedOverlayPath(),
          skillBlobsDir: enterprise.skillBlobsDir(),
          policyPluginAvailable: workbenchPluginEntry !== undefined,
          ...(enterprise.source.kind === 'server' ? { serverUrl: enterprise.source.enrollment.server } : {}),
          chinese: isChineseLocale,
        })
      }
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
    const candidateParent = options.parentWindow
      ?? (shellWindow && !shellWindow.isDestroyed() ? shellWindow : undefined)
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

  // Serialize shell modal close-and-mount transitions so concurrent replace:true calls
  // cannot overlap dynamic ipcMain.handle registration for the same modal channels.
  let shellModalMountChain: Promise<void> = Promise.resolve()

  const openShellModal = async (
    route: 'onboarding' | 'error' | 'enterprise' | 'update',
    options: { readonly replace?: boolean } = {},
  ): Promise<string | null> => {
    let releaseMount!: () => void
    const prevMount = shellModalMountChain
    shellModalMountChain = new Promise<void>((resolve) => { releaseMount = resolve })
    await prevMount

    let choicePromise: Promise<string | null>
    try {
      const mainWindow = bridgeContext?.getMainWindow()
      const hasMainWindow = mainWindow !== undefined && !mainWindow.isDestroyed()
      if (shellWindow && !shellWindow.isDestroyed()) {
        if (options.replace === true) {
          const previous = shellWindow
          const previousSettle = shellWindowSettle
          shellWindowSettle = undefined
          previousSettle?.('replaced')
          await new Promise<void>((resolveClosed) => {
            previous.once('closed', () => resolveClosed())
            previous.close()
          })
        } else {
          bringWindowToFront(shellWindow)
          return 'busy'
        }
      }
      if (!hasMainWindow) {
        acquireBootKeepAlive()
      }
      const useCustomProtocol = bridgeContext !== undefined
      const shellPagesDir = join(clientHome, '.shell-pages')
      if (!useCustomProtocol) {
        mkdirSync(shellPagesDir, { recursive: true })
      }
      const resolvedShellPagesDir = !useCustomProtocol && existsSync(shellPagesDir)
        ? realpathSync.native(shellPagesDir)
        : shellPagesDir
      const tempHtmlPath = join(resolvedShellPagesDir, `${route}.html`)
      const allowedRouteUrl = useCustomProtocol
        ? `dsh-app://shell/pro/${route}`
        : pathToFileURL(tempHtmlPath).href
      const ignoreAbortedNavigation = (error: unknown): void => {
        const code = (error as { code?: unknown } | undefined)?.code
        if (code === 'ERR_ABORTED') return
        console.warn(`[pro] shell modal ${route} load failed:`, error)
      }
      const computeContentSize = (): { readonly width: number; readonly height: number } => {
        if (route === 'onboarding') return { width: 820, height: 560 }
        if (route === 'update') {
          const state = updater.getState()
          const hasNotes = Boolean(state.info?.notes?.trim())
          if (hasNotes) {
            const extra = (state.mandatory ? 24 : 0) + (state.error ? 44 : 0)
            return { width: 520, height: 480 + extra }
          }
          const height = 220
            + (state.mandatory ? 36 : 0)
            + (state.error ? 56 : 0)
            + (state.phase === 'restartRequired' ? 52 : 0)
            + (state.phase === 'downloading' ? (state.mandatory === true ? 20 : 56) : 0)
          return { width: 520, height }
        }
        if (route === 'error') {
          const hasDetail = Boolean(activeShellError.detail?.trim())
          return { width: 520, height: hasDetail ? 460 : 340 }
        }
        const hasEnterpriseError = Boolean(activeShellEnterprise.error?.trim())
        return { width: 480, height: hasEnterpriseError ? 360 : 290 }
      }
      const loadCurrentRoute = (win: BrowserWindow): void => {
        if (win.isDestroyed()) return
        const nextSize = computeContentSize()
        win.setContentSize(nextSize.width, nextSize.height)
        if (!useCustomProtocol) {
          const html = renderShellRouteHtml(route) ?? ''
          writeAtomicFile(tempHtmlPath, html)
        }
        void win.loadURL(allowedRouteUrl).catch(ignoreAbortedNavigation)
      }

      choicePromise = new Promise((resolveChoice) => {
      creatingInternalWindow = true
      let win: BrowserWindow
      try {
        const { width, height } = computeContentSize()
        const windowPolicy = resolveShellModalWindowPolicy({
          route,
          hasMainWindow,
          mandatoryUpdate: route === 'update' && updater.getState().mandatory === true,
        })
        win = new BrowserWindow({
          width,
          height,
          useContentSize: true,
          resizable: false,
          minimizable: windowPolicy.minimizable,
          maximizable: windowPolicy.maximizable,
          skipTaskbar: false,
          show: false,
          autoHideMenuBar: true,
          title: resolveBrandName(),
          backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff',
          modal: windowPolicy.modal,
          ...(windowPolicy.attachParent && mainWindow !== undefined ? { parent: mainWindow } : {}),
          webPreferences: {
            preload: shellPreloadPath(import.meta.url),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged || !enterprise.active(),
          },
        })
        shellWindow = win
        shellWindowRoute = route
        shellWindowReload = () => { loadCurrentRoute(win) }
      } finally {
        creatingInternalWindow = false
      }
      win.removeMenu()
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (route === 'update') {
          try {
            const parsed = new URL(url)
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
              void shell.openExternal(parsed.toString()).catch(() => undefined)
            }
          } catch {
            // ignore malformed link
          }
        }
        return { action: 'deny' }
      })
      win.webContents.on('will-navigate', (event, targetUrl) => {
        if (!isAllowedModalNavigationUrl(targetUrl, allowedRouteUrl)) event.preventDefault()
      })
      win.once('ready-to-show', () => {
        if (!win.isDestroyed()) bringWindowToFront(win)
      })
      let settled = false
      const settle = (value: string | null): void => {
        if (settled) return
        settled = true
        if (shellWindowSettle === settle) shellWindowSettle = undefined
        resolveChoice(value)
      }
      shellWindowSettle = settle
      const assertModalSender = (event: IpcMainInvokeEvent): void => {
        if (!isAllowedModalSender({
          sender: event.sender,
          senderFrame: event.senderFrame,
          expectedWebContents: win.webContents,
          expectedMainFrame: win.webContents.mainFrame,
          allowedUrlPrefix: allowedRouteUrl,
        })) {
          throw new Error('pro-shell: rejected IPC from unknown modal sender')
        }
      }

      const channels = [
        PRO_IPC.shellOnboardingChoose,
        PRO_IPC.shellOnboardingJoin,
        PRO_IPC.shellErrorAction,
        PRO_IPC.shellEnterpriseConnect,
        PRO_IPC.shellEnterpriseCancel,
        PRO_IPC.shellEnterpriseSwitchPersonal,
        PRO_IPC.shellUpdateInstall,
        PRO_IPC.shellUpdateLater,
      ]

      ipcMain.handle(PRO_IPC.shellOnboardingChoose, (event: IpcMainInvokeEvent, choice: unknown) => {
        assertModalSender(event)
        if (typeof choice === 'string') {
          settle(choice)
          if (!win.isDestroyed()) win.close()
          return true
        }
        return false
      })
      ipcMain.handle(PRO_IPC.shellOnboardingJoin, async (event: IpcMainInvokeEvent, serverInput: unknown) => {
        assertModalSender(event)
        const trimmed = typeof serverInput === 'string' ? serverInput.trim() : ''
        const joined = await handleJoinOrganisation(trimmed, { parentWindow: win })
        if (joined.saved) {
          settingsStore.patchSettings({ onboardingCompleted: true })
          settle('enterprise')
          if (!win.isDestroyed()) win.close()
          return { saved: true }
        }
        return {
          saved: false,
          ...(joined.cancelled === true ? { cancelled: true } : {}),
          ...(joined.error !== undefined ? { error: joined.error } : {}),
        }
      })
      ipcMain.handle(PRO_IPC.shellErrorAction, async (event: IpcMainInvokeEvent, action: unknown) => {
        assertModalSender(event)
        if (action === 'reset-proxy') {
          settingsStore.patchSettings({ networkProxyMode: 'system' }, ['networkProxyUrl'])
          resolvedSystemProxy = await applyProxyToAllSessions(settingsStore.loadSettings())
          settle('reset-proxy')
          if (!win.isDestroyed()) win.close()
          relaunchClient()
          return true
        }
        if (action === 'disable-plugins') {
          disableThirdPartyPluginsSafely()
          settle('disable-plugins')
          if (!win.isDestroyed()) win.close()
          relaunchClient()
          return true
        }
        if (action === 'diagnostics-or-switch') {
          const zh = isChineseLocale()
          if (enterprise.active() && enterprise.personalOption()) {
            const answer = await openShellConfirmModal({
              title: zh ? '故障恢复' : 'Recovery options',
              message: zh ? '选择恢复方式' : 'Choose recovery option',
              buttons: [
                { label: zh ? '取消' : 'Cancel', variant: 'secondary' },
                { label: zh ? '导出诊断包' : 'Export diagnostics', variant: 'secondary' },
                { label: zh ? '切换到个人模式' : 'Switch to personal mode', variant: 'primary' },
              ],
              defaultId: 1,
              cancelId: 0,
              parentWindow: win,
            })
            if (answer === 2) {
              await enterprise.choosePersonal(true)
              settle('personal')
              if (!win.isDestroyed()) win.close()
              relaunchClient()
              return true
            }
            if (answer !== 1) return false
          }
          await exportEnterpriseDiagnostics({
            privacyLevel: enterprise.active() ? 'enterprise-it' : 'anonymous',
            includeProbes: true,
          })
          return true
        }
        return false
      })
      ipcMain.handle(PRO_IPC.shellEnterpriseCancel, (event: IpcMainInvokeEvent) => {
        assertModalSender(event)
        shellEnterpriseAbort?.abort()
        return { ok: true }
      })
      ipcMain.handle(PRO_IPC.shellEnterpriseConnect, async (event: IpcMainInvokeEvent, serverInput: unknown) => {
        assertModalSender(event)
        if (shellEnterpriseConnecting) {
          return { ok: false }
        }
        shellEnterpriseConnecting = true
        const ac = new AbortController()
        shellEnterpriseAbort = ac
        try {
          const trimmed = typeof serverInput === 'string' ? serverInput.trim() : ''
          if (enterprise.active() && (trimmed === '' || trimmed === activeShellEnterprise.serverUrl)) {
            const retryOnly = activeShellEnterprise.reasonCode === 'clock_skew'
            const nextReadiness = await enterprise.prepare(true, ac.signal, retryOnly ? { retryOnly: true } : undefined)
            if (nextReadiness.kind === 'ready') {
              settle('enterprise')
              if (!win.isDestroyed()) win.close()
              if (bridgeContext) {
                relaunchClient()
              }
              return { ok: true }
            }
            if (win.isDestroyed() || ac.signal.aborted || (nextReadiness.kind === 'sign-in' && nextReadiness.reasonCode === 'cancelled')) {
              return { ok: false, cancelled: true }
            }
            const errMsg = nextReadiness.kind === 'sign-in' || nextReadiness.kind === 'blocked'
              ? (nextReadiness.reason ?? (isChineseLocale() ? '企业认证未完成' : 'Organisation sign-in did not finish'))
              : undefined
            const nextReasonCode = nextReadiness.kind === 'sign-in' ? nextReadiness.reasonCode : undefined
            activeShellEnterprise = { ...activeShellEnterprise, error: errMsg, reasonCode: nextReasonCode }
            loadCurrentRoute(win)
            return { ok: false, error: errMsg }
          }
          if (!trimmed) {
            activeShellEnterprise = { ...activeShellEnterprise, error: isChineseLocale() ? '请输入企业服务地址或加入链接' : 'Enter an organisation server URL or join link', reasonCode: undefined }
            loadCurrentRoute(win)
            return { ok: false }
          }
          const joined = await handleJoinOrganisation(trimmed, { parentWindow: win, signal: ac.signal })
          if (joined.saved) {
            settingsStore.patchSettings({ onboardingCompleted: true })
            settle('enterprise')
            if (!win.isDestroyed()) win.close()
            if (bridgeContext) {
              relaunchClient()
            }
            return { ok: true }
          }
          if (joined.cancelled === true) {
            return { ok: false, cancelled: true }
          }
          activeShellEnterprise = { ...activeShellEnterprise, serverUrl: trimmed, error: joined.error, reasonCode: undefined }
          loadCurrentRoute(win)
          return { ok: false, error: joined.error }
        } finally {
          if (shellEnterpriseAbort === ac) shellEnterpriseAbort = undefined
          shellEnterpriseConnecting = false
        }
      })
      ipcMain.handle(PRO_IPC.shellEnterpriseSwitchPersonal, async (event: IpcMainInvokeEvent) => {
        assertModalSender(event)
        if (enterprise.active()) {
          const ok = await enterprise.choosePersonal(true)
          if (!ok) {
            activeShellEnterprise = {
              ...activeShellEnterprise,
              error: isChineseLocale() ? '组织策略禁止切换到个人模式' : 'Your organisation policy does not allow switching to Personal Mode',
            }
            loadCurrentRoute(win)
            return false
          }
        }
        settle('personal')
        if (!win.isDestroyed()) win.close()
        return true
      })
      ipcMain.handle(PRO_IPC.shellUpdateInstall, async (event: IpcMainInvokeEvent) => {
        assertModalSender(event)
        try {
          const state = updater.getState()
          if (state.phase === 'restartRequired') {
            const downloaded = updater.getDownloadedFile()
            if (downloaded) shell.showItemInFolder(downloaded)
            return { ok: true }
          }
          if (state.mandatory === true) {
            await updater.downloadAndInstall()
          } else if (state.phase === 'downloaded' || (state.phase === 'error' && state.failure === 'install')) {
            await updater.installDownloaded()
          } else {
            await updater.downloadInstaller()
            return { ok: true }
          }
          const nextPhase = updater.getState().phase
          if (nextPhase === 'restartRequired' || nextPhase === 'downloaded') {
            if (!win.isDestroyed()) loadCurrentRoute(win)
            return { ok: true }
          }
          settle('install')
          if (!win.isDestroyed()) win.close()
          return { ok: true }
        } catch (error) {
          restoreWindowsAfterUpdateFailure(win)
          if (!win.isDestroyed()) loadCurrentRoute(win)
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      })
      ipcMain.handle(PRO_IPC.shellUpdateLater, (event: IpcMainInvokeEvent) => {
        assertModalSender(event)
        const state = updater.getState()
        if (state.phase === 'restartRequired') {
          settle('restartRequired')
          if (!win.isDestroyed()) win.close()
          if (state.manualInstallReason !== 'mac-permission' || state.mandatory === true) {
            quitClient()
          }
          return true
        }
        if (state.mandatory === true) return false
        if (state.phase === 'downloading' || state.phase === 'downloaded') {
          settle('background')
          if (!win.isDestroyed()) win.close()
          return true
        }
        updater.dismiss()
        settle('later')
        if (!win.isDestroyed()) win.close()
        return true
      })

      win.once('closed', () => {
        if (route === 'enterprise') {
          shellEnterpriseAbort?.abort()
        }
        if (shellWindow === win) {
          shellWindow = undefined
          shellWindowRoute = undefined
          shellWindowReload = undefined
          shellWindowSettle = undefined
        }
        for (const ch of channels) ipcMain.removeHandler(ch)
        rmSync(tempHtmlPath, { force: true })
        settle(null)
      })
      loadCurrentRoute(win)
      })
    } finally {
      releaseMount()
    }
    return await choicePromise
  }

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

  const handleEnterpriseRetired = async (readiness: Readiness): Promise<void> => {
    syncPolicySnapshot()
    syncTray()
    broadcastStatus()
    if (signingOut || readiness.kind === 'ready' || enterpriseRetiring) return
    enterpriseRetiring = true
    try {
      await stopHostAndRecord('retired').catch(() => undefined)
      if (signingOut) return
      if (readiness.kind === 'sign-in') {
        activeShellEnterprise = {
          serverUrl: readiness.server,
          orgName: readiness.organization,
          error: readiness.reason,
          reasonCode: readiness.reasonCode,
          personalAllowed: readiness.personalAllowed,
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
      if (readiness.kind === 'blocked') {
        const zh = isChineseLocale()
        const buttons: ShellConfirmButton[] = readiness.personalAllowed === true
          ? [
              { label: zh ? '退出' : 'Quit', variant: 'secondary' },
              { label: zh ? '切换到个人模式' : 'Switch to personal mode', variant: 'primary' },
            ]
          : [{ label: zh ? '退出' : 'Quit', variant: 'primary' }]
        const answer = await openShellConfirmModal({
          tone: 'error',
          title: readiness.title,
          message: readiness.title,
          detail: readiness.reason,
          buttons,
          defaultId: buttons.length - 1,
          cancelId: 0,
        })
        if (readiness.personalAllowed === true && answer === 1) {
          await enterprise.choosePersonal(true)
          relaunchClient()
          return
        }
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

  const registerIpcHandlers = (): void => {
    if (ipcRegistered) return
    ipcRegistered = true

    ipcMain.handle(PRO_IPC.connectionStatusGet, (event) => {
      assertProductSender(event)
      return buildStatusSnapshot()
    })
    ipcMain.handle(PRO_IPC.connectionRestart, async (event) => {
      assertProductSender(event)
      relaunchClient()
      return { started: true }
    })
    ipcMain.handle(PRO_IPC.connectionSetNetworkProxy, async (event, payload: unknown) => {
      assertProductSender(event)
      const raw = (payload && typeof payload === 'object' ? payload : {}) as { mode?: unknown; url?: unknown }
      const mode = normalizeDesktopProxyMode(raw.mode)
      let normalizedUrl: string | undefined
      if (mode === 'custom') {
        normalizedUrl = normalizeDesktopProxyUrl(raw.url)
        if (normalizedUrl === undefined) {
          return { saved: false, error: isChineseLocale() ? '代理地址无效，需以 http:// 或 https:// 开头' : 'Invalid proxy URL' }
        }
      }
      settingsStore.patchSettings({
        networkProxyMode: mode,
        ...(mode === 'custom' && normalizedUrl !== undefined ? { networkProxyUrl: normalizedUrl } : {}),
      })
      const next = settingsStore.loadSettings()
      resolvedSystemProxy = await applyProxyToAllSessions(next)
      const nextProxySig = networkProxySignature(normalizeDesktopProxyMode(next.networkProxyMode), next.networkProxyUrl, resolvedSystemProxy)
      const restartRequired = activeHostProxySignature !== undefined && nextProxySig !== activeHostProxySignature
      diagnosticsRecorder.record({ category: 'network', level: 'info', code: 'proxy_changed', message: `mode=${mode} restartRequired=${String(restartRequired)}` })
      broadcastStatus()
      return {
        saved: true,
        networkProxyMode: next.networkProxyMode,
        networkProxyUrl: redactProxyUrlForDisplay(next.networkProxyUrl),
        resolvedSystemProxy,
        applied: !restartRequired,
        restartRequired,
      }
    })
    ipcMain.handle(PRO_IPC.connectionSetPluginRegistry, (event, payload: unknown) => {
      assertProductSender(event)
      if (enterprise.active()) {
        return {
          saved: false,
          error: isChineseLocale()
            ? '企业模式下由组织策略管理插件源'
            : 'Plugin registry is managed by your organisation',
        }
      }
      const raw = (payload && typeof payload === 'object' ? payload : {}) as { mode?: unknown; url?: unknown }
      const mode = normalizePluginRegistryMode(raw.mode)
      let normalizedUrl: string | undefined
      if (mode === 'custom') {
        normalizedUrl = normalizePluginRegistryUrl(raw.url)
        if (normalizedUrl === undefined) {
          return { saved: false, error: isChineseLocale() ? 'npm 源地址无效' : 'Invalid registry URL' }
        }
      }
      settingsStore.patchSettings({
        pluginRegistryMode: mode,
        ...(mode === 'custom' && normalizedUrl !== undefined ? { pluginRegistryUrl: normalizedUrl } : {}),
      })
      const next = settingsStore.loadSettings()
      const dshHome = activeDshHome ?? computeEffectiveDshHome()
      const profileDir = join(dshHome, 'profiles', 'desktop')
      const networkConfig = buildPluginManagerOverlayConfig({
        enterpriseActive: false,
        chinese: isChineseLocale(),
        registryMode: next.pluginRegistryMode ?? 'auto',
        registryUrl: next.pluginRegistryUrl,
        userNpmRegistry: readUserNpmRegistry(userHome, profileDir, lastHostBaseEnv ?? process.env),
        existingConfig: readExistingPluginManagerPatchConfig(profileDir, dshHome),
      })
      if (networkConfig !== undefined) writeRuntimeNetworkOverlayPatch(clientHome, networkConfig)
      else removeRuntimeNetworkOverlayPatch(clientHome)
      const nextRegistrySig = pluginRegistrySignature(normalizePluginRegistryMode(next.pluginRegistryMode), next.pluginRegistryUrl)
      const restartRequired = activeHostRegistrySignature !== undefined && nextRegistrySig !== activeHostRegistrySignature
      diagnosticsRecorder.record({ category: 'plugin', level: 'info', code: 'registry_changed', message: `mode=${mode} restartRequired=${String(restartRequired)}` })
      broadcastStatus()
      return {
        saved: true,
        pluginRegistryMode: next.pluginRegistryMode,
        pluginRegistryUrl: redactPluginRegistryUrlForDisplay(next.pluginRegistryUrl),
        applied: !restartRequired,
        restartRequired,
      }
    })
    ipcMain.handle(PRO_IPC.connectionSetBundledMarket, (event, enabled: unknown) => {
      assertProductSender(event)
      if (enterprise.active()) {
        return {
          enabled: false,
          error: isChineseLocale()
            ? '企业模式下由组织策略管理插件市场'
            : 'Plugin market is managed by your organisation',
        }
      }
      const nextEnabled = enabled !== false
      settingsStore.patchSettings({ bundledMarketDisabled: !nextEnabled })
      const dshHome = activeDshHome ?? computeEffectiveDshHome()
      if (nextEnabled) {
        clearBundledMarketUninstallRecord(dshHome, 'desktop')
        const { bundledMarketDir } = resolveResourceDirs()
        const runtimeAnchor = activeRuntimeAnchor || join(app.getAppPath(), 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
        seatBundledMarketForDesktop({ dshHome, profileName: 'desktop', pluginDir: bundledMarketDir, runtimeAnchor })
      } else {
        withdrawBundledPlugin(dshHome, 'desktop')
      }
      broadcastStatus()
      return { enabled: nextEnabled }
    })
    ipcMain.handle(PRO_IPC.connectionSetTrayIcon, (event, enabled: unknown) => {
      assertProductSender(event)
      const nextEnabled = enabled !== false
      settingsStore.patchSettings({ trayIconEnabled: nextEnabled })
      broadcastStatus()
      return { saved: true, trayIconEnabled: nextEnabled }
    })
    ipcMain.handle(PRO_IPC.connectionGetLegacyImportInfo, async (event) => {
      assertProductSender(event)
      const scope = legacyScope()
      const root = legacyTargetHome(clientHome, scope)
      return {
        detection: matchesLegacyTarget(scope, activeDshHome ?? computeEffectiveDshHome())
          ? await detectLegacyInstall(userHome, scope)
          : null,
        backupDirs: listLegacyBackupDirs(root),
        removedPlugins: readRemovedLegacyPlugins(root),
      }
    })
    ipcMain.handle(PRO_IPC.connectionRequestLegacyImport, async (event, options: unknown) => {
      assertProductSender(event)
      const scope = legacyScope()
      if (!matchesLegacyTarget(scope, activeDshHome ?? computeEffectiveDshHome())) {
        return {
          started: false,
          error: isChineseLocale()
            ? '当前数据目录由 DSH_HOME 指定。请取消该环境变量并重启客户端后再同步。'
            : 'DSH_HOME overrides the data directory. Unset it and restart the client before syncing.',
        }
      }
      try {
        await requestLegacyImport(userHome, clientHome, scope, options, isChineseLocale())
      } catch (error) {
        return { started: false, error: error instanceof Error ? error.message : String(error) }
      }
      setImmediate(() => { relaunchClient() })
      return { started: true }
    })
    ipcMain.handle(PRO_IPC.connectionDismissRemovedPlugins, (event) => {
      assertProductSender(event)
      clearRemovedLegacyPlugins(legacyTargetHome(clientHome, legacyScope()))
      broadcastStatus()
      return { ok: true }
    })
    ipcMain.handle(PRO_IPC.agentRuntimeSetSource, async (event, source: unknown, rawOptions?: unknown) => {
      assertProductSender(event)
      if (enterprise.active()) {
        return {
          saved: false,
          error: isChineseLocale()
            ? '企业模式下由组织策略管理 Python 来源'
            : 'Python source is managed by your organisation',
        }
      }
      const confirmInPage = (rawOptions !== null && typeof rawOptions === 'object' ? (rawOptions as { confirmInPage?: unknown }).confirmInPage : undefined) === true
      const previous = settingsStore.loadSettings().agentPythonSource ?? 'auto'
      const normalized = source === 'auto' ? 'auto' : 'bundled'
      settingsStore.patchSettings({ agentPythonSource: normalized })
      refreshActiveAgentRuntime(settingsStore.loadSettings())
      cachedLocalPython = undefined
      broadcastStatus()
      let restartRequired = false
      let activeTasks = false
      if (previous !== normalized) {
        const quitState = await bridgeContext?.setHostUpdateControl.inspectQuit?.().catch(() => undefined)
        let shouldRestart = true
        if (quitState?.activeTasks === true) {
          if (confirmInPage) {
            shouldRestart = false
            activeTasks = true
          } else {
            const zh = isChineseLocale()
            const answer = await openShellConfirmModal({
              title: zh ? '切换 Python 来源' : 'Switch Python source',
              message: zh ? '立即重启以应用新的 Python 环境？' : 'Restart to apply the new Python environment?',
              detail: zh
                ? '当前有正在执行的 Agent 任务，立即重启将会中断这些任务。'
                : 'An Agent task is currently running. Restarting now will interrupt it.',
              buttons: [
                { label: zh ? '稍后重启' : 'Restart later', variant: 'secondary' },
                { label: zh ? '立即重启' : 'Restart now', variant: 'primary' },
              ],
              defaultId: 1,
              cancelId: 0,
            })
            shouldRestart = answer === 1
          }
        }
        if (shouldRestart) {
          setImmediate(() => { relaunchClient() })
        } else {
          restartRequired = true
          agentRuntimeRestartPending = true
          broadcastStatus()
        }
      }
      return {
        saved: true,
        needsInstall: false,
        ...(restartRequired ? { restartRequired: true } : {}),
        ...(activeTasks ? { activeTasks: true } : {}),
      }
    })
    ipcMain.handle(PRO_IPC.agentRuntimeRecheck, async (event) => {
      assertProductSender(event)
      cachedLocalPython = undefined
      localPythonWarmingKey = undefined
      localPythonWarmingPromise = undefined
      const state = refreshActiveAgentRuntime(settingsStore.loadSettings())
      if (state?.mode === 'local-first') {
        await warmLocalPythonObservation(state)
      }
      let restartRequired = agentRuntimeRestartPending
      if (state !== undefined && activeHostEffectivePython !== undefined) {
        const obs = getLocalPythonObservation(state)
        const nextEffective: 'bundled' | 'local' | 'missing' = state.mode === 'local-first' && obs.probe?.kind === 'found'
          ? 'local'
          : (state.bundledReady ? 'bundled' : 'missing')
        restartRequired = restartRequired || nextEffective !== activeHostEffectivePython || state.effectivePrimaryRuntime !== activeHostPrimaryRuntimeDir
      }
      if (restartRequired) agentRuntimeRestartPending = true
      broadcastStatus()
      enterprise.reportAgentRuntimeChange()
      return { ok: true, restartRequired }
    })
    ipcMain.handle(PRO_IPC.agentRuntimeCleanupLegacy, (event) => {
      assertProductSender(event)
      const removed = cleanupLegacyAgentRuntime(clientHome)
      broadcastStatus()
      return { ok: true, removed }
    })
    ipcMain.handle(PRO_IPC.agentRuntimeCopyInfo, async (event) => {
      assertProductSender(event)
      return await copyDiagnosticsSummary({ privacyLevel: 'anonymous', includeProbes: false })
    })
    ipcMain.handle(PRO_IPC.securityGetState, (event) => {
      assertProductSender(event)
      const isEnterprise = enterprise.active()
      const desired = isEnterprise ? enterprise.currentDesiredState() : undefined
      const enterpriseSecurity = desired?.security
      const { guardrails: localGuardrails } = readLocalSecurityGuardrails(clientHome)
      const effectivePolicy = mergeEnterpriseAndLocalSecurity(enterpriseSecurity, localGuardrails)
      return {
        enterprise: isEnterprise,
        locked: isEnterprise && enterpriseSecurity?.locked === true,
        localGuardrails,
        effectivePolicy,
        gatewayDlpSummary: enterpriseSecurity?.gatewayDlpSummary ?? null,
        recentEvents: readRecentLocalSecurityEvents(clientHome, 30),
      }
    })
    ipcMain.handle(PRO_IPC.securityUpdateLocal, (event, rawPatch?: unknown) => {
      assertProductSender(event)
      const isEnterprise = enterprise.active()
      const desired = isEnterprise ? enterprise.currentDesiredState() : undefined
      if (isEnterprise && desired?.security?.locked === true) {
        return { ok: false, error: 'locked_by_enterprise' }
      }
      const patch = rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch)
        ? rawPatch as Partial<LocalSecurityGuardrails>
        : {}
      const localGuardrails = writeLocalSecurityGuardrails(clientHome, patch)
      const effectivePolicy = mergeEnterpriseAndLocalSecurity(desired?.security, localGuardrails)
      return {
        ok: true,
        enterprise: isEnterprise,
        locked: false,
        localGuardrails,
        effectivePolicy,
        gatewayDlpSummary: desired?.security?.gatewayDlpSummary ?? null,
        recentEvents: readRecentLocalSecurityEvents(clientHome, 30),
      }
    })
    ipcMain.handle(PRO_IPC.securityClearLocalAudit, (event) => {
      assertProductSender(event)
      const removed = clearLocalSecurityAuditLogs(clientHome)
      return { ok: true, removed }
    })
    ipcMain.handle(PRO_IPC.diagnosticsPreview, async (event, rawOptions?: unknown): Promise<DiagnosticsPreviewResult> => {
      assertProductSender(event)
      try {
        const bundle = await collectDesktopDiagnostics(rawOptions)
        return {
          ok: true,
          summary: bundle.summaryMarkdown,
          privacyLevel: bundle.snapshot.privacyLevel,
          redaction: bundle.snapshot.redaction,
          probeSummary: bundle.probeSummary,
        }
      } catch (error) {
        const privacyLevel: DiagnosticsPrivacyLevel = enterprise.active() && rawOptions !== null && typeof rawOptions === 'object' && (rawOptions as { privacyLevel?: unknown }).privacyLevel === 'enterprise-it'
          ? 'enterprise-it'
          : 'anonymous'
        return {
          ok: false,
          summary: '',
          privacyLevel,
          redaction: { privacyLevel, totalRedactions: 0, counts: { secret: 0, path: 0, identity: 0, privateHost: 0, urlParam: 0, truncated: 0 }, excludedDataNotice: [] },
          probeSummary: { total: 0, ok: 0, failed: 0, skipped: 0 },
          error: error instanceof Error ? error.message : String(error),
        }
      }
    })
    ipcMain.handle(PRO_IPC.diagnosticsCopySummary, async (event, rawOptions?: unknown) => {
      assertProductSender(event)
      return await copyDiagnosticsSummary(rawOptions)
    })
    ipcMain.handle(PRO_IPC.diagnosticsExportBundle, async (event, rawOptions?: unknown) => {
      assertProductSender(event)
      return await exportEnterpriseDiagnostics(rawOptions)
    })
    for (const unsupported of [PRO_IPC.agentRuntimeImportZip, PRO_IPC.agentRuntimeInstallBuiltin, PRO_IPC.agentRuntimeRepair, PRO_IPC.agentRuntimeRemove]) {
      ipcMain.handle(unsupported, (event) => {
        assertProductSender(event)
        return { ok: false, error: isChineseLocale() ? '当前使用官方内置统一运行时' : 'Managed by the official bundled primary runtime' }
      })
    }
    ipcMain.handle(PRO_IPC.updateGetStatus, (event) => {
      assertProductSender(event)
      return updater.getState()
    })
    ipcMain.handle(PRO_IPC.updateCheck, async (event) => {
      assertProductSender(event)
      const state = await updater.checkForUpdates(true)
      return state.phase === 'available' && state.info ? { hasUpdate: true, info: state.info } : { hasUpdate: false }
    })
    ipcMain.handle(PRO_IPC.updateInstall, async (event) => {
      assertProductSender(event)
      try {
        const state = updater.getState()
        if (state.phase === 'restartRequired') {
          const downloaded = updater.getDownloadedFile()
          if (downloaded) shell.showItemInFolder(downloaded)
          return { started: true }
        }
        if (state.mandatory === true) await updater.downloadAndInstall()
        else if (state.phase === 'downloaded' || (state.phase === 'error' && state.failure === 'install')) await updater.installDownloaded()
        else await updater.downloadInstaller()
        return { started: true }
      } catch (error) {
        restoreWindowsAfterUpdateFailure()
        return { started: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.updateDismiss, (event) => {
      assertProductSender(event)
      updater.dismiss()
    })
    ipcMain.handle(PRO_IPC.enterpriseAction, async (event, action: unknown) => {
      assertProductSender(event)
      try {
        if (action === 'sync') {
          const wasFileMode = enterprise.status().mode === 'file'
          const outcome = await enterprise.checkNow()
          broadcastStatus()
          if (wasFileMode && outcome === 'unavailable' && enterprise.source.kind === 'file' && enterprise.source.state.wipe === true) {
            const zh = isChineseLocale()
            void handleEnterpriseRetired({
              kind: 'blocked',
              title: zh ? '此设备已停用' : 'This device was retired',
              reason: zh ? 'IT 管理员已移除这台设备的企业配置。' : 'Your IT administrator removed the organisation configuration from this device.',
            })
            return { ok: true }
          }
          if (outcome === 'applied' || outcome === 'unchanged') {
            return { ok: true }
          }
          const firstProblem = enterprise.status().problems[0]
          return {
            ok: false,
            error: firstProblem ?? (isChineseLocale() ? '同步企业配置失败，请检查网络或配置' : 'Failed to synchronise organisation configuration'),
          }
        }
        if (action === 'diagnostics') {
          return await exportEnterpriseDiagnostics({
            privacyLevel: enterprise.active() ? 'enterprise-it' : 'anonymous',
            includeProbes: true,
          })
        }
        if (action === 'sign-out') {
          return await confirmAndSignOutOrganisation(false)
        }
        if (action === 'sign-out-confirmed') {
          return await confirmAndSignOutOrganisation(true)
        }
        if (action === 'use-personal' || action === 'use-organisation') {
          const ok = await enterprise.choosePersonal(action === 'use-personal')
          if (ok) {
            relaunchClient()
          }
          return { ok }
        }
        return { ok: false, error: 'Unsupported action' }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseJoinPreview, async (event, server: unknown) => {
      assertProductSender(event)
      if (typeof server !== 'string') return { ok: false, error: 'Invalid server URL' }
      const preview = await enterprise.previewJoinOrganisation(server)
      if (!preview.ok) return preview
      const now = Date.now()
      for (const [token, item] of pendingJoinConfirmations.entries()) {
        if (item.expiresAt <= now) pendingJoinConfirmations.delete(token)
      }
      while (pendingJoinConfirmations.size >= 8) {
        const oldestKey = pendingJoinConfirmations.keys().next().value
        if (oldestKey === undefined) break
        pendingJoinConfirmations.delete(oldestKey)
      }
      const confirmationToken = randomBytes(16).toString('hex')
      pendingJoinConfirmations.set(confirmationToken, {
        input: server,
        server: preview.server,
        orgId: preview.organization.id,
        orgName: preview.organization.name,
        checked: preview.check.checked,
        plainHttp: preview.check.plainHttp,
        expiresAt: now + 5 * 60_000,
      })
      return { ...preview, confirmationToken }
    })
    ipcMain.handle(PRO_IPC.enterpriseJoin, async (event, server: unknown, joinOptions?: unknown) => {
      assertProductSender(event)
      if (typeof server !== 'string') return { saved: false, error: 'Invalid server URL' }
      const rawToken = joinOptions !== null && typeof joinOptions === 'object'
        ? (joinOptions as { confirmationToken?: unknown }).confirmationToken
        : undefined
      let confirmedPreview: {
        server: string
        orgId: string
        orgName: string
        checked: boolean
        plainHttp: boolean
      } | undefined
      if (typeof rawToken === 'string' && rawToken !== '') {
        const record = pendingJoinConfirmations.get(rawToken)
        pendingJoinConfirmations.delete(rawToken)
        if (record !== undefined && record.expiresAt > Date.now() && record.input === server) {
          confirmedPreview = {
            server: record.server,
            orgId: record.orgId,
            orgName: record.orgName,
            checked: record.checked,
            plainHttp: record.plainHttp,
          }
        }
      }
      const result = await handleJoinOrganisation(
        server,
        confirmedPreview !== undefined ? { confirmedPreview } : undefined,
      )
      if (result.saved) {
        relaunchClient()
      }
      return result
    })
    ipcMain.handle(PRO_IPC.enterpriseSkills, async (event) => {
      assertProductSender(event)
      try {
        return { ok: true, skills: await enterprise.companySkills() }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseSetSkill, async (event, payload: unknown) => {
      assertProductSender(event)
      const p = (payload && typeof payload === 'object' ? payload : {}) as { id?: unknown; installed?: unknown }
      if (typeof p.id !== 'string' || typeof p.installed !== 'boolean') return { saved: false, error: 'Invalid request' }
      try {
        const res = await enterprise.setCompanySkill(p.id, p.installed)
        return { saved: true, skills: res.skills, synced: res.synced }
      } catch (error) {
        return { saved: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseMcps, async (event) => {
      assertProductSender(event)
      try {
        return { ok: true, mcps: await enterprise.companyMcps() }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseSetMcp, async (event, payload: unknown) => {
      assertProductSender(event)
      const p = (payload && typeof payload === 'object' ? payload : {}) as { id?: unknown; installed?: unknown }
      if (typeof p.id !== 'string' || typeof p.installed !== 'boolean') return { saved: false, error: 'Invalid request' }
      try {
        const res = await enterprise.setCompanyMcp(p.id, p.installed)
        return { saved: true, mcps: res.mcps, synced: res.synced }
      } catch (error) {
        return { saved: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterprisePlugins, async (event) => {
      assertProductSender(event)
      try {
        return { ok: true, plugins: await enterprise.companyPlugins() }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseInstallPlugin, async (event, payload: unknown) => {
      assertProductSender(event)
      const p = (payload && typeof payload === 'object' ? payload : {}) as { name?: unknown }
      if (!isValidPluginPackageName(p.name)) return { installed: false, error: 'Invalid plugin name' }
      try {
        return await enterprise.installCompanyPlugin(p.name)
      } catch (error) {
        return { installed: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseRemovePlugin, async (event, payload: unknown) => {
      assertProductSender(event)
      const p = (payload && typeof payload === 'object' ? payload : {}) as { name?: unknown }
      if (!isValidPluginPackageName(p.name)) return { removed: false, error: 'Invalid plugin name' }
      try {
        return await enterprise.removeCompanyPlugin(p.name)
      } catch (error) {
        return { removed: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseInstallAllPlugins, async (event) => {
      assertProductSender(event)
      try {
        return { ok: true, ...(await enterprise.installAllPendingPlugins()) }
      } catch (error) {
        return { ok: false, attempted: 0, succeeded: 0, failed: 0, errors: [error instanceof Error ? error.message : String(error)] }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseQuotas, async (event) => {
      assertProductSender(event)
      try {
        const q = await enterprise.companyQuotas()
        return { ok: true, timeZone: q.timeZone, quotas: q.quotas }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseAccount, async (event) => {
      assertProductSender(event)
      try {
        return { ok: true, account: await enterprise.companyAccount() }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseRevokeDevice, async (event, id: unknown) => {
      assertProductSender(event)
      if (typeof id !== 'string') return { ok: false, error: 'Invalid device ID' }
      try {
        return { ok: true, account: await enterprise.revokeOwnDevice(id) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseChangePassword, async (event, payload: unknown) => {
      assertProductSender(event)
      const p = (payload && typeof payload === 'object' ? payload : {}) as { currentPassword?: unknown; newPassword?: unknown }
      if (typeof p.currentPassword !== 'string' || typeof p.newPassword !== 'string' || p.currentPassword.length > 1024 || p.newPassword.length > 1024) {
        return { ok: false, error: 'Invalid password payload' }
      }
      try {
        await enterprise.changeOwnPassword(p.currentPassword, p.newPassword)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseSkillSubmissions, async (event) => {
      assertProductSender(event)
      try {
        return { ok: true, submissions: await enterprise.companySkillSubmissions() }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseSubmitSkill, async (event, payload: unknown) => {
      assertProductSender(event)
      const validated = validateSkillSubmissionPayload(payload)
      if (!validated.ok) return { ok: false, error: validated.error }
      try {
        const submissions = await enterprise.submitCompanySkill(validated.value)
        return { ok: true, submissions }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle(PRO_IPC.enterpriseWithdrawSkillSubmission, async (event, id: unknown) => {
      assertProductSender(event)
      if (typeof id !== 'string' || id.trim() === '') return { ok: false, error: 'invalid_submission_id' }
      try {
        const submissions = await enterprise.withdrawCompanySkillSubmission(id.trim())
        return { ok: true, submissions }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.on(PRO_IPC.workbenchMounted, (event) => {
      try {
        assertProductSender(event)
        void macFolderAccess.onWebUiLoaded()
      } catch {
        // ignore unowned sender notifications
      }
    })
    ipcMain.on(PRO_IPC.workbenchOpenSettings, (event) => {
      try {
        assertProductSender(event)
        sendNavigate(enterprise.active() ? 'client' : 'connection')
      } catch {
        // ignore unowned sender notifications
      }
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
    brandName: () => 'DSMatrix',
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
        app.on('open-url', (event, url) => {
          event.preventDefault()
          if (url.startsWith('dsmatrix://')) {
            pendingDeepLinks.push(url)
            focusPrimaryWindow()
            void drainPendingDeepLinks()
          }
        })
        if (pendingDeepLinks.length > 0 && bridgeContext) {
          focusPrimaryWindow()
          void drainPendingDeepLinks()
        }
      },
      onSecondInstance(argv) {
        const deepLink = argv?.find((arg) => arg.startsWith('dsmatrix://'))
        if (deepLink) {
          pendingDeepLinks.push(deepLink)
          void drainPendingDeepLinks()
        }
        focusAndRaisePrimaryWindow()
      },
    },
    async beforeBoot(options) {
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
        if (enterprise.active() && readiness.kind === 'blocked') {
          const zh = isChineseLocale()
          const buttons: ShellConfirmButton[] = readiness.personalAllowed === true
            ? [
                { label: zh ? '退出' : 'Quit', variant: 'secondary' },
                { label: zh ? '切换到个人模式' : 'Switch to personal mode', variant: 'primary' },
              ]
            : [{ label: zh ? '退出' : 'Quit', variant: 'primary' }]
          const answer = await openShellConfirmModal({
            tone: 'error',
            title: readiness.title,
            message: readiness.title,
            detail: readiness.reason,
            buttons,
            defaultId: buttons.length - 1,
            cancelId: 0,
          })
          if (readiness.personalAllowed === true && answer === 1) {
            await enterprise.choosePersonal(true)
            enterprise.reloadManagedSource()
          } else {
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
        }
        if (enterprise.active() && readiness.kind === 'sign-in') {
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

      migrateWebProfileToDesktop({
        dshHome: options.dshHome,
        mode: enterprise.active() ? 'enterprise' : 'personal-isolated',
      })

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
        const profileDir = join(options.dshHome, 'profiles', 'desktop')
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
      const profileDir = join(dshHome, 'profiles', 'desktop')
      const networkConfig = buildPluginManagerOverlayConfig({
        enterpriseActive: enterprise.active(),
        chinese: isChineseLocale(),
        registryMode: settings.pluginRegistryMode ?? 'auto',
        registryUrl: settings.pluginRegistryUrl,
        userNpmRegistry: readUserNpmRegistry(userHome, profileDir, base.environment),
        existingConfig: readExistingPluginManagerPatchConfig(profileDir, dshHome),
      })

      const { workbenchPluginEntry, knowledgePluginEntry, bundledOverlayFile } = resolveResourceDirs()
      const pluginsOverlayPath = join(clientHome, 'desktop-plugins-overlay.patch.yml')
      const insertEntries: Array<Record<string, unknown>> = []
      if (workbenchPluginEntry !== undefined) {
        insertEntries.push({
          id: WORKBENCH_PLUGIN_ID,
          name: workbenchPluginEntry.replaceAll('\\', '/'),
          config: { clientHome, enterprise: enterprise.active() },
        })
      }
      const hasInstalledMarketKnowledge = existsSync(join(dshHome, 'node_modules', ...KNOWLEDGE_PACKAGE_NAME.split('/')))
        || existsSync(join(profileDir, 'node_modules', ...KNOWLEDGE_PACKAGE_NAME.split('/')))
      const marketKnowledgeRequired = hasInstalledMarketKnowledge || (enterprise.active()
        && (enterprise.currentDesiredState()?.plugins?.required ?? []).some(p => p.name === KNOWLEDGE_PACKAGE_NAME))
      if (knowledgePluginEntry !== undefined && !marketKnowledgeRequired) {
        insertEntries.push({ id: KNOWLEDGE_PLUGIN_ID, name: knowledgePluginEntry.replaceAll('\\', '/'), disabled: true })
      }
      const pluginOverlayRows: unknown[] = insertEntries.length > 0 ? [{ insert: insertEntries }] : []
      if (!enterprise.active()) {
        const { guardrails: localGuardrails } = readLocalSecurityGuardrails(clientHome)
        if (localGuardrails.protectSensitiveRead || localGuardrails.promptRemotePlaintextHttp) {
          pluginOverlayRows.push({ id: 'ptc-runtime', disabled: false, config: { disableNodeApi: true } })
        }
      }
      const patchFiles: string[] = []
      if (bundledOverlayFile) patchFiles.push(bundledOverlayFile)
      if (networkConfig !== undefined) {
        patchFiles.push(writeRuntimeNetworkOverlayPatch(clientHome, networkConfig))
      }
      if (pluginOverlayRows.length > 0) {
        writeAtomicFile(pluginsOverlayPath, `# Generated by DSMatrix on launch\n${dump(pluginOverlayRows, { lineWidth: -1 })}`)
        patchFiles.push(pluginsOverlayPath)
      }
      if (enterprise.active()) {
        const lockedOverlay = enterprise.lockedOverlayPath()
        if (!existsSync(lockedOverlay)) {
          writeAtomicFile(lockedOverlay, '[]\n')
        }
        patchFiles.push(lockedOverlay)
      }
      for (const existing of base.patchFiles ?? []) {
        if (!patchFiles.includes(existing)) patchFiles.push(existing)
      }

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
      applyCaEnvToTarget(env)
      if (policySnapshotPath !== undefined) {
        env[DESKTOP_PLUGIN_POLICY_ENV] = policySnapshotPath
        env[DESKTOP_PLUGIN_POLICY_KEY_ENV] = policyHmacKey
      } else {
        Reflect.deleteProperty(env, DESKTOP_PLUGIN_POLICY_ENV)
        Reflect.deleteProperty(env, DESKTOP_PLUGIN_POLICY_KEY_ENV)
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
      if (runtimePatchFile !== undefined && !patchFiles.includes(runtimePatchFile)) {
        patchFiles.push(runtimePatchFile)
      }
      const primaryRuntime = activeAgentRuntime?.effectivePrimaryRuntime ?? base.primaryRuntime
      activeHostPrimaryRuntimeDir = primaryRuntime
      activeHostProxySignature = networkProxySignature(normalizeDesktopProxyMode(settings.networkProxyMode), settings.networkProxyUrl, resolvedSystemProxy)
      activeHostRegistrySignature = pluginRegistrySignature(normalizePluginRegistryMode(settings.pluginRegistryMode), settings.pluginRegistryUrl)
      agentRuntimeRestartPending = false
      return {
        environment: launchEnv,
        primaryRuntime,
        patchFiles,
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
          return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        },
        syncWindowBranding,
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
          ...readManagedRequiredPlugins(dshHome),
          ...(cached?.plugins?.required?.map((plugin) => plugin.name) ?? []),
          ...((cached?.plugins?.indexes?.length ?? 0) > 0 ? [PLUGIN_MARKET_BUNDLE] : []),
        ]),
      ]
      const { workbenchPluginEntry } = resolveResourceDirs()
      return [
        managedBundles,
        async () => {
          if (cached !== undefined) {
            applyDesiredState(cached, {
              dshHome,
              lockedOverlayPath: enterprise.lockedOverlayPath(),
              skillBlobsDir: enterprise.skillBlobsDir(),
              policyPluginAvailable: workbenchPluginEntry !== undefined,
              ...(enterprise.source.kind === 'server' ? { serverUrl: enterprise.source.enrollment.server } : {}),
              chinese: isChineseLocale,
            })
          }
          syncPolicySnapshot()
        },
      ]
    },
    onFatalError(error, source) {
      if (source !== 'host' && source !== 'web-boot' && source !== 'backend') return false
      if (fatalErrorShowing) return true
      fatalErrorShowing = true
      closeBootSplash()
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      const message = error instanceof Error ? error.message : String(error)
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
        message,
      })
      activeShellError = { message, detail }
      void openShellModal('error', { replace: true }).finally(() => {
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
      powerMonitor.off('lock-screen', onPowerLockScreen)
      powerMonitor.off('unlock-screen', onPowerUnlockScreen)
      powerMonitor.off('suspend', onPowerSuspend)
      powerMonitor.off('resume', onPowerResume)
      managedSessions.clear()
      for (const guard of [...titleGuards.values()]) guard.cleanup()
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
      enterprise.stop()
      macFolderAccess.dispose()
      trayController.dispose()
      pendingUpdatePresentation = undefined
      bridgeContext = undefined
    },
  }
}
