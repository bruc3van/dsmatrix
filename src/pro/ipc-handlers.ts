/**
 * Main-process PRO_IPC handlers and window-title branding guard extracted from
 * `src/pro/extension.ts`.
 */

import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { app, ipcMain, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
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
import { cleanupLegacyAgentRuntime, type AgentRuntimeState } from './agent-runtime/index.ts'
import {
  clearBundledMarketUninstallRecord,
  seatBundledMarketForDesktop,
  withdrawBundledPlugin,
} from './bundled-market/index.ts'
import type { ClientSettings } from './client-settings.ts'
import type { DiagnosticsRecorder, collectDiagnostics, DiagnosticsPreviewResult, DiagnosticsPrivacyLevel } from './diagnostics/index.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { PRO_IPC } from './ipc-channels.ts'
import {
  clearRemovedLegacyPlugins,
  detectLegacyInstall,
  legacyTargetHome,
  listLegacyBackupDirs,
  readRemovedLegacyPlugins,
  requestLegacyImport,
  type LegacyImportScope,
} from './migration/legacy-import.ts'
import {
  buildPluginManagerOverlayConfig,
  networkProxySignature,
  normalizeDesktopProxyMode,
  normalizeDesktopProxyUrl,
  normalizePluginRegistryMode,
  normalizePluginRegistryUrl,
  pluginRegistrySignature,
  readExistingPluginManagerPatchConfig,
  readUserNpmRegistry,
  redactPluginRegistryUrlForDisplay,
  redactProxyUrlForDisplay,
  removeRuntimeNetworkOverlayPatch,
  writeRuntimeNetworkOverlayPatch,
} from './network/index.ts'
import type { ShellConfirmButton } from './shell-pages/index.ts'
import type { ProUpdater } from './updater/index.ts'

export interface BrandTitleWindowLike {
  isDestroyed(): boolean
  getTitle(): string
  setTitle(title: string): void
  on(event: 'page-title-updated', listener: (event: { preventDefault(): void }, title: string) => void): unknown
  on(event: 'show', listener: () => void): unknown
  once(event: 'closed', listener: () => void): unknown
  off(event: 'page-title-updated', listener: (event: { preventDefault(): void }, title: string) => void): unknown
  off(event: 'show', listener: () => void): unknown
  off(event: 'closed', listener: () => void): unknown
  readonly webContents: {
    on(event: 'did-finish-load', listener: () => void): unknown
    off(event: 'did-finish-load', listener: () => void): unknown
  }
}

/**
 * Single main-process owner of BrowserWindow title brand rewriting via
 * `page-title-updated`, `did-finish-load`, and `show`.
 */
export function createBrandTitleGuard(options: {
  readonly applyBrandTitle: (rawTitle: string, previousBrandName?: string) => string | { readonly title: string; readonly matched: boolean; readonly brandName: string }
  readonly isExcluded?: (win: BrandTitleWindowLike) => boolean
}) {
  const guards = new Map<BrandTitleWindowLike, { enforce(): void; cleanup(): void }>()

  const attach = (win: BrandTitleWindowLike): void => {
    if (win.isDestroyed() || options.isExcluded?.(win) === true) return
    const existing = guards.get(win)
    if (existing !== undefined) {
      existing.enforce()
      return
    }
    let lastAppliedBrandName: string | undefined
    const computeTitle = (rawTitle: string): string => {
      const result = options.applyBrandTitle(rawTitle, lastAppliedBrandName)
      if (typeof result === 'string') return result
      if (result.matched) lastAppliedBrandName = result.brandName
      return result.title
    }
    const enforceTitle = (): void => {
      if (win.isDestroyed()) return
      const next = computeTitle(win.getTitle() || 'DeepSeek Harness')
      if (win.getTitle() !== next) win.setTitle(next)
    }
    const handleTitleUpdated = (event: { preventDefault(): void }, title: string): void => {
      const next = computeTitle(title)
      if (next !== title && !win.isDestroyed()) {
        event.preventDefault()
        win.setTitle(next)
      }
    }
    const cleanup = (): void => {
      guards.delete(win)
      if (!win.isDestroyed()) {
        win.off('page-title-updated', handleTitleUpdated)
        win.off('show', enforceTitle)
        win.off('closed', cleanup)
        win.webContents.off('did-finish-load', enforceTitle)
      }
    }
    guards.set(win, { enforce: enforceTitle, cleanup })
    win.on('page-title-updated', handleTitleUpdated)
    win.webContents.on('did-finish-load', enforceTitle)
    win.on('show', enforceTitle)
    win.once('closed', cleanup)
    enforceTitle()
  }

  const refreshAll = (): void => {
    for (const guard of guards.values()) guard.enforce()
  }

  const disposeAll = (): void => {
    for (const guard of [...guards.values()]) guard.cleanup()
    guards.clear()
  }

  return { attach, refreshAll, disposeAll }
}

export interface PendingJoinConfirmation {
  readonly input: string
  readonly server: string
  readonly orgId: string
  readonly orgName: string
  readonly checked: boolean
  readonly plainHttp: boolean
  readonly expiresAt: number
}

export interface ProIpcHandlerDeps {
  readonly clientHome: string
  readonly userHome: string
  readonly enterprise: EnterpriseController
  readonly updater: ProUpdater
  readonly diagnosticsRecorder: DiagnosticsRecorder
  readonly assertProductSender: (event: IpcMainInvokeEvent | IpcMainEvent) => void
  readonly isChineseLocale: () => boolean
  readonly buildStatusSnapshot: () => unknown
  readonly broadcastStatus: () => void
  readonly relaunchClient: () => void
  readonly loadSettings: () => ClientSettings
  readonly patchSettings: (patch: Partial<ClientSettings>, removeKeys?: readonly (keyof ClientSettings)[]) => void
  readonly applyProxyToAllSessions: (settings: ClientSettings) => Promise<string | undefined>
  readonly getResolvedSystemProxy: () => string | undefined
  readonly setResolvedSystemProxy: (proxy: string | undefined) => void
  readonly getActiveHostProxySignature: () => string | undefined
  readonly getActiveHostRegistrySignature: () => string | undefined
  readonly getActiveDshHome: () => string | undefined
  readonly computeEffectiveDshHome: () => string
  readonly getLastHostBaseEnv: () => NodeJS.ProcessEnv | undefined
  readonly resolveResourceDirs: () => { readonly bundledMarketDir?: string }
  readonly getActiveRuntimeAnchor: () => string | undefined
  readonly legacyScope: () => LegacyImportScope
  readonly matchesLegacyTarget: (scope: LegacyImportScope, runtimeHome: string) => boolean
  readonly refreshActiveAgentRuntime: (settings: ClientSettings) => AgentRuntimeState | undefined
  readonly clearLocalPythonCache: () => void
  readonly inspectQuit: () => Promise<{ readonly activeTasks: boolean; readonly scheduledTasks: boolean } | undefined>
  readonly openShellConfirmModal: (options: {
    readonly title: string
    readonly message: string
    readonly detail?: string
    readonly buttons: readonly ShellConfirmButton[]
    readonly defaultId: number
    readonly cancelId: number
    readonly parentWindow?: BrowserWindow
  }) => Promise<number>
  readonly getAgentRuntimeRestartPending: () => boolean
  readonly setAgentRuntimeRestartPending: (pending: boolean) => void
  readonly warmLocalPythonObservation: (state: AgentRuntimeState) => Promise<void>
  readonly getLocalPythonObservation: (state: AgentRuntimeState) => { readonly probe?: { readonly kind: string } }
  readonly getActiveHostEffectivePython: () => 'bundled' | 'local' | 'missing' | undefined
  readonly getActiveHostPrimaryRuntimeDir: () => string | undefined
  readonly collectDesktopDiagnostics: (rawOptions?: unknown) => Promise<Awaited<ReturnType<typeof collectDiagnostics>>>
  readonly copyDiagnosticsSummary: (rawOptions?: unknown) => Promise<unknown>
  readonly exportEnterpriseDiagnostics: (rawOptions?: unknown) => Promise<unknown>
  readonly restoreWindowsAfterUpdateFailure: () => void
  readonly handleEnterpriseRetired: (input: { readonly kind: 'blocked'; readonly title: string; readonly reason: string }) => Promise<void>
  readonly confirmAndSignOutOrganisation: (alreadyConfirmed: boolean) => Promise<{ readonly ok: boolean; readonly error?: string }>
  readonly handleJoinOrganisation: (
    serverInput: string,
    options?: {
      readonly confirmedPreview?: {
        readonly server: string
        readonly orgId: string
        readonly orgName: string
        readonly checked: boolean
        readonly plainHttp: boolean
      }
    },
  ) => Promise<{ readonly saved: boolean; readonly cancelled?: boolean; readonly error?: string }>
  readonly isValidPluginPackageName: (value: unknown) => value is string
  readonly validateSkillSubmissionPayload: (payload: unknown) =>
    | { readonly ok: true; readonly value: { readonly skillId: string; readonly title: string; readonly description?: string; readonly files: Record<string, string>; readonly note?: string } }
    | { readonly ok: false; readonly error: string }
  readonly onWebUiLoaded: () => Promise<void>
  readonly sendNavigate: (tab: 'client' | 'connection') => void
  readonly syncLocalSecurityOverlay?: () => boolean
  readonly isLocalSecurityOverlayRestartRequired?: () => boolean
  readonly onEmergencyStop?: () => Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }>
  readonly onReenableRemoteDispatch?: () => Promise<{ readonly ok: boolean; readonly error?: string }>
  readonly syncEmergencyStopShortcut?: () => void
  readonly reapplyEnterpriseOverlay?: () => boolean
  readonly syncDeviceRunPoller?: () => void
  readonly showSaveDialog?: (options: { readonly defaultPath: string }) => Promise<{ readonly canceled: boolean; readonly filePath?: string }>
}

const DEFAULT_EMERGENCY_STOP_SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'
const VALID_RUN_STATUSES = new Set([
  'queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover',
  'succeeded', 'failed', 'cancelled', 'timed_out', 'handed_off',
])
const VALID_APPROVAL_STATUSES = new Set([
  'pending', 'approved', 'denied', 'answered', 'expired', 'cancelled',
])
const VALID_PERMISSION_MODES = new Set(['workspace-write', 'read-only', 'danger-full-access'])
const SHORTCUT_RE = /^[A-Za-z0-9+_-]{1,64}$/u
const ARTIFACT_ID_RE = /^[A-Za-z0-9_-]+$/u

export function registerProIpcHandlers(deps: ProIpcHandlerDeps): void {
  const pendingJoinConfirmations = new Map<string, PendingJoinConfirmation>()

  ipcMain.handle(PRO_IPC.connectionStatusGet, (event) => {
    deps.assertProductSender(event)
    return deps.buildStatusSnapshot()
  })
  ipcMain.handle(PRO_IPC.connectionRestart, async (event) => {
    deps.assertProductSender(event)
    deps.relaunchClient()
    return { started: true }
  })
  ipcMain.handle(PRO_IPC.connectionSetNetworkProxy, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const raw = (payload && typeof payload === 'object' ? payload : {}) as { mode?: unknown; url?: unknown }
    const mode = normalizeDesktopProxyMode(raw.mode)
    let normalizedUrl: string | undefined
    if (mode === 'custom') {
      normalizedUrl = normalizeDesktopProxyUrl(raw.url)
      if (normalizedUrl === undefined) {
        return { saved: false, error: deps.isChineseLocale() ? '代理地址无效，需以 http:// 或 https:// 开头' : 'Invalid proxy URL' }
      }
    }
    deps.patchSettings({
      networkProxyMode: mode,
      ...(mode === 'custom' && normalizedUrl !== undefined ? { networkProxyUrl: normalizedUrl } : {}),
    })
    const next = deps.loadSettings()
    const resolvedSystemProxy = await deps.applyProxyToAllSessions(next)
    deps.setResolvedSystemProxy(resolvedSystemProxy)
    const nextProxySig = networkProxySignature(normalizeDesktopProxyMode(next.networkProxyMode), next.networkProxyUrl, resolvedSystemProxy)
    const activeProxySig = deps.getActiveHostProxySignature()
    const restartRequired = activeProxySig !== undefined && nextProxySig !== activeProxySig
    deps.diagnosticsRecorder.record({ category: 'network', level: 'info', code: 'proxy_changed', message: `mode=${mode} restartRequired=${String(restartRequired)}` })
    deps.broadcastStatus()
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
    deps.assertProductSender(event)
    if (deps.enterprise.active()) {
      return {
        saved: false,
        error: deps.isChineseLocale()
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
        return { saved: false, error: deps.isChineseLocale() ? 'npm 源地址无效' : 'Invalid registry URL' }
      }
    }
    deps.patchSettings({
      pluginRegistryMode: mode,
      ...(mode === 'custom' && normalizedUrl !== undefined ? { pluginRegistryUrl: normalizedUrl } : {}),
    })
    const next = deps.loadSettings()
    const dshHome = deps.getActiveDshHome() ?? deps.computeEffectiveDshHome()
    const profileDir = join(dshHome, 'profiles', 'desktop')
    const networkConfig = buildPluginManagerOverlayConfig({
      enterpriseActive: false,
      chinese: deps.isChineseLocale(),
      registryMode: next.pluginRegistryMode ?? 'auto',
      registryUrl: next.pluginRegistryUrl,
      userNpmRegistry: readUserNpmRegistry(deps.userHome, profileDir, deps.getLastHostBaseEnv() ?? process.env),
      existingConfig: readExistingPluginManagerPatchConfig(profileDir, dshHome),
    })
    if (networkConfig !== undefined) writeRuntimeNetworkOverlayPatch(deps.clientHome, networkConfig)
    else removeRuntimeNetworkOverlayPatch(deps.clientHome)
    const nextRegistrySig = pluginRegistrySignature(normalizePluginRegistryMode(next.pluginRegistryMode), next.pluginRegistryUrl)
    const activeRegistrySig = deps.getActiveHostRegistrySignature()
    const restartRequired = activeRegistrySig !== undefined && nextRegistrySig !== activeRegistrySig
    deps.diagnosticsRecorder.record({ category: 'plugin', level: 'info', code: 'registry_changed', message: `mode=${mode} restartRequired=${String(restartRequired)}` })
    deps.broadcastStatus()
    return {
      saved: true,
      pluginRegistryMode: next.pluginRegistryMode,
      pluginRegistryUrl: redactPluginRegistryUrlForDisplay(next.pluginRegistryUrl),
      applied: !restartRequired,
      restartRequired,
    }
  })
  ipcMain.handle(PRO_IPC.connectionSetBundledMarket, (event, enabled: unknown) => {
    deps.assertProductSender(event)
    if (deps.enterprise.active()) {
      return {
        enabled: false,
        error: deps.isChineseLocale()
          ? '企业模式下由组织策略管理插件市场'
          : 'Plugin market is managed by your organisation',
      }
    }
    const nextEnabled = enabled !== false
    deps.patchSettings({ bundledMarketDisabled: !nextEnabled })
    const dshHome = deps.getActiveDshHome() ?? deps.computeEffectiveDshHome()
    if (nextEnabled) {
      clearBundledMarketUninstallRecord(dshHome, 'desktop')
      const { bundledMarketDir } = deps.resolveResourceDirs()
      const runtimeAnchor = deps.getActiveRuntimeAnchor() || join(app.getAppPath(), 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
      seatBundledMarketForDesktop({ dshHome, profileName: 'desktop', pluginDir: bundledMarketDir, runtimeAnchor })
    } else {
      withdrawBundledPlugin(dshHome, 'desktop')
    }
    deps.broadcastStatus()
    return { enabled: nextEnabled }
  })
  ipcMain.handle(PRO_IPC.connectionSetTrayIcon, (event, enabled: unknown) => {
    deps.assertProductSender(event)
    const nextEnabled = enabled !== false
    deps.patchSettings({ trayIconEnabled: nextEnabled })
    deps.broadcastStatus()
    return { saved: true, trayIconEnabled: nextEnabled }
  })
  ipcMain.handle(PRO_IPC.connectionGetLegacyImportInfo, async (event) => {
    deps.assertProductSender(event)
    const scope = deps.legacyScope()
    const root = legacyTargetHome(deps.clientHome, scope)
    return {
      detection: deps.matchesLegacyTarget(scope, deps.getActiveDshHome() ?? deps.computeEffectiveDshHome())
        ? await detectLegacyInstall(deps.userHome, scope)
        : null,
      backupDirs: listLegacyBackupDirs(root),
      removedPlugins: readRemovedLegacyPlugins(root),
    }
  })
  ipcMain.handle(PRO_IPC.connectionRequestLegacyImport, async (event, options: unknown) => {
    deps.assertProductSender(event)
    const scope = deps.legacyScope()
    if (!deps.matchesLegacyTarget(scope, deps.getActiveDshHome() ?? deps.computeEffectiveDshHome())) {
      return {
        started: false,
        error: deps.isChineseLocale()
          ? '当前数据目录由 DSH_HOME 指定。请取消该环境变量并重启客户端后再同步。'
          : 'DSH_HOME overrides the data directory. Unset it and restart the client before syncing.',
      }
    }
    try {
      await requestLegacyImport(deps.userHome, deps.clientHome, scope, options, deps.isChineseLocale())
    } catch (error) {
      return { started: false, error: error instanceof Error ? error.message : String(error) }
    }
    setImmediate(() => { deps.relaunchClient() })
    return { started: true }
  })
  ipcMain.handle(PRO_IPC.connectionDismissRemovedPlugins, (event) => {
    deps.assertProductSender(event)
    clearRemovedLegacyPlugins(legacyTargetHome(deps.clientHome, deps.legacyScope()))
    deps.broadcastStatus()
    return { ok: true }
  })
  ipcMain.handle(PRO_IPC.agentRuntimeSetSource, async (event, source: unknown, rawOptions?: unknown) => {
    deps.assertProductSender(event)
    if (deps.enterprise.active()) {
      return {
        saved: false,
        error: deps.isChineseLocale()
          ? '企业模式下由组织策略管理 Python 来源'
          : 'Python source is managed by your organisation',
      }
    }
    const confirmInPage = (rawOptions !== null && typeof rawOptions === 'object' ? (rawOptions as { confirmInPage?: unknown }).confirmInPage : undefined) === true
    const previous = deps.loadSettings().agentPythonSource ?? 'auto'
    const normalized = source === 'auto' ? 'auto' : 'bundled'
    deps.patchSettings({ agentPythonSource: normalized })
    deps.refreshActiveAgentRuntime(deps.loadSettings())
    deps.clearLocalPythonCache()
    deps.broadcastStatus()
    let restartRequired = false
    let activeTasks = false
    if (previous !== normalized) {
      const quitState = await deps.inspectQuit().catch(() => undefined)
      let shouldRestart = true
      if (quitState?.activeTasks === true) {
        if (confirmInPage) {
          shouldRestart = false
          activeTasks = true
        } else {
          const zh = deps.isChineseLocale()
          const answer = await deps.openShellConfirmModal({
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
        setImmediate(() => { deps.relaunchClient() })
      } else {
        restartRequired = true
        deps.setAgentRuntimeRestartPending(true)
        deps.broadcastStatus()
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
    deps.assertProductSender(event)
    deps.clearLocalPythonCache()
    const state = deps.refreshActiveAgentRuntime(deps.loadSettings())
    if (state?.mode === 'local-first') {
      await deps.warmLocalPythonObservation(state)
    }
    let restartRequired = deps.getAgentRuntimeRestartPending()
    const activeHostEffectivePython = deps.getActiveHostEffectivePython()
    if (state !== undefined && activeHostEffectivePython !== undefined) {
      const obs = deps.getLocalPythonObservation(state)
      const nextEffective: 'bundled' | 'local' | 'missing' = state.mode === 'local-first' && obs.probe?.kind === 'found'
        ? 'local'
        : (state.bundledReady ? 'bundled' : 'missing')
      restartRequired = restartRequired || nextEffective !== activeHostEffectivePython || state.effectivePrimaryRuntime !== deps.getActiveHostPrimaryRuntimeDir()
    }
    if (restartRequired) deps.setAgentRuntimeRestartPending(true)
    deps.broadcastStatus()
    deps.enterprise.reportAgentRuntimeChange()
    return { ok: true, restartRequired }
  })
  ipcMain.handle(PRO_IPC.agentRuntimeCleanupLegacy, (event) => {
    deps.assertProductSender(event)
    const removed = cleanupLegacyAgentRuntime(deps.clientHome)
    deps.broadcastStatus()
    return { ok: true, removed }
  })
  ipcMain.handle(PRO_IPC.agentRuntimeCopyInfo, async (event) => {
    deps.assertProductSender(event)
    return await deps.copyDiagnosticsSummary({ privacyLevel: 'anonymous', includeProbes: false })
  })
  ipcMain.handle(PRO_IPC.securityGetState, (event) => {
    deps.assertProductSender(event)
    const isEnterprise = deps.enterprise.active()
    const desired = isEnterprise ? deps.enterprise.currentDesiredState() : undefined
    const enterpriseSecurity = desired?.security
    const { guardrails: localGuardrails } = readLocalSecurityGuardrails(deps.clientHome)
    const effectivePolicy = mergeEnterpriseAndLocalSecurity(enterpriseSecurity, localGuardrails)
    return {
      enterprise: isEnterprise,
      locked: isEnterprise && enterpriseSecurity?.locked === true,
      localGuardrails,
      effectivePolicy,
      gatewayDlpSummary: enterpriseSecurity?.gatewayDlpSummary ?? null,
      recentEvents: readRecentLocalSecurityEvents(deps.clientHome, 30),
      restartRequired: !isEnterprise && (deps.isLocalSecurityOverlayRestartRequired?.() ?? false),
    }
  })
  ipcMain.handle(PRO_IPC.securityUpdateLocal, (event, rawPatch?: unknown) => {
    deps.assertProductSender(event)
    const isEnterprise = deps.enterprise.active()
    const desired = isEnterprise ? deps.enterprise.currentDesiredState() : undefined
    if (isEnterprise && desired?.security?.locked === true) {
      return { ok: false, error: 'locked_by_enterprise' }
    }
    const { guardrails: previousGuardrails } = readLocalSecurityGuardrails(deps.clientHome)
    const patch = rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch)
      ? rawPatch as Partial<LocalSecurityGuardrails>
      : {}
    const localGuardrails = writeLocalSecurityGuardrails(deps.clientHome, patch)
    const prevDisableNodeApi = previousGuardrails.protectSensitiveRead || previousGuardrails.promptRemotePlaintextHttp
    const nextDisableNodeApi = localGuardrails.protectSensitiveRead || localGuardrails.promptRemotePlaintextHttp
    let restartRequired = false
    if (!isEnterprise) {
      restartRequired = prevDisableNodeApi !== nextDisableNodeApi
        ? (deps.syncLocalSecurityOverlay?.() ?? false)
        : (deps.isLocalSecurityOverlayRestartRequired?.() ?? false)
      if (prevDisableNodeApi !== nextDisableNodeApi) {
        deps.broadcastStatus()
      }
    }
    const effectivePolicy = mergeEnterpriseAndLocalSecurity(desired?.security, localGuardrails)
    return {
      ok: true,
      enterprise: isEnterprise,
      locked: false,
      localGuardrails,
      effectivePolicy,
      gatewayDlpSummary: desired?.security?.gatewayDlpSummary ?? null,
      recentEvents: readRecentLocalSecurityEvents(deps.clientHome, 30),
      restartRequired,
    }
  })
  ipcMain.handle(PRO_IPC.securityClearLocalAudit, (event) => {
    deps.assertProductSender(event)
    const removed = clearLocalSecurityAuditLogs(deps.clientHome)
    return { ok: true, removed }
  })
  ipcMain.handle(PRO_IPC.diagnosticsPreview, async (event, rawOptions?: unknown): Promise<DiagnosticsPreviewResult> => {
    deps.assertProductSender(event)
    try {
      const bundle = await deps.collectDesktopDiagnostics(rawOptions)
      return {
        ok: true,
        summary: bundle.summaryMarkdown,
        privacyLevel: bundle.snapshot.privacyLevel,
        redaction: bundle.snapshot.redaction,
        probeSummary: bundle.probeSummary,
      }
    } catch (error) {
      const privacyLevel: DiagnosticsPrivacyLevel = deps.enterprise.active() && rawOptions !== null && typeof rawOptions === 'object' && (rawOptions as { privacyLevel?: unknown }).privacyLevel === 'enterprise-it'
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
    deps.assertProductSender(event)
    return await deps.copyDiagnosticsSummary(rawOptions)
  })
  ipcMain.handle(PRO_IPC.diagnosticsExportBundle, async (event, rawOptions?: unknown) => {
    deps.assertProductSender(event)
    return await deps.exportEnterpriseDiagnostics(rawOptions)
  })
  for (const unsupported of [PRO_IPC.agentRuntimeImportZip, PRO_IPC.agentRuntimeInstallBuiltin, PRO_IPC.agentRuntimeRepair, PRO_IPC.agentRuntimeRemove]) {
    ipcMain.handle(unsupported, (event) => {
      deps.assertProductSender(event)
      return { ok: false, error: deps.isChineseLocale() ? '当前使用官方内置统一运行时' : 'Managed by the official bundled primary runtime' }
    })
  }
  ipcMain.handle(PRO_IPC.updateGetStatus, (event) => {
    deps.assertProductSender(event)
    return deps.updater.getState()
  })
  ipcMain.handle(PRO_IPC.updateCheck, async (event) => {
    deps.assertProductSender(event)
    const state = await deps.updater.checkForUpdates(true)
    return state.phase === 'available' && state.info ? { hasUpdate: true, info: state.info } : { hasUpdate: false }
  })
  ipcMain.handle(PRO_IPC.updateInstall, async (event) => {
    deps.assertProductSender(event)
    try {
      const state = deps.updater.getState()
      if (state.phase === 'restartRequired') {
        const downloaded = deps.updater.getDownloadedFile()
        if (downloaded) shell.showItemInFolder(downloaded)
        return { started: true }
      }
      if (state.mandatory === true) await deps.updater.downloadAndInstall()
      else if (state.phase === 'downloaded' || (state.phase === 'error' && state.failure === 'install')) await deps.updater.installDownloaded()
      else await deps.updater.downloadInstaller()
      return { started: true }
    } catch (error) {
      deps.restoreWindowsAfterUpdateFailure()
      return { started: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.updateDismiss, (event) => {
    deps.assertProductSender(event)
    deps.updater.dismiss()
  })
  ipcMain.handle(PRO_IPC.enterpriseAction, async (event, action: unknown) => {
    deps.assertProductSender(event)
    try {
      if (action === 'sync') {
        const wasFileMode = deps.enterprise.status().mode === 'file'
        const outcome = await deps.enterprise.checkNow()
        deps.broadcastStatus()
        if (wasFileMode && outcome === 'unavailable' && deps.enterprise.source.kind === 'file' && deps.enterprise.source.state.wipe === true) {
          const zh = deps.isChineseLocale()
          void deps.handleEnterpriseRetired({
            kind: 'blocked',
            title: zh ? '此设备已停用' : 'This device was retired',
            reason: zh ? 'IT 管理员已移除这台设备的企业配置。' : 'Your IT administrator removed the organisation configuration from this device.',
          })
          return { ok: true }
        }
        if (outcome === 'applied' || outcome === 'unchanged') {
          return { ok: true }
        }
        const firstProblem = deps.enterprise.status().problems[0]
        return {
          ok: false,
          error: firstProblem ?? (deps.isChineseLocale() ? '同步企业配置失败，请检查网络或配置' : 'Failed to synchronise organisation configuration'),
        }
      }
      if (action === 'diagnostics') {
        return await deps.exportEnterpriseDiagnostics({
          privacyLevel: deps.enterprise.active() ? 'enterprise-it' : 'anonymous',
          includeProbes: true,
        })
      }
      if (action === 'sign-out') {
        return await deps.confirmAndSignOutOrganisation(false)
      }
      if (action === 'sign-out-confirmed') {
        return await deps.confirmAndSignOutOrganisation(true)
      }
      if (action === 'use-personal' || action === 'use-organisation') {
        const ok = await deps.enterprise.choosePersonal(action === 'use-personal')
        if (ok) {
          deps.relaunchClient()
        }
        return { ok }
      }
      return { ok: false, error: 'Unsupported action' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseJoinPreview, async (event, server: unknown) => {
    deps.assertProductSender(event)
    if (typeof server !== 'string') return { ok: false, error: 'Invalid server URL' }
    const preview = await deps.enterprise.previewJoinOrganisation(server)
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
    deps.assertProductSender(event)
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
    const result = await deps.handleJoinOrganisation(
      server,
      confirmedPreview !== undefined ? { confirmedPreview } : undefined,
    )
    if (result.saved) {
      deps.relaunchClient()
    }
    return result
  })
  ipcMain.handle(PRO_IPC.enterpriseSkills, async (event) => {
    deps.assertProductSender(event)
    try {
      return { ok: true, skills: await deps.enterprise.companySkills() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSetSkill, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const p = (payload && typeof payload === 'object' ? payload : {}) as { id?: unknown; installed?: unknown }
    if (typeof p.id !== 'string' || typeof p.installed !== 'boolean') return { saved: false, error: 'Invalid request' }
    try {
      const res = await deps.enterprise.setCompanySkill(p.id, p.installed)
      return { saved: true, skills: res.skills, synced: res.synced }
    } catch (error) {
      return { saved: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseMcps, async (event) => {
    deps.assertProductSender(event)
    try {
      return { ok: true, mcps: await deps.enterprise.companyMcps() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSetMcp, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const p = (payload && typeof payload === 'object' ? payload : {}) as { id?: unknown; installed?: unknown }
    if (typeof p.id !== 'string' || typeof p.installed !== 'boolean') return { saved: false, error: 'Invalid request' }
    try {
      const res = await deps.enterprise.setCompanyMcp(p.id, p.installed)
      return { saved: true, mcps: res.mcps, synced: res.synced }
    } catch (error) {
      return { saved: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterprisePlugins, async (event) => {
    deps.assertProductSender(event)
    try {
      return { ok: true, plugins: await deps.enterprise.companyPlugins() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseInstallPlugin, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const p = (payload && typeof payload === 'object' ? payload : {}) as { name?: unknown }
    if (!deps.isValidPluginPackageName(p.name)) return { installed: false, error: 'Invalid plugin name' }
    try {
      return await deps.enterprise.installCompanyPlugin(p.name)
    } catch (error) {
      return { installed: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseRemovePlugin, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const p = (payload && typeof payload === 'object' ? payload : {}) as { name?: unknown }
    if (!deps.isValidPluginPackageName(p.name)) return { removed: false, error: 'Invalid plugin name' }
    try {
      return await deps.enterprise.removeCompanyPlugin(p.name)
    } catch (error) {
      return { removed: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseInstallAllPlugins, async (event) => {
    deps.assertProductSender(event)
    try {
      return { ok: true, ...(await deps.enterprise.installAllPendingPlugins()) }
    } catch (error) {
      return { ok: false, attempted: 0, succeeded: 0, failed: 0, errors: [error instanceof Error ? error.message : String(error)] }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseQuotas, async (event) => {
    deps.assertProductSender(event)
    try {
      const q = await deps.enterprise.companyQuotas()
      return { ok: true, timeZone: q.timeZone, quotas: q.quotas }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseAccount, async (event) => {
    deps.assertProductSender(event)
    try {
      return { ok: true, account: await deps.enterprise.companyAccount() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSessions, async (event) => {
    deps.assertProductSender(event)
    try {
      const res = await deps.enterprise.listSessionCatalog()
      return { ok: true, sessions: res.sessions }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterprisePreferences, async (event) => {
    deps.assertProductSender(event)
    try {
      const preferences = await deps.enterprise.getPreferences()
      return { ok: true, preferences }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseRevokeDevice, async (event, id: unknown) => {
    deps.assertProductSender(event)
    if (typeof id !== 'string') return { ok: false, error: 'Invalid device ID' }
    try {
      return { ok: true, account: await deps.enterprise.revokeOwnDevice(id) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseChangePassword, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const p = (payload && typeof payload === 'object' ? payload : {}) as { currentPassword?: unknown; newPassword?: unknown }
    if (typeof p.currentPassword !== 'string' || typeof p.newPassword !== 'string' || p.currentPassword.length > 1024 || p.newPassword.length > 1024) {
      return { ok: false, error: 'Invalid password payload' }
    }
    try {
      await deps.enterprise.changeOwnPassword(p.currentPassword, p.newPassword)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSkillSubmissions, async (event) => {
    deps.assertProductSender(event)
    try {
      return { ok: true, submissions: await deps.enterprise.companySkillSubmissions() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSubmitSkill, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const validated = deps.validateSkillSubmissionPayload(payload)
    if (!validated.ok) return { ok: false, error: validated.error }
    try {
      const submissions = await deps.enterprise.submitCompanySkill(validated.value)
      return { ok: true, submissions }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseWithdrawSkillSubmission, async (event, id: unknown) => {
    deps.assertProductSender(event)
    if (typeof id !== 'string' || id.trim() === '') return { ok: false, error: 'invalid_submission_id' }
    try {
      const submissions = await deps.enterprise.withdrawCompanySkillSubmission(id.trim())
      return { ok: true, submissions }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseComputerNodes, async (event) => {
    deps.assertProductSender(event)
    try {
      const res = await deps.enterprise.listComputerNodes()
      return { ok: true, nodes: res.nodes }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSchedules, async (event, options: unknown) => {
    deps.assertProductSender(event)
    const raw = options !== null && typeof options === 'object' ? options as Record<string, unknown> : undefined
    const opts = raw !== undefined
      ? {
          ...(typeof raw['cursor'] === 'string' && raw['cursor'].trim() !== '' ? { cursor: raw['cursor'].trim() } : {}),
          ...(typeof raw['sourceDeviceId'] === 'string' && raw['sourceDeviceId'].trim() !== '' ? { sourceDeviceId: raw['sourceDeviceId'].trim() } : {}),
          ...(typeof raw['limit'] === 'number' && Number.isFinite(raw['limit']) ? { limit: Math.floor(raw['limit']) } : {}),
        }
      : undefined
    try {
      const res = await deps.enterprise.listSchedules(opts)
      return {
        ok: true,
        schedules: res.schedules,
        ownedServiceJobs: res.ownedServiceJobs,
        ...(typeof res.hasMore === 'boolean' ? { hasMore: res.hasMore } : {}),
        ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
        ...(typeof res.totalCount === 'number' ? { totalCount: res.totalCount } : {}),
        ...(Array.isArray(res.sourceDevices) ? { sourceDevices: res.sourceDevices } : {}),
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseSetNodeMode, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    if (!deps.enterprise.active()) {
      return { ok: false, error: 'enterprise_not_active' }
    }
    const raw = (payload !== null && typeof payload === 'object' ? payload : {}) as {
      computerNodeMode?: unknown
      allowRemoteDispatch?: unknown
      emergencyStopShortcut?: unknown
    }
    const patch: Partial<ClientSettings> = {}
    if (typeof raw.computerNodeMode === 'boolean') patch.computerNodeMode = raw.computerNodeMode
    if (typeof raw.allowRemoteDispatch === 'boolean') patch.allowRemoteDispatch = raw.allowRemoteDispatch
    if (raw.emergencyStopShortcut !== undefined) {
      if (typeof raw.emergencyStopShortcut !== 'string' || !SHORTCUT_RE.test(raw.emergencyStopShortcut.trim())) {
        return { ok: false, error: 'invalid_shortcut' }
      }
      patch.emergencyStopShortcut = raw.emergencyStopShortcut.trim()
    }
    const prev = deps.loadSettings()
    const targetAllowRemote = patch.allowRemoteDispatch !== undefined
      ? patch.allowRemoteDispatch === true
      : prev.allowRemoteDispatch === true
    const targetComputerNodeMode = patch.computerNodeMode !== undefined
      ? patch.computerNodeMode === true
      : prev.computerNodeMode === true
    const nodeModeChanged = (prev.allowRemoteDispatch === true) !== targetAllowRemote
      || (prev.computerNodeMode === true) !== targetComputerNodeMode
    if (
      nodeModeChanged
      && (targetAllowRemote || targetComputerNodeMode)
      && deps.onReenableRemoteDispatch !== undefined
    ) {
      const recovery = await deps.onReenableRemoteDispatch()
      if (!recovery.ok) {
        deps.broadcastStatus()
        return {
          ok: false,
          computerNodeMode: prev.computerNodeMode === true,
          allowRemoteDispatch: prev.allowRemoteDispatch === true,
          emergencyStopShortcut: prev.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT,
          restartRequired: false,
          error: recovery.error ?? 'emergency_stop_latch_active',
        }
      }
    }
    deps.patchSettings(patch)
    const next = deps.loadSettings()
    const deviceId = deps.enterprise.currentDeviceId()
    if (deviceId !== undefined && nodeModeChanged) {
      try {
        await deps.enterprise.updateComputerNode(deviceId, {
          remoteDispatchEnabled: next.allowRemoteDispatch === true,
          deviceKind: next.computerNodeMode === true ? 'computer_node' : 'desktop',
        })
      } catch (error) {
        deps.patchSettings({
          ...(prev.computerNodeMode !== undefined ? { computerNodeMode: prev.computerNodeMode } : {}),
          ...(prev.allowRemoteDispatch !== undefined ? { allowRemoteDispatch: prev.allowRemoteDispatch } : {}),
          ...(prev.emergencyStopShortcut !== undefined ? { emergencyStopShortcut: prev.emergencyStopShortcut } : {}),
        }, [
          ...(prev.computerNodeMode === undefined ? ['computerNodeMode' as const] : []),
          ...(prev.allowRemoteDispatch === undefined ? ['allowRemoteDispatch' as const] : []),
          ...(prev.emergencyStopShortcut === undefined ? ['emergencyStopShortcut' as const] : []),
        ])
        deps.broadcastStatus()
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const restartRequired = deps.reapplyEnterpriseOverlay?.() === true
    deps.syncDeviceRunPoller?.()
    deps.syncEmergencyStopShortcut?.()
    deps.broadcastStatus()
    return {
      ok: true,
      computerNodeMode: next.computerNodeMode === true,
      allowRemoteDispatch: next.allowRemoteDispatch === true,
      emergencyStopShortcut: next.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT,
      restartRequired,
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseWorkspaceGet, async (event) => {
    deps.assertProductSender(event)
    try {
      const workspace = await deps.enterprise.getWorkspace()
      return { ok: true, workspace }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterprisePersonalImGet, async (event) => {
    deps.assertProductSender(event)
    try {
      const im = await deps.enterprise.getPersonalIm()
      return { ok: true, im }
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      return { ok: false, error: typeof code === 'string' && code.trim() !== '' ? code.trim() : error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseImBindCodeCreate, async (event, provider: unknown, accountId?: unknown) => {
    deps.assertProductSender(event)
    if (typeof provider !== 'string' || provider.trim() === '') return { ok: false, error: 'invalid_im_provider' }
    const validAccountId = typeof accountId === 'string' && accountId.trim() !== '' ? accountId.trim() : undefined
    try {
      const bindCode = await deps.enterprise.createPersonalImBindCode(provider.trim(), validAccountId)
      return { ok: true, bindCode }
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      return { ok: false, error: typeof code === 'string' && code.trim() !== '' ? code.trim() : error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseWeixinQrStart, async (event) => {
    deps.assertProductSender(event)
    try {
      const session = await deps.enterprise.startPersonalWeixinQr()
      return { ok: true, session }
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      return { ok: false, error: typeof code === 'string' && code.trim() !== '' ? code.trim() : error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseWeixinQrPoll, async (event, qrId: unknown) => {
    deps.assertProductSender(event)
    if (typeof qrId !== 'string' || qrId.trim() === '') return { ok: false, error: 'invalid_qr_id' }
    try {
      const result = await deps.enterprise.pollPersonalWeixinQr(qrId.trim())
      return { ok: true, result }
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      return { ok: false, error: typeof code === 'string' && code.trim() !== '' ? code.trim() : error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseImAccountUnbind, async (event, accountId: unknown) => {
    deps.assertProductSender(event)
    if (typeof accountId !== 'string' || accountId.trim() === '') return { ok: false, error: 'invalid_account_id' }
    try {
      await deps.enterprise.unbindPersonalImAccount(accountId.trim())
      return { ok: true }
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      return { ok: false, error: typeof code === 'string' && code.trim() !== '' ? code.trim() : error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseRuns, async (event, status?: unknown) => {
    deps.assertProductSender(event)
    let validStatus: string | undefined
    if (typeof status === 'string' && status.trim() !== '') {
      const normalized = status.trim()
      if (!VALID_RUN_STATUSES.has(normalized)) return { ok: false, error: 'invalid_run_status' }
      validStatus = normalized
    }
    try {
      const res = await deps.enterprise.listRuns(validStatus)
      return { ok: true, runs: res.runs, ownedServiceRuns: res.ownedServiceRuns }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseRunDetail, async (event, runId: unknown, options: unknown) => {
    deps.assertProductSender(event)
    if (typeof runId !== 'string' || runId.trim() === '') return { ok: false, error: 'invalid_run_id' }
    const raw = options !== null && typeof options === 'object' ? options as Record<string, unknown> : undefined
    const eventOrder: 'asc' | 'desc' | undefined = raw?.['eventOrder'] === 'asc'
      ? 'asc'
      : raw?.['eventOrder'] === 'desc'
        ? 'desc'
        : undefined
    const opts = raw !== undefined
      ? {
          ...(eventOrder !== undefined ? { eventOrder } : {}),
          ...(typeof raw['eventCursor'] === 'string' && raw['eventCursor'].trim() !== '' ? { eventCursor: raw['eventCursor'].trim() } : {}),
          ...(typeof raw['eventLimit'] === 'number' && Number.isFinite(raw['eventLimit']) ? { eventLimit: Math.floor(raw['eventLimit']) } : {}),
          ...(typeof raw['channel'] === 'string' && raw['channel'].trim() !== '' ? { channel: raw['channel'].trim() } : {}),
        }
      : undefined
    try {
      const detail = await deps.enterprise.getRunDetail(runId.trim(), opts)
      return { ok: true, detail }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseCreateRun, async (event, payload: unknown) => {
    deps.assertProductSender(event)
    const raw = (payload !== null && typeof payload === 'object' ? payload : {}) as {
      targetDeviceId?: unknown
      targetCloudWorkspace?: unknown
      prompt?: unknown
      dshSessionId?: unknown
      permissionMode?: unknown
      timeoutSeconds?: unknown
    }
    const targetCloudWorkspace = raw.targetCloudWorkspace === true
    const targetDeviceId = typeof raw.targetDeviceId === 'string' ? raw.targetDeviceId.trim() : ''
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
    if ((!targetCloudWorkspace && targetDeviceId === '') || prompt === '' || prompt.length > 32_000) {
      return { ok: false, error: 'invalid_run_payload' }
    }
    let permissionMode: 'workspace-write' | 'read-only' | 'danger-full-access' | undefined
    if (raw.permissionMode !== undefined) {
      if (typeof raw.permissionMode !== 'string' || !VALID_PERMISSION_MODES.has(raw.permissionMode)) {
        return { ok: false, error: 'invalid_permission_mode' }
      }
      permissionMode = raw.permissionMode as 'workspace-write' | 'read-only' | 'danger-full-access'
    }
    let timeoutSeconds: number | undefined
    if (raw.timeoutSeconds !== undefined) {
      if (typeof raw.timeoutSeconds !== 'number' || !Number.isInteger(raw.timeoutSeconds) || raw.timeoutSeconds < 30 || raw.timeoutSeconds > 86_400) {
        return { ok: false, error: 'invalid_timeout_seconds' }
      }
      timeoutSeconds = raw.timeoutSeconds
    }
    try {
      const run = await deps.enterprise.createRun({
        ...(targetCloudWorkspace ? { targetCloudWorkspace: true } : { targetDeviceId }),
        prompt,
        ...(typeof raw.dshSessionId === 'string' && raw.dshSessionId.trim() !== '' ? { dshSessionId: raw.dshSessionId.trim() } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      })
      return { ok: true, run }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseCancelRun, async (event, runId: unknown, reason?: unknown) => {
    deps.assertProductSender(event)
    if (typeof runId !== 'string' || runId.trim() === '') return { ok: false, error: 'invalid_run_id' }
    try {
      const res = await deps.enterprise.cancelRun(runId.trim(), typeof reason === 'string' ? reason.slice(0, 500) : undefined)
      return { ok: true, result: res }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseApprovals, async (event, status?: unknown) => {
    deps.assertProductSender(event)
    let validStatus: string | undefined
    if (typeof status === 'string' && status.trim() !== '') {
      const normalized = status.trim()
      if (!VALID_APPROVAL_STATUSES.has(normalized)) return { ok: false, error: 'invalid_approval_status' }
      validStatus = normalized
    }
    try {
      const res = await deps.enterprise.listApprovals(validStatus)
      return { ok: true, approvals: res.approvals }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseDecideApproval, async (event, id: unknown, payload: unknown) => {
    deps.assertProductSender(event)
    if (typeof id !== 'string' || id.trim() === '') return { ok: false, error: 'invalid_approval_id' }
    const raw = (payload !== null && typeof payload === 'object' ? payload : {}) as {
      action?: unknown
      note?: unknown
      answers?: unknown
    }
    if (raw.action !== 'approve' && raw.action !== 'deny' && raw.action !== 'answer' && raw.action !== 'resume' && raw.action !== 'cancel') {
      return { ok: false, error: 'invalid_decision_action' }
    }
    if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 4000)) {
      return { ok: false, error: 'invalid_decision_note' }
    }
    let validatedAnswers: Array<{ id: string; selected: string[]; custom?: string }> | undefined
    if (raw.answers !== undefined) {
      if (!Array.isArray(raw.answers) || raw.answers.length > 50) {
        return { ok: false, error: 'invalid_decision_answers' }
      }
      validatedAnswers = []
      for (const entry of raw.answers) {
        if (entry === null || typeof entry !== 'object') return { ok: false, error: 'invalid_decision_answers' }
        const rec = entry as { id?: unknown; selected?: unknown; custom?: unknown }
        if (
          typeof rec.id !== 'string'
          || rec.id.trim() === ''
          || !Array.isArray(rec.selected)
          || !rec.selected.every((s) => typeof s === 'string')
          || (rec.custom !== undefined && typeof rec.custom !== 'string')
        ) {
          return { ok: false, error: 'invalid_decision_answers' }
        }
        validatedAnswers.push({
          id: rec.id,
          selected: rec.selected,
          ...(typeof rec.custom === 'string' ? { custom: rec.custom.slice(0, 4000) } : {}),
        })
      }
    }
    try {
      const approval = await deps.enterprise.decideApproval(id.trim(), {
        action: raw.action,
        ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
        ...(validatedAnswers !== undefined ? { answers: validatedAnswers } : {}),
      })
      return { ok: true, approval }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseApprovalScreenshot, async (event, id: unknown) => {
    deps.assertProductSender(event)
    if (typeof id !== 'string' || id.trim() === '') return { ok: false, error: 'invalid_approval_id' }
    try {
      const dataUrl = await deps.enterprise.fetchApprovalScreenshotDataUrl(id.trim())
      return { ok: true, dataUrl }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseOpenTakeoverVnc, async (event, approvalId: unknown) => {
    deps.assertProductSender(event)
    if (typeof approvalId !== 'string' || approvalId.trim() === '') {
      return { ok: false, error: 'invalid_approval_id' }
    }
    if (!deps.enterprise.active() || deps.enterprise.source.kind !== 'server') {
      return { ok: false, error: 'enterprise_not_active' }
    }
    try {
      const serverOrigin = new URL(deps.enterprise.source.enrollment.server).origin
      const ticket = await deps.enterprise.requestVncTicket(approvalId.trim())
      const resolved = new URL(ticket.url, serverOrigin)
      if ((resolved.protocol !== 'https:' && resolved.protocol !== 'http:') || resolved.origin !== serverOrigin) {
        return { ok: false, error: 'invalid_vnc_url' }
      }
      await shell.openExternal(resolved.toString())
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseDownloadRunArtifact, async (event, artifactId: unknown, suggestedName?: unknown) => {
    deps.assertProductSender(event)
    if (typeof artifactId !== 'string' || !ARTIFACT_ID_RE.test(artifactId.trim())) {
      return { ok: false, error: 'invalid_artifact_id' }
    }
    const cleanId = artifactId.trim()
    const rawName = typeof suggestedName === 'string' && suggestedName.trim() !== '' ? basename(suggestedName.trim()) : `${cleanId}.bin`
    const safeDefaultName = rawName === '' || rawName === '.' || rawName === '..' ? `${cleanId}.bin` : rawName
    try {
      if (deps.showSaveDialog === undefined) {
        return { ok: false, error: 'save_dialog_unavailable' }
      }
      const saveResult = await deps.showSaveDialog({ defaultPath: safeDefaultName })
      if (saveResult.canceled || !saveResult.filePath) {
        return { ok: false, cancelled: true }
      }
      const downloaded = await deps.enterprise.downloadRunArtifact(cleanId, saveResult.filePath)
      return { ok: true, filePath: saveResult.filePath, sizeBytes: downloaded.sizeBytes }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle(PRO_IPC.enterpriseEmergencyStop, async (event) => {
    deps.assertProductSender(event)
    if (deps.onEmergencyStop === undefined) return { ok: true, cancelled: 0 }
    return await deps.onEmergencyStop()
  })
  ipcMain.on(PRO_IPC.workbenchMounted, (event) => {
    try { deps.assertProductSender(event) } catch (_unownedSender) { /* Ignore workbench mount pings from unowned frames. */ return }
    void deps.onWebUiLoaded()
  })
  ipcMain.on(PRO_IPC.workbenchOpenSettings, (event) => {
    try { deps.assertProductSender(event) } catch (_unownedSender) { /* Ignore settings open pings from unowned frames. */ return }
    deps.sendNavigate(deps.enterprise.active() ? 'client' : 'connection')
  })
}
